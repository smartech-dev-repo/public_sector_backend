import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { IdentityLookupRecordStore, hashIdentityNumber } from './identity-lookup-record.store';
import { IdentityLookupResult } from './identity-verification-provider.interface';

const DAY_MS = 24 * 60 * 60 * 1000;
const NUMBER = '12345678901';

const result: IdentityLookupResult = {
  firstName: 'Jane',
  lastName: 'Doe',
  dateOfBirth: '1990-01-01',
  phoneNumber: '08000000000',
  photoBase64: 'ZmFrZS1waG90bw==',
  gender: 'Female',
  stateOfOrigin: null,
  lgaOfOrigin: null,
  stateOfResidence: null,
  lgaOfResidence: null,
  maritalStatus: null,
  address: null,
  city: null,
};

describe('IdentityLookupRecordStore', () => {
  let rows: Record<string, any>[];
  let prisma: { identityLookupRecord: { findUnique: jest.Mock; upsert: jest.Mock; update: jest.Mock } };
  let env: Record<string, string | undefined>;
  let errors: string[];

  const store = () => {
    const s = new IdentityLookupRecordStore(
      prisma as unknown as PrismaService,
      { get: (key: string) => env[key] } as unknown as ConfigService,
    );
    (s as any).logger = { error: (m: string) => errors.push(m), warn: (m: string) => errors.push(m) };
    return s;
  };

  beforeEach(() => {
    rows = [];
    env = {};
    errors = [];
    const match = (where: any) => (r: any) =>
      r.lookupType === where.lookupType_identityHash.lookupType &&
      r.identityHash === where.lookupType_identityHash.identityHash;
    prisma = {
      identityLookupRecord: {
        findUnique: jest.fn(async ({ where }) => rows.find(match(where)) ?? null),
        upsert: jest.fn(async ({ where, create, update }) => {
          const row = rows.find(match(where));
          if (row) Object.assign(row, update);
          else rows.push({ id: `row-${rows.length + 1}`, ...create });
        }),
        update: jest.fn(async () => undefined),
      },
    };
  });

  it('stores an answer for 90 days by default, under a hash of the number only', async () => {
    await store().save('NIN', NUMBER, 'adhere', result);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ lookupType: 'NIN', identityHash: hashIdentityNumber(NUMBER), provider: 'adhere' });
    expect(rows[0].expiresAt.getTime() - rows[0].fetchedAt.getTime()).toBe(90 * DAY_MS);
    expect(JSON.stringify(rows[0])).not.toContain(NUMBER);
    await expect(store().find('NIN', NUMBER)).resolves.toEqual(result);
  });

  it('counts each reuse', async () => {
    await store().save('BVN', NUMBER, 'adhere', result);
    await store().find('BVN', NUMBER);
    expect(prisma.identityLookupRecord.update).toHaveBeenCalledWith({
      where: { id: 'row-1' },
      data: { reuseCount: { increment: 1 }, lastUsedAt: expect.any(Date) },
    });
  });

  it('does not serve an answer past its expiry', async () => {
    rows.push({
      id: 'r1', lookupType: 'NIN', identityHash: hashIdentityNumber(NUMBER), result,
      expiresAt: new Date(Date.now() - 1000),
    });
    await expect(store().find('NIN', NUMBER)).resolves.toBeNull();
  });

  it('does not serve a stored answer with no name', async () => {
    rows.push({
      id: 'r1', lookupType: 'NIN', identityHash: hashIdentityNumber(NUMBER),
      result: { ...result, firstName: '', lastName: '' }, expiresAt: new Date(Date.now() + DAY_MS),
    });
    await expect(store().find('NIN', NUMBER)).resolves.toBeNull();
  });

  it('replaces the older answer for the same number', async () => {
    await store().save('NIN', NUMBER, 'adhere', result);
    await store().save('NIN', NUMBER, 'dojah', { ...result, firstName: 'Ada' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: 'dojah', result: { firstName: 'Ada' } });
  });

  it('honours IDENTITY_LOOKUP_RECORD_DAYS, and 0 switches storing off', async () => {
    env.IDENTITY_LOOKUP_RECORD_DAYS = '30';
    await store().save('NIN', NUMBER, 'adhere', result);
    expect(rows[0].expiresAt.getTime() - rows[0].fetchedAt.getTime()).toBe(30 * DAY_MS);

    env.IDENTITY_LOOKUP_RECORD_DAYS = '0';
    await expect(store().find('NIN', NUMBER)).resolves.toBeNull();
    await store().save('BVN', NUMBER, 'adhere', result);
    expect(rows).toHaveLength(1);
  });

  it('falls back to 90 days on an unreadable setting', () => {
    env.IDENTITY_LOOKUP_RECORD_DAYS = 'ninety';
    expect(store().recordDays()).toBe(90);
  });

  it("treats a database failure as a miss, and logs no one's details", async () => {
    const leaky = Object.assign(new Error(`Invalid invocation: { firstName: "Jane", nin: "${NUMBER}" }`), {
      code: 'P2009',
    });
    prisma.identityLookupRecord.findUnique.mockRejectedValueOnce(leaky);
    prisma.identityLookupRecord.upsert.mockRejectedValueOnce(leaky);

    await expect(store().find('NIN', NUMBER)).resolves.toBeNull();
    await expect(store().save('NIN', NUMBER, 'adhere', result)).resolves.toBeUndefined();

    expect(errors).toEqual([
      '[identity][lookup-record] NIN read failed: P2009',
      '[identity][lookup-record] NIN save failed: P2009',
    ]);
  });
});
