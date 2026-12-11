import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { IdentityLookupResult } from './identity-verification-provider.interface';

export type IdentityLookupKind = 'BVN' | 'NIN';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RECORD_DAYS = 90;

/**
 * What to log about a storage failure. Not the message: Prisma's validation errors repeat the
 * query's arguments, which here are the person's details.
 */
const errorCode = (error: unknown): string =>
  String((error as { code?: unknown })?.code ?? (error as { name?: unknown })?.name ?? 'unknown');

/** sha256 of the number: how a stored answer is found without keeping the number in this table. */
export function hashIdentityNumber(number: string): string {
  return createHash('sha256').update(number).digest('hex');
}

/**
 * Successful BVN/NIN answers, kept in IdentityLookupRecord and reused for
 * IDENTITY_LOOKUP_RECORD_DAYS (90 by default; 0 switches storing off) instead of calling the
 * provider again. Adhere can take ~50 s on a number it hasn't seen and charges every call, so
 * a person who retries, or is onboarded again, isn't charged (or kept waiting) twice.
 *
 * Storage problems never fail a lookup: a failed read is a miss and a failed save is logged, and
 * the provider's answer is used either way. Log lines never carry the number or the person's data.
 */
@Injectable()
export class IdentityLookupRecordStore {
  private readonly logger = new Logger(IdentityLookupRecordStore.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  /** Days a stored answer is reused; 0 means answers are neither stored nor reused. */
  recordDays(): number {
    const raw = this.configService.get<string>('IDENTITY_LOOKUP_RECORD_DAYS')?.trim();
    if (!raw) return DEFAULT_RECORD_DAYS;
    const days = Number(raw);
    if (!Number.isInteger(days) || days < 0) {
      this.logger.warn(`IDENTITY_LOOKUP_RECORD_DAYS is not a whole number of days; using ${DEFAULT_RECORD_DAYS}`);
      return DEFAULT_RECORD_DAYS;
    }
    return days;
  }

  /** The stored answer for this number while it is still fresh, or null. */
  async find(kind: IdentityLookupKind, number: string): Promise<IdentityLookupResult | null> {
    if (this.recordDays() === 0) return null;
    const now = new Date();
    let record: { id: string; result: Prisma.JsonValue; expiresAt: Date } | null;
    try {
      record = await this.prisma.identityLookupRecord.findUnique({
        where: { lookupType_identityHash: { lookupType: kind, identityHash: hashIdentityNumber(number) } },
        select: { id: true, result: true, expiresAt: true },
      });
    } catch (error) {
      this.logger.error(`[identity][lookup-record] ${kind} read failed: ${errorCode(error)}`);
      return null;
    }
    if (!record || record.expiresAt <= now) return null;
    const result = record.result as unknown as IdentityLookupResult;
    // Only an answer that names someone is worth reusing (providers already refuse a nameless one).
    if (!result || typeof result !== 'object' || !(result.firstName || result.lastName)) return null;

    // Bookkeeping only: the lookup doesn't wait for it, and a failure changes nothing.
    this.prisma.identityLookupRecord
      .update({ where: { id: record.id }, data: { reuseCount: { increment: 1 }, lastUsedAt: now } })
      .catch(() => undefined);
    return result;
  }

  /** Keep a successful answer, replacing any older one for the same number. */
  async save(kind: IdentityLookupKind, number: string, provider: string, result: IdentityLookupResult): Promise<void> {
    const days = this.recordDays();
    if (days === 0) return;
    const fetchedAt = new Date();
    const data = {
      provider,
      result: result as unknown as Prisma.InputJsonValue,
      fetchedAt,
      expiresAt: new Date(fetchedAt.getTime() + days * DAY_MS),
      lastUsedAt: null,
      reuseCount: 0,
    };
    const identityHash = hashIdentityNumber(number);
    try {
      await this.prisma.identityLookupRecord.upsert({
        where: { lookupType_identityHash: { lookupType: kind, identityHash } },
        create: { lookupType: kind, identityHash, ...data },
        update: data,
      });
    } catch (error) {
      this.logger.error(`[identity][lookup-record] ${kind} save failed: ${errorCode(error)}`);
    }
  }
}
