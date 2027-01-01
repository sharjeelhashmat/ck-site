// Market-data sync, run by .github/workflows/market-data-sync.yml from the worker/ directory, in two jobs:
//
//   job "dld" (the owner's PC in the UAE; Data.Dubai serves UAE requests only; one secret, the Data.Dubai API key in
//   env DATA_DUBAI_TOKEN, sent only as the x-gateway-apikey header to apis.data.dubai; no npm install, so no
//   dependency code runs on the PC: plain Node runs this file with type stripping, hence the .ts import extensions and
//   no enums or parameter properties anywhere in its imports):
//     node scripts/market-sync/sync.ts dld --out market-dld.json
//   job "apply" (GitHub-hosted, environment market-data):
//     npx --no-install tsx scripts/market-sync/sync.ts apply --dld market-dld.json --sql market-sync.sql --state market-sync.state.json
//     npx --no-install tsx scripts/market-sync/sync.ts check --sql market-sync.sql --state market-sync.state.json
//
// "dld" pages through the DLD open data on Data.Dubai's Data API (JSON rows) and writes only aggregates; it exits
// non-zero when every dataset failed. "apply" validates that file as untrusted input, fetches the ADREC feed itself and always writes the SQL
// file: the data, or a failure record (Dubai then keeps its last good data). Logs show host and path only.
// Backup (owner decision 2026-12-11, backup.ts): when dld delivers nothing, "apply" reads Data Dubai's monthly DLD
// registry files (datadubai.ae, CC BY 4.0) for the newest months, once the deployed Worker and site carry its credit,
// and writes them only from the month of the last official write on; earlier months stay official. A spent Data.Dubai
// quota (HTTP 429 "Maximum Request Quota") now stops dld at once instead of waiting about 18 minutes per dataset.
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { buildArtifact, cleanError, MAX_ARTIFACT_BYTES, validateArtifact, type ValidDld } from './artifact.ts';
import { badRowsProblem, DLD_PROJECT_COLUMNS, DLD_PROJECT_LOADED, DLD_SINCE, DLD_TX_COLUMNS, DldProjectsAggregator, DldTxAggregator, isoDate, parseAdrec, safeUrl, type AdrecYtd } from './dld.ts';
import { buildSql, checkSql } from './sql.ts';
import { BACKUP_CREDIT, creditLive, readBackup } from './backup.ts';

/**
 * Data.Dubai's documented Data API (dataset page, Additional Information > Data API; read 2026-12-08): a row query API,
 * GET <endpoint>?limit=&offset=&order_by=, key in the header x-gateway-apikey (the key does not expire). Without a key
 * it answers HTTP 401 JSON {"Exception": "API Gateway encountered an error. ... Unauthorized application request ..."}.
 * The old public listing (/o/dda/data-services/dataset-download) has answered with an F5 "Request Rejected" page since
 * 2026-12-08, so it is no longer used.
 */
export const DLD_TX_API = 'https://apis.data.dubai/open/dld/dld_transactions-open-api';
export const DLD_PROJECTS_API = 'https://apis.data.dubai/open/dld/dld_projects-open-api';
export const DLD_API_KEY_ENV = 'DATA_DUBAI_TOKEN';
export const DLD_TX_DATASET = 470061;
export const DLD_PROJECTS_DATASET = 467654;
export const ADREC_URL = 'https://adrec.gov.ae/api/feature/MarketPerformance/AdrecStatistics';

/** Page sizes, largest first. The API caps "limit" at a maximum it does not publish: an HTTP 400/413/422 steps down. */
export const DLD_PAGE_SIZES = [1000, 500, 200, 100] as const;
/** Stable paging key per dataset; dropped (with a log line) if the API refuses it on the first page. */
export const DLD_TX_ORDER_BY = 'transaction_id';
export const DLD_PROJECTS_ORDER_BY = 'project_id';
/** Hard stops: never page forever. The transactions file had 1.83 million rows on 2026-11-26. */
export const DLD_API_MAX_ROWS = 5_000_000;
export const DLD_API_BUDGET_MS = 170 * 60_000;
export const DLD_HARD_STOP_MS = 175 * 60_000;
export const DLD_PAGE_TIMEOUT_MS = 120_000;
/** Transient failures (network, HTTP 408, 429 and 5xx) are retried after these waits. */
export const DLD_RETRY_WAITS_MS = [5_000, 20_000, 60_000] as const;
/**
 * HTTP 429 (rate limit; 9 Dec 2026 runs #115/#116 got it on their very first request) waits much longer: Retry-After
 * when the gateway sends one (capped at 15 minutes), else these waits, about 18 minutes in all.
 */
export const DLD_RATE_WAITS_MS = [60_000, 120_000, 300_000, 600_000] as const;
export const DLD_RETRY_AFTER_CAP_MS = 15 * 60_000;
/** Data.Dubai's gateway text when the key's request quota is spent (not a short rate limit). */
export const DLD_QUOTA_RE = /Maximum Request Quota/i;
/** At least this long between two API requests, so the sync never bursts. */
export const DLD_MIN_GAP_MS = 500;
let lastRequestAt = 0;
let requestCount = 0;
/** API requests made by this process (logged in the dld summary, so the next limit question has a number). */
export const apiRequests = () => requestCount;

