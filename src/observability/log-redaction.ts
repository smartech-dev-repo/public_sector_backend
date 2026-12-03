/**
 * Keeps secrets out of the request logs. pino-http attaches the request (and its headers) to
 * every log line written while it is handled, so an access token, a cookie or the back office
 * proxy secret would otherwise land in the logs in full. The value is replaced with
 * REDACTED and the name kept, so a log still shows that the header or parameter was sent.
 */
export const REDACTED = '[REDACTED]';

/** Header and query names that carry credentials or secrets, by pattern so new ones are covered too. */
const SECRET_NAME =
  /auth|token|secret|passw|pwd|api[-_]?key|access[-_]?key|cookie|signature|session|otp|pin\b|bvn|nin\b/i;

/** Device identifiers: personal data, not needed to read a log. */
const PERSONAL_HEADERS = new Set(['x-device-imei', 'x-device-id']);

const isSecret = (name: string) =>
  SECRET_NAME.test(name) || PERSONAL_HEADERS.has(name.toLowerCase());

export function redactHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== 'object') return headers;
  return Object.fromEntries(
    Object.entries(headers as Record<string, unknown>).map(([name, value]) => [
      name,
      isSecret(name) ? REDACTED : value,
    ]),
  );
}

export function redactQuery(query: unknown): unknown {
  if (!query || typeof query !== 'object') return query;
  return Object.fromEntries(
    Object.entries(query as Record<string, unknown>).map(([name, value]) => [
      name,
      isSecret(name) ? REDACTED : value,
    ]),
  );
}

/** The URL with secret query values replaced; the path is left as it is. */
export function redactUrl(url: unknown): unknown {
  if (typeof url !== 'string' || !url.includes('?')) return url;
  const [path, query] = url.split(/\?(.*)/s, 2);
  const redacted = query
    .split('&')
    .map((pair) => {
      const [rawName] = pair.split('=', 1);
      let name = rawName;
      try {
        name = decodeURIComponent(rawName.replace(/\+/g, ' '));
      } catch {
        // A malformed name is checked as it is.
      }
      return pair.includes('=') && isSecret(name)
        ? `${rawName}=${encodeURIComponent(REDACTED)}`
        : pair;
    })
    .join('&');
  return `${path}?${redacted}`;
}

type Serialized = Record<string, unknown> & {
  headers?: unknown;
  url?: unknown;
  query?: unknown;
};

/** pino-http serializers: the request's headers, URL and query, and the response's headers (Set-Cookie). */
export const redactingSerializers = {
  req: (req: Serialized) =>
    req && typeof req === 'object'
      ? {
          ...req,
          headers: redactHeaders(req.headers),
          url: redactUrl(req.url),
          query: redactQuery(req.query),
        }
      : req,
  res: (res: Serialized) =>
    res && typeof res === 'object'
      ? { ...res, headers: redactHeaders(res.headers) }
      : res,
};
