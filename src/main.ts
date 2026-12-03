import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { Logger as NestLogger, ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { getPasswordHashRounds } from './common/password-hash.util';
import {
  clientIp,
  resolveBackofficeProxySecret,
  resolveClientIpHeader,
} from './common/client-ip.middleware';

/**
 * The browser sends `Origin: https://host[:port]` and the cors package compares it to each entry
 * exactly, so entries are reduced to that form: quotes, trailing slashes and paths are dropped and
 * the host is lowercased. Commas, semicolons, spaces or new lines all separate entries. An entry
 * that isn't an http(s) URL (e.g. no scheme) is skipped and reported through `warn`.
 */
export function resolveCorsOrigin(
  warn: (message: string) => void = () => undefined,
): boolean | string[] {
  const raw = process.env.CORS_ORIGINS?.trim().replace(/^(['"])(.*)\1$/s, '$2').trim();
  if (!raw) {
    return false;
  }
  if (raw === '*') {
    return true;
  }
  const origins = new Set<string>();
  for (const entry of raw.split(/[\s,;]+/)) {
    const value = entry.replace(/^['"]+|['"]+$/g, '');
    if (!value) continue;
    let url: URL | null = null;
    try {
      url = new URL(value);
    } catch {
      url = null;
    }
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
      warn(`CORS_ORIGINS: skipped "${value}", write it as https://host (or http://host:port)`);
      continue;
    }
    origins.add(url.origin);
  }
  return [...origins];
}

// How many reverse proxies sit in front of the API. Without this, req.ip is the
// proxy's address, so audit logs and per-IP login limits treat everyone as one
// caller. Too high a number lets a caller fake their IP, so it defaults to none.
export function resolveTrustProxyHops(): number {
  const raw = process.env.TRUST_PROXY_HOPS?.trim() || '0';
  const hops = Number(raw);
  if (!Number.isInteger(hops) || hops < 0) {
    throw new Error('TRUST_PROXY_HOPS must be a whole number of 0 or more');
  }
  return hops;
}

async function bootstrap() {
  // Fails fast at boot, before the app accepts any traffic, if
  // PASSWORD_HASH_ROUNDS has been misconfigured to a weak value in
  // production -- a silent runtime landmine otherwise, since a weak hash
  // created while misconfigured stays weak even after the config is fixed.
  getPasswordHashRounds();

  const trustProxyHops = resolveTrustProxyHops();
  const backofficeSecret = resolveBackofficeProxySecret();
  const clientIpHeader = resolveClientIpHeader();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  if (trustProxyHops > 0) {
    app.set('trust proxy', trustProxyHops);
  }
  app.useLogger(app.get(Logger));
  // Before anything reads req.ip: the visitor's real address, from the back office or the edge.
  app.use(clientIp({ backofficeSecret, clientIpHeader }));
  // Lists change constantly, so nothing between here and the browser may serve an old copy.
  app.set('etag', false);
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  const corsLog = new NestLogger('CORS');
  const corsOrigin = resolveCorsOrigin((message) => corsLog.warn(message));
  corsLog.log(
    corsOrigin === true
      ? 'Allowing every origin'
      : corsOrigin === false || corsOrigin.length === 0
        ? 'No origin allowed (CORS_ORIGINS is empty)'
        : `Allowed origins: ${corsOrigin.join(', ')}`,
  );
  app.enableCors({ origin: corsOrigin });
  await app.listen(process.env.PORT ?? 3000);
}
if (require.main === module) {
  bootstrap();
}
