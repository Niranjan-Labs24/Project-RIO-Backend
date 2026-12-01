import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { TenantPrismaService } from '../../tenancy/tenant-prisma.service';
import { AuditService } from '../audit/audit.service';
import { requireActor } from '../../tenancy/org-context';
import { auditFieldLabel } from '../audit/audit-field-labels';
import { Prisma } from '../../generated/prisma';
import { recomputeKpiCodes } from './kpi-codes';
import { questionChangeKinds } from './question-change-kind';

export interface UpdateQuestionInput {
  questionText?: string;
  domain?: string;
  subDomain?: string;
  indicator?: string | null;
  kpi?: string | null;
  // Client-reported (2026-09-24): editing a question always showed/saved
  // the English text even when Arabic text already existed on the row —
  // there was no way to edit it in-app at all (the Arabic columns were
  // populated once from the client's Question_Bank.xlsx import — see
  // QuestionManagementItem.questionTextAr's own comment — with no update
  // path since). These three close that gap.
  questionTextAr?: string | null;
  indicatorAr?: string | null;
  kpiAr?: string | null;
}

export interface CreateQuestionInput {
  /** Ignored — UAT MET-05: the code is generated from the domain (see nextQuestionId). */
  questionId?: string;
  domain: string;
  subDomain: string;
  indicator?: string;
  kpi?: string;
  questionText: string;
  answerType: 'select' | 'multiselect' | 'numeric' | 'checklist' | 'open_ended';
  answerOptions?: string[];
  requiredOptional: 'required' | 'optional';
}

// RIO-FR-012 (AC2, Q1 client-confirmed) — measurementMode is the decomposed
// base type the scoring engine keys off (schema.prisma's own comment on
// Question.measurementMode). OPEN_TEXT is already a recognized non-scoring
// mode there (DeterministicScoringService.NON_SCORING_MODES) — 27 existing
// v5.0 questions already use isScoreable:false today, so this reuses a
// real, already-exercised code path rather than inventing a new one.
const MEASUREMENT_MODE_BY_ANSWER_TYPE: Record<CreateQuestionInput['answerType'], string> = {
  select: 'SINGLE_SELECT',
  multiselect: 'MULTI_SELECT',
  numeric: 'NUMERIC',
  checklist: 'CHECKLIST_MATRIX',
  open_ended: 'OPEN_TEXT',
};

