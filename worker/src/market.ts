// Read-only market endpoints (Part A). The data is written once a week by the market-data-sync workflow
// (worker/scripts/market-sync); this file only reads from D1. No raw rows, no project or developer names.
//   GET /market/launches                     Dubai project activity (DLD) and Abu Dhabi year to date (ADREC)
//   GET /market/areas?period=2026-H1         Dubai year to date + top 8 areas by residential sales value
//   GET /market/areas?period=ytd             the same for the latest Dubai year to date (1 Jan to the last complete month
//                                            of the data, against the same months of the prior year); the body names it
//                                            (period 2026-YTD10, first_month 2026-01, last_month 2026-10)
//   GET /market/area/<area_en>?period=...    the same figures for one DLD area (area guide pages; also period=ytd)
//   GET /market/status                       last successful DLD and ADREC sync (the workflow's weekly gate reads it)
// Two views (owner decision 2026-12-15): by default the year to date and /market/launches are the WEBSITE's monthly
// copy (published on the 5th, publishMonthly below), so the site's figures change once a month. ?view=latest gives the
// newest figures (the sync writes them twice a day): the market-data snapshot for posts reads that view, plus
// ?period=mtd&view=latest (this month so far by area).
// Quota protection (Workers Free: D1 reads are capped per day): the sync precomputes every response body into
// market_cache in the same atomic import, so a request reads one row; live computation runs only when that row is
// missing. On top, a per-isolate memo answers repeated 200s for 10 minutes without touching D1.
import {
  areaBodies, areasBody, cacheKey, lastCompleteMonth, launchesAbuDhabi, launchesDubai, MTD_ALIAS, mtdBody, parsePeriod, priorPeriod,
  siteTargetMonth, totalsAsOf, YTD_ALIAS, ytdPeriod, ytdThrough,
  type AdrecPayload, type AreaSums, type MarketResult, type Period, type ProjectsPayload, type TotalsRow,
} from './market-core';
import { safeError } from './log';

export * from './market-core';

// ---- D1 reads -------------------------------------------------------------------------------------------------------

async function latestAsOf(db: D1Database): Promise<string | null> {
  const r = await db.prepare('SELECT as_of FROM market_sync_runs WHERE dld_written = 1 AND as_of IS NOT NULL ORDER BY started_at DESC LIMIT 1').first<{ as_of: string }>();
  return r?.as_of ?? null;
}

/**
 * While the newest DLD write is a backup run (dld_status 'written_backup', market-sync/backup.ts), the first month that
 * is not official data, so the site can credit Data Dubai (CC BY 4.0) for those months; null when the data is official.
 */
async function backupFrom(db: D1Database): Promise<string | null> {
  const r = await db.prepare(`SELECT (SELECT dld_status FROM market_sync_runs WHERE dld_written = 1 ORDER BY started_at DESC LIMIT 1) AS s,
    (SELECT substr(as_of, 1, 7) FROM market_sync_runs WHERE dld_status = 'written' AND as_of IS NOT NULL ORDER BY started_at DESC LIMIT 1) AS c`).first<{ s: string | null; c: string | null }>();
  return r?.s === 'written_backup' && r.c ? r.c : null;
}

/** Adds backup_from to a 200 body computed live while the backup is in use, when the body's months reach it. */
async function withBackup(db: D1Database, body: unknown): Promise<unknown> {
  if (!body || typeof body !== 'object') return body;
  const last = (body as { last_month?: unknown }).last_month;
  const from = await backupFrom(db);
  return from && typeof last === 'string' && last >= from ? { ...(body as object), backup_from: from } : body;
}

async function areaSums(db: D1Database, p: Period, area?: string): Promise<AreaSums[]> {
  const sql = `SELECT area_en, SUM(res_sales_value) AS value, SUM(res_sales_count) AS count, SUM(res_offplan_count) AS offplan
    FROM dld_area_month WHERE month >= ?1 AND month <= ?2 ${area === undefined ? '' : 'AND area_en = ?3'} GROUP BY area_en`;
  const stmt = area === undefined ? db.prepare(sql).bind(p.firstMonth, p.lastMonth) : db.prepare(sql).bind(p.firstMonth, p.lastMonth, area);
  return ((await stmt.all<AreaSums>()).results ?? []).map((r) => ({ area_en: r.area_en, value: Number(r.value), count: Number(r.count), offplan: Number(r.offplan) }));
}

