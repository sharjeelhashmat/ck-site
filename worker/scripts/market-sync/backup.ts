// Backup source for the DLD transactions while Data.Dubai is unavailable (owner decision 2026-12-11, "Yes, as backup to
// Data.Dubai"). Data Dubai (datadubai.ae, run by Continental Club Property) republishes the DLD registry rows it reads from
// Dubai Land Department open data, under CC BY 4.0: free, no key, commercial use allowed, credit required ("Data Dubai
// (datadubai.ae), from Dubai Land Department open data"). The apply job (GitHub-hosted) reads its monthly files only when
// the dld job delivered nothing, and only for the newest months: everything before the month of the last official write
// stays the official Data.Dubai data in D1 (its 2025 area figures differ from the official ones; 2026 matched within 1%
// on 11 Dec 2026). Like the official path, only aggregates leave this file; project, building and unit fields are never read.
// Plain Node with type stripping (imported by sync.ts): no enums or parameter properties.
import { gunzipSync } from 'node:zlib';
import { DLD_SINCE, safeUrl, type AreaMonth, type MonthTotal } from './dld.ts';

export const BACKUP_BASE = 'https://datadubai.ae';
/** One gzip JSON file per calendar month of registered sales, mortgages and gifts (from /transactions.json). */
export const backupMonthUrl = (month: string) => `${BACKUP_BASE}/data/dld/m/t/${month}.json.gz`;
/** The current month and the 3 before it must all be read (only the current month's file may not exist yet). */
export const BACKUP_MONTHS_BACK = 3;
/**
 * Older months are read too, newest first, back to this many months: backup rows are written from the month of the last
 * official write on (sql.ts), so the files must reach that month however long Data.Dubai stays unavailable (official data
 * to Nov 2026 would otherwise fail the guard from 1 Mar 2027). An older file that cannot be read only ends this
 * extension: the guard in sql.ts still refuses the run when the official data ends before the first month read.
 */
export const BACKUP_MAX_MONTHS_BACK = 12;
export const BACKUP_TIMEOUT_MS = 120_000;
export const BACKUP_RETRY_WAITS_MS = [5_000, 20_000, 60_000] as const;
/** One retry only for the older months, so a slow source never holds the job for long. */
export const BACKUP_OLDER_RETRY_WAITS_MS = [5_000] as const;
export const BACKUP_MAX_BYTES = 30_000_000;
/** A complete month below this many rows is not believable (official months since 2025 hold 13,000 to 25,000). */
export const BACKUP_MIN_ROWS_FULL_MONTH = 5_000;
export const BACKUP_CREDIT = 'Data Dubai (datadubai.ae), from Dubai Land Department open data, CC BY 4.0';
/** The marker the deployed site must carry before backup figures may be shown there (the credit names the domain). */
export const BACKUP_SITE_MARKER = 'datadubai.ae';
export const SITE_AREAS_URL = 'https://www.sharjeelhashmat.com/areas/';
export const WORKER_STATUS_V2_URL = 'https://ck-lead-worker.sharjeelhashmat.workers.dev/market/status?v=2';

/** Transaction types in the files, mapped to DLD's trans_group_en as the official aggregator stores it. */
const GROUPS: Record<string, string> = { S: 'Sales', M: 'Mortgages', G: 'Gifts' };
/** Columns read, and the dictionary each coded column indexes (the files' "dict" keys). */
const REQUIRED = ['day', 'type', 'area', 'usage', 'offplan', 'amount_aed'] as const;
const DICT = { area: 'a', usage: 'u' } as const;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export interface BackupCtx { fetch: Fetch; log: (s: string) => void; now: () => Date; sleep?: (ms: number) => Promise<void> }

export interface BackupResult {
  ok: boolean;
  error?: string;
  /** First month read: the official data must reach at least this month, or the run is guard_failed. */
  firstMonth: string;
  asOf: string;
  rowsTotal: number;
  rowsBad: number;
  areaMonths: AreaMonth[];
  monthTotals: MonthTotal[];
  months: Record<string, number>;
  /** The current month, when its file does not exist yet (HTTP 404): the earlier months are still written. */
  notPublished?: string;
}

