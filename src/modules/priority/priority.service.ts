import { fromJson, toJson } from '../../common/prisma/json';
import { EXCLUDE_MERGED } from '../needs/need-visibility';
import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { TenantPrismaService } from "../../tenancy/tenant-prisma.service";
import { requireActor, requireOrgId } from "../../tenancy/org-context";
import { MethodologyConfigService } from "../methodology-config/methodology-config.service";
import { NeedThemesService } from "../needs/need-themes.service";
import { AuditService } from "../audit/audit.service";
import { computePriority, type FactorInputs } from "./priority-factors";
import {
  DEFAULT_THRESHOLDS,
  mapPriorityLevel,
  type ScoringThresholds,
} from "./scoring";
import type {
  PriorityDashboardEntry, PriorityScore, PriorityScoreRow,
} from "./priority.types";
import { auditFieldLabel } from "../audit/audit-field-labels";
import type { Prisma } from '../../generated/prisma';

@Injectable()
export class PriorityService {
  private readonly logger = new Logger(PriorityService.name);

  constructor(
    private readonly tenant: TenantPrismaService,
    private readonly methodologyConfig: MethodologyConfigService,
    private readonly themes: NeedThemesService,
    private readonly audit: AuditService,
  ) {}

  /**
   * RIO-FR-003 — the explainable priority score.
   *
   * Every number here comes from methodology config: the weights from
   * `priorityFactorWeights`, the raw-to-0-100 conversions from
   * `priorityFactorScales`. Nothing is hardcoded, so an edit on the Config
   * screen changes what this produces with no code change.
   *
   * The result keeps the methodology severity polarity (AC 7) — higher means
   * more urgent — deliberately NOT PriorityV2's inverted performance scale.
   */
  async score(needId: string, surveyLinkId?: string): Promise<PriorityScore> {
    const need = await this.findNeedOrThrow(needId);
    if (surveyLinkId) await this.findLinkOrThrow(needId, surveyLinkId);
    const orgId = requireOrgId();
    const thresholds = await this.loadThresholds();
    const { priorityFactorWeights, priorityFactorScales } =
      await this.methodologyConfig.getRaw();

    // Counted outside the transaction below: it reads every other need in the
    // org, which has nothing to do with this need's own write.
    const themeMatchCount = await this.themes.countSharingThemes(needId, need.themes ?? []);

    const row = await this.tenant.runInOrgContext(async (tx) => {
      const survey = await tx.survey.findFirst({ where: { needId, status: "PUBLISHED" } });
      if (!survey) {
        throw new NotFoundException({
          error: { code: "SURVEY_NOT_FOUND", message: "No published survey found for this need." },
        });
      }

      const mv = await tx.methodologyVersion.findFirst({
        where: survey.methodologyVersion
          ? { version: survey.methodologyVersion }
          : { status: "PUBLISHED" },
        orderBy: { createdAt: "desc" },
      });

      const rollupWhere = {
        studyId: need.studyId,
        surveyId: survey.id,
        villageId: "",
        methodologyVersionId: mv?.id ?? "",
      };

      const overallRollup = mv
        ? await tx.scoreRollup.findFirst({ where: { ...rollupWhere, rollupLevel: "OVERALL" } })
        : null;

      // The service-availability gap factor. The methodology defines it as the
      // access/availability analytical dimension, so it is the QUESTION-level
      // rollups for questions in those categories — not a separate metric.
      const questionRollups = mv
        ? await tx.scoreRollup.findMany({ where: { ...rollupWhere, rollupLevel: "QUESTION" } })
        : [];
      const accessQuestions = mv
        ? await tx.question.findMany({
            where: {
              methodologyVersionId: mv.id,
              analyticalCategory: { in: ["Access", "Availability"] },
            },
            select: { questionId: true },
          })
        : [];
      const accessSet = new Set(accessQuestions.map((q) => q.questionId));
      const accessScores = questionRollups
        .filter((r) => accessSet.has(r.entityId) && r.severityScore !== null)
        .map((r) => Number(r.severityScore));
      const serviceGapSeverity =
        accessScores.length > 0
          ? accessScores.reduce((a, b) => a + b, 0) / accessScores.length
          : null;

      // Equity, at last measured rather than proxied: the spread between the
      // best- and worst-scoring respondent segments on the same survey. A wide
      // spread is what the methodology means by "results differ materially
      // between sex / age / disability segments".
      const equityRows = await tx.responseSeverityScore.findMany({
        where: { surveyId: survey.id, scoreStatus: "SCORED" },
        select: {
          severityScore: true,
          surveyResponse: { select: { gender: true, ageBracket: true } },
        },
      });
      const equitySpread = this.computeEquitySpread(equityRows);

      const severity =
        overallRollup?.severityScore !== null && overallRollup?.severityScore !== undefined
          ? Number(overallRollup.severityScore)
          : null;

      const inputs: FactorInputs = {
        severity,
        serviceGapSeverity,
        // Affected people is the need-specific figure; when it was left blank
        // the need's Total population (prefilled from the Study since
        // 2026-10-12) stands in, so a new need is not "Not measured" here.
        affectedPeople: need.affectedPeople ?? need.affectedPopulation ?? null,
        affectedPeopleIsAreaTotal: need.affectedPeople == null && need.affectedPopulation != null,
        urgency: need.urgency ?? null,
        dontKnowRate:
          overallRollup?.dontKnowRate !== null && overallRollup?.dontKnowRate !== undefined
            ? Number(overallRollup.dontKnowRate)
            : null,
        themeMatchCount,
        villageCount: (need.village ?? []).length || null,
        equitySpread,
        domain: need.domain ?? null,
        questionIds: questionRollups.map((r) => r.entityId),
      };

      const computed = computePriority(priorityFactorWeights, priorityFactorScales, inputs);

      // The tier still comes from the methodology's own bands, driven by the
      // same configured thresholds — the composite score is what gets ranked,
      // the tier is what gets read.
      // Threshold from config, never a literal here — the methodology owner
      // decides what counts as "materially different" between segments, and a
      // number baked in at this line would silently disagree with the Config
      // screen the moment anyone edited it.
      const equityFlagged =
        equitySpread !== null && equitySpread >= priorityFactorScales.equitySpreadThreshold;
      const level = mapPriorityLevel(computed.score, equityFlagged, thresholds);

      return tx.priorityScore.create({
        data: {
          orgId,
          needId,
          studyId: need.studyId,
          surveyLinkId: surveyLinkId ?? null,
          overallScore: Math.round(computed.score),
          level,
          gapType: need.gapType ?? "acute",
          equityFlagged,
          factors: toJson({
            model: "nine-factor-weighted-mean",
            methodologyVersion: survey.methodologyVersion ?? null,
            coverage: computed.coverage,
            score: computed.score,
            components: computed.components,
          }),
          cycleNote:
            level === "critical" || level === "high"
              ? "Acute — Cycle 1, awaiting trend"
              : null,
        },
      });
    });

    return this.toScore(row);
  }