/** Live /market/areas: 400 on a malformed period, 404 when the period is not complete in the data (or no data). */
async function liveAreas(db: D1Database, p: Period): Promise<MarketResult> {
  const asOf = await latestAsOf(db);
  if (!asOf || asOf < p.endDate) return { status: 404, body: { ok: false, error: 'period_not_available' } };
  const to = totalsAsOf(p, asOf);
  const totals = (await db.prepare('SELECT month, trans_group, value FROM dld_month_totals WHERE month >= ?1 AND month <= ?2')
    .bind(`${to.slice(0, 4)}-01`, to.slice(0, 7)).all<TotalsRow>()).results ?? [];
  const body = areasBody(p, await areaSums(db, p), await areaSums(db, priorPeriod(p)), totals.map((r) => ({ ...r, value: Number(r.value) })), asOf);
  return body ? { status: 200, body: await withBackup(db, body) } : { status: 404, body: { ok: false, error: 'period_not_available' } };
}

/** Live /market/area/<area_en>: the same fields for one area, ranked against every area in the period. */
async function liveArea(db: D1Database, areaEn: string, p: Period): Promise<MarketResult> {
  const asOf = await latestAsOf(db);
  if (!asOf || asOf < p.endDate) return { status: 404, body: { ok: false, error: 'period_not_available' } };
  const body = areaBodies(p, await areaSums(db, p), await areaSums(db, priorPeriod(p), areaEn), asOf).get(areaEn);
  return body ? { status: 200, body: await withBackup(db, body) } : { status: 404, body: { ok: false, error: 'not_found' } };
}

// ---- market_cache (migration 0005) ------------------------------------------------------------------------------------

/** The cached body for a key, or null when the row (or, before migration 0005, the table) is missing. */
async function cached(db: D1Database, key: string): Promise<string | null> {
  try {
    const r = await db.prepare('SELECT body FROM market_cache WHERE key = ?1').bind(key).first<{ body: string }>();
    return r?.body ?? null;
  } catch {
    return null;
  }
}

type Served = { status: number; body: unknown } | { status: 200; text: string };

/** The latest Dubai year to date in the data, or null when nothing has been synced. */
async function latestYtd(db: D1Database): Promise<Period | null> {
  const asOf = await latestAsOf(db);
  return asOf ? ytdPeriod(asOf) : null;
}

export async function marketAreas(db: D1Database, periodId: string | null, latest = false): Promise<Served> {
  if (periodId === MTD_ALIAS) return latest ? liveMtd(db) : { status: 404, body: { ok: false, error: 'latest_view_only' } };
  if (periodId === YTD_ALIAS) {
    if (!latest) {
      const site = await cached(db, cacheKey.site.areas);
      if (site !== null) return { status: 200, text: site };
    }
    const hit = await cached(db, cacheKey.areas(YTD_ALIAS));
    if (hit !== null) return { status: 200, text: hit };
    const p = await latestYtd(db);
    return p ? liveAreas(db, p) : { status: 404, body: { ok: false, error: 'period_not_available' } };
  }
  const p = parsePeriod(periodId);
  if (!p) return { status: 400, body: { ok: false, error: 'invalid_period' } };
  const hit = await cached(db, cacheKey.areas(p.id));
  return hit !== null ? { status: 200, text: hit } : liveAreas(db, p);
}

export async function marketArea(db: D1Database, areaEn: string, periodId: string | null, latest = false): Promise<Served> {
  if (periodId === YTD_ALIAS) {
    if (!areaEn || areaEn.length > 120) return { status: 404, body: { ok: false, error: 'not_found' } };
    if (!latest) {
      const site = await cached(db, cacheKey.site.area(areaEn));
      if (site !== null) return { status: 200, text: site };
      // Published this month without this area: no sales in the website's period.
      if ((await cached(db, cacheKey.site.areas)) !== null) return { status: 404, body: { ok: false, error: 'not_found' } };
    }
    const hit = await cached(db, cacheKey.area(YTD_ALIAS, areaEn));
    if (hit !== null) return { status: 200, text: hit };
    if ((await cached(db, cacheKey.areas(YTD_ALIAS))) !== null) return { status: 404, body: { ok: false, error: 'not_found' } };
    const p = await latestYtd(db);
    return p ? liveArea(db, areaEn, p) : { status: 404, body: { ok: false, error: 'period_not_available' } };
  }
  const p = parsePeriod(periodId);
  if (!p) return { status: 400, body: { ok: false, error: 'invalid_period' } };
  if (!areaEn || areaEn.length > 120) return { status: 404, body: { ok: false, error: 'not_found' } };
  const hit = await cached(db, cacheKey.area(p.id, areaEn));
  if (hit !== null) return { status: 200, text: hit };
  // The sync caches every area with sales in every complete period: when the period is cached and the area is not,
  // the area has no sales there. Only an uncached period (before the first sync after migration 0005) goes live.
  if ((await cached(db, cacheKey.areas(p.id))) !== null) return { status: 404, body: { ok: false, error: 'not_found' } };
  return liveArea(db, areaEn, p);
}

