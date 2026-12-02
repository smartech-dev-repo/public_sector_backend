import { ConfigService } from '@nestjs/config';
import { AuditAlertService } from './audit-alert.service';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';

describe('AuditAlertService', () => {
  let email: { send: jest.Mock };
  let prisma: { auditLog: { count: jest.Mock }; alertRecipient: { findMany: jest.Mock } };

  const build = (recipients?: string) =>
    new AuditAlertService(
      prisma as unknown as PrismaService,
      email as unknown as EmailService,
      { get: () => recipients } as unknown as ConfigService,
    );

  beforeEach(() => {
    email = { send: jest.fn().mockResolvedValue(undefined) };
    prisma = { auditLog: { count: jest.fn() }, alertRecipient: { findMany: jest.fn().mockResolvedValue([]) } };
  });

  it('stays silent when no recipients are configured', async () => {
    await build('').evaluate({ action: 'session.reuse_detected', actorType: 'SYSTEM' });
    expect(email.send).not.toHaveBeenCalled();
  });

  it('emails each recipient about a high-risk event', async () => {
    await build('a@x.test, b@x.test').evaluate({ action: 'admin.2fa.disabled', actorType: 'ADMIN', actorId: 'a1', ip: '1.2.3.4' });
    expect(email.send).toHaveBeenCalledTimes(2);
    expect(email.send.mock.calls[0][0].to).toBe('a@x.test');
    expect(email.send.mock.calls[0][0].text).toContain('1.2.3.4');
  });

  it('ignores everyday events', async () => {
    await build('a@x.test').evaluate({ action: 'role.created', actorType: 'ADMIN' });
    expect(email.send).not.toHaveBeenCalled();
  });

  it('alerts once, on the fifth failed sign-in', async () => {
    const event = { action: 'admin.login.failed', actorType: 'ADMIN', metadata: { email: 'a@x.test' } };
    prisma.auditLog.count.mockResolvedValue(4);
    await build('sec@x.test').evaluate(event);
    prisma.auditLog.count.mockResolvedValue(6);
    await build('sec@x.test').evaluate(event);
    expect(email.send).not.toHaveBeenCalled();

    prisma.auditLog.count.mockResolvedValue(5);
    await build('sec@x.test').evaluate(event);
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('alerts once, on the third blocked attempt by the same agent, without naming the client', async () => {
    const event = {
      action: 'agent.client_access.denied',
      actorType: 'AGENT',
      actorId: 'agent-1',
      targetType: 'Client',
      targetId: 'client-secret-id',
      ip: '1.2.3.4',
    };
    prisma.auditLog.count.mockResolvedValue(2);
    await build('sec@x.test').evaluate(event);
    prisma.auditLog.count.mockResolvedValue(4);
    await build('sec@x.test').evaluate(event);
    expect(email.send).not.toHaveBeenCalled();

    prisma.auditLog.count.mockResolvedValue(3);
    await build('sec@x.test').evaluate(event);

    expect(email.send).toHaveBeenCalledTimes(1);
    const message = email.send.mock.calls[0][0];
    expect(message.subject).toContain('blocked');
    expect(message.text).toContain('agent-1');
    expect(message.text).toContain('1.2.3.4');
    expect(JSON.stringify(message)).not.toContain('client-secret-id');
    expect(prisma.auditLog.count.mock.calls[0][0].where.actorId).toBe('agent-1');
  });

  it('alerts once, on the third refused upload from one account, counting by account', async () => {
    const event = { action: 'upload.rejected', actorType: 'CLIENT', actorId: 'client-1', ip: '10.0.0.9' };
    prisma.auditLog.count.mockResolvedValue(2);
    await build('sec@x.test').evaluate(event);
    expect(email.send).not.toHaveBeenCalled();

    prisma.auditLog.count.mockResolvedValue(3);
    await build('sec@x.test').evaluate(event);
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.send.mock.calls[0][0].subject).toBe('Security alert: 3 refused file uploads from one account in 15 minutes');
    expect(prisma.auditLog.count.mock.calls[1][0].where).toMatchObject({ action: 'upload.rejected', actorId: 'client-1' });

    prisma.auditLog.count.mockResolvedValue(4);
    await build('sec@x.test').evaluate(event);
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('counts refused uploads by IP for applicants who are not signed in', async () => {
    prisma.auditLog.count.mockResolvedValue(3);
    await build('sec@x.test').evaluate({ action: 'upload.rejected', actorType: 'SYSTEM', ip: '203.0.113.5' });
    expect(prisma.auditLog.count.mock.calls[0][0].where).toMatchObject({ action: 'upload.rejected', ip: '203.0.113.5' });
    expect(prisma.auditLog.count.mock.calls[0][0].where).not.toHaveProperty('actorId');
    expect(email.send.mock.calls[0][0].subject).toContain('from one IP address');
  });

  it('emails a service alert on the first identity provider failure in 30 minutes, with what to do', async () => {
    const event = {
      action: 'identity.provider_failed',
      actorType: 'SYSTEM',
      ip: '10.0.0.1',
      metadata: { provider: 'adhere', lookup: 'BVN', reason: 'wallet-empty' },
    };
    prisma.auditLog.count.mockResolvedValue(1);
    await build('ops@x.test').evaluate(event);

    expect(email.send).toHaveBeenCalledTimes(1);
    const sent = email.send.mock.calls[0][0];
    expect(sent.subject).toBe('Service alert: BVN/NIN lookups are failing at the identity provider (adhere)');
    expect(sent.text).toContain('Check: BVN');
    expect(sent.text).toContain('The wallet at the provider is empty. Fund it to resume lookups.');
    expect(sent.text).not.toContain('10.0.0.1');
    expect(prisma.auditLog.count.mock.calls[0][0].where).toMatchObject({
      action: 'identity.provider_failed',
      metadata: { path: ['provider'], equals: 'adhere' },
    });

    prisma.auditLog.count.mockResolvedValue(2);
    await build('ops@x.test').evaluate(event);
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('explains an HTTP error reason from the provider', async () => {
    prisma.auditLog.count.mockResolvedValue(1);
    await build('ops@x.test').evaluate({
      action: 'identity.provider_failed',
      actorType: 'SYSTEM',
      metadata: { provider: 'dojah', lookup: 'NIN', reason: 'http-503' },
    });
    expect(email.send.mock.calls[0][0].text).toContain('The provider answered with error 503.');
  });

  it('prefers the saved list over the server setting, skipping anyone switched off', async () => {
    prisma.alertRecipient.findMany.mockResolvedValue([
      { email: 'on@x.test', isActive: true },
      { email: 'off@x.test', isActive: false },
    ]);
    await build('env@x.test').evaluate({ action: 'admin.role.set', actorType: 'ADMIN' });
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.send.mock.calls[0][0].to).toBe('on@x.test');
  });

  it('sends nothing when everyone on the saved list is switched off, even with the server setting', async () => {
    prisma.alertRecipient.findMany.mockResolvedValue([{ email: 'off@x.test', isActive: false }]);
    await build('env@x.test').evaluate({ action: 'admin.role.set', actorType: 'ADMIN' });
    expect(email.send).not.toHaveBeenCalled();
  });

  it('never throws when email fails', async () => {
    email.send.mockRejectedValue(new Error('smtp down'));
    await expect(build('a@x.test').evaluate({ action: 'admin.role.set', actorType: 'ADMIN' })).resolves.toBeUndefined();
  });
});
