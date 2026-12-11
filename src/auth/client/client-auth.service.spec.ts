import * as bcrypt from 'bcrypt';
import { AuditLogService } from '../../audit/audit-log.service';
import { ConflictException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { ClientAuthService } from './client-auth.service';
import { OtpService } from '../../otp/otp.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TokenService } from '../token.service';
import { SessionService } from '../../session/session.service';

describe('ClientAuthService', () => {
  let service: ClientAuthService;
  let otpService: { request: jest.Mock; verify: jest.Mock };
  let prisma: {
    client: { upsert: jest.Mock; findUnique: jest.Mock; update: jest.Mock };
    ippisRecord: { findFirst: jest.Mock };
    clientLoginPin: { update: jest.Mock };
  };
  let tokenService: TokenService;
  let sessionService: { createSession: jest.Mock };

  let auditLogService: { recordSafely: jest.Mock };

  beforeEach(() => {
    otpService = { request: jest.fn(), verify: jest.fn() };
    prisma = {
      client: {
        upsert: jest.fn(),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
      ippisRecord: { findFirst: jest.fn().mockResolvedValue({ id: 'ippis-1' }) },
      clientLoginPin: { update: jest.fn().mockResolvedValue({ failedAttempts: 1 }) },
    };
    tokenService = {
      signAccessToken: jest.fn().mockReturnValue('access-token'),
    } as unknown as TokenService;
    sessionService = { createSession: jest.fn().mockResolvedValue('refresh-token') };
    auditLogService = { recordSafely: jest.fn().mockResolvedValue(undefined) };
    service = new ClientAuthService(
      otpService as unknown as OtpService,
      prisma as unknown as PrismaService,
      tokenService,
      sessionService as unknown as SessionService,
      auditLogService as unknown as AuditLogService,
    );
  });

  describe('requestOtp', () => {
    it('refuses a new phone that is on no IPPIS record, matching on the local number', async () => {
      prisma.ippisRecord.findFirst.mockResolvedValue(null);

      await expect(service.requestOtp('+2348000000000')).rejects.toThrow(UnprocessableEntityException);

      expect(prisma.ippisRecord.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { phone: { endsWith: '8000000000' } } }),
      );
      expect(otpService.request).not.toHaveBeenCalled();
    });

    it('does not consult IPPIS for an existing client', async () => {
      prisma.client.findUnique.mockResolvedValue({ id: 'client-1', email: null });
      otpService.request.mockResolvedValue({});

      await service.requestOtp('+2348000000000');

      expect(prisma.ippisRecord.findFirst).not.toHaveBeenCalled();
      expect(otpService.request).toHaveBeenCalled();
    });

    it('delegates to OtpService with no email when none is given and no client exists yet', async () => {
      otpService.request.mockResolvedValue({});
      const result = await service.requestOtp('+2348000000000');
      expect(otpService.request).toHaveBeenCalledWith('+2348000000000', undefined);
      expect(result.emailSent).toBe(false);
    });

    it('passes a brand-new email through after confirming it is not already taken', async () => {
      prisma.client.findUnique.mockImplementation(({ where }: { where: { phone?: string; email?: string } }) =>
        Promise.resolve(where.email ? null : null),
      );
      otpService.request.mockResolvedValue({});

      const result = await service.requestOtp('+2348000000000', 'new@example.com');

      expect(otpService.request).toHaveBeenCalledWith('+2348000000000', 'new@example.com');
      expect(result.emailSent).toBe(true);
    });

    it('rejects when the supplied email already belongs to another client', async () => {
      prisma.client.findUnique.mockImplementation(({ where }: { where: { phone?: string; email?: string } }) =>
        Promise.resolve(where.email ? { id: 'other-client', email: where.email } : null),
      );

      await expect(service.requestOtp('+2348000000000', 'taken@example.com')).rejects.toThrow(ConflictException);
      expect(otpService.request).not.toHaveBeenCalled();
    });

    it('ignores a newly-supplied email and uses the existing saved one once a client already has one', async () => {
      prisma.client.findUnique.mockImplementation(({ where }: { where: { phone?: string; email?: string } }) =>
        Promise.resolve(where.phone ? { id: 'client-1', phone: where.phone, email: 'already-saved@example.com' } : null),
      );
      otpService.request.mockResolvedValue({});

      const result = await service.requestOtp('+2348000000000', 'different@example.com');

      expect(otpService.request).toHaveBeenCalledWith('+2348000000000', 'already-saved@example.com');
      expect(result.emailSent).toBe(true);
    });
  });

  describe('verifyOtp', () => {
    it('rejects an invalid OTP', async () => {
      otpService.verify.mockResolvedValue({ valid: false });
      await expect(
        service.verifyOtp('+2348000000000', '000000'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('upserts the Client and issues tokens via SessionService on a valid OTP', async () => {
      otpService.verify.mockResolvedValue({ valid: true });
      prisma.client.upsert.mockResolvedValue({ id: 'client-1', phone: '+2348000000000', email: null });

      const result = await service.verifyOtp('+2348000000000', '123456', {
        userAgent: 'jest',
        ip: '127.0.0.1',
      });

      expect(sessionService.createSession).toHaveBeenCalledWith({
        principalType: 'CLIENT',
        principalId: 'client-1',
        userAgent: 'jest',
        ip: '127.0.0.1',
      });
      expect(result).toEqual({ accessToken: 'access-token', refreshToken: 'refresh-token' });
    });

    it('persists a pending email from the OTP onto a newly-created Client', async () => {
      otpService.verify.mockResolvedValue({ valid: true, email: 'new@example.com' });
      prisma.client.upsert.mockResolvedValue({ id: 'client-1', phone: '+2348000000000', email: null });
      prisma.client.update.mockResolvedValue({ id: 'client-1', phone: '+2348000000000', email: 'new@example.com' });

      await service.verifyOtp('+2348000000000', '123456');

      expect(prisma.client.update).toHaveBeenCalledWith({
        where: { id: 'client-1' },
        data: { email: 'new@example.com' },
      });
    });

    it('does not touch the Client when the OTP carried no pending email', async () => {
      otpService.verify.mockResolvedValue({ valid: true });
      prisma.client.upsert.mockResolvedValue({ id: 'client-1', phone: '+2348000000000', email: null });

      await service.verifyOtp('+2348000000000', '123456');

      expect(prisma.client.update).not.toHaveBeenCalled();
    });

    it('does not overwrite a Client that already has an email', async () => {
      otpService.verify.mockResolvedValue({ valid: true, email: 'new@example.com' });
      prisma.client.upsert.mockResolvedValue({ id: 'client-1', phone: '+2348000000000', email: 'already-saved@example.com' });

      await service.verifyOtp('+2348000000000', '123456');

      expect(prisma.client.update).not.toHaveBeenCalled();
    });

    it('swallows a P2002 race on the email update and still logs the client in', async () => {
      otpService.verify.mockResolvedValue({ valid: true, email: 'raced@example.com' });
      prisma.client.upsert.mockResolvedValue({ id: 'client-1', phone: '+2348000000000', email: null });
      prisma.client.update.mockRejectedValue({ code: 'P2002' });

      const result = await service.verifyOtp('+2348000000000', '123456');

      expect(result).toEqual({ accessToken: 'access-token', refreshToken: 'refresh-token' });
    });

    it('propagates a non-P2002 error from the email update', async () => {
      otpService.verify.mockResolvedValue({ valid: true, email: 'raced@example.com' });
      prisma.client.upsert.mockResolvedValue({ id: 'client-1', phone: '+2348000000000', email: null });
      prisma.client.update.mockRejectedValue(new Error('db down'));

      await expect(service.verifyOtp('+2348000000000', '123456')).rejects.toThrow('db down');
    });
  });

  describe('login PIN', () => {
    const pinHash = bcrypt.hashSync('284917', 4);
    const pinClient = (loginPin: Record<string, unknown> | null) => ({ id: 'client-1', email: null, loginPin });

    it('sends no SMS code to a client with a PIN, and tells the app to ask for it', async () => {
      prisma.client.findUnique.mockResolvedValue(pinClient({ enabled: true }));
      await expect(service.requestOtp('+2348031234567')).resolves.toEqual({ emailSent: false, loginMethod: 'PIN' });
      expect(otpService.request).not.toHaveBeenCalled();
    });

    it('still sends a code when the PIN is disabled', async () => {
      prisma.client.findUnique.mockResolvedValue(pinClient({ enabled: false }));
      otpService.request.mockResolvedValue({});
      await expect(service.requestOtp('+2348031234567')).resolves.toMatchObject({ loginMethod: 'OTP' });
      expect(otpService.request).toHaveBeenCalled();
    });

    it('refuses an SMS code sign-in while the PIN is on', async () => {
      prisma.client.findUnique.mockResolvedValue(pinClient({ enabled: true }));
      await expect(service.verifyOtp('+2348031234567', '1234')).rejects.toThrow('Sign in with your PIN');
      expect(otpService.verify).not.toHaveBeenCalled();
    });

    it('signs in with the right PIN and clears the failure count', async () => {
      prisma.client.findUnique.mockResolvedValue(pinClient({ pinHash, enabled: true, lockedUntil: null }));
      await expect(service.loginWithPin('+2348031234567', '284917')).resolves.toEqual({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
      });
      expect(prisma.clientLoginPin.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ failedAttempts: 0, lockedUntil: null }) }),
      );
      expect(auditLogService.recordSafely).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'client.login.succeeded', metadata: { method: 'pin' } }),
      );
    });

    it.each([
      ['an unknown phone', null],
      ['a client without a PIN', pinClient(null)],
      ['a disabled PIN', pinClient({ pinHash, enabled: false, lockedUntil: null })],
    ])('answers the same for %s', async (_name, client) => {
      prisma.client.findUnique.mockResolvedValue(client);
      await expect(service.loginWithPin('+2348031234567', '284917')).rejects.toThrow('Wrong phone number or PIN');
      expect(sessionService.createSession).not.toHaveBeenCalled();
    });

    it('counts a wrong PIN, and locks sign-in at the fifth', async () => {
      prisma.client.findUnique.mockResolvedValue(pinClient({ pinHash, enabled: true, lockedUntil: null }));
      prisma.clientLoginPin.update.mockResolvedValueOnce({ failedAttempts: 5 });
      await expect(service.loginWithPin('+2348031234567', '999111')).rejects.toThrow(UnauthorizedException);
      expect(prisma.clientLoginPin.update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ data: expect.objectContaining({ failedAttempts: 0, lockedUntil: expect.any(Date) }) }),
      );
      expect(sessionService.createSession).not.toHaveBeenCalled();
    });

    it('refuses even the right PIN while locked', async () => {
      prisma.client.findUnique.mockResolvedValue(pinClient({ pinHash, enabled: true, lockedUntil: new Date(Date.now() + 60_000) }));
      await expect(service.loginWithPin('+2348031234567', '284917')).rejects.toMatchObject({ status: 429 });
      expect(sessionService.createSession).not.toHaveBeenCalled();
    });
  });
});
