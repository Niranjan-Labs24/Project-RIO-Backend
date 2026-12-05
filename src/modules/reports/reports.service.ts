import { toJson } from '../../common/prisma/json';
import { ROLE_KEYS } from '../../rbac/role-keys';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { ReportSummaryService, type ReportDataSnapshot } from "./report-summary.service";
import { TenantPrismaService } from "../../tenancy/tenant-prisma.service";
import { getOrgStore, requireActor, requireOrgId, orgContext } from "../../tenancy/org-context";
import { can, ROLE_MATRIX, roleByKey } from "../../rbac/role-matrix";
import { AuditService } from "../audit/audit.service";
import { requireNonBlank } from "../../common/validation/require-non-blank";
import {
  buildPlaceholderReport,
  buildExportStub,
  isPlaceholderReportType,
  type ExportAuditMeta,
} from "./reports.placeholder";
import { individualSurveyGenerator } from "./generators/individual-survey.generator";
import { combinedGenerator } from "./generators/combined.generator";
import { villageGenerator } from "./generators/village.generator";
import { sectorGenerator } from "./generators/sector.generator";
import { regionGenerator } from "./generators/region.generator";
import { executiveGenerator } from "./generators/executive.generator";
import { collectiveGenerator } from "./generators/collective.generator";
import { sharingStatusGenerator } from "./generators/sharing-status.generator";
import { topPriorityGenerator } from "./generators/top-priority.generator";
import { dataQualityGenerator } from "./generators/data-quality.generator";
import { coreNeedsGenerator } from "./generators/core-needs.generator";
import { isCoreNeedsContent, type CoreNeedsContent } from "./core-needs/core-needs.types";
import type { CoreAudit, CoreView } from "./core-needs/core-needs-view";
import { resolveCoreView } from "./core-needs/resolve-core-view";
import { renderCoreNeedsPdf } from "./core-needs/core-needs-pdf";
import { renderCoreNeedsExcel } from "./core-needs/core-needs-excel";
import {
  loadCoreScopeOptions,
  loadOrgCoreScopeOptions,
  type CoreScopeOptions,
} from "./core-needs/load-core-scope-options";
import type { SupportedLocale } from "../translation/translation.types";
import { loadMasterDataAliases, type MasterDataAliases } from "./i18n/master-data-names";
import { buildPresentation, type ReportPresentation } from "./presentation/build-presentation";
import { hasArabic } from "./arabic-text";
import { withGovernorateShare } from "./presentation/governorate-share";
import { SECTION_HOME } from "./presentation/presentation.config";

/** Survey age brackets, in display order (Prisma AgeBracket). */
const AGE_BANDS = [
  "age_15_24",
  "age_25_34",
  "age_35_44",
  "age_45_54",
  "age_55_64",
  "age_65_plus",
  "prefer_not_to_say",
] as const;
import { loadParticipation } from "./presentation/load-participation";
import { translateReportContent } from "./i18n/translate-content";
import { TranslationService } from "../translation/translation.service";
import { requestLocale } from "../../common/locale/request-locale";
import { combinedEvidenceGenerator, evidenceDocumentGenerator } from "./generators/evidence-reports.generator";
import { ReportDataProvider } from "./providers/report-data.provider";
import { assertShareable } from "./core-needs/internal-only";
import {
  EXPORTABLE_STATUSES,
  REPORT_TYPE_META,
  type CreateReportPayload,
  type ExportFormat,
  type ListReportsParams,
  type Report,
  type ReportRow,
  type ReportStatus,
  type ReportTypeCode,
} from "./reports.types";

// Role id → human-readable role name, from the RBAC source of truth. Used to
// annotate the audit trail with the reviewer's role (e.g. "Reviewer/Approver"
// vs "Center Supervisor").
const roleNameById = new Map(ROLE_MATRIX.map((r) => [r.id, r.name]));

// How long the in-app report view may spend translating prose before it
// returns with the rest still in the source language (see withViewLocale).
const VIEW_TRANSLATION_BUDGET_MS = 8_000;

// The real assessment window = the study's survey-response collection span
// (first → last submittedAt). Formatted like "01 July 2026 - 15 July 2026";
// undefined when no responses exist yet (mock supplies its own fallback).
function formatAssessmentPeriod(min: Date | null, max: Date | null): string | undefined {
  if (!min || !max) return undefined;
  const fmt = (d: Date) => d.toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
  const from = fmt(min);
  const to = fmt(max);
  return from === to ? from : `${from} - ${to}`;
}

/**
 * The methodology version a stored report was generated against (AC 5).
 *
 * Every core generator writes `header.methodologyVersion`; the survey-scoped
 * ones additionally carry `survey.methodologyVersion`. Placeholder content has
 * neither, and returns null rather than a guess — an invented version stamp is
 * worse than a missing one, because it would be believed.
 */
function methodologyVersionOf(content: unknown): string | null {
  if (typeof content !== "object" || content === null) return null;
  const c = content as Record<string, unknown>;

  const header = c.header;
  if (typeof header === "object" && header !== null) {
    const v = (header as Record<string, unknown>).methodologyVersion;
    if (typeof v === "string" && v.trim()) return v;
  }

  const survey = c.survey;
  if (typeof survey === "object" && survey !== null) {
    const v = (survey as Record<string, unknown>).methodologyVersion;
    if (typeof v === "string" && v.trim()) return v;
  }

  return null;
}

// Minimal shape both runInOrgContext and runAsSupervisor transaction clients
// satisfy — just enough for resolveExportAuditMeta's own two lookups.
interface ExportMetaTx {
  user: { findMany: (args: { where: { id: { in: string[] } } }) => Promise<{ id: string; name: string; roleId: string }[]> };
  study: { findUnique: (args: { where: { id: string } }) => Promise<{ title: string } | null> };
}

// Minimal shape needed to pick a study's survey — satisfied by both the
// tenant-scoped and supervisor transaction clients.
interface SurveyLookupTx {
  survey: {
    findFirst: (args: {
      where: { studyId: string; status?: string };
      orderBy: { createdAt: "desc" };
    }) => Promise<{ id: string } | null>;
  };
}

