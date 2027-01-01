// Builds the one SQL file the workflow applies with "wrangler d1 execute ck-leads --remote --file market-sync.sql".
// A remote --file import is atomic (D1 returns to its original state if it does not complete), so the DLD tables are
// replaced in one transaction. The sanity guard that needs history (rows_total against the previous run) is evaluated
// inside the SQL itself: the run row records whether it passed, and every DLD statement is conditional on that row.
// Every /market/* response body is precomputed here into market_cache (migration 0005), in the same import as the data,
// with the same functions the Worker uses live (src/market-core.ts), so a request reads one row.
import { DLD_SINCE, type AdrecYtd, type AreaMonth, type MonthTotal, type ProjectsStats } from './dld.ts';
import { areaBodies, areasBody, cacheKey, completePeriods, launchesAbuDhabi, launchesDubai, priorPeriod, YTD_ALIAS, ytdPeriod, type AreaSums, type Period } from '../../src/market-core.ts';

export interface BuildInput {
  runId: string;
  startedAt: string;
  finishedAt: string;
  /** DLD transactions aggregated and passed the bad-row check; null when the DLD part failed before writing. */
  dld: { rowsTotal: number; rowsBad: number; asOf: string; areaMonths: AreaMonth[]; monthTotals: MonthTotal[]; backup?: { firstMonth: string } } | null;
  /** Counts for rows_total / rows_bad even when the DLD part failed (0 when nothing was read). */
  rowsTotal: number;
  rowsBad: number;
  projects: ProjectsStats | null;
  adrec: AdrecYtd | null;
  /** Failures found on the runner (download, parsing, bad rows, ADREC, projects). Empty when none. */
  errors: string[];
  /** Recorded in the run's error column but not failures (the official DLD failure when the backup was written). */
  notes?: string[];
  /** The UAE runner did not run this week yet (PC offline, job cancelled or skipped): recorded, not a failure. */
  dldWaiting?: boolean;
  uuid: () => string;
}

export const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const n = (x: number) => (Number.isFinite(x) ? String(Math.round(x * 100) / 100) : '0');
/** The newest stored ADREC reading: its year, its total, its payload. */
const lastAdrec = (expr: string) => `(SELECT ${expr} FROM market_stats WHERE source = 'adrec_ytd' ORDER BY fetched_at DESC LIMIT 1)`;
/** A year to date below this share of the last stored total has restarted; at or above it, it is the same year's. */
export const ADREC_RESTART_RATIO = 0.5;
/** With nothing stored to compare with, a reading is trusted from this month on (before it, it may be last year's). */
export const ADREC_FIRST_TRUSTED_MONTH = 4;
/** The Dubai day of the read, in the reading's own year: the 02:07 Dubai run is still the day before in UTC. */
const adrecDay = (a: AdrecYtd, finishedAt: string) => {
  const day = new Date(Date.parse(finishedAt) + 4 * 3600_000).toISOString().slice(0, 10);
  return day.slice(0, 4) === String(a.year) ? day : `${a.year}-12-31`; // a run that crosses midnight on 31 December
};
/**
 * 1 when the reading surely belongs to the run's year, else 0. The feed names neither a year nor a date, so the last
 * stored reading decides, in SQL: in the same year the total may move (revisions included) but not collapse (the feed
 * restarted before midnight); in a new year it must have restarted. Anything else (last year's total still shown in
 * January, unchanged, revised up or down) is not stored under any year or date: the last good reading stays, the run
 * says so, and adrec_ok = 0 makes the health monitor alert after 8 days.
 */
function adrecAccepted(a: AdrecYtd, runDate: string): string {
  const year = lastAdrec("json_extract(payload_json, '$.year')");
  const half = `${ADREC_RESTART_RATIO} * ${lastAdrec("json_extract(payload_json, '$.transaction_value_aed')")}`;
  const first = Number(runDate.slice(5, 7)) >= ADREC_FIRST_TRUSTED_MONTH ? 1 : 0;
  return `(CASE WHEN ${year} IS NULL THEN ${first} WHEN ${year} = ${a.year} THEN ${a.transaction_value_aed} >= ${half} WHEN ${year} < ${a.year} THEN ${a.transaction_value_aed} < ${half} ELSE 0 END)`;
}
export const ADREC_HELD_NOTE = "adrec: the figures cannot be this year's (not stored; Abu Dhabi kept from the last good read)";
const CHUNK = 200;
// Cached bodies are a few hundred bytes each: 100 per statement stays well under D1's 100 KB statement limit.
const CACHE_CHUNK = 100;
export const GUARD_RATIO = 0.9;
/**
 * Since 2026-12-08 the DLD transactions come from Data.Dubai's API and only rows from DLD_SINCE (2025-01-01) are read
 * (the API is too slow to page all 1.8 million rows), so rows_total counts those rows only. The 90% guard compares a run
 * only with earlier runs on the same footing: runs that started at or after this time.
 */
