import { describe, expect, it } from 'vitest';
import { orgContext } from '../../tenancy/org-context';
import { GeographicDashboardService } from './geographic-dashboard.service';
import type { GeoMapPoint } from './geographic-dashboard.types';

/**
 * The level parameter is the thing worth pinning down: the whole design bet
 * is that moving from governorate to center is a data change, so these tests
 * assert that the same needs land on whichever level has coordinates.
 */

interface SeedNeed {
  id: string;
  status?: string;
  urgency?: string | null;
  /** The need's domain. "Sector" on this map means the need's own domain,
   *  not Study.targetSector — a study rarely sets that, so filtering on it
   *  offered a single option. */
  sector?: string | null;
  band?: string | null;
  governorateIds?: string[];
  centerIds?: string[];
  /** Initiative names linked to this need. Named rather than counted so a
   *  test can assert de-duplication across needs at the same place. */
  initiatives?: string[];
  /** Which study this need belongs to — drives the per-place study count. */
  studyId?: string;
  /** Public survey links on this need's study. Summed per study, so setting
   *  it on two needs of the same study adds both. */
  publicSurveys?: number;
  /** Owning organisation's name — the NCNP view lists these. */
  orgName?: string;
  domain?: string | null;
  villages?: string[];
  /** The published survey a need's indicators are read from (UAT RPT-01). */
  publishedSurveyId?: string;
  merged?: boolean;
}

const REGION = { id: 'reg-1', name: 'Riyadh', code: 1 };

