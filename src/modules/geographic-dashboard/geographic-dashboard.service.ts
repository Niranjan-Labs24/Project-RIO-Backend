import { Injectable, NotFoundException } from '@nestjs/common';
import { TenantPrismaService } from '../../tenancy/tenant-prisma.service';
import { getOrgStore } from '../../tenancy/org-context';
import { roleByKey } from '../../rbac/role-matrix';
import {
  MAX_INITIATIVES_PER_POINT,
  PRIORITY_BANDS,
  type GeoLevel,
  type GeoMapFilters,
  type GeoMapPoint,
  type GeoMapIndicator,
  type GeoMapInitiative,
  type GeoMapOrgSummary,
  type GeoMapResponse,
  type PriorityBand,
  MAX_ITEMS_PER_POINT,
  type GeoItemKind,
  type GeoNeedItem,
  type GeoStudyItem,
  type GeoSurveyItem,
  type GeoPointItemsResponse,
} from './geographic-dashboard.types';

/** A need reduced to the fields the map actually aggregates on. */
interface MapNeed {
  id: string;
  status: string;
  urgency: string | null;
  sector: string | null;
  band: PriorityBand | null;
  governorateIds: string[];
  centerIds: string[];
  regionIds: string[];
  initiatives: GeoMapInitiative[];
  studyId: string;
  orgName: string;
  domain: string | null;
  villages: string[];
  isPublished: boolean;
  // Carried for the per-point drill-down (getPointItems) rather than the map
  // itself, which only ever counts. Selected in the same query because that
  // query already walks every need: a second pass to fetch titles for one
  // point would re-run the whole tenant-scoped read to answer a click.
  title: string;
  studyTitle: string;
  /** UAT RPT-01 — the need's published survey, whose indicator results feed
   *  the place panel. Null until a survey is published. */
  publishedSurveyId: string | null;
}

/** One plottable place, whatever level it came from. */
interface Place {
  id: string;
  code: string;
  name: string;
  regionName: string;
  latitude: number;
  longitude: number;
  accuracyM: number | null;
  isApproximate: boolean;
}

function emptyCounts(): Record<PriorityBand | 'unscored', number> {
  return { critical: 0, high: 0, medium: 0, low: 0, unscored: 0 };
}

@Injectable()
export class GeographicDashboardService {
  constructor(private readonly tenant: TenantPrismaService) {}

