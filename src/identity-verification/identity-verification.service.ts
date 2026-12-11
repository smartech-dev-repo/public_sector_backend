import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AuditActorType } from '../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import {
  IDENTITY_VERIFICATION_PROVIDERS,
  IdentityLookupResult,
  IdentityVerificationProvider,
} from './identity-verification-provider.interface';
import { IdentityNotFoundError, IdentityProviderUnavailableError } from './identity-lookup-errors';
import { IdentityLookupKind, IdentityLookupRecordStore, hashIdentityNumber } from './identity-lookup-record.store';

/** Recorded (and emailed to the alert recipients) when the provider can't answer a lookup. */
export const IDENTITY_PROVIDER_FAILED_ACTION = 'identity.provider_failed';

/** What a client, agent or admin sees when the provider is down. It never names the provider. */
export const IDENTITY_UNAVAILABLE_MESSAGE =
  "Identity verification can't be completed right now. Please try again later.";

/**
 * BVN and NIN lookups through the one provider chosen by IDENTITY_VERIFICATION_PROVIDER.
 *
 * There is no failover: when the provider can't answer, the lookup stops, the caller gets a
 * neutral "try again later" (503), and the failure is recorded so the alert recipients are
 * emailed (at most once per provider every 30 minutes; see AuditAlertService). A number the
 * provider has no record of is the caller's to fix (422).
 *
 * A successful answer from a real provider is stored and reused for 90 days (see
 * IdentityLookupRecordStore), and two identical lookups running at once share one provider call,
 * so a number is normally paid for once. The mock provider's answers are never stored or reused.
 */
@Injectable()
export class IdentityVerificationService {
  private readonly logger = new Logger(IdentityVerificationService.name);

  constructor(
    @Inject(IDENTITY_VERIFICATION_PROVIDERS) private readonly providers: IdentityVerificationProvider[],
    private readonly auditLogService: AuditLogService,
    private readonly records: IdentityLookupRecordStore,
  ) {}

  /** Provider calls under way, by kind and number hash: a second identical lookup waits for the first. */
  private readonly inFlight = new Map<string, Promise<IdentityLookupResult>>();

  lookupBvn(bvn: string): Promise<IdentityLookupResult> {
    return this.lookup('BVN', bvn, (provider) => provider.lookupBvn(bvn));
  }

  lookupNin(nin: string): Promise<IdentityLookupResult> {
    return this.lookup('NIN', nin, (provider) => provider.lookupNin(nin));
  }

  private async lookup(
    kind: IdentityLookupKind,
    number: string,
    run: (provider: IdentityVerificationProvider) => Promise<IdentityLookupResult>,
  ): Promise<IdentityLookupResult> {
    const provider = this.providers[0];
    if (provider.name === 'mock') return this.ask(kind, provider, run);

    const stored = await this.records.find(kind, number);
    if (stored) return stored;

    const key = `${kind}:${hashIdentityNumber(number)}`;
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = run(provider)
        .then(async (result) => {
          await this.records.save(kind, number, provider.name, result);
          return result;
        })
        .finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }
    const call = pending;
    return this.ask(kind, provider, () => call);
  }

  /** Runs the provider call and turns its failures into what the caller sees (422 or 503). */
  private async ask(
    kind: IdentityLookupKind,
    provider: IdentityVerificationProvider,
    run: (provider: IdentityVerificationProvider) => Promise<IdentityLookupResult>,
  ): Promise<IdentityLookupResult> {
    try {
      return await run(provider);
    } catch (error) {
      if (error instanceof IdentityNotFoundError) {
        throw new UnprocessableEntityException(
          `We couldn't find a record for this ${kind}. Check the number and try again.`,
        );
      }
      const reason = error instanceof IdentityProviderUnavailableError ? error.reason : 'unexpected-error';
      // Never the number or the provider's raw answer: these lines and the alert go to admins only.
      this.logger.warn(`${kind} lookup at "${provider.name}" failed: ${reason}`);
      await this.auditLogService
        .record({
          actorType: AuditActorType.SYSTEM,
          action: IDENTITY_PROVIDER_FAILED_ACTION,
          metadata: { provider: provider.name, lookup: kind, reason },
        })
        .catch((auditError: unknown) =>
          this.logger.error(`Could not record the ${kind} provider failure: ${(auditError as Error)?.message}`),
        );
      throw new ServiceUnavailableException(IDENTITY_UNAVAILABLE_MESSAGE);
    }
  }
}
