import { describe, expect, it } from 'vitest';
import { DEFAULT_THRESHOLDS } from './scoring';
import {
  computeEquity,
  effectiveLevel,
  levelRank,
  levelSeverity,
  questionSets,
  storedCriticalKpis,
  storedLevelSeverity,
  type EquityRespondent,
  type MethodologyQuestion,
} from './priority-methodology';

const q = (over: Partial<MethodologyQuestion> & { questionId: string }): MethodologyQuestion => ({
  kpi: null,
  kpiAr: null,
  indicator: null,
  subDomain: null,
  domain: null,
  feedsKpiAnchor: null,
  ...over,
});

const scored = (questionId: string, surveyResponseId: string, severityScore: unknown, scoreStatus = 'SCORED') => ({
  questionId,
  surveyResponseId,
  severityScore: severityScore as number,
  scoreStatus,
});

// Two anchor KPIs in one domain, plus a feeder item that enriches K1.
const bank: MethodologyQuestion[] = [
  q({ questionId: 'q1', kpi: 'K1', kpiAr: 'ك1', indicator: 'I1', subDomain: 'S1', domain: 'D1' }),
  q({ questionId: 'q2', kpi: 'K2', kpiAr: null, indicator: 'I2', subDomain: 'S1', domain: 'D1' }),
  q({ questionId: 'f1', kpi: 'KF', indicator: 'IF', subDomain: 'S1', domain: 'D1', feedsKpiAnchor: 'q1' }),
  q({ questionId: 'loose' }), // no KPI: never grouped
];

describe('questionSets', () => {
  it('folds a feeder into its anchor KPI, and keeps a feeder whose anchor is missing as it is', () => {
    const orphan = q({ questionId: 'f2', kpi: 'K9', feedsKpiAnchor: 'missing' });
    const { anchorOnly, enriched } = questionSets([...bank, orphan]);
    expect(anchorOnly.map((x) => x.questionId)).toEqual(['q1', 'q2', 'loose']);
    expect(enriched.find((x) => x.questionId === 'f1')).toMatchObject({ kpi: 'K1', kpiAr: 'ك1', indicator: 'I1' });
    expect(enriched.find((x) => x.questionId === 'f2')).toMatchObject({ kpi: 'K9' });
  });
});

describe('levelSeverity (RIO-FR-022)', () => {
  const scores = [
    scored('q1', 'r1', 85),
    scored('q2', 'r1', 82),
    scored('f1', 'r1', 100),
    scored('q1', 'r2', 'NaN'), // not a number
    scored('q2', 'r2', null), // no score
    scored('q2', 'r3', 10, 'NOT_APPLICABLE'), // not scored
    scored('unknown', 'r1', 99), // not in the bank
  ];

  it('reads the higher of anchor-only and enriched, and lists every Critical KPI highest first', () => {
    const r = levelSeverity(scores, bank, 80);
    expect(r.anchorSeverity).toBe(83.5);
    expect(r.enrichedSeverity).toBe(87.25);
    expect(r.severity).toBe(87.25);
    expect(r.criticalKpis).toEqual([
      { kpi: 'K1', kpiAr: 'ك1', score: 92.5, anchorScore: 85, enrichedScore: 92.5 },
      { kpi: 'K2', kpiAr: null, score: 82, anchorScore: 82, enrichedScore: 82 },
    ]);
  });

  it('leaves out KPIs under the Critical threshold', () => {
    expect(levelSeverity(scores, bank, 90).criticalKpis.map((k) => k.kpi)).toEqual(['K1']);
  });

  it('has no severity and no alert without scores', () => {
    expect(levelSeverity([], bank, 80)).toEqual({
      severity: null,
      anchorSeverity: null,
      enrichedSeverity: null,
      criticalKpis: [],
    });
  });

  it('uses the enriched score when the anchor-only KPI has no score', () => {
    const r = levelSeverity([scored('f1', 'r1', 95)], bank, 80);
    expect(r.criticalKpis).toEqual([{ kpi: 'K1', kpiAr: 'ك1', score: 95, anchorScore: null, enrichedScore: 95 }]);
    expect(r.severity).toBe(95);
  });
});