export function addMonths(month: string, k: number): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7)) - 1 + k;
  const d = new Date(Date.UTC(y, m, 1));
  return d.toISOString().slice(0, 7);
}

/** Today's month and the `back` months before it, oldest first, never before DLD_SINCE. */
export function backupMonths(today: string, back: number = BACKUP_MONTHS_BACK): string[] {
  const out: string[] = [];
  for (let k = back; k >= 0; k--) {
    const m = addMonths(today.slice(0, 7), -k);
    if (m >= DLD_SINCE.slice(0, 7)) out.push(m);
  }
  return out;
}

/** Aggregates monthly files exactly as DldTxAggregator does for the official rows (residential = usage "Residential"). */
export class BackupAggregator {
  rowsTotal = 0;
  rowsBad = 0;
  asOf = '';
  private readonly today: string;
  private readonly areaMonth = new Map<string, AreaMonth>();
  private readonly totals = new Map<string, MonthTotal>();
  readonly months: Record<string, number> = {};

  constructor(today: string) {
    this.today = today;
  }

  /** One decoded month file. Throws when its shape is not the documented one (nothing of it is then kept). */
  file(month: string, raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`backup ${month}: not a JSON object`);
    const f = raw as { month?: unknown; n?: unknown; cols?: unknown; dict?: unknown; rows?: unknown };
    if (f.month !== month) throw new Error(`backup ${month}: the file names another month`);
    if (!Array.isArray(f.cols) || !Array.isArray(f.rows) || !f.dict || typeof f.dict !== 'object') throw new Error(`backup ${month}: missing cols, dict or rows`);
    if (typeof f.n !== 'number' || f.n !== f.rows.length) throw new Error(`backup ${month}: row count does not match n`);
    const cols = f.cols as unknown[];
    const at = {} as Record<(typeof REQUIRED)[number], number>;
    for (const c of REQUIRED) {
      const i = cols.indexOf(c);
      if (i < 0) throw new Error(`backup ${month}: column ${c} not found`);
      at[c] = i;
    }
    const dict = f.dict as Record<string, unknown>;
    const areas = dict[DICT.area];
    const usages = dict[DICT.usage];
    if (!Array.isArray(areas) || !Array.isArray(usages)) throw new Error(`backup ${month}: missing area or usage dictionary`);
    const width = cols.length;
    let n = 0;
    for (const r of f.rows as unknown[]) {
      this.rowsTotal++;
      n++;
      if (!Array.isArray(r) || r.length !== width) { this.rowsBad++; continue; }
      const day = r[at.day];
      const group = GROUPS[String(r[at.type])];
      const ai = r[at.area];
      const ui = r[at.usage];
      const amount = r[at.amount_aed];
      if (!Number.isInteger(day) || (day as number) < 1 || (day as number) > 31 || !group || !Number.isInteger(ai) || !Number.isInteger(ui)) { this.rowsBad++; continue; }
      const date = `${month}-${String(day).padStart(2, '0')}`;
      if (date > this.today) continue;
      if (date > this.asOf) this.asOf = date;
      const value = typeof amount === 'number' && Number.isFinite(amount) && amount > 0 ? amount : 0;
      const tk = `${month}\u0000${group}`;
      const t = this.totals.get(tk) ?? { month, trans_group: group, value: 0, count: 0 };
      t.value += value;
      t.count++;
      this.totals.set(tk, t);
      const usage = (ui as number) >= 0 ? usages[ui as number] : null;
      if (group !== 'Sales' || usage !== 'Residential') continue;
      const area = (ai as number) >= 0 && typeof areas[ai as number] === 'string' ? (areas[ai as number] as string).trim() : '';
      if (!area) continue;
      const k = `${area}\u0000${month}`;
      const a = this.areaMonth.get(k) ?? { area_en: area, month, res_sales_value: 0, res_sales_count: 0, res_offplan_count: 0 };
      a.res_sales_value += value;
      a.res_sales_count++;
      if (r[at.offplan] === 1) a.res_offplan_count++;
      this.areaMonth.set(k, a);
    }
    this.months[month] = n;
  }

  areaMonths(): AreaMonth[] {
    return [...this.areaMonth.values()].sort((a, b) => a.area_en.localeCompare(b.area_en) || a.month.localeCompare(b.month));
  }

  monthTotals(): MonthTotal[] {
    return [...this.totals.values()].sort((a, b) => a.month.localeCompare(b.month) || a.trans_group.localeCompare(b.trans_group));
  }
}

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** HTTP 404: the month's file does not exist. */
export class BackupNotFound extends Error {}

