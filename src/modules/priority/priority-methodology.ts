import { mapPriorityLevel, type PriorityLevel, type ScoringThresholds } from './scoring';

// RIO-FR-022 and RIO-FR-023 as pure calculations (client decision, 30 Nov 2026).
//
// FR-022: the need level comes from the need's severity score, taken as the
//   HIGHER of the anchor-only and the enriched score. Separately, any single
//   KPI at or above the Critical threshold raises a "Critical KPI" alert. The
//   alert never changes the level by itself; a reviewer may raise it by hand.
// FR-023: the equity flag is calculated per KPI between respondent groups
//   (gender, age, disability). Any flagged KPI flags the whole need.

/** A Question Bank row with the fields these calculations need. */
export interface MethodologyQuestion {
  questionId: string;
  kpi: string | null;
  kpiAr: string | null;
  indicator: string | null;
  subDomain: string | null;
  domain: string | null;
  feedsKpiAnchor: string | null;
}

/** A per-answer score, as stored on ResponseSeverityScore. */
export interface AnswerScore {
  questionId: string;
  scoreStatus: string;
  severityScore: { toString(): string } | number | null;
}

/**
 * Severity per KPI and OVERALL for one question set, with the same maths as
 * the stored score rollups (ScoreRollupService.calculateRollups): question =
 * mean of its scored answers; KPI, indicator, sub-domain and domain = mean of
 * the level below; OVERALL = mean of the domains.
 */
function rollUp(scores: AnswerScore[], questions: MethodologyQuestion[]): {
  kpis: Map<string, number>;
  overall: number | null;
} {
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const known = new Set(questions.map((q) => q.questionId));
  const perQuestion = new Map<string, number[]>();
  for (const s of scores) {
    if (!known.has(s.questionId) || s.scoreStatus !== 'SCORED' || s.severityScore === null) continue;
    const v = Number(s.severityScore);
    if (!Number.isFinite(v)) continue;
    const list = perQuestion.get(s.questionId) ?? [];
    list.push(v);
    perQuestion.set(s.questionId, list);
  }
  const questionScore = new Map<string, number>();
  for (const [id, xs] of perQuestion) questionScore.set(id, mean(xs)!);

  // Group children under parents in first-seen order, as the stored rollups do.
  const level = (
    parentOf: (q: MethodologyQuestion) => string | null,
    childOf: (q: MethodologyQuestion) => string | null,
    children: Map<string, number>,
  ) => {
    const groups = new Map<string, Set<string>>();
    for (const q of questions) {
      const p = parentOf(q);
      const c = childOf(q);
      if (!p || !c) continue;
      const set = groups.get(p) ?? new Set<string>();
      set.add(c);
      groups.set(p, set);
    }
    const out = new Map<string, number>();
    for (const [p, cs] of groups) {
      const m = mean([...cs].map((c) => children.get(c)).filter((v): v is number => v !== undefined));
      if (m !== null) out.set(p, m);
    }
    return out;
  };
  const kpis = level((q) => q.kpi, (q) => q.questionId, questionScore);
  const indicators = level((q) => (q.kpi ? q.indicator : null), (q) => q.kpi, kpis);
  const subDomains = level((q) => q.subDomain, (q) => q.indicator, indicators);
  const domains = level((q) => q.domain, (q) => q.subDomain, subDomains);
  return { kpis, overall: mean([...domains.values()]) };
}

/** Minimum responses in a group before it is compared (unchanged rule). */
export const EQUITY_MIN_GROUP_SIZE = 5;

/** SOC-05 forms the disability groups (household level). It is not a KPI. */
export const DISABILITY_GROUP_QUESTION = 'SOC-05';
/** Outcomes compared between the disability groups (FR-023 f). */
export const DISABILITY_OUTCOME_QUESTIONS = ['SOC-04', 'SOC-12', 'SOC-13', 'EDU-05'] as const;
/** EDU-05 is not scored: the outcome is the share naming "Disability" as the reason. */
const EDU05 = 'EDU-05';
export const EDU05_DISABILITY_OPTION = 'DISABILITY';

/**
 * The two question sets the severity is computed from.
 * - anchor-only: every question except the feeder (enrichment) items;
 * - enriched: feeder items folded into the KPI of the anchor question they feed.
 */
export function questionSets(questions: MethodologyQuestion[]): {
  anchorOnly: MethodologyQuestion[];
  enriched: MethodologyQuestion[];
} {
  const byId = new Map(questions.map((q) => [q.questionId, q]));
  const anchorOnly = questions.filter((q) => !q.feedsKpiAnchor);
  const enriched = questions.map((q) => {
    const anchor = q.feedsKpiAnchor ? byId.get(q.feedsKpiAnchor) : undefined;
    if (!anchor) return q;
    return {
      ...q,
      kpi: anchor.kpi,
      kpiAr: anchor.kpiAr,
      indicator: anchor.indicator,
      subDomain: anchor.subDomain,
      domain: anchor.domain,
    };
  });
  return { anchorOnly, enriched };
}