/** What a 429 says about the limit: rate-limit headers and the gateway's message, key and URLs removed, 300 chars. */
export function rateLimitInfo(res: Response, body: string, key: string): string {
  const hs: string[] = [];
  res.headers.forEach((v, k) => { if (/^(retry-after|x-?rate-?limit|ratelimit|x-quota|quota)/i.test(k)) hs.push(`${k}=${v.slice(0, 60)}`); });
  let msg = '';
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    msg = Object.values(j).filter((v) => typeof v === 'string').join(' ');
  } catch { /* not JSON: no message */ }
  if (key) msg = msg.split(key).join('[key]');
  msg = msg.replace(/https?:\/\/\S+/g, '[url]').replace(/[\r\n|]+/g, ' ').trim().slice(0, 300);
  return [hs.join(', '), msg].filter(Boolean).join('; ') || 'no rate-limit headers or message';
}

/** Seconds or an HTTP date, in ms; null when absent or unreadable. */
export function retryAfterMs(v: string | null, now: number): number | null {
  if (!v) return null;
  const t = v.trim();
  if (/^\d+$/.test(t)) return Number(t) * 1000;
  const d = Date.parse(t);
  return Number.isFinite(d) ? Math.max(0, d - now) : null;
}
/** Every progress line is written for the first page, then every this many pages, then at the end. */
export const DLD_LOG_EVERY_PAGES = 100;

type Fetch = typeof fetch;
export interface Ctx {
  fetch: Fetch; log: (s: string) => void; now: () => Date; uuid: () => string;
  /** The Data.Dubai API key (job "dld" only). Never logged, never written to the artifact. */
  apiKey?: string;
  sleep?: (ms: number) => Promise<void>;
}

export const dubaiDate = (d: Date) => new Date(d.getTime() + 4 * 3600_000).toISOString().slice(0, 10);
const message = (e: unknown) => cleanError(e instanceof Error ? e.message : String(e));
const NAME_RE = /^[A-Za-z0-9_]{1,64}$/;
/** Field or key NAMES only (never values) for error messages. */
const names = (ks: string[]) => ks.filter((k) => NAME_RE.test(k)).slice(0, 60).join(' ') || '(none)';

/** A 400-class answer that may mean "limit too large" or "unknown order_by column": the pager steps down. */
export class DldBadRequest extends Error {}
/** HTTP 408 on every try: the page is too slow for the gateway; the window pager steps the page size down. */
export class DldTimeout extends Error {}

export function pageUrl(base: string, limit: number, offset: number, orderBy: string | null, filter?: string): string {
  const q = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (orderBy) q.set('order_by', orderBy);
  // The documented filter form: filter=area_id=238%20AND%20... (spaces as %20, "=" left as is).
  const f = filter ? `&filter=${encodeURIComponent(filter).replace(/%3D/g, '=')}` : '';
  return `${base}?${q}${f}`;
}

/** The F5 support ID (digits only) from a "Request Rejected" page, or ''. Nothing else of the body is kept. */
export function f5SupportId(body: string): string {
  const m = /support ID is:?\s*(?:<[^>]*>\s*)*(\d{6,30})/i.exec(body);
  return m ? m[1]! : '';
}

/** The records array of an API answer: a top-level array, a known wrapper key, or the only array-valued key. */
export function apiRecords(body: unknown, label: string): unknown[] {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') throw new Error(`${label}: unexpected API response (${typeof body})`);
  const o = body as Record<string, unknown>;
  if ('Exception' in o || 'exception' in o) throw new Error(`${label}: the API gateway answered with an error object (keys: ${names(Object.keys(o))})`);
  for (const k of ['data', 'results', 'records', 'result', 'items', 'value', 'rows']) if (Array.isArray(o[k])) return o[k] as unknown[];
  const arrays = Object.keys(o).filter((k) => Array.isArray(o[k]));
  if (arrays.length === 1) return o[arrays[0]!] as unknown[];
  throw new Error(`${label}: unexpected API response shape (keys: ${names(Object.keys(o))})`);
}

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * One API page. Classifies every failure with a message that holds host and path only (no query, no key, no body):
 * an HTML answer (the data.dubai firewall), a rejected key (401/403), a bad request (DldBadRequest), anything else.
 * Network errors, 408 and 5xx are retried with backoff; 429 waits for Retry-After or minutes (DLD_RATE_WAITS_MS).
 */
