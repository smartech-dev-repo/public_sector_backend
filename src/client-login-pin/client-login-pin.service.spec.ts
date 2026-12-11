import * as bcrypt from 'bcrypt';
import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ApprovalRequest, ClientStatus, OnboardingStep } from '../generated/prisma/client';
import { ApprovalHandler } from '../approvals/approvals.service';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { CLIENT_PIN_CHANGE, CLIENT_PIN_ENABLE, CLIENT_PIN_SETUP, ClientLoginPinService } from './client-login-pin.service';

const admin: JwtPayload = { sub: 'maker-1', type: 'admin', permissions: ['client-pins:manage', 'clients:all-records'] } as JwtPayload;
const ippis = {
  id: 'ippis-1',
  staffId: 'IPP123',
  employeeName: 'ADA OKAFOR',
  agency: 'Ministry of Works',
  phone: '8031234567',
  bankName: 'Bank',
  accountNumber: '0123456789',
  employeeStatus: 'ACTIVE',
  legacyId: null,
  maritalStatus: 'Single',
};

function setup() {
  const handlers = new Map<string, ApprovalHandler>();
  const prisma = {
    ippisRecord: { findUnique: jest.fn().mockResolvedValue(ippis) },
    clientOnboarding: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    client: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'client-1', phone: '+2348031234567', assignedAdminId: 'maker-1' }),
      update: jest.fn().mockResolvedValue({}),
      count: jest.fn().mockResolvedValue(1),
    },
    clientLoginPin: {
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation((run: (tx: typeof prisma) => unknown) => run(prisma));
  const approvals = {
    submit: jest.fn().mockResolvedValue({ pendingApproval: true, approvalId: 'appr-1', status: 'PENDING' }),
    register: jest.fn((action: string, handler: ApprovalHandler) => handlers.set(action, handler)),
    pendingFor: jest.fn().mockResolvedValue(new Map()),
  };
  const audit = { recordSafely: jest.fn().mockResolvedValue(undefined) };
  const sessions = { revokeAllForPrincipal: jest.fn().mockResolvedValue(undefined) };
  const service = new ClientLoginPinService(prisma as never, approvals as never, audit as never, sessions as never);
  service.registerApprovalHandlers();
  const approval = (action: string, targetId: string) =>
    ({ id: 'appr-1', action, targetId, requestedById: 'maker-1' }) as ApprovalRequest;
  return { prisma, approvals, audit, sessions, service, handlers, approval };
}

