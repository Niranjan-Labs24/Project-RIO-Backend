import { toJson } from '../../common/prisma/json';
import { formatRiyadhTime, toCsv, type ExportTable } from '../../common/export/tabular-export';
import type { SupportedLocale } from '../translation/translation.types';
import { auditActionLabel, auditEntityLabel } from './audit-export-labels';
import { auditRecordLabelAr } from './audit-record-labels';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma';
import { TenantPrismaService } from '../../tenancy/tenant-prisma.service';
import { getOrgStore } from '../../tenancy/org-context';
import { roleByKey } from '../../rbac/role-matrix';
import { parseDateParam } from '../../common/validation/bounded';
import type {
  AuditChange,
  AuditEvent,
  AuditListResult,
  AuditQuery,
  RecordAuditInput,
} from './audit.types';

/** UAT AUD-03 — readable column names for the audit-log export. */
const AUDIT_EXPORT_HEADERS: Record<SupportedLocale, string[]> = {
  en: ['Date & time (Riyadh)', 'User', 'User email', 'Action', 'Record type', 'Record', 'Reference', 'IP address'],
  ar: ['التاريخ والوقت (الرياض)', 'المستخدم', 'البريد الإلكتروني للمستخدم', 'الإجراء', 'نوع السجل', 'السجل', 'المرجع', 'عنوان IP'],
};

/** UAT AUD-03 — the export reads the log in pages of this size... */
const AUDIT_EXPORT_PAGE = 5000;
/** ...up to this many rows; past it the file says it was cut short. */
const AUDIT_EXPORT_MAX_ROWS = 100_000;
/**
 * UAT AUD-03 (Part 2) — the User column is never blank: an action with no
 * signed-in user (a scheduled job, a sign-up, a failed sign-in) is the system;
 * a user id whose account no longer exists is a deleted user.
 */
const AUDIT_EXPORT_SYSTEM_USER: Record<SupportedLocale, string> = { en: 'System', ar: 'النظام' };
const AUDIT_EXPORT_DELETED_USER: Record<SupportedLocale, string> = { en: 'Deleted user', ar: 'مستخدم محذوف' };

/** Need references are shown as NEED-000123, as on every other screen. */
const needCode = (seq: number) => `NEED-${String(seq).padStart(6, '0')}`;

const AUDIT_EXPORT_TRUNCATED_NOTE: Record<SupportedLocale, (shown: number, total: number) => string> = {
  en: (shown, total) =>
    `Export limit reached: the first ${shown} of ${total} events are included. Narrow the dates or filters to export the rest.`,
  ar: (shown, total) =>
    `تم بلوغ حد التصدير: يتضمن الملف أول ${shown} من ${total} حدثًا. ضيّق نطاق التاريخ أو عوامل التصفية لتصدير الباقي.`,
};