export async function fetchPage(ctx: Ctx, url: string, label: string): Promise<{ status: number; records: unknown[]; bytes: number }> {
  const sleep = ctx.sleep ?? sleepReal;
  let rateTries = 0;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    let body: string;
    const gap = lastRequestAt + DLD_MIN_GAP_MS - ctx.now().getTime();
    if (gap > 0) await sleep(Math.min(gap, DLD_MIN_GAP_MS)); // capped: a clock step never means a long wait
    lastRequestAt = ctx.now().getTime();
    requestCount++;
    try {
      res = await ctx.fetch(url, { headers: { accept: 'application/json', 'x-gateway-apikey': ctx.apiKey ?? '' }, signal: AbortSignal.timeout(DLD_PAGE_TIMEOUT_MS) });
      body = await res.text();
    } catch (e) {
      if (attempt < DLD_RETRY_WAITS_MS.length) {
        ctx.log(`${label}: request failed (${e instanceof Error ? e.name : 'error'}), retry ${attempt + 1} of ${DLD_RETRY_WAITS_MS.length}`);
        await sleep(DLD_RETRY_WAITS_MS[attempt]!);
        continue;
      }
      throw new Error(`${label}: ${safeUrl(url)} request failed after ${attempt + 1} tries`);
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    if (ct.includes('html') || body.trimStart().startsWith('<')) {
      const id = f5SupportId(body);
      throw new Error(`${label}: ${safeUrl(url)} returned HTML, HTTP ${res.status} (likely blocked by the data.dubai firewall)${id ? `, support ID ${id}` : ''}`);
    }
    if (res.status === 401 || res.status === 403) throw new Error(`${label}: ${safeUrl(url)} rejected the API key (HTTP ${res.status}); check the ${DLD_API_KEY_ENV} secret`);
    if (res.status === 400 || res.status === 413 || res.status === 422) throw new DldBadRequest(`${label}: ${safeUrl(url)} returned HTTP ${res.status}`);
    if (res.status === 429) {
      if (rateTries === 0) ctx.log(`${label}: HTTP 429 (rate limit): ${rateLimitInfo(res, body, ctx.apiKey ?? '')}`);
      // The key's quota is used up (9-11 Dec 2026: it stayed used up for days): waiting minutes never helps, so stop now.
      if (DLD_QUOTA_RE.test(body)) throw new Error(`${label}: ${safeUrl(url)} returned HTTP 429: the API key's request quota is used up (not retried)`);
      if (rateTries < DLD_RATE_WAITS_MS.length) {
        const after = retryAfterMs(res.headers.get('retry-after'), ctx.now().getTime());
        const wait = after === null ? DLD_RATE_WAITS_MS[rateTries]! : Math.min(after, DLD_RETRY_AFTER_CAP_MS);
        rateTries++;
        attempt--; // rate-limit waits have their own count
        ctx.log(`${label}: HTTP 429, waiting ${Math.round(wait / 1000)} s (rate-limit retry ${rateTries} of ${DLD_RATE_WAITS_MS.length})`);
        await sleep(wait);
        continue;
      }
      throw new Error(`${label}: ${safeUrl(url)} returned HTTP 429 (rate limit) after ${rateTries + 1} tries over about ${Math.round(DLD_RATE_WAITS_MS.reduce((a, b) => a + b, 0) / 60_000)} minutes`);
    }
    if (res.status === 408 || res.status >= 500) {
      if (attempt < DLD_RETRY_WAITS_MS.length) {
        ctx.log(`${label}: HTTP ${res.status}, retry ${attempt + 1} of ${DLD_RETRY_WAITS_MS.length}`);
        await sleep(DLD_RETRY_WAITS_MS[attempt]!);
        continue;
      }
      const msg = `${label}: ${safeUrl(url)} returned HTTP ${res.status} after ${attempt + 1} tries`;
      throw res.status === 408 ? new DldTimeout(msg) : new Error(msg);
    }
    if (!res.ok) throw new Error(`${label}: ${safeUrl(url)} returned HTTP ${res.status}`);
    let json: unknown;
    try { json = JSON.parse(body); } catch { throw new Error(`${label}: ${safeUrl(url)} returned HTTP ${res.status} but not JSON`); }
    return { status: res.status, records: apiRecords(json, label), bytes: body.length };
  }
}

/**
 * Pages through one dataset and passes the aggregators exactly what the CSV path did: one header record (the column
 * names this sync reads), then one record per row with those columns in that order (null for a row that is not an
 * object). Field names are matched case-insensitively against the first row; a missing required column stops the
 * dataset with an error that lists the API's field NAMES. Paging ends on an empty page.
 */
