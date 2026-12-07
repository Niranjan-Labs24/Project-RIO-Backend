import { describe, expect, it, vi } from 'vitest';
import { orgContext, type OrgStore } from '../../tenancy/org-context';
import { NeedsService } from './needs.service';

// UAT PRI-05 (49 items) — severity entered by hand for a need with no survey
// data: mandatory reason, never an override of survey-based severity, and
// every change in the Audit Log.

function setup(opts: { need?: Record<string, unknown> | null; surveyScore?: number | null } = {}) {
  const need =
    opts.need === undefined
      ? {
          id: 'n1',
          title: 'No clinic nearby',
          referenceId: 'REF-1',
          deletedAt: null,
          manualSeverity: null,
          manualSeverityReason: null,
          manualSeveritySetBy: null,
          manualSeveritySetAt: null,
        }
      : opts.need;
  const tx = {
    need: {
      findUnique: vi.fn().mockResolvedValue(need),
      update: vi.fn().mockResolvedValue(need),
    },
    scoreRollup: {
      findFirst: vi
        .fn()
        .mockResolvedValue(opts.surveyScore == null ? null : { severityScore: opts.surveyScore }),
    },
  };
  const tenant = { runInOrgContext: async (fn: (t: unknown) => unknown) => fn(tx) };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const none = {} as never;
  const svc = new NeedsService(tenant as never, audit as never, none, none, none, none, none, none, none);
  return { svc, tx, audit };
}

const asAdmin = <T>(fn: () => Promise<T>) =>
  orgContext.run({ requestId: 'r', orgId: 'o1', actorId: 'u1', role: 'ngo_admin' } as OrgStore, fn);

const code = (c: string) => expect.objectContaining({ response: { error: expect.objectContaining({ code: c }) } });

describe('NeedsService manual severity (UAT PRI-05)', () => {
  it('refuses an empty or blank reason before touching the need', async () => {
    const { svc, tx } = setup();
    await expect(asAdmin(() => svc.setManualSeverity('n1', 75, ''))).rejects.toThrow(code('SEVERITY_REASON_REQUIRED'));
    await expect(asAdmin(() => svc.setManualSeverity('n1', 75, '   '))).rejects.toThrow(code('SEVERITY_REASON_REQUIRED'));
    expect(tx.need.update).not.toHaveBeenCalled();
  });

  it('refuses when the need has survey-based severity (no override)', async () => {
    const { svc, tx, audit } = setup({ surveyScore: 62.5 });
    await expect(asAdmin(() => svc.setManualSeverity('n1', 90, 'Field visit'))).rejects.toThrow(
      code('SEVERITY_FROM_SURVEY'),
    );
    expect(tx.need.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('refuses a missing or deleted need', async () => {
    await expect(asAdmin(() => setup({ need: null }).svc.setManualSeverity('n1', 50, 'x'))).rejects.toThrow(
      code('NEED_NOT_FOUND'),
    );
    const deleted = setup({ need: { id: 'n1', deletedAt: new Date() } });
    await expect(asAdmin(() => deleted.svc.setManualSeverity('n1', 50, 'x'))).rejects.toThrow(code('NEED_NOT_FOUND'));
  });

  it('saves the value with the trimmed reason and who set it, and records the change in the Audit Log', async () => {
    const { svc, tx, audit } = setup();
    await asAdmin(() => svc.setManualSeverity('n1', 75, '  Field visit report dated 1 Dec 2026 '));
    expect(tx.need.update).toHaveBeenCalledWith({
      where: { id: 'n1' },
      data: expect.objectContaining({
        manualSeverity: 75,
        manualSeverityReason: 'Field visit report dated 1 Dec 2026',
        manualSeveritySetBy: 'u1',
      }),
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'edit',
        entityType: 'need',
        entityId: 'n1',
        changes: [
          { field: 'Severity (entered manually)', before: null, after: 75 },
          {
            field: 'Reason for the severity and supporting evidence',
            before: null,
            after: 'Field visit report dated 1 Dec 2026',
          },
        ],
      }),
    );
  });

  it('reports the survey severity when there is one, otherwise the manual value', async () => {
    const scored = setup({ surveyScore: 62.5 });
    expect(await asAdmin(() => scored.svc.getSeverity('n1'))).toMatchObject({ surveySeverity: 62.5 });
    const manual = setup({
      need: { id: 'n1', deletedAt: null, manualSeverity: 80, manualSeverityReason: 'Official data', manualSeveritySetBy: null, manualSeveritySetAt: null },
    });
    expect(await asAdmin(() => manual.svc.getSeverity('n1'))).toEqual({
      surveySeverity: null,
      manualSeverity: 80,
      manualSeverityReason: 'Official data',
      manualSeveritySetByName: null,
      manualSeveritySetAt: null,
    });
  });
});
