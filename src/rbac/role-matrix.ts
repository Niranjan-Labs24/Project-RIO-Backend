export const PERMISSION_MODULES = [
  'entityTeam', 'rolesPermissions', 'onboardingConsent', 'methodologyQuestionBank',
  'studySurvey', 'dataCollection', 'dataImport', 'citizenChannel',
  'aiReview', 'priorityScoring', 'reportsDashboards', 'archiveSharingAudit',
  // Survey Builder (Question Bank + AI-assisted questionnaire design) is its
  // own independent methodology feature, not a Study feature — deliberately
  // its own module rather than reusing studySurvey. Publish Survey/QR and
  // the Citizen public flow are unrelated and keep their existing modules.
  'surveyBuilder',
  // The NCNP Compiled Report's own review workflow — deliberately not a
  // reuse of reportsDashboards (see NcnpReportReview's schema comment):
  // granting reportsDashboards:approve to System Reviewer would also grant
  // approve rights over the unrelated RPT01-14 Reports feature, since that
  // controller has no crossEntity guard of its own. `approve` = System
  // Reviewer's approve/reject decision; `write` = System Admin's
  // generate/publish actions.
  'ncnpReport',
  // RIO-NFR-016 — the persisted operational log (system_logs). Deliberately
  // not folded into archiveSharingAudit: that module is held read-only by
  // ngo_admin, center_supervisor, data_analyst and others, and operational
  // rows carry stack traces, internal paths and integration detail that
  // belong to platform operations rather than tenant governance. Granted to
  // system_admin alone.
  'systemLogs',
  // RIO-NFR-010 — backup administration. Its OWN module rather than a
  // systemLogs grant: systemLogs is read-and-export by design and carries no
  // write action for anyone, because nothing writes an operational log through
  // the API. Triggering a backup and running the retention sweep both need
  // one. `read` sees the run history and can re-verify a stored artefact
  // (which changes nothing); `write` starts a run or prunes expired files.
  'backups',
  // RIO-FR-002 — the Data Quality reviewer queue. `approve` decides a flag
  // (which writes the standardization onto the record), `write` tunes the
  // rule set's thresholds, `read` sees the queue and the per-source report.
  // Q23 puts both decision and tuning ownership with System Admin / Data
  // Analyst; everyone else with a legitimate interest is read-only.
  'dataQuality',
  // RIO-FR-009 — Initiative records and their linkage to Needs. Client Q41's
  // literal answer named System Admin only (by analogy to Methodology
  // Configuration); granted here to NGO Admin/Data Analyst as well so an
  // NGO can actually record its own initiatives, per the schema comment on
  // the Initiative model — flagged for client confirmation, not treated as
  // a closed decision.
  'initiatives',
  // RIO-FR-003 AC 5 — overriding a need's priority score by hand (typing in a
  // number with a reason). Its OWN module, split out of priorityScoring
  // `approve`: that one flag also gates approving a score and confirming an
  // AI summary, so it could not be taken from one role without taking all
  // three. Client direction (2026-10-06): the Data Analyst may no longer
  // enter a score manually — scores reach them only from the engine.
  // `approve` = may override.
  'priorityOverride',
] as const;
export type PermissionModule = (typeof PERMISSION_MODULES)[number];
export type PermissionAction = 'read' | 'write' | 'create' | 'approve' | 'export' | 'share';

export interface ModulePermission {
  module: PermissionModule;
  read: boolean; write: boolean; create: boolean; approve: boolean; export: boolean; share: boolean;
}
export interface RoleDef {
  id: string; key: string; name: string; description: string; crossEntity: boolean;
  permissions: ModulePermission[];
}

interface Grant { read?: boolean; write?: boolean; create?: boolean; approve?: boolean; export?: boolean; share?: boolean }
function perm(module: PermissionModule, g: Grant = {}): ModulePermission {
  return { module, read: g.read ?? false, write: g.write ?? false, create: g.create ?? false, approve: g.approve ?? false, export: g.export ?? false, share: g.share ?? false };
}
const RO: Grant = { read: true };