export async function pageDataset(
  ctx: Ctx, base: string, label: string, orderBy: string, required: string[], optional: string[], onRecord: (fields: string[] | null) => void,
): Promise<{ pages: number; rows: number; bytes: number }> {
  if (!ctx.apiKey) throw new Error(`${label}: ${DLD_API_KEY_ENV} is not set (add it as a repository Actions secret)`);
  const t0 = ctx.now().getTime();
  const columns = [...required, ...optional];
  let keyOf: Map<string, string> | null = null;
  let sizeIdx = 0;
  let order: string | null = orderBy;
  let offset = 0;
  let pages = 0;
  let bytes = 0;
  let lastFirst = '';
  for (;;) {
    if (ctx.now().getTime() - t0 > DLD_API_BUDGET_MS) throw new Error(`${label}: over the ${DLD_API_BUDGET_MS / 60_000} minute budget after ${offset} rows`);
    const limit = DLD_PAGE_SIZES[sizeIdx]!;
    let page: Awaited<ReturnType<typeof fetchPage>>;
    try {
      page = await fetchPage(ctx, pageUrl(base, limit, offset, order), label);
    } catch (e) {
      if (!(e instanceof DldBadRequest) || pages > 0) throw e;
      if (sizeIdx < DLD_PAGE_SIZES.length - 1) {
        sizeIdx++;
        ctx.log(`${e.message} at limit ${limit}; trying limit ${DLD_PAGE_SIZES[sizeIdx]}`);
        continue;
      }
      if (order) {
        ctx.log(`${e.message} with order_by ${order} at every page size; paging without order_by`);
        order = null;
        sizeIdx = 0;
        continue;
      }
      throw e;
    }
    const recs = page.records;
    bytes += page.bytes;
    if (!keyOf) {
      if (!recs.length) throw new Error(`${label}: the API returned no rows`);
      const first = recs[0];
      if (!first || typeof first !== 'object' || Array.isArray(first)) throw new Error(`${label}: API rows are not objects`);
      const lower = new Map(Object.keys(first).map((k) => [k.toLowerCase(), k] as const));
      const missing = required.filter((c) => !lower.has(c.toLowerCase()));
      if (missing.length) throw new Error(`${label}: API rows lack column(s) ${missing.join(', ')}; the API sends: ${names(Object.keys(first))}`);
      keyOf = new Map(columns.map((c) => [c, lower.get(c.toLowerCase()) ?? c] as const));
      onRecord(columns);
    }
    if (!recs.length) break;
    // An API that ignores offset would serve page one forever.
    const fp = JSON.stringify(recs[0]);
    if (pages > 0 && fp === lastFirst) throw new Error(`${label}: the API returned the same page twice (offset ignored?) at row ${offset}`);
    lastFirst = fp;
    for (const r of recs) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) { onRecord(null); continue; }
      const o = r as Record<string, unknown>;
      if (required.some((c) => o[keyOf!.get(c)!] === undefined)) { onRecord(null); continue; }
      onRecord(columns.map((c) => {
        const v = o[keyOf!.get(c)!];
        return v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
      }));
    }
    pages++;
    offset += recs.length;
    if (pages === 1 || pages % DLD_LOG_EVERY_PAGES === 0) ctx.log(`${label}: page ${pages}, HTTP ${page.status}, ${recs.length} rows, ${offset} so far`);
    if (offset > DLD_API_MAX_ROWS) throw new Error(`${label}: more than ${DLD_API_MAX_ROWS} rows, stopped`);
  }
  ctx.log(`${label}: done, HTTP 200, ${offset} rows in ${pages} pages`);
  return { pages, rows: offset, bytes };
}

/**
 * Transactions, read by date window (2026-12-08 run 48073148592: plain offset paging took about 9 s per 1,000 rows and
 * timed out with HTTP 408 at row 28,000, so 1.8 million rows cannot be paged in time). Only rows from DLD_SINCE are read:
 * the site's aggregates use nothing older. Each window is one day, so offsets stay small.
 *
 * The Data API documents filter=<column>=<value> AND/OR ... but not how dates compare, so the form is found on the first
 * run: each candidate is tried on one week of a past year, and a form is used only when it answers HTTP 200 with rows
 * that all fall inside that week. No form working is an error that names the forms tried (with their HTTP status only).
 */
export const DLD_TX_DATE_COLUMN = 'instance_date';
export const DLD_TX_PROBE_WEEK = ['2025-03-02', '2025-03-09'] as const; // Sunday to Sunday, a busy week
/** One request at a time (9 Dec 2026: three in parallel, ~1,600 requests in 18 min, then HTTP 429 the next day). */
/** Days per window: a week keeps offsets small (a busy week is under 10,000 rows) with about half the requests of a day. */
export const DLD_WINDOW_DAYS = 7;
export const DLD_DATE_FILTERS: ((col: string, from: string, to: string) => string)[] = [
  (c, f, t) => `${c}>='${f}' AND ${c}<'${t}'`,
  (c, f, t) => `${c}>='${f} 00:00:00' AND ${c}<'${t} 00:00:00'`,
  (c, f, t) => `${c}>=${f} AND ${c}<${t}`,
  (c, f, t) => `${c} BETWEEN '${f}' AND '${dayBefore(t)} 23:59:59'`,
];

export function dayBefore(d: string): string {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() - 1);
  return x.toISOString().slice(0, 10);
}
export function dayAfter(d: string): string {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
}

const fieldOf = (row: unknown, col: string): unknown => {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return undefined;
  const o = row as Record<string, unknown>;
  const k = Object.keys(o).find((x) => x.toLowerCase() === col.toLowerCase());
  return k === undefined ? undefined : o[k];
};

/** Index into DLD_DATE_FILTERS of the first form the API honours. */
export async function findDateFilter(ctx: Ctx, base: string, label: string, col: string, isoDateOf: (v: string) => string | null): Promise<number> {
  const [from, to] = DLD_TX_PROBE_WEEK;
  const tried: string[] = [];
  for (let i = 0; i < DLD_DATE_FILTERS.length; i++) {
    const url = pageUrl(base, 50, 0, null, DLD_DATE_FILTERS[i]!(col, from, to));
    try {
      const { records } = await fetchPage(ctx, url, label);
      const dates = records.map((r) => isoDateOf(String(fieldOf(r, col) ?? '')));
      const inside = dates.length > 0 && dates.every((d) => d !== null && d >= from && d < to);
      tried.push(`form ${i + 1}: HTTP 200, ${records.length} rows, ${inside ? 'all in the week' : 'not all in the week'}`);
      if (inside) {
        ctx.log(`${label}: date filter form ${i + 1} works (${records.length} rows in the probe week)`);
        return i;
      }
    } catch (e) {
      if (!(e instanceof DldBadRequest)) throw e;
      tried.push(`form ${i + 1}: ${e.message.replace(/^.*returned /, '')}`);
    }
  }
  throw new Error(`${label}: no date filter form works (${tried.join('; ')})`);
}

