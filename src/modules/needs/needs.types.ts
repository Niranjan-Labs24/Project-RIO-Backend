import type { ConfidenceBand } from '../ai-decisions/confidence-band';
import type { AnalyticalStatus } from '../initiatives/initiatives.types';

export type NeedStatus =
  | 'draft'
  | 'pending_ai_classification'
  | 'evidence_submitted'
  | 'ai_classified'
  | 'ai_classification_failed'
  | 'reviewer_approved'
  | 'survey_created'
  | 'survey_published';

// RIO-FR-001: system-assigned only — see NeedsService.create /
// NeedsImportService, never accepted from the client (not in
// CreateNeedPayload/UpdateNeedPayload below).
export type NeedSource = 'manual_entry' | 'file_upload' | 'citizen_input' | 'field_survey';

export interface NeedRow {
  id: string;
  studyId: string;
  orgId: string;
  title: string;
  statement: string;
  village: string[];
  governorateIds: string[];
  centerIds: string[];
  source: NeedSource;
  referenceId: string | null;
  // RIO-DATA-003: autoincrement backing the system-generated internal
  // reference — see NeedsService.formatInternalReferenceId for the
  // human-legible "NEED-000123" form exposed on `Need` below.
  internalRefSeq: number;
  affectedPopulation: number | null;
  status: NeedStatus;
  // RIO-FR-009 (client Q17) — a second, independent status tracking the
  // Need's analytical/actionability lifecycle, alongside `status` above
  // (the data-collection workflow status). See InitiativesService for the
  // transition logic.
  analyticalStatus: AnalyticalStatus;
  domain: string | null;
  subDomain: string | null;
  // True when AI couldn't confidently classify this Need at all — every
  // active Domain/Sub-domain is implicitly in scope rather than one
  // specific pair (see schema.prisma's Need.allDomainsSelected comment).
  allDomainsSelected: boolean;
  // The real, multi-valued source of truth for this Need's classification
  // (see NeedDomain) — domain/subDomain above always mirror needDomains[0].
  // Empty while allDomainsSelected is true (deliberately not materialized
  // as one row per active Domain/Sub-domain — see schema comment).
  needDomains: { domain: string; subDomain: string }[];
  aiSuggestedDomain: string | null;
  aiSuggestedSubDomain: string | null;
  classifiedAt: Date | null;
  classificationError: string | null;
  // A staged (not-yet-decided) Override — see schema.prisma's comment on
  // Need.proposedDomains. Cleared once approved/rejected.
  proposedDomains: unknown;
  proposedReason: string | null;
  gapType: string | null;
  // RIO-FR-003 AC 1 — the human-assigned urgency level, and AC 6's extracted
  // themes. Urgency is null until someone sets it; themes are [] until
  // extraction has run.
  urgency: string | null;
  themes: string[];
  affectedPeople: number | null;
  affectedHouseholds: number | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * UAT DQ-08 — a need that was merged into another one. It stays visible in
 * its study (greyed, marked "Merged into NEED-xxx") with its own reference
 * kept for traceability; it is never counted, scored or reported on.
 */
export interface MergedNeed {
  id: string;
  internalReferenceId: string;
  title: string;
  mergedIntoNeedId: string;
  /** The surviving need's reference, e.g. "NEED-000042". */
  mergedIntoReferenceId: string | null;
  mergedIntoTitle: string | null;
  /** When the merge was confirmed (the latest one, if it was ever redone). */
  mergedAt: string | null;
}

export interface Need {
  id: string;
  studyId: string;
  // RIO-RBAC-002 (client-confirmed, 2026-08-27 round) — same reasoning as
  // Study.orgId: System Admin acting on a Need it's viewing (e.g. creating
  // a Public Survey Link) needs to know which org to send as
  // X-Act-As-Org. Always present.
  orgId: string;
  title: string;
  statement: string;
  village: string[];
  // Optional link into the KSA Geographic Reference master data — additive
  // alongside `village`, not a replacement. Multi-select Governorates and
  // Centers (see NeedGovernorate/NeedCenter join tables) — a single Need
  // can span multiple geographic areas. Both must be a subset of the
  // owning Study's own selected governorateIds/centerIds — checked in
  // NeedsService, not enforceable by the FK alone. No Region field —
  // derived live from the owning Organization's own single regionId.
  governorateIds: string[];
  centerIds: string[];
  source: NeedSource;
  referenceId: string | null;
  // RIO-DATA-003: system-generated, never user-supplied or user-editable —
  // "NEED-000123" form, see NeedsService.formatInternalReferenceId.
  internalReferenceId: string;
  // Roughly how many people this Need affects — the recorder's own estimate,
  // asked for on the need-entry form (client-confirmed Option A). Null when
  // it wasn't answered, and on every Need recorded before the question
  // existed; the Top-Priority Report prints a dash and says why rather than
  // substituting the study-area population. See schema.prisma's comment.
  affectedPopulation: number | null;
  status: NeedStatus;
  // RIO-FR-009 (client Q17) — second, independent status alongside `status`
  // above; see InitiativesService for the transition logic that maintains it.
  analyticalStatus: AnalyticalStatus;
  // No longer set at creation — AI Classification runs automatically right
  // after a Need is saved (see NeedsService.create /
  // AiDecisionsService.classifyAutomatically). domain/subDomain are the
  // Approver's final ("Approved") decision, written only by
  // AiDecisionsService.review — never equal to aiSuggestedDomain by
  // construction once an override happens.
  domain: string | null;
  subDomain: string | null;
  // True when AI couldn't confidently classify this Need at all — every
  // active Domain/Sub-domain is implicitly in scope rather than one
  // specific pair (see schema.prisma's Need.allDomainsSelected comment).
  allDomainsSelected: boolean;
  // The real, multi-valued source of truth for this Need's classification
  // (see NeedDomain) — domain/subDomain above always mirror needDomains[0].
  // Empty while allDomainsSelected is true (deliberately not materialized
  // as one row per active Domain/Sub-domain — see schema comment).
  needDomains: { domain: string; subDomain: string }[];
  // AI Classification's own original suggestion — written once when
  // classification completes and never overwritten again, including on
  // Approver override, so it always reflects what the AI actually
  // predicted. See AiDecisionsService.classifyAutomatically/review.
  aiSuggestedDomain: string | null;
  aiSuggestedSubDomain: string | null;
  // RIO-AI-001 — the latest classification's self-reported confidence and its
  // resolved band, surfaced on the Need itself so the Needs list can show and
  // filter on it. Without this a reviewer had to open every Need one at a time
  // to discover which ones the AI was unsure about, which is the opposite of
  // "flagged for closer reviewer attention".
  //
  // `null` band means no classification has run yet (a draft /
  // pending_ai_classification / ai_classification_failed Need) — distinct from
  // the 'not_reported' band, which means one DID run and returned no
  // confidence.
  aiConfidence: number | null;
  aiConfidenceBand: ConfidenceBand | null;
  classifiedAt: string | null;
  classificationError: string | null;
  // A staged (not-yet-decided) Override, visible to anyone reviewing this
  // Need regardless of who staged it or in which session — see
  // AiDecisionsService.overrideDomainPreview and schema.prisma's comment on
  // Need.proposedDomains. Cleared (both null) once approved/rejected.
  proposedDomains: Array<{ domain: string; subDomain: string }> | null;
  proposedReason: string | null;
  // RIO-FR-005 (Q12) — one of GAP_TYPES (see needs.contract.ts), or null.
  // Analyst-entered, never auto-calculated (see schema.prisma's comment on
  // Need.gapType for why the Reports module's separate heuristic isn't
  // reused here).
  gapType: string | null;
  // RIO-FR-003 AC 1 — the human-assigned urgency level, and AC 6's extracted
  // themes. Urgency is null until someone sets it; themes are [] until
  // extraction has run.
  urgency: string | null;
  themes: string[];
  // RIO-FR-005 (Round 4, client-confirmed 2026-08-24) — "Roughly how many
  // people/households does this need affect?", entered on the need-entry
  // form. This is the PRIMARY Affected Population value — see
  // schema.prisma's comment on Need.affectedPeople for the GASTAT
  // cross-check that's still blocked pending the client's actual dataset.
  affectedPeople: number | null;
  affectedHouseholds: number | null;
  createdBy: string;
  // Resolved display name for Entered By — null if the creating user has
  // since been removed (e.g. no self-org lookup for a deleted account).
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateNeedPayload {
  // Optional — see NeedsService.create()'s fallback-title derivation.
  title?: string;
  statement: string;
  village?: string[];
  governorateIds?: string[];
  centerIds?: string[];
  referenceId?: string;
  affectedPopulation?: number;
  affectedPeople?: number;
  affectedHouseholds?: number;
}

export interface UpdateNeedPayload {
  title?: string;
  statement?: string;
  village?: string[];
  governorateIds?: string[];
  centerIds?: string[];
  referenceId?: string | null;
  // Explicit null clears the estimate; omitted leaves it untouched.
  affectedPopulation?: number | null;
  affectedPeople?: number | null;
  affectedHouseholds?: number | null;
}

// A Need is editable up through classification being attempted, but NOT
// once ai_classified — editing the Statement/Governorates/Centers after a
// classification has run would leave that classification stale against
// changed input. To edit an ai_classified (or later) Need, an Approver
// must first Reject it on the AI Review screen, which resets status back
// to pending_ai_classification (see AiDecisionsService's reject handling)
// so a fresh classification runs against the edited Need.
export const NEED_EDITABLE_STATUSES: readonly NeedStatus[] = [
  'draft',
  'pending_ai_classification',
  'ai_classification_failed',
];

// Evidence gets its own, slightly wider window than the Need's own
// Statement/Governorates/Centers: classification never reads evidence
// content (the Statement is always the sole classification input — see
// AiDecisionsService), so attaching/removing a file after classification
// completes doesn't invalidate anything already computed, unlike editing
// the Need itself. Also closes a real race: classification is triggered
// automatically, server-side, the instant a Need is created — if evidence
// upload were gated on NEED_EDITABLE_STATUSES (which excludes
// ai_classified), a fast classification could flip the Need to
// ai_classified before the frontend's post-create evidence upload calls
// even land, silently rejecting them. Locks only once reviewer_approved+ —
// once an Approver has actually acted on this Need.
export const EVIDENCE_EDITABLE_STATUSES: readonly NeedStatus[] = [
  ...NEED_EDITABLE_STATUSES,
  'ai_classified',
];

/** UAT PRI-05 (49 items) — a need's severity as the need page shows it. */
export interface NeedSeverity {
  /** From the survey responses (0-100); null when no survey has scored results.
   *  When set, the manual value can't be changed. */
  surveySeverity: number | null;
  /** Entered by hand (0-100) for a need with no survey data. */
  manualSeverity: number | null;
  manualSeverityReason: string | null;
  manualSeveritySetByName: string | null;
  manualSeveritySetAt: string | null;
}