  /**
   * Needs aggregated onto map points at the requested level.
   *
   * Level only changes two things — which places we load, and which id list
   * on a need we group by. Everything after that (filtering, counting,
   * banding, sector highlight) is shared, which is what makes switching from
   * governorate to center a data change rather than a code change.
   */
  async getMap(level: GeoLevel, filters: GeoMapFilters = {}): Promise<GeoMapResponse> {
    const [places, needs, placesWithoutCoordinates, centerNames, surveysByStudy, activeDomains] =
      await Promise.all([
        this.loadPlaces(level),
        this.loadNeeds(),
        this.countPlacesWithoutCoordinates(level),
        // Loaded at every level, not just level='center'. The panel names the
        // centres a need actually covers even when the map is drawn by region,
        // which is the question "where exactly is this?" that a region outline
        // cannot answer.
        this.loadCenterNames(),
        this.countPublicSurveysByStudy(),
        this.loadActiveDomains(),
      ]);

    // Filter option lists come from the unfiltered set, so choosing one
    // filter never empties the other dropdowns.
    //
    // Sectors are the configured domain list, not just the domains that happen
    // to have needs today. Deriving them from the data meant the dropdown grew
    // and shrank as needs were added, and a reader could not tell "no needs in
    // Energy & Environment" from "Energy & Environment is not a thing here".
    // Any domain still present on a need is unioned in, so a need classified
    // under a since-deactivated domain remains filterable.
    const available = {
      sectors: [
        ...new Set([
          ...activeDomains,
          ...needs.map((n) => n.sector).filter((s): s is string => !!s),
        ]),
      ].sort(),
      urgencies: [...new Set(needs.map((n) => n.urgency).filter((u): u is string => !!u))].sort(),
      statuses: [...new Set(needs.map((n) => n.status))].sort(),
    };

    const matching = needs.filter(
      (n) =>
        (!filters.sector || n.sector === filters.sector) &&
        (!filters.urgency || n.urgency === filters.urgency) &&
        (!filters.status || n.status === filters.status),
    );

    const placeById = new Map(places.map((p) => [p.id, p]));
    const buckets = new Map<
      string,
      {
        needIds: Set<string>;
        counts: ReturnType<typeof emptyCounts>;
        sectors: Map<string, number>;
        // Keyed by id: two needs at one place often share an initiative, and
        // it must be listed once.
        initiatives: Map<string, GeoMapInitiative>;
        studyIds: Set<string>;
        orgStudies: Map<string, Set<string>>;
        domains: Map<string, number>;
        villages: Set<string>;
        centers: Set<string>;
        published: number;
        /** UAT RPT-01 — published surveys of the needs here. */
        surveyIds: Set<string>;
      }
    >();

    let plotted = 0;
    for (const need of matching) {
      const ids = this.idsForLevel(need, level);
      // A need with no location at this level cannot be drawn. Counted, not
      // hidden — see `coverage` in the response.
      let placedOnce = false;
      for (const id of ids) {
        if (!placeById.has(id)) continue;
        placedOnce = true;
        let b = buckets.get(id);
        if (!b) {
          b = {
            needIds: new Set(),
            counts: emptyCounts(),
            sectors: new Map(),
            initiatives: new Map(),
            studyIds: new Set(),
            orgStudies: new Map(),
            domains: new Map(),
            villages: new Set(),
            centers: new Set(),
            published: 0,
            surveyIds: new Set(),
          };
          buckets.set(id, b);
        }
        // A need naming two governorates counts once in each — the map
        // answers "where is there a need", not "how do we divide it up".
        if (!b.needIds.has(need.id)) {
          b.needIds.add(need.id);
          if (need.publishedSurveyId) b.surveyIds.add(need.publishedSurveyId);
          b.counts[need.band ?? 'unscored']++;
          for (const i of need.initiatives) b.initiatives.set(i.id, i);
          b.studyIds.add(need.studyId);
          // Counted per organisation so the NCNP view can say who is active
          // here and how much each is doing.
          const forOrg = b.orgStudies.get(need.orgName) ?? new Set<string>();
          forOrg.add(need.studyId);
          b.orgStudies.set(need.orgName, forOrg);
          if (need.domain) b.domains.set(need.domain, (b.domains.get(need.domain) ?? 0) + 1);
          for (const v of need.villages) b.villages.add(v);
          // An id with no name means the centre was deleted after the need
          // was linked; skipped rather than shown as a blank row.
          for (const c of need.centerIds) {
            const name = centerNames.get(c);
            if (name) b.centers.add(name);
          }
          if (need.isPublished) b.published++;
          if (need.sector) b.sectors.set(need.sector, (b.sectors.get(need.sector) ?? 0) + 1);
        }
      }
      if (placedOnce) plotted++;
    }

    // UAT RPT-01 — indicator results for every survey on the map, once.
    const indicatorsBySurvey = await this.loadIndicatorResults([
      ...new Set([...buckets.values()].flatMap((b) => [...b.surveyIds])),
    ]);

    const points: GeoMapPoint[] = [];
    for (const [id, b] of buckets) {
      const place = placeById.get(id)!;
      // Same field as leadingDomain now that "sector" means the need's
      // domain; kept as its own property because the client labels the two
      // differently (a filter chip vs a headline).
      const topSector = [...b.sectors.entries()].sort((a, c) => c[1] - a[1])[0]?.[0] ?? null;
      points.push({
        id: place.id,
        code: place.code,
        name: place.name,
        regionName: place.regionName,
        latitude: place.latitude,
        longitude: place.longitude,
        needCount: b.needIds.size,
        // Worst band present wins the colour: a place with one critical need
        // must not read as "low" because nine other needs are low.
        priorityBand: PRIORITY_BANDS.find((band) => b.counts[band] > 0) ?? null,
        priorityCounts: b.counts,
        initiativeCount: b.initiatives.size,
        initiatives: [...b.initiatives.values()]
          .sort((x, y) => x.name.localeCompare(y.name))
          .slice(0, MAX_INITIATIVES_PER_POINT),
        topSector,
        accuracyM: place.accuracyM,
        isApproximate: place.isApproximate,
        studyCount: b.studyIds.size,
        orgCount: b.orgStudies.size,
        publishedCount: b.published,
        leadingDomain: [...b.domains.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null,
        workingOrgs: [...b.orgStudies.entries()]
          .map(([name, studies]): GeoMapOrgSummary => ({ name, studyCount: studies.size }))
          .sort((x, y) => y.studyCount - x.studyCount)
          .slice(0, MAX_INITIATIVES_PER_POINT),
        villages: uniqueVillageNames(b.villages),
        // UAT RPT-01 — the most severe indicators here: each indicator's mean
        // severity across the published surveys of this place's needs.
        topIndicators: topIndicatorsFor(b.surveyIds, indicatorsBySurvey),
        centers: [...b.centers].sort(),
        // Distinct public survey links across every study at this place.
        // Deliberately not the same as publishedCount, which counts needs
        // that cleared human review — a study can be published with no
        // public link, and carry several links once it has one.
        publicSurveyCount: [...b.studyIds].reduce(
          (total, studyId) => total + (surveysByStudy.get(studyId) ?? 0),
          0,
        ),
      });
    }

    points.sort((a, b) => b.needCount - a.needCount);

    return {
      level,
      points,
      coverage: {
        needsTotal: matching.length,
        needsPlotted: plotted,
        needsWithoutLocation: matching.length - plotted,
        placesWithoutCoordinates,
      },
      available,
    };
  }

  /**
   * The rows behind one point's figures.
   *
   * Deliberately rebuilt from loadNeeds() and the same filter predicate as
   * getMap rather than from a query of its own: the panel's "2 Needs" and the
   * list that opens from it have to be the same two needs. A second query with
   * its own WHERE clause is exactly how those two drift apart — a merged
   * duplicate excluded from the map but present in the list, or a filter the
   * drill-down forgets to apply.
   *
   * The cost is loading the tenant's needs to answer a click on one point.
   * That is the same read the map itself just did, and correctness here is
   * worth more than a narrower query that can disagree with the picture.
   */
  async getPointItems(
    pointId: string,
    level: GeoLevel,
    kind: GeoItemKind,
    filters: GeoMapFilters = {},
  ): Promise<GeoPointItemsResponse> {
    const [places, needs] = await Promise.all([this.loadPlaces(level), this.loadNeeds()]);

    const place = places.find((p) => p.id === pointId);
    if (!place) {
      throw new NotFoundException({
        error: {
          code: 'GEO_POINT_NOT_FOUND',
          message: `No ${level} with id ${pointId}.`,
        },
      });
    }

    const here = needs.filter(
      (n) =>
        (!filters.sector || n.sector === filters.sector) &&
        (!filters.urgency || n.urgency === filters.urgency) &&
        (!filters.status || n.status === filters.status) &&
        // UAT RPT-01 — a clicked village narrows the point to its own needs.
        // Compared with the same key the panel used to list the village once,
        // so the free-text spelling the reader clicked matches every need
        // whose village is the same village spelled any other way.
        (!filters.village ||
          n.villages.some((v) => villageKey(v) === villageKey(filters.village!))) &&
        this.idsForLevel(n, level).includes(pointId) &&
        // `published` narrows the same set rather than selecting a different
        // one, matching how publishedCount is derived on the map point.
        (kind !== 'published' || n.isPublished),
    );

    const base = { pointId, pointName: place.name, level, kind };

    if (kind === 'publicSurveys') {
      // The links belong to the studies here, not to the needs, so this is a
      // second read rather than a reshaping of `here`.
      const studyIds = [...new Set(here.map((n) => n.studyId))];
      if (studyIds.length === 0) return { ...base, total: 0, surveys: [] };

      const titleByStudy = new Map(here.map((n) => [n.studyId, n.studyTitle]));
      const run = this.isCrossEntity()
        ? this.tenant.runAsSupervisor.bind(this.tenant)
        : this.tenant.runInOrgContext.bind(this.tenant);

      const links = await run((tx) =>
        tx.publicSurveyLink.findMany({
          where: { studyId: { in: studyIds } },
          select: {
            id: true,
            label: true,
            studyId: true,
            isActive: true,
            expiresAt: true,
            _count: { select: { responses: true } },
          },
          orderBy: { createdAt: 'desc' },
        }),
      );

      const surveys: GeoSurveyItem[] = links.map((l) => ({
        id: l.id,
        label: l.label,
        studyId: l.studyId,
        studyTitle: titleByStudy.get(l.studyId) ?? '',
        isActive: l.isActive,
        expiresAt: l.expiresAt ? l.expiresAt.toISOString() : null,
        responseCount: l._count.responses,
      }));

      return {
        ...base,
        total: surveys.length,
        surveys: surveys.slice(0, MAX_ITEMS_PER_POINT),
      };
    }

    if (kind === 'studies') {
      const byStudy = new Map<string, GeoStudyItem>();
      for (const n of here) {
        const existing = byStudy.get(n.studyId);
        if (existing) existing.needCount++;
        else
          byStudy.set(n.studyId, {
            id: n.studyId,
            title: n.studyTitle,
            // Scoped to this point, so the figure agrees with the panel
            // rather than reporting the study's total across the country.
            needCount: 1,
            orgName: n.orgName,
          });
      }
      const studies = [...byStudy.values()].sort(
        (a, b) => b.needCount - a.needCount || a.title.localeCompare(b.title),
      );
      return {
        ...base,
        total: studies.length,
        studies: studies.slice(0, MAX_ITEMS_PER_POINT),
      };
    }

    // Worst-scored first: a panel that opens on "low" when something critical
    // sits further down buries the one row a reader opened it for. Unscored
    // needs have no band and sort last.
    const rank = (b: PriorityBand | null) =>
      b === null ? PRIORITY_BANDS.length : PRIORITY_BANDS.indexOf(b);
    const items: GeoNeedItem[] = here
      .map((n) => ({
        id: n.id,
        title: n.title,
        status: n.status,
        urgency: n.urgency,
        domain: n.domain,
        band: n.band,
        studyId: n.studyId,
        studyTitle: n.studyTitle,
        orgName: n.orgName,
      }))
      .sort((a, b) => rank(a.band) - rank(b.band) || a.title.localeCompare(b.title));

    // UAT RPT-01 — on a village drill-down, carry the indicators the village's
    // needs were scored on, so clicking a village shows its needs AND its
    // indicators. Survey-wide (a survey covers a study, not one village),
    // gathered from the surveys behind these needs with the same helper the
    // map panel uses.
    let indicators: GeoMapIndicator[] | undefined;
    if (filters.village) {
      const surveyIds = [
        ...new Set(here.map((n) => n.publishedSurveyId).filter((id): id is string => !!id)),
      ];
      const bySurvey = await this.loadIndicatorResults(surveyIds);
      indicators = topIndicatorsFor(new Set(surveyIds), bySurvey);
    }

    return {
      ...base,
      total: items.length,
      needs: items.slice(0, MAX_ITEMS_PER_POINT),
      ...(indicators ? { indicators } : {}),
    };
  }

  private idsForLevel(need: MapNeed, level: GeoLevel): string[] {
    if (level === 'center') return need.centerIds;
    if (level === 'region') return need.regionIds;
    return need.governorateIds;
  }

  private isCrossEntity(): boolean {
    const role = getOrgStore()?.role;
    return role !== undefined && roleByKey(role)?.crossEntity === true;
  }

  /** Geography master is shared reference data, not org-scoped. */
  private async loadPlaces(level: GeoLevel): Promise<Place[]> {
    return this.tenant.runAsSupervisor(async (tx) => {
      if (level === 'region') {
        // Regions carry no coordinates of their own; a region is drawn at
        // the mean of its plottable governorates, which is closer to where
        // its people are than a geometric centre would be.
        const govs = await tx.governorate.findMany({
          where: { latitude: { not: null }, longitude: { not: null } },
          select: {
            regionId: true,
            latitude: true,
            longitude: true,
            region: { select: { id: true, name: true, code: true } },
          },
        });
        const byRegion = new Map<
          string,
          { sumLat: number; sumLng: number; n: number; name: string; code: string }
        >();
        for (const g of govs) {
          const r = byRegion.get(g.regionId) ?? {
            sumLat: 0,
            sumLng: 0,
            n: 0,
            name: g.region.name,
            code: String(g.region.code),
          };
          r.sumLat += Number(g.latitude);
          r.sumLng += Number(g.longitude);
          r.n++;
          byRegion.set(g.regionId, r);
        }
        return [...byRegion.entries()].map(([id, r]) => ({
          id,
          code: r.code,
          name: r.name,
          regionName: r.name,
          latitude: r.sumLat / r.n,
          longitude: r.sumLng / r.n,
          // A region is drawn at the mean of its governorates, which is a
          // summary point by construction, not a surveyed one.
          accuracyM: null,
          isApproximate: false,
        }));
      }

      if (level === 'center') {
        const rows = await tx.center.findMany({
          where: { latitude: { not: null }, longitude: { not: null } },
          select: {
            id: true,
            code: true,
            name: true,
            latitude: true,
            longitude: true,
            coordinateAccuracyM: true,
            coordinateSource: true,
            governorate: { select: { region: { select: { name: true } } } },
          },
        });
        return rows.map((c) => ({
          id: c.id,
          code: c.code,
          name: c.name,
          regionName: c.governorate.region.name,
          latitude: Number(c.latitude),
          longitude: Number(c.longitude),
          accuracyM: c.coordinateAccuracyM,
          isApproximate: c.coordinateSource === 'governorate-fallback',
        }));
      }

      const rows = await tx.governorate.findMany({
        where: { latitude: { not: null }, longitude: { not: null } },
        select: {
          id: true,
          code: true,
          name: true,
          latitude: true,
          longitude: true,
          coordinateAccuracyM: true,
          coordinateSource: true,
          region: { select: { name: true } },
        },
      });
      return rows.map((g) => ({
        id: g.id,
        code: g.code,
        name: g.name,
        regionName: g.region.name,
        latitude: Number(g.latitude),
        longitude: Number(g.longitude),
        accuracyM: g.coordinateAccuracyM,
        isApproximate: g.coordinateSource === 'governorate-fallback',
      }));
    });
  }

  private async countPlacesWithoutCoordinates(level: GeoLevel): Promise<number> {
    if (level === 'region') return 0;
    return this.tenant.runAsSupervisor((tx) =>
      level === 'center'
        ? tx.center.count({ where: { latitude: null } })
        : tx.governorate.count({ where: { latitude: null } }),
    );
  }

  /**
   * The configured domain list, which the sector filter offers in full.
   *
   * Reference data shared by every organisation, so it reads through the
   * supervisor role. Deactivated domains are left out: they are no longer
   * offered for classification, so offering them as a filter would invite a
   * search that can only ever return what is already there.
   */
  private async loadActiveDomains(): Promise<string[]> {
    const rows = await this.tenant.runAsSupervisor((tx) =>
      tx.domain.findMany({ where: { isActive: true }, select: { name: true } }),
    );
    return rows.map((d) => d.name);
  }

  /**
   * Centre id -> name, for naming the centres a need covers regardless of
   * which level the map is drawn at.
   *
   * Reference geography, not tenant data: centres are the same list for
   * every organisation, so this reads through the supervisor role like
   * loadPlaces does rather than the org-scoped connection.
   */
  private async loadCenterNames(): Promise<Map<string, string>> {
    const rows = await this.tenant.runAsSupervisor((tx) =>
      tx.center.findMany({ select: { id: true, name: true } }),
    );
    return new Map(rows.map((c) => [c.id, c.name]));
  }

  /**
   * Study id -> how many public survey links it has.
   *
   * Grouped once for the whole map instead of queried per point: a region
   * map has 13 points and a centre map over a thousand, and this is the same
   * single query either way.
   */
  private async countPublicSurveysByStudy(): Promise<Map<string, number>> {
    const run = this.isCrossEntity()
      ? this.tenant.runAsSupervisor.bind(this.tenant)
      : this.tenant.runInOrgContext.bind(this.tenant);

    const rows = await run((tx) =>
      tx.publicSurveyLink.groupBy({ by: ['studyId'], _count: { _all: true } }),
    );
    return new Map(rows.map((r) => [r.studyId, r._count._all]));
  }

  /**
   * Every need the caller may see, with just enough joined on to place,
   * filter and colour it.
   */
  /**
   * UAT RPT-01 — each published survey's indicator results (survey-wide
   * rollups, villageId ''), with the indicator's official Arabic name from
   * the question bank. Keyed by survey id.
   */
  private async loadIndicatorResults(
    surveyIds: string[],
  ): Promise<Map<string, Array<{ name: string; nameAr: string | null; severity: number }>>> {
    const bySurvey = new Map<string, Array<{ name: string; nameAr: string | null; severity: number }>>();
    if (surveyIds.length === 0) return bySurvey;
    const run = this.isCrossEntity()
      ? this.tenant.runAsSupervisor.bind(this.tenant)
      : this.tenant.runInOrgContext.bind(this.tenant);
    const [rows, names] = await Promise.all([
      run((tx) =>
        tx.scoreRollup.findMany({
          where: {
            surveyId: { in: surveyIds },
            rollupLevel: 'INDICATOR',
            villageId: '',
            severityScore: { not: null },
          },
          select: { surveyId: true, entityNameSnapshot: true, severityScore: true },
        }),
      ),
      this.tenant.runAsSupervisor((tx) =>
        tx.question.findMany({
          where: { indicator: { not: null }, indicatorAr: { not: null } },
          select: { indicator: true, indicatorAr: true },
          distinct: ['indicator'],
        }),
      ),
    ]);
    const arabic = new Map(names.map((q) => [q.indicator as string, q.indicatorAr as string]));
    for (const r of rows) {
      const list = bySurvey.get(r.surveyId) ?? [];
      list.push({
        name: r.entityNameSnapshot,
        nameAr: arabic.get(r.entityNameSnapshot) ?? null,
        severity: Number(r.severityScore),
      });
      bySurvey.set(r.surveyId, list);
    }
    return bySurvey;
  }

  private async loadNeeds(): Promise<MapNeed[]> {
    const run = this.isCrossEntity()
      ? this.tenant.runAsSupervisor.bind(this.tenant)
      : this.tenant.runInOrgContext.bind(this.tenant);

    const rows = await run(async (tx) =>
      tx.need.findMany({
        // A retired duplicate must not be counted twice on the map
        // (RIO-AI-004).
        // UAT NED-01: a soft-deleted need is gone from the map too.
        where: { mergedIntoNeedId: null, deletedAt: null },
        select: {
          id: true,
          title: true,
          status: true,
          urgency: true,
          studyId: true,
          domain: true,
          village: true,
          org: { select: { name: true } },
          study: { select: { targetSector: true, title: true } },
          needGovernorates: {
            select: { governorateId: true, governorate: { select: { regionId: true } } },
          },
          needCenters: { select: { centerId: true } },
          surveys: { where: { status: 'PUBLISHED' }, select: { id: true }, take: 1 },
          // Latest score decides the band; earlier ones are history.
          priorityScores: {
            select: { level: true, scoredAt: true },
            orderBy: { scoredAt: 'desc' },
            take: 1,
          },
          needInitiatives: {
            select: {
              initiative: { select: { id: true, name: true, status: true, domain: true } },
            },
          },
        },
      }),
    );

    return rows.map((n) => ({
      id: n.id,
      status: n.status,
      urgency: n.urgency,
      // The need's own domain, not Study.targetSector: a study rarely sets
      // that field, so filtering on it offered one option where the needs
      // themselves carry seven. This is also what `leadingDomain` reports,
      // so the filter and the panel now agree on what "sector" means.
      sector: n.domain ?? null,
      band: (n.priorityScores[0]?.level) ?? null,
      governorateIds: n.needGovernorates.map((g) => g.governorateId),
      centerIds: n.needCenters.map((c) => c.centerId),
      regionIds: [...new Set(n.needGovernorates.map((g) => g.governorate.regionId))],
      initiatives: n.needInitiatives.map((x) => x.initiative),
      studyId: n.studyId,
      orgName: n.org.name,
      domain: n.domain,
      villages: n.village,
      // "Published" here means the need cleared human review, which is the
      // sense the old regional panel used.
      isPublished: n.status === 'reviewer_approved',
      title: n.title,
      studyTitle: n.study.title,
      publishedSurveyId: n.surveys?.[0]?.id ?? null,
    }));
  }
}

/** UAT RPT-01 — the comparison key for a free-text village name: case,
 * surrounding and inner spacing, hyphens and underscores all ignored, so
 * "AL-JAFR", "al jafr" and "Al Jafr" collapse to one village. Used both to
 * list each village once and to match a clicked village back to its needs. */
function villageKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s\-_]+/g, '');
}