/** Page sizes for the transaction windows, largest first: the API's maximum "limit" is not published. */
export const DLD_WINDOW_PAGE_SIZES = [10_000, 5_000, 2_000, 1_000] as const;
/** A month with far more rows than the largest page size, used once to learn the API's real page cap. */
export const DLD_CAP_PROBE_MONTH = ['2025-03-01', '2025-04-01'] as const;

/**
 * The largest page the API really serves: asks for one busy month at each size, largest first, stepping down on a
 * 400-class answer or a timeout. A full page means the size is honoured; a shorter page means the API caps pages at that
 * many rows (the month has far more), and that count is used. 1-2 requests when the largest size works.
 */
export async function findPageSize(ctx: Ctx, base: string, label: string, orderBy: string, col: string, form: number): Promise<number> {
  const [from, to] = DLD_CAP_PROBE_MONTH;
  const filter = DLD_DATE_FILTERS[form]!(col, from, to);
  for (const size of DLD_WINDOW_PAGE_SIZES) {
    try {
      const { records } = await fetchPage(ctx, pageUrl(base, size, 0, orderBy, filter), label);
      if (records.length === size) { ctx.log(`${label}: page size ${size} works`); return size; }
      if (records.length > 0 && records.length < size) {
        ctx.log(`${label}: the API caps pages at ${records.length} rows (asked for ${size})`);
        return records.length;
      }
      throw new Error(`${label}: the page-size probe month returned no rows`);
    } catch (e) {
      if (!(e instanceof DldBadRequest) && !(e instanceof DldTimeout)) throw e;
      ctx.log(`${e.message} at page size ${size}; trying a smaller page`);
    }
  }
  throw new Error(`${label}: no page size from ${DLD_WINDOW_PAGE_SIZES.join(', ')} works`);
}

/**
 * Transactions from `since` to `until` (inclusive), one DLD_WINDOW_DAYS window at a time, with the date filter form
 * found by findDateFilter and the page size found by findPageSize. A page shorter than that size ends its window (the
 * size is what the API really serves, so a short page is the end). A window that times out at a size steps down to the
 * next smaller one. Same record contract as pageDataset (one header record, then rows of the named columns).
 * About 100 windows for 2025 onward: about 100 to 150 requests in all (9 Dec 2026: 1,000-row pages by day needed ~1,200).
 */
export async function pageByWindow(
  ctx: Ctx, base: string, label: string, orderBy: string, required: string[], since: string, until: string,
  isoDateOf: (v: string) => string | null, onRecord: (fields: string[] | null) => void,
): Promise<{ pages: number; rows: number; bytes: number; windows: number; pageSize: number }> {
  if (!ctx.apiKey) throw new Error(`${label}: ${DLD_API_KEY_ENV} is not set (add it as a repository Actions secret)`);
  const t0 = ctx.now().getTime();
  const col = DLD_TX_DATE_COLUMN;
  const form = await findDateFilter(ctx, base, label, col, isoDateOf);
  let size = await findPageSize(ctx, base, label, orderBy, col, form);
  const windows: [string, string][] = [];
  for (let d = since; d <= until; ) {
    let e = d;
    for (let k = 0; k < DLD_WINDOW_DAYS && e <= until; k++) e = dayAfter(e);
    windows.push([d, e]);
    d = e;
  }
  let keyOf: Map<string, string> | null = null;
  let pages = 0;
  let rows = 0;
  let bytes = 0;
  const emit = (recs: unknown[]) => {
    for (const r of recs) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) { onRecord(null); continue; }
      if (!keyOf) {
        const lower = new Map(Object.keys(r).map((k) => [k.toLowerCase(), k] as const));
        const missing = required.filter((c) => !lower.has(c.toLowerCase()));
        if (missing.length) throw new Error(`${label}: API rows lack column(s) ${missing.join(', ')}; the API sends: ${names(Object.keys(r))}`);
        keyOf = new Map(required.map((c) => [c, lower.get(c.toLowerCase())!] as const));
        onRecord(required);
      }
      const o = r as Record<string, unknown>;
      if (required.some((c) => o[keyOf!.get(c)!] === undefined)) { onRecord(null); continue; }
      onRecord(required.map((c) => {
        const v = o[keyOf!.get(c)!];
        return v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
      }));
    }
  };
  for (let i = 0; i < windows.length; i++) {
    const [from, to] = windows[i]!;
    const filter = DLD_DATE_FILTERS[form]!(col, from, to);
    let lastFirst = '';
    for (let offset = 0; ; ) {
      if (ctx.now().getTime() - t0 > DLD_API_BUDGET_MS) throw new Error(`${label}: over the ${DLD_API_BUDGET_MS / 60_000} minute budget at window ${i + 1} of ${windows.length}`);
      let page: Awaited<ReturnType<typeof fetchPage>>;
      try {
        page = await fetchPage(ctx, pageUrl(base, size, offset, orderBy, filter), label);
      } catch (e) {
        const smaller = DLD_WINDOW_PAGE_SIZES.find((x) => x < size);
        if (!(e instanceof DldTimeout) || !smaller) throw e;
        ctx.log(`${e.message}; page size ${size} -> ${smaller} from window ${i + 1}`);
        size = smaller;
        continue;
      }
      const recs = page.records;
      bytes += page.bytes;
      pages++;
      if (recs.length) {
        const fp = JSON.stringify(recs[0]);
        if (offset > 0 && fp === lastFirst) throw new Error(`${label}: the API returned the same page twice (offset ignored?) in window ${i + 1}`);
        lastFirst = fp;
      }
      emit(recs);
      rows += recs.length;
      offset += recs.length;
      if (rows > DLD_API_MAX_ROWS) throw new Error(`${label}: more than ${DLD_API_MAX_ROWS} rows, stopped`);
      if (recs.length < size) break;
    }
    if ((i + 1) % 10 === 0) ctx.log(`${label}: ${i + 1} of ${windows.length} weeks, HTTP 200, ${rows} rows so far`);
  }
  if (!keyOf) throw new Error(`${label}: the API returned no rows since ${since}`);
  ctx.log(`${label}: done, HTTP 200, ${rows} rows in ${windows.length} weeks (${pages} pages of up to ${size})`);
  return { pages, rows, bytes, windows: windows.length, pageSize: size };
}