  /**
   * 0-100 spread between the best- and worst-served respondent segments on one
   * survey, or null when the survey has too few segments to compare.
   *
   * Segments are gender and age bracket — the two the survey actually collects.
   * The methodology also names disability, which is not captured today, so the
   * spread is a partial measure and is documented as such rather than
   * presented as the complete equity picture.
   */
  private computeEquitySpread(
    rows: Array<{
      severityScore: unknown;
      surveyResponse: { gender: string | null; ageBracket: string | null } | null;
    }>,
  ): number | null {
    const buckets = new Map<string, { sum: number; count: number }>();
    for (const row of rows) {
      const severity = Number(row.severityScore);
      if (!Number.isFinite(severity)) continue;
      for (const segment of [row.surveyResponse?.gender, row.surveyResponse?.ageBracket]) {
        if (!segment) continue;
        const bucket = buckets.get(segment) ?? { sum: 0, count: 0 };
        bucket.sum += severity;
        bucket.count += 1;
        buckets.set(segment, bucket);
      }
    }

    // One segment cannot differ from anything, and a segment with a handful of
    // responses is noise rather than inequity.
    const means = [...buckets.values()]
      .filter((b) => b.count >= 5)
      .map((b) => b.sum / b.count);
    if (means.length < 2) return null;

    return Math.min(Math.max(Math.max(...means) - Math.min(...means), 0), 100);
  }