/** UAT RPT-01 — the place panel lists each village once. Names are typed in
 * by hand, so "AL-JAFR", "al jafr" and "Al Jafr" are the same village: they
 * are compared ignoring case, spaces and hyphens (see `villageKey`), and the
 * first spelling seen is the one shown. */
function uniqueVillageNames(names: Iterable<string>): string[] {
  const byKey = new Map<string, string>();
  for (const name of names) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    const key = villageKey(trimmed);
    if (!byKey.has(key)) byKey.set(key, trimmed);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

/** UAT RPT-01 — how many indicators a place panel lists. */
const MAX_INDICATORS_PER_POINT = 5;

function topIndicatorsFor(
  surveyIds: Set<string>,
  bySurvey: Map<string, Array<{ name: string; nameAr: string | null; severity: number }>>,
): GeoMapIndicator[] {
  const acc = new Map<string, { nameAr: string | null; sum: number; count: number; surveys: number }>();
  for (const sid of surveyIds) {
    for (const r of bySurvey.get(sid) ?? []) {
      const a = acc.get(r.name) ?? { nameAr: r.nameAr, sum: 0, count: 0, surveys: 0 };
      a.sum += r.severity;
      a.count += 1;
      a.surveys += 1;
      acc.set(r.name, a);
    }
  }
  return [...acc.entries()]
    .map(([name, a]) => ({
      name,
      nameAr: a.nameAr,
      severity: Math.round((a.sum / a.count) * 10) / 10,
      surveyCount: a.surveys,
    }))
    .sort((x, y) => y.severity - x.severity)
    .slice(0, MAX_INDICATORS_PER_POINT);
}