// ---- job "dld" ------------------------------------------------------------------------------------------------------

export async function runDld(ctx: Ctx) {
  const now = ctx.now();
  const t0 = now.getTime();
  const today = dubaiDate(now);
  const summary: Record<string, string | number> = { today };

  // The API path sends only the named columns, so the 47-column width check of the CSV file does not apply.
  const tx = new DldTxAggregator(today, null);
  let txPart: Parameters<typeof buildArtifact>[0]['tx'];
  try {
    const { pages, bytes } = await pageByWindow(ctx, DLD_TX_API, `dataset ${DLD_TX_DATASET}`, DLD_TX_ORDER_BY, Object.values(DLD_TX_COLUMNS), DLD_SINCE, today, isoDate, (r) => tx.record(r));
    const parts = 1; // one source (the API); the artifact field keeps its old meaning of "files read"
    summary.transactions_pages = pages;
    summary.transactions_download_mb = Math.round(bytes / 1e6);
    const problem = badRowsProblem('dld_transactions', tx.rowsTotal, tx.rowsBad);
    txPart = problem
      ? { ok: false, rowsTotal: tx.rowsTotal, rowsBad: tx.rowsBad, error: problem }
      : { ok: true, rowsTotal: tx.rowsTotal, rowsBad: tx.rowsBad, asOf: tx.asOf, parts, areaMonths: tx.areaMonths(), monthTotals: tx.monthTotals() };
  } catch (e) {
    txPart = { ok: false, rowsTotal: tx.rowsTotal, rowsBad: tx.rowsBad, error: message(e) };
  }
  Object.assign(summary, { rows_total: tx.rowsTotal, rows_bad: tx.rowsBad, as_of: tx.asOf || 'n/a' });

  const pa = new DldProjectsAggregator(today);
  let projPart: Parameters<typeof buildArtifact>[0]['projects'];
  try {
    const { pages, bytes } = await pageDataset(ctx, DLD_PROJECTS_API, `dataset ${DLD_PROJECTS_DATASET}`, DLD_PROJECTS_ORDER_BY, Object.values(DLD_PROJECT_COLUMNS), [DLD_PROJECT_LOADED], (r) => pa.record(r));
    summary.projects_pages = pages;
    summary.projects_download_mb = Math.round((bytes / 1e6) * 10) / 10;
    const problem = badRowsProblem('dld_projects', pa.rowsTotal, pa.rowsBad);
    projPart = problem ? { ok: false, columns: pa.header ?? [], error: problem } : { ok: true, rowsTotal: pa.rowsTotal, rowsBad: pa.rowsBad, columns: pa.header ?? [], stats: pa.stats() };
  } catch (e) {
    projPart = { ok: false, columns: pa.header ?? [], error: message(e) };
  }
  Object.assign(summary, { projects_rows: pa.rowsTotal, projects_rows_bad: pa.rowsBad });
  // Column NAMES only (never values), so the header can be checked against DLD_PROJECT_COLUMNS.
  const cols = (pa.header ?? []).filter((c) => /^[A-Za-z0-9_ ]{1,64}$/.test(c)).slice(0, 100);
  projPart = { ...projPart, columns: cols };
  summary.projects_columns = cols.join(', ') || 'n/a';
  summary.seconds = Math.round((ctx.now().getTime() - t0) / 1000);
  summary.api_requests = apiRequests();
  summary.errors = [txPart.ok ? '' : txPart.error, projPart.ok ? '' : projPart.error].filter(Boolean).join(' | ') || 'none';
  // Every dataset failed: main() still exits 0 (the artifact carries the reasons); apply records them and uses the backup.
  const allFailed = !txPart.ok && !projPart.ok;
  return { artifact: buildArtifact({ today, now, tx: txPart, projects: projPart }), summary, allFailed };
}

// ---- job "apply" ----------------------------------------------------------------------------------------------------