export const GUARD_BASELINE_FROM = '2026-12-08T14:30:00.000Z';
/**
 * Backup (backup.ts): the first month that is not official, i.e. the month of the newest official write's as_of. Backup
 * rows replace D1 rows from this month on (the months read only); every
 * earlier month stays official. Official runs are dld_status 'written', backup runs 'written_backup', so this never moves forward on a backup run.
 */
export const OFFICIAL_CUTOFF = "(SELECT substr(as_of, 1, 7) FROM market_sync_runs WHERE dld_status = 'written' AND as_of IS NOT NULL ORDER BY started_at DESC LIMIT 1)";

/** A YYYY-MM SQL expression as a running month number. */
const monthNo = (m: string) => `CAST(substr(${m}, 1, 4) AS INTEGER) * 12 + CAST(substr(${m}, 6, 2) AS INTEGER)`;

function chunks<T>(a: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += size) out.push(a.slice(i, i + size));
  return out;
}

// The stored values, rounded exactly as the INSERTs below round them, so a cached body equals the live one.
const r2 = (x: number) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : 0);

function sumsFor(rows: AreaMonth[], p: Period): AreaSums[] {
  const by = new Map<string, AreaSums>();
  for (const r of rows) {
    if (r.month < p.firstMonth || r.month > p.lastMonth) continue;
    const a = by.get(r.area_en) ?? { area_en: r.area_en, value: 0, count: 0, offplan: 0 };
    a.value += r2(r.res_sales_value);
    a.count += r.res_sales_count;
    a.offplan += r.res_offplan_count;
    by.set(r.area_en, a);
  }
  return [...by.values()];
}

/**
 * [key, body] for /market/areas and /market/area/<area_en> in every period complete in this run's data, plus the
 * latest Dubai year to date under the "ytd" keys (its body names the explicit period, e.g. 2026-YTD10). The year to date
 * is cached only when its prior-year months are inside the data too, so a change is never computed against missing months.
 */
export function cacheRows(d: { asOf: string; areaMonths: AreaMonth[]; monthTotals: MonthTotal[] }): [string, string][] {
  const out: [string, string][] = [];
  const totals = d.monthTotals.map((t) => ({ month: t.month, trans_group: t.trans_group, value: r2(t.value) }));
  const since = DLD_SINCE.slice(0, 7);
  const add = (key: string, p: Period) => {
    const prior = priorPeriod(p);
    const current = sumsFor(d.areaMonths, p);
    const priorSums = sumsFor(d.areaMonths, prior);
    const body = areasBody(p, current, priorSums, totals, d.asOf);
    if (!body) return;
    out.push([cacheKey.areas(key), JSON.stringify(body)]);
    for (const [area, b] of areaBodies(p, current, priorSums, d.asOf)) out.push([cacheKey.area(key, area), JSON.stringify(b)]);
  };
  for (const p of completePeriods(since, d.asOf)) add(p.id, p);
  const ytd = ytdPeriod(d.asOf);
  if (priorPeriod(ytd).firstMonth >= since) add(YTD_ALIAS, ytd);
  return out;
}

