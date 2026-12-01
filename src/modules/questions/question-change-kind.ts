import type { Prisma } from '../../generated/prisma';

/**
 * UAT NEW-01 (30 Nov retest) — what a pending Question Bank change asks the
 * System Reviewer to approve. The pending row is a full copy of the question
 * (see QuestionsService.createPendingVersion), so the request is read off the
 * difference with the version it replaces: a deactivation request flips
 * isActive off, a reactivation request flips it back on.
 */
export type QuestionChangeKind = 'created' | 'edited' | 'deactivated' | 'reactivated';

export function questionChangeKind(
  row: { previousVersionId: string | null; isActive: boolean },
  previousIsActive: boolean | undefined,
): QuestionChangeKind {
  if (row.previousVersionId === null) return 'created';
  // Previous version not found: fall back to the pending row alone.
  if (previousIsActive === undefined) return row.isActive ? 'edited' : 'deactivated';
  if (previousIsActive && !row.isActive) return 'deactivated';
  if (!previousIsActive && row.isActive) return 'reactivated';
  return 'edited';
}

/** The change kind of each pending row, by row id — one query for all of them. */
export async function questionChangeKinds(
  tx: Prisma.TransactionClient,
  rows: ReadonlyArray<{ id: string; previousVersionId: string | null; isActive: boolean }>,
): Promise<Map<string, QuestionChangeKind>> {
  const previousIds = [...new Set(rows.map((r) => r.previousVersionId).filter((id): id is string => !!id))];
  const previous = previousIds.length
    ? await tx.question.findMany({ where: { id: { in: previousIds } }, select: { id: true, isActive: true } })
    : [];
  const activeById = new Map(previous.map((p) => [p.id, p.isActive]));
  return new Map(
    rows.map((r) => [
      r.id,
      questionChangeKind(r, r.previousVersionId ? activeById.get(r.previousVersionId) : undefined),
    ]),
  );
}
