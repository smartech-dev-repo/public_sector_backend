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

/** Recorded (and emailed to the alert recipients) when the provider can't answer a lookup. */
export const IDENTITY_PROVIDER_FAILED_ACTION = 'identity.provider_failed';

/** What a client, agent or admin sees when the provider is down. It never names the provider. */
export const IDENTITY_UNAVAILABLE_MESSAGE =
  "Identity verification can't be completed right now. Please try again later.";

type LookupKind = 'BVN' | 'NIN';

/**
 * BVN and NIN lookups through the one provider chosen by IDENTITY_VERIFICATION_PROVIDER.
 *
 * There is no failover: when the provider can't answer, the lookup stops, the caller gets a
 * neutral "try again later" (503), and the failure is recorded so the alert recipients are
 * emailed (at most once per provider every 30 minutes; see AuditAlertService). A number the
 * provider has no record of is the caller's to fix (422).
 */
@Injectable()
export class IdentityVerificationService {
  private readonly logger = new Logger(IdentityVerificationService.name);

  constructor(
    @Inject(IDENTITY_VERIFICATION_PROVIDERS) private readonly providers: IdentityVerificationProvider[],
    private readonly auditLogService: AuditLogService,
  ) {}

  lookupBvn(bvn: string): Promise<IdentityLookupResult> {
    return this.lookup('BVN', (provider) => provider.lookupBvn(bvn));
  }

  lookupNin(nin: string): Promise<IdentityLookupResult> {
    return this.lookup('NIN', (provider) => provider.lookupNin(nin));
  }

  private async lookup(
    kind: LookupKind,
    run: (provider: IdentityVerificationProvider) => Promise<IdentityLookupResult>,
  ): Promise<IdentityLookupResult> {
    const provider = this.providers[0];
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
