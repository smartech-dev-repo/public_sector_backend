import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ApprovalRequest, AuditActorType, ClientStatus, OnboardingStep, Prisma, SessionPrincipalType } from '../generated/prisma/client';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditLogService } from '../audit/audit-log.service';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { assertClientInScope, clientScope } from '../common/client-scope.util';
import { validNigerianPhone } from '../common/normalize-nigerian-phone.util';
import { hashPassword } from '../common/password-hash.util';
import { buildPaginatedResult } from '../common/pagination/paginated-result';
import { PrismaService } from '../prisma/prisma.service';
import { SessionService } from '../session/session.service';
import { assertAcceptablePin } from './login-pin.util';

export const CLIENT_PIN_SETUP = 'client-pin.setup';
export const CLIENT_PIN_CHANGE = 'client-pin.change';
export const CLIENT_PIN_ENABLE = 'client-pin.enable';
export const CLIENT_PIN_ACTIONS = [CLIENT_PIN_SETUP, CLIENT_PIN_CHANGE, CLIENT_PIN_ENABLE];
export const CLIENT_PIN_APPROVAL_PERMISSION = 'approvals:client-pins';

/** What the back office may see of a PIN. Never the hash. */
const PIN_SELECT = {
  enabled: true,
  pinSetAt: true,
  lockedUntil: true,
  lastUsedAt: true,
  disabledAt: true,
  disabledReason: true,
  requestedBy: { select: { id: true, fullName: true } },
  approvedBy: { select: { id: true, fullName: true } },
  disabledBy: { select: { id: true, fullName: true } },
} satisfies Prisma.ClientLoginPinSelect;

type Tx = Prisma.TransactionClient;

/**
 * Client login PIN override, run from the back office.
 *
 * An admin finds a client on the IPPIS records and asks for a login PIN. Once a second admin
 * approves, every onboarding step is skipped (the client is VERIFIED on the IPPIS record alone)
 * and the client signs in with phone + PIN; no SMS code is sent while the PIN is on. A PIN change
 * and a re-enable also need approval; disabling takes effect at once, because it only takes
 * access away. The PIN is hashed when the maker submits it, so only the hash is ever stored,
 * including in the approval request.
 */