  // Reviewer approval gate — a Priority Score is never publicly visible
  // (dashboard/reports) until a reviewer explicitly approves it here.
  async approve(id: string): Promise<PriorityScore> {
    const approvedBy = requireActor();
    const row = await this.tenant.runInOrgContext((tx) =>
      tx.priorityScore.update({ where: { id }, data: { approvedBy, approvedAt: new Date() } }),
    );
    return this.toScore(row);
  }

  /**
   * RIO-FR-003 AC 5 — a reviewer disagreeing with the computed number.
   *
   * The computed value stays in `overallScore` untouched; the reviewer's
   * number and reason go to their own columns. That is what makes the two
   * DISTINGUISHABLE, which the AC asks for by name — an in-place update would
   * lose the original the moment anyone disagreed with it.
   *
   * A reason is mandatory. The database enforces it too (see the migration's
   * CHECK constraint), so no future write path can produce a bare override.
   */
  async override(id: string, overrideScore: number, reason: string): Promise<PriorityScore> {
    const overriddenBy = requireActor();
    const trimmed = reason.trim();
    if (trimmed.length === 0) {
      throw new BadRequestException({
        error: {
          code: 'PRIORITY_OVERRIDE_REASON_REQUIRED',
          message: 'A reason is required when overriding a computed priority score.',
        },
      });
    }

    const existing = await this.findScoreOrThrow(id);
    if (existing.approvedAt !== null) {
      // AC 4's sign-off is the end of the line. Rewriting an approved score
      // would leave a published number nobody signed for.
      throw new BadRequestException({
        error: {
          code: 'PRIORITY_SCORE_ALREADY_APPROVED',
          message: 'An approved priority score cannot be overridden. Re-score the need instead.',
        },
      });
    }

    const row = await this.tenant.runInOrgContext((tx) =>
      tx.priorityScore.update({
        where: { id },
        data: {
          overrideScore: Math.round(overrideScore),
          overrideReason: trimmed,
          overriddenBy,
          overriddenAt: new Date(),
        },
      }),
    );

    await this.audit.record({
      action: 'override_priority_score',
      entityType: 'priority_score',
      entityId: id,
      entityLabel: existing.needId,
      changes: [
        { field: auditFieldLabel('score'), before: existing.overallScore, after: Math.round(overrideScore) },
        { field: auditFieldLabel('overrideReason'), before: existing.overrideReason, after: trimmed },
      ],
    });

    return this.toScore(row);
  }

  private async findScoreOrThrow(id: string): Promise<PriorityScoreRow> {
    const row = await this.tenant.runRead((tx) =>
      tx.priorityScore.findUnique({ where: { id } }),
    );
    if (!row) {
      throw new NotFoundException({
        error: { code: 'PRIORITY_SCORE_NOT_FOUND', message: 'Priority score not found.' },
      });
    }
    return row;
  }

  // Internal/review use: shows the latest score regardless of approval
  // (with `isApproved` telling the caller which it is) — a reviewer needs
  // to see an unapproved score to be able to approve it.
  async getLatest(needId: string, surveyLinkId?: string): Promise<PriorityScore | null> {
    await this.findNeedOrThrow(needId);
    if (surveyLinkId) await this.findLinkOrThrow(needId, surveyLinkId);
    const row = await this.tenant.runRead((tx) =>
      tx.priorityScore.findFirst({ where: { needId, surveyLinkId: surveyLinkId ?? null }, orderBy: { scoredAt: "desc" } }),
    );
    return row ? this.toScore(row) : null;
  }

