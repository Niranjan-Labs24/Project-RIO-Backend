import { ROLE_MATRIX, LOGIN_ROLE_KEYS, PERMISSION_MODULES, can } from './role-matrix';

describe('ROLE_MATRIX', () => {
  // Relationship assertions rather than a hardcoded total — adding another
  // role later shouldn't break this test just because the count moved.
  it('has FE-matching ids/keys for the roles it does contain', () => {
    expect(ROLE_MATRIX.find((r) => r.key === 'ngo_admin')?.id).toBe('role_ngo_admin');
    expect(ROLE_MATRIX.find((r) => r.key === 'system_admin')?.crossEntity).toBe(true);
  });

  it('system_reviewer reviews the NCNP Compiled Report and holds a narrow governance-approval gate — no NCNP Admin role exists', () => {
    const role = ROLE_MATRIX.find((r) => r.key === 'system_reviewer');
    expect(role?.id).toBe('role_system_reviewer');
    expect(role?.crossEntity).toBe(true);
    expect(can('system_reviewer', 'ncnpReport', 'read')).toBe(true);
    expect(can('system_reviewer', 'ncnpReport', 'approve')).toBe(true);
    // Cannot generate/publish (that's System Admin's `write`, not held here).
    expect(can('system_reviewer', 'ncnpReport', 'write')).toBe(false);
    // Read-only on Needs/Surveys/Data Collection/Import; no approve/write/create.
    expect(can('system_reviewer', 'studySurvey', 'read')).toBe(true);
    expect(can('system_reviewer', 'dataCollection', 'read')).toBe(true);
    expect(can('system_reviewer', 'dataImport', 'read')).toBe(true);
    expect(can('system_reviewer', 'surveyBuilder', 'approve')).toBe(false);
    expect(can('system_reviewer', 'surveyBuilder', 'write')).toBe(false);
    // General RPT01-14 Reports: view + download, no approve — client-confirmed
    // this stays outside the governance-approval gate (that's ncnpReport above).
    expect(can('system_reviewer', 'reportsDashboards', 'read')).toBe(true);
    expect(can('system_reviewer', 'reportsDashboards', 'export')).toBe(true);
    expect(can('system_reviewer', 'reportsDashboards', 'write')).toBe(false);
    expect(can('system_reviewer', 'reportsDashboards', 'approve')).toBe(false);
    // RIO-RBAC-002 (client-confirmed, no separate NCNP Admin role — this
    // role absorbs that governance/final-authority level instead, so the
    // matrix stays at 10 roles): View + Approve on Users/Orgs, Roles &
    // Permissions, Onboarding Consent, Methodology/Question Bank
    // publication, and the citizen consent form specifically — never
    // Create/Edit on any of these, that stays System Admin's.
    expect(can('system_reviewer', 'entityTeam', 'read')).toBe(true);
    expect(can('system_reviewer', 'entityTeam', 'approve')).toBe(true);
    expect(can('system_reviewer', 'entityTeam', 'write')).toBe(false);
    expect(can('system_reviewer', 'entityTeam', 'create')).toBe(false);
    expect(can('system_reviewer', 'rolesPermissions', 'read')).toBe(true);
    expect(can('system_reviewer', 'rolesPermissions', 'approve')).toBe(true);
    expect(can('system_reviewer', 'rolesPermissions', 'write')).toBe(false);
    expect(can('system_reviewer', 'onboardingConsent', 'read')).toBe(true);
    expect(can('system_reviewer', 'onboardingConsent', 'approve')).toBe(true);
    expect(can('system_reviewer', 'onboardingConsent', 'write')).toBe(false);
    expect(can('system_reviewer', 'methodologyQuestionBank', 'read')).toBe(true);
    expect(can('system_reviewer', 'methodologyQuestionBank', 'approve')).toBe(true);
    expect(can('system_reviewer', 'methodologyQuestionBank', 'write')).toBe(false);
    expect(can('system_reviewer', 'citizenChannel', 'read')).toBe(true);
    expect(can('system_reviewer', 'citizenChannel', 'approve')).toBe(true);
    // Audit Log: view only, no export — stays System Admin's alone to export.
    expect(can('system_reviewer', 'archiveSharingAudit', 'read')).toBe(true);
    expect(can('system_reviewer', 'archiveSharingAudit', 'export')).toBe(false);

    // No separate "NCNP Admin" role exists in the matrix — the client
    // explicitly corrected this: the governance level is System Reviewer,
    // not an 11th role.
    expect(ROLE_MATRIX.find((r) => r.key === 'ncnp_admin')).toBeUndefined();
    expect(ROLE_MATRIX).toHaveLength(10);
  });

  it('system_admin can generate and publish the NCNP Compiled Report, not approve/reject it', () => {
    expect(can('system_admin', 'ncnpReport', 'read')).toBe(true);
    expect(can('system_admin', 'ncnpReport', 'write')).toBe(true);
    expect(can('system_admin', 'ncnpReport', 'approve')).toBe(false);
  });

  // RIO-FR-007 — the BRD names System Admin as the role that "manages ... the
  // audit log", so read-alone was a gap: it could open the log but never
  // download it. `export` is the exact action GET /audit/export is gated on.
  it('system_admin can read AND export the audit log, without gaining Sharing writes', () => {
    expect(can('system_admin', 'archiveSharingAudit', 'read')).toBe(true);
    expect(can('system_admin', 'archiveSharingAudit', 'export')).toBe(true);
    // RIO-FR-013 (client Q25) — System Admin can upload a historical study
    // on an entity's behalf, same as it can already create a Study for any
    // org. `write` is dedicated to that action and gates nothing else.
    expect(can('system_admin', 'archiveSharingAudit', 'write')).toBe(true);
    // Same module, but none of the above widened Sharing's own actions:
    // request/decide stay owner-only (FR-014).
    expect(can('system_admin', 'archiveSharingAudit', 'create')).toBe(false);
    expect(can('system_admin', 'archiveSharingAudit', 'approve')).toBe(false);
    expect(can('system_admin', 'archiveSharingAudit', 'share')).toBe(false);
  });

  // RIO-RBAC-001 matrix (Aug 11): audit export is System Admin's alone now
  // — NGO Admin's blanket full-access grant on this module was removed, and
  // Center Supervisor separately gained read+export (its own confirmed
  // "Audit/System Logs: V/Ex" row), so it's asserted on its own below
  // rather than lumped into the "must stay false" list.
  it('audit-log export: system_admin, center_supervisor and (own entity) ngo_admin', () => {
    for (const key of ['human_reviewer', 'data_analyst', 'read_only_viewer', 'ngo_research_officer']) {
      expect(can(key, 'archiveSharingAudit', 'export')).toBe(false);
    }
    expect(can('center_supervisor', 'archiveSharingAudit', 'export')).toBe(true);
    // UAT AUD-03 (30 Nov retest) — NGO Admin exports its own entity's log.
    expect(can('ngo_admin', 'archiveSharingAudit', 'export')).toBe(true);
    // No audit access whatsoever for this one.
    expect(can('field_researcher', 'archiveSharingAudit', 'read')).toBe(false);
    // system_reviewer gained view-only access (RIO-RBAC-002 governance
    // scope, asserted in full above) — export stays exclusive to
    // system_admin regardless.
    expect(can('system_reviewer', 'archiveSharingAudit', 'export')).toBe(false);
  });

  // RIO-RBAC-001 (client-confirmed): "Center supervisor / NCNP supervisor"
  // is one combined role, not two — the old separate `ncnp_user` role is
  // retired; `center_supervisor` now covers both.
  it('center_supervisor (NCNP Supervisor) is cross-entity, read-only everywhere, and can view the NCNP Compiled Report', () => {
    const role = ROLE_MATRIX.find((r) => r.key === 'center_supervisor');
    expect(role?.id).toBe('role_center_supervisor');
    expect(role?.crossEntity).toBe(true);
    expect(role?.permissions.every((p) => !p.write && !p.create && !p.approve && !p.share)).toBe(true);
    // archiveSharingAudit:read is what the NCNP Compiled Report controller
    // actually gates on (see ncnp-report.controller.ts) — without this the
    // old ncnp_user role could never reach its own report.
    expect(can('center_supervisor', 'archiveSharingAudit', 'read')).toBe(true);
    expect(ROLE_MATRIX.find((r) => r.key === 'ncnp_user')).toBeUndefined();
  });

  // RIO-RBAC-001 module-permission matrix (client-confirmed, Aug 11): NGO
  // Admin is no longer "full access to every module" — Roles & Permissions
  // and the Audit Log are System-Admin-exclusive now, and Approve on
  // Studies/Needs/Surveys/Reports moved to Human Reviewer alone.
  it('ngo_admin no longer has blanket full access; can() reflects the confirmed matrix', () => {
    expect(can('ngo_admin', 'archiveSharingAudit', 'share')).toBe(false);
    expect(can('ngo_admin', 'rolesPermissions', 'read')).toBe(false);
    expect(can('ngo_admin', 'studySurvey', 'approve')).toBe(false);
    expect(can('ngo_admin', 'studySurvey', 'write')).toBe(true);
    expect(can('system_admin', 'entityTeam', 'create')).toBe(true);
    // System Admin now holds real write/create across most modules per the
    // confirmed matrix — studySurvey included.
    expect(can('system_admin', 'studySurvey', 'write')).toBe(true);
    // AI classification/Approve/Override/Reject (see
    // AiDecisionsService.approveAiReview/rejectAiReview) is Reviewer-exclusive
    // per the client's Roles & Permissions sheet — Researcher can trigger
    // classification/Retry (`write`) but does not approve it.
    expect(can('human_reviewer', 'aiReview', 'approve')).toBe(true);
    expect(can('human_reviewer', 'aiReview', 'write')).toBe(false);
    expect(can('ngo_research_officer', 'aiReview', 'approve')).toBe(false);
    expect(can('ngo_research_officer', 'aiReview', 'write')).toBe(true);
    expect(can('ngo_research_officer', 'surveyBuilder', 'write')).toBe(true);
    expect(can('ngo_research_officer', 'surveyBuilder', 'approve')).toBe(false);
    // `write` restored (Aug 13 call, client-confirmed): the Reviewer does
    // curate questions during review — see role-matrix.ts's comment on this
    // exact line.
    expect(can('human_reviewer', 'surveyBuilder', 'write')).toBe(true);
    expect(can('human_reviewer', 'surveyBuilder', 'approve')).toBe(true);
    expect(can('ngo_research_officer', 'rolesPermissions', 'read')).toBe(false);
    expect(can(undefined, 'entityTeam', 'read')).toBe(false); // no role → deny
  });

  it('excludes citizen_guest from login-capable roles', () => {
    expect(LOGIN_ROLE_KEYS).not.toContain('citizen_guest');
    // Derived from the exclusion rule itself, not a hardcoded number — every
    // role except citizen_guest is login-capable, whatever the total is.
    expect(LOGIN_ROLE_KEYS).toHaveLength(ROLE_MATRIX.length - 1);
  });

  it('approver can approve/reject/archive a report, not just read/export it', () => {
    // Regression: this role previously had only { read, export } on
    // reportsDashboards, which silently blocked ReportsController's
    // :id/approve, :id/reject, and :id/archive (all gated on `approve`) —
    // the Approver could view and export a report but never actually
    // release, reject, or archive one, defeating the two-step
    // Officer-confirms/Approver-approves workflow entirely.
    expect(can('human_reviewer', 'reportsDashboards', 'read')).toBe(true);
    expect(can('human_reviewer', 'reportsDashboards', 'export')).toBe(true);
    expect(can('human_reviewer', 'reportsDashboards', 'approve')).toBe(true);
    // Confirming a report (step 1) is the Officer's `write`-gated action,
    // not the Approver's.
    expect(can('human_reviewer', 'reportsDashboards', 'write')).toBe(false);
  });

  it('research officer generates AND confirms their own report (View/Create/Edit); approve stays off this role', () => {
    // RIO-RBAC-001 matrix, refined (Aug 12, client-confirmed): restores the
    // "generate-then-confirm is one continuous step" product decision —
    // Researcher creates and confirms; Human Reviewer is the independent
    // approver. See role-matrix.ts's comment on this exact grant for why.
    expect(can('ngo_research_officer', 'reportsDashboards', 'create')).toBe(true);
    expect(can('ngo_research_officer', 'reportsDashboards', 'write')).toBe(true);
    expect(can('ngo_research_officer', 'reportsDashboards', 'approve')).toBe(false);
  });

  // ──────── RIO-NFR-016 — operational log (systemLogs) ────────

  it('system_admin alone can read and export the operational log', () => {
    expect(can('system_admin', 'systemLogs', 'read')).toBe(true);
    expect(can('system_admin', 'systemLogs', 'export')).toBe(true);
    // There is no HTTP write path to this table, so no write bit to hold.
    expect(can('system_admin', 'systemLogs', 'write')).toBe(false);
    expect(can('system_admin', 'systemLogs', 'create')).toBe(false);
    expect(can('system_admin', 'systemLogs', 'approve')).toBe(false);
  });

  it('no role other than system_admin holds any systemLogs action', () => {
    const others = ROLE_MATRIX.map((r) => r.key).filter((k) => k !== 'system_admin');
    for (const key of others) {
      for (const action of ['read', 'write', 'create', 'approve', 'export', 'share'] as const) {
        expect(can(key, 'systemLogs', action), `${key} must not hold systemLogs:${action}`).toBe(false);
      }
    }
  });

  it('ngo_admin holds no systemLogs; archiveSharingAudit covers Sharing plus its own audit log and export', () => {
    // systemLogs was always excluded even back when ngo_admin used the
    // fullAccess() helper (NON_ENTITY_MODULES) — still true now that the
    // role is an explicit list instead of that helper.
    expect(can('ngo_admin', 'systemLogs', 'read')).toBe(false);
    expect(can('ngo_admin', 'systemLogs', 'export')).toBe(false);
    // RIO-RBAC-001 matrix (Aug 11): the confirmed matrix says NGO Admin
    // should have no Audit/System Logs access at all, but Study/Report
    // Sharing decisions (FR-014, pre-existing/tested) share this exact
    // module and the exact `read` action with the Audit Log in code — see
    // the flagged comment on this role's archiveSharingAudit grant.
    // Restoring Sharing took priority, so `read`/`create`/`approve` are
    // granted (which technically also reopens raw audit-log viewing) —
    // `export` (the audit CSV download specifically) stays off, since
    // Sharing has no export action of its own.
    expect(can('ngo_admin', 'archiveSharingAudit', 'read')).toBe(true);
    expect(can('ngo_admin', 'archiveSharingAudit', 'create')).toBe(true);
    expect(can('ngo_admin', 'archiveSharingAudit', 'approve')).toBe(true);
    // UAT AUD-03 (30 Nov retest): the client asked for export on the
    // organisation's own Audit Log, so `export` is now granted too.
    expect(can('ngo_admin', 'archiveSharingAudit', 'export')).toBe(true);
    // NGO Admin still holds write on the modules the confirmed matrix keeps
    // it editing directly (Studies, Needs, Surveys).
    expect(can('ngo_admin', 'studySurvey', 'write')).toBe(true);
  });

  it('adding systemLogs did not disturb any audit-log grant', () => {
    // The whole point of a separate module: audit (RIO-FR-007) access is
    // unchanged by operational-log (RIO-NFR-016) access, in both directions.
    expect(can('system_admin', 'archiveSharingAudit', 'read')).toBe(true);
    expect(can('system_admin', 'archiveSharingAudit', 'export')).toBe(true);
    expect(can('center_supervisor', 'archiveSharingAudit', 'read')).toBe(true);
    expect(can('center_supervisor', 'systemLogs', 'read')).toBe(false);
    // RIO-RBAC-001 matrix (Product Team, Aug 12, client-confirmed): Data
    // Analyst's Audit/System Logs access is now "—" (none) — was read-only.
    expect(can('data_analyst', 'archiveSharingAudit', 'read')).toBe(false);
    expect(can('data_analyst', 'systemLogs', 'read')).toBe(false);
  });

  it('lists systemLogs as a real module so the FE type stays in sync', () => {
    expect(PERMISSION_MODULES).toContain('systemLogs');
  });

  // Client, 2026-10-06: the Data Analyst may no longer enter a score by hand.
  it('lets only the Human Reviewer override a priority score, without taking other Data Analyst score rights', () => {
    const overriders = ROLE_MATRIX.filter((r) => can(r.key, 'priorityOverride', 'approve')).map((r) => r.key);
    expect(overriders).toEqual(['human_reviewer']);
    // Everything else the Data Analyst does with scores stays.
    for (const action of ['read', 'write', 'create', 'approve', 'export'] as const) {
      expect(can('data_analyst', 'priorityScoring', action)).toBe(true);
    }
  });
});