export interface CriticalKpi {
  kpi: string;
  kpiAr: string | null;
  /** The higher of the two scores below, rounded to 1 decimal. */
  score: number;
  anchorScore: number | null;
  enrichedScore: number | null;
}

export interface LevelSeverityResult {
  /** The severity the level is read from: max(anchor-only, enriched). */
  severity: number | null;
  anchorSeverity: number | null;
  enrichedSeverity: number | null;
  /** Every KPI scoring at or above the Critical threshold, highest first. */
  criticalKpis: CriticalKpi[];
}

const round1 = (v: number) => Math.round(v * 10) / 10;
const maxOf = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.max(a, b);

export function levelSeverity(
  scores: AnswerScore[],
  questions: MethodologyQuestion[],
  criticalThreshold: number,
): LevelSeverityResult {
  const { anchorOnly, enriched } = questionSets(questions);
  const anchor = rollUp(scores, anchorOnly);
  const enrichedRoll = rollUp(scores, enriched);
  const anchorSeverity = anchor.overall;
  const enrichedSeverity = enrichedRoll.overall;
  const anchorKpis = anchor.kpis;
  const enrichedKpis = enrichedRoll.kpis;
  const kpiAr = new Map<string, string | null>();
  for (const q of enriched) if (q.kpi && !kpiAr.has(q.kpi)) kpiAr.set(q.kpi, q.kpiAr);

  const criticalKpis: CriticalKpi[] = [];
  for (const kpi of new Set([...anchorKpis.keys(), ...enrichedKpis.keys()])) {
    const anchorScore = anchorKpis.get(kpi) ?? null;
    const enrichedScore = enrichedKpis.get(kpi) ?? null;
    const score = maxOf(anchorScore, enrichedScore);
    if (score === null || score < criticalThreshold) continue;
    criticalKpis.push({
      kpi,
      kpiAr: kpiAr.get(kpi) ?? null,
      score: round1(score),
      anchorScore: anchorScore === null ? null : round1(anchorScore),
      enrichedScore: enrichedScore === null ? null : round1(enrichedScore),
    });
  }
  criticalKpis.sort((a, b) => b.score - a.score);

  return {
    severity: maxOf(anchorSeverity, enrichedSeverity),
    anchorSeverity,
    enrichedSeverity,
    criticalKpis,
  };
}

// ---------------------------------------------------------------- equity

export type EquityDimension = 'gender' | 'age' | 'disability';
export type EquityStatus = 'flagged' | 'no_difference' | 'insufficient_data' | 'not_available';

export interface EquityComparison {
  status: EquityStatus;
  /** Gap between the best- and worst-off group, in points; null when not compared. */
  gap: number | null;
  groups: Array<{ group: string; mean: number; count: number }>;
}

export interface EquityResult {
  threshold: number;
  minGroupSize: number;
  /** The automatic flag: true when any comparison below is flagged. */
  autoFlag: boolean;
  /** False when the survey does not ask SOC-05: disability is "Not available". */
  disabilityAvailable: boolean;
  /** Per KPI, between gender groups and between age groups. */
  kpis: Array<{ kpi: string; kpiAr: string | null; gender: EquityComparison; age: EquityComparison }>;
  /** Per outcome question, between households with and without disability. */
  disability: Array<{ questionId: string; kpi: string | null; kpiAr: string | null; comparison: EquityComparison }>;
}

export interface EquityRespondent {
  gender: string | null;
  ageBracket: string | null;
  /** From SOC-05: 'with' / 'without' disability, null when not answered. */
  disability: 'with' | 'without' | null;
  /** EDU-05: whether "Disability" was given as a reason; null when not answered. */
  edu05Disability: boolean | null;
}

export interface EquityScoreInput {
  questionId: string;
  surveyResponseId: string;
  severityScore: { toString(): string } | number | null;
  scoreStatus: string;
}

function compare(
  values: Array<{ group: string | null; value: number }>,
  threshold: number,
  minGroupSize: number,
): EquityComparison {
  const buckets = new Map<string, { sum: number; count: number }>();
  for (const { group, value } of values) {
    if (!group) continue;
    const b = buckets.get(group) ?? { sum: 0, count: 0 };
    b.sum += value;
    b.count += 1;
    buckets.set(group, b);
  }
  const groups = [...buckets.entries()]
    .map(([group, b]) => ({ group, mean: round1(b.sum / b.count), count: b.count }))
    .sort((a, b) => a.group.localeCompare(b.group));
  const eligible = groups.filter((g) => g.count >= minGroupSize);
  if (eligible.length < 2) return { status: 'insufficient_data', gap: null, groups };
  const means = eligible.map((g) => g.mean);
  const gap = round1(Math.max(...means) - Math.min(...means));
  return { status: gap >= threshold ? 'flagged' : 'no_difference', gap, groups };
}

/** Per respondent, the mean of their scored answers to a set of questions. */
function perRespondent(scores: EquityScoreInput[], questionIds: Set<string>): Map<string, number> {
  const acc = new Map<string, { sum: number; count: number }>();
  for (const s of scores) {
    if (!questionIds.has(s.questionId) || s.scoreStatus !== 'SCORED' || s.severityScore === null) continue;
    const v = Number(s.severityScore);
    if (!Number.isFinite(v)) continue;
    const a = acc.get(s.surveyResponseId) ?? { sum: 0, count: 0 };
    a.sum += v;
    a.count += 1;
    acc.set(s.surveyResponseId, a);
  }
  return new Map([...acc.entries()].map(([id, a]) => [id, a.sum / a.count]));
}