export const DLD_RESULTS = ['success', 'failure', 'cancelled', 'skipped'] as const;

/**
 * Classifies the dld job by its result AND whether it ever started on the UAE PC (its first step sets started=true,
 * before anything else), so the outcome never depends on how GitHub reports a job whose 24-hour queue expired:
 *   success                          -> the artifact is read and validated as untrusted input;
 *   never started (any result)       -> "waiting_for_runner": the PC was off; not a failure, no email, the gate re-queues;
 *   not success, started on the PC   -> a failure (the Check step fails, GitHub emails the owner).
 */
export function readDld(path: string, dldResult: string, dldStarted: string, today: string): ValidDld {
  const none = (why: string): ValidDld => ({ today, tx: null, rowsTotal: 0, rowsBad: 0, projects: null, projectsColumns: [], errors: [why] });
  // Never started -> waiting, whatever the result says: the dld job has continue-on-error, so GitHub may report
  // success for a job that never ran (an expired 24-hour queue on an offline PC).
  if (dldStarted !== 'true') return { today, tx: null, rowsTotal: 0, rowsBad: 0, projects: null, projectsColumns: [], errors: [], waiting: true };
  if (dldResult !== 'success') return none(`dld job: ${DLD_RESULTS.includes(dldResult as never) ? dldResult : 'unknown result'} after starting on the UAE runner`);
  if (!existsSync(path)) return none('dld job: no artifact');
  if (statSync(path).size > MAX_ARTIFACT_BYTES) return none('dld artifact: too large');
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { return none('dld artifact: not JSON'); }
  return validateArtifact(raw, today);
}

/**
 * The backup (backup.ts) when the dld job delivered nothing (PC off, failed, or an artifact that did not validate):
 * Data Dubai's monthly files for the newest months, written only once the deployed Worker and site carry its credit.
 * Returns the DLD part for buildSql and what to record; the official failure becomes a note when the backup is written.
 */
export async function tryBackup(ctx: Ctx, dld: ValidDld) {
  const credit = await creditLive(ctx);
  if (!credit.worker || !credit.site) {
    const missing = [credit.worker ? '' : 'Worker', credit.site ? '' : 'site'].filter(Boolean).join(' and ');
    return { tx: null, errors: dld.errors, notes: [`backup not used: the Data Dubai credit is not live yet on the deployed ${missing}`], summary: `not used (${missing} not deployed)` };
  }
  const b = await readBackup(ctx, dld.today);
  // While the PC is merely offline, a backup that cannot be read is recorded but is not a failure (no email).
  if (!b.ok) return dld.waiting
    ? { tx: null, errors: dld.errors, notes: [b.error ?? 'backup failed'], summary: 'failed' }
    : { tx: null, errors: [...dld.errors, b.error ?? 'backup failed'], notes: [], summary: 'failed' };
  const official = dld.waiting ? 'dld job: waiting for the UAE runner' : dld.errors.join('; ');
  const tx = { rowsTotal: b.rowsTotal, rowsBad: b.rowsBad, asOf: b.asOf, areaMonths: b.areaMonths, monthTotals: b.monthTotals, backup: { firstMonth: b.firstMonth } };
  const months = Object.entries(b.months).map(([m, n]) => `${m}: ${n}`).join(', ') + (b.notPublished ? `; ${b.notPublished}: not published yet` : '');
  return { tx, errors: [] as string[], notes: [`official DLD not delivered (${official}); backup written from ${BACKUP_CREDIT}, months from the official cutoff on (read ${months})`], summary: `written from ${b.firstMonth} (${months})` };
}

/** Same limit as the health monitor's AS_OF_STALE_DAYS (src/monitor.ts). */
export const AS_OF_WARN_DAYS = 7;