@Injectable()
export class ClientLoginPinService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approvalsService: ApprovalsService,
    private readonly auditLogService: AuditLogService,
    private readonly sessionService: SessionService,
  ) {}

  /** Called once at startup by the controller: what runs when a second admin approves. */
  registerApprovalHandlers() {
    this.approvalsService.register(CLIENT_PIN_SETUP, (payload, approval, deciderId) => this.runSetup(payload, approval, deciderId));
    this.approvalsService.register(CLIENT_PIN_CHANGE, (payload, approval, deciderId) => this.runChange(payload, approval, deciderId));
    this.approvalsService.register(CLIENT_PIN_ENABLE, (_payload, approval, deciderId) => this.runEnable(approval, deciderId));
  }

  // ─── Search and list ─────────────────────────────────────────────────────────

  /** IPPIS records matching `q` (name, IPPIS number or phone), with their client and PIN state. */
  async searchIppisClients(user: JwtPayload, q: string, pagination: { page: number; limit: number }) {
    const term = q.trim();
    const digits = term.replace(/\D/g, '');
    const where: Prisma.IppisRecordWhereInput = {
      OR: [
        { employeeName: { contains: term, mode: 'insensitive' } },
        { staffId: { contains: term, mode: 'insensitive' } },
        // Phones are stored as uploaded; match on the local 10 digits.
        ...(digits.length >= 7 ? [{ phone: { contains: digits.replace(/^(?:234|0)/, '') } }] : []),
      ],
    };
    const { page, limit } = pagination;
    const [records, total] = await Promise.all([
      this.prisma.ippisRecord.findMany({
        where,
        select: {
          id: true,
          staffId: true,
          employeeName: true,
          agency: true,
          phone: true,
          employeeStatus: true,
          clientOnboarding: { select: { clientId: true } },
        },
        orderBy: { employeeName: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.ippisRecord.count({ where }),
    ]);

    // The client each record belongs to: the one onboarded on it, else the one on its phone.
    const phones = records.map((r) => (r.clientOnboarding ? null : validNigerianPhone(r.phone ?? ''))).filter(Boolean) as string[];
    const clientIds = records.map((r) => r.clientOnboarding?.clientId).filter(Boolean) as string[];
    const clients = await this.prisma.client.findMany({
      where: { OR: [{ id: { in: clientIds } }, { phone: { in: phones } }] },
      select: {
        id: true,
        phone: true,
        status: true,
        assignedAdminId: true,
        onboarding: { select: { ippisRecordId: true, step: true, onboardingBypassedAt: true } },
        loginPin: { select: PIN_SELECT },
      },
    });
    const byId = new Map(clients.map((c) => [c.id, c]));
    const byPhone = new Map(clients.map((c) => [c.phone, c]));
    const scope = clientScope(user);

    const pending = await this.approvalsService.pendingFor([...records.map((r) => r.id), ...clients.map((c) => c.id)]);

    const data = records.map((record) => {
      const phone = validNigerianPhone(record.phone ?? '');
      const client = record.clientOnboarding ? byId.get(record.clientOnboarding.clientId) : phone ? byPhone.get(phone) : undefined;
      const inScope = !client || !scope || client.assignedAdminId === user.sub;
      const blockedReason = !phone
        ? 'This IPPIS record has no valid phone number. Correct it in the broadsheet first.'
        : client?.onboarding && client.onboarding.ippisRecordId !== record.id
          ? 'This phone number belongs to a client onboarded on another IPPIS record.'
          : !inScope
            ? 'This client is assigned to another admin.'
            : null;
      const approval = pending.get(record.id) ?? (client ? pending.get(client.id) : undefined) ?? null;
      return {
        ippisRecordId: record.id,
        staffId: record.staffId,
        employeeName: record.employeeName,
        agency: record.agency,
        employeeStatus: record.employeeStatus,
        phone: phone ?? record.phone,
        client:
          client && inScope
            ? {
                id: client.id,
                status: client.status,
                onboardingStep: client.onboarding?.step ?? null,
                onboardingBypassed: Boolean(client.onboarding?.onboardingBypassedAt),
              }
            : null,
        loginPin: client && inScope ? (client.loginPin ?? null) : null,
        pendingApproval: approval,
        blockedReason,
      };
    });
    return buildPaginatedResult(data, total, page, limit);
  }

  /** Clients with a login PIN, newest first. */
  async list(user: JwtPayload, filters: { status?: 'enabled' | 'disabled'; q?: string }, pagination: { page: number; limit: number }) {
    const term = filters.q?.trim();
    const scope = clientScope(user);
    const clientWhere: Prisma.ClientWhereInput = {
      AND: [
        scope ?? {},
        term
          ? {
              OR: [
                { phone: { contains: term.replace(/^0/, '') } },
                { onboarding: { employeeName: { contains: term, mode: 'insensitive' } } },
                { onboarding: { ippisRecord: { staffId: { contains: term, mode: 'insensitive' } } } },
              ],
            }
          : {},
      ],
    };
    const where: Prisma.ClientLoginPinWhereInput = {
      ...(filters.status ? { enabled: filters.status === 'enabled' } : {}),
      client: clientWhere,
    };
    const { page, limit } = pagination;
    const [rows, total] = await Promise.all([
      this.prisma.clientLoginPin.findMany({
        where,
        select: {
          ...PIN_SELECT,
          clientId: true,
          client: {
            select: {
              phone: true,
              status: true,
              onboarding: {
                select: {
                  employeeName: true,
                  agency: true,
                  step: true,
                  onboardingBypassedAt: true,
                  ippisRecord: { select: { id: true, staffId: true } },
                },
              },
            },
          },
        },
        orderBy: { pinSetAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.clientLoginPin.count({ where }),
    ]);
    const pending = await this.approvalsService.pendingFor(rows.map((r) => r.clientId));
    const data = rows.map(({ client, clientId, ...pin }) => ({
      clientId,
      phone: client.phone,
      clientStatus: client.status,
      employeeName: client.onboarding?.employeeName ?? null,
      agency: client.onboarding?.agency ?? null,
      staffId: client.onboarding?.ippisRecord.staffId ?? null,
      ippisRecordId: client.onboarding?.ippisRecord.id ?? null,
      onboardingBypassed: Boolean(client.onboarding?.onboardingBypassedAt),
      loginPin: pin,
      pendingApproval: pending.get(clientId) ?? null,
    }));
    return buildPaginatedResult(data, total, page, limit);
  }

  // ─── Requests (maker) ────────────────────────────────────────────────────────

  async requestSetup(user: JwtPayload, ippisRecordId: string, pin: string) {
    assertAcceptablePin(pin);
    const record = await this.prisma.ippisRecord.findUnique({
      where: { id: ippisRecordId },
      select: { id: true, staffId: true, employeeName: true, agency: true, phone: true },
    });
    if (!record) throw new NotFoundException('IPPIS record not found');
    const { phone, client } = await this.resolveClient(this.prisma, record.id, record.phone);
    if (client) {
      await assertClientInScope(this.prisma, user, client.id);
      if (client.loginPin) {
        throw new ConflictException(
          client.loginPin.enabled
            ? 'This client already has a login PIN. Change it instead.'
            : 'This client already has a login PIN, now disabled. Re-enable it or change it instead.',
        );
      }
    }

    return this.approvalsService.submit({
      action: CLIENT_PIN_SETUP,
      requiredPermission: CLIENT_PIN_APPROVAL_PERMISSION,
      targetType: 'IppisRecord',
      targetId: record.id,
      summary: {
        title: 'Set up a client login PIN',
        subject: record.employeeName,
        details: [
          { label: 'IPPIS number', value: record.staffId },
          { label: 'Agency', value: record.agency },
          { label: 'Phone', value: phone },
          {
            label: 'Onboarding',
            value:
              client?.onboarding?.step === OnboardingStep.COMPLETED
                ? 'Already completed'
                : 'Skipped: no BVN/NIN check and no face match. The client can request loans at once.',
          },
        ],
        link: '/dashboard/configuration?tab=client-pin',
      },
      payload: { pinHash: await hashPassword(pin) },
      requestedById: user.sub,
    });
  }

  async requestChange(user: JwtPayload, clientId: string, pin: string) {
    assertAcceptablePin(pin);
    const target = await this.requirePin(user, clientId);
    return this.approvalsService.submit({
      action: CLIENT_PIN_CHANGE,
      requiredPermission: CLIENT_PIN_APPROVAL_PERMISSION,
      targetType: 'Client',
      targetId: clientId,
      summary: {
        title: 'Change a client login PIN',
        subject: target.name,
        details: [
          { label: 'Phone', value: target.phone },
          { label: 'PIN is now', value: target.enabled ? 'Enabled' : 'Disabled (stays disabled)' },
          { label: 'After approval', value: "The client's signed-in sessions are ended." },
        ],
        link: '/dashboard/configuration?tab=client-pin',
      },
      payload: { pinHash: await hashPassword(pin) },
      requestedById: user.sub,
    });
  }

  async requestEnable(user: JwtPayload, clientId: string) {
    const target = await this.requirePin(user, clientId);
    if (target.enabled) throw new ConflictException('This login PIN is already enabled');
    return this.approvalsService.submit({
      action: CLIENT_PIN_ENABLE,
      requiredPermission: CLIENT_PIN_APPROVAL_PERMISSION,
      targetType: 'Client',
      targetId: clientId,
      summary: {
        title: 'Re-enable a client login PIN',
        subject: target.name,
        details: [
          { label: 'Phone', value: target.phone },
          { label: 'PIN', value: 'The existing PIN works again; SMS code sign-in stops.' },
        ],
        link: '/dashboard/configuration?tab=client-pin',
      },
      requestedById: user.sub,
    });
  }

  /** Immediate: the client goes back to SMS code sign-in and is signed out everywhere. */
  async disable(user: JwtPayload, clientId: string, reason: string) {
    const target = await this.requirePin(user, clientId);
    if (!target.enabled) throw new ConflictException('This login PIN is already disabled');
    await this.prisma.clientLoginPin.update({
      where: { clientId },
      data: { enabled: false, disabledAt: new Date(), disabledById: user.sub, disabledReason: reason.trim(), lockedUntil: null, failedAttempts: 0 },
    });
    await this.sessionService.revokeAllForPrincipal(SessionPrincipalType.CLIENT, clientId, 'login_pin_disabled');
    await this.audit(user.sub, 'client.login_pin.disabled', clientId, { reason: reason.trim() });
    return { enabled: false };
  }

  // ─── Approved actions (checker) ──────────────────────────────────────────────

  private async runSetup(payload: Record<string, unknown>, approval: ApprovalRequest, deciderId: string) {
    const pinHash = this.pinHashFrom(payload);
    const makerId = approval.requestedById;
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const record = await tx.ippisRecord.findUnique({ where: { id: approval.targetId } });
      if (!record) throw new NotFoundException('The IPPIS record no longer exists');
      const { phone, client: existing } = await this.resolveClient(tx, record.id, record.phone);
      if (existing?.loginPin) throw new ConflictException('This client already has a login PIN');

      const client = existing ?? {
        ...(await tx.client.create({ data: { phone, createdById: makerId, assignedAdminId: makerId } })),
        onboarding: null,
      };

      let bypassed = false;
      if (!client.onboarding) {
        await tx.clientOnboarding.create({
          data: {
            clientId: client.id,
            ippisRecordId: record.id,
            employeeName: record.employeeName,
            agency: record.agency,
            bankName: record.bankName,
            accountNumber: record.accountNumber,
            employeeStatus: record.employeeStatus,
            legacyId: record.legacyId,
            maritalStatus: record.maritalStatus,
            step: OnboardingStep.COMPLETED,
            onboardedById: makerId,
            onboardingBypassedAt: now,
            onboardingBypassedById: makerId,
          },
        });
        bypassed = true;
      } else if (client.onboarding.step !== OnboardingStep.COMPLETED) {
        await tx.clientOnboarding.update({
          where: { clientId: client.id },
          data: { step: OnboardingStep.COMPLETED, onboardingBypassedAt: now, onboardingBypassedById: makerId },
        });
        bypassed = true;
      }

      await tx.client.update({
        where: { id: client.id },
        data: { status: ClientStatus.VERIFIED, ...(client.assignedAdminId ? {} : { assignedAdminId: makerId }) },
      });
      await tx.clientLoginPin.create({
        data: { clientId: client.id, pinHash, enabled: true, pinSetAt: now, requestedById: makerId, approvedById: deciderId },
      });
      return { clientId: client.id, bypassed, ippisRecordId: record.id };
    });

    await this.audit(deciderId, 'client.login_pin.set_up', result.clientId, {
      approvalId: approval.id,
      requestedBy: makerId,
      ippisRecordId: result.ippisRecordId,
      onboardingBypassed: result.bypassed,
    });
  }

  private async runChange(payload: Record<string, unknown>, approval: ApprovalRequest, deciderId: string) {
    const pinHash = this.pinHashFrom(payload);
    const { count } = await this.prisma.clientLoginPin.updateMany({
      where: { clientId: approval.targetId },
      data: {
        pinHash,
        pinSetAt: new Date(),
        requestedById: approval.requestedById,
        approvedById: deciderId,
        failedAttempts: 0,
        lockedUntil: null,
      },
    });
    if (!count) throw new NotFoundException('This client no longer has a login PIN');
    // Whoever signed in with the old PIN has to sign in again.
    await this.sessionService.revokeAllForPrincipal(SessionPrincipalType.CLIENT, approval.targetId, 'login_pin_changed');
    await this.audit(deciderId, 'client.login_pin.changed', approval.targetId, { approvalId: approval.id, requestedBy: approval.requestedById });
  }

  private async runEnable(approval: ApprovalRequest, deciderId: string) {
    const { count } = await this.prisma.clientLoginPin.updateMany({
      where: { clientId: approval.targetId, enabled: false },
      data: { enabled: true, disabledAt: null, disabledById: null, disabledReason: null, failedAttempts: 0, lockedUntil: null },
    });
    if (!count) throw new ConflictException('This login PIN is no longer disabled');
    await this.audit(deciderId, 'client.login_pin.enabled', approval.targetId, { approvalId: approval.id, requestedBy: approval.requestedById });
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  /**
   * The client an IPPIS record belongs to: the one onboarded on it, else the one already on its
   * phone (who may have started onboarding), else none yet. Throws when it can't be used.
   */
  private async resolveClient(db: Tx | PrismaService, ippisRecordId: string, rawPhone: string | null) {
    const phone = validNigerianPhone(rawPhone ?? '');
    if (!phone) {
      throw new UnprocessableEntityException('This IPPIS record has no valid phone number. Correct it in the broadsheet first.');
    }
    const include = { onboarding: { select: { ippisRecordId: true, step: true } }, loginPin: { select: { enabled: true } } } as const;
    const onboarded = await db.clientOnboarding.findUnique({ where: { ippisRecordId }, select: { clientId: true } });
    const client = onboarded
      ? await db.client.findUnique({ where: { id: onboarded.clientId }, include })
      : await db.client.findUnique({ where: { phone }, include });
    if (client?.onboarding && client.onboarding.ippisRecordId !== ippisRecordId) {
      throw new ConflictException('This phone number belongs to a client onboarded on another IPPIS record.');
    }
    return { phone: client?.phone ?? phone, client };
  }

  private async requirePin(user: JwtPayload, clientId: string) {
    await assertClientInScope(this.prisma, user, clientId);
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { phone: true, onboarding: { select: { employeeName: true } }, loginPin: { select: { enabled: true } } },
    });
    if (!client) throw new NotFoundException('Client not found');
    if (!client.loginPin) throw new NotFoundException('This client has no login PIN');
    return { phone: client.phone, name: client.onboarding?.employeeName ?? client.phone, enabled: client.loginPin.enabled };
  }

  private pinHashFrom(payload: Record<string, unknown>): string {
    const pinHash = payload?.pinHash;
    if (typeof pinHash !== 'string' || !pinHash.startsWith('$2')) {
      throw new BadRequestException('This request has no PIN to apply');
    }
    return pinHash;
  }

  private audit(actorId: string, action: string, clientId: string, metadata: Prisma.InputJsonObject = {}) {
    return this.auditLogService.recordSafely({
      actorType: AuditActorType.ADMIN,
      actorId,
      action,
      targetType: 'Client',
      targetId: clientId,
      metadata,
    });
  }
}
