import { describe, expect, it, vi } from 'vitest';
import { orgContext, type OrgStore } from '../../tenancy/org-context';
import { OrganizationsService } from './organizations.service';

// UAT ORG-09 (49 items) — decline a registration: same authority as approve,
// mandatory reason, organisation deleted (registration number freed), Arabic
// email to the NGO Admin, Global audit entry with name, number and reason.

function setup(org: Record<string, unknown> | null = {
  id: 'o1',
  name: 'Coffee',
  registrationNumber: '7033740858',
  approvedAt: null,
  users: [{ id: 'u9', email: 'admin@example.org' }],
}) {
  const tx = { organisation: { findUnique: vi.fn().mockResolvedValue(org), delete: vi.fn().mockResolvedValue(org) } };
  const tenant = {
    runAsSupervisor: async (fn: (t: unknown) => unknown) => fn(tx),
    runAsOrg: async (_id: string, fn: (t: unknown) => unknown) => fn(tx),
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const mailer = { sendRegistrationDeclined: vi.fn().mockResolvedValue(true) };
  const none = {} as never;
  const svc = new OrganizationsService(tenant as never, audit as never, none, none, none, mailer as never, none, none);
  return { svc, tx, audit, mailer };
}

const as = <T>(role: string, fn: () => Promise<T>) =>
  orgContext.run({ requestId: 'r', orgId: 'center', actorId: 'rev1', role } as OrgStore, fn);
const code = (c: string) => expect.objectContaining({ response: { error: expect.objectContaining({ code: c }) } });

describe('OrganizationsService.decline (UAT ORG-09)', () => {
  it('refuses a blank reason before touching anything', async () => {
    const { svc, tx, mailer } = setup();
    await expect(as('system_reviewer', () => svc.decline('o1', '   '))).rejects.toThrow(code('DECLINE_REASON_REQUIRED'));
    expect(tx.organisation.delete).not.toHaveBeenCalled();
    expect(mailer.sendRegistrationDeclined).not.toHaveBeenCalled();
  });

  it('refuses an already-approved organisation and an entity-scoped caller', async () => {
    const approved = setup({ id: 'o1', name: 'X', approvedAt: new Date(), users: [] });
    await expect(as('system_reviewer', () => approved.svc.decline('o1', 'r'))).rejects.toThrow(code('ORG_ALREADY_APPROVED'));
    await expect(as('ngo_admin', () => setup().svc.decline('o1', 'r'))).rejects.toThrow(code('FORBIDDEN'));
  });

  it('deletes the registration, emails the reason in Arabic and records a Global audit entry', async () => {
    const { svc, tx, audit, mailer } = setup();
    await as('system_reviewer', () => svc.decline('o1', '  Number does not match the licence. '));
    expect(tx.organisation.delete).toHaveBeenCalledWith({ where: { id: 'o1' } });
    expect(mailer.sendRegistrationDeclined).toHaveBeenCalledWith(
      'admin@example.org',
      'Coffee',
      'Number does not match the licence.',
      'ar',
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ORGANIZATION_DECLINED',
        entityLabel: 'Coffee',
        organizationId: null,
        changes: [
          { field: 'Organization name', before: 'Coffee', after: null },
          { field: 'Registration number', before: '7033740858', after: null },
          { field: 'NGO Admin email', before: 'admin@example.org', after: null },
          { field: 'Reason', before: null, after: 'Number does not match the licence.' },
        ],
      }),
    );
  });
});