function fakeTenant(seed: {
  governorates?: Array<{ id: string; code: string; name: string; lat: number | null; lng: number | null; accuracyM?: number | null; source?: string | null }>;
  centers?: Array<{ id: string; code: string; name: string; lat: number | null; lng: number | null; accuracyM?: number | null; source?: string | null }>;
  needs?: SeedNeed[];
  /** Configured domain names the sector filter should offer, independent of
   *  what the seeded needs happen to be classified under. */
  configuredDomains?: string[];
  /** UAT RPT-01 — indicator rollups per published survey, read by a village
   *  drill-down. Empty by default, so tests that do not care never query. */
  indicatorResults?: Array<{ surveyId: string; name: string; severity: number }>;
  /** UAT RPT-01 — question-bank Arabic names for indicators, by English name. */
  indicatorArabic?: Array<{ indicator: string; indicatorAr: string }>;
}) {
  const governorates = seed.governorates ?? [];
  const centers = seed.centers ?? [];
  const needs = seed.needs ?? [];
  const configuredDomains = seed.configuredDomains;

  const tx = {
    governorate: {
      findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => {
        const plottable = where?.latitude !== undefined;
        return governorates
          .filter((g) => (plottable ? g.lat !== null : true))
          .map((g) => ({
            id: g.id,
            code: g.code,
            name: g.name,
            latitude: g.lat,
            longitude: g.lng,
            coordinateAccuracyM: g.accuracyM ?? null,
            coordinateSource: g.source ?? null,
            regionId: REGION.id,
            region: REGION,
          }));
      },
      count: async () => governorates.filter((g) => g.lat === null).length,
    },
    center: {
      findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => {
        const plottable = where?.latitude !== undefined;
        return centers
          .filter((c) => (plottable ? c.lat !== null : true))
          .map((c) => ({
            id: c.id,
            code: c.code,
            name: c.name,
            latitude: c.lat,
            longitude: c.lng,
            coordinateAccuracyM: c.accuracyM ?? null,
            coordinateSource: c.source ?? null,
            governorate: { region: { name: REGION.name } },
          }));
      },
      count: async () => centers.filter((c) => c.lat === null).length,
    },
    need: {
      findMany: async () =>
        needs
          .filter((n) => !n.merged)
          .map((n) => ({
            id: n.id,
            status: n.status ?? 'draft',
            urgency: n.urgency ?? null,
            studyId: n.studyId ?? 'study-1',
            domain: n.domain ?? n.sector ?? null,
            village: n.villages ?? [],
            // The service reads the published survey from this relation (it
            // selects `surveys` where status PUBLISHED, take 1), not a scalar.
            surveys: n.publishedSurveyId ? [{ id: n.publishedSurveyId }] : [],
            // getPointItems lists and sorts needs by title; getMap ignores it.
            title: n.id,
            org: { name: n.orgName ?? 'Demo NGO' },
            study: { targetSector: null, title: `Study ${n.studyId ?? 'study-1'}` },
            needGovernorates: (n.governorateIds ?? []).map((governorateId) => ({
              governorateId,
              governorate: { regionId: REGION.id },
            })),
            needCenters: (n.centerIds ?? []).map((centerId) => ({ centerId })),
            priorityScores: n.band ? [{ level: n.band, scoredAt: new Date() }] : [],
            needInitiatives: (n.initiatives ?? []).map((name) => ({
              initiative: { id: `init-${name}`, name, status: 'active', domain: null },
            })),
          })),
    },
    // Empty by default: the sector filter then offers exactly the domains the
    // seeded needs carry, which is what every existing expectation asserts.
    // A test for "all configured domains are offered" supplies its own list.
    domain: {
      findMany: async () => (configuredDomains ?? []).map((name) => ({ name })),
    },
    // UAT RPT-01 — indicator rollups a village drill-down reads. Empty by
    // default; only queried when a need carries a publishedSurveyId.
    scoreRollup: {
      findMany: async ({ where }: { where?: { surveyId?: { in?: string[] } } } = {}) => {
        const ids = where?.surveyId?.in ?? [];
        return (seed.indicatorResults ?? [])
          .filter((r) => ids.includes(r.surveyId))
          .map((r) => ({
            surveyId: r.surveyId,
            entityNameSnapshot: r.name,
            severityScore: r.severity,
          }));
      },
    },
    question: {
      findMany: async () =>
        (seed.indicatorArabic ?? []).map((q) => ({
          indicator: q.indicator,
          indicatorAr: q.indicatorAr,
        })),
    },
    // No public links by default, so every existing expectation keeps the
    // count it had. The tests that care about the number set it themselves.
    publicSurveyLink: {
      groupBy: async () =>
        [...new Set(needs.filter((n) => n.publicSurveys).map((n) => n.studyId ?? 'study-1'))].map(
          (studyId) => ({
            studyId,
            _count: {
              _all: needs
                .filter((n) => (n.studyId ?? 'study-1') === studyId)
                .reduce((total, n) => total + (n.publicSurveys ?? 0), 0),
            },
          }),
        ),
    },
  };

  return {
    runInOrgContext: async (fn: (t: unknown) => unknown) => fn(tx),
    runAsSupervisor: async (fn: (t: unknown) => unknown) => fn(tx),
  };
}

function run<T>(fn: () => Promise<T>): Promise<T> {
  return orgContext.run({ requestId: 'r', orgId: 'org-a', actorId: 'u1', role: 'ngo_admin' }, fn);
}


/** First point, with a readable failure if the map came back empty —
 *  clearer than a non-null assertion when a test regresses. */
function firstPoint(res: { points: GeoMapPoint[] }): GeoMapPoint {
  const p = res.points[0];
  if (!p) throw new Error('expected at least one map point, got none');
  return p;
}

const GOV_A = { id: 'gov-a', code: '0101', name: 'Riyadh', lat: 24.7, lng: 46.7 };
const GOV_B = { id: 'gov-b', code: '0104', name: 'Ad-Dawadmi', lat: 24.5, lng: 44.4 };