async function latestStat<T>(db: D1Database, source: 'dld_projects' | 'adrec_ytd'): Promise<{ payload: T; as_of: string } | null> {
  const r = await db.prepare('SELECT payload_json, as_of FROM market_stats WHERE source = ?1 ORDER BY fetched_at DESC LIMIT 1').bind(source).first<{ payload_json: string; as_of: string }>();
  if (!r) return null;
  try { return { payload: JSON.parse(r.payload_json) as T, as_of: r.as_of }; } catch { return null; }
}

/** The newest ADREC figures of `year` or an earlier year: the January update shows December, never days of the new year. */
async function adrecThroughYear(db: D1Database, year: number): Promise<{ payload: AdrecPayload; as_of: string } | null> {
  const r = await db.prepare("SELECT payload_json, as_of FROM market_stats WHERE source = 'adrec_ytd' AND json_extract(payload_json, '$.year') <= ?1 ORDER BY fetched_at DESC LIMIT 1")
    .bind(year).first<{ payload_json: string; as_of: string }>();
  if (!r) return null;
  try { return { payload: JSON.parse(r.payload_json) as AdrecPayload, as_of: r.as_of }; } catch { return null; }
}

export async function marketLaunches(db: D1Database, latest = false): Promise<Served> {
  if (!latest) {
    const site = await cached(db, cacheKey.site.launches);
    if (site !== null) return { status: 200, text: site };
  }
  const hit = await cached(db, cacheKey.launches);
  if (hit !== null) return { status: 200, text: hit };
  const [d, a] = await Promise.all([latestStat<ProjectsPayload>(db, 'dld_projects'), latestStat<AdrecPayload>(db, 'adrec_ytd')]);
  return { status: 200, body: { dubai: launchesDubai(d), abu_dhabi: launchesAbuDhabi(a) } };
}

/** ?period=mtd&view=latest: the month of as_of so far, by area (posts only; the website never shows a part month). */
async function liveMtd(db: D1Database): Promise<MarketResult> {
  const asOf = await latestAsOf(db);
  if (!asOf) return { status: 404, body: { ok: false, error: 'period_not_available' } };
  const m = asOf.slice(0, 7);
  const body = mtdBody(asOf, await areaSums(db, { id: `${m}-MTD`, firstMonth: m, lastMonth: m, endDate: asOf }));
  if (!body) return { status: 404, body: { ok: false, error: 'period_not_available' } };
  const from = await backupFrom(db);
  return { status: 200, body: from && m >= from ? { ...(body as object), backup_from: from } : body };
}

export type PublishResult =
  | { status: 'current' | 'published'; month: string }
  | { status: 'waiting'; month: string; detail: string };

/**
 * The website's monthly update (owner decision 2026-12-15), run by the Worker's 30-minute cron. From the 5th 09:00 Dubai
 * the website must show the year to date through the previous month. When it does not yet, and the data covers that
 * whole month (as_of on or after its last day), this freezes the year to date, every area's year to date and
 * /market/launches into market_cache site:* keys in one atomic batch; they stay unchanged until next month. A month that
 * is not complete is never published: it waits (the monitor alerts) and is retried every 30 minutes.
 * Abu Dhabi shows ADREC's newest figures of the published month's year (in January: the full year before).
 * Dubai totals stop at the month's last day too, so nothing on the website moves inside a month.
 */