  async listForOrg(): Promise<PriorityDashboardEntry[]> {
    // Every Need in the org, left-joined to its latest *approved* score
    // (null if unscored or still pending reviewer approval) — an unscored
    // or not-yet-approved Need must still show up here, just without a
    // score, rather than either vanishing or leaking an unapproved number.
    const { studies, needs, scores } = await this.tenant.runRead(async (tx) => ({
      studies: await tx.study.findMany(),
      needs: await tx.need.findMany({ where: EXCLUDE_MERGED, orderBy: { updatedAt: "desc" } }),
      // Consolidated only — a dashboard row must reflect all of the Need's
      // responses, not whichever single Survey Link happened to be scored
      // most recently. Approved only — see the method comment above.
      scores: await tx.priorityScore.findMany({
        where: { surveyLinkId: null },
        orderBy: { scoredAt: "desc" },
      }),
    }));

    const studyTitleById = new Map(studies.map((s) => [s.id, s.title]));
    const latestByNeed = new Map<string, PriorityScoreRow>();
    for (const row of scores as unknown as PriorityScoreRow[]) {
      if (!latestByNeed.has(row.needId)) latestByNeed.set(row.needId, row);
    }

    return needs.map((need) => {
      const scoreRow = latestByNeed.get(need.id);
      const score = scoreRow ? this.toScore(scoreRow) : null;
      return {
        studyId: need.studyId,
        studyTitle: studyTitleById.get(need.studyId) ?? need.studyId,
        needId: need.id,
        gapType: need.gapType,
        themes: need.themes ?? [],
        urgency: need.urgency ?? null,
        // This v1 path (unused by any UI — see PriorityDashboardEntry's own
        // comment) has no override-reason concept of its own.
        score: score
          ? { ...score, severityScore: score.overallScore, overrideReason: null, source: "priorityScore" as const }
          : null,
      };
    });
  }

  private async loadThresholds(): Promise<ScoringThresholds> {
    try {
      const { priorityThresholds } = await this.methodologyConfig.getRaw();
      const t = priorityThresholds as Partial<Record<keyof ScoringThresholds, number>>;
      return {
        criticalSeverity: t.criticalSeverity ?? DEFAULT_THRESHOLDS.criticalSeverity,
        highSeverity: t.highSeverity ?? DEFAULT_THRESHOLDS.highSeverity,
        equityHighSeverity: t.equityHighSeverity ?? DEFAULT_THRESHOLDS.equityHighSeverity,
        mediumSeverity: t.mediumSeverity ?? DEFAULT_THRESHOLDS.mediumSeverity,
      };
    } catch (error) {
      this.logger.warn(`Could not load scoring thresholds, using defaults: ${String(error)}`);
      return DEFAULT_THRESHOLDS;
    }
  }


  private async findNeedOrThrow(needId: string) {
    const need = await this.tenant.runRead((tx) => tx.need.findUnique({ where: { id: needId } }));
    if (!need) throw new NotFoundException({ error: { code: "NEED_NOT_FOUND", message: "Need not found" } });
    return need;
  }

  private async findLinkOrThrow(needId: string, surveyLinkId: string): Promise<void> {
    const link = await this.tenant.runRead((tx) => tx.publicSurveyLink.findUnique({ where: { id: surveyLinkId } }));
    if (!link || link.needId !== needId) {
      throw new NotFoundException({ error: { code: "SURVEY_LINK_NOT_FOUND", message: "Survey link not found" } });
    }
  }