export function computeEquity(
  scores: EquityScoreInput[],
  respondents: Map<string, EquityRespondent>,
  questions: MethodologyQuestion[],
  options: { threshold: number; minGroupSize?: number; surveyAsksSoc05: boolean },
): EquityResult {
  const minGroupSize = options.minGroupSize ?? EQUITY_MIN_GROUP_SIZE;
  const { threshold } = options;
  const { enriched } = questionSets(questions);

  // KPIs: anchor questions plus their feeders; SOC-05 is never a KPI.
  const kpiQuestions = new Map<string, { ids: Set<string>; kpiAr: string | null }>();
  for (const q of enriched) {
    if (!q.kpi || q.questionId === DISABILITY_GROUP_QUESTION) continue;
    const entry = kpiQuestions.get(q.kpi) ?? { ids: new Set<string>(), kpiAr: q.kpiAr };
    entry.ids.add(q.questionId);
    kpiQuestions.set(q.kpi, entry);
  }

  const kpis: EquityResult['kpis'] = [];
  for (const [kpi, { ids, kpiAr }] of kpiQuestions) {
    const values = perRespondent(scores, ids);
    if (values.size === 0) continue;
    const rows = [...values.entries()].map(([id, value]) => ({ id, value }));
    kpis.push({
      kpi,
      kpiAr,
      gender: compare(rows.map((r) => ({ group: respondents.get(r.id)?.gender ?? null, value: r.value })), threshold, minGroupSize),
      age: compare(rows.map((r) => ({ group: respondents.get(r.id)?.ageBracket ?? null, value: r.value })), threshold, minGroupSize),
    });
  }
  kpis.sort((a, b) => a.kpi.localeCompare(b.kpi));

  const byId = new Map(questions.map((q) => [q.questionId, q]));
  const disability: EquityResult['disability'] = DISABILITY_OUTCOME_QUESTIONS.map((questionId) => {
    const q = byId.get(questionId);
    const label = { questionId, kpi: q?.kpi ?? null, kpiAr: q?.kpiAr ?? null };
    if (!options.surveyAsksSoc05) {
      return { ...label, comparison: { status: 'not_available' as const, gap: null, groups: [] } };
    }
    let values: Array<{ group: string | null; value: number }>;
    if (questionId === EDU05) {
      values = [...respondents.values()]
        .filter((r) => r.edu05Disability !== null)
        .map((r) => ({ group: r.disability, value: r.edu05Disability ? 100 : 0 }));
    } else {
      values = [...perRespondent(scores, new Set([questionId])).entries()].map(([id, value]) => ({
        group: respondents.get(id)?.disability ?? null,
        value,
      }));
    }
    return { ...label, comparison: compare(values, threshold, minGroupSize) };
  });

  const autoFlag =
    kpis.some((k) => k.gender.status === 'flagged' || k.age.status === 'flagged') ||
    disability.some((d) => d.comparison.status === 'flagged');

  return { threshold, minGroupSize, autoFlag, disabilityAvailable: options.surveyAsksSoc05, kpis, disability };
}

// ------------------------------------------------------------ the level

const LEVEL_RANK: Record<PriorityLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };
export const levelRank = (level: PriorityLevel) => LEVEL_RANK[level];

/** What factors.level stores, so the level can be re-read without recomputing. */
export interface StoredLevelBasis {
  severity: number | null;
  thresholds: ScoringThresholds;
}

/**
 * The level a need shows. In order: the reviewer's raised level; otherwise the
 * level from severity with the analyst's equity value when one is set;
 * otherwise the engine's level.
 */
export function effectiveLevel(row: {
  level: PriorityLevel;
  levelOverride: PriorityLevel | null;
  equityFlagged: boolean;
  equityFlagAnalyst: boolean | null;
  factors: unknown;
}): PriorityLevel {
  if (row.levelOverride) return row.levelOverride;
  const basis = (row.factors as { level?: StoredLevelBasis } | null)?.level;
  if (row.equityFlagAnalyst !== null && row.equityFlagAnalyst !== row.equityFlagged && basis && basis.severity !== null) {
    return mapPriorityLevel(basis.severity, row.equityFlagAnalyst, basis.thresholds);
  }
  return row.level;
}

/** The severity a score's level was banded from, when it was stored. */
export function storedLevelSeverity(factors: unknown): number | null {
  const severity = (factors as { level?: { severity?: unknown } } | null)?.level?.severity;
  return typeof severity === 'number' && Number.isFinite(severity) ? severity : null;
}

/** The Critical KPI alerts stored on a score at scoring time. */
export function storedCriticalKpis(factors: unknown): CriticalKpi[] {
  const list = (factors as { criticalKpis?: CriticalKpi[] } | null)?.criticalKpis;
  return Array.isArray(list) ? list : [];
}
