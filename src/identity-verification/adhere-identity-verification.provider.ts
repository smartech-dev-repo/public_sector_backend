import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  IdentityLookupResult,
  IdentityVerificationProvider,
} from './identity-verification-provider.interface';
import {
  IdentityNotFoundError,
  IdentityProviderUnavailableError,
  networkFailure,
  photoOrNull,
  toIsoDate,
} from './identity-lookup-errors';
import { outboundFetch } from '../common/outbound-fetch.util';

const DEFAULT_BASE_URL = 'https://adhere-api.smartcomply.com';

/** Adhere's generic error text, sent both for "no such record" and for "our source is down". */
const CANNOT_BE_PROCESSED = /cannot be processed at the moment/i;
/** An unfunded wallet. The docs say 402, but the live API has answered 400 with this text. */
const WALLET_EMPTY = /(not|n't) have enough money|fund your wallet/i;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/**
 * Adhere (SmartComply) BVN and NIN lookups. Same calls as Camco and smartech-saas use:
 * POST a JSON body to a path ending in a slash, `x-access-token: <secret key>`.
 *
 * Adhere has no sandbox and charges every call, so nothing here retries. Its BVN lookup
 * documents no photo; one is used when the answer happens to carry it, and otherwise the
 * face match falls back to the NIN photo.
 */
@Injectable()
export class AdhereIdentityVerificationProvider implements IdentityVerificationProvider {
  readonly name = 'adhere';

  constructor(private readonly configService: ConfigService) {}

  // Read on first use, not at construction: this provider is always built for DI, and must not
  // break startup when another provider is the active one (see identity-verification.module.ts).
  private secretKey(): string {
    const key = this.configService.get<string>('ADHERE_SECRET_KEY')?.trim();
    if (!key)
      throw new IdentityProviderUnavailableError(
        'not-configured',
        'ADHERE_SECRET_KEY is not set',
      );
    return key;
  }

  private baseUrl(): string {
    return (
      this.configService.get<string>('ADHERE_BASE_URL') || DEFAULT_BASE_URL
    ).replace(/\/+$/, '');
  }

  /** The `data` object of a successful answer; throws the matching lookup error otherwise. */
  private async post(
    path: string,
    body: Record<string, string>,
  ): Promise<Record<string, any>> {
    const secretKey = this.secretKey();
    let response: Response;
    try {
      response = await outboundFetch(`${this.baseUrl()}${path}`, {
        method: 'POST',
        headers: {
          'x-access-token': secretKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw networkFailure(error);
    }

    let payload: any;
    try {
      payload = await response.json();
    } catch {
      throw new IdentityProviderUnavailableError(
        response.ok ? 'bad-response' : `http-${response.status}`,
      );
    }
    const message = text(payload?.message) ?? '';

    if (response.ok && payload?.status === 'success') {
      // Adhere has answered 200 + success with a plain string in `data` when nothing matched.
      if (
        payload.data &&
        typeof payload.data === 'object' &&
        !Array.isArray(payload.data)
      )
        return payload.data;
      if (typeof payload.data === 'string') throw new IdentityNotFoundError();
      throw new IdentityProviderUnavailableError('bad-response');
    }

    const status = response.status;
    if (WALLET_EMPTY.test(message) || status === 402)
      throw new IdentityProviderUnavailableError('wallet-empty');
    if (CANNOT_BE_PROCESSED.test(message))
      throw new IdentityProviderUnavailableError('source-unavailable');
    if (status === 404) throw new IdentityNotFoundError();
    // The number is validated before the call, so a refused request is Adhere rejecting this one.
    if (
      status === 400 ||
      status === 422 ||
      (response.ok && payload?.status === 'failed')
    ) {
      throw new IdentityNotFoundError(message || 'Adhere refused the number');
    }
    if (status === 401 || status === 403)
      throw new IdentityProviderUnavailableError('login-refused');
    if (status === 429)
      throw new IdentityProviderUnavailableError('rate-limited');
    throw new IdentityProviderUnavailableError(
      response.ok ? 'bad-response' : `http-${status}`,
    );
  }

  async lookupBvn(bvn: string): Promise<IdentityLookupResult> {
    // DOC: v3/kyc/nigeria/BVN
    const data = await this.post('/api/onboarding/nigeria_kyc/bvn/', { bvn });
    if (!text(data.firstName) && !text(data.lastName))
      throw new IdentityNotFoundError();
    return {
      firstName: text(data.firstName) ?? '',
      lastName: text(data.lastName) ?? '',
      dateOfBirth: toIsoDate(data.dateOfBirth),
      phoneNumber: text(data.phoneNumber1) ?? text(data.phoneNumber),
      // Not in the documented answer; used when present.
      photoBase64: photoOrNull(data.image ?? data.photo ?? data.base64Image),
      gender: text(data.gender),
      stateOfOrigin: text(data.stateOfOrigin),
      lgaOfOrigin: text(data.lgaOfOrigin),
      stateOfResidence: text(data.stateOfResidence),
      lgaOfResidence: text(data.lgaOfResidence),
      maritalStatus: text(data.maritalStatus),
      address: text(data.residentialAddress),
      city: null,
    };
  }

  async lookupNin(nin: string): Promise<IdentityLookupResult> {
    // DOC: v3/kyc/nigeria/nin
    const data = await this.post('/api/onboarding/nigeria_kyc/nin/', {
      identification_number: nin,
    });
    if (!text(data.firstName) && !text(data.lastName))
      throw new IdentityNotFoundError();
    return {
      firstName: text(data.firstName) ?? '',
      lastName: text(data.lastName) ?? '',
      dateOfBirth: toIsoDate(data.dateOfBirth),
      phoneNumber: text(data.telephoneNo),
      photoBase64: photoOrNull(data.image ?? data.photo),
      gender: text(data.gender),
      stateOfOrigin: text(data.birthState),
      lgaOfOrigin: text(data.birthLga),
      stateOfResidence: text(data.residenceState),
      lgaOfResidence: text(data.residenceLga),
      maritalStatus: text(data.maritalStatus),
      address: text(data.residenceAddress),
      city: text(data.residenceTown) ?? text(data.residenceLga),
    };
  }
}