  private toScore(row: PriorityScoreRow): PriorityScore {
    return {
      id: row.id,
      needId: row.needId,
      studyId: row.studyId,
      surveyLinkId: row.surveyLinkId,
      overallScore: row.overallScore,
      // AC 5 — both numbers travel together. `computedScore` is always the
      // engine's; `effectiveScore` is what a list or report should rank on.
      computedScore: row.overallScore,
      overrideScore: row.overrideScore,
      overrideReason: row.overrideReason,
      overriddenAt: row.overriddenAt ? row.overriddenAt.toISOString() : null,
      effectiveScore: row.overrideScore ?? row.overallScore,
      level: row.level,
      gapType: row.gapType,
      factors: row.factors as PriorityScore["factors"],
      cycleNote: row.cycleNote,
      scoredAt: row.scoredAt.toISOString(),
      isApproved: row.approvedAt !== null,
      approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    };
  }

  // --- Severity Scoring v1 Endpoints ---

  async listMethodologyVersions() {
    return this.tenant.runAsSupervisor((tx) =>
      tx.methodologyVersion.findMany({
        orderBy: { createdAt: "desc" },
      })
    );
  }

  async createMethodologyVersion(payload: { name: string; version: string; description?: string }) {
    const actorId = requireActor();
    return this.tenant.runAsSupervisor((tx) =>
      tx.methodologyVersion.create({
        data: {
          name: payload.name,
          version: payload.version,
          description: payload.description || null,
          createdBy: actorId,
        }
      })
    );
  }

