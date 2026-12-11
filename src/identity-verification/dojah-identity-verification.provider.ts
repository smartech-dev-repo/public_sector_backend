import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IdentityLookupResult, IdentityVerificationProvider } from './identity-verification-provider.interface';
import { outboundFetch } from '../common/outbound-fetch.util';
import {
  IDENTITY_LOOKUP_TIMEOUT_MS,
  IdentityNotFoundError,
  IdentityProviderUnavailableError,
  ProviderFailureReason,
  networkFailure,
  photoOrNull,
} from './identity-lookup-errors';

interface DojahBvnEntity {
  first_name: string;
  last_name: string;
  date_of_birth: string | null;
  phone_number1: string | null;
  image: string;
  gender: string | null;
  state_of_origin: string | null;
  lga_of_origin: string | null;
  state_of_residence: string | null;
  lga_of_residence: string | null;
  marital_status: string | null;
}

interface DojahNinEntity {
  first_name: string;
  last_name: string;
  date_of_birth: string | null;
  phone_number: string | null;
  photo: string;
  gender: string | null;
  residence_address_line_1: string | null;
  residence_town: string | null;
}

@Injectable()
export class DojahIdentityVerificationProvider implements IdentityVerificationProvider {
  readonly name = 'dojah';

  constructor(private readonly configService: ConfigService) {}

  private baseUrl(): string {
    return this.configService.get<string>('DOJAH_BASE_URL', 'https://sandbox.dojah.io');
  }

  // Credentials are read lazily (on first use), not in the constructor —
  // same reasoning as every other lazy-init provider in this codebase
  // (S3FileStorageProvider, GcsFileStorageProvider): this provider is
  // always constructed for DI purposes, but shouldn't break app startup
  // when it isn't the active provider (see identity-verification.module.ts).
  private headers(): Record<string, string> {
    return {
      AppId: this.configService.getOrThrow<string>('DOJAH_APP_ID'),
      Authorization: this.configService.getOrThrow<string>('DOJAH_SECRET_KEY'),
    };
  }

  /** The `entity` of a successful answer; throws the matching lookup error otherwise. */
  private async get<T>(path: string): Promise<T> {
    let headers: Record<string, string>;
    try {
      headers = this.headers();
    } catch {
      throw new IdentityProviderUnavailableError('not-configured', 'DOJAH_APP_ID or DOJAH_SECRET_KEY is not set');
    }
    let response: Response;
    try {
      response = await outboundFetch(`${this.baseUrl()}${path}`, {
        headers,
        timeoutMs: IDENTITY_LOOKUP_TIMEOUT_MS,
        retryConnectTimeouts: true,
      });
    } catch (error) {
      throw networkFailure(error);
    }
    // Dojah answers 400/404 for a number it has no record of (or rejects as invalid).
    if (response.status === 400 || response.status === 404) throw new IdentityNotFoundError();
    if (!response.ok) {
      const reason: ProviderFailureReason =
        response.status === 401 || response.status === 403 ? 'login-refused'
          : response.status === 402 ? 'wallet-empty'
            : response.status === 429 ? 'rate-limited'
              : `http-${response.status}`;
      throw new IdentityProviderUnavailableError(reason);
    }
    const body = (await response.json().catch(() => null)) as { entity?: T } | null;
    if (!body?.entity || typeof body.entity !== 'object') throw new IdentityProviderUnavailableError('bad-response');
    return body.entity;
  }

  async lookupBvn(bvn: string): Promise<IdentityLookupResult> {
    const entity = await this.get<DojahBvnEntity>(`/api/v1/kyc/bvn/advance?bvn=${encodeURIComponent(bvn)}`);
    const body = { entity };
    return {
      firstName: body.entity.first_name,
      lastName: body.entity.last_name,
      dateOfBirth: body.entity.date_of_birth,
      phoneNumber: body.entity.phone_number1,
      photoBase64: photoOrNull(body.entity.image),
      gender: body.entity.gender ?? null,
      stateOfOrigin: body.entity.state_of_origin ?? null,
      lgaOfOrigin: body.entity.lga_of_origin ?? null,
      stateOfResidence: body.entity.state_of_residence ?? null,
      lgaOfResidence: body.entity.lga_of_residence ?? null,
      maritalStatus: body.entity.marital_status ?? null,
      address: null,
      city: null,
    };
  }

  async lookupNin(nin: string): Promise<IdentityLookupResult> {
    const entity = await this.get<DojahNinEntity>(`/api/v1/kyc/nin/advance?nin=${encodeURIComponent(nin)}`);
    const body = { entity };
    return {
      firstName: body.entity.first_name,
      lastName: body.entity.last_name,
      dateOfBirth: body.entity.date_of_birth,
      phoneNumber: body.entity.phone_number,
      photoBase64: photoOrNull(body.entity.photo),
      gender: body.entity.gender ?? null,
      stateOfOrigin: null,
      lgaOfOrigin: null,
      stateOfResidence: null,
      lgaOfResidence: null,
      maritalStatus: null,
      address: body.entity.residence_address_line_1 ?? null,
      city: body.entity.residence_town ?? null,
    };
  }
}
