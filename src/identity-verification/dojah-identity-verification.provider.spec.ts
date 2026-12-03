import { ConfigService } from '@nestjs/config';
import { DojahIdentityVerificationProvider } from './dojah-identity-verification.provider';
import { IdentityNotFoundError, IdentityProviderUnavailableError } from './identity-lookup-errors';

function fakeConfig(values: Record<string, string>): ConfigService {
  return {
    getOrThrow: (key: string) => {
      if (!(key in values)) throw new Error(`Missing config: ${key}`);
      return values[key];
    },
    get: (key: string, defaultValue?: string) => (key in values ? values[key] : defaultValue),
  } as unknown as ConfigService;
}

describe('DojahIdentityVerificationProvider', () => {
  const config = fakeConfig({ DOJAH_APP_ID: 'app-id', DOJAH_SECRET_KEY: 'secret' });
  let provider: DojahIdentityVerificationProvider;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    provider = new DojahIdentityVerificationProvider(config);
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('calls the advance BVN endpoint with the correct headers and maps the response, including the new demographic fields', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entity: {
          first_name: 'Jane',
          last_name: 'Doe',
          date_of_birth: '1990-01-01',
          phone_number1: '08000000000',
          image: 'ZmFrZS1waG90bw==',
          gender: 'Female',
          state_of_origin: 'Lagos',
          lga_of_origin: 'Ikeja',
          state_of_residence: 'Abuja',
          lga_of_residence: 'AMAC',
          marital_status: 'Single',
        },
      }),
    });

    const result = await provider.lookupBvn('12345678901');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://sandbox.dojah.io/api/v1/kyc/bvn/advance?bvn=12345678901',
      expect.objectContaining({ headers: { AppId: 'app-id', Authorization: 'secret' }, redirect: 'manual', signal: expect.any(AbortSignal) }),
    );
    expect(result).toEqual({
      firstName: 'Jane',
      lastName: 'Doe',
      dateOfBirth: '1990-01-01',
      phoneNumber: '08000000000',
      photoBase64: 'ZmFrZS1waG90bw==',
      gender: 'Female',
      stateOfOrigin: 'Lagos',
      lgaOfOrigin: 'Ikeja',
      stateOfResidence: 'Abuja',
      lgaOfResidence: 'AMAC',
      maritalStatus: 'Single',
      address: null,
      city: null,
    });
  });

  it('calls the advance NIN endpoint and maps the response, including address fields', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        entity: {
          first_name: 'Jane',
          last_name: 'Doe',
          date_of_birth: '1990-01-01',
          phone_number: '08000000000',
          photo: 'ZmFrZS1waG90bw==',
          gender: 'Female',
          residence_address_line_1: '12 Example Street',
          residence_town: 'Wuse',
        },
      }),
    });

    const result = await provider.lookupNin('12345678901');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://sandbox.dojah.io/api/v1/kyc/nin/advance?nin=12345678901',
      expect.objectContaining({ headers: { AppId: 'app-id', Authorization: 'secret' }, redirect: 'manual', signal: expect.any(AbortSignal) }),
    );
    expect(result.photoBase64).toBe('ZmFrZS1waG90bw==');
    expect(result.gender).toBe('Female');
    expect(result.address).toBe('12 Example Street');
    expect(result.city).toBe('Wuse');
    expect(result.stateOfOrigin).toBeNull();
    expect(result.maritalStatus).toBeNull();
  });

  it.each([
    [404, 'not-found'],
    [400, 'not-found'],
    [401, 'login-refused'],
    [402, 'wallet-empty'],
    [429, 'rate-limited'],
    [503, 'http-503'],
  ])('classifies a %s answer as %s', async (status, expected) => {
    fetchMock.mockResolvedValue({ ok: false, status });
    const error = await provider.lookupBvn('12345678901').catch((e) => e);
    expect(error instanceof IdentityNotFoundError ? 'not-found' : (error as IdentityProviderUnavailableError).reason).toBe(expected);
  });

  it('classifies a network failure, an unreadable answer and missing keys', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(provider.lookupNin('12345678901')).rejects.toMatchObject({ reason: 'unreachable' });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
    await expect(provider.lookupNin('12345678901')).rejects.toMatchObject({ reason: 'bad-response' });
    const unconfigured = new DojahIdentityVerificationProvider(fakeConfig({}));
    await expect(unconfigured.lookupNin('12345678901')).rejects.toMatchObject({ reason: 'not-configured' });
  });

  it('gives a null photo when Dojah sends none', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ entity: { first_name: 'A', last_name: 'B', image: '' } }) });
    await expect(provider.lookupBvn('12345678901')).resolves.toMatchObject({ photoBase64: null });
  });

  it('uses DOJAH_BASE_URL when set (e.g. production)', async () => {
    const prodConfig = fakeConfig({
      DOJAH_APP_ID: 'app-id',
      DOJAH_SECRET_KEY: 'secret',
      DOJAH_BASE_URL: 'https://api.dojah.io',
    });
    const prodProvider = new DojahIdentityVerificationProvider(prodConfig);
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ entity: { first_name: 'A', last_name: 'B', date_of_birth: null, phone_number1: null, image: 'x' } }),
    });

    await prodProvider.lookupBvn('12345678901');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.dojah.io/api/v1/kyc/bvn/advance?bvn=12345678901',
      expect.anything(),
    );
  });
});