/** One month file: retried on network errors, timeouts and 5xx; gunzipped when the body is still gzip. */
export async function fetchMonth(ctx: BackupCtx, month: string, waits: readonly number[] = BACKUP_RETRY_WAITS_MS): Promise<unknown> {
  const url = backupMonthUrl(month);
  const sleep = ctx.sleep ?? sleepReal;
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    try {
      const res = await ctx.fetch(url, { headers: { accept: 'application/json, application/gzip' }, signal: AbortSignal.timeout(BACKUP_TIMEOUT_MS) });
      status = res.status;
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > BACKUP_MAX_BYTES) throw new Error(`backup ${month}: ${safeUrl(url)} is too large`);
        const text = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf, { maxOutputLength: BACKUP_MAX_BYTES }).toString('utf8') : buf.toString('utf8');
        if (text.trimStart().startsWith('<')) throw new Error(`backup ${month}: ${safeUrl(url)} returned HTML`);
        return JSON.parse(text);
      }
      if (status === 404) throw new BackupNotFound(`backup ${month}: ${safeUrl(url)} returned HTTP 404`);
      if (status !== 408 && status !== 429 && status < 500) throw new Error(`backup ${month}: ${safeUrl(url)} returned HTTP ${status}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.startsWith(`backup ${month}:`)) throw e;
      if (e instanceof SyntaxError) throw new Error(`backup ${month}: ${safeUrl(url)} is not JSON`);
    }
    if (attempt >= waits.length) throw new Error(`backup ${month}: ${safeUrl(url)} failed after ${attempt + 1} tries${status ? ` (HTTP ${status})` : ''}`);
    ctx.log(`backup ${month}: retry ${attempt + 1} of ${waits.length}${status ? ` after HTTP ${status}` : ''}`);
    await sleep(waits[attempt]!);
  }
}

const tooThin = (month: string, rows: number) => `backup ${month}: only ${rows} rows for a complete month`;

/**
 * Reads and aggregates the backup months. Any of the current and BACKUP_MONTHS_BACK earlier months that cannot be read or
 * does not validate fails the whole backup, with one exception: the source creates a month's file with that month's first
 * registrations, so a 404 for the current month means "not published yet" and the earlier months are still used (1 Jan
 * 2027, run 165: the missing January file discarded December). Older months then extend the range (BACKUP_MAX_MONTHS_BACK).
 */
export async function readBackup(ctx: BackupCtx, today: string): Promise<BackupResult> {
  const months = backupMonths(today);
  const thisMonth = today.slice(0, 7);
  const agg = new BackupAggregator(today);
  let firstMonth = months[0]!;
  let notPublished: string | undefined;
  try {
    for (const m of months) {
      let raw: unknown;
      try {
        raw = await fetchMonth(ctx, m);
      } catch (e) {
        if (!(e instanceof BackupNotFound) || m !== thisMonth) throw e;
        notPublished = m;
        ctx.log(`${e.message}: not published yet, the earlier months are used`);
        continue;
      }
      agg.file(m, raw);
      if (m < thisMonth && agg.months[m]! < BACKUP_MIN_ROWS_FULL_MONTH) throw new Error(tooThin(m, agg.months[m]!));
    }
    for (const m of backupMonths(today, BACKUP_MAX_MONTHS_BACK).filter((x) => x < months[0]!).reverse()) {
      try {
        const raw = await fetchMonth(ctx, m, BACKUP_OLDER_RETRY_WAITS_MS);
        // Checked on its own first, so a bad older file leaves nothing behind in the real aggregate.
        const probe = new BackupAggregator(today);
        probe.file(m, raw);
        if (probe.rowsTotal < BACKUP_MIN_ROWS_FULL_MONTH) throw new Error(tooThin(m, probe.rowsTotal));
        if (probe.rowsBad > probe.rowsTotal * 0.01) throw new Error(`backup ${m}: ${probe.rowsBad} bad rows of ${probe.rowsTotal} (over 1%)`);
        agg.file(m, raw);
        firstMonth = m;
      } catch (e) {
        ctx.log(`${e instanceof Error ? e.message : String(e)}: the backup starts at ${firstMonth}`);
        break;
      }
    }
    if (agg.rowsBad > agg.rowsTotal * 0.01) throw new Error(`backup: ${agg.rowsBad} bad rows of ${agg.rowsTotal} (over 1%)`);
    if (!agg.asOf) throw new Error('backup: no dated rows');
    const read = Object.fromEntries(Object.entries(agg.months).sort(([a], [b]) => a.localeCompare(b)));
    return { ok: true, firstMonth, asOf: agg.asOf, rowsTotal: agg.rowsTotal, rowsBad: agg.rowsBad, areaMonths: agg.areaMonths(), monthTotals: agg.monthTotals(), months: read, ...(notPublished ? { notPublished } : {}) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), firstMonth, asOf: '', rowsTotal: agg.rowsTotal, rowsBad: agg.rowsBad, areaMonths: [], monthTotals: [], months: {} };
  }
}

/**
 * Backup figures may be written only when the deployed Worker marks them (its /market/status?v=2 names dld_source) and the
 * deployed site credits Data Dubai (its /areas page or one of its scripts carries BACKUP_SITE_MARKER). Otherwise the
 * figures would appear without the credit that the CC BY 4.0 licence requires. Fails closed on any error.
 */
export async function creditLive(ctx: BackupCtx): Promise<{ worker: boolean; site: boolean }> {
  const get = async (url: string) => {
    const res = await ctx.fetch(url, { headers: { accept: '*/*' }, signal: AbortSignal.timeout(30_000) });
    return res.ok ? res.text() : '';
  };
  let worker = false;
  try {
    const s = JSON.parse(await get(WORKER_STATUS_V2_URL)) as Record<string, unknown>;
    worker = Boolean(s) && typeof s === 'object' && 'dld_source' in s;
  } catch { worker = false; }
  let site = false;
  try {
    const html = await get(SITE_AREAS_URL);
    site = html.includes(BACKUP_SITE_MARKER);
    // The page's module scripts and the chunks they import (Astro bundles lib/market.mjs into one of them).
    const queue = [...html.matchAll(/<script[^>]+src="(\/_astro\/[\w.-]+\.js)"/g)].map((m) => new URL(m[1]!, SITE_AREAS_URL).toString());
    const seen = new Set<string>();
    while (!site && queue.length && seen.size < 40) {
      const u = queue.shift()!;
      if (seen.has(u)) continue;
      seen.add(u);
      const js = await get(u);
      site = js.includes(BACKUP_SITE_MARKER);
      for (const m of js.matchAll(/["'](\.{1,2}\/[\w./-]+\.js)["']/g)) {
        const next = new URL(m[1]!, u);
        if (next.origin === new URL(SITE_AREAS_URL).origin && next.pathname.startsWith('/_astro/')) queue.push(next.toString());
      }
    }
  } catch { site = false; }
  return { worker, site };
}
