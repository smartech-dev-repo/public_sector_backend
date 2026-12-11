import { Logger } from '@nestjs/common';

/** How long a third-party call may take before it is abandoned. */
export const OUTBOUND_TIMEOUT_MS = 15_000;

export interface OutboundFetchInit extends Omit<
  RequestInit,
  'redirect' | 'signal'
> {
  timeoutMs?: number;
  /**
   * Try again when the connection itself couldn't be opened in time (UND_ERR_CONNECT_TIMEOUT),
   * for as long as `timeoutMs` allows. Safe even for charged calls: nothing was sent, so the
   * provider can't have acted on the request. Any other failure is thrown as before.
   */
  retryConnectTimeouts?: boolean;
}

/** Below this much time left, a retry couldn't finish anyway. */
const MIN_RETRY_WINDOW_MS = 2_000;

/**
 * fetch() for server-to-server calls to a fixed third party (KYC, SMS, push).
 *
 * Redirects are never followed: several of these calls carry secrets in headers or the body,
 * and a redirect would replay them to wherever the 3xx points. A redirect is treated as a
 * failure instead. The call is also bounded by a timeout, so a hung provider can't tie up
 * the request that triggered it. Retries, when asked for, stay within that same timeout.
 */
export async function outboundFetch(
  url: string,
  init: OutboundFetchInit = {},
): Promise<Response> {
  const { timeoutMs = OUTBOUND_TIMEOUT_MS, retryConnectTimeouts = false, ...rest } = init;
  const deadline = Date.now() + timeoutMs;
  let res: Response | undefined;
  for (let attempt = 1; !res; attempt++) {
    try {
      res = await fetch(url, {
        ...rest,
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
    } catch (error) {
      const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
      if (
        retryConnectTimeouts &&
        code === 'UND_ERR_CONNECT_TIMEOUT' &&
        deadline - Date.now() > MIN_RETRY_WINDOW_MS
      ) {
        new Logger('OutboundFetch').warn(
          `[outbound][retry:connect-timeout] ${rest.method ?? 'GET'} ${new URL(url).host} attempt ${attempt}`,
        );
        continue;
      }
      throw error;
    }
  }
  if (res.status >= 300 && res.status < 400) {
    // Drain the body so the connection is released.
    await res.body?.cancel().catch(() => undefined);
    throw new Error(
      `${new URL(url).host} answered with a redirect (${res.status}); not followed`,
    );
  }
  return res;
}