@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(
    private readonly tenant: TenantPrismaService,
    private readonly audit: AuditService,
    private readonly reportData: ReportDataProvider,
    private readonly reportSummary: ReportSummaryService,
    private readonly translation: TranslationService,
  ) {}

  /**
   * Real quantitative facts for a study, for the evidence (RPT15) and combined
   * (RPT16) reports.
   *
   * These reports are study-scoped while the snapshot builder is survey-scoped,
   * so a survey is chosen here. Everything is best-effort and nullable: an
   * evidence report must still generate for a study that has no scoring yet, and
   * a section with no data must read as unavailable rather than being filled
   * with plausible placeholder figures.
   */
  private async loadStudyQuantitativeFacts(
    tx: SurveyLookupTx,
    studyId: string,
  ): Promise<ReportDataSnapshot | null> {
    // Prefer a published survey — that is the one whose responses were scored.
    const survey =
      (await tx.survey.findFirst({
        where: { studyId, status: "PUBLISHED" },
        orderBy: { createdAt: "desc" },
      })) ??
      (await tx.survey.findFirst({ where: { studyId }, orderBy: { createdAt: "desc" } }));

    if (!survey) return null;

    try {
      const { snapshot } = await this.reportSummary.buildReportDataSnapshot(studyId, survey.id);
      return snapshot;
    } catch (err) {
      // No methodology version, no rollups yet, and similar "not scored yet"
      // states must not fail the whole report — the evidence half is still valid.
      this.logger.warn(
        `Quantitative facts unavailable for study ${studyId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async create(payload: CreateReportPayload): Promise<Report> {
    const meta = REPORT_TYPE_META[payload.reportType];
    if (meta.requiresStudyId && !payload.studyId) {
      throw new BadRequestException({
        error: { code: "STUDY_ID_REQUIRED", message: `${payload.reportType} requires a studyId.` },
      });
    }
    if (meta.requiresSurveyId && !payload.surveyId) {
      throw new BadRequestException({
        error: { code: "SURVEY_ID_REQUIRED", message: `${payload.reportType} requires a surveyId.` },
      });
    }

    // Cross-entity authors (e.g. System Admin) hold no studies or surveys in
    // their own org, so a study-scoped report generated under their own org
    // context 404s every survey/study lookup ("survey not found"). When such a
    // caller names a study, generate and store the report in the org that
    // actually owns that study, by running the whole operation in that org's
    // context. Study-less types (platform-wide aggregates) keep the caller's
    // own org, exactly as before.
    const store = getOrgStore();
    const isCrossEntity = roleByKey(store?.role ?? "")?.crossEntity === true;
    if (store && isCrossEntity && payload.studyId) {
      const targetOrgId = await this.resolveStudyOrg(payload.studyId);
      return orgContext.run({ ...store, orgId: targetOrgId }, () => this.createInOrg(payload));
    }
    return this.createInOrg(payload);
  }

  // Resolve the org that owns a study, via the cross-org read client — a
  // cross-entity caller's own org GUC cannot see another org's study row.
  private async resolveStudyOrg(studyId: string): Promise<string> {
    const study = await this.tenant.runAsSupervisor((tx) =>
      tx.study.findUnique({ where: { id: studyId }, select: { orgId: true } }),
    );
    if (!study?.orgId) {
      throw new NotFoundException({
        error: { code: "STUDY_NOT_FOUND", message: "Study not found" },
      });
    }
    return study.orgId;
  }

  // The generation + persistence body of create(). Runs entirely in whatever
  // org context is in scope — the caller's own org, or (for a cross-entity
  // author naming a study) the study's owning org set by create() above.
  private async createInOrg(payload: CreateReportPayload): Promise<Report> {
    const meta = REPORT_TYPE_META[payload.reportType];
    // A surveyId that belongs to a different study would silently produce a
    // report whose header says one study and whose numbers come from another.
    if (payload.surveyId) await this.assertSurveyInStudy(payload.surveyId, payload.studyId);

    const orgId = requireOrgId();
    const generatedBy = requireActor();
    // An optionally survey-scoped type (RPT10) expresses its scope through
    // filters.surveyId — the one channel the provider reads — so a surveyId
    // named on the payload is folded in here rather than travelling by a
    // second route the provider would have to learn about.
    const filters = {
      ...(payload.filters ?? {}),
      ...(meta.supportsSurveyId && payload.surveyId ? { surveyId: payload.surveyId } : {}),
    };

    const { title, content } = await this.generateContent(
      payload.reportType,
      payload.studyId,
      filters,
      payload.surveyId,
    );

    const row = await this.tenant.runInOrgContext((tx) =>
      tx.report.create({
        data: {
          orgId,
          reportType: payload.reportType,
          title,
          studyId: payload.studyId ?? null,
          // Only persisted for survey-scoped types — a stray surveyId on a
          // study-scoped type would make the list column lie.
          surveyId: meta.requiresSurveyId || meta.supportsSurveyId ? (payload.surveyId ?? null) : null,
          filters: filters,
          content: toJson(content),
          generatedBy,
        },
      }),
    );
    await this.audit.record({
      action: "create", entityType: "report", entityId: row.id, entityLabel: title,
      changes: [
        { field: "Title", before: null, after: title },
        { field: "Report type", before: null, after: row.reportType },
        { field: "Status", before: null, after: row.status },
      ],
    });
    return this.hydrateOne(row);
  }

  async list(params: ListReportsParams): Promise<Report[]> {
    const store = getOrgStore();
    // RIO-RBAC-002 (AC1, fixed 2026-08-23) — center_supervisor holds
    // reportsDashboards:read+export with crossEntity:true, but this branch
    // used to check `=== 'system_admin'` literally — see
    // StudiesService.list's identical comment for the full story.
    const isCrossOrgReader = store?.role === ROLE_KEYS.systemAdmin || store?.role === ROLE_KEYS.centerSupervisor;

    const take = Math.min(Math.max(params.limit ?? 100, 1), 200);
    const skip = Math.max(params.offset ?? 0, 0);

    if (isCrossOrgReader) {
      const where = {
        ...(params.organizationId ? { orgId: params.organizationId } : {}),
        ...(params.reportType ? { reportType: params.reportType } : {}),
        ...(params.status ? { status: params.status } : {}),
        ...(params.studyId ? { studyId: params.studyId } : {}),
        ...(params.surveyId ? { surveyId: params.surveyId } : {}),
      };
      const rows = await this.tenant.runAsSupervisor((tx) =>
        tx.report.findMany({
          where,
          orderBy: { generatedAt: "desc" },
          take,
          skip,
        }),
      );
      // RIO-RBAC-002 (Round 5, client-confirmed 2026-08-24) — Supervisor
      // view access isn't logged; the NGO's own onboarding consent already
      // covers Center/NCNP's right to see/preview their data. Only System
      // Admin's cross-org view is still logged.
      if (store?.role === ROLE_KEYS.systemAdmin) {
        await this.audit.record({
          action: "SYSTEM_ADMIN_VIEWED_REPORT",
          entityType: "report",
          // `null`, never the string "all" — audit_logs.entity_id is a UUID
          // column, so the sentinel made Postgres reject the INSERT and
          // AuditService.record() swallowed it as a warning, silently losing
          // every cross-org report view. Same shape as SurveysService.list.
          entityId: params.organizationId ?? null,
          entityLabel: params.organizationId ? "Organization Reports" : "All Platform Reports",
          organizationId: params.organizationId,
          metadata: { scope: params.organizationId ? "organization" : "all" },
        });
      }
      return this.hydrate(rows, true);
    }

    const rows = await this.tenant.runInOrgContext((tx) =>
      tx.report.findMany({
        where: {
          reportType: params.reportType,
          status: this.visibleStatusWhere(params.status),
          studyId: params.studyId,
          surveyId: params.surveyId,
        },
        orderBy: { generatedAt: "desc" },
        take,
        skip,
      }),
    );
    return this.hydrate(rows);
  }

  /** RPT18: the areas and domains this study's report can be scoped to. */
  /** With a study: that study's areas. Without: every area the
   *  organisation's studies cover, each listing its studies. */
  coreScopeOptions(studyId?: string): Promise<CoreScopeOptions> {
    return this.tenant.runInOrgContext((tx) =>
      studyId ? loadCoreScopeOptions(tx, studyId) : loadOrgCoreScopeOptions(tx, requireOrgId()),
    );
  }

  async getById(id: string): Promise<Report> {
    const store = getOrgStore();
    // RIO-RBAC-002 (AC1, fixed 2026-08-23) — see list()'s comment above.
    const isCrossOrgReader = store?.role === ROLE_KEYS.systemAdmin || store?.role === ROLE_KEYS.centerSupervisor;

    if (isCrossOrgReader) {
      const row = (await this.tenant.runAsSupervisor((tx) =>
        tx.report.findUnique({ where: { id } }),
      )) as ReportRow | null;
      if (!row) throw new NotFoundException({ error: { code: "REPORT_NOT_FOUND", message: "Report not found" } });
      // RIO-RBAC-002 (Round 5, client-confirmed 2026-08-24) — Supervisor
      // view access isn't logged; see list()'s comment above.
      if (store?.role === ROLE_KEYS.systemAdmin) {
        await this.audit.record({
          action: "SYSTEM_ADMIN_VIEWED_REPORT",
          entityType: "report",
          entityId: id,
          entityLabel: row.title,
          organizationId: row.orgId,
        });
      }
      return this.withPresentation(await this.withViewLocale(await this.hydrateOne(row, true)), row, true);
    }

    const row = await this.findOrThrow(id);
    // Don't leak in-review (draft/rejected) reports to read-only entity users.
    if (!this.canSeeAllStatuses() && !EXPORTABLE_STATUSES.includes(row.status)) {
      throw new NotFoundException({ error: { code: "REPORT_NOT_FOUND", message: "Report not found" } });
    }
    return this.withPresentation(await this.withViewLocale(await this.hydrateOne(row)), row, false);
  }

  /**
   * Adds the presentation block (NCNP feedback, Sept 2026 — see
   * presentation/presentation.config.ts) to a report's content: confidence
   * band, one-page summary, village participation, KPI publish flags,
   * excluded responses and the reviewer sign-off. Derived on read, never
   * stored, so every existing report gets it too. Never fails the request:
   * a block whose lookup fails is simply left out.
   */
  private async presentationFor(
    row: ReportRow,
    content: Record<string, unknown>,
    reviewer: { name: string | null; role: string | null; at: string | null },
    crossOrg: boolean,
    locale: SupportedLocale,
  ): Promise<ReportPresentation> {
    const run = crossOrg
      ? this.tenant.runAsSupervisor.bind(this.tenant)
      : this.tenant.runInOrgContext.bind(this.tenant);
    // System Admin's village concentration threshold (Methodology Settings);
    // the config default when it was never set.
    const concentratedFromPct = await run(async (tx) => {
      const cfg = await tx.methodologyConfig.findFirst({ select: { confidenceFlagSettings: true } });
      const v = (cfg?.confidenceFlagSettings as { villageConcentrationPct?: unknown } | null)?.villageConcentrationPct;
      return typeof v === "number" && v >= 50 && v <= 100 ? v : undefined;
    }).catch(() => undefined);
    const [participation, org] = await Promise.all([
      row.studyId
        ? run(async (tx) => loadParticipation(tx as never, row.studyId!, locale, concentratedFromPct)).catch((err: unknown) => {
            this.logger.warn(`Participation share for report ${row.id} skipped: ${String(err)}`);
            return [];
          })
        : Promise.resolve([]),
      run(async (tx) => tx.organisation.findUnique({ where: { id: row.orgId }, select: { name: true } })).catch(
        () => null,
      ),
    ]);
    // Names and the role are stored in English; an Arabic export prints them
    // in Arabic (cached translations, same as every other name in a report).
    const inLocale = async (text: string | null): Promise<string | null> => {
      if (!text || locale !== "ar") return text;
      return (await this.translation.translate(text, locale)).translatedText;
    };
    const [reviewerName, reviewerRole, organization] = await Promise.all([
      inLocale(reviewer.name),
      inLocale(reviewer.role),
      inLocale(org?.name ?? null),
    ]);
    // The report that holds the demographics in full also shows respondents by
    // age band (the client's demographic card, from the survey's own answers).
    const ageBands =
      row.studyId && SECTION_HOME.demographics === row.reportType
        ? await run(async (tx) =>
            (tx as unknown as {
              surveyResponse: { findMany(a: unknown): Promise<Array<{ ageBracket: string | null }>> };
            }).surveyResponse.findMany({ where: { studyId: row.studyId!, exclusionReason: null }, select: { ageBracket: true } }),
          )
            .then((rs) =>
              AGE_BANDS.map((band) => ({ band, count: rs.filter((r) => r.ageBracket === band).length })),
            )
            .catch(() => null)
        : null;
    // Reports whose content carries no response-quality block (domain-wise,
    // regional) take the study's own figures, so every report shows the same
    // confidence band.
    const hasRq = typeof content.responseQuality === "object" && content.responseQuality !== null;
    const responseQuality =
      !hasRq && row.studyId
        ? await run(async (tx) => this.studyResponseQuality(tx as never, row.studyId!)).catch(() => null)
        : null;
    return buildPresentation(row.reportType, content, {
      responseQuality,
      participation,
      ageBands,
      reviewerName,
      reviewerRole,
      reviewedAt: reviewer.at,
      organization,
    });
  }

  /** A study's valid/submitted responses (latest OVERALL rollup per survey)
   *  and its required sample size — the presentation's fallback. */
  private async studyResponseQuality(
    tx: {
      study: { findUnique(args: unknown): Promise<{ population: number | null; requiredSampleSize: number | null } | null> };
      scoreRollup: {
        findMany(args: unknown): Promise<Array<{ surveyId: string; validResponseCount: number; excludedResponseCount: number }>>;
      };
    },
    studyId: string,
  ): Promise<{ validResponses: number; submittedResponses: number; requiredSampleSize: number | null; population: number | null } | null> {
    const [study, rollups] = await Promise.all([
      tx.study.findUnique({ where: { id: studyId }, select: { population: true, requiredSampleSize: true } }),
      tx.scoreRollup.findMany({
        where: { studyId, rollupLevel: "OVERALL", villageId: "" },
        select: { surveyId: true, validResponseCount: true, excludedResponseCount: true },
        orderBy: { calculatedAt: "desc" },
      }),
    ]);
    if (!study) return null;
    const latest = new Map<string, { valid: number; excluded: number }>();
    for (const r of rollups) {
      if (!latest.has(r.surveyId)) latest.set(r.surveyId, { valid: r.validResponseCount, excluded: r.excludedResponseCount });
    }
    const valid = [...latest.values()].reduce((n, r) => n + r.valid, 0);
    const excluded = [...latest.values()].reduce((n, r) => n + r.excluded, 0);
    return {
      validResponses: valid,
      submittedResponses: valid + excluded,
      requiredSampleSize: study.requiredSampleSize,
      population: study.population,
    };
  }

  private async withPresentation(report: Report, row: ReportRow, crossOrg: boolean): Promise<Report> {
    const content = report.content;
    if (!content || typeof content !== "object" || Array.isArray(content)) return report;
    // RPT18 carries its own design end to end: the view model the PDF and Excel
    // render from, resolved in the reader's language, so the screen reads the
    // same sentences as the download.
    if (isCoreNeedsContent(content)) {
      try {
        const coreView = await this.coreViewFor(row, content, this.coreAuditOf(report), crossOrg, requestLocale());
        return { ...report, content: { ...content, coreView } };
      } catch (err) {
        this.logger.warn(`Report ${row.id}: core view skipped: ${String(err)}`);
        return report;
      }
    }
    const presentation = await this.safePresentation(() => this.presentationFor(
      row,
      content,
      { name: report.reviewedByName, role: report.reviewedByRole, at: report.reviewedAt },
      crossOrg,
      requestLocale(),
    ), row.id);
    const shared = withGovernorateShare(content, presentation?.participation);
    return { ...report, content: presentation ? { ...shared, presentation } : shared };
  }

  /** The presentation is an addition to a report, never a reason to fail one. */
  private async safePresentation(
    build: () => Promise<ReportPresentation>,
    reportId: string,
  ): Promise<ReportPresentation | null> {
    try {
      return await build();
    } catch (err) {
      this.logger.warn(`Report ${reportId}: presentation block skipped: ${String(err)}`);
      return null;
    }
  }

  /**
   * The report as the in-app viewer should show it: its free prose in the
   * caller's app language, through the SAME declared-paths pass the export
   * uses (i18n/translate-content.ts), so screen and PDF read identically and
   * share one translation cache.
   *
   * Budgeted, unlike a download: a page load must return. Whatever is not
   * translated in time keeps its source text for now (the viewer's own
   * per-field fallback still covers it) and is cached by the time of the
   * next view. The stored content itself is never modified.
   */
  private async withViewLocale(report: Report, locale: SupportedLocale = requestLocale()): Promise<Report> {
    const content = report.content;
    if (!content || typeof content !== "object" || Array.isArray(content)) return report;
    const { content: translated, requested, failed, skipped } = await translateReportContent(
      content,
      locale,
      this.translation,
      { budgetMs: VIEW_TRANSLATION_BUDGET_MS, keepNames: await this.keepNames(report.studyId) },
    );
    if (failed > 0 || (skipped ?? 0) > 0) {
      this.logger.warn(
        `Report ${report.id} viewed in ${locale}: ${failed}/${requested} string(s) returned untranslated, ` +
          `${skipped ?? 0} deferred past the ${VIEW_TRANSLATION_BUDGET_MS}ms budget.`,
      );
    }
    return translated === content ? report : { ...report, content: translated };
  }

  // Officers/reviewers/analysts (anyone who can create/write/approve reports)
  // see every status incl. draft & rejected; read-only "entity users" only
  // ever see released/archived reports.
  private canSeeAllStatuses(): boolean {
    const role = getOrgStore()?.role;
    return (
      role === ROLE_KEYS.systemAdmin ||
      can(role, "reportsDashboards", "write") ||
      can(role, "reportsDashboards", "approve") ||
      can(role, "reportsDashboards", "create")
    );
  }

  private visibleStatusWhere(requested?: ReportStatus): ReportStatus | { in: ReportStatus[] } | undefined {
    if (this.canSeeAllStatuses()) return requested;
    if (!requested) return { in: EXPORTABLE_STATUSES };
    // A read-only user asking for a status they can't see gets an empty result.
    return EXPORTABLE_STATUSES.includes(requested) ? requested : { in: [] };
  }

  // Officer confirms a draft — the first of the two approval steps. Sets the
  // officer fields but keeps the report in draft; a Reviewer still has to
  // approve() to release it.
  // Client-confirmed (Aug 13): moves status to `submitted`, not just a
  // stamped field on an unchanged `draft` — the Officer needs visible
  // confirmation their sign-off actually registered, and "Draft" reads as
  // "nothing happened yet."
  async confirm(id: string): Promise<Report> {
    const officer = requireActor();
    const existing = await this.findOrThrow(id);
    if (existing.status !== "draft") {
      throw new ForbiddenException({
        error: { code: "REPORT_NOT_DRAFT", message: "Only a draft report can be confirmed." },
      });
    }
    const row = await this.tenant.runInOrgContext((tx) =>
      tx.report.update({
        where: { id },
        data: { status: "submitted", officerConfirmedBy: officer, officerConfirmedAt: new Date() },
      }),
    );
    await this.audit.record({
      action: "approve", entityType: "report", entityId: row.id, entityLabel: row.title,
      metadata: { step: "confirm" },
      changes: [
        { field: "Status", before: existing.status, after: row.status },
        { field: "Officer confirmed", before: existing.officerConfirmedAt?.toISOString() ?? null, after: row.officerConfirmedAt?.toISOString() ?? null },
      ],
    });
    return this.hydrateOne(row);
  }

  // Reviewer approves → released. Requires a prior officer confirm (two-step)
  // — enforced by requiring `submitted`, not `draft`; a report can only ever
  // reach `submitted` via confirm() above, so this alone is now sufficient
  // (the old separate officerConfirmedAt check was redundant with it).
  // Notes mandatory (RIO-FR-007 clarification, Aug 4): extends the
  // NCNP-Compiled-Report-only notes rule to all four report categories —
  // same shared blank-check as NcnpReportReviewService/SurveysService.
  async approve(id: string, notes: string): Promise<Report> {
    requireNonBlank(notes, "REVIEWER_NOTES_REQUIRED", "Reviewer notes are required.");
    const reviewer = requireActor();
    const existing = await this.findOrThrow(id);
    if (existing.status === "draft") {
      throw new ForbiddenException({
        error: { code: "REPORT_NOT_CONFIRMED", message: "A Research Officer must confirm the report before it can be approved." },
      });
    }
    if (existing.status !== "submitted") {
      throw new ForbiddenException({
        error: { code: "REPORT_NOT_DRAFT", message: "Only a submitted report can be approved." },
      });
    }
    const row = await this.tenant.runInOrgContext((tx) =>
      tx.report.update({
        where: { id },
        data: { status: "released", reviewedBy: reviewer, reviewedAt: new Date(), reviewerNotes: notes },
      }),
    );
    await this.audit.record({
      action: "approve", entityType: "report", entityId: row.id, entityLabel: row.title,
      metadata: { status: "released" },
      changes: [
        { field: "Status", before: existing.status, after: row.status },
        { field: "Reviewer Notes", before: null, after: notes },
      ],
    });
    // Not awaited: approval returns now; the translations fill in behind it.
    void this.prepareTranslations(row);
    return this.hydrateOne(row);
  }

  /**
   * Translates a just-released report's text in both export languages ahead of
   * time, so its first Arabic (or English) export is already complete.
   *
   * An export waits only a few seconds for the translator so a download never
   * hangs; on a report's very first export a slow translator could leave a
   * sentence untranslated until the next export. This runs the same export
   * steps once, at release, with time to finish, and discards the file — the
   * only effect is that every translation is already saved. Never affects the
   * approval: a failure here is logged and the export behaves as before.
   */
  private async prepareTranslations(row: ReportRow): Promise<void> {
    // RPT18 renders from its own view model; its free text is translated (and
    // cached) the first time the report is opened or exported.
    if (isCoreNeedsContent(row.content)) return;
    for (const locale of ["ar", "en"] as const) {
      try {
        const auditMeta = await this.tenant.runInOrgContext((tx) => this.resolveExportAuditMeta(row, tx));
        const aliases = await this.masterDataAliases(locale, false);
        const { sweep } = await buildExportStub(
          "pdf",
          {
            id: row.id,
            title: row.title,
            reportType: row.reportType,
            content: await this.exportContent(row, auditMeta, false, locale, aliases),
          },
          auditMeta,
          locale,
          aliases,
          this.translation,
          { budgetMs: 120_000 },
        );
        this.logger.log(
          `Report ${row.id}: ${locale} translations prepared — ${sweep?.byTranslator ?? 0} translated now, ` +
            `${sweep?.byCache ?? 0} already saved, ${sweep?.unresolved.length ?? 0} left in the source language.`,
        );
      } catch (err) {
        this.logger.warn(`Report ${row.id}: ${locale} translations not prepared in advance: ${String(err)}`);
      }
    }
  }

  async reject(id: string, notes: string): Promise<Report> {
    requireNonBlank(notes, "REVIEWER_NOTES_REQUIRED", "Reviewer notes are required.");
    const reviewer = requireActor();
    const existing = await this.findOrThrow(id);
    if (existing.status !== "submitted") {
      throw new ForbiddenException({
        error: { code: "REPORT_NOT_DRAFT", message: "Only a submitted report can be rejected." },
      });
    }
    const row = await this.tenant.runInOrgContext((tx) =>
      tx.report.update({
        where: { id },
        data: { status: "rejected", reviewedBy: reviewer, reviewedAt: new Date(), reviewerNotes: notes },
      }),
    );
    await this.audit.record({
      action: "approve", entityType: "report", entityId: row.id, entityLabel: row.title,
      metadata: { status: "rejected" },
      changes: [
        { field: "Status", before: existing.status, after: row.status },
        { field: "Reviewer Notes", before: null, after: notes },
      ],
    });
    return this.hydrateOne(row);
  }

  // Post-study archival — released → archived. Archived reports stay searchable
  // and exportable but read-only (no re-review, no further transitions).
  async archive(id: string): Promise<Report> {
    requireActor();
    const existing = await this.findOrThrow(id);
    if (existing.status !== "released") {
      throw new ForbiddenException({
        error: { code: "REPORT_NOT_RELEASED", message: "Only a released report can be archived." },
      });
    }
    const row = await this.tenant.runInOrgContext((tx) =>
      tx.report.update({ where: { id }, data: { status: "archived", archivedAt: new Date() } }),
    );
    await this.audit.record({
      action: "edit", entityType: "report", entityId: row.id, entityLabel: row.title,
      metadata: { status: "archived" },
      changes: [{ field: "Status", before: existing.status, after: row.status }],
    });
    return this.hydrateOne(row);
  }

  // Report Catalog "Show in catalog" override (client recommendation
  // 2026-10-05, pending confirmation; no UI yet). null clears the override so
  // the report follows its organisation's catalogDefaultVisible. Listing is
  // metadata only — access still goes through the sharing approval workflow.
  async setCatalogVisibility(id: string, visible: boolean | null): Promise<Report> {
    requireActor();
    const existing = await this.findOrThrow(id);
    // Village-level Core Needs Reports are internal only: they can be hidden,
    // never listed.
    if (visible === true) assertShareable(existing);
    const row = await this.tenant.runInOrgContext((tx) =>
      tx.report.update({ where: { id }, data: { catalogVisible: visible } }),
    );
    await this.audit.record({
      action: "edit", entityType: "report", entityId: row.id, entityLabel: row.title,
      changes: [{ field: "Show in catalog", before: existing.catalogVisible ?? null, after: visible }],
    });
    return this.hydrateOne(row);
  }

  async export(
    id: string,
    format: ExportFormat,
    locale: SupportedLocale = "en",
  ): Promise<{ filename: string; contentType: string; body: Buffer }> {
    const store = getOrgStore();
    // RIO-RBAC-002 (AC1, fixed 2026-08-23) — export is a download of
    // already-released content, not a data mutation, so this extends
    // unconditionally like the read paths above (center_supervisor holds
    // reportsDashboards:export statically).
    const isCrossOrgReader = store?.role === ROLE_KEYS.systemAdmin || store?.role === ROLE_KEYS.centerSupervisor;

    let row: ReportRow | null = null;
    if (isCrossOrgReader) {
      row = (await this.tenant.runAsSupervisor((tx) =>
        tx.report.findUnique({ where: { id } }),
      ));
      if (!row) throw new NotFoundException({ error: { code: "REPORT_NOT_FOUND", message: "Report not found" } });
    } else {
      row = await this.findOrThrow(id);
    }

    const meta = REPORT_TYPE_META[row.reportType];
    if (!EXPORTABLE_STATUSES.includes(row.status)) {
      throw new ForbiddenException({
        error: { code: "REPORT_NOT_RELEASED", message: "Only a released or archived report may be exported." },
      });
    }
    if (!meta.exportFormats.includes(format)) {
      throw new BadRequestException({
        error: { code: "EXPORT_FORMAT_NOT_SUPPORTED", message: `${row.reportType} doesn't support ${format} export.` },
      });
    }

    if (isCrossOrgReader) {
      // RIO-RBAC-002 (Round 5, client-confirmed 2026-08-24) — Supervisor
      // access (including export/download) isn't logged; see list()'s
      // comment above.
      if (store?.role === ROLE_KEYS.systemAdmin) {
        await this.audit.record({
          action: "SYSTEM_ADMIN_DOWNLOADED_REPORT",
          entityType: "report",
          entityId: row.id,
          entityLabel: row.title,
          organizationId: row.orgId,
          metadata: { format, locale },
        });
      }
      const auditMeta = await this.tenant.runAsSupervisor((tx) => this.resolveExportAuditMeta(row, tx));
      if (isCoreNeedsContent(row.content)) return this.exportCoreNeeds(row, auditMeta, true, format, locale);
      const aliases = await this.masterDataAliases(locale, true);
      return buildExportStub(
        format,
        {
          id: row.id,
          title: row.title,
          reportType: row.reportType,
          content: await this.exportContent(row, auditMeta, true, locale, aliases),
        },
        auditMeta,
        locale,
        aliases,
        this.translation,
      { extraNames: await this.keepNames(row.studyId) },
      );
    }

    await this.audit.record({
      action: "share", entityType: "report", entityId: row.id, entityLabel: row.title,
      metadata: { format, locale },
      // A share does not mutate the report, so there is no field that moved.
      // The pair records what was released and in what form — before: null
      // reads as "not previously exported in this action", which is what the
      // detail view needs to show something meaningful instead of nothing.
      changes: [
        { field: "Exported format", before: null, after: format },
        { field: "Export locale", before: null, after: locale },
        { field: "Report status at export", before: null, after: row.status },
        { field: "Scope", before: null, after: "own organization" },
      ],
    });
    const auditMeta = await this.tenant.runInOrgContext((tx) => this.resolveExportAuditMeta(row, tx));
    if (isCoreNeedsContent(row.content)) return this.exportCoreNeeds(row, auditMeta, false, format, locale);
    const aliases = await this.masterDataAliases(locale, false);
    return buildExportStub(
      format,
      {
        id: row.id,
        title: row.title,
        reportType: row.reportType,
        content: await this.exportContent(row, auditMeta, false, locale, aliases),
      },
      auditMeta,
      locale,
      aliases,
      this.translation,
      { extraNames: await this.keepNames(row.studyId) },
    );
  }

  // UAT GEN-03 — names that must reach a report exactly as entered: every
  // organisation's name and the report's study title (platform reference
  // data and the report's own study, read the same way for every caller).
  // UAT GEN-03 — names a report must show as entered. A study's report names
  // only its own organisation and study, so only those are kept: reading every
  // organisation on the platform cost a full table read per view/export, and
  // one organisation named with a common word ("Water") froze that word in
  // every other organisation's Arabic reports. Reports with no study (area
  // and platform-level reports can cite several organisations) keep the full
  // list.
  private async keepNames(studyId: string | null): Promise<string[]> {
    return this.tenant
      .runAsSupervisor(async (tx) => {
        if (studyId) {
          const study = await tx.study.findUnique({
            where: { id: studyId },
            select: { title: true, org: { select: { name: true } } },
          });
          return study ? [study.org.name, study.title] : [];
        }
        const orgs = await tx.organisation.findMany({ select: { name: true } });
        return orgs.map((o) => o.name);
      })
      .catch(() => []);
  }


  /**
   * A report's content with its free prose in `locale`.
   *
   * Only the fields declared as prose in i18n/translate-content.ts are sent —
   * AI narrative, recommendations, evidence summaries, reviewer notes. Figures,
   * enum values and the deterministic methodology sentences are never sent:
   * each distinct number in one would become a permanent cache entry, and the
   * numbers have to reconcile with the Priority Dashboard.
   *
   * Never fails an export. TranslationService returns the source text when the
   * AI provider is unavailable, so a degraded export is half-English rather
   * than a 500 — which is the right trade for a download, but must not be
   * silent, hence the tally.
   */
  /** Export content: localized prose plus the presentation block. */
  private async exportContent(
    row: ReportRow,
    auditMeta: ExportAuditMeta,
    crossOrg: boolean,
    locale: SupportedLocale,
    aliases: MasterDataAliases,
  ): Promise<Record<string, unknown>> {
    const localized = await this.localizedContent(row, locale);
    const presentation = await this.safePresentation(
      () =>
        this.presentationFor(
          row,
          localized,
          { name: auditMeta.reviewedByName, role: auditMeta.reviewedByRole, at: auditMeta.reviewedAt },
          crossOrg,
          locale,
        ),
      row.id,
    );
    // The village table's share comes from the same (valid-response) figures
    // as the participation card, matched before village names are translated.
    const content = withGovernorateShare(localized, presentation?.participation);
    if (!presentation) return content;
    const named = await this.localizePresentationNames(presentation, locale, aliases).catch((err: unknown) => {
      this.logger.warn(`Report ${row.id}: presentation names left as stored: ${String(err)}`);
      return presentation;
    });
    return { ...content, presentation: named };
  }

  /**
   * The names inside the presentation's sentences (KPIs, domain, area,
   * villages), put in the export's language BEFORE the sentences are composed.
   * Translating the finished sentence instead lets one rejected translation
   * leave an English KPI name inside an Arabic paragraph, or an Arabic village
   * inside an English one. Official master-data names first, then the cached
   * translation service — the same sources as the rest of the export.
   */
  private async localizePresentationNames(
    p: ReportPresentation,
    locale: SupportedLocale,
    aliases: MasterDataAliases,
  ): Promise<ReportPresentation> {
    const foreign = (t: string): boolean =>
      locale === "ar" ? /[A-Za-z]{4,}/.test(t) && !hasArabic(t) : hasArabic(t);
    const names = new Set<string>();
    const add = (t: string | null | undefined): void => {
      if (t && foreign(t)) names.add(t);
    };
    add(p.summary?.topDomain?.name);
    add(p.summary?.topArea?.name);
    p.summary?.topKpis.forEach((k) => add(k.name));
    p.kpis?.forEach((k) => add(k.kpi));
    p.participation?.forEach((g) => {
      add(g.governorate);
      g.rows.forEach((r) => add(r.village));
    });
    if (names.size === 0) return p;

    const map = new Map<string, string>();
    const rest: string[] = [];
    for (const name of names) {
      const official = locale === "ar" ? aliases.get(name.trim().toLowerCase()) : undefined;
      if (official) map.set(name, official);
      else rest.push(name);
    }
    if (rest.length) {
      const out = await this.translation.translateMany(rest, locale);
      rest.forEach((name, i) => map.set(name, out[i]?.translatedText ?? name));
    }
    const tr = (t: string): string => map.get(t) ?? t;
    return {
      ...p,
      summary: p.summary && {
        ...p.summary,
        topDomain: p.summary.topDomain && { ...p.summary.topDomain, name: tr(p.summary.topDomain.name) },
        topArea: p.summary.topArea && { ...p.summary.topArea, name: tr(p.summary.topArea.name) },
        topKpis: p.summary.topKpis.map((k) => ({ ...k, name: tr(k.name) })),
      },
      kpis: p.kpis && p.kpis.map((k) => ({ ...k, kpi: tr(k.kpi) })),
      participation:
        p.participation &&
        p.participation.map((g) => ({
          ...g,
          governorate: tr(g.governorate),
          rows: g.rows.map((r) => ({ ...r, village: tr(r.village) })),
        })),
    };
  }

  private async localizedContent(
    row: ReportRow,
    locale: SupportedLocale,
  ): Promise<Record<string, unknown>> {
    const content = row.content as Record<string, unknown>;
    const { content: translated, requested, failed } = await translateReportContent(
      content,
      locale,
      this.translation,
      { keepNames: await this.keepNames(row.studyId) },
    );
    if (failed > 0) {
      this.logger.warn(
        `Report ${row.id} exported in ${locale} with ${failed}/${requested} string(s) ` +
          `untranslated — the AI provider returned them unchanged.`,
      );
    }
    return translated;
  }

  /**
   * Arabic names for the master data this report prints, or an empty map for
   * English (which makes the localisation pass a no-op).
   *
   * Read at export rather than at generation because a report's content is
   * frozen as JSONB when it is created, long before anyone chooses an export
   * language — see i18n/master-data-names.ts. Master data is reference data
   * with no per-org rows, but the read still goes through a tenant context
   * because every query in this service does; `crossOrg` picks the same one
   * the surrounding export path already used.
   */
  private coreAuditOf(r: {
    generatedByName: string | null;
    generatedAt: string;
    officerConfirmedByName: string | null;
    officerConfirmedAt: string | null;
    reviewedByName: string | null;
    reviewedByRole: string | null;
    reviewedAt: string | null;
    reviewerNotes: string | null;
  }): CoreAudit {
    return {
      generatedBy: r.generatedByName,
      generatedAt: r.generatedAt,
      confirmedBy: r.officerConfirmedByName,
      confirmedAt: r.officerConfirmedAt,
      reviewedBy: r.reviewedByName,
      reviewedRole: r.reviewedByRole,
      reviewedAt: r.reviewedAt,
      reviewerNotes: r.reviewerNotes,
      version: 1,
    };
  }

  /** RPT18's view model in `locale`: catalogue wording, master-data names in
   *  that language, and the free text (village names, study title, target
   *  group) through the translation cache. */
  private async coreViewFor(
    _row: ReportRow,
    content: CoreNeedsContent,
    audit: CoreAudit,
    crossOrg: boolean,
    locale: SupportedLocale,
  ): Promise<CoreView> {
    return resolveCoreView({
      content,
      locale,
      aliases: await this.masterDataAliases(locale, crossOrg),
      translateMany: (texts, l) => this.translation.translateMany(texts, l),
      audit,
    });
  }

  /** RPT18 export: its own PDF and Excel, drawn to the client's mockup. */
  private async exportCoreNeeds(
    row: ReportRow,
    auditMeta: ExportAuditMeta,
    crossOrg: boolean,
    format: ExportFormat,
    locale: SupportedLocale,
  ): Promise<{ filename: string; contentType: string; body: Buffer }> {
    const content = row.content as CoreNeedsContent;
    const view = await this.coreViewFor(
      row,
      content,
      this.coreAuditOf({
        generatedByName: auditMeta.generatedByName,
        generatedAt: auditMeta.generatedAt,
        officerConfirmedByName: auditMeta.officerConfirmedByName,
        officerConfirmedAt: auditMeta.officerConfirmedAt,
        reviewedByName: auditMeta.reviewedByName,
        reviewedByRole: auditMeta.reviewedByRole,
        reviewedAt: auditMeta.reviewedAt,
        reviewerNotes: row.reviewerNotes,
      }),
      crossOrg,
      locale,
    );
    const filename = `${row.reportType}-${row.id}.${format === "pdf" ? "pdf" : "xlsx"}`;
    if (format === "pdf") return { filename, contentType: "application/pdf", body: renderCoreNeedsPdf(view) };
    return {
      filename,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      body: await renderCoreNeedsExcel(view),
    };
  }

  private masterDataAliases(locale: SupportedLocale, crossOrg: boolean): Promise<MasterDataAliases> {
    const run = crossOrg
      ? this.tenant.runAsSupervisor.bind(this.tenant)
      : this.tenant.runInOrgContext.bind(this.tenant);
    return run((tx) => loadMasterDataAliases(tx as never, locale));
  }

  // Every field renders conditionally in the export itself (see
  // buildExportStub/auditMetaLines) — this just resolves what's actually
  // available, nulls stay nulls rather than "Unknown"/"N/A" filler text.
  private async resolveExportAuditMeta(row: ReportRow, tx: ExportMetaTx): Promise<ExportAuditMeta> {
    const userIds = [row.generatedBy, row.officerConfirmedBy, row.reviewedBy].filter(
      (id): id is string => id !== null,
    );
    const [users, study] = await Promise.all([
      userIds.length === 0 ? Promise.resolve([]) : tx.user.findMany({ where: { id: { in: userIds } } }),
      row.studyId ? tx.study.findUnique({ where: { id: row.studyId } }) : Promise.resolve(null),
    ]);
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    const roleById = new Map(users.map((u) => [u.id, roleNameById.get(u.roleId) ?? null]));
    return {
      generatedAt: row.generatedAt.toISOString(),
      status: row.status,
      studyTitle: study?.title ?? null,
      generatedByName: nameById.get(row.generatedBy) ?? null,
      officerConfirmedByName: row.officerConfirmedBy ? (nameById.get(row.officerConfirmedBy) ?? null) : null,
      officerConfirmedAt: row.officerConfirmedAt ? row.officerConfirmedAt.toISOString() : null,
      reviewedByName: row.reviewedBy ? (nameById.get(row.reviewedBy) ?? null) : null,
      reviewedByRole: row.reviewedBy ? (roleById.get(row.reviewedBy) ?? null) : null,
      reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
      archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
      // AC 5. Read from the stored content's own header — the version the
      // generator ran against, frozen at generation time. Deliberately NOT the
      // study's current methodologyVersion: that moves on, and stamping it here
      // would relabel an archived report with rules it was never scored under.
      methodologyVersion: methodologyVersionOf(row.content),
    };
  }

  private async findOrThrow(id: string): Promise<ReportRow> {
    const row = await this.tenant.runInOrgContext((tx) => tx.report.findUnique({ where: { id } }));
    if (!row) throw new NotFoundException({ error: { code: "REPORT_NOT_FOUND", message: "Report not found" } });
    return row;
  }

  // `reports` has RLS scoped to the caller's own org (see findOrThrow above)
  // — a cross-org report id 404s under the normal `export()` path by design.
  // This is the one exception: ReportSharingService calls this only after
  // confirming an *approved* ReportSharingRequest actually grants the
  // caller's org access to this specific report, so a supervisor-scoped
  // (RLS-bypassing) read is safe here specifically, not a general escape
  // hatch. Same status/format checks and export pipeline as `export()`.
  async exportForApprovedSharingGrant(
    id: string,
    format: ExportFormat,
    locale: SupportedLocale = "en",
  ): Promise<{ filename: string; contentType: string; body: Buffer }> {
    const row = (await this.tenant.runAsSupervisor((tx) =>
      tx.report.findUnique({ where: { id } }),
    )) as unknown as ReportRow | null;
    if (!row) throw new NotFoundException({ error: { code: "REPORT_NOT_FOUND", message: "Report not found" } });
    const meta = REPORT_TYPE_META[row.reportType];
    if (!EXPORTABLE_STATUSES.includes(row.status)) {
      throw new ForbiddenException({
        error: { code: "REPORT_NOT_RELEASED", message: "Only a released or archived report may be exported." },
      });
    }
    if (!meta.exportFormats.includes(format)) {
      throw new BadRequestException({
        error: { code: "EXPORT_FORMAT_NOT_SUPPORTED", message: `${row.reportType} doesn't support ${format} export.` },
      });
    }
    await this.audit.record({
      action: "share", entityType: "report", entityId: row.id, entityLabel: row.title,
      metadata: { format, locale, crossOrg: true },
      changes: [
        { field: "Exported format", before: null, after: format },
        { field: "Export locale", before: null, after: locale },
        { field: "Report status at export", before: null, after: row.status },
        { field: "Scope", before: null, after: "cross-organization (approved sharing grant)" },
      ],
    });
    const auditMeta = await this.tenant.runAsSupervisor((tx) => this.resolveExportAuditMeta(row, tx));
    const aliases = await this.masterDataAliases(locale, true);
    return buildExportStub(
      format,
      { id: row.id, title: row.title, reportType: row.reportType, content: await this.localizedContent(row, locale) },
      auditMeta,
      locale,
      aliases,
      this.translation,
      { extraNames: await this.keepNames(row.studyId) },
    );
  }

  // Cross-org read for ReportSharingService's own lookup/snapshot needs
  // (confirming a report exists/belongs to the expected owner org, and
  // returning its flattened content for the read-only shared view). A
  // shared report is view-only -- there is deliberately no cross-org export
  // counterpart to this read; the owning org's own export stays on the
  // normal RLS-scoped `export()` below.
  async findAcrossOrgsOrThrow(id: string): Promise<Report> {
    const row = (await this.tenant.runAsSupervisor((tx) =>
      tx.report.findUnique({ where: { id } }),
    )) as unknown as ReportRow | null;
    if (!row) throw new NotFoundException({ error: { code: "REPORT_NOT_FOUND", message: "Report not found" } });
    // A shared report shows the same presentation blocks as the owner's view.
    return this.withPresentation(await this.hydrateOne(row, true), row, true);
  }

  // RPT-01 and RPT-14 have real generators. RPT-14 (Village Report) reads
  // through the ReportDataProvider seam — mock now, real analytics later, no
  // change here. RPT-02..13 use the shared placeholder content contract from
  // reports.placeholder.ts until the real AI report generation engine lands.
  private async generateContent(
    reportType: ReportTypeCode,
    studyId: string | undefined,
    filters: Record<string, unknown>,
    surveyId?: string,
  ): Promise<{ title: string; content: Record<string, unknown> }> {
    // Real generators reading through the ReportDataProvider seam. Resolve real
    // study metadata up front — title, cycle number, and the actual data-
    // collection window (min/max survey-response date) — so reports carry real
    // identity even while the analytical numbers still come from the provider.
    let studyTitle: string | undefined;
    let assessmentCycle: number | undefined;
    let assessmentPeriod: string | undefined;
    if (studyId) {
      const resolved = await this.tenant.runInOrgContext(async (tx) => {
        const study = await tx.study.findUnique({ where: { id: studyId } });
        const window = await tx.surveyResponse.aggregate({
          where: { studyId },
          _min: { submittedAt: true },
          _max: { submittedAt: true },
        });
        return { study, window };
      });
      studyTitle = resolved.study?.title ?? undefined;
      assessmentCycle = resolved.study?.cycleNumber ?? undefined;
      assessmentPeriod = formatAssessmentPeriod(resolved.window._min.submittedAt, resolved.window._max.submittedAt);
    }
    const providerCtx = {
      provider: this.reportData,
      orgId: requireOrgId(),
      studyId,
      surveyId,
      studyTitle,
      assessmentCycle,
      assessmentPeriod,
      filters,
    };
    if (reportType === "RPT01") return individualSurveyGenerator(providerCtx);
    if (reportType === "RPT15") return combinedGenerator(providerCtx);
    if (reportType === "RPT14") return villageGenerator(providerCtx);
    if (reportType === "RPT04") return sectorGenerator(providerCtx);
    if (reportType === "RPT06") return regionGenerator(providerCtx);
    if (reportType === "RPT13") return executiveGenerator(providerCtx);
    if (reportType === "RPT02") return collectiveGenerator(providerCtx);
    if (reportType === "RPT12") return sharingStatusGenerator(providerCtx);
    // RPT03 (Top Needs View) and RPT09 (Priority Ranking) are the same report
    // under the BRD's two names — one ranked list off one scoring engine. They
    // share a generator rather than diverging into two lists that would have to
    // be kept reconciled with each other.
    if (reportType === "RPT03" || reportType === "RPT09") return topPriorityGenerator(providerCtx);
    if (reportType === "RPT10") return dataQualityGenerator(providerCtx);
    if (reportType === "RPT18") return coreNeedsGenerator(providerCtx);

    // RPT16 / RPT17 — evidence documents (plus, for RPT16, the quantitative
    // half). Assembled in generators/evidence-reports.generator.ts like every
    // other type; the transaction is opened here so `loadFacts` below can read
    // the snapshot inside it.
    if (reportType === "RPT17" || reportType === "RPT16") {
      if (!studyId) throw new BadRequestException({ error: { code: "STUDY_ID_REQUIRED", message: `${reportType} requires studyId` } });
      const evidenceCtx = { studyId, orgId: requireOrgId(), generatedBy: requireActor(), filters, targetLocale: requestLocale() };
      return this.tenant.runInOrgContext((tx) =>
        reportType === "RPT16"
          ? combinedEvidenceGenerator({ ...evidenceCtx, tx, loadFacts: () => this.loadStudyQuantitativeFacts(tx, studyId) })
          : evidenceDocumentGenerator({ ...evidenceCtx, tx, loadFacts: () => this.loadStudyQuantitativeFacts(tx, studyId) }),
      );
    }

    // Exhaustiveness guard: PlaceholderReportType deliberately excludes every
    // type that has a real generator, so if a real type ever reaches here it
    // means its route above is missing. Fail loudly instead of silently
    // emitting placeholder copy under a real report's name.
    if (!isPlaceholderReportType(reportType)) {
      throw new BadRequestException({
        error: {
          code: "REPORT_GENERATOR_MISSING",
          message: `${reportType} has no generator wired.`,
        },
      });
    }
    return buildPlaceholderReport(reportType);
  }

  // Resolve every display field a Report row needs (user names/roles + the
  // survey title) in one batched pass, for one row or many. Call sites used to
  // do `toReport(row, await this.namesFor([row]))` by hand, which meant each new
  // lookup had to be threaded through nine places.
  private async hydrate(rows: ReportRow[], crossOrg = false): Promise<Report[]> {
    const [nameById, surveyTitleById] = await Promise.all([
      this.namesFor(rows, crossOrg),
      this.surveyTitlesFor(rows, crossOrg),
    ]);
    return rows.map((r) => this.toReport(r, nameById, surveyTitleById));
  }

  private async hydrateOne(row: ReportRow, crossOrg = false): Promise<Report> {
    const reports = await this.hydrate([row], crossOrg);
    return reports[0]!;
  }

  private toReport(
    row: ReportRow,
    nameById: Map<string, { name: string; role: string | null }> = new Map(),
    surveyTitleById: Map<string, string> = new Map(),
  ): Report {
    const meta = REPORT_TYPE_META[row.reportType];
    return {
      id: row.id,
      reportType: row.reportType,
      status: row.status,
      title: row.title,
      studyId: row.studyId,
      surveyId: row.surveyId,
      surveyTitle: row.surveyId ? (surveyTitleById.get(row.surveyId) ?? null) : null,
      filters: row.filters as Record<string, unknown>,
      content: row.content as Record<string, unknown>,
      generatedBy: row.generatedBy,
      generatedByName: nameById.get(row.generatedBy)?.name ?? null,
      generatedAt: row.generatedAt.toISOString(),
      officerConfirmedBy: row.officerConfirmedBy,
      officerConfirmedByName: row.officerConfirmedBy ? (nameById.get(row.officerConfirmedBy)?.name ?? null) : null,
      officerConfirmedAt: row.officerConfirmedAt ? row.officerConfirmedAt.toISOString() : null,
      reviewedBy: row.reviewedBy,
      reviewedByName: row.reviewedBy ? (nameById.get(row.reviewedBy)?.name ?? null) : null,
      reviewedByRole: row.reviewedBy ? (nameById.get(row.reviewedBy)?.role ?? null) : null,
      reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
      reviewerNotes: row.reviewerNotes,
      archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
      catalogVisible: row.catalogVisible ?? null,
      exportFormats: meta.exportFormats,
    };
  }

  // The on-screen viewer showed raw user ids for "Officer Confirmed By" /
  // "Reviewed By" (the PDF/Excel export already resolves these — see
  // resolveExportAuditMeta) — this batches the same lookup for one or many
  // rows so toReport can attach the *Name fields consistently everywhere.
  private async namesFor(rows: ReportRow[], crossOrg = false): Promise<Map<string, { name: string; role: string | null }>> {
    const userIds = [
      ...new Set(rows.flatMap((r) => [r.generatedBy, r.officerConfirmedBy, r.reviewedBy]).filter((id): id is string => id !== null)),
    ];
    if (userIds.length === 0) return new Map();
    // findAcrossOrgsOrThrow's report may belong to a different org than the
    // caller's own — the normal org-scoped RLS context wouldn't see its users.
    const users = crossOrg
      ? await this.tenant.runAsSupervisor((tx) => tx.user.findMany({ where: { id: { in: userIds } } }))
      : await this.tenant.runInOrgContext((tx) => tx.user.findMany({ where: { id: { in: userIds } } }));
    // Role name resolved in-memory from ROLE_MATRIX (the RBAC source of truth,
    // seeded into `roles`) — no extra join needed.
    return new Map(users.map((u) => [u.id, { name: u.name, role: roleNameById.get(u.roleId) ?? null }]));
  }

  // Survey titles for survey-scoped rows (RPT01/RPT15), so the reports list can
  // show WHICH survey a report came from. Same batching + cross-org convention
  // as namesFor above; rows with no surveyId cost nothing.
  private async surveyTitlesFor(rows: ReportRow[], crossOrg = false): Promise<Map<string, string>> {
    const surveyIds = [...new Set(rows.map((r) => r.surveyId).filter((id): id is string => id !== null))];
    if (surveyIds.length === 0) return new Map();
    const surveys = crossOrg
      ? await this.tenant.runAsSupervisor((tx) =>
          tx.survey.findMany({ where: { id: { in: surveyIds } }, select: { id: true, title: true } }),
        )
      : await this.tenant.runInOrgContext((tx) =>
          tx.survey.findMany({ where: { id: { in: surveyIds } }, select: { id: true, title: true } }),
        );
    return new Map(surveys.map((s) => [s.id, s.title]));
  }

  // A survey-scoped report must be generated from a survey that actually sits
  // under the named study — otherwise the header claims one study while the
  // scores come from another. RLS already confines the lookup to the caller's
  // own org, so a cross-org surveyId 404s here rather than leaking.
  private async assertSurveyInStudy(surveyId: string, studyId: string | undefined): Promise<void> {
    const survey = await this.tenant.runInOrgContext((tx) =>
      tx.survey.findUnique({ where: { id: surveyId }, select: { id: true, studyId: true } }),
    );
    if (!survey) {
      throw new NotFoundException({ error: { code: "SURVEY_NOT_FOUND", message: "Survey not found" } });
    }
    if (studyId && survey.studyId !== studyId) {
      throw new BadRequestException({
        error: { code: "SURVEY_NOT_IN_STUDY", message: "That survey does not belong to the selected study." },
      });
    }
  }
}
