import { Logger } from '@nestjs/common';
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
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    provider = new AdhereIdentityVerificationProvider(
      fakeConfig({ ADHERE_SECRET_KEY: 'sk-test' }),
    );
  });

  afterEach(() => jest.restoreAllMocks());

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

  // The field names Adhere's live NIN lookup returns (seen on Camco's production, Dec 2026).
  // Values are invented.
  const liveNinRecord = {
    nin: '12345678901', vnin: '', email: 'ada@example.com', photo: 'QkFTRTY0', title: 'mrs',
    gender: 'f', surname: 'OKAFOR', firstname: 'ADA', middlename: 'CHI', birthdate: '01-02-1990',
    telephoneno: '08099999999', birthstate: 'Lagos', birthlga: 'Ikeja',
    self_origin_state: 'Anambra', self_origin_lga: 'Awka South',
    residence_state: 'Lagos', residence_lga: 'Eti-Osa', residence_address: '1 Test Street',
    maritalstatus: 'married',
  };

  it('maps the lowercase NIN fields Adhere actually returns', async () => {
    fetchMock.mockResolvedValue(
      answer(200, { status: 'success', message: 'NIN details retrieved successfully', data: liveNinRecord }),
    );
    await expect(provider.lookupNin('12345678901')).resolves.toEqual({
      firstName: 'ADA',
      lastName: 'OKAFOR',
      dateOfBirth: '1990-02-01',
      phoneNumber: '08099999999',
      photoBase64: 'QkFTRTY0',
      gender: 'f',
      stateOfOrigin: 'Anambra',
      lgaOfOrigin: 'Awka South',
      stateOfResidence: 'Lagos',
      lgaOfResidence: 'Eti-Osa',
      maritalStatus: 'married',
      address: '1 Test Street',
      city: 'Eti-Osa',
    });
  });

  it('logs one line per call without the key, the number or personal data', async () => {
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    try {
      fetchMock.mockResolvedValueOnce(
        answer(400, { status: 'failed', message: 'NIN 12345678901 is invalid' }),
      );
      await provider.lookupNin('12345678901').catch(() => undefined);
      fetchMock.mockResolvedValueOnce(answer(200, { status: 'success', message: 'ok', data: liveNinRecord }));
      await provider.lookupNin('12345678901');

      const lines = logSpy.mock.calls.map((call) => String(call[0]));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(
        /^\[identity\]\[adhere\] POST \/api\/onboarding\/nigeria_kyc\/nin\/ -> 400 status="failed" \d+ms message="NIN \[number\] is invalid"$/,
      );
      expect(lines[1]).toMatch(/-> 200 status="success"/);
      const all = lines.join('\n');
      for (const secret of ['sk-test', '12345678901', 'OKAFOR', 'QkFTRTY0', '08099999999'])
        expect(all).not.toContain(secret);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('still reads the camelCase NIN shape from the docs', async () => {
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
      JSON.stringify({ nin: '12345678901' }),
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
      // A changed answer shape, not a wrong number: admins are alerted, the person isn't blamed.
      '200 with no name',
      answer(200, { status: 'success', data: { firstName: '', lastName: '' } }),
      'bad-response',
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

  it('reads the camelCase NIN shape Adhere returned on 11 Dec 2026', async () => {
    fetchMock.mockResolvedValue(
      answer(200, {
        status: 'success',
        data: {
          city: 'Ibadan', phone: '08000000000', photo: 'UEhPVE8=', state: 'Oyo', valid: true, gender: 'Male',
          address: '1 Test Street', lastName: 'OKAFOR', firstName: 'ADA', id_number: '12345678901',
          middleName: 'CHI', dateOfBirth: '1990-02-01', nationality: 'NG', telephoneNo: '08000000000',
          residenceAddress: '1 Test Street',
        },
      }),
    );
    await expect(provider.lookupNin('12345678901')).resolves.toMatchObject({
      firstName: 'ADA',
      lastName: 'OKAFOR',
      dateOfBirth: '1990-02-01',
      phoneNumber: '08000000000',
      photoBase64: 'UEhPVE8=',
      gender: 'Male',
      address: '1 Test Street',
      stateOfResidence: 'Oyo',
      city: 'Ibadan',
    });
  });

  it('allows a lookup 60 s, and retries only a connection that could not be opened', async () => {
    fetchMock
      .mockRejectedValueOnce(
        Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
      )
      .mockResolvedValueOnce(answer(200, { status: 'success', data: { firstname: 'Jane', surname: 'Doe' } }));
    const timeout = jest.spyOn(AbortSignal, 'timeout');

    await expect(provider.lookupNin('12345678901')).resolves.toMatchObject({ firstName: 'Jane' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(timeout.mock.calls[0][0]).toBeGreaterThan(59_000);
    timeout.mockRestore();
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