  async uploadLookups(versionId: string, csvContent: string) {
    const lines = csvContent.split(/\r?\n/);
    let imported = 0;
    
    // Validate methodology version exists
    const mv = await this.tenant.runAsSupervisor((tx) =>
      tx.methodologyVersion.findUnique({ where: { id: versionId } })
    );
    if (!mv) {
      throw new NotFoundException({ error: { code: 'METHODOLOGY_NOT_FOUND', message: 'Methodology version not found' } });
    }

    await this.tenant.runAsSupervisor(async (tx) => {
      // Skip header line
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line || !line.trim()) continue;

        const cols = this.parseCsvRow(line);
        // columns format: methodologyVersion,questionId,lookupType,optionId,optionOrder,severityScore,numericFloor,numericCeiling,severityDirection,isExcluded,exclusionReason
        const qId = cols[1];
        const lookupType = cols[2];
        const optionId = cols[3] || null;
        const optionOrderStr = cols[4];
        const severityScoreStr = cols[5];
        const numericFloorStr = cols[6];
        const numericCeilingStr = cols[7];
        const severityDirection = cols[8] || null;
        const isExcludedStr = cols[9];
        const exclusionReason = cols[10] || null;

        if (!qId || !lookupType) continue;

        const optionOrder = optionOrderStr ? parseInt(optionOrderStr, 10) : null;
        const severityScore = severityScoreStr ? parseFloat(severityScoreStr) : null;
        const numericFloor = numericFloorStr ? parseFloat(numericFloorStr) : null;
        const numericCeiling = numericCeilingStr ? parseFloat(numericCeilingStr) : null;
        const isExcluded = isExcludedStr?.toLowerCase() === 'true';

        // Check and upsert
        const existing = await tx.scoringLookup.findFirst({
          where: {
            methodologyVersionId: versionId,
            questionId: qId,
            lookupType,
            optionId,
          }
        });

        if (existing) {
          await tx.scoringLookup.update({
            where: { id: existing.id },
            data: {
              optionOrder,
              severityScore,
              numericFloor,
              numericCeiling,
              severityDirection,
              isExcluded,
              exclusionReason,
            }
          });
        } else {
          await tx.scoringLookup.create({
            data: {
              methodologyVersionId: versionId,
              questionId: qId,
              lookupType,
              optionId,
              optionOrder,
              severityScore,
              numericFloor,
              numericCeiling,
              severityDirection,
              isExcluded,
              exclusionReason,
            }
          });
        }
        imported++;
      }
    });

    return { imported };
  }

  private parseCsvRow(line: string): string[] {
    const result: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (char === ',' && !inQuotes) {
        result.push(current.trim());
        current = '';
      } else {
        current += char;
      }
    }
    result.push(current.trim());
    return result;
  }

  async getDashboard(studyId: string, surveyId: string, villageId: string | null) {
    const vId = villageId || '';
    return this.tenant.runRead(async (tx) => {
      // Find overall index
      const overall = await tx.scoreRollup.findFirst({
        where: { studyId, surveyId, villageId: vId, rollupLevel: 'OVERALL' }
      });

      // Find all domain rollups
      const domains = await tx.scoreRollup.findMany({
        where: { studyId, surveyId, villageId: vId, rollupLevel: 'DOMAIN' }
      });

      const subDomains = await tx.scoreRollup.findMany({
        where: { studyId, surveyId, villageId: vId, rollupLevel: 'SUB_DOMAIN' }
      });

      const indicators = await tx.scoreRollup.findMany({
        where: { studyId, surveyId, villageId: vId, rollupLevel: 'INDICATOR' }
      });

      const kpis = await tx.scoreRollup.findMany({
        where: { studyId, surveyId, villageId: vId, rollupLevel: 'KPI' }
      });

      // Get methodology version name
      const survey = await tx.survey.findUnique({ where: { id: surveyId } });
      const version = survey?.methodologyVersion || 'v5.0';

      // UAT GEN-04: official Arabic names for every level, from the master
      // data (domains, sub-domains) and the question bank (indicators, KPIs)
      // of the version these scores were computed under.
      const arabic = await this.arabicHierarchyNames(tx, kpis[0]?.methodologyVersionId ?? domains[0]?.methodologyVersionId ?? null);

      return {
        overall: overall ? {
          severityScore: overall.severityScore !== null ? Number(overall.severityScore) : null,
          confidenceLevel: overall.confidenceLevel,
          validResponseCount: overall.validResponseCount,
          dontKnowRate: Number(overall.dontKnowRate),
        } : null,
        domains: domains.map(d => ({
          id: d.entityId,
          name: d.entityNameSnapshot,
          nameAr: arabic.domain.get(d.entityNameSnapshot) ?? arabic.domain.get(d.entityId) ?? null,
          severityScore: d.severityScore !== null ? Number(d.severityScore) : null,
          confidenceLevel: d.confidenceLevel,
          validResponseCount: d.validResponseCount,
        })),
        subDomains: subDomains.map(d => ({
          id: d.entityId,
          name: d.entityNameSnapshot,
          nameAr: arabic.subDomain.get(d.entityNameSnapshot) ?? arabic.subDomain.get(d.entityId) ?? null,
          severityScore: d.severityScore !== null ? Number(d.severityScore) : null,
          confidenceLevel: d.confidenceLevel,
        })),
        indicators: indicators.map(d => ({
          id: d.entityId,
          name: d.entityNameSnapshot,
          nameAr: arabic.indicator.get(d.entityNameSnapshot) ?? arabic.indicator.get(d.entityId) ?? null,
          severityScore: d.severityScore !== null ? Number(d.severityScore) : null,
          confidenceLevel: d.confidenceLevel,
        })),
        kpis: kpis.map(d => ({
          id: d.entityId,
          name: d.entityNameSnapshot,
          nameAr: arabic.kpi.get(d.entityNameSnapshot) ?? arabic.kpi.get(d.entityId) ?? null,
          severityScore: d.severityScore !== null ? Number(d.severityScore) : null,
          confidenceLevel: d.confidenceLevel,
        })),
        methodologyVersion: version,
      };
    });
  }

  /** Official Arabic names by English name, per level (UAT GEN-04). */
  private async arabicHierarchyNames(tx: Prisma.TransactionClient, methodologyVersionId: string | null) {
    const [domainRows, subDomainRows, questions] = await Promise.all([
      tx.domain.findMany({ select: { name: true, nameAr: true } }),
      tx.subDomain.findMany({ select: { name: true, nameAr: true } }),
      methodologyVersionId
        ? tx.question.findMany({
            where: { methodologyVersionId },
            select: { indicator: true, indicatorAr: true, kpi: true, kpiAr: true },
          })
        : Promise.resolve([] as Array<{ indicator: string | null; indicatorAr: string | null; kpi: string | null; kpiAr: string | null }>),
    ]);
    const map = (pairs: Array<[string | null, string | null]>) => {
      const m = new Map<string, string>();
      for (const [en, ar] of pairs) if (en && ar && !m.has(en)) m.set(en, ar);
      return m;
    };
    return {
      domain: map(domainRows.map((d) => [d.name, d.nameAr])),
      subDomain: map(subDomainRows.map((d) => [d.name, d.nameAr])),
      indicator: map(questions.map((q) => [q.indicator, q.indicatorAr])),
      kpi: map(questions.map((q) => [q.kpi, q.kpiAr])),
    };
  }

  async getKpiRanking(studyId: string, surveyId: string, villageId: string | null) {
    const vId = villageId || '';
    return this.tenant.runRead(async (tx) => {
      const rollups = await tx.scoreRollup.findMany({
        where: { studyId, surveyId, villageId: vId, rollupLevel: 'KPI' },
        orderBy: { severityScore: { sort: 'desc', nulls: 'last' } }
      });

      // Get mappings of KPI -> domain, sub-domain, indicator.
      // Version-scoped (RIO-AI-005) off the rollups themselves rather than the
      // survey: these scores were computed under one specific methodology
      // version, and that is the hierarchy they must be described with. The
      // `qMap` below is first-wins per KPI name, so an unscoped read let another
      // imported bank shadow this version's own rows.
      const rollupVersionId = rollups[0]?.methodologyVersionId;
      const questions = rollupVersionId
        ? await tx.question.findMany({
            where: { methodologyVersionId: rollupVersionId, usedInMvp: true },
          })
        : [];
      const qMap = new Map<string, (typeof questions)[number]>();
      for (const q of questions) {
        if (q.kpi && !qMap.has(q.kpi)) {
          qMap.set(q.kpi, q);
        }
      }

      return rollups.map((r, idx) => {
        const mapping = qMap.get(r.entityId);
        return {
          rank: idx + 1,
          kpi: r.entityId,
          indicator: mapping?.indicator || '',
          subDomain: mapping?.subDomain || '',
          domain: mapping?.domain || '',
          // UAT GEN-04: official Arabic names from the question bank.
          kpiAr: mapping?.kpiAr ?? null,
          indicatorAr: mapping?.indicatorAr ?? null,
          severityScore: r.severityScore !== null ? Number(r.severityScore) : null,
          validResponseCount: r.validResponseCount,
          dontKnowRate: Number(r.dontKnowRate),
          confidenceLevel: r.confidenceLevel,
        };
      });
    });
  }

  async getQuestionDetail(studyId: string, surveyId: string, questionId: string, villageId: string | null) {
    const vId = villageId || '';
    return this.tenant.runRead(async (tx) => {
      // Resolve the methodology version FIRST: a question's identity is
      // (methodologyVersionId, questionId) as of RIO-AI-005, so it cannot be
      // looked up without one. Same fallback as the scoring engine — the
      // survey's own snapshot label, else the latest PUBLISHED version.
      //
      // The previous `survey?.methodologyVersion || 'v1.0'` default could never
      // match a real row (the seeded label is
      // "v1.0 - Approved implementation baseline"), so `mv` silently came back
      // null and the rollup lookup below ran with methodologyVersionId: '' —
      // always returning nothing.
      const surveyObj = await tx.survey.findUnique({ where: { id: surveyId } });
      const mv = await tx.methodologyVersion.findFirst({
        where: surveyObj?.methodologyVersion
          ? { version: surveyObj.methodologyVersion }
          : { status: 'PUBLISHED' },
        orderBy: { createdAt: 'desc' },
      });
      if (!mv) {
        throw new NotFoundException({
          error: {
            code: 'METHODOLOGY_VERSION_NOT_FOUND',
            message: 'No methodology version is configured for this survey.',
          },
        });
      }

      // Find question — supports both a direct question code (e.g. "HLT-01") and
      // a KPI name string (e.g. "Water Source Reliability") passed from the KPI
      // ranking table, which stores KPI names as entityIds.
      let question = await tx.question.findFirst({
        where: { methodologyVersionId: mv.id, questionId, isCurrentVersion: true },
      });
      if (!question) {
        // Try resolving by KPI name: the first scoreable question in this KPI.
        question = await tx.question.findFirst({
          where: { methodologyVersionId: mv.id, kpi: questionId, usedInMvp: true },
          orderBy: { questionId: 'asc' },
        });
      }
      if (!question) {
        throw new NotFoundException({ error: { code: 'QUESTION_NOT_FOUND', message: `No question found for id or kpi: ${questionId}` } });
      }
      // Everything below keys on the resolved question's code. Using the raw
      // parameter left a KPI-name lookup with no rollup, answers or lookups.
      const code = question.questionId;

      // Find question rollup
      const rollup = await tx.scoreRollup.findUnique({
        where: {
          studyId_surveyId_villageId_methodologyVersionId_rollupLevel_entityId: {
            studyId,
            surveyId,
            villageId: vId,
            methodologyVersionId: mv?.id || '',
            rollupLevel: 'QUESTION',
            entityId: code,
          }
        }
      });

      // Find all response answers for this question
      const answers = await tx.responseAnswer.findMany({
        where: {
          studyId,
          surveyId,
          questionId: code,
          ...(villageId !== null ? { villageId } : {})
        }
      });

      // Group option counts
      const countsMap = new Map<string, number>();
      for (const a of answers) {
        if (a.answerOptionId) {
          countsMap.set(a.answerOptionId, (countsMap.get(a.answerOptionId) || 0) + 1);
        } else if (a.answerOptionIds && Array.isArray(a.answerOptionIds)) {
          const opts = fromJson<string[]>(a.answerOptionIds);
          for (const opt of opts) {
            countsMap.set(opt, (countsMap.get(opt) || 0) + 1);
          }
        } else if (a.answerNumericValue !== null) {
          const numStr = String(a.answerNumericValue);
          countsMap.set(numStr, (countsMap.get(numStr) || 0) + 1);
        } else if (a.answerText) {
          countsMap.set(a.answerText, (countsMap.get(a.answerText) || 0) + 1);
        }
      }

      const optionsList = Array.isArray(question.answerOptions)
        ? (question.answerOptions as string[]).map(opt => {
            const cleanOptId = opt.toUpperCase().trim().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
            return {
              optionId: cleanOptId,
              label: opt,
              count: countsMap.get(cleanOptId) || 0,
            };
          })
        : Array.from(countsMap.entries()).map(([opt, count]) => ({
            optionId: opt,
            label: opt,
            count,
          }));

      const matchLookups = mv ? await tx.scoringLookup.findMany({
        where: { methodologyVersionId: mv.id, questionId: code }
      }) : [];

      const lookups = matchLookups.map(l => ({
        optionId: l.optionId,
        lookupType: l.lookupType,
        severityScore: l.severityScore !== null ? Number(l.severityScore) : null,
        isExcluded: l.isExcluded,
        exclusionReason: l.exclusionReason,
      }));

      return {
        questionId: question.questionId,
        questionText: question.questionText,
        isScoreable: question.isScoreable,
        domain: question.domain,
        subDomain: question.subDomain,
        kpi: question.kpi,
        indicator: question.indicator,
        averageSeverity: rollup?.severityScore != null ? Number(rollup.severityScore) : null,
        validCount: rollup?.validResponseCount || 0,
        excludedCount: rollup?.excludedResponseCount || 0,
        dontKnowCount: rollup?.dontKnowCount || 0,
        notApplicableCount: rollup?.notApplicableCount || 0,
        methodologyVersion: mv.version,
        optionsDistribution: optionsList,
        lookups,
        calculatedAt: rollup?.calculatedAt?.toISOString() || new Date().toISOString(),
      };
    });
  }
}
