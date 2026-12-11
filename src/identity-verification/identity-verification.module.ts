import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IdentityVerificationService } from './identity-verification.service';
import { MockIdentityVerificationProvider } from './mock-identity-verification.provider';
import { DojahIdentityVerificationProvider } from './dojah-identity-verification.provider';
import { AdhereIdentityVerificationProvider } from './adhere-identity-verification.provider';
import { IDENTITY_VERIFICATION_PROVIDERS } from './identity-verification-provider.interface';
import { AuditModule } from '../audit/audit.module';
import { IdentityLookupRecordStore } from './identity-lookup-record.store';

/** IDENTITY_VERIFICATION_PROVIDER values. Anything else (or unset) is the mock. */
const REAL_PROVIDERS = ['dojah', 'adhere'] as const;

@Module({
  imports: [AuditModule],
  providers: [
    IdentityVerificationService,
    IdentityLookupRecordStore,
    MockIdentityVerificationProvider,
    DojahIdentityVerificationProvider,
    AdhereIdentityVerificationProvider,
    {
      provide: IDENTITY_VERIFICATION_PROVIDERS,
      // Exactly one active provider, chosen by config. Never a list that mixes the mock with a
      // real provider (a real outage would then "verify" people with invented data), and no
      // automatic switch between real ones: a failure stops the lookup and alerts admins.
      useFactory: (
        configService: ConfigService,
        mock: MockIdentityVerificationProvider,
        dojah: DojahIdentityVerificationProvider,
        adhere: AdhereIdentityVerificationProvider,
      ) => {
        const selected = (configService.get<string>('IDENTITY_VERIFICATION_PROVIDER') ?? 'mock').trim().toLowerCase();
        if (selected === 'dojah') return [dojah];
        if (selected === 'adhere') return [adhere];
        if (selected !== 'mock' || configService.get<string>('NODE_ENV') === 'production') {
          new Logger('IdentityVerificationModule').warn(
            `IDENTITY_VERIFICATION_PROVIDER is "${selected}": using the MOCK provider, which verifies anyone with invented data. ` +
              `Set it to one of: ${REAL_PROVIDERS.join(', ')}.`,
          );
        }
        return [mock];
      },
      inject: [ConfigService, MockIdentityVerificationProvider, DojahIdentityVerificationProvider, AdhereIdentityVerificationProvider],
    },
  ],
  exports: [IdentityVerificationService],
})
export class IdentityVerificationModule {}
