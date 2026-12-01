import type { Prisma } from '../../generated/prisma';

/**
 * UAT ORG-10 (30 Nov retest) — why an organisation is inactive, as the System
 * Admin wrote it when deactivating it. Read back from the audit log (the
 * ORGANIZATION_DEACTIVATED event already carries it), so no column is needed.
 * Null when the latest status change was a reactivation, or none was given.
 *
 * `tx` must be able to read the organisation's audit rows: the supervisor
 * client, or the organisation's own context.
 */
export async function latestDeactivationReason(
  tx: Prisma.TransactionClient,
  orgId: string,
): Promise<string | null> {
  const row = await tx.auditLog.findFirst({
    where: {
      organisationId: orgId,
      entityId: orgId,
      action: { in: ['ORGANIZATION_DEACTIVATED', 'ORGANIZATION_REACTIVATED'] },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { action: true, metadata: true },
  });
  if (!row || row.action !== 'ORGANIZATION_DEACTIVATED') return null;
  const meta = row.metadata;
  const reason =
    meta && typeof meta === 'object' && !Array.isArray(meta)
      ? (meta as Record<string, unknown>).reason
      : undefined;
  return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
}