describe('ClientLoginPinService', () => {
  describe('requestSetup', () => {
    it('sends the set-up for approval with only a hash of the PIN', async () => {
      const { service, approvals } = setup();
      await service.requestSetup(admin, 'ippis-1', '284917');

      const submission = approvals.submit.mock.calls[0][0];
      expect(submission).toMatchObject({
        action: CLIENT_PIN_SETUP,
        requiredPermission: 'approvals:client-pins',
        targetType: 'IppisRecord',
        targetId: 'ippis-1',
        requestedById: 'maker-1',
      });
      expect(JSON.stringify(submission)).not.toContain('284917');
      expect(await bcrypt.compare('284917', submission.payload.pinHash)).toBe(true);
    });

    it('refuses a guessable PIN before anything is sent', async () => {
      const { service, approvals } = setup();
      await expect(service.requestSetup(admin, 'ippis-1', '123456')).rejects.toThrow('harder to guess');
      expect(approvals.submit).not.toHaveBeenCalled();
    });

    it('refuses an IPPIS record without a valid phone', async () => {
      const { service, prisma } = setup();
      prisma.ippisRecord.findUnique.mockResolvedValue({ ...ippis, phone: '123' });
      await expect(service.requestSetup(admin, 'ippis-1', '284917')).rejects.toThrow(UnprocessableEntityException);
    });

    it('refuses when the phone belongs to a client onboarded on another IPPIS record', async () => {
      const { service, prisma } = setup();
      prisma.client.findUnique.mockResolvedValue({ id: 'client-9', phone: '+2348031234567', onboarding: { ippisRecordId: 'ippis-other' }, loginPin: null });
      await expect(service.requestSetup(admin, 'ippis-1', '284917')).rejects.toThrow('another IPPIS record');
    });

    it('refuses a client who already has a PIN', async () => {
      const { service, prisma } = setup();
      prisma.client.findUnique.mockResolvedValue({ id: 'client-1', phone: '+2348031234567', onboarding: null, loginPin: { enabled: true } });
      await expect(service.requestSetup(admin, 'ippis-1', '284917')).rejects.toThrow(ConflictException);
    });

    it("hides a client outside the admin's record scope", async () => {
      const { service, prisma } = setup();
      prisma.client.findUnique.mockResolvedValue({ id: 'client-1', phone: '+2348031234567', onboarding: null, loginPin: null });
      prisma.client.count.mockResolvedValue(0);
      const scoped = { ...admin, permissions: ['client-pins:manage'] } as JwtPayload;
      await expect(service.requestSetup(scoped, 'ippis-1', '284917')).rejects.toThrow(NotFoundException);
    });
  });

  describe('approved set-up', () => {
    it('creates the client, skips onboarding, verifies them and switches the PIN on', async () => {
      const { prisma, handlers, approval, audit } = setup();
      const pinHash = await bcrypt.hash('284917', 4);
      await handlers.get(CLIENT_PIN_SETUP)!({ pinHash }, approval(CLIENT_PIN_SETUP, 'ippis-1'), 'checker-1');

      expect(prisma.client.create).toHaveBeenCalledWith({
        data: { phone: '+2348031234567', createdById: 'maker-1', assignedAdminId: 'maker-1' },
      });
      expect(prisma.clientOnboarding.create.mock.calls[0][0].data).toMatchObject({
        clientId: 'client-1',
        ippisRecordId: 'ippis-1',
        step: OnboardingStep.COMPLETED,
        onboardingBypassedById: 'maker-1',
      });
      expect(prisma.client.update).toHaveBeenCalledWith({ where: { id: 'client-1' }, data: { status: ClientStatus.VERIFIED } });
      expect(prisma.clientLoginPin.create.mock.calls[0][0].data).toMatchObject({
        clientId: 'client-1',
        pinHash,
        enabled: true,
        requestedById: 'maker-1',
        approvedById: 'checker-1',
      });
      expect(audit.recordSafely).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'client.login_pin.set_up', targetId: 'client-1', metadata: expect.objectContaining({ onboardingBypassed: true }) }),
      );
    });

    it('finishes a half-done onboarding on the same IPPIS record', async () => {
      const { prisma, handlers, approval } = setup();
      prisma.clientOnboarding.findUnique.mockResolvedValue({ clientId: 'client-2' });
      prisma.client.findUnique.mockResolvedValue({
        id: 'client-2',
        phone: '+2348031234567',
        assignedAdminId: 'other-admin',
        onboarding: { ippisRecordId: 'ippis-1', step: OnboardingStep.IDENTITY_SUBMITTED },
        loginPin: null,
      });
      await handlers.get(CLIENT_PIN_SETUP)!({ pinHash: '$2b$04$x' }, approval(CLIENT_PIN_SETUP, 'ippis-1'), 'checker-1');

      expect(prisma.client.create).not.toHaveBeenCalled();
      expect(prisma.clientOnboarding.update.mock.calls[0][0].data).toMatchObject({ step: OnboardingStep.COMPLETED });
      // The client keeps the admin who already owns them.
      expect(prisma.client.update).toHaveBeenCalledWith({ where: { id: 'client-2' }, data: { status: ClientStatus.VERIFIED } });
    });

    it('fails when the client got a PIN while the request waited', async () => {
      const { prisma, handlers, approval } = setup();
      prisma.client.findUnique.mockResolvedValue({ id: 'client-1', phone: '+2348031234567', onboarding: null, loginPin: { enabled: true } });
      await expect(
        handlers.get(CLIENT_PIN_SETUP)!({ pinHash: '$2b$04$x' }, approval(CLIENT_PIN_SETUP, 'ippis-1'), 'checker-1'),
      ).rejects.toThrow(ConflictException);
      expect(prisma.clientLoginPin.create).not.toHaveBeenCalled();
    });
  });

  it('an approved PIN change replaces the hash, clears the lock and signs the client out', async () => {
    const { prisma, handlers, approval, sessions } = setup();
    await handlers.get(CLIENT_PIN_CHANGE)!({ pinHash: '$2b$04$new' }, approval(CLIENT_PIN_CHANGE, 'client-1'), 'checker-1');
    expect(prisma.clientLoginPin.updateMany.mock.calls[0][0]).toMatchObject({
      where: { clientId: 'client-1' },
      data: { pinHash: '$2b$04$new', failedAttempts: 0, lockedUntil: null, approvedById: 'checker-1' },
    });
    expect(sessions.revokeAllForPrincipal).toHaveBeenCalledWith('CLIENT', 'client-1', 'login_pin_changed');
  });

  it('an approved re-enable fails if the PIN was already enabled meanwhile', async () => {
    const { prisma, handlers, approval } = setup();
    prisma.clientLoginPin.updateMany.mockResolvedValue({ count: 0 });
    await expect(handlers.get(CLIENT_PIN_ENABLE)!({}, approval(CLIENT_PIN_ENABLE, 'client-1'), 'checker-1')).rejects.toThrow(ConflictException);
  });

  it('disabling is immediate, signs the client out and is audited with the reason', async () => {
    const { service, prisma, sessions, audit, approvals } = setup();
    prisma.client.findUnique.mockResolvedValue({ phone: '+2348031234567', onboarding: { employeeName: 'ADA' }, loginPin: { enabled: true } });
    await expect(service.disable(admin, 'client-1', ' Lost phone ')).resolves.toEqual({ enabled: false });
    expect(prisma.clientLoginPin.update.mock.calls[0][0].data).toMatchObject({ enabled: false, disabledById: 'maker-1', disabledReason: 'Lost phone' });
    expect(sessions.revokeAllForPrincipal).toHaveBeenCalledWith('CLIENT', 'client-1', 'login_pin_disabled');
    expect(audit.recordSafely).toHaveBeenCalledWith(expect.objectContaining({ action: 'client.login_pin.disabled', metadata: { reason: 'Lost phone' } }));
    expect(approvals.submit).not.toHaveBeenCalled();
  });
});