interface AuditRow {
  id: string;
  organisationId: string | null;
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  entityLabel: string;
  metadata: Prisma.JsonValue | null;
  sourceRef: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: Date;
}
interface ActorRow {
  id: string;
  name: string;
  email: string;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly tenant: TenantPrismaService) {}

  // Append-only. Writes within the active org context (RLS keyed on
  // organisation_id), capturing actor/ip/ua from the OrgStore. Callers set the
  // org context (authenticated request) before mutating; login sets it after
  // resolving the user.
  async record(input: RecordAuditInput): Promise<void> {
    try {
      const store = getOrgStore();
      const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
      if (input.changes && input.changes.length > 0) {
        metadata.changes = input.changes;
      }
      // RIO-RBAC-002 (client-confirmed) — "any edit action performed by the
      // Supervisor under a granted permission is logged in the audit trail
      // with the permission basis cited." PermissionGuard stamps this onto
      // the request's own store the moment it authorizes via a grant rather
      // than the static role matrix; every audit.record() call downstream
      // in that same request picks it up automatically, no caller-side
      // plumbing needed.
      if (store?.grantCitation) {
        metadata.permissionGrant = store.grantCitation;
      }
      // audit_logs.entity_id is a UUID column, and a non-UUID value makes
      // Postgres reject the whole INSERT — which the catch below then
      // swallows as a warning, losing the audit event entirely. Callers have
      // twice passed a sentinel here ('all', for cross-org list views), so
      // this degrades a bad id to NULL and keeps the raw value in metadata
      // rather than dropping the record. Losing one field beats losing the
      // event: RIO-FR-007 AC1 is that every material action IS logged.
      const entityId = isUuid(input.entityId) ? input.entityId : null;
      if (input.entityId !== null && input.entityId !== undefined && entityId === null) {
        metadata.invalidEntityId = input.entityId;
      }
      // `undefined` means "not stated, use the ambient org"; an explicit null
      // means "platform level, deliberately no org" — so they cannot collapse
      // into one ?? chain.
      const rawOrgId =
        input.organizationId !== undefined ? input.organizationId : (store?.orgId ?? null);
      const isVirtualOrg = !rawOrgId || rawOrgId === '00000000-0000-0000-0000-000000000001';
      const targetOrgId = isVirtualOrg ? null : rawOrgId;

      const write = (tx: Prisma.TransactionClient): Promise<unknown> =>
        tx.auditLog.create({
          data: {
            organisationId: targetOrgId,
            actorUserId: store?.actorId ?? null,
            action: input.action,
            entityType: input.entityType,
            entityId,
            entityLabel: input.entityLabel,
            metadata:
              Object.keys(metadata).length > 0
                ? (toJson(metadata))
                : undefined,
            sourceRef: input.sourceRef ?? null,
            ipAddress: store?.ip ?? null,
            userAgent: store?.userAgent ?? null,
          },
        });

      if (targetOrgId) {
        await this.tenant.runAsOrg(targetOrgId, write);
      } else {
        // A platform-level event belongs to no entity. It must be written on
        // the read-WRITE client with no org GUC: runAsSupervisor uses
        // cnap_supervisor, which holds SELECT and nothing else, so this path
        // failed with "permission denied for table audit_logs" and the catch
        // below turned every such event into a warning and no row.
        await this.tenant.runAsSupervisorWrite(write);
      }
    } catch (err) {
      // Audit recording should log a warning but never crash the primary read/write request
      // Structured error log (request id and org id are stamped by the logger) instead of a
      // bare console line, so a dropped audit row is visible to log queries and alerting.
      this.logger.error(`Audit record failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
  }

  // Own-org (ambient) by default; crossEntity roles (system_admin,
  // center_supervisor) read across orgs (all, or a specific organizationId).
  // Filters (entityType/entityId/actorId) support decision→source→actor→time
  // traceability (NFR-004); limit/offset bound the result set (NFR-006).
  async list(opts: AuditQuery & { limit?: number; offset?: number }): Promise<AuditListResult> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);
    const { logs, actors, total } = await this.query(opts, limit, offset);
    return { items: this.mapRows(logs, actors), total, limit, offset };
  }

  /**
   * Same filters as list(), every matching row up to AUDIT_EXPORT_MAX_ROWS
   * (see exportTable), as CSV.
   */
  async exportCsv(opts: AuditQuery, locale: SupportedLocale = 'en'): Promise<string> {
    return toCsv(await this.exportTable(opts, locale));
  }

  /**
   * UAT AUD-03 — the export as a table, written as CSV (UTF-8 with BOM) or
   * .xlsx by the controller. Column names say what each column is, in the
   * reader's language, and the time is shown in Saudi time, readable.
   */
  async exportTable(
    opts: AuditQuery,
    locale: SupportedLocale = 'en',
    maxRows: number = AUDIT_EXPORT_MAX_ROWS,
  ): Promise<ExportTable> {
    // UAT AUD-03 (30 Nov retest) — every matching row, read in pages. The
    // export used to stop at 5,000 rows without saying so (UAT: 5,000 of
    // 6,866). A ceiling remains so one request can't exhaust memory; when it
    // is reached, the file ends with a row that says so.
    const events: AuditEvent[] = [];
    const actorIds: (string | null)[] = [];
    let total = 0;
    for (let offset = 0; offset < maxRows; offset += AUDIT_EXPORT_PAGE) {
      const limit = Math.min(AUDIT_EXPORT_PAGE, maxRows - offset);
      const page = await this.query(opts, limit, offset);
      total = page.total;
      events.push(...this.mapRows(page.logs, page.actors));
      actorIds.push(...page.logs.map((l) => l.actorUserId));
      if (page.logs.length < limit) break;
    }
    // UAT AUD-03 (Part 2) — Reference: the submitter's own reference when one
    // was recorded, else the need's NEED-000123 code, else the record id, so
    // every row can be traced.
    const needIds = [...new Set(events.filter((e) => e.entityType === 'need' && e.entityId).map((e) => e.entityId as string))];
    const needRefs = new Map<string, string>();
    if (needIds.length > 0) {
      const needs = await this.tenant.runAsSupervisor((tx) =>
        tx.need.findMany({ where: { id: { in: needIds } }, select: { id: true, internalRefSeq: true } }),
      );
      for (const n of needs) needRefs.set(n.id, needCode(n.internalRefSeq));
    }
    const rows = events.map((e, i) => [
      formatRiyadhTime(e.createdAt),
      e.actor?.name ?? (actorIds[i] ? AUDIT_EXPORT_DELETED_USER[locale] : AUDIT_EXPORT_SYSTEM_USER[locale]),
      e.actor?.email ?? '',
      // In the reader's language — the Arabic file kept "login"/"user".
      auditActionLabel(e.action, locale),
      auditEntityLabel(e.entityType, locale),
      // The fixed English sentences in Arabic, as on the Audit Log screen;
      // titles and names inside them stay as typed (GEN-03).
      (locale === 'ar' && e.entityLabel ? auditRecordLabelAr(e.entityLabel) : null) ?? e.entityLabel,
      e.sourceRef ?? (e.entityId ? needRefs.get(e.entityId) ?? e.entityId : ''),
      e.ipAddress ?? '',
    ]);
    if (total > events.length) {
      rows.push([AUDIT_EXPORT_TRUNCATED_NOTE[locale](events.length, total), '', '', '', '', '', '', '']);
    }
    return { headers: AUDIT_EXPORT_HEADERS[locale], rows };
  }

  private async query(
    opts: AuditQuery,
    limit: number,
    offset: number,
  ): Promise<{ logs: AuditRow[]; actors: ActorRow[]; total: number }> {
    const roleKey = getOrgStore()?.role;
    const crossEntity = roleKey ? roleByKey(roleKey)?.crossEntity === true : false;

    const filters: Record<string, unknown> = {};
    if (opts.entityType) filters.entityType = opts.entityType;
    if (opts.entityId) filters.entityId = opts.entityId;
    if (opts.actorId) filters.actorUserId = opts.actorId;
    if (opts.action) filters.action = opts.action;
    if (opts.sourceRef) filters.sourceRef = opts.sourceRef;
    if (opts.dateFrom || opts.dateTo) {
      filters.createdAt = {
        ...(opts.dateFrom ? { gte: parseDateParam(opts.dateFrom, 'dateFrom') } : {}),
        ...(opts.dateTo ? { lte: parseDateParam(opts.dateTo, 'dateTo') } : {}),
      };
    }

    const search = opts.search?.trim();

    const runQuery = async (tx: Prisma.TransactionClient, where: Record<string, unknown>) => {
      // Free-text search spans the entity label and the actor's name/email —
      // the same three fields the Audit Log page searches — but the actor
      // lives on `users`, not `audit_logs`, so matching ids are resolved
      // first and folded into an OR alongside the label match.
      const effectiveWhere = search
        ? { ...where, OR: [
            { entityLabel: { contains: search, mode: 'insensitive' } },
            { actorUserId: { in: await this.findActorIdsMatching(tx, search) } },
          ] }
        : where;
      // `total` counts every match, ignoring limit/offset — the client needs
      // it to render page counts now that filtering happens here.
      const [logs, total] = await Promise.all([
        // `id` breaks ties between events logged in the same instant, so
        // paging (the screens, and the export's pages) never repeats or
        // skips a row.
        tx.auditLog.findMany({ where: effectiveWhere, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit, skip: offset }) as Promise<AuditRow[]>,
        tx.auditLog.count({ where: effectiveWhere }),
      ]);
      const actors = await this.loadActors(logs);
      return { logs, actors, total };
    };

    if (crossEntity) {
      const where = { ...filters, ...(opts.organizationId ? { organisationId: opts.organizationId } : {}) };
      return this.tenant.runAsSupervisor((tx) => runQuery(tx, where));
    }

    return this.tenant.runInOrgContext((tx) => runQuery(tx, filters));
  }

  /** Ids of users whose name or email matches the free-text search term. */
  private async findActorIdsMatching(_tx: Prisma.TransactionClient, search: string): Promise<string[]> {
    // Cross-org lookup (see loadActors below) — a search term must match an
    // actor regardless of which org's users RLS would otherwise restrict
    // this query to.
    const users = await this.tenant.runAsSupervisor((supTx) =>
      supTx.user.findMany({
        where: {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { email: { contains: search, mode: 'insensitive' } },
          ],
        },
        select: { id: true },
      }),
    );
    return users.map((u) => u.id);
  }

  // Cross-org lookup, deliberately not scoped to the viewing org's own RLS
  // context: an audit entry can legitimately be filed under one org (e.g.
  // report-sharing's dual-org write — see ReportSharingService.create/
  // decide) while its actor belongs to the *other* org. Resolving the
  // actor under the viewer's own org-scoped `tx` would hide that user
  // behind RLS and silently fall back to "System" even though a real
  // person performed the action — this bypasses that, the same way
  // `organisationId`/entity names on these cross-org events are already
  // resolved via runAsSupervisor elsewhere (see ReportSharingService).
  private async loadActors(logs: AuditRow[]): Promise<ActorRow[]> {
    const ids = [...new Set(logs.map((l) => l.actorUserId).filter((v): v is string => Boolean(v)))];
    if (ids.length === 0) return [];
    return this.tenant.runAsSupervisor((tx) =>
      tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } }),
    );
  }

  private mapRows(logs: AuditRow[], actors: ActorRow[]): AuditEvent[] {
    const byId = new Map(actors.map((a) => [a.id, a]));
    return logs.map((l) => {
      const meta = (l.metadata && typeof l.metadata === 'object' ? { ...(l.metadata as Record<string, unknown>) } : {}) as Record<string, unknown>;
      const changes = Array.isArray(meta.changes) ? (meta.changes as AuditChange[]) : undefined;
      delete meta.changes;
      const actorRow = l.actorUserId ? byId.get(l.actorUserId) : undefined;
      return {
        id: l.id,
        organizationId: l.organisationId,
        actor: actorRow ? { id: actorRow.id, name: actorRow.name, email: actorRow.email } : null,
        action: l.action,
        entityType: l.entityType,
        entityId: l.entityId,
        entityLabel: l.entityLabel,
        changes: changes ? (maskSensitiveData(changes) as AuditChange[]) : undefined,
        metadata: Object.keys(meta).length > 0 ? (maskSensitiveData(meta) as Record<string, unknown>) : undefined,
        sourceRef: l.sourceRef,
        ipAddress: l.ipAddress,
        userAgent: l.userAgent,
        createdAt: l.createdAt.toISOString(),
      };
    });
  }

  private isCrossEntity(): boolean {
    const roleKey = getOrgStore()?.role;
    return roleKey !== undefined && roleByKey(roleKey)?.crossEntity === true;
  }

  async getById(id: string): Promise<AuditEvent> {
    const isCross = this.isCrossEntity();
    const row = await (isCross
      ? this.tenant.runAsSupervisor((tx) => tx.auditLog.findUnique({ where: { id } }))
      : this.tenant.runInOrgContext((tx) => tx.auditLog.findUnique({ where: { id } })));

    if (!row) {
      throw new NotFoundException({ error: { code: 'AUDIT_LOG_NOT_FOUND', message: 'Audit record not found' } });
    }

    const actors = await this.loadActors([row]);
    const mapped = this.mapRows([row], actors)[0];
    if (!mapped) {
      throw new NotFoundException({ error: { code: 'AUDIT_LOG_NOT_FOUND', message: 'Audit record not found' } });
    }
    return mapped;
  }

  async getSummary() {
    const isCross = this.isCrossEntity();
    const runSummary = async (tx: Prisma.TransactionClient) => {
      const [total, orgChanges, userChanges, securityEvents, reportActions, archiveActions, recentDeactivated, recentAdminChanges, recentUserDisables, recentArchives] = await Promise.all([
        tx.auditLog.count(),
        tx.auditLog.count({ where: { action: { in: ['ORGANIZATION_CREATED', 'ORGANIZATION_UPDATED', 'ORGANIZATION_DEACTIVATED', 'ORGANIZATION_REACTIVATED'] } } }),
        tx.auditLog.count({ where: { action: { in: ['NGO_ADMIN_ASSIGNED', 'NGO_ADMIN_CHANGED', 'USER_INVITED', 'USER_ROLE_CHANGED_BY_SYSTEM_ADMIN', 'USER_DISABLED_BY_SYSTEM_ADMIN', 'USER_ENABLED_BY_SYSTEM_ADMIN', 'USER_INVITATION_RESENT'] } } }),
        tx.auditLog.count({ where: { action: { in: ['ACCESS_DENIED', 'USER_DISABLED_BY_SYSTEM_ADMIN'] } } }),
        tx.auditLog.count({ where: { action: { in: ['REPORT_GENERATED', 'REPORT_APPROVED', 'REPORT_PUBLISHED', 'SYSTEM_ADMIN_VIEWED_REPORT', 'SYSTEM_ADMIN_DOWNLOADED_REPORT'] } } }),
        tx.auditLog.count({ where: { action: { in: ['STUDY_ARCHIVED', 'STUDY_RESTORED', 'SYSTEM_ADMIN_VIEWED_ARCHIVE', 'SYSTEM_ADMIN_VIEWED_ARCHIVED_REPORT'] } } }),
        tx.auditLog.findMany({ where: { action: 'ORGANIZATION_DEACTIVATED' }, orderBy: { createdAt: 'desc' }, take: 5 }),
        tx.auditLog.findMany({ where: { action: { in: ['NGO_ADMIN_ASSIGNED', 'NGO_ADMIN_CHANGED'] } }, orderBy: { createdAt: 'desc' }, take: 5 }),
        tx.auditLog.findMany({ where: { action: 'USER_DISABLED_BY_SYSTEM_ADMIN' }, orderBy: { createdAt: 'desc' }, take: 5 }),
        tx.auditLog.findMany({ where: { action: { in: ['STUDY_ARCHIVED', 'STUDY_RESTORED'] } }, orderBy: { createdAt: 'desc' }, take: 5 }),
      ]);

      const allLogs = [...recentDeactivated, ...recentAdminChanges, ...recentUserDisables, ...recentArchives] as AuditRow[];
      const actors = await this.loadActors(allLogs);

      return {
        stats: {
          totalEvents: total,
          organizationChanges: orgChanges,
          userRoleChanges: userChanges,
          securityEvents,
          reportActions,
          archiveActions,
        },
        recentDeactivatedOrgs: this.mapRows(recentDeactivated, actors),
        recentAdminChanges: this.mapRows(recentAdminChanges, actors),
        recentUserDisables: this.mapRows(recentUserDisables, actors),
        recentArchiveActions: this.mapRows(recentArchives, actors),
      };
    };

    if (isCross) {
      return this.tenant.runAsSupervisor(runSummary);
    }
    return this.tenant.runInOrgContext(runSummary);
  }
}

/** audit_logs.entity_id is `uuid`; anything else must not reach Postgres. */
function isUuid(value: string | null | undefined): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

const SENSITIVE_KEYS = new Set(['password', 'passwordhash', 'token', 'secret', 'otp', 'authorization', 'secretkey', 'access_token']);

function maskSensitiveData(data: unknown): unknown {
  if (!data || typeof data !== 'object') return data;
  if (Array.isArray(data)) return data.map(maskSensitiveData);

  const obj = data as Record<string, unknown>;
  if (typeof obj.field === 'string' && SENSITIVE_KEYS.has(obj.field.toLowerCase())) {
    return {
      field: obj.field,
      before: obj.before !== undefined ? '[REDACTED]' : undefined,
      after: obj.after !== undefined ? '[REDACTED]' : undefined,
    };
  }

  const masked: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      masked[key] = '[REDACTED]';
    } else if (val && typeof val === 'object') {
      masked[key] = maskSensitiveData(val);
    } else {
      masked[key] = val;
    }
  }
  return masked;
}
