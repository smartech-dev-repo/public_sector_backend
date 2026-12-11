import { ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import {
  IDENTITY_PROVIDER_FAILED_ACTION,
  IDENTITY_UNAVAILABLE_MESSAGE,
  IdentityVerificationService,
} from './identity-verification.service';
import { IdentityLookupResult, IdentityVerificationProvider } from './identity-verification-provider.interface';
import { IdentityNotFoundError, IdentityProviderUnavailableError } from './identity-lookup-errors';
import { AuditLogService } from '../audit/audit-log.service';
import { IdentityLookupRecordStore } from './identity-lookup-record.store';

function fakeProvider(name: string, impl: Partial<IdentityVerificationProvider>): IdentityVerificationProvider {
  return {
    name,
    lookupBvn: impl.lookupBvn ?? jest.fn().mockRejectedValue(new Error('not implemented')),
    lookupNin: impl.lookupNin ?? jest.fn().mockRejectedValue(new Error('not implemented')),
  };
}

const sampleResult: IdentityLookupResult = {
  firstName: 'Jane',
  lastName: 'Doe',
  dateOfBirth: '1990-01-01',
  phoneNumber: '08000000000',
  photoBase64: 'ZmFrZS1waG90bw==',
  gender: 'Female',
  stateOfOrigin: 'Lagos',
  lgaOfOrigin: 'Ikeja',
  stateOfResidence: 'Lagos',
  lgaOfResidence: 'Ikeja',
  maritalStatus: 'Single',
  address: null,
  city: null,
};

describe('IdentityVerificationService', () => {
  let audit: { record: jest.Mock };
  let stored: Map<string, IdentityLookupResult>;
  let records: { find: jest.Mock; save: jest.Mock };
  beforeEach(() => {
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    stored = new Map();
    records = {
      find: jest.fn(async (kind: string, number: string) => stored.get(`${kind}:${number}`) ?? null),
      save: jest.fn(async (kind: string, number: string, _provider: string, result: IdentityLookupResult) => {
        stored.set(`${kind}:${number}`, result);
      }),
    };
  });
  const serviceWith = (provider: IdentityVerificationProvider) =>
    new IdentityVerificationService(
      [provider],
      audit as unknown as AuditLogService,
      records as unknown as IdentityLookupRecordStore,
    );

  it("returns the provider's BVN lookup", async () => {
    const service = serviceWith(fakeProvider('adhere', { lookupBvn: jest.fn().mockResolvedValue(sampleResult) }));
    await expect(service.lookupBvn('12345678901')).resolves.toEqual(sampleResult);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('answers 422 with a fix-the-number message when the provider has no record', async () => {
    const service = serviceWith(fakeProvider('adhere', { lookupNin: jest.fn().mockRejectedValue(new IdentityNotFoundError()) }));
    const error = await service.lookupNin('12345678901').catch((e) => e);
    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect(error.message).toBe("We couldn't find a record for this NIN. Check the number and try again.");
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('stops on a provider failure: 503 without naming the provider, and records it for the admin alert', async () => {
    const provider = fakeProvider('adhere', {
      lookupBvn: jest.fn().mockRejectedValue(new IdentityProviderUnavailableError('wallet-empty')),
    });
    const service = serviceWith(provider);

    const error = await service.lookupBvn('12345678901').catch((e) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error.message).toBe(IDENTITY_UNAVAILABLE_MESSAGE);
    expect(error.message).not.toMatch(/adhere|dojah|wallet/i);
    expect(audit.record).toHaveBeenCalledWith({
      actorType: 'SYSTEM',
      action: IDENTITY_PROVIDER_FAILED_ACTION,
      metadata: { provider: 'adhere', lookup: 'BVN', reason: 'wallet-empty' },
    });
    // The number never reaches the audit trail.
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain('12345678901');
  });

  it('treats an unexpected error as a provider failure too', async () => {
    const service = serviceWith(fakeProvider('dojah', { lookupNin: jest.fn().mockRejectedValue(new TypeError('boom')) }));
    await expect(service.lookupNin('12345678901')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(audit.record.mock.calls[0][0].metadata).toEqual({ provider: 'dojah', lookup: 'NIN', reason: 'unexpected-error' });
  });

  it('still answers 503 when recording the failure fails', async () => {
    audit.record.mockRejectedValue(new Error('db down'));
    const service = serviceWith(fakeProvider('adhere', { lookupBvn: jest.fn().mockRejectedValue(new IdentityProviderUnavailableError('timeout')) }));
    await expect(service.lookupBvn('12345678901')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
  describe('stored lookups', () => {
    it('calls the provider once for a number, then serves the stored answer', async () => {
      const lookupNin = jest.fn().mockResolvedValue(sampleResult);
      const service = serviceWith(fakeProvider('adhere', { lookupNin }));

      await expect(service.lookupNin('12345678901')).resolves.toEqual(sampleResult);
      await expect(service.lookupNin('12345678901')).resolves.toEqual(sampleResult);

      expect(lookupNin).toHaveBeenCalledTimes(1);
      expect(records.save).toHaveBeenCalledWith('NIN', '12345678901', 'adhere', sampleResult);
    });

    it('keeps BVN and NIN answers apart', async () => {
      const lookupBvn = jest.fn().mockResolvedValue(sampleResult);
      const lookupNin = jest.fn().mockResolvedValue({ ...sampleResult, firstName: 'Ada' });
      const service = serviceWith(fakeProvider('adhere', { lookupBvn, lookupNin }));

      await service.lookupBvn('12345678901');
      await expect(service.lookupNin('12345678901')).resolves.toMatchObject({ firstName: 'Ada' });
      expect(lookupNin).toHaveBeenCalledTimes(1);
    });

    it('shares one provider call between identical lookups running at once', async () => {
      let answer!: (r: IdentityLookupResult) => void;
      const lookupBvn = jest.fn(() => new Promise<IdentityLookupResult>((resolve) => (answer = resolve)));
      const service = serviceWith(fakeProvider('adhere', { lookupBvn }));

      const first = service.lookupBvn('12345678901');
      const second = service.lookupBvn('12345678901');
      await new Promise((resolve) => setImmediate(resolve));
      answer(sampleResult);

      await expect(Promise.all([first, second])).resolves.toEqual([sampleResult, sampleResult]);
      expect(lookupBvn).toHaveBeenCalledTimes(1);
    });

    it('stores nothing when the lookup fails, and asks the provider again next time', async () => {
      const lookupNin = jest
        .fn()
        .mockRejectedValueOnce(new IdentityProviderUnavailableError('timeout'))
        .mockResolvedValueOnce(sampleResult);
      const service = serviceWith(fakeProvider('adhere', { lookupNin }));

      await expect(service.lookupNin('12345678901')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(records.save).not.toHaveBeenCalled();
      await expect(service.lookupNin('12345678901')).resolves.toEqual(sampleResult);
      expect(lookupNin).toHaveBeenCalledTimes(2);
    });

    it('never stores or reuses the mock provider\'s invented answers', async () => {
      stored.set('NIN:12345678901', { ...sampleResult, firstName: 'Stored' });
      const lookupNin = jest.fn().mockResolvedValue(sampleResult);
      const service = serviceWith(fakeProvider('mock', { lookupNin }));

      await expect(service.lookupNin('12345678901')).resolves.toEqual(sampleResult);
      expect(records.find).not.toHaveBeenCalled();
      expect(records.save).not.toHaveBeenCalled();
    });
  });
});
