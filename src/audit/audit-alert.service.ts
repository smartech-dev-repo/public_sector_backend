import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';

const ALERT_SUBJECTS: Record<string, string> = {
  'session.reuse_detected': 'A stolen session may be in use',
  'admin.2fa.disabled': 'An admin turned off two-factor sign-in',
  'admin.role.set': "An admin's role was changed",
  'role.permissions.replaced': "A role's permissions were changed",
};

const FAILED_LOGIN_ACTIONS = ['admin.login.failed', 'agent.login.failed'];
const FAILED_LOGIN_THRESHOLD = 5;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const BLOCKED_ACCESS_ACTION = 'agent.client_access.denied';
const BLOCKED_ACCESS_THRESHOLD = 3;
const BLOCKED_ACCESS_WINDOW_MS = 15 * 60 * 1000;
const UPLOAD_REJECTED_ACTION = 'upload.rejected';
const UPLOAD_REJECTED_THRESHOLD = 3;
const UPLOAD_REJECTED_WINDOW_MS = 15 * 60 * 1000;
const IDENTITY_PROVIDER_FAILED_ACTION = 'identity.provider_failed';
const IDENTITY_PROVIDER_ALERT_WINDOW_MS = 30 * 60 * 1000;

/** What each identity provider failure reason means, for the alert email. */
const IDENTITY_FAILURE_REASONS: Record<string, string> = {
  'not-configured': "The provider's keys are not set on the API.",
  unreachable: "The provider's server could not be reached.",
  timeout: 'The provider did not answer in time.',
  'login-refused': "The provider refused our keys. Check that they are correct and haven't expired.",
  'wallet-empty': 'The wallet at the provider is empty. Fund it to resume lookups.',
  'rate-limited': 'The provider is limiting our requests.',
  'source-unavailable': 'The provider says its source (NIBSS/NIMC) cannot process checks at the moment.',
  'bad-response': 'The provider answered with something we could not read.',
  'unexpected-error': 'The lookup failed unexpectedly. Check the API logs.',
};

export interface AlertableEvent {
  action: string;
  actorType: string;
  actorId?: string;
  targetType?: string;
  targetId?: string;
  metadata?: unknown;
  ip?: string;
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Emails the active alert recipients about high-risk events. Off when there are none. */
@Injectable()
export class AuditAlertService {
  private readonly logger = new Logger(AuditAlertService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
  ) {}

  // AUDIT_ALERT_EMAILS only applies until the first recipient is added on screen,
  // so an existing setup keeps working and the list then has the final say.
  private async recipients(): Promise<string[]> {
    const saved = await this.prisma.alertRecipient.findMany();
    if (saved.length > 0) {
      return saved.filter((recipient) => recipient.isActive).map((recipient) => recipient.email);
    }
    const raw = this.configService.get<string>('AUDIT_ALERT_EMAILS') ?? '';
    return raw.split(',').map((email) => email.trim()).filter(Boolean);
  }

  /** Never throws: an alert problem must not affect the action being audited. */
  async evaluate(event: AlertableEvent): Promise<void> {
    try {
      const subject =
        ALERT_SUBJECTS[event.action] ??
        (await this.failedLoginSubject(event)) ??
        (await this.blockedAccessSubject(event)) ??
        (await this.rejectedUploadSubject(event)) ??
        (await this.identityProviderSubject(event));
      if (!subject) return;

      const recipients = await this.recipients();
      if (recipients.length === 0) return;

      const lines = [
        `What happened: ${subject}`,
        `Event: ${event.action}`,
        `Time: ${new Date().toISOString()}`,
        `Done by: ${event.actorType}${event.actorId ? ` ${event.actorId}` : ''}`,
        // Blocked access alerts are about the agent, so they name no client.
        event.targetId && event.action !== BLOCKED_ACCESS_ACTION ? `Record: ${event.targetType} ${event.targetId}` : null,
        event.ip && event.action !== IDENTITY_PROVIDER_FAILED_ACTION ? `IP address: ${event.ip}` : null,
        ...this.identityProviderLines(event),
      ].filter((line): line is string => line !== null);

      await Promise.all(
        recipients.map((to) =>
          this.emailService.send({
            to,
            subject: `${event.action === IDENTITY_PROVIDER_FAILED_ACTION ? 'Service alert' : 'Security alert'}: ${subject}`,
            text: lines.join('\n'),
            html: `<p>${lines.map(escapeHtml).join('<br>')}</p><p>Open the Audit Trail in the back office for details.</p>`,
          }),
        ),
      );
    } catch (error) {
      this.logger.error(`Could not send audit alert for ${event.action}: ${error instanceof Error ? error.message : error}`);
    }
  }