describe('GeographicDashboardService.getMap', () => {
  it('aggregates needs onto the governorate that carries them', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A, GOV_B],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'], band: 'high' },
          { id: 'n2', governorateIds: ['gov-a'], band: 'low' },
          { id: 'n3', governorateIds: ['gov-b'], band: 'low' },
        ],
      }) as never,
    );

    const res = await run(() => svc.getMap('governorate'));
    expect(res.points).toHaveLength(2);
    expect(firstPoint(res)).toMatchObject({ name: 'Riyadh', needCount: 2 });
    expect(res.points[1]).toMatchObject({ name: 'Ad-Dawadmi', needCount: 1 });
  });

  it('colours a place by its WORST band, not its most common one', async () => {
    // One critical need among many low ones must not read as "low" — that is
    // the whole point of the colour.
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'], band: 'low' },
          { id: 'n2', governorateIds: ['gov-a'], band: 'low' },
          { id: 'n3', governorateIds: ['gov-a'], band: 'critical' },
        ],
      }) as never,
    );

    const res = await run(() => svc.getMap('governorate'));
    expect(firstPoint(res).priorityBand).toBe('critical');
    expect(firstPoint(res).priorityCounts).toMatchObject({ critical: 1, low: 2 });
  });

  it('reports unscored needs as unscored rather than as low priority', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({ governorates: [GOV_A], needs: [{ id: 'n1', governorateIds: ['gov-a'] }] }) as never,
    );
    const res = await run(() => svc.getMap('governorate'));
    expect(firstPoint(res).priorityBand).toBeNull();
    expect(firstPoint(res).priorityCounts.unscored).toBe(1);
  });

  it('counts a need once per place when it names two governorates', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A, GOV_B],
        needs: [{ id: 'n1', governorateIds: ['gov-a', 'gov-b'], band: 'high' }],
      }) as never,
    );
    const res = await run(() => svc.getMap('governorate'));
    expect(res.points.map((p) => p.needCount)).toEqual([1, 1]);
    // ...but it is one need, so coverage must not double-count it.
    expect(res.coverage.needsPlotted).toBe(1);
  });

  it('excludes needs retired by an AI-004 merge', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'], band: 'high' },
          { id: 'n2', governorateIds: ['gov-a'], band: 'high', merged: true },
        ],
      }) as never,
    );
    const res = await run(() => svc.getMap('governorate'));
    expect(firstPoint(res).needCount).toBe(1);
  });

  it('reports needs that have no location instead of hiding them', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'] },
          { id: 'n2', governorateIds: [] },
          { id: 'n3', governorateIds: [] },
        ],
      }) as never,
    );
    const res = await run(() => svc.getMap('governorate'));
    expect(res.coverage).toMatchObject({ needsTotal: 3, needsPlotted: 1, needsWithoutLocation: 2 });
  });

  it('never returns a place that has no coordinates', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A, { id: 'gov-c', code: '0501', name: 'Dammam', lat: null, lng: null }],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'] },
          { id: 'n2', governorateIds: ['gov-c'] },
        ],
      }) as never,
    );
    const res = await run(() => svc.getMap('governorate'));
    expect(res.points.map((p) => p.name)).toEqual(['Riyadh']);
    expect(res.coverage.placesWithoutCoordinates).toBe(1);
    // The Dammam need is not plotted, and says so rather than vanishing.
    expect(res.coverage.needsWithoutLocation).toBe(1);
  });

  describe('filters (AC2)', () => {
    const seeded = () =>
      fakeTenant({
        governorates: [GOV_A, GOV_B],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'], sector: 'Health', urgency: 'high', status: 'draft' },
          { id: 'n2', governorateIds: ['gov-b'], sector: 'Water', urgency: 'low', status: 'reviewer_approved' },
        ],
      }) as never;

    it('filters by sector', async () => {
      const res = await run(() => new GeographicDashboardService(seeded()).getMap('governorate', { sector: 'Health' }));
      expect(res.points.map((p) => p.name)).toEqual(['Riyadh']);
    });

    it('filters by urgency', async () => {
      const res = await run(() => new GeographicDashboardService(seeded()).getMap('governorate', { urgency: 'low' }));
      expect(res.points.map((p) => p.name)).toEqual(['Ad-Dawadmi']);
    });

    it('filters by status', async () => {
      const res = await run(() =>
        new GeographicDashboardService(seeded()).getMap('governorate', { status: 'reviewer_approved' }),
      );
      expect(res.points.map((p) => p.name)).toEqual(['Ad-Dawadmi']);
    });

    it('keeps the filter option lists complete while a filter is applied', async () => {
      // Otherwise choosing one filter empties the other dropdowns and the
      // user cannot get back.
      const res = await run(() => new GeographicDashboardService(seeded()).getMap('governorate', { sector: 'Health' }));
      expect(res.available.sectors).toEqual(['Health', 'Water']);
    });

    it('offers every configured domain, not only the ones that have needs', async () => {
      // Derived from the needs alone, the dropdown grew and shrank with the
      // data: a reader could not tell "no needs in Culture" from "Culture is
      // not a domain here", and could never filter to prove the former.
      const tenant = fakeTenant({
        governorates: [{ id: 'gov-1', code: '0104', name: 'Ad-Dawadmi', lat: 24.5, lng: 44.4 }],
        needs: [{ id: 'n1', sector: 'Health', governorateIds: ['gov-1'] }],
        configuredDomains: ['Culture', 'Education', 'Health'],
      });
      const res = await run(() => new GeographicDashboardService(tenant as never).getMap('governorate'));
      expect(res.available.sectors).toEqual(['Culture', 'Education', 'Health']);
    });

    it('keeps a domain that needs still reference after it was deactivated', async () => {
      // The need exists and is classified; dropping its domain from the filter
      // would make that need unreachable through the dropdown.
      const tenant = fakeTenant({
        governorates: [{ id: 'gov-1', code: '0104', name: 'Ad-Dawadmi', lat: 24.5, lng: 44.4 }],
        needs: [{ id: 'n1', sector: 'Retired Domain', governorateIds: ['gov-1'] }],
        configuredDomains: ['Health'],
      });
      const res = await run(() => new GeographicDashboardService(tenant as never).getMap('governorate'));
      expect(res.available.sectors).toEqual(['Health', 'Retired Domain']);
    });
  });

  describe('level switching', () => {
    it('returns no points at center level while centers have no coordinates', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          centers: [{ id: 'cen-a', code: '0101-001', name: 'Irqah', lat: null, lng: null }],
          needs: [{ id: 'n1', governorateIds: ['gov-a'], centerIds: ['cen-a'] }],
        }) as never,
      );
      const res = await run(() => svc.getMap('center'));
      expect(res.points).toEqual([]);
      expect(res.coverage.placesWithoutCoordinates).toBe(1);
    });

    it('plots the same needs at center level as soon as coordinates exist', async () => {
      // This is the switch the whole design is built around: only the data
      // changed between this test and the one above.
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          centers: [{ id: 'cen-a', code: '0101-001', name: 'Irqah', lat: 24.68, lng: 46.58 }],
          needs: [{ id: 'n1', governorateIds: ['gov-a'], centerIds: ['cen-a'], band: 'high' }],
        }) as never,
      );
      const res = await run(() => svc.getMap('center'));
      expect(res.points).toHaveLength(1);
      expect(firstPoint(res)).toMatchObject({ name: 'Irqah', needCount: 1, priorityBand: 'high' });
    });

    it('rolls governorates up to their region at region level', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A, GOV_B],
          needs: [
            { id: 'n1', governorateIds: ['gov-a'] },
            { id: 'n2', governorateIds: ['gov-b'] },
          ],
        }) as never,
      );
      const res = await run(() => svc.getMap('region'));
      expect(res.points).toHaveLength(1);
      expect(firstPoint(res)).toMatchObject({ name: 'Riyadh', needCount: 2 });
      // Placed at the mean of its plottable governorates.
      expect(firstPoint(res).latitude).toBeCloseTo((24.7 + 24.5) / 2, 5);
    });
  });

  describe('linked initiatives (AC4)', () => {
    it('lists the initiatives at a place, not just how many', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          needs: [
            { id: 'n1', governorateIds: ['gov-a'], initiatives: ['Water Access'] },
            { id: 'n2', governorateIds: ['gov-a'], initiatives: ['Clinic Staffing'] },
          ],
        }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).initiativeCount).toBe(2);
      expect(firstPoint(res).initiatives.map((i) => i.name)).toEqual([
        'Clinic Staffing',
        'Water Access',
      ]);
    });

    it('counts an initiative once when two needs at the same place share it', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          needs: [
            { id: 'n1', governorateIds: ['gov-a'], initiatives: ['Water Access'] },
            { id: 'n2', governorateIds: ['gov-a'], initiatives: ['Water Access'] },
          ],
        }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).initiativeCount).toBe(1);
      expect(firstPoint(res).initiatives).toHaveLength(1);
    });

    it('gives each initiative the fields the client needs to link to it', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          needs: [{ id: 'n1', governorateIds: ['gov-a'], initiatives: ['Water Access'] }],
        }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).initiatives[0]).toMatchObject({
        id: expect.any(String),
        name: 'Water Access',
        status: 'active',
      });
    });

    it('reports no initiatives as an empty list rather than undefined', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({ governorates: [GOV_A], needs: [{ id: 'n1', governorateIds: ['gov-a'] }] }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).initiativeCount).toBe(0);
      expect(firstPoint(res).initiatives).toEqual([]);
    });
  });

  it('reports the most common sector at a place', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'], sector: 'Water' },
          { id: 'n2', governorateIds: ['gov-a'], sector: 'Water' },
          { id: 'n3', governorateIds: ['gov-a'], sector: 'Health' },
        ],
      }) as never,
    );
    const res = await run(() => svc.getMap('governorate'));
    expect(firstPoint(res).topSector).toBe('Water');
  });

  describe('coordinate accuracy', () => {
    // 365 of our 1,404 centers sit at their governorate's centre rather than
    // their own location, some over 100km out. If the map cannot tell those
    // apart, somebody funds the wrong village.
    it('marks a governorate-fallback point as approximate and reports its accuracy', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          centers: [
            { id: 'cen-a', code: '0101-001', name: 'Estimated', lat: 24.7, lng: 46.7, accuracyM: 87000, source: 'governorate-fallback' },
          ],
          needs: [{ id: 'n1', centerIds: ['cen-a'] }],
        }) as never,
      );
      const res = await run(() => svc.getMap('center'));
      expect(firstPoint(res).isApproximate).toBe(true);
      expect(firstPoint(res).accuracyM).toBe(87000);
    });

    it('does not mark a geocoded point as approximate', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          centers: [
            { id: 'cen-a', code: '0101-001', name: 'Surveyed', lat: 24.68, lng: 46.58, accuracyM: 2000, source: 'nominatim' },
          ],
          needs: [{ id: 'n1', centerIds: ['cen-a'] }],
        }) as never,
      );
      const res = await run(() => svc.getMap('center'));
      expect(firstPoint(res).isApproximate).toBe(false);
      expect(firstPoint(res).accuracyM).toBe(2000);
    });

    it('treats an overpass rescue as exact, same as a nominatim hit', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          centers: [
            { id: 'cen-a', code: '0101-001', name: 'Rescued', lat: 24.68, lng: 46.58, accuracyM: 2000, source: 'overpass' },
          ],
          needs: [{ id: 'n1', centerIds: ['cen-a'] }],
        }) as never,
      );
      const res = await run(() => svc.getMap('center'));
      expect(firstPoint(res).isApproximate).toBe(false);
    });

    it('carries accuracy at governorate level too', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [{ ...GOV_A, accuracyM: 45000, source: 'governorate-fallback' }],
          needs: [{ id: 'n1', governorateIds: ['gov-a'] }],
        }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res)).toMatchObject({ isApproximate: true, accuracyM: 45000 });
    });
  });


  describe('study and organisation view (merged into the same response)', () => {
    // These used to come from a separate component that fetched studies and
    // then one request per study. Folding them in means one call answers
    // both of the dashboard's questions.
    it('counts distinct studies at a place, not needs', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          needs: [
            { id: 'n1', governorateIds: ['gov-a'], studyId: 's1' },
            { id: 'n2', governorateIds: ['gov-a'], studyId: 's1' },
            { id: 'n3', governorateIds: ['gov-a'], studyId: 's2' },
          ],
        }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).needCount).toBe(3);
      expect(firstPoint(res).studyCount).toBe(2);
    });

    it('lists the organisations working at a place, biggest first', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          needs: [
            { id: 'n1', governorateIds: ['gov-a'], orgName: 'Alpha NGO', studyId: 's1' },
            { id: 'n2', governorateIds: ['gov-a'], orgName: 'Alpha NGO', studyId: 's2' },
            { id: 'n3', governorateIds: ['gov-a'], orgName: 'Beta NGO', studyId: 's3' },
          ],
        }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).orgCount).toBe(2);
      expect(firstPoint(res).workingOrgs).toEqual([
        { name: 'Alpha NGO', studyCount: 2 },
        { name: 'Beta NGO', studyCount: 1 },
      ]);
    });

    it('counts only reviewer-approved needs as published', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          needs: [
            { id: 'n1', governorateIds: ['gov-a'], status: 'reviewer_approved' },
            { id: 'n2', governorateIds: ['gov-a'], status: 'draft' },
            { id: 'n3', governorateIds: ['gov-a'], status: 'ai_classified' },
          ],
        }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).publishedCount).toBe(1);
    });

    it('reports the most common domain at a place', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          needs: [
            { id: 'n1', governorateIds: ['gov-a'], domain: 'Health' },
            { id: 'n2', governorateIds: ['gov-a'], domain: 'Health' },
            { id: 'n3', governorateIds: ['gov-a'], domain: 'Education' },
          ],
        }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).leadingDomain).toBe('Health');
    });

    it('collects village names once each, sorted', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({
          governorates: [GOV_A],
          needs: [
            { id: 'n1', governorateIds: ['gov-a'], villages: ['Shaqra', 'Thadiq'] },
            { id: 'n2', governorateIds: ['gov-a'], villages: ['Shaqra'] },
          ],
        }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).villages).toEqual(['Shaqra', 'Thadiq']);
    });

    it('leaves leadingDomain null when nothing is classified yet', async () => {
      const svc = new GeographicDashboardService(
        fakeTenant({ governorates: [GOV_A], needs: [{ id: 'n1', governorateIds: ['gov-a'] }] }) as never,
      );
      const res = await run(() => svc.getMap('governorate'));
      expect(firstPoint(res).leadingDomain).toBeNull();
      expect(firstPoint(res).villages).toEqual([]);
    });
  });

});