export const ROLE_MATRIX: RoleDef[] = [
  // RIO-RBAC-001 module-permission matrix (client-confirmed, Aug 11): NGO
  // Admin is no longer "full access to every module in its own entity" —
  // that assumption predates this matrix. Roles & Permissions and the
  // Audit Log stay System-Admin-only; Approve is Human Reviewer's alone on
  // Studies/Needs/Surveys; Report authoring (create/write/approve) moves
  // to the Researcher/Reviewer pair, leaving Admin view+export+share only.
  { id: 'role_ngo_admin', key: 'ngo_admin', name: 'NGO Admin', description: 'Account owner — manages its own entity, teams, and studies, with approval/report-authoring held by other roles.', crossEntity: false, permissions: [
    // Organization (view+edit, no create) and Users (view+create+edit) share
    // the same entityTeam module in code — union of the two columns.
    perm('entityTeam', { read: true, write: true, create: true }),
    perm('rolesPermissions'),
    perm('onboardingConsent', { read: true, write: true, create: true, approve: true, export: true, share: true }),
    // Client-confirmed (2026-08-20): Methodology Configuration belongs at
    // NCNP Admin (System Admin) level only — NGO Admin previously had
    // read-only access here, which the client flagged as the wrong level.
    perm('methodologyQuestionBank'),
    perm('studySurvey', { read: true, write: true, create: true, export: true, share: true }),
    perm('dataCollection', { read: true, write: true, create: true, export: true }),
    perm('dataImport', { read: true, write: true, create: true, approve: true, export: true, share: true }),
    perm('dataQuality', { read: true, export: true }),
    perm('citizenChannel', { read: true, write: true, create: true, approve: true, export: true, share: true }),
    perm('aiReview', { read: true, write: true, create: true, approve: true, export: true, share: true }),
    perm('priorityScoring', { read: true, export: true }),
    perm('reportsDashboards', { read: true, export: true, share: true }),
    // ⚠️ Module conflict, resolved deliberately: the confirmed matrix gives
    // NGO Admin "Sh" (Share) on Studies/Reports but no Audit/System Logs
    // access at all. In code, both Study/Report Sharing decisions (see
    // sharing.controller.ts / report-sharing.controller.ts) AND the Audit
    // Log (audit.controller.ts) are gated on this SAME module, and both use
    // the SAME `read` action for two different things (list sharing
    // requests vs. view the audit log) — there is no way to grant one
    // without the other at the current permission granularity. Sharing is
    // pre-existing, already-shipped, heavily tested functionality (FR-014);
    // silently breaking it to achieve a strict Audit-Log lockout would be a
    // real regression the client did not ask for. Kept `read`/`create`/
    // `approve` so Sharing keeps working — `export` stays off (audit CSV
    // export has no Sharing-side use). Net effect: NGO Admin can technically
    // still view the raw Audit Log list via this grant, which is NOT what
    // the matrix asked for — flagging this as needing either a real
    // read-vs-read module split in a follow-up, or explicit client
    // confirmation that Sharing capability wins over strict Audit lockout.
    // `write` (RIO-FR-013, client Q25) — uploading a historical/pre-platform
    // study into the Archive. Deliberately NOT `create`/`approve` (those
    // stay Sharing-only, per the owner-approval boundary FR-014 depends
    // on) — `write` was unused on this module until now, so this doesn't
    // touch Sharing's own grants at all.
    // `export` (UAT AUD-03, 30 Nov retest) — the client asked for Excel/CSV
    // export on the organisation's own Audit Log, which NGO Admin already
    // views. The export runs under the caller's org context (AuditService.
    // query), so it holds this entity's events only. `export` gates nothing
    // else in this module.
    perm('archiveSharingAudit', { read: true, write: true, create: true, approve: true, export: true }),
    perm('surveyBuilder', { read: true, write: true, create: true, export: true }),
    perm('ncnpReport'),
    perm('systemLogs'),
    // RIO-NFR-010 — read only. The platform-wide oversight role should be able
    // to answer "is this platform being backed up" without being able to start
    // a run or delete a file.
    perm('backups', { read: true }),
    perm('initiatives', { read: true, write: true, create: true }),
    perm('priorityOverride'),
  ] },
  { id: 'role_ngo_research_officer', key: 'ngo_research_officer', name: 'NGO Research Officer', description: 'Creates studies and surveys from the question bank and enters data.', crossEntity: false, permissions: [
    // RIO-RBAC-001 matrix (Aug 11): view-only on Organization/Users now
    // (was none) — matches the client-confirmed "Researcher: V" row.
    perm('entityTeam', RO), perm('rolesPermissions'), perm('onboardingConsent'),
    perm('methodologyQuestionBank', RO),
    // No `export` on Studies per the confirmed matrix (Researcher: V/C/E) —
    // was granted before this clarification.
    perm('studySurvey', { read: true, write: true, create: true }),
    perm('dataCollection', { read: true, write: true, create: true }),
    perm('dataImport', { read: true, write: true, create: true }),
    perm('dataQuality', RO),
    perm('citizenChannel'),
    // Researcher can trigger/retry classification (`write`) but does not
    // Approve/Override/Reject it — that stays exclusively role_human_reviewer's
    // `approve` below, per the client's Roles & Permissions sheet (Entity
    // research officer: no Approve grant; Human reviewer: Approve =
    // Classification/priority). The Approver also exclusively owns the
    // separate Survey Approve & Publish step (surveyBuilder:approve).
    perm('aiReview', { read: true, write: true }),
    // `create` (not full write/approve) — lets them trigger
    // Recalculate/Run Priority Scoring on their own studies' Insights page,
    // same as Admin; they still can't approve a priority score elsewhere in
    // the app (no such action exists on this role's other screens anyway).
    // No `create` per the confirmed matrix (Researcher/Dashboard: V only).
    perm('priorityScoring', RO),
    // RIO-RBAC-001 matrix, refined (Aug 12, client-confirmed): Researcher
    // holds View/Create/Edit on Reports — `write` (the officer-confirm
    // step) was initially left off per a literal reading of "V/C" in the
    // matrix, but that made System Admin the only role able to confirm any
    // report, which doesn't hold up operationally (System Admin has no real
    // stake in report content). "Confirm" is the same actor finishing what
    // they just created, not a separate reviewer checkpoint — the two-step
    // workflow's real separation is Researcher (create+confirm) vs. Human
    // Reviewer (independent approve), not Researcher vs. System Admin.
    perm('reportsDashboards', { read: true, create: true, write: true }),
    // RIO-RBAC-001 matrix: Researcher holds no Audit/System Logs access at
    // all — this previously doubled as "can request cross-org Sharing,"
    // which is removed as a side effect. Flag if the Sharing-request
    // capability still needs a home now that this grant is gone.
    perm('archiveSharingAudit'),
    // `create` added per the confirmed matrix (Researcher/Surveys: V/C/E).
    perm('surveyBuilder', { read: true, write: true, create: true }),
    perm('ncnpReport'),
    perm('initiatives', RO),
    perm('priorityOverride'),
  ] },
  { id: 'role_field_researcher', key: 'field_researcher', name: 'Field Researcher', description: 'Enters needs and documents the source and field notes.', crossEntity: false, permissions: [
    // Confirmed matrix (product team, Aug 12): Organization/Users = View.
    perm('entityTeam', RO), perm('rolesPermissions'), perm('onboardingConsent'),
    // Question Bank = View (unchanged); Studies = View/Create/Edit — widened
    // from View-only, mirrors this role's existing Needs/Evidence grant.
    perm('methodologyQuestionBank', RO), perm('studySurvey', { read: true, create: true, write: true }),
    // Needs/Evidence = View/Create/Edit (already matched — same grant
    // covers both, and the confirmed matrix gives both the same values for
    // this role, so no shared-module conflict here).
    perm('dataCollection', { read: true, write: true, create: true }),
    perm('dataImport'), perm('citizenChannel'), perm('aiReview'), perm('priorityScoring'),
    perm('dataQuality', RO),
    // Reports = View — was no access.
    perm('reportsDashboards', RO), perm('archiveSharingAudit'),
    // Surveys/Survey Builder = View/Create/Edit — was no access.
    perm('surveyBuilder', { read: true, create: true, write: true }), perm('ncnpReport'),
  ] },
  { id: 'role_human_reviewer', key: 'human_reviewer', name: 'Human Reviewer', description: 'Approves or rejects (with comments) a finalized Survey before it publishes.', crossEntity: false, permissions: [
    // RIO-RBAC-001 matrix (Aug 11): view-only on Organization/Users now
    // (was none).
    perm('entityTeam', RO), perm('rolesPermissions'), perm('onboardingConsent'),
    // RIO-FR-012 (Q31, client-confirmed 2026-08-20): Human Reviewer approves
    // or rejects a pending Question Bank change NCNP Admin submitted —
    // `approve`, not `write` (Reviewer never initiates a change directly).
    perm('methodologyQuestionBank', { read: true, approve: true }),
    // Matrix: Studies = View + Approve only for this role now — the
    // `create` grant that let the Approver generate public links
    // themselves is removed per the confirmed matrix.
    perm('studySurvey', { read: true, approve: true }),
    // Matrix: Needs = View + Approve (was view-only) — Approve is inert on
    // the Evidence/Documents side, since no evidence endpoint checks it.
    perm('dataCollection', { read: true, approve: true }),
    perm('dataImport', RO), perm('citizenChannel', RO),
    // `approve` (not `write`) — deciding on an AI classification
    // (Approve/Override/Reject — see
    // AiDecisionsService.approveAiReview/rejectAiReview) is shared with the
    // Researcher now (full parity — see role_ngo_research_officer above,
    // which also holds `approve`), a deliberate product decision that the
    // Approver is no longer a mandatory second reviewer for classification
    // specifically. This role never triggers classification/Retry itself
    // (no `write`) — that's still the Researcher's own action.
    perm('aiReview', { read: true, approve: true }),
    // `approve` ADDED per Q28 (client-confirmed): "Human Reviewer should
    // hold this [priority score approval] authority, per the approved
    // Roles & Permissions baseline ('approves or amends the AI's
    // classification/priority/duplicate detection before publication')."
    // No `write`/`create` — per Q27, this role doesn't directly edit the
    // computed score/tier/components, only approves it (or attaches a note/
    // flags low-confidence, routing it back to Data Analyst — a separate,
    // already-built flow, not gated on this permission).
    perm('priorityScoring', { read: true, approve: true }),
    // The manual override moved here from priorityScoring `approve`, which
    // this role already held — so its abilities are unchanged by the split.
    perm('priorityOverride', { read: true, approve: true }),
    // Reviewer's work starts at Studies/Reviewer-SLA, not an executive
    // dashboard, but they still need read access to Reports/Archive/Sharing
    // once a study's classification/review work is done. `export` —
    // product decision: the Approver can export a report's PDF/Excel
    // themselves, same as the Research Officer (reportsDashboards.export
    // above) — not just read it on-screen. `approve` — this is the actual
    // Approve/Reject/Archive step of the Report workflow (see
    // ReportsController's :id/approve, :id/reject, :id/archive, all gated
    // on this exact action) — without it the Approver could only read and
    // export a report, never release or reject one, which defeats the
    // Officer-confirms/Approver-approves two-step workflow entirely.
    perm('reportsDashboards', { read: true, approve: true, export: true }),
    // RIO-RBAC-001 matrix: Audit/System Logs = none for this role (was
    // read-only).
    perm('archiveSharingAudit'),
    // `write` restored (Aug 13 call, client-confirmed): the Reviewer does
    // curate questions during review — add, remove, or keep as-is, with a
    // mandatory reason on any removal (see UpdateSurveyQuestionsBody's
    // removalReasons, enforced in SurveysService.updateQuestions while the
    // survey is SUBMITTED). This reverses the Aug 11 matrix's literal
    // View+Approve-only reading, which had been explicitly flagged in this
    // file as needing exactly this confirmation before being treated as
    // final.
    perm('surveyBuilder', { read: true, write: true, approve: true }),
    perm('ncnpReport'),
    perm('initiatives', RO),
  ] },
  { id: 'role_data_analyst', key: 'data_analyst', name: 'Data Analyst', description: 'Processes data, reviews quality, and prepares reports and dashboards.', crossEntity: false, permissions: [
    // Confirmed matrix (product team, Aug 12): Organization/Users = View.
    perm('entityTeam', RO), perm('rolesPermissions'), perm('onboardingConsent'),
    // Question Bank = View; Studies = View — both unchanged, already matched.
    perm('methodologyQuestionBank', RO), perm('studySurvey', RO),
    // Confirmed (product team, Aug 12): Needs = View, Evidence/Documents =
    // View/Export — resolves to plain View here, since no endpoint in
    // EvidenceDocumentsController/EvidenceController checks `export` at
    // all (verified — Evidence has no export feature to grant). Ends the
    // RIO-DATA-003 temporary widening (Data Analyst could previously
    // create Needs directly) per this confirmation.
    //
    // `create` is granted back so the Data Analyst can UPLOAD an evidence
    // document. The same Aug 12 confirmation gives them "Generating the AI
    // Evidence Summary" and "Generating the Combined Summary Report", and
    // neither is reachable without a document to summarise — the upload
    // button on the Document-Based Summary tab is gated on exactly this
    // grant, so the owner of the step could not start it.
    //
    // ⚠ This is wider than the upload alone. `dataCollection:create` also
    // gates POST /studies/:studyId/needs and the four needs-import
    // endpoints, so it re-opens the direct Need creation the Aug 12
    // confirmation closed. Splitting evidence documents onto their own
    // permission is the clean fix, and is why this carries a warning rather
    // than being applied silently.
    perm('dataCollection', { read: true, create: true }),
    perm('dataImport', { read: true, write: true, create: true }), perm('citizenChannel'),
    perm('dataQuality', { read: true, write: true, approve: true, export: true }),
    // Confirmed (product team, Aug 12): Data Analyst owns "Generating the AI
    // Evidence Summary" and "Generating the Combined Summary Report" — both
    // gated on aiReview:write in this codebase (see
    // EvidenceDocumentsController / CombinedReportSummaryController). Note:
    // this same flag also covers the unrelated Need-classification-trigger
    // action (already held by ngo_admin/ngo_research_officer) — Data
    // Analyst can now trigger/retry that too, a minor side effect of one
    // flag covering three distinct actions, not something separately asked
    // for but accepted as harmless overlap.
    perm('aiReview', { read: true, write: true }),
    // `approve` KEPT here despite Q28 (client-confirmed) saying approval
    // authority belongs to Human Reviewer — see that role's own
    // priorityScoring grant, which now also holds `approve`. The code
    // gates two different actions on this one flag: PATCH .../override
    // (Data Analyst investigating/adjusting a score, per Q27 — "routes it
    // to NCNP Admin/Data Analyst for investigation") and PATCH .../approve
    // (Human Reviewer signing off, per Q28). There's no separate permission
    // action to split these cleanly today, so both roles hold `approve` —
    // Data Analyst keeps Override working (confirmed by
    // fr003-priority-scoring.e2e.spec's AC 4/AC 5), Human Reviewer gains
    // the ability to actually approve. Not a fully exclusive split per
    // either client answer, but the closest fit without introducing a new
    // permission action — flagged as a follow-up if the client wants a
    // stricter separation later.
    //
    // Superseded for the override (client, 2026-10-06): the Data Analyst may
    // no longer enter a score by hand. Override now sits on its own
    // `priorityOverride` module, which this role does NOT hold. `approve`
    // stays here only for approving a score and confirming an AI summary.
    perm('priorityScoring', { read: true, write: true, create: true, approve: true, export: true }),
    // Confirmed matrix: Reports = View/Create/Edit/Export/Share — `share`
    // added (was missing), no `approve` (matches the confirmed row exactly).
    perm('reportsDashboards', { read: true, write: true, create: true, export: true, share: true }),
    // Confirmed matrix: Audit/System Logs = none — was read-only, removed.
    perm('archiveSharingAudit'),
    // Confirmed matrix: Surveys/Survey Builder = View.
    perm('surveyBuilder', RO), perm('ncnpReport'),
    // RIO-FR-009 — Data Analyst can record/edit its own org's Initiatives
    // (decision-logging/FR-005 is already this role's territory) — see the
    // schema comment on the Initiative model for the Q41 ambiguity this
    // resolves pragmatically.
    perm('initiatives', { read: true, write: true, create: true }),
    // No manual score override (client, 2026-10-06) — see priorityOverride.
    perm('priorityOverride'),
  ] },
  { id: 'role_system_admin', key: 'system_admin', name: 'System Admin', description: 'Platform-wide operational authority: manages accounts, roles, permissions, audit log, and Edit rights over all configured/reference data (Methodology/Question Bank, Onboarding Consent & Data Sharing Policy content, and other configured databases) — System Reviewer holds the governance approval gate over the sensitive subset of that same data.', crossEntity: true, permissions: [
    perm('entityTeam', { read: true, write: true, create: true, export: true }),
    // RIO-RBAC-001 matrix (Aug 11): System Admin gets real write/create on
    // Roles & Permissions, Studies, Needs, Survey Builder, Question Bank
    // and Reports now — this role was previously read-only on almost
    // everything outside its own Administration/Audit scope, which didn't
    // match the confirmed matrix's "V/C/E(/Ap/Ex/Sh)" rows for System Admin
    // across those modules.
    perm('rolesPermissions', { read: true, write: true, create: true }),
    // RIO-RBAC-002 (client-confirmed, Round — governance split): System
    // Admin drafts/edits consent & data-sharing policy content; System
    // Reviewer holds the approve/publish gate below. Previously read-only
    // here, which made drafting a new policy version impossible for the
    // one role responsible for it.
    perm('onboardingConsent', { read: true, write: true, create: true }),
    perm('methodologyQuestionBank', { read: true, write: true, create: true }),
    perm('studySurvey', { read: true, write: true, create: true, approve: true, export: true, share: true }),
    perm('dataCollection', { read: true, write: true, create: true, approve: true, export: true, share: true }),
    perm('dataImport', RO), perm('citizenChannel', RO),
    perm('dataQuality', { read: true, write: true, approve: true, export: true }),
    perm('aiReview', RO),
    // `export` added per the confirmed matrix (System Admin/Dashboard: V/Ex).
    perm('priorityScoring', { read: true, export: true }),
    perm('reportsDashboards', { read: true, write: true, create: true, approve: true, export: true, share: true }),
    // `export` (on top of `read`) — RIO-FR-007: the BRD names System Admin as
    // the role that "manages ... the audit log", but this grant was read-only,
    // so the one role responsible for the audit log couldn't download it. The
    // audit CSV export (AuditController's GET /audit/export) is gated on
    // exactly `archiveSharingAudit:export`, and that action gates nothing else
    // in this module — Sharing uses create/approve, which System Admin
    // deliberately still lacks (owner-only approval, FR-014) — so this
    // widens audit export only, not Sharing.
    // `write` (RIO-FR-013, client Q25) — uploading a historical study on an
    // entity's behalf, the same "System Admin acts for any org" pattern
    // already used for Study creation (requireOrgId() resolves via
    // X-Act-As-Org for a crossEntity caller — no extra logic needed here).
    perm('archiveSharingAudit', { read: true, write: true, export: true }),
    perm('surveyBuilder', { read: true, write: true, create: true, approve: true, export: true, share: true }),
    // Generate a new NCNP Compiled Report snapshot for review, and publish
    // one a System Reviewer has already approved — `write` covers both
    // (this role never Approves/Rejects itself; that's exclusively
    // system_reviewer's `approve` bit below).
    perm('ncnpReport', { read: true, write: true }),
    // RIO-NFR-016 — the operational log. System Admin is the only role that
    // holds this module at all: the rows carry stack traces, internal
    // paths and cross-tenant detail. `export` gates the CSV download only
    // (GET /system-logs/export); there is no write action to grant, since
    // the table has no HTTP write path by design.
    perm('systemLogs', { read: true, export: true }),
    // RIO-NFR-010. `write` covers both acts that consume resources on a live
    // system: triggering a backup, and the retention sweep, which deletes
    // files.
    perm('backups', { read: true, write: true, export: true }),
    // RIO-FR-009 — full authority, cross-entity (create/edit for any org),
    // matching System Admin's cross-org Study-creation pattern elsewhere.
    perm('initiatives', { read: true, write: true, create: true, approve: true }),
    perm('priorityOverride'),
  ] },
  { id: 'role_read_only_viewer', key: 'read_only_viewer', name: 'Read-only Viewer', description: 'Views authorized outputs without editing.', crossEntity: false, permissions: [
    // Confirmed matrix (product team, Aug 12): Organization/Users = View.
    perm('entityTeam', RO), perm('rolesPermissions'), perm('onboardingConsent'),
    perm('methodologyQuestionBank', RO), perm('studySurvey', RO), perm('dataCollection', RO),
    perm('dataImport', RO), perm('citizenChannel'), perm('aiReview', RO), perm('priorityScoring', RO),
    perm('dataQuality', RO),
    // Confirmed (product team, Aug 12): Reports = View only for this role —
    // no Export. Export was in an earlier build; removed per this
    // confirmation.
    perm('reportsDashboards', RO),
    // Confirmed matrix: Audit/System Logs = none — was read-only, removed.
    perm('archiveSharingAudit'),
    // Confirmed matrix: Surveys/Survey Builder = View — was no access.
    perm('surveyBuilder', RO), perm('ncnpReport'),
    perm('initiatives', RO),
    perm('priorityOverride'),
  ] },
  // RIO-RBAC-001 (client-confirmed): "Center supervisor / NCNP supervisor"
  // is one combined role in the client's own Roles & Permissions sheet, not
  // two — "Program Supervisor" and "NCNP User" were built as separate roles
  // without that confirmation. The client's answer: one combined role,
  // cross-entity view/follow authority only, no edit rights on entity data.
  // `role_ncnp_user` (previously a separate role here) is retired — no
  // seeded or real user was ever assigned it (checked before removing), and
  // its own access was actually broken: the NCNP Compiled Report controller
  // gates on `archiveSharingAudit:read`, which the old ncnp_user grant
  // didn't hold (every module was `perm(m)` with no grant) — this role's
  // read access, including crossEntity: true here, already covers exactly
  // what NCNP viewing needs (assertCrossEntity() is the report's own
  // additional check — see NcnpReportService).
  { id: 'role_center_supervisor', key: 'center_supervisor', name: 'Center Supervisor (NCNP Supervisor)', description: 'Cross-entity view/follow authority to monitor studies, data, reports and the NCNP Compiled Report — no edit rights on entity data.', crossEntity: true, permissions: [
    perm('entityTeam', RO), perm('rolesPermissions'), perm('onboardingConsent'),
    perm('methodologyQuestionBank', RO), perm('studySurvey', RO), perm('dataCollection', RO),
    perm('dataImport', RO), perm('citizenChannel'), perm('aiReview', RO),
    perm('dataQuality', RO),
    // `export` added per the confirmed matrix (Center Supervisor/Dashboard: V/Ex).
    perm('priorityScoring', { read: true, export: true }),
    perm('reportsDashboards', { read: true, export: true }),
    // `export` added per the confirmed matrix (Center Supervisor/Audit: V/Ex).
    perm('archiveSharingAudit', { read: true, export: true }),
    // `read` added per the confirmed matrix (Center Supervisor/Surveys: V) —
    // this role previously had zero access to Survey Builder, not even view.
    perm('surveyBuilder', RO), perm('ncnpReport'),
    // RIO-FR-009 (client Q15) — NCNP/Center sees every Initiative by
    // default, read-only, same cross-entity oversight pattern as everything
    // else this role holds.
    perm('initiatives', RO),
    perm('priorityOverride'),
  ] },
  { id: 'role_citizen_guest', key: 'citizen_guest', name: 'Citizen / Beneficiary Guest', description: 'Responds to surveys through OTP verification; no internal application access.', crossEntity: false,
    permissions: PERMISSION_MODULES.map((m) => (m === 'citizenChannel' ? perm(m, { create: true }) : perm(m))) },
  // System Reviewer — reviews the NCNP Compiled Report before it publishes
  // (System Admin generates -> System Reviewer approves/rejects with
  // mandatory notes -> System Admin does the final publish; see
  // NcnpReportReviewService). Read-only everywhere else it's granted at
  // all (Needs/Surveys/Uploaded Documents/AI classification data) — no
  // create/write/approve on any of those, and no grant whatsoever on
  // entityTeam/rolesPermissions/onboardingConsent/archiveSharingAudit, so
  // Administration and the Audit Log stay exclusively System Admin's.
  // `aiReview` is read-only here specifically so this role can see
  // classification/duplicate data if a future merge-suggestion feature
  // needs it — no merge-confirm/reject action exists anywhere yet (see the
  // NCNP Report Review implementation plan), so nothing beyond `read` is
  // granted for it today.
  // RIO-RBAC-002 (client-confirmed, 2026-08-27 round) — no separate "NCNP
  // Admin" role: the governance/final-authority level is added onto this
  // role instead, so the matrix stays at 10 roles, not 11. System Reviewer
  // now holds two things: (1) the pre-existing NCNP Compiled Report
  // review/approve/reject gate, and (2) final approval authority over a
  // *narrow, named subset* of governance-sensitive configured data — it
  // does NOT get System Admin's general Edit authority over every
  // configured database, only an Approve gate on the specific modules
  // listed below. Also resolves this file's own earlier flagged warning on
  // `reportsDashboards`: client confirmed View + Export only, no Approve —
  // the general RPT01-14 Reports feature stays outside this role's
  // approval gate, exactly as previously guessed defensively.
  { id: 'role_system_reviewer', key: 'system_reviewer', name: 'System Reviewer', description: 'Platform-wide (not tied to one entity). Reviews and approves/rejects the NCNP Compiled Report (mandatory notes on rejection) before System Admin publishes it, and holds final approval authority over governance-sensitive configured data (roles, onboarding consent/data-sharing policy, methodology/question bank publication, citizen consent). View-only or no access everywhere else.', crossEntity: true, permissions: [
    // Client-confirmed: View + Approve (sign-off on new org/tenant creation).
    perm('entityTeam', { read: true, approve: true }),
    // Client-confirmed: View + Approve (sign-off on any new role created
    // during operations). Previously no access at all.
    perm('rolesPermissions', { read: true, approve: true }),
    // Client-confirmed: View + Approve — System Admin drafts/edits consent
    // & data-sharing policy content, System Reviewer approves/publishes.
    // Previously no access at all.
    perm('onboardingConsent', { read: true, approve: true }),
    // Client-confirmed: View + Approve — System Admin edits Methodology/
    // Question Bank config, System Reviewer gives final sign-off before it
    // goes live. Was view-only.
    perm('methodologyQuestionBank', { read: true, approve: true }),
    perm('studySurvey', RO), perm('dataCollection', RO), perm('dataImport', RO),
    perm('dataQuality', RO),
    // Client-confirmed: View + Approve — governance sign-off on the citizen
    // consent form specifically, not day-to-day channel operation.
    // Previously no access at all.
    perm('citizenChannel', { read: true, approve: true }),
    perm('aiReview', RO), perm('priorityScoring', RO),
    // Client-confirmed: View + Export, no Approve — the general RPT01-14
    // Reports feature stays outside this role's approval gate (the NCNP
    // Compiled Report is the separate `ncnpReport` module below).
    perm('reportsDashboards', { read: true, export: true }),
    // Client-confirmed: View only.
    perm('archiveSharingAudit', RO),
    perm('surveyBuilder', RO),
    perm('ncnpReport', { read: true, approve: true }),
  ] },
];

// citizen_guest is a public data source, not a login-capable account — excluded from user assignment.
export const LOGIN_ROLE_KEYS = ROLE_MATRIX.filter((r) => r.key !== 'citizen_guest').map((r) => r.key);

export function roleByKey(key: string): RoleDef | undefined {
  return ROLE_MATRIX.find((r) => r.key === key);
}

// `User.roleId` stores the full role id (e.g. 'role_center_supervisor'),
// not the short `key` `can()`/`getOrgStore().role` use — this is the
// matching lookup for callers that only have the id (e.g.
// PermissionGrantsService validating a grantee's role before creating a
// grant for them).
export function roleById(id: string): RoleDef | undefined {
  return ROLE_MATRIX.find((r) => r.id === id);
}
export function can(roleKey: string | undefined, module: PermissionModule, action: PermissionAction): boolean {
  if (!roleKey) return false;
  const p = roleByKey(roleKey)?.permissions.find((x) => x.module === module);
  return p ? p[action] === true : false;
}