describe('computeEquity (RIO-FR-023)', () => {
  const equityBank: MethodologyQuestion[] = [
    q({ questionId: 'q1', kpi: 'K1', indicator: 'I1', subDomain: 'S1', domain: 'D1' }),
    q({ questionId: 'q9', kpi: 'K9', indicator: 'I9', subDomain: 'S1', domain: 'D1' }), // never answered
    q({ questionId: 'SOC-04', kpi: 'SOC-K4', kpiAr: 'سوك', indicator: 'SOC', subDomain: 'S2', domain: 'D2' }),
    q({ questionId: 'SOC-05', kpi: 'SOC-K5', indicator: 'SOC', subDomain: 'S2', domain: 'D2' }), // groups, not a KPI
  ];
  const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  const withDis = ids('w', 5);
  const without = ids('o', 5);

  const respondents = new Map<string, EquityRespondent>();
  for (const id of withDis) {
    respondents.set(id, { gender: 'female', ageBracket: '18-29', disability: 'with', edu05Disability: true });
  }
  for (const id of without) {
    respondents.set(id, { gender: 'female', ageBracket: '60+', disability: 'without', edu05Disability: false });
  }
  respondents.set('n0', { gender: null, ageBracket: null, disability: null, edu05Disability: null });

  const scores = [
    ...withDis.map((id) => scored('q1', id, 90)),
    ...without.map((id) => scored('q1', id, 30)),
    ...withDis.map((id) => scored('SOC-04', id, 80)),
    ...without.map((id) => scored('SOC-04', id, 75)),
    scored('q1', 'n0', 50),
  ];

  it('compares groups per KPI and per disability outcome when the survey asks SOC-05', () => {
    const r = computeEquity(scores, respondents, equityBank, { threshold: 20, surveyAsksSoc05: true });
    expect(r).toMatchObject({ threshold: 20, minGroupSize: 5, autoFlag: true, disabilityAvailable: true });
    expect(r.kpis.map((k) => k.kpi)).toEqual(['K1', 'SOC-K4']);
    expect(r.kpis[0]).toMatchObject({
      gender: { status: 'insufficient_data', gap: null },
      age: { status: 'flagged', gap: 60 },
    });
    const byQ = Object.fromEntries(r.disability.map((d) => [d.questionId, d]));
    expect(byQ['SOC-04']).toMatchObject({ kpi: 'SOC-K4', kpiAr: 'سوك', comparison: { status: 'no_difference', gap: 5 } });
    expect(byQ['SOC-12']).toMatchObject({ kpi: null, comparison: { status: 'insufficient_data' } });
    expect(byQ['EDU-05']!.comparison).toMatchObject({ status: 'flagged', gap: 100 });
  });

  it('shows disability as not available without SOC-05, and does not flag small differences', () => {
    const r = computeEquity(scores, respondents, equityBank, { threshold: 70, surveyAsksSoc05: false });
    expect(r.disabilityAvailable).toBe(false);
    expect(r.disability.every((d) => d.comparison.status === 'not_available')).toBe(true);
    expect(r.kpis[0]!.age).toMatchObject({ status: 'no_difference', gap: 60 });
    expect(r.autoFlag).toBe(false);
  });

  it('accepts a smaller minimum group size', () => {
    const r = computeEquity(scores, respondents, equityBank, { threshold: 20, surveyAsksSoc05: false, minGroupSize: 1 });
    expect(r.minGroupSize).toBe(1);
  });
});

describe('effectiveLevel, levelRank and stored values', () => {
  const basis = { level: { severity: 60, thresholds: DEFAULT_THRESHOLDS } };
  const row = (over: Record<string, unknown> = {}) => ({
    level: 'medium' as const,
    levelOverride: null,
    equityFlagged: false,
    equityFlagAnalyst: null,
    factors: basis,
    ...over,
  });

  it("puts the reviewer's raised level first", () => {
    expect(effectiveLevel(row({ levelOverride: 'critical' }) as never)).toBe('critical');
  });

  it("re-reads the level with the analyst's equity value when it differs from the automatic one", () => {
    expect(effectiveLevel(row({ equityFlagAnalyst: true }) as never)).toBe('high');
  });

  it("keeps the engine's level when the analyst agrees, or no severity was stored", () => {
    expect(effectiveLevel(row({ equityFlagAnalyst: false }) as never)).toBe('medium');
    expect(effectiveLevel(row({ equityFlagAnalyst: true, factors: null }) as never)).toBe('medium');
    expect(effectiveLevel(row({ equityFlagAnalyst: true, factors: { level: { severity: null } } }) as never)).toBe('medium');
  });

  it('ranks the levels', () => {
    expect(['low', 'medium', 'high', 'critical'].map((l) => levelRank(l as never))).toEqual([0, 1, 2, 3]);
  });

  it('reads the stored severity and Critical KPI alerts, ignoring anything malformed', () => {
    expect(storedLevelSeverity(basis)).toBe(60);
    expect(storedLevelSeverity({ level: { severity: 'x' } })).toBeNull();
    expect(storedLevelSeverity({ level: { severity: Number.NaN } })).toBeNull();
    expect(storedLevelSeverity(null)).toBeNull();
    const alert = { kpi: 'K1', kpiAr: null, score: 90, anchorScore: 90, enrichedScore: null };
    expect(storedCriticalKpis({ criticalKpis: [alert] })).toEqual([alert]);
    expect(storedCriticalKpis({ criticalKpis: 'x' })).toEqual([]);
    expect(storedCriticalKpis(null)).toEqual([]);
  });
});