describe('GeographicDashboardService.getPointItems (UAT RPT-01 village filter)', () => {
  it('narrows a point to one village, matching spelling variants of the name', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'], villages: ['Al Jafr'] },
          // Same village, typed differently: must still match the clicked name.
          { id: 'n2', governorateIds: ['gov-a'], villages: ['AL-JAFR'] },
          // A different village at the same place: must be excluded.
          { id: 'n3', governorateIds: ['gov-a'], villages: ['Thadiq'] },
        ],
      }) as never,
    );

    const res = await run(() =>
      svc.getPointItems('gov-a', 'governorate', 'needs', { village: 'al jafr' }),
    );
    expect(res.needs?.map((n) => n.id).sort()).toEqual(['n1', 'n2']);
    expect(res.total).toBe(2);
  });

  it('returns every need at the point when no village is given', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'], villages: ['Al Jafr'] },
          { id: 'n2', governorateIds: ['gov-a'], villages: ['Thadiq'] },
        ],
      }) as never,
    );

    const res = await run(() =>
      svc.getPointItems('gov-a', 'governorate', 'needs', {}),
    );
    expect(res.needs?.map((n) => n.id).sort()).toEqual(['n1', 'n2']);
    // No indicators without a village filter — the place panel already shows them.
    expect(res.indicators).toBeUndefined();
  });

  it('carries the survey indicators of the village’s needs on a village drill-down', async () => {
    const svc = new GeographicDashboardService(
      fakeTenant({
        governorates: [GOV_A],
        needs: [
          { id: 'n1', governorateIds: ['gov-a'], villages: ['Al Jafr'], publishedSurveyId: 's1' },
        ],
        indicatorResults: [
          { surveyId: 's1', name: 'Clean water access', severity: 72 },
          { surveyId: 's1', name: 'School enrolment', severity: 40 },
        ],
      }) as never,
    );

    const res = await run(() =>
      svc.getPointItems('gov-a', 'governorate', 'needs', { village: 'Al Jafr' }),
    );
    expect(res.indicators?.map((i) => i.name)).toEqual(
      expect.arrayContaining(['Clean water access', 'School enrolment']),
    );
  });
});
