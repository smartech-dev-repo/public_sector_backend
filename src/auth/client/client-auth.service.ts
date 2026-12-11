import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { OtpService } from '../../otp/otp.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TokenService } from '../token.service';
import { SessionService } from '../../session/session.service';
import { AuditLogService } from '../../audit/audit-log.service';
import { AuditActorType, SessionPrincipalType } from '../../generated/prisma/client';
import { isUniqueConstraintError } from '../../common/is-unique-constraint-error.util';
import { ippisPhoneFilter } from '../../common/normalize-nigerian-phone.util';
import { DeviceBindingService } from '../../devices/device-binding.service';
import { SignInMetadata } from '../../common/request-metadata.util';
import { LOGIN_PIN_LOCK_MINUTES, LOGIN_PIN_MAX_ATTEMPTS } from '../../client-login-pin/login-pin.util';

/** How a client signs in: an SMS code, or (when an admin set one up) phone + PIN. */
export type ClientLoginMethod = 'OTP' | 'PIN';

/** Compared against when there is no PIN, so a wrong phone takes as long as a wrong PIN. */
const NO_PIN_HASH = '$2b$12$WC1yJ28eKofEjRq1anAs9e1FNnHhmTLPBQbDecnZ8q/CWYsbHklka'; // hash of random bytes nobody knows
const WRONG_PIN_MESSAGE = 'Wrong phone number or PIN';

@Injectable()
export class ClientAuthService {
  constructor(
    private readonly otpService: OtpService,
    private readonly prisma: PrismaService,
    private readonly tokenService: TokenService,
    private readonly sessionService: SessionService,
    private readonly auditLogService: AuditLogService,
    private readonly deviceBinding?: DeviceBindingService,
  ) {}

  async requestOtp(
    phone: string,
    email?: string,
  ): Promise<{ mockCode?: string; emailSent: boolean; loginMethod: ClientLoginMethod }> {
    const existingClient = await this.prisma.client.findUnique({
      where: { phone },
      include: { loginPin: { select: { enabled: true } } },
    });
    // A client with a login PIN signs in with it: no SMS code is sent.
    if (existingClient?.loginPin?.enabled) {
      return { emailSent: false, loginMethod: 'PIN' };
    }
    if (!existingClient) {
      const ippisRecord = await this.prisma.ippisRecord.findFirst({
        where: { phone: ippisPhoneFilter(phone) },
        select: { id: true },
      });
      if (!ippisRecord) {
        throw new UnprocessableEntityException(
          'This phone number is not on any IPPIS record. Use the phone number on your payroll record',
        );
      }
    }

    let effectiveEmail: string | undefined = existingClient?.email ?? undefined;

    if (!effectiveEmail && email) {
      const emailTaken = await this.prisma.client.findUnique({ where: { email } });
      if (emailTaken) {
        throw new ConflictException('This email is already in use');
      }
      effectiveEmail = email;
    }

    const { mockCode } = await this.otpService.request(phone, effectiveEmail);
    return { mockCode, emailSent: Boolean(effectiveEmail), loginMethod: 'OTP' };
  }

  async verifyOtp(phone: string, code: string, meta?: SignInMetadata) {
    const pinClient = await this.prisma.client.findUnique({
      where: { phone },
      select: { loginPin: { select: { enabled: true } } },
    });
    if (pinClient?.loginPin?.enabled) {
      throw new UnauthorizedException('Sign in with your PIN');
    }

    const result = await this.otpService.verify(phone, code);
    if (!result.valid) {
      await this.auditLogService.recordSafely({
        actorType: AuditActorType.CLIENT,
        action: 'client.login.failed',
        metadata: { phone, reason: 'wrong_code' },
      });
      throw new UnauthorizedException('Invalid or expired code');
    }

    let client = await this.prisma.client.upsert({
      where: { phone },
      update: {},
      create: { phone },
    });

    if (result.email && !client.email) {
      try {
        client = await this.prisma.client.update({ where: { id: client.id }, data: { email: result.email } });
      } catch (error) {
        if (!isUniqueConstraintError(error)) {
          throw error;
        }
        // Someone else claimed this email in the window between this
        // client's request and verify calls -- login still succeeds, the
        // email is just silently dropped this time.
      }
    }

    return this.signIn(client.id, 'OTP', meta);
  }