@Injectable()
export class QuestionsService {
  constructor(
    private readonly tenant: TenantPrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * RIO-AI-005: a question's identity is (methodologyVersionId, questionId), so
   * every Question Bank read has to name a version. An explicit `label` is the
   * caller's own snapshot (Survey.methodologyVersion); with none, the latest
   * PUBLISHED version wins — the same fallback DeterministicScoringService and
   * ScoreRollupService already use, so the picker can never offer questions from
   * a version the scoring engine would not resolve.
   *
   * Deliberately NOT "any version": before version scoping existed, these reads
   * spanned every bank at once, which is what let a second import surface ~297
   * near-identical questions and made surveys pick the unscoreable legacy twin
   * of a real question.
   */
  private async resolveVersionId(label?: string): Promise<string> {
    const mv = await this.tenant.runAsSupervisor((tx) =>
      tx.methodologyVersion.findFirst({
        where: label ? { version: label } : { status: 'PUBLISHED' },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      }),
    );
    if (!mv) {
      throw new NotFoundException({
        error: {
          code: 'METHODOLOGY_VERSION_NOT_FOUND',
          message: label
            ? `Methodology version "${label}" is not configured on this platform.`
            : 'No published methodology version is configured yet. Import and publish the approved methodology baseline first.',
        },
      });
    }
    return mv.id;
  }

  /**
   * Only fielded questions are selectable: the 7 questionnaire-structure, roster
   * and template-pattern modules (XDM-01..07) are instrument scaffolding, not
   * questions a Researcher can add to a survey. `usedInMvp` additionally hides
   * anything the methodology marks as out of MVP scope (and SOC-08, which is on
   * hold under the sensitivity protocol). `isActive` excludes a deactivated
   * question (RIO-FR-012) from new-survey browsing and AI recommendations —
   * deliberately NOT filtered on already-published SurveyQuestion rows
   * elsewhere, so a survey that already included it is untouched.
   */
  private selectableWhere(methodologyVersionId: string): Prisma.QuestionWhereInput {
    return {
      methodologyVersionId,
      usedInMvp: true,
      isFielded: true,
      isActive: true,
      // RIO-FR-012 (Q30/Q31, client-confirmed 2026-08-20) — a pending or
      // historical version must never surface here: new surveys are always
      // built from whichever row is both current AND already approved.
      isCurrentVersion: true,
      approvalStatus: 'approved',
    };
  }

  async getDomainOptions(methodologyVersion?: string): Promise<Array<{ domain: string; subDomain: string }>> {
    const methodologyVersionId = await this.resolveVersionId(methodologyVersion);
    return this.tenant.runAsSupervisor((tx) =>
      tx.question.findMany({
        where: this.selectableWhere(methodologyVersionId),
        select: { domain: true, subDomain: true },
        distinct: ['domain', 'subDomain'],
        orderBy: [{ domain: 'asc' }, { subDomain: 'asc' }],
      }),
    );
  }

  // Suggestions for the Custom Question Editor's KPI field — free text
  // remains the final value either way (KPI has no fixed vocabulary the way
  // Domain/Sub-domain do, since it's nearly 1:1 with individual questions),
  // this just surfaces what's already in use so a Researcher naming a new
  // custom question's KPI can reuse existing wording instead of guessing.
  async getKpiOptions(methodologyVersion?: string): Promise<string[]> {
    const methodologyVersionId = await this.resolveVersionId(methodologyVersion);
    const rows = await this.tenant.runAsSupervisor((tx) =>
      tx.question.findMany({
        where: { ...this.selectableWhere(methodologyVersionId), kpi: { not: null } },
        select: { kpi: true },
        distinct: ['kpi'],
        orderBy: { kpi: 'asc' },
      }),
    );
    return rows.map((r) => r.kpi).filter((kpi): kpi is string => Boolean(kpi));
  }

  // SVB-02 — every KPI's display code for the methodology version, keyed by
  // the KPI text and by its anchor code (the text before " — "). Dashboards
  // and roll-ups store a KPI by its text, so they relabel through this map.
  async getKpiCodes(methodologyVersion?: string): Promise<Array<{ kpi: string; kpiKey: string; kpiCode: string }>> {
    const methodologyVersionId = await this.resolveVersionId(methodologyVersion);
    const rows = await this.tenant.runAsSupervisor((tx) =>
      tx.question.findMany({
        where: { methodologyVersionId, isCurrentVersion: true, kpi: { not: null }, kpiCode: { not: null } },
        select: { kpi: true, kpiCode: true },
        distinct: ['kpi'],
      }),
    );
    return rows
      .filter((r): r is { kpi: string; kpiCode: string } => Boolean(r.kpi && r.kpiCode))
      .map((r) => ({ kpi: r.kpi, kpiKey: r.kpi.split(' — ')[0]!.trim(), kpiCode: r.kpiCode }));
  }

  // Survey Builder's Sample Description "Target Group" field (RIO-FR-011)
  // used to be free text. It describes the same underlying concept as the
  // Question Bank's per-question `targetRespondent` (METH — Question Bank
  // column J — "who answers this question": head of household, caregiver of
  // a child 0-59 months, etc.) — 16 confirmed methodology vocabulary values,
  // already imported for all 193 questions but never surfaced anywhere in
  // the UI until now. Sourced live from the Question Bank, not hardcoded, so
  // it tracks whatever the current methodology version actually contains.
  async getTargetRespondentOptions(methodologyVersion?: string): Promise<string[]> {
    const methodologyVersionId = await this.resolveVersionId(methodologyVersion);
    const rows = await this.tenant.runAsSupervisor((tx) =>
      tx.question.findMany({
        where: { ...this.selectableWhere(methodologyVersionId), targetRespondent: { not: null } },
        select: { targetRespondent: true },
        distinct: ['targetRespondent'],
        orderBy: { targetRespondent: 'asc' },
      }),
    );
    return rows
      .map((r) => r.targetRespondent)
      .filter((v): v is string => Boolean(v));
  }

  // Empty `pairs` means "every selectable Question Bank entry in this version" —
  // used for a Need that's allDomainsSelected (AI couldn't classify it into
  // anything specific), same convention as
  // SurveysService.generateSuggestedQuestions on the multi-domain path.
  // Non-empty `pairs` matches any of them (OR), covering both a single
  // classified pair and an already-approved multi-domain Need's several pairs.
  async getQuestions(
    pairs: Array<{ domain: string; subDomain: string }>,
    methodologyVersion?: string,
  ) {
    const methodologyVersionId = await this.resolveVersionId(methodologyVersion);
    const base = this.selectableWhere(methodologyVersionId);
    const rows = await this.tenant.runAsSupervisor((tx) =>
      tx.question.findMany({
        where:
          pairs.length > 0
            ? { ...base, OR: pairs.map((p) => ({ domain: p.domain, subDomain: p.subDomain })) }
            : base,
        orderBy: { questionId: 'asc' },
      }),
    );
    return rows.map((r) => this.toQuestionRow(r));
  }

  // RIO-FR-012 — admin management listing. Same structural filters as
  // getQuestions (usedInMvp/isFielded still exclude instrument scaffolding
  // like XDM-01..07) but deliberately WITHOUT the isActive filter
  // selectableWhere applies — an admin curating the bank needs to see
  // deactivated questions too, in order to reactivate them. Gated at the
  // controller on methodologyQuestionBank:write (NCNP Admin only, per
  // Q31), unlike getQuestions (read-only, used by the Survey Builder's own
  // question-bank browsing). Always isCurrentVersion:true — a row with a
  // pending edit still shows its live (pre-edit) content here until that
  // edit is approved; the pending edit itself is visible via
  // listPendingApprovals.
  async getQuestionsForManagement(
    pairs: Array<{ domain: string; subDomain: string }>,
    methodologyVersion?: string,
  ) {
    const methodologyVersionId = await this.resolveVersionId(methodologyVersion);
    const base: Prisma.QuestionWhereInput = {
      methodologyVersionId,
      usedInMvp: true,
      isFielded: true,
      isCurrentVersion: true,
    };
    const rows = await this.tenant.runAsSupervisor((tx) =>
      tx.question.findMany({
        where:
          pairs.length > 0
            ? { ...base, OR: pairs.map((p) => ({ domain: p.domain, subDomain: p.subDomain })) }
            : base,
        orderBy: { questionId: 'asc' },
      }),
    );
    return rows.map((r) => this.toQuestionRow(r));
  }

  // RIO-FR-012 (Q31) — Human Reviewer's approval queue: every question-bank
  // change (edit/deactivate/reactivate) submitted by NCNP Admin sits here as
  // a non-current, pending row until approved or rejected. Cross-version
  // scoped (not filtered by methodologyVersionId) since a Reviewer's queue
  // is a single worklist, not a per-version browse.
  async listPendingApprovals() {
    const { rows, kinds } = await this.tenant.runAsSupervisor(async (tx) => {
      const rows = await tx.question.findMany({
        where: { approvalStatus: 'pending_approval' },
        orderBy: { submittedAt: 'asc' },
      });
      return { rows, kinds: await questionChangeKinds(tx, rows) };
    });
    // UAT NEW-01 (30 Nov retest) — each row says what is being approved
    // ("Approve deactivation of question GOV-03"), not just which question.
    return rows.map((r) => ({ ...this.toQuestionRow(r), changeKind: kinds.get(r.id) ?? 'edited' }));
  }

  private toQuestionRow(r: {
    id: string;
    questionId: string;
    domain: string;
    subDomain: string;
    indicator: string | null;
    kpi: string | null;
    indicatorCode?: string | null;
    kpiCode?: string | null;
    priorityWeight: Prisma.Decimal | null;
    questionText: string;
    // RIO Arabic Localization — Approach 3 (Hybrid, client-confirmed
    // 2026-09-04). Seeded from Question_Bank.xlsx's client-supplied "QB
    // Arabic" sheet (see prisma/import-question-bank-arabic.ts) — null for
    // any question added since that import until its Arabic text is
    // supplied. `answerOptionsAr` is positionally parallel to
    // `answerOptions`.
    questionTextAr: string | null;
    indicatorAr: string | null;
    kpiAr: string | null;
    answerOptionsAr: unknown;
    answerType: string;
    answerOptions: unknown;
    requiredOptional: string;
    usedInMvp: boolean;
    reportMapping: string | null;
    answerTypeRaw: string | null;
    measurementMode: string;
    rosterScope: string | null;
    rosterLoop: string | null;
    isCompound: boolean;
    isScoreable: boolean;
    analyticalCategory: string | null;
    targetRespondent: string | null;
    feedsKpiAnchor: string | null;
    isActive: boolean;
    deactivatedAt: Date | null;
    version: number;
    isCurrentVersion: boolean;
    approvalStatus: string;
    submittedAt: Date | null;
    reviewedAt: Date | null;
    rejectionReason: string | null;
  }) {
    return {
      id: r.id,
      questionId: r.questionId,
      domain: r.domain,
      subDomain: r.subDomain,
      indicator: r.indicator,
      kpi: r.kpi,
      // SVB-02 — the parent Indicator's code and the KPI's own code
      // ([indicatorCode]-[n]); display labels only.
      indicatorCode: r.indicatorCode ?? null,
      kpiCode: r.kpiCode ?? null,
      // RIO-AI-002: the Domain → Indicator → KPI → Weight linkage needs to
      // be visible wherever a Researcher browses/picks Question Bank
      // entries, not just after they've been added to a survey (see
      // SurveysService.toQuestionDto's includeWeight for that side).
      priorityWeight: r.priorityWeight?.toNumber() ?? null,
      questionText: r.questionText,
      questionTextAr: r.questionTextAr,
      indicatorAr: r.indicatorAr,
      kpiAr: r.kpiAr,
      answerOptionsAr:
        typeof r.answerOptionsAr === 'string' ? JSON.parse(r.answerOptionsAr) : r.answerOptionsAr,
      answerType: r.answerType,
      answerOptions: typeof r.answerOptions === 'string' ? JSON.parse(r.answerOptions) : r.answerOptions,
      requiredOptional: r.requiredOptional,
      usedInMvp: r.usedInMvp,
      reportMapping: r.reportMapping,
      // v5.0 methodology attributes the Survey Builder needs to render and
      // explain a question correctly — the raw answer-type label, whether it is
      // administered per eligible person, its analytical category (which governs
      // what a poor score implies), and whether it is a diagnostic item that
      // deliberately does not enter the scores.
      answerTypeRaw: r.answerTypeRaw,
      measurementMode: r.measurementMode,
      rosterScope: r.rosterScope,
      rosterLoop: r.rosterLoop,
      isCompound: r.isCompound,
      isScoreable: r.isScoreable,
      analyticalCategory: r.analyticalCategory,
      targetRespondent: r.targetRespondent,
      feedsKpiAnchor: r.feedsKpiAnchor,
      // RIO-FR-012 — admin management state. Always PUBLISHED true on the
      // read-only getQuestions() path (selectableWhere filters isActive:true),
      // but meaningful on getQuestionsForManagement, which shows both.
      isActive: r.isActive,
      deactivatedAt: r.deactivatedAt ? r.deactivatedAt.toISOString() : null,
      // RIO-FR-012 (Q30/Q31) — version/approval state, so the admin UI can
      // show "pending approval" and the Reviewer's queue can show what
      // changed and when it was submitted.
      version: r.version,
      isCurrentVersion: r.isCurrentVersion,
      approvalStatus: r.approvalStatus,
      submittedAt: r.submittedAt ? r.submittedAt.toISOString() : null,
      reviewedAt: r.reviewedAt ? r.reviewedAt.toISOString() : null,
      rejectionReason: r.rejectionReason,
    };
  }

  private async findOrThrow(id: string) {
    const row = await this.tenant.runAsSupervisor((tx) => tx.question.findUnique({ where: { id } }));
    if (!row) {
      throw new NotFoundException({ error: { code: 'QUESTION_NOT_FOUND', message: 'Question not found' } });
    }
    return row;
  }

  // RIO-FR-012 (Q30/Q31, client-confirmed 2026-08-20) — every submitted
  // change creates a NEW row rather than mutating the current one in place,
  // pinned to isCurrentVersion:false + approvalStatus:'pending_approval'
  // until a Human Reviewer approves it. The row this creates from is left
  // completely untouched (still isCurrentVersion:true, still governing new
  // surveys and Question Bank browsing) — this is also what keeps an
  // already-published SurveyQuestion pinned to its exact original config:
  // its FK points at that untouched row's id, which this method never
  // updates or deletes.
  private async createPendingVersion(
    currentId: string,
    overrides: Partial<
      Pick<
        Prisma.QuestionUncheckedCreateInput,
        | 'questionText' | 'domain' | 'subDomain' | 'indicator' | 'kpi' | 'isActive' | 'deactivatedAt' | 'deactivatedBy'
        | 'questionTextAr' | 'indicatorAr' | 'kpiAr'
      >
    >,
  ) {
    const actorId = requireActor();
    const current = await this.findOrThrow(currentId);
    if (!current.isCurrentVersion) {
      throw new ConflictException({
        error: {
          code: 'QUESTION_NOT_CURRENT_VERSION',
          message: 'This question row is not the current version — refresh and try again.',
        },
      });
    }
    // The pending change lives on its OWN row, so the current (approved) row
    // never carries the status itself. Without this check a second change
    // collided with the first on the version number and failed with a 500
    // (UAT MET-01: "تعذّر حفظ التغييرات" on deactivating a question).
    const pendingChange =
      current.approvalStatus === 'pending_approval' ||
      (await this.tenant.runAsSupervisor((tx) =>
        tx.question.count({ where: { previousVersionId: current.id, approvalStatus: 'pending_approval' } }),
      )) > 0;
    if (pendingChange) {
      throw new ConflictException({
        error: {
          code: 'QUESTION_HAS_PENDING_CHANGE',
          message: 'This question already has a change awaiting approval.',
        },
      });
    }

    // Destructure out the identity/version-bookkeeping fields that must
    // never be copied verbatim into the new row.
    const {
      id: _id,
      version,
      isCurrentVersion: _isCurrentVersion,
      approvalStatus: _approvalStatus,
      previousVersionId: _previousVersionId,
      submittedBy: _submittedBy,
      submittedAt: _submittedAt,
      reviewedBy: _reviewedBy,
      reviewedAt: _reviewedAt,
      rejectionReason: _rejectionReason,
      answerOptions,
      answerOptionsAr,
      conditionalRule,
      ...rest
    } = current;

    // Numbered after every row this question has ever had, not after the
    // current one: a rejected change keeps its row (and its number), so
    // `version + 1` collided with it on the next edit and failed with a 500
    // (UAT MET-01, after any rejected change).
    const latest = await this.tenant.runAsSupervisor((tx) =>
      tx.question.aggregate({
        where: { methodologyVersionId: current.methodologyVersionId, questionId: current.questionId },
        _max: { version: true },
      }),
    );
    const nextVersion = Math.max(version, latest._max.version ?? version) + 1;

    let pending;
    try {
      pending = await this.tenant.runAsSupervisorWrite((tx) =>
        tx.question.create({
          data: {
            ...rest,
            answerOptions: answerOptions === null ? Prisma.JsonNull : answerOptions,
            answerOptionsAr: answerOptionsAr === null ? Prisma.JsonNull : answerOptionsAr,
            conditionalRule: conditionalRule === null ? Prisma.JsonNull : conditionalRule,
            ...overrides,
            version: nextVersion,
            isCurrentVersion: false,
            approvalStatus: 'pending_approval',
            previousVersionId: current.id,
            submittedBy: actorId,
            submittedAt: new Date(),
          },
        }),
      );
    } catch (err) {
      // Two changes submitted at the same moment: a clear 409, never a 500.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          error: {
            code: 'QUESTION_HAS_PENDING_CHANGE',
            message: 'This question already has a change awaiting approval.',
          },
        });
      }
      throw err;
    }

    await this.audit.record({
      action: 'edit',
      entityType: 'question',
      entityId: pending.id,
      entityLabel: current.questionText,
      changes: (Object.keys(overrides) as Array<keyof typeof overrides>).map((k) => ({
        field: auditFieldLabel(k),
        before: current[k as keyof typeof current],
        after: overrides[k],
      })),
      metadata: { supersedes: current.id, awaitingApproval: true },
    });

    // SVB-02 — label the pending version too, so the Reviewer sees its code.
    return this.withKpiCodes(pending);
  }

  // SVB-02 — recompute the version's indicator/KPI codes after a question
  // bank change, then re-read the row so its own codes are current.
  private async withKpiCodes<T extends { id: string; methodologyVersionId: string }>(row: T): Promise<T> {
    return this.tenant.runAsSupervisorWrite(async (tx) => {
      await recomputeKpiCodes(tx, row.methodologyVersionId);
      return ((await tx.question.findUnique({ where: { id: row.id } })) ?? row) as T;
    });
  }

  // RIO-FR-012 (AC3, Q31 client-confirmed) — a genuinely new question, not
  // an edit of an existing one. "Creating a new question" is explicitly
  // listed among the change types requiring Human Reviewer approval before
  // it's active for new surveys — so this starts life exactly like a
  // pending edit (approvalStatus: 'pending_approval'), just with no
  // previousVersionId to supersede. approve() already handles a null
  // previousVersionId correctly (see its own `if (pending.previousVersionId)`
  // guard) — that branch existed before this method did, so this reuses an
  // already-working path rather than adding a new one.
  //
  // isCurrentVersion: true from the start (unlike a pending edit, which
  // stays false until approved) — there is no prior approved row for this
  // questionId to keep serving in the meantime, so nothing is "current"
  // until this becomes it. It still can't be recommended or selected for a
  // new survey while pending: selectableWhere requires
  // approvalStatus:'approved' as well, which this only gets on approval.
  // UAT MET-05 — a new question's code follows its domain's prefix and
  // sequence in upper case (GOV-20 after GOV-19), the way the methodology
  // numbers its own questions; typed codes produced "hlt-070" for a
  // Governance question. The prefix is the one the domain's questions in this
  // version already use, so it matches whatever the imported methodology chose.
  async nextQuestionId(domain: string, methodologyVersionId?: string): Promise<string> {
    const versionId = methodologyVersionId ?? (await this.resolveVersionId());
    const ids = await this.tenant.runAsSupervisor(async (tx) => {
      const inDomain = await tx.question.findMany({
        where: { methodologyVersionId: versionId, domain },
        select: { questionId: true },
      });
      return inDomain.map((q) => q.questionId);
    });
    const counts = new Map<string, number>();
    for (const id of ids) {
      const m = /^([A-Za-z]+)-\d+$/.exec(id);
      if (m) counts.set(m[1]!.toUpperCase(), (counts.get(m[1]!.toUpperCase()) ?? 0) + 1);
    }
    const prefix =
      [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ??
      (domain.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'Q');
    const used = await this.tenant.runAsSupervisor((tx) =>
      tx.question.findMany({
        where: { methodologyVersionId: versionId, questionId: { startsWith: `${prefix}-`, mode: 'insensitive' } },
        select: { questionId: true },
      }),
    );
    const max = used.reduce((n, q) => Math.max(n, Number(/-(\d+)$/.exec(q.questionId)?.[1] ?? 0)), 0);
    return `${prefix}-${String(max + 1).padStart(2, '0')}`;
  }

  async create(input: CreateQuestionInput) {
    const actorId = requireActor();
    const methodologyVersionId = await this.resolveVersionId();
    const questionId = await this.nextQuestionId(input.domain, methodologyVersionId);

    if ((input.answerType === 'select' || input.answerType === 'multiselect' || input.answerType === 'checklist')
      && (!input.answerOptions || input.answerOptions.length === 0)) {
      throw new ConflictException({
        error: {
          code: 'ANSWER_OPTIONS_REQUIRED',
          message: `Answer options are required for a "${input.answerType}" question.`,
        },
      });
    }

    let created;
    try {
      created = await this.tenant.runAsSupervisorWrite((tx) =>
        tx.question.create({
          data: {
            questionId,
            domain: input.domain,
            subDomain: input.subDomain,
            indicator: input.indicator ?? null,
            kpi: input.kpi ?? null,
            questionText: input.questionText,
            answerType: input.answerType,
            answerOptions: input.answerOptions && input.answerOptions.length > 0
              ? input.answerOptions
              : Prisma.JsonNull,
            requiredOptional: input.requiredOptional,
            measurementMode: MEASUREMENT_MODE_BY_ANSWER_TYPE[input.answerType],
            // RIO-FR-012 AC2 — an open-ended question is free text: no
            // ScoringLookup mapping exists or is meaningful for it, so it
            // must never be scored. Matches the 27 existing v5.0 questions
            // already marked isScoreable:false.
            isScoreable: input.answerType !== 'open_ended',
            methodologyVersionId,
            usedInMvp: true,
            isFielded: true,
            isHouseholdFielded: true,
            version: 1,
            isCurrentVersion: true,
            approvalStatus: 'pending_approval',
            submittedBy: actorId,
            submittedAt: new Date(),
          },
        }),
      );
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          error: {
            code: 'QUESTION_ID_TAKEN',
            message: `"${questionId}" already exists in this methodology version.`,
          },
        });
      }
      throw err;
    }

    await this.audit.record({
      action: 'create',
      entityType: 'question',
      entityId: created.id,
      entityLabel: created.questionText,
      changes: [
        { field: 'Question ID', before: null, after: created.questionId },
        { field: 'Domain', before: null, after: created.domain },
        { field: 'Sub-domain', before: null, after: created.subDomain },
        { field: 'Answer type', before: null, after: created.answerType },
      ],
      metadata: { awaitingApproval: true },
    });

    return this.toQuestionRow(await this.withKpiCodes(created));
  }

  // RIO-FR-012 — admin edit. See createPendingVersion: the edit does not
  // take effect for new surveys until a Human Reviewer approves it, and an
  // already-published survey is unaffected either way (its SurveyQuestion
  // row is pinned to the pre-edit row's id, which is never touched).
  async update(id: string, input: UpdateQuestionInput) {
    return this.createPendingVersion(id, input);
  }

  async deactivate(id: string) {
    const actorId = requireActor();
    return this.createPendingVersion(id, {
      isActive: false,
      deactivatedAt: new Date(),
      deactivatedBy: actorId,
    });
  }

  async reactivate(id: string) {
    return this.createPendingVersion(id, {
      isActive: true,
      deactivatedAt: null,
      deactivatedBy: null,
    });
  }

  // RIO-FR-012 (Q31) — Human Reviewer approves a pending change: the pending
  // row becomes the current version, and the row it supersedes is flipped
  // off isCurrentVersion (its own approvalStatus stays 'approved' — it WAS
  // a real approved version, just no longer the live one; already-published
  // surveys keep resolving to it by id regardless).
  async approve(id: string) {
    const actorId = requireActor();
    const pending = await this.findOrThrow(id);
    if (pending.approvalStatus !== 'pending_approval') {
      throw new ConflictException({
        error: { code: 'QUESTION_NOT_PENDING', message: 'This question change is not awaiting approval.' },
      });
    }
    const previous = pending.previousVersionId
      ? await this.tenant.runAsSupervisor((tx) =>
          tx.question.findUnique({ where: { id: pending.previousVersionId! } }),
        )
      : null;

    const updated = await this.tenant.runAsSupervisorWrite(async (tx) => {
      if (pending.previousVersionId) {
        await tx.question.update({
          where: { id: pending.previousVersionId },
          data: { isCurrentVersion: false },
        });
      }
      const approved = await tx.question.update({
        where: { id },
        data: { approvalStatus: 'approved', isCurrentVersion: true, reviewedBy: actorId, reviewedAt: new Date() },
      });
      // SVB-02 — an approved edit can move a question to another Indicator/KPI.
      await recomputeKpiCodes(tx, approved.methodologyVersionId);
      return approved;
    });

    // RIO-FR-007 — before/after pair required for every 'approve' event.
    // Diffs the fields a Question Bank edit can actually touch (see
    // UpdateQuestionInput / createPendingVersion's overrides) against the
    // version this approval supersedes.
    const diffFields: Array<keyof typeof updated> = [
      'questionText',
      'questionTextAr',
      'domain',
      'subDomain',
      'indicator',
      'indicatorAr',
      'kpi',
      'kpiAr',
      'isActive',
    ];
    const changes = previous
      ? diffFields
          .filter((f) => previous[f] !== updated[f])
          .map((f) => ({ field: auditFieldLabel(String(f)), before: previous[f], after: updated[f] }))
      : [{ field: auditFieldLabel('approvalStatus'), before: 'Pending Approval', after: 'Approved' }];

    await this.audit.record({
      action: 'approve',
      entityType: 'question',
      entityId: id,
      entityLabel: pending.questionText,
      changes,
      metadata: { supersedes: pending.previousVersionId },
    });
    return updated;
  }

  async reject(id: string, reason: string) {
    const actorId = requireActor();
    const pending = await this.findOrThrow(id);
    if (pending.approvalStatus !== 'pending_approval') {
      throw new ConflictException({
        error: { code: 'QUESTION_NOT_PENDING', message: 'This question change is not awaiting approval.' },
      });
    }
    const updated = await this.tenant.runAsSupervisorWrite((tx) =>
      tx.question.update({
        where: { id },
        data: {
          approvalStatus: 'rejected',
          reviewedBy: actorId,
          reviewedAt: new Date(),
          rejectionReason: reason,
        },
      }),
    );
    await this.audit.record({
      action: 'reject',
      entityType: 'question',
      entityId: id,
      entityLabel: pending.questionText,
      changes: [{ field: 'Rejection reason', before: null, after: reason }],
    });
    return updated;
  }
}