export async function publishMonthly(db: D1Database, now: Date): Promise<PublishResult> {
  const target = siteTargetMonth(now);
  const current = await cached(db, cacheKey.site.month);
  if (current !== null && current >= target) return { status: 'current', month: current };
  const asOf = await latestAsOf(db);
  if (!asOf || lastCompleteMonth(asOf) < target) {
    return { status: 'waiting', month: target, detail: `the data runs to ${asOf ?? 'nothing yet'}, so ${target} is not complete` };
  }
  const p = ytdThrough(target);
  const [cur, prior, totals, from, launches, adrec] = await Promise.all([
    areaSums(db, p), areaSums(db, priorPeriod(p)),
    db.prepare('SELECT month, trans_group, value FROM dld_month_totals WHERE month >= ?1 AND month <= ?2').bind(p.firstMonth, p.lastMonth).all<TotalsRow>(),
    backupFrom(db), marketLaunches(db, true), adrecThroughYear(db, Number(target.slice(0, 4))),
  ]);
  const rows = (totals.results ?? []).map((r) => ({ ...r, value: Number(r.value) }));
  const credit = (b: unknown) => (from && p.lastMonth >= from ? { ...(b as object), backup_from: from } : b);
  const areas = areasBody(p, cur, prior, rows, p.endDate);
  if (!areas) return { status: 'waiting', month: target, detail: `no Dubai sales recorded for ${p.id}` };
  const entries: [string, string][] = [[cacheKey.site.areas, JSON.stringify(credit(areas))]];
  for (const [area, b] of areaBodies(p, cur, prior, p.endDate)) entries.push([cacheKey.site.area(area), JSON.stringify(credit(b))]);
  if (launches.status === 200) {
    const body = ('text' in launches ? JSON.parse(launches.text) : launches.body) as object;
    entries.push([cacheKey.site.launches, JSON.stringify({ ...body, abu_dhabi: launchesAbuDhabi(adrec) })]);
  }
  entries.push([cacheKey.site.month, target]); // last: the marker of a complete publish
  const iso = now.toISOString();
  // D1: at most 100 bound parameters per statement, so 30 rows (90 parameters) per INSERT; one atomic batch.
  const stmts = [db.prepare("DELETE FROM market_cache WHERE key LIKE 'site:%'")];
  for (let i = 0; i < entries.length; i += 30) {
    const c = entries.slice(i, i + 30);
    stmts.push(db.prepare(`INSERT INTO market_cache (key, body, computed_at) VALUES ${c.map((_, j) => `(?${j * 3 + 1}, ?${j * 3 + 2}, ?${j * 3 + 3})`).join(', ')}`)
      .bind(...c.flatMap(([k, b]) => [k, b, iso])));
  }
  await db.batch(stmts);
  clearMarketMemo();
  return { status: 'published', month: target };
}

/**
 * Last successful DLD write and last successful ADREC read, as ISO instants; null if never. Nothing else, so the gate's
 * strict two-key check holds. ?v=2 adds dld_source ('official' or 'backup', null if never): the sync reads it to know the
 * deployed Worker marks backup figures before it writes any, and dld_quota_hit_at (see below) for the gate.
 */
export const DLD_QUOTA_MARKER = "the API key's request quota is used up";

export async function marketStatus(db: D1Database, v2 = false): Promise<MarketResult> {
  const t = async (where: string) =>
    (await db.prepare(`SELECT MAX(finished_at) AS t FROM market_sync_runs WHERE ${where}`).first<{ t: string | null }>())?.t ?? null;
  const body: Record<string, string | null> = { dld_synced_at: await t('dld_written = 1'), adrec_synced_at: await t('adrec_ok = 1') };
  if (v2) {
    const r = await db.prepare('SELECT dld_status FROM market_sync_runs WHERE dld_written = 1 ORDER BY started_at DESC LIMIT 1').first<{ dld_status: string | null }>();
    body.dld_source = r ? (r.dld_status === 'written_backup' ? 'backup' : 'official') : null;
    // When Data.Dubai last refused the API key for its used-up quota (sync.ts writes DLD_QUOTA_MARKER into the run's
    // error), unless an official write came after it; null otherwise. The gate skips the UAE PC while this is recent.
    const q = await db.prepare(
      `SELECT MAX(started_at) AS t FROM market_sync_runs WHERE instr(error, ?1) > 0
         AND started_at > COALESCE((SELECT MAX(started_at) FROM market_sync_runs WHERE dld_status = 'written'), '')`,
    ).bind(DLD_QUOTA_MARKER).first<{ t: string | null }>();
    body.dld_quota_hit_at = q?.t ?? null;
    body.site_month = await cached(db, cacheKey.site.month); // the month the website shows (null before the first publish)
  }
  return { status: 200, body };
}

