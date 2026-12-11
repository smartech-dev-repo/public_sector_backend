import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  IdentityLookupResult,
  IdentityVerificationProvider,
} from './identity-verification-provider.interface';
import {
  IDENTITY_LOOKUP_TIMEOUT_MS,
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

/** The first non-empty string among `keys`; Adhere's field names differ between lookups. */
const pick = (data: Record<string, unknown>, ...keys: string[]): string | null => {
  for (const key of keys) {
    const value = text(data[key]);
    if (value) return value;
  }
  return null;
};

/** Adhere's message for the log: short, with any number long enough to be a BVN/NIN/phone hidden. */
const loggable = (value: unknown): string | null =>
  typeof value === 'string' ? value.replace(/\d{6,}/g, '[number]').slice(0, 200) : null;

/**
 * Adhere (SmartComply) BVN and NIN lookups. Same calls as Camco and smartech-saas use:
 * POST a JSON body to a path ending in a slash, `x-access-token: <secret key>`.
 *
 * Adhere has no sandbox and charges every call, so a call is retried only when the connection
 * couldn't be opened (nothing was sent). Successful answers are stored and reused for 90 days
 * (IdentityLookupRecordStore), so a number is normally charged once. Its BVN lookup
 * documents no photo; one is used when the answer happens to carry it, and otherwise the
 * face match falls back to the NIN photo.
 */
@Injectable()
export class AdhereIdentityVerificationProvider implements IdentityVerificationProvider {
  readonly name = 'adhere';
  private readonly logger = new Logger(AdhereIdentityVerificationProvider.name);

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
    const started = Date.now();
    // One line per (charged) call, for diagnosing production: endpoint, HTTP status, Adhere's
    // status and message, duration. Never the key, the number or the person's data.
    const log = (httpStatus: number | string, providerStatus: unknown, message: unknown) =>
      this.logger.log(
        `[identity][adhere] POST ${path} -> ${httpStatus} status=${JSON.stringify(text(providerStatus))} ` +
          `${Date.now() - started}ms message=${JSON.stringify(loggable(message))}`,
      );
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
        timeoutMs: IDENTITY_LOOKUP_TIMEOUT_MS,
        retryConnectTimeouts: true,
      });
    } catch (error) {
      const failure = networkFailure(error);
      log('failed', null, failure.reason);
      throw failure;
    }

    let payload: any;
    try {
      payload = await response.json();
    } catch {
      log(response.status, null, 'response was not JSON');
      throw new IdentityProviderUnavailableError(
        response.ok ? 'bad-response' : `http-${response.status}`,
      );
    }
    const message = text(payload?.message) ?? '';
    log(response.status, payload?.status, message);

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

  /**
   * A successful answer with no name means Adhere's shape changed, not that the number is wrong:
   * report it as a provider failure (admins are alerted) instead of telling the person to recheck.
   */
  private requireName(data: Record<string, unknown>, first: string | null, last: string | null) {
    if (first || last) return;
    this.logger.warn(
      `[identity][adhere] answer had no name; fields present: ${Object.keys(data).sort().join(',')}`,
    );
    throw new IdentityProviderUnavailableError('bad-response');
  }

  async lookupBvn(bvn: string): Promise<IdentityLookupResult> {
    // DOC: v3/kyc/nigeria/BVN. The live answer uses camelCase; the other spellings are fallbacks.
    const data = await this.post('/api/onboarding/nigeria_kyc/bvn/', { bvn });
    const firstName = pick(data, 'firstName', 'firstname', 'first_name');
    const lastName = pick(data, 'lastName', 'lastname', 'surname', 'last_name');
    this.requireName(data, firstName, lastName);
    return {
      firstName: firstName ?? '',
      lastName: lastName ?? '',
      dateOfBirth: toIsoDate(pick(data, 'dateOfBirth', 'birthdate', 'date_of_birth')),
      phoneNumber: pick(data, 'phoneNumber1', 'phoneNumber', 'phone_number1', 'phone_number'),
      // Not in the documented answer; used when present.
      photoBase64: photoOrNull(pick(data, 'image', 'photo', 'base64Image')),
      gender: pick(data, 'gender'),
      stateOfOrigin: pick(data, 'stateOfOrigin', 'state_of_origin'),
      lgaOfOrigin: pick(data, 'lgaOfOrigin', 'lga_of_origin'),
      stateOfResidence: pick(data, 'stateOfResidence', 'state_of_residence'),
      lgaOfResidence: pick(data, 'lgaOfResidence', 'lga_of_residence'),
      maritalStatus: pick(data, 'maritalStatus', 'marital_status'),
      address: pick(data, 'residentialAddress', 'residential_address'),
      city: null,
    };
  }

  async lookupNin(nin: string): Promise<IdentityLookupResult> {
    // DOC: v3/kyc/nigeria/nin. Adhere has answered in two shapes, both read here: NIMC's
    // lowercase names (firstname, surname, birthdate dd-mm-yyyy, telephoneno, photo, residence_*),
    // and, on Camco's production on 11 Dec 2026, camelCase (firstName, lastName, dateOfBirth,
    // telephoneNo, phone, photo, residenceAddress, state, city).
    const data = await this.post('/api/onboarding/nigeria_kyc/nin/', {
      nin,
    });
    const firstName = pick(data, 'firstname', 'firstName', 'first_name');
    const lastName = pick(data, 'surname', 'lastName', 'last_name');
    this.requireName(data, firstName, lastName);
    return {
      firstName: firstName ?? '',
      lastName: lastName ?? '',
      dateOfBirth: toIsoDate(pick(data, 'birthdate', 'dateOfBirth', 'date_of_birth')),
      phoneNumber: pick(data, 'telephoneno', 'telephoneNo', 'phone'),
      photoBase64: photoOrNull(pick(data, 'photo', 'image')),
      gender: pick(data, 'gender'),
      stateOfOrigin: pick(data, 'self_origin_state', 'birthstate', 'birthState'),
      lgaOfOrigin: pick(data, 'self_origin_lga', 'birthlga', 'birthLga'),
      stateOfResidence: pick(data, 'residence_state', 'residenceState', 'state'),
      lgaOfResidence: pick(data, 'residence_lga', 'residenceLga'),
      maritalStatus: pick(data, 'maritalstatus', 'maritalStatus'),
      address: pick(data, 'residence_address', 'residenceAddress'),
      city: pick(data, 'residence_town', 'residenceTown', 'city', 'residence_lga', 'residenceLga'),
    };
  }
}