export function buildSql(x: BuildInput): string {
  const id = q(x.runId);
  const written = `(SELECT dld_written FROM market_sync_runs WHERE run_id = ${id}) = 1`;
  const jsError = [...x.errors, ...(x.notes ?? [])].join('; ').slice(0, 900);
  const backup = x.dld?.backup ?? null;
  const sanity = backup
    ? `backup: the stored DLD data has a gap before ${backup.firstMonth}, the first month the backup read`
    : `dld_transactions: rows_total ${x.rowsTotal} is below ${GUARD_RATIO * 100}% of the previous run`;
  // pass = 1 when the DLD aggregates exist and rows_total >= 90% of the last official run since GUARD_BASELINE_FROM (or
  // there is none). A backup run instead needs no gap before its first month: the newest write of either kind reaches
  // that month (so every month before it was last written after it ended), and each month from the official cutoff to it
  // is stored. Official data may therefore end any time ago, as long as the backup itself was not away for 3 months.
  const pass = !x.dld
    ? '0'
    : backup
      ? `(SELECT CASE WHEN c IS NULL THEN 0 WHEN c >= ${q(backup.firstMonth)} THEN 1
  WHEN newest >= ${q(backup.firstMonth)} AND (SELECT COUNT(DISTINCT month) FROM dld_month_totals WHERE trans_group = 'Sales' AND month >= c AND month < ${q(backup.firstMonth)})
    = (${monthNo(q(backup.firstMonth))}) - (${monthNo('c')}) THEN 1 ELSE 0 END
  FROM (SELECT ${OFFICIAL_CUTOFF} AS c, (SELECT substr(as_of, 1, 7) FROM market_sync_runs WHERE dld_written = 1 AND as_of IS NOT NULL ORDER BY started_at DESC LIMIT 1) AS newest))`
      : `(SELECT CASE WHEN prev IS NULL OR ${x.dld.rowsTotal} >= ${GUARD_RATIO} * prev THEN 1 ELSE 0 END FROM (SELECT (SELECT rows_total FROM market_sync_runs WHERE dld_written = 1 AND dld_status = 'written' AND started_at >= ${q(GUARD_BASELINE_FROM)} ORDER BY started_at DESC LIMIT 1) AS prev))`;
  // ok: no failure recorded. A week waiting for the UAE runner is not a failure (no email for an offline PC).
  const okExpr = x.errors.length ? '0' : x.dld ? 'g.pass' : x.dldWaiting ? '1' : '0';
  const statusExpr = x.dld ? `CASE WHEN g.pass = 1 THEN ${backup ? "'written_backup'" : "'written'"} ELSE 'guard_failed' END` : x.dldWaiting ? "'waiting_for_runner'" : "'failed'";
  const errExpr = x.dld
    ? `CASE WHEN g.pass = 1 THEN ${jsError ? q(jsError) : 'NULL'} ELSE ${q([jsError, sanity].filter(Boolean).join('; '))} END`
    : jsError ? q(jsError) : x.dldWaiting ? 'NULL' : q('dld_transactions: not read');
  // Backup rows go only into the months read, from the official cutoff on; older backup months stay as they are.
  const from = backup ? `MAX(${OFFICIAL_CUTOFF}, ${q(backup.firstMonth)})` : '';
  const months = backup ? ` AND month >= ${from}` : '';
  const monthCol = backup ? ` AND column2 >= ${from}` : ''; // dld_area_month VALUES: column2 = month
  const totalsMonthCol = backup ? ` AND column1 >= ${from}` : ''; // dld_month_totals VALUES: column1 = month
  const out: string[] = [
    `-- market-data-sync run ${x.runId}. Generated; applied once with wrangler d1 execute --remote --file.`,
    `INSERT INTO market_sync_runs (run_id, started_at, finished_at, ok, rows_total, rows_bad, as_of, error, dld_written, dld_status, adrec_ok)
SELECT ${id}, ${q(x.startedAt)}, ${q(x.finishedAt)}, ${okExpr}, ${x.rowsTotal}, ${x.rowsBad}, ${x.dld ? q(x.dld.asOf) : 'NULL'}, ${errExpr}, g.pass, ${statusExpr}, ${x.adrec ? adrecAccepted(x.adrec, adrecDay(x.adrec, x.finishedAt)) : 0}
FROM (SELECT ${pass} AS pass) AS g;`,
  ];
  if (x.dld) {
    out.push(`DELETE FROM dld_area_month WHERE ${written}${months};`);
    for (const c of chunks(x.dld.areaMonths)) {
      out.push(`INSERT INTO dld_area_month (area_en, month, res_sales_value, res_sales_count, res_offplan_count)
SELECT column1, column2, column3, column4, column5 FROM (VALUES ${c.map((r) => `(${q(r.area_en)}, ${q(r.month)}, ${n(r.res_sales_value)}, ${r.res_sales_count}, ${r.res_offplan_count})`).join(', ')})
WHERE ${written}${monthCol};`);
    }
    out.push(`DELETE FROM dld_month_totals WHERE ${written}${months};`);
    for (const c of chunks(x.dld.monthTotals)) {
      out.push(`INSERT INTO dld_month_totals (month, trans_group, value, count)
SELECT column1, column2, column3, column4 FROM (VALUES ${c.map((r) => `(${q(r.month)}, ${q(r.trans_group)}, ${n(r.value)}, ${r.count})`).join(', ')})
WHERE ${written}${totalsMonthCol};`);
    }
  }
  if (x.dld) {
    // Replaced only together with the data (the same sanity guard): otherwise the old bodies still match the old data.
    out.push(`DELETE FROM market_cache WHERE (key LIKE 'areas:%' OR key LIKE 'area:%') AND ${written};`);
    // A backup run holds only its own months, so it cannot precompute the bodies: the Worker computes them live from
    // D1 (official months plus backup months) until the next official run caches them again.
    if (!backup) for (const c of chunks(cacheRows(x.dld), CACHE_CHUNK)) {
      out.push(`INSERT INTO market_cache (key, body, computed_at)
SELECT column1, column2, column3 FROM (VALUES ${c.map(([k, b]) => `(${q(k)}, ${q(b)}, ${q(x.finishedAt)})`).join(', ')})
WHERE ${written};`);
    }
  }
  if (x.projects) {
    out.push(`INSERT INTO market_stats (id, source, payload_json, as_of, fetched_at) VALUES (${q(x.uuid())}, 'dld_projects', ${q(JSON.stringify(x.projects))}, ${q(x.projects.as_of)}, ${q(x.finishedAt)});`);
  }
  const adrecOk = `(SELECT adrec_ok FROM market_sync_runs WHERE run_id = ${id}) = 1`;
  if (x.adrec) {
    // Stored only when the run accepted them (adrecAccepted) and they differ from the last stored ones; as_of is the run's Dubai date.
    const payload = q(JSON.stringify(x.adrec));
    out.push(`INSERT INTO market_stats (id, source, payload_json, as_of, fetched_at)
SELECT ${q(x.uuid())}, 'adrec_ytd', ${payload}, ${q(adrecDay(x.adrec, x.finishedAt))}, ${q(x.finishedAt)}
WHERE ${adrecOk} AND COALESCE(${lastAdrec('payload_json')}, '') <> ${payload};`);
    out.push(`UPDATE market_sync_runs SET error = CASE WHEN error IS NULL THEN '' ELSE error || '; ' END || ${q(ADREC_HELD_NOTE)} WHERE run_id = ${id} AND adrec_ok = 0;`);
  }
  // /market/launches. Only when this run read both sources; otherwise the row is removed and the Worker computes the
  // body live from the latest stored figures. ADREC figures are stored only when they change, so their as_of is read
  // from the stored row (it may predate this run).
  out.push(`DELETE FROM market_cache WHERE key = ${q(cacheKey.launches)};`);
  if (x.projects && x.adrec) {
    const abuDhabi = launchesAbuDhabi({ payload: x.adrec, as_of: '' });
    const body = q(JSON.stringify({ dubai: launchesDubai({ payload: x.projects, as_of: x.projects.as_of }), abu_dhabi: abuDhabi }));
    const expr = abuDhabi ? `json_set(${body}, '$.abu_dhabi.as_of', ${lastAdrec('as_of')})` : body;
    out.push(`INSERT INTO market_cache (key, body, computed_at) SELECT ${q(cacheKey.launches)}, ${expr}, ${q(x.finishedAt)} WHERE ${adrecOk};`);
  }
  // Failure record in the existing events table, only when this run is not ok.
  out.push(`INSERT INTO events (id, created_at, type, lead_id, detail)
SELECT ${q(x.uuid())}, ${q(x.finishedAt)}, 'market_sync_failed', NULL, error FROM market_sync_runs WHERE run_id = ${id} AND ok = 0;`);
  return out.join('\n') + '\n';
}

/** The workflow's last D1 step: violates market_sync_checks' CHECK (ok = 1), failing the job, unless this run is ok. */
export function checkSql(runId: string, now: string): string {
  return `INSERT INTO market_sync_checks (run_id, ok, checked_at) VALUES (${q(runId)}, COALESCE((SELECT ok FROM market_sync_runs WHERE run_id = ${q(runId)}), 0), ${q(now)});\n`;
}