// ---- Per-isolate memo ------------------------------------------------------------------------------------------------
// 200 responses only, 10 minutes, at most 500 keys (oldest evicted first). Keys are built from validated input only.
const MEMO_TTL_MS = 10 * 60 * 1000;
const MEMO_MAX = 500;
const memo = new Map<string, { text: string; until: number }>();

function memoGet(key: string, now: number): string | null {
  const m = memo.get(key);
  if (!m) return null;
  if (m.until > now) return m.text;
  memo.delete(key);
  return null;
}

function memoSet(key: string, text: string, now: number) {
  memo.delete(key);
  while (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value!);
  memo.set(key, { text, until: now + MEMO_TTL_MS });
}

/** Tests only: start from an empty memo. */
export function clearMarketMemo() {
  memo.clear();
}

/** The memo key for a request, or null when the input does not validate (those requests are never memoised). */
function memoKey(pathname: string, period: string | null, area: string | null, latest: boolean): string | null {
  const v = latest ? 'latest|' : 'site|';
  if (pathname === '/market/launches') return v + cacheKey.launches;
  const id = period === YTD_ALIAS || period === MTD_ALIAS ? period : parsePeriod(period)?.id;
  if (!id) return null;
  if (pathname === '/market/areas') return v + cacheKey.areas(id);
  if (area !== null && area !== '' && area.length <= 120) return v + cacheKey.area(id, area);
  return null;
}

/** Routes /market/*. Returns null for any other path. GET (and OPTIONS) only; read-only, publicly cacheable for an hour. */
export async function handleMarket(req: Request, url: URL, db: D1Database, corsOrigin: string | undefined, monitorAt: () => Promise<string | null> = async () => null): Promise<Response | null> {
  if (!url.pathname.startsWith('/market/')) return null;
  const isStatus = url.pathname === '/market/status';
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'cache-control': isStatus ? 'public, max-age=300' : 'public, max-age=3600', vary: 'origin' };
  if (corsOrigin) headers['access-control-allow-origin'] = corsOrigin;
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsOrigin ? { 'access-control-allow-origin': corsOrigin, 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400', vary: 'origin' } : {} });
  }
  if (req.method !== 'GET') return new Response(JSON.stringify({ ok: false }), { status: 405, headers: { ...headers, 'cache-control': 'no-store' } });
  const period = url.searchParams.get('period');
  let area: string | null = null;
  if (url.pathname.startsWith('/market/area/')) {
    try { area = decodeURIComponent(url.pathname.slice('/market/area/'.length)); } catch { area = ''; }
  }
  const latest = url.searchParams.get('view') === 'latest';
  const key = isStatus ? null : memoKey(url.pathname, period, area, latest);
  const now = Date.now();
  const hit = key === null ? null : memoGet(key, now);
  if (hit !== null) return new Response(hit, { status: 200, headers });
  let out: Served;
  try {
    if (isStatus) {
      const v2 = url.searchParams.get('v') === '2';
      out = await marketStatus(db, v2);
      // ?v=2 also says when the health monitor last finished a run (src/monitor.ts), for GitHub's uptime check.
      if (v2) out = { status: out.status, body: { ...(out.body as object), monitor_at: await monitorAt() } };
    }
    else if (url.pathname === '/market/launches') out = await marketLaunches(db, latest);
    else if (url.pathname === '/market/areas') out = await marketAreas(db, period, latest);
    else if (area !== null) out = await marketArea(db, area, period, latest);
    else out = { status: 404, body: { ok: false } };
  } catch (e) {
    // Tables not migrated yet, or D1 unavailable (including the Free plan's daily read limit): nothing to show, and
    // nothing any cache may keep. Never a stack trace.
    console.error('market: read failed', safeError(e));
    const body = url.pathname === '/market/launches' ? { dubai: null, abu_dhabi: null }
      : isStatus ? { dld_synced_at: null, adrec_synced_at: null }
      : { ok: false, error: 'unavailable' };
    return new Response(JSON.stringify(body), { status: url.pathname === '/market/launches' || isStatus ? 200 : 404, headers: { ...headers, 'cache-control': 'no-store' } });
  }
  const text = 'text' in out ? out.text : JSON.stringify(out.body);
  if (out.status === 200 && key !== null) memoSet(key, text, now);
  return new Response(text, { status: out.status, headers: out.status === 200 || isStatus ? headers : { ...headers, 'cache-control': 'public, max-age=300' } });
}