export async function runApply(ctx: Ctx, dld: ValidDld) {
  const started = ctx.now();
  const runId = ctx.uuid();
  let errors = [...dld.errors];
  let notes: string[] = [];
  let tx: Parameters<typeof buildSql>[0]['dld'] = dld.tx;
  let rowsTotal = dld.rowsTotal;
  let rowsBad = dld.rowsBad;
  let backupSummary = 'not needed';
  let waiting = dld.waiting === true;
  if (!dld.tx) {
    const b = await tryBackup(ctx, dld);
    errors = [...b.errors];
    notes = b.notes;
    backupSummary = b.summary;
    if (b.tx) {
      tx = b.tx;
      rowsTotal = b.tx.rowsTotal;
      rowsBad = b.tx.rowsBad;
      waiting = false;
    }
  }
  let adrec: AdrecYtd | null = null;
  try {
    const res = await ctx.fetch(ADREC_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`adrec: ${safeUrl(ADREC_URL)} returned HTTP ${res.status}`);
    adrec = parseAdrec(await res.json(), Number(dubaiDate(started).slice(0, 4)));
  } catch (e) {
    // Apply runs twice a day (owner decision 2026-12-15), so a passing ADREC outage would email twice a day: when Dubai
    // figures were written it is a note, and the Worker's health monitor alerts once ADREC is 8 days stale.
    if (tx) notes.push(`${message(e)} (Abu Dhabi figures kept from the last good read)`);
    else errors.push(message(e));
  }
  // The data's own date, not the run's: a source that answers but stops moving must be visible (the monitor emails it).
  const age = tx ? Math.floor((Date.parse(dld.today) - Date.parse(tx.asOf)) / 86_400_000) : 0;
  if (age > AS_OF_WARN_DAYS) notes.push(`STALE DATA: the newest Dubai transaction is ${tx!.asOf}, ${age} days old (limit ${AS_OF_WARN_DAYS})`);
  const finished = ctx.now();
  const sql = buildSql({ runId, startedAt: started.toISOString(), finishedAt: finished.toISOString(), dld: tx, rowsTotal, rowsBad, projects: dld.projects, adrec, errors, notes, uuid: ctx.uuid, dldWaiting: waiting });
  const summary: Record<string, string | number> = {
    run_id: runId, dld: dld.waiting ? 'waiting_for_runner (no UAE PC data in this job: when the PC runs, apply-pc writes its data)' : dld.tx ? 'delivered' : 'failed', backup: backupSummary, dld_as_of: tx?.asOf ?? 'n/a', rows_total: rowsTotal, rows_bad: rowsBad,
    area_months: tx?.areaMonths.length ?? 0, projects: dld.projects ? `${dld.projects.new_projects_90d} new in 90 days, ${dld.projects.active_projects} active` : 'n/a',
    projects_columns: dld.projectsColumns.join(', ') || 'n/a',
    adrec: adrec ? `sales ${adrec.sales_value_aed}, transactions ${adrec.transaction_value_aed}, mortgages ${adrec.mortgage_value_aed} (AED)` : 'n/a',
    errors: errors.length ? errors.join(' | ') : 'none',
    notes: notes.length ? notes.join(' | ') : 'none',
  };
  return { sql, runId, summary };
}

// ---- CLI ------------------------------------------------------------------------------------------------------------

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  const v = i > 0 ? process.argv[i + 1] : undefined;
  if (!v || !/^[\w.-]+$/.test(v)) throw new Error(`missing or invalid ${name}`);
  return v;
}

function report(title: string, summary: Record<string, string | number>) {
  const rows = Object.entries(summary).map(([k, v]) => `| ${k} | ${String(v).replace(/[\\|]/g, '\\$&')} |`);
  const md = [`## ${title}`, '', '| field | value |', '|---|---|', ...rows, ''].join('\n');
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
}

async function main(): Promise<number> {
  const mode = process.argv[2];
  const ctx: Ctx = { fetch, log: (s) => console.log(s), now: () => new Date(), uuid: () => crypto.randomUUID() };
  if (mode === 'dld') {
    // Watchdog: if the PC loses the runner mid-job (8 Dec 2026), GitHub cannot stop this process; it stops itself after
    // DLD_HARD_STOP_MS so it never keeps calling the API in the background. unref(): it never keeps the process alive.
    setTimeout(() => { console.error('market-data-sync: hard stop after 175 minutes'); process.exit(1); }, DLD_HARD_STOP_MS).unref();
    const { artifact, summary, allFailed } = await runDld({ ...ctx, apiKey: process.env[DLD_API_KEY_ENV] ?? '' });
    writeFileSync(arg('--out'), JSON.stringify(artifact));
    report('market-data-sync: DLD (UAE runner)', summary);
    // Every dataset failed: still exit 0, so the artifact (which carries the reasons) is uploaded and apply records
    // them and falls back to the backup. An offline or failing PC must never fail the run (owner rule 2026-12-12).
    if (allFailed) console.log(`market-data-sync: every DLD dataset failed (apply records it and uses the backup): ${String(summary.errors).slice(0, 500)}`);
    return 0;
  }
  if (mode === 'apply') {
    const dld = readDld(arg('--dld'), process.env.DLD_RESULT ?? '', process.env.DLD_STARTED ?? '', dubaiDate(ctx.now()));
    const r = await runApply(ctx, dld);
    writeFileSync(arg('--sql'), r.sql);
    writeFileSync(arg('--state'), JSON.stringify({ run_id: r.runId }) + '\n');
    report('market-data-sync: apply', r.summary);
    if (r.summary.errors !== 'none') console.log(`::warning title=market-data-sync::${String(r.summary.errors).slice(0, 500)} (recorded in D1; the Check step will fail this run)`);
    if (String(r.summary.backup).startsWith('failed') || /STALE DATA/.test(String(r.summary.notes))) console.log(`::warning title=market-data-sync::${String(r.summary.notes).slice(0, 500)}`);
    return 0;
  }
  if (mode === 'check') {
    const { run_id } = JSON.parse(readFileSync(arg('--state'), 'utf8')) as { run_id: string };
    if (!/^[0-9a-f-]{36}$/.test(run_id)) throw new Error('state: bad run id');
    writeFileSync(arg('--sql'), checkSql(run_id, new Date().toISOString()));
    return 0;
  }
  console.error('usage: sync.ts dld --out <file> | apply --dld <file> --sql <file> --state <file> | check --sql <file> --state <file>');
  return 2;
}

// Run only as a script (tests import the functions above).
if (process.argv[1] && /sync\.ts$/.test(process.argv[1])) {
  main().then((c) => { process.exitCode = c; }, (e) => { console.error(`market-data-sync: ${message(e)}`); process.exitCode = 1; });
}