  /**
   * Phone + PIN, for a client an admin set a login PIN up for. Five wrong PINs in a row lock
   * sign-in for 30 minutes. Every refusal says the same thing, whether the phone is unknown, has
   * no PIN or the PIN is wrong.
   */
  async loginWithPin(phone: string, pin: string, meta?: SignInMetadata) {
    const client = await this.prisma.client.findUnique({
      where: { phone },
      select: { id: true, loginPin: { select: { pinHash: true, enabled: true, lockedUntil: true } } },
    });
    const loginPin = client?.loginPin?.enabled ? client.loginPin : null;

    if (!client || !loginPin) {
      await bcrypt.compare(pin, NO_PIN_HASH);
      await this.auditLogService.recordSafely({
        actorType: AuditActorType.CLIENT,
        actorId: client?.id,
        action: 'client.login.failed',
        metadata: { phone, reason: 'no_login_pin' },
      });
      throw new UnauthorizedException(WRONG_PIN_MESSAGE);
    }

    if (loginPin.lockedUntil && loginPin.lockedUntil > new Date()) {
      throw new HttpException(
        `Too many wrong PINs. Try again in ${LOGIN_PIN_LOCK_MINUTES} minutes, or contact support.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!(await bcrypt.compare(pin, loginPin.pinHash))) {
      const { failedAttempts } = await this.prisma.clientLoginPin.update({
        where: { clientId: client.id },
        data: { failedAttempts: { increment: 1 } },
        select: { failedAttempts: true },
      });
      const locked = failedAttempts >= LOGIN_PIN_MAX_ATTEMPTS;
      if (locked) {
        await this.prisma.clientLoginPin.update({
          where: { clientId: client.id },
          data: { failedAttempts: 0, lockedUntil: new Date(Date.now() + LOGIN_PIN_LOCK_MINUTES * 60_000) },
        });
      }
      await this.auditLogService.recordSafely({
        actorType: AuditActorType.CLIENT,
        actorId: client.id,
        action: 'client.login.failed',
        targetType: 'Client',
        targetId: client.id,
        metadata: { reason: 'wrong_pin', ...(locked ? { lockedForMinutes: LOGIN_PIN_LOCK_MINUTES } : {}) },
      });
      throw new UnauthorizedException(WRONG_PIN_MESSAGE);
    }

    const tokens = await this.signIn(client.id, 'PIN', meta);
    await this.prisma.clientLoginPin.update({
      where: { clientId: client.id },
      data: { failedAttempts: 0, lockedUntil: null, lastUsedAt: new Date() },
    });
    return tokens;
  }

  private async signIn(clientId: string, method: ClientLoginMethod, meta?: SignInMetadata) {
    // The credential is right; the phone must be the one linked to this account.
    const device = await this.deviceBinding?.assertSignInDevice('CLIENT', clientId, meta?.device);

    await this.auditLogService.recordSafely({
      actorType: AuditActorType.CLIENT,
      actorId: clientId,
      action: 'client.login.succeeded',
      targetType: 'Client',
      targetId: clientId,
      ...(method === 'PIN' ? { metadata: { method: 'pin' } } : {}),
    });

    const payload = { sub: clientId, type: 'client' as const };

    const refreshToken = await this.sessionService.createSession({
      principalType: SessionPrincipalType.CLIENT,
      principalId: clientId,
      userAgent: meta?.userAgent,
      ip: meta?.ip,
      deviceId: device?.id,
    });

    return {
      accessToken: this.tokenService.signAccessToken(payload),
      refreshToken,
    };
  }
}
