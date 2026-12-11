/**
 * How a provider says a lookup didn't produce a person. The service turns these into what the
 * caller sees; providers never decide user-facing messages.
 */

/**
 * How long one BVN/NIN lookup may take. Adhere can take ~50 s on a number it hasn't looked up
 * before (it is fast afterwards), so this is deliberately long. The apps that call the lookup
 * endpoints wait longer than this (90 s), so the user gets our answer, not their own timeout.
 */
export const IDENTITY_LOOKUP_TIMEOUT_MS = 60_000;

/** The provider answered, and has no record for this number (or rejected it as invalid). */
export class IdentityNotFoundError extends Error {
  constructor(message = 'No record for this number') {
    super(message);
    this.name = 'IdentityNotFoundError';
  }
}

/**
 * Short, fixed reasons a provider couldn't answer. They go to admins (alert email, audit trail),
 * never to clients, and never carry the BVN/NIN or the provider's raw response.
 */
export type ProviderFailureReason =
  | 'not-configured'
  | 'unreachable'
  | 'timeout'
  | 'login-refused'
  | 'wallet-empty'
  | 'rate-limited'
  | 'source-unavailable'
  | 'bad-response'
  | `http-${number}`;

/** The provider couldn't answer (outage, credentials, empty wallet). Nothing is known about the person. */
export class IdentityProviderUnavailableError extends Error {
  constructor(
    readonly reason: ProviderFailureReason,
    message?: string,
  ) {
    super(message ?? `Identity provider unavailable: ${reason}`);
    this.name = 'IdentityProviderUnavailableError';
  }
}

/** A failure of the HTTP call itself (DNS, refused connection, timeout, refused redirect). */
export function networkFailure(
  error: unknown,
): IdentityProviderUnavailableError {
  const name = (error as { name?: string })?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new IdentityProviderUnavailableError('timeout');
  }
  return new IdentityProviderUnavailableError('unreachable');
}

/** Provider dates come in several shapes; stored as YYYY-MM-DD, or null when unreadable. */
export function toIsoDate(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  const months = [
    'jan',
    'feb',
    'mar',
    'apr',
    'may',
    'jun',
    'jul',
    'aug',
    'sep',
    'oct',
    'nov',
    'dec',
  ];
  let y: number, m: number, d: number;
  let match: RegExpMatchArray | null;
  if ((match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/))) {
    [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if (
    (match = raw.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[A-Za-z]*[-\s](\d{4})$/))
  ) {
    [d, m, y] = [
      Number(match[1]),
      months.indexOf(match[2].toLowerCase()) + 1,
      Number(match[3]),
    ];
  } else {
    return null;
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    m < 1 ||
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  )
    return null;
  return date.toISOString().slice(0, 10);
}

/** A base64 photo, without a `data:image/...;base64,` prefix; null when there is none. */
export function photoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const base64 = value.replace(/^data:[^;,]+;base64,/, '').trim();
  return base64.length > 0 ? base64 : null;
}