  // The first failure at a provider in 30 minutes; the rest of an outage stays quiet. Counted per
  // provider, so switching providers mid-outage still alerts.
  private async identityProviderSubject(event: AlertableEvent): Promise<string | null> {
    if (event.action !== IDENTITY_PROVIDER_FAILED_ACTION) return null;
    const provider = (event.metadata as { provider?: string } | undefined)?.provider ?? 'unknown';
    const failures = await this.prisma.auditLog.count({
      where: {
        action: IDENTITY_PROVIDER_FAILED_ACTION,
        metadata: { path: ['provider'], equals: provider },
        createdAt: { gte: new Date(Date.now() - IDENTITY_PROVIDER_ALERT_WINDOW_MS) },
      },
    });
    return failures === 1 ? `BVN/NIN lookups are failing at the identity provider (${provider})` : null;
  }

  private identityProviderLines(event: AlertableEvent): string[] {
    if (event.action !== IDENTITY_PROVIDER_FAILED_ACTION) return [];
    const { provider, lookup, reason } = (event.metadata ?? {}) as { provider?: string; lookup?: string; reason?: string };
    return [
      `Provider: ${provider ?? 'unknown'}`,
      `Check: ${lookup ?? 'unknown'}`,
      `Reason: ${(reason && IDENTITY_FAILURE_REASONS[reason]) ?? (reason?.startsWith('http-') ? `The provider answered with error ${reason.slice(5)}.` : reason ?? 'unknown')}`,
      'Clients, agents and admins were told the check cannot be completed right now and to try again later.',
      'No more emails are sent for this provider for 30 minutes; every failure is in the Audit Trail.',
    ];
  }

  // Several refused files in a row is someone probing with disguised files, not a mistake. Counted
  // per account, or per IP for applicants who aren't signed in. Fires once, at the threshold.
  private async rejectedUploadSubject(event: AlertableEvent): Promise<string | null> {
    if (event.action !== UPLOAD_REJECTED_ACTION || (!event.actorId && !event.ip)) return null;

    const attempts = await this.prisma.auditLog.count({
      where: {
        action: UPLOAD_REJECTED_ACTION,
        ...(event.actorId ? { actorId: event.actorId } : { ip: event.ip }),
        createdAt: { gte: new Date(Date.now() - UPLOAD_REJECTED_WINDOW_MS) },
      },
    });
    return attempts === UPLOAD_REJECTED_THRESHOLD
      ? `${UPLOAD_REJECTED_THRESHOLD} refused file uploads from one ${event.actorId ? 'account' : 'IP address'} in 15 minutes`
      : null;
  }

  // Like failed sign-ins, this fires only on the attempt that reaches the threshold.
  private async blockedAccessSubject(event: AlertableEvent): Promise<string | null> {
    if (event.action !== BLOCKED_ACCESS_ACTION || !event.actorId) return null;

    const attempts = await this.prisma.auditLog.count({
      where: {
        action: BLOCKED_ACCESS_ACTION,
        actorId: event.actorId,
        createdAt: { gte: new Date(Date.now() - BLOCKED_ACCESS_WINDOW_MS) },
      },
    });
    return attempts === BLOCKED_ACCESS_THRESHOLD
      ? `An agent was blocked from other agents' clients ${BLOCKED_ACCESS_THRESHOLD} times in 15 minutes`
      : null;
  }

  // Fires once, on the attempt that reaches the threshold, so a long attack sends one email.
  private async failedLoginSubject(event: AlertableEvent): Promise<string | null> {
    const email = (event.metadata as { email?: string } | undefined)?.email;
    if (!FAILED_LOGIN_ACTIONS.includes(event.action) || !email) return null;

    const attempts = await this.prisma.auditLog.count({
      where: {
        action: event.action,
        metadata: { path: ['email'], equals: email },
        createdAt: { gte: new Date(Date.now() - FAILED_LOGIN_WINDOW_MS) },
      },
    });
    return attempts === FAILED_LOGIN_THRESHOLD ? `${FAILED_LOGIN_THRESHOLD} failed sign-ins on one account in 15 minutes` : null;
  }
}
