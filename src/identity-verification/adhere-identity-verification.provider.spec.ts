import { ConfigService } from '@nestjs/config';
import { AdhereIdentityVerificationProvider } from './adhere-identity-verification.provider';
import {
  IdentityNotFoundError,
  IdentityProviderUnavailableError,
  toIsoDate,
} from './identity-lookup-errors';

const fakeConfig = (values: Record<string, string>) =>
  ({ get: (key: string) => values[key] }) as unknown as ConfigService;

const answer = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe('AdhereIdentityVerificationProvider', () => {
  let fetchMock: jest.Mock;
  let provider: AdhereIdentityVerificationProvider;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    provider = new AdhereIdentityVerificationProvider(
      fakeConfig({ ADHERE_SECRET_KEY: 'sk-test' }),
    );
  });

  const reasonOf = (promise: Promise<unknown>) =>
    promise.then(
      () => 'resolved',
      (error) =>
        error instanceof IdentityProviderUnavailableError
          ? error.reason
          : error instanceof IdentityNotFoundError
            ? 'not-found'
            : String(error),
    );

  it('POSTs the BVN with the access token and maps the answer; no photo when Adhere gives none', async () => {
    fetchMock.mockResolvedValue(
      answer(200, {
        status: 'success',
        data: {
          firstName: 'Jane',
          middleName: 'A',
          lastName: 'Doe',
          dateOfBirth: '15-Mar-1990',
          phoneNumber1: '08011111111',
        },
      }),
    );

    const result = await provider.lookupBvn('12345678901');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://adhere-api.smartcomply.com/api/onboarding/nigeria_kyc/bvn/',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ bvn: '12345678901' }),
        headers: expect.objectContaining({ 'x-access-token': 'sk-test' }),
        redirect: 'manual',
      }),
    );
    expect(result).toMatchObject({
      firstName: 'Jane',
      lastName: 'Doe',
      dateOfBirth: '1990-03-15',
      phoneNumber: '08011111111',
      photoBase64: null,
    });
  });

  it('uses a BVN photo when the answer carries one, without a data: prefix', async () => {
    fetchMock.mockResolvedValue(
      answer(200, {
        status: 'success',
        data: {
          firstName: 'Jane',
          lastName: 'Doe',
          image: 'data:image/jpeg;base64,QUJD',
        },
      }),
    );
    await expect(provider.lookupBvn('12345678901')).resolves.toMatchObject({
      photoBase64: 'QUJD',
    });
  });

  it('POSTs the NIN as identification_number and maps photo and address', async () => {
    fetchMock.mockResolvedValue(
      answer(200, {
        status: 'success',
        data: {
          firstName: 'Jane',
          lastName: 'Doe',
          gender: 'f',
          dateOfBirth: '1990-03-15',
          telephoneNo: '080',
          image: 'TklO',
          residenceAddress: '1 Road',
          residenceState: 'Lagos',
          residenceLga: 'Ikeja',
          birthState: 'Oyo',
          birthLga: 'Ibadan',
        },
      }),
    );
    const result = await provider.lookupNin('12345678901');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://adhere-api.smartcomply.com/api/onboarding/nigeria_kyc/nin/',
    );
    expect(fetchMock.mock.calls[0][1].body).toBe(
      JSON.stringify({ identification_number: '12345678901' }),
    );
    expect(result).toMatchObject({
      photoBase64: 'TklO',
      address: '1 Road',
      stateOfResidence: 'Lagos',
      lgaOfResidence: 'Ikeja',
      stateOfOrigin: 'Oyo',
      city: 'Ikeja',
    });
  });

  it('honours ADHERE_BASE_URL', async () => {
    provider = new AdhereIdentityVerificationProvider(
      fakeConfig({
        ADHERE_SECRET_KEY: 'k',
        ADHERE_BASE_URL: 'https://adhere.example/',
      }),
    );
    fetchMock.mockResolvedValue(
      answer(200, {
        status: 'success',
        data: { firstName: 'J', lastName: 'D' },
      }),
    );
    await provider.lookupBvn('12345678901');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://adhere.example/api/onboarding/nigeria_kyc/bvn/',
    );
  });

  it.each([
    [
      '200 with a string in data (seen live on an unmatched NIN)',
      answer(200, { status: 'success', data: 'No record found' }),
      'not-found',
    ],
    [
      '404',
      answer(404, { status: 'failed', message: 'Not found' }),
      'not-found',
    ],
    [
      '400 invalid number',
      answer(400, { status: 'failed', message: 'Invalid BVN' }),
      'not-found',
    ],
    [
      '200 with no name',
      answer(200, { status: 'success', data: { firstName: '', lastName: '' } }),
      'not-found',
    ],
    [
      '400 empty wallet',
      answer(400, {
        status: 'failed',
        message:
          "You currently don't have enough money to run this Check, kindly fund your wallet",
      }),
      'wallet-empty',
    ],
    [
      '402',
      answer(402, { status: 'failed', message: 'Payment required' }),
      'wallet-empty',
    ],
    [
      '400 cannot be processed',
      answer(400, {
        status: 'failed',
        message: 'This request cannot be processed at the moment',
      }),
      'source-unavailable',
    ],
    [
      '401',
      answer(401, { status: 'failed', message: 'Invalid token' }),
      'login-refused',
    ],
    ['429', answer(429, {}), 'rate-limited'],
    ['502', answer(502, {}), 'http-502'],
    [
      '500 with an unreadable body',
      {
        ok: false,
        status: 500,
        json: async () => {
          throw new SyntaxError('x');
        },
      },
      'http-500',
    ],
  ])('classifies %s', async (_name, response, expected) => {
    fetchMock.mockResolvedValue(response);
    await expect(reasonOf(provider.lookupBvn('12345678901'))).resolves.toBe(
      expected,
    );
  });

  it('classifies a timeout and a network failure', async () => {
    fetchMock.mockRejectedValueOnce(
      Object.assign(new Error('t'), { name: 'TimeoutError' }),
    );
    await expect(reasonOf(provider.lookupNin('12345678901'))).resolves.toBe(
      'timeout',
    );
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(reasonOf(provider.lookupNin('12345678901'))).resolves.toBe(
      'unreachable',
    );
  });

  it('fails as not-configured without a key, and makes no call', async () => {
    provider = new AdhereIdentityVerificationProvider(fakeConfig({}));
    await expect(reasonOf(provider.lookupBvn('12345678901'))).resolves.toBe(
      'not-configured',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('toIsoDate', () => {
  it.each([
    ['1990-03-15', '1990-03-15'],
    ['1990-03-15T00:00:00Z', '1990-03-15'],
    ['15-03-1990', '1990-03-15'],
    ['15/03/1990', '1990-03-15'],
    ['15-Mar-1990', '1990-03-15'],
    ['15 March 1990', '1990-03-15'],
    ['31-02-1990', null],
    ['not a date', null],
    ['', null],
  ])('%s -> %s', (input, expected) => expect(toIsoDate(input)).toBe(expected));
});
