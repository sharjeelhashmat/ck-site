// Backup source (worker/scripts/market-sync/backup.ts, owner decision 2026-12-11): decoding and aggregating Data Dubai's
// monthly registry files, the credit gate, the SQL that writes only the months from the official cutoff on (run against
// the real migrations in an in-memory SQLite), the early stop on a spent Data.Dubai quota, and the site's credit line.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  backupMonths, backupMonthUrl, BackupAggregator, BACKUP_BUDGET_MS, BACKUP_MIN_ROWS_FULL_MONTH, BACKUP_TIMEOUT_MS, CREDIT_BUDGET_MS, creditLive, fetchMonth, readBackup, SITE_AREAS_URL, WORKER_STATUS_V2_URL,
} from '../scripts/market-sync/backup';
import { buildSql, checkSql } from '../scripts/market-sync/sql';
import { fetchPage, readDld, runApply, type Ctx } from '../scripts/market-sync/sync';
import { checkAreas } from '../scripts/market-sync/snapshot';
// @ts-expect-error plain ESM shared with the site build
import { dubaiTxCredit, renderTop, renderYtd } from '../../site/src/lib/market.mjs';

const migrations = join(import.meta.dirname, '../migrations');
function db(): DatabaseSync {
  const d = new DatabaseSync(':memory:');
  for (const f of readdirSync(migrations).filter((n) => n.endsWith('.sql')).sort()) d.exec(readFileSync(join(migrations, f), 'utf8'));
  return d;
}
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

// The documented file shape (datadubai.ae/data/dld/m/t/2026-11.json.gz, read 2026-12-11), with made-up rows.
const COLS = ['day', 'type', 'project', 'project_number', 'building', 'area', 'community', 'rooms', 'subtype', 'ptype', 'usage', 'offplan', 'sqft', 'amount_aed', 'aed_sqft', 'parking', 'metro'];
const DICT = { p: ['P'], b: ['B'], a: ['Business Bay', 'Marsa Dubai'], c: ['C'], r: ['1 B/R'], s: ['Flat'], k: ['Unit'], u: ['Residential', 'Commercial'], m: [] };
type Row = [number, string, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number];
const row = (day: number, type: string, area: number, usage: number, offplan: number, amount: number): Row => [day, type, 0, 1, 0, area, 0, 0, 0, 0, usage, offplan, 900, amount, 1000, 1, -1];
const file = (month: string, rows: unknown[]) => ({ source: 'Dubai Land Department open data, untrimmed registry rows', license: 'CC BY 4.0', month, cols: COLS, dict: DICT, types: { S: 'Sale', M: 'Mortgage', G: 'Gift' }, n: rows.length, rows });
const filler = (k: number) => Array.from({ length: k }, () => row(2, 'S', 0, 0, 0, 1_000_000));

describe('backup months and aggregation', () => {
  it('reads the current month and the three before it, never before 2025-01', () => {
    expect(backupMonths('2026-12-11')).toEqual(['2026-09', '2026-10', '2026-11', '2026-12']);
    expect(backupMonths('2025-02-03')).toEqual(['2025-01', '2025-02']);
    expect(backupMonthUrl('2026-11')).toBe('https://datadubai.ae/data/dld/m/t/2026-11.json.gz');
  });

  it('aggregates like the official path: residential sales by area and month, off-plan count, totals by group', () => {
    const a = new BackupAggregator('2026-11-20');
    a.file('2026-11', file('2026-11', [
      row(3, 'S', 0, 0, 1, 2_000_000), // Business Bay, residential, off-plan
      row(4, 'S', 0, 0, 0, 1_000_000), // Business Bay, residential, ready
      row(5, 'S', 1, 1, 0, 9_000_000), // Marsa Dubai, commercial: totals only
      row(6, 'M', 0, 0, 0, 500_000), // mortgage: totals only
      row(7, 'G', 1, 0, 0, 300_000), // gift: totals only
      row(25, 'S', 0, 0, 0, 7_000_000), // after today: skipped
      row(8, 'X', 0, 0, 0, 1), // unknown type: bad row
      [1, 2, 3], // wrong width: bad row
    ]));
    expect(a.areaMonths()).toEqual([{ area_en: 'Business Bay', month: '2026-11', res_sales_value: 3_000_000, res_sales_count: 2, res_offplan_count: 1 }]);
    expect(a.monthTotals()).toEqual([
      { month: '2026-11', trans_group: 'Gifts', value: 300_000, count: 1 },
      { month: '2026-11', trans_group: 'Mortgages', value: 500_000, count: 1 },
      { month: '2026-11', trans_group: 'Sales', value: 12_000_000, count: 3 },
    ]);
    expect(a.asOf).toBe('2026-11-07');
    expect([a.rowsTotal, a.rowsBad]).toEqual([8, 2]);
  });

  it('refuses a file of another month, a row count that does not match, or a missing column or dictionary', () => {
    const a = new BackupAggregator('2026-12-11');
    expect(() => a.file('2026-11', file('2026-10', []))).toThrow(/another month/);
    expect(() => a.file('2026-11', { ...file('2026-11', [row(1, 'S', 0, 0, 0, 1)]), n: 2 })).toThrow(/n/);
    expect(() => a.file('2026-11', { ...file('2026-11', []), cols: COLS.filter((c) => c !== 'usage') })).toThrow(/usage not found/);
    expect(() => a.file('2026-11', { ...file('2026-11', []), dict: { ...DICT, a: undefined } })).toThrow(/dictionary/);
  });
});

const gz = (o: unknown) => new Response(gzipSync(Buffer.from(JSON.stringify(o))), { headers: { 'content-type': 'application/gzip' } });
const quiet = { log: () => {}, now: () => new Date('2026-12-11T06:00:00Z'), sleep: async () => {} };

describe('backup download', () => {
  it('gunzips a raw gzip body, retries a 503, and stops on a 404 or an HTML page', async () => {
    let calls = 0;
    const ok = await fetchMonth({ ...quiet, fetch: async () => (++calls === 1 ? new Response('busy', { status: 503 }) : gz(file('2026-11', []))) }, '2026-11');
    expect([calls, (ok as { month: string }).month]).toEqual([2, '2026-11']);
    await expect(fetchMonth({ ...quiet, fetch: async () => new Response('x', { status: 404 }) }, '2026-11')).rejects.toThrow(/HTTP 404/);
    await expect(fetchMonth({ ...quiet, fetch: async () => new Response('<!doctype html>') }, '2026-11')).rejects.toThrow(/HTML/);
  });

  it('a complete month with too few rows fails the whole backup; enough rows pass', async () => {
    const serve = (k: number) => async (url: string) => gz(file(url.slice(-15, -8), url.includes('2026-12') ? [row(10, 'S', 0, 0, 0, 1)] : filler(k)));
    const thin = await readBackup({ ...quiet, fetch: serve(10) }, '2026-12-11');
    expect(thin.ok).toBe(false);
    expect(thin.error).toMatch(/only 10 rows for a complete month/);
    const good = await readBackup({ ...quiet, fetch: serve(BACKUP_MIN_ROWS_FULL_MONTH) }, '2026-12-11');
    expect([good.ok, good.firstMonth, good.asOf]).toEqual([true, '2026-09', '2026-12-10']);
    expect(good.months).toEqual({ '2026-09': 5000, '2026-10': 5000, '2026-11': 5000, '2026-12': 1 });
  });

  const files = (missing: string[], over: Record<string, () => Response> = {}) => async (url: string) => {
    const m = url.slice(-15, -8);
    return over[m]?.() ?? (missing.includes(m) ? new Response('', { status: 404 }) : gz(file(m, filler(BACKUP_MIN_ROWS_FULL_MONTH))));
  };

  it('a 404 for the current month only means "not published yet": the earlier months are still used', async () => {
    const r = await readBackup({ ...quiet, fetch: files(['2027-01']) }, '2027-01-01');
    expect([r.ok, r.asOf, r.notPublished, Object.keys(r.months).at(-1)]).toEqual([true, '2026-12-02', '2027-01', '2026-12']);
    const past = await readBackup({ ...quiet, fetch: files(['2026-12']) }, '2027-01-01');
    expect([past.ok, past.error]).toEqual([false, 'backup 2026-12: datadubai.ae/data/dld/m/t/2026-12.json.gz returned HTTP 404']);
    for (const bad of [() => new Response('', { status: 503 }), () => new Response('<html>')]) {
      expect((await readBackup({ ...quiet, fetch: files([], { '2027-01': bad }) }, '2027-01-01')).ok).toBe(false);
    }
  });

  it('a missing current month is tolerated in any month and across any year end, a missing past month never', async () => {
    for (const [today, prev] of [['2027-05-01', '2027-04'], ['2027-10-02', '2027-09'], ['2028-01-01', '2027-12'], ['2028-02-29', '2028-01'], ['2028-03-01', '2028-02']] as const) {
      const r = await readBackup({ ...quiet, fetch: files([today.slice(0, 7)]) }, today);
      expect([r.ok, r.notPublished, r.asOf], today).toEqual([true, today.slice(0, 7), `${prev}-02`]);
      expect((await readBackup({ ...quiet, fetch: files([prev]) }, today)).ok, today).toBe(false);
    }
  });

  it('time limit: answers that all hang, or fail on every try, stop inside the budgets, and the budgets fit the job', async () => {
    const limit = (ms: number) => ms / 60_000;
    for (const mode of ['hang', '503'] as const) {
      let clock = Date.parse('2027-01-10T00:00:00Z');
      const start = clock;
      const slow = { log: () => {}, now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; }, fetch: async () => {
        clock += BACKUP_TIMEOUT_MS; // every answer takes the longest a single try may take
        if (mode === 'hang') throw new DOMException('timed out', 'TimeoutError');
        return new Response('', { status: 503 });
      } };
      const r = await readBackup(slow, '2027-01-10');
      expect([r.ok, limit(clock - start) <= limit(BACKUP_BUDGET_MS + BACKUP_TIMEOUT_MS)], mode).toEqual([false, true]);
    }
    // Every month slow but fine: 4 x 110 s is within the limit.
    let t = Date.parse('2027-01-10T00:00:00Z');
    expect((await readBackup({ log: () => {}, now: () => new Date(t), sleep: async () => {}, fetch: async (u: string) => { t += 110_000; return files([])(u); } }, '2027-01-10')).ok).toBe(true);
    // The credit check walks up to 40 scripts: it stops at its own limit and answers "not live".
    let c = 0;
    const chunk = '<script type="module" src="/_astro/a.js"></script>';
    expect(await creditLive({ log: () => {}, now: () => new Date(c), fetch: async (u: string) => { c += 30_000; return new Response(u === SITE_AREAS_URL ? chunk : `import"./${c}.js"`); } })).toEqual({ worker: false, site: false });
    expect(c).toBeLessThanOrEqual(CREDIT_BUDGET_MS + 30_000);
    // apply's timeout-minutes, read from the workflow, holds both limits (one overrunning try each) and 5 minutes for the rest.
    const yml = readFileSync(join(import.meta.dirname, '../../.github/workflows/market-data-sync.yml'), 'utf8');
    for (const job of ['apply', 'apply-pc']) {
      const minutes = Number(new RegExp(`\\n  ${job}:\\n[\\s\\S]*?timeout-minutes: (\\d+)`).exec(yml)![1]);
      expect(limit(CREDIT_BUDGET_MS + 30_000 + BACKUP_BUDGET_MS + BACKUP_TIMEOUT_MS) + 5, job).toBeLessThanOrEqual(minutes);
    }
  });

  it('four files several times the real size (80,000 rows each) are read in seconds', async () => {
    const big = Array.from({ length: 80_000 }, (_, i) => row((i % 28) + 1, 'S', i % 2, 0, i % 2, 1_000_000 + i));
    const body = new Map(backupMonths('2027-01-31').map((m) => [backupMonthUrl(m), gzipSync(Buffer.from(JSON.stringify(file(m, big))))]));
    const t0 = performance.now();
    const r = await readBackup({ ...quiet, fetch: async (u: string) => new Response(new Uint8Array(body.get(u)!)) }, '2027-01-31');
    expect([r.ok, r.rowsTotal]).toEqual([true, 320_000]);
    expect(performance.now() - t0).toBeLessThan(20_000);
  }, 60_000);

  it('the credit gate: the Worker must name dld_source and the site (or a chunk its scripts import) must carry the credit', async () => {
    const pages: Record<string, string> = {
      [WORKER_STATUS_V2_URL]: JSON.stringify({ dld_synced_at: null, adrec_synced_at: null, dld_source: 'official' }),
      [SITE_AREAS_URL]: '<script type="module" src="/_astro/index.abc.js"></script>',
      'https://www.sharjeelhashmat.com/_astro/index.abc.js': 'import{a}from"./market.def.js";',
      'https://www.sharjeelhashmat.com/_astro/market.def.js': 'x="Data Dubai (datadubai.ae)"',
    };
    const fetch = async (u: string) => (u in pages ? new Response(pages[u]) : new Response('', { status: 404 }));
    expect(await creditLive({ ...quiet, fetch })).toEqual({ worker: true, site: true });
    const old: Record<string, string> = { ...pages, [WORKER_STATUS_V2_URL]: JSON.stringify({ dld_synced_at: null, adrec_synced_at: null }), 'https://www.sharjeelhashmat.com/_astro/market.def.js': 'x=1' };
    expect(await creditLive({ ...quiet, fetch: async (u: string) => (u in old ? new Response(old[u]) : new Response('', { status: 404 })) })).toEqual({ worker: false, site: false });
  });
});

// ---- SQL: official history kept, backup months replaced ----------------------------------------------------------------

const official = (runId: string, asOf: string, months: string[], startedAt = '2026-12-01T07:00:00.000Z') => buildSql({
  runId, startedAt, finishedAt: startedAt, rowsTotal: 600_000, rowsBad: 0, projects: null, adrec: null, errors: [], uuid,
  dld: {
    rowsTotal: 600_000, rowsBad: 0, asOf,
    areaMonths: months.map((m) => ({ area_en: 'Business Bay', month: m, res_sales_value: 1e9, res_sales_count: 100, res_offplan_count: 50 })),
    monthTotals: months.map((m) => ({ month: m, trans_group: 'Sales', value: 5e9, count: 900 })),
  },
});

const backupRun = (runId: string, firstMonth: string, months: string[], over: Partial<Parameters<typeof buildSql>[0]> = {}) => buildSql({
  runId, startedAt: '2026-12-11T06:00:00.000Z', finishedAt: '2026-12-11T06:05:00.000Z', rowsTotal: 60_000, rowsBad: 0, projects: null, adrec: null, errors: [],
  notes: ['official DLD not delivered (dld job: failure after starting on the UAE runner); backup written'], uuid,
  dld: {
    rowsTotal: 60_000, rowsBad: 0, asOf: '2026-12-10', backup: { firstMonth },
    areaMonths: months.map((m) => ({ area_en: 'Business Bay', month: m, res_sales_value: 2e9, res_sales_count: 200, res_offplan_count: 20 })),
    monthTotals: months.map((m) => ({ month: m, trans_group: 'Sales', value: 7e9, count: 1000 })),
  },
  ...over,
});

const months = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = new Date(`${from}-01T00:00:00Z`); d.toISOString().slice(0, 7) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) out.push(d.toISOString().slice(0, 7));
  return out;
};

describe('backup SQL', () => {
  it('keeps every month before the official cutoff, replaces the cutoff month on, records written_backup, ok, and clears the area cache', () => {
    const d = db();
    d.exec(official('off-1', '2026-11-26', months('2025-01', '2026-11')));
    expect(d.prepare("SELECT COUNT(*) AS c FROM market_cache WHERE key LIKE 'area%'").get()).not.toEqual({ c: 0 });
    d.exec(backupRun('bk-1', '2026-09', months('2026-09', '2026-12')));
    const am = d.prepare('SELECT month, res_sales_value AS v FROM dld_area_month ORDER BY month').all() as { month: string; v: number }[];
    expect(am.filter((r) => r.month < '2026-11').every((r) => r.v === 1e9)).toBe(true); // official, including Sep and Oct 2026
    expect(am.filter((r) => r.month >= '2026-11')).toEqual([{ month: '2026-11', v: 2e9 }, { month: '2026-12', v: 2e9 }]);
    expect(d.prepare("SELECT month, value FROM dld_month_totals WHERE month >= '2026-10' ORDER BY month").all()).toEqual([
      { month: '2026-10', value: 5e9 }, { month: '2026-11', value: 7e9 }, { month: '2026-12', value: 7e9 },
    ]);
    expect(d.prepare("SELECT ok, dld_written, dld_status, as_of, rows_total FROM market_sync_runs WHERE run_id = 'bk-1'").get())
      .toEqual({ ok: 1, dld_written: 1, dld_status: 'written_backup', as_of: '2026-12-10', rows_total: 60_000 });
    expect(d.prepare("SELECT COUNT(*) AS c FROM market_cache WHERE key LIKE 'area%'").get()).toEqual({ c: 0 });
    d.exec(checkSql('bk-1', 'now'));
    // A second backup run still cuts at the official month, not at its own data.
    d.exec(backupRun('bk-2', '2026-09', months('2026-09', '2026-12')));
    expect(d.prepare("SELECT COUNT(*) AS c FROM dld_area_month WHERE month < '2026-11' AND res_sales_value = 1e9").get()).toEqual({ c: 22 });
  });

  it('guard: official data older than the first backup month (a gap) or no official write at all writes nothing and fails', () => {
    const d = db();
    d.exec(official('off-1', '2026-07-31', months('2025-01', '2026-07')));
    d.exec(backupRun('bk-1', '2026-09', months('2026-09', '2026-12')));
    expect(d.prepare("SELECT ok, dld_written, dld_status FROM market_sync_runs WHERE run_id = 'bk-1'").get()).toEqual({ ok: 0, dld_written: 0, dld_status: 'guard_failed' });
    expect(d.prepare("SELECT COUNT(*) AS c FROM dld_area_month WHERE month >= '2026-08'").get()).toEqual({ c: 0 });
    expect(() => d.exec(checkSql('bk-1', 'now'))).toThrow(/CHECK constraint/);
    const e = db();
    e.exec(backupRun('bk-2', '2026-09', months('2026-09', '2026-12')));
    expect(e.prepare("SELECT dld_status FROM market_sync_runs WHERE run_id = 'bk-2'").get()).toEqual({ dld_status: 'guard_failed' });
  });

  it('the next official run compares rows_total with the last official run, not the smaller backup run', () => {
    const d = db();
    d.exec(official('off-1', '2026-11-26', months('2025-01', '2026-11'), '2026-12-09T00:00:00.000Z'));
    d.exec(backupRun('bk-1', '2026-09', months('2026-09', '2026-12')));
    d.exec(official('off-2', '2026-12-15', months('2025-01', '2026-12'), '2026-12-16T00:00:00.000Z'));
    expect(d.prepare("SELECT dld_status FROM market_sync_runs WHERE run_id = 'off-2'").get()).toEqual({ dld_status: 'written' });
    expect(d.prepare("SELECT COUNT(*) AS c FROM dld_area_month WHERE res_sales_value = 2e9").get()).toEqual({ c: 0 }); // fully official again
  });
});

// ---- apply: when the backup is used --------------------------------------------------------------------------------

describe('apply with the backup', () => {
  const adrecFeed = [{ transactionValueYtdAed: 117e9, saleValueYtdAed: 86.1e9, mortgageValueYtdAed: 25.5e9 }];
  const site = (credit: boolean) => (u: string) => {
    if (u === WORKER_STATUS_V2_URL) return new Response(JSON.stringify(credit ? { dld_synced_at: null, adrec_synced_at: null, dld_source: 'official' } : { dld_synced_at: null, adrec_synced_at: null }));
    if (u === SITE_AREAS_URL) return new Response(credit ? '<p>Data Dubai (datadubai.ae)</p>' : '<p></p>');
    if (u.startsWith('https://datadubai.ae/')) return gz(file(u.slice(-15, -8), u.includes('2026-12') ? [row(10, 'S', 0, 0, 1, 3e6)] : filler(BACKUP_MIN_ROWS_FULL_MONTH)));
    return new Response(JSON.stringify(adrecFeed));
  };
  const ctx = (credit: boolean): Ctx => ({ fetch: async (u: string | Request | URL) => site(credit)(String(u)), log: () => {}, now: () => new Date('2026-12-11T06:00:00Z'), uuid, sleep: async () => {} });

  it('dld failed on the PC and the credit is live: backup written, the official failure kept as a note, no failure, the check passes', async () => {
    const d = db();
    d.exec(official('off-1', '2026-11-26', months('2025-01', '2026-11')));
    const r = await runApply(ctx(true), readDld('nope.json', 'failure', 'true', '2026-12-11'));
    expect(r.summary.errors).toBe('none');
    d.exec(r.sql);
    const run = d.prepare('SELECT ok, dld_status, as_of, error FROM market_sync_runs WHERE run_id = ?').get(r.runId) as { ok: number; dld_status: string; as_of: string; error: string };
    expect([run.ok, run.dld_status, run.as_of]).toEqual([1, 'written_backup', '2026-12-10']);
    expect(run.error).toMatch(/official DLD not delivered \(dld job: failure after starting on the UAE runner\); backup written from Data Dubai \(datadubai\.ae\)/);
    d.exec(checkSql(r.runId, 'now'));
  });

  it('PC skipped by the gate and ADREC down: backup written, ADREC kept as a note (apply runs twice a day: no email storm)', async () => {
    const d = db();
    d.exec(official('off-1', '2026-11-26', months('2025-01', '2026-11')));
    const c = ctx(true);
    const r = await runApply({ ...c, fetch: async (u: string | Request | URL) => (String(u).includes('adrec') ? new Response('down', { status: 503 }) : c.fetch(String(u))) },
      readDld('market-dld.json', 'skipped', '', '2026-12-11'));
    expect([r.summary.errors, r.summary.dld]).toEqual(['none', 'waiting_for_runner (no UAE PC data in this job: when the PC runs, apply-pc writes its data)']);
    expect(r.summary.notes).toMatch(/adrec: .*HTTP 503 \(Abu Dhabi figures kept from the last good read\)/);
    d.exec(r.sql);
    expect(d.prepare('SELECT ok, dld_status, adrec_ok FROM market_sync_runs WHERE run_id = ?').get(r.runId)).toEqual({ ok: 1, dld_status: 'written_backup', adrec_ok: 0 });
    d.exec(checkSql(r.runId, 'now'));
  });

  const on = (now: string, adrec: unknown, missing: string[]): Ctx => ({ ...ctx(true), now: () => new Date(now), fetch: async (u: string | Request | URL) => {
    const url = String(u);
    if (url.startsWith('https://datadubai.ae/')) return missing.includes(url.slice(-15, -8)) ? new Response('', { status: 404 }) : gz(file(url.slice(-15, -8), filler(BACKUP_MIN_ROWS_FULL_MONTH)));
    return url.includes('adrec') ? new Response(JSON.stringify(adrec)) : site(true)(url);
  } });

  it('1 Jan 2027 (run 165): no January file and an unreadable ADREC answer: December is written and the check passes', async () => {
    const d = db();
    d.exec(official('off-1', '2026-11-26', months('2025-01', '2026-11')));
    const r = await runApply(on('2027-01-01T02:39:00Z', [], ['2027-01']), readDld('market-dld.json', 'skipped', '', '2027-01-01'));
    expect(r.summary.errors).toBe('none');
    expect(r.summary.notes).toMatch(/2027-01: not published yet\).*adrec: the feed is empty/);
    d.exec(r.sql);
    expect(d.prepare('SELECT ok, dld_status, as_of FROM market_sync_runs WHERE run_id = ?').get(r.runId)).toEqual({ ok: 1, dld_status: 'written_backup', as_of: '2026-12-02' });
    d.exec(checkSql(r.runId, 'now'));
  });

  /** One scheduled run on `now`; the current month's file is there unless `missing` names it. */
  const runOn = async (d: DatabaseSync, now: string, missing: string[] = []) => {
    const r = await runApply(on(now, [], missing), readDld('market-dld.json', 'skipped', '', now.slice(0, 10)));
    d.exec(r.sql);
    return { ...(d.prepare('SELECT ok, dld_status, as_of, error FROM market_sync_runs WHERE run_id = ?').get(r.runId) as { ok: number; dld_status: string; as_of: string; error: string }), summary: r.summary };
  };
  const stored = (d: DatabaseSync) => (d.prepare("SELECT month FROM dld_month_totals WHERE trans_group = 'Sales' ORDER BY month").all() as { month: string }[]).map((x) => x.month);

  it('recurrence: official data stuck in November 2026, monthly runs to March 2029 all write, December 2027 included', async () => {
    const d = db();
    d.exec(official('off-1', '2026-11-26', months('2025-01', '2026-11')));
    d.exec("UPDATE dld_month_totals SET value = 77 WHERE month = '2026-10'"); // an official month: never touched
    for (const m of months('2026-12', '2029-03')) {
      // The 1st: no file for the new month yet. The 10th: the file is there.
      for (const [day, missing] of [['01', [m]], ['10', []]] as const) {
        const r = await runOn(d, `${m}-${day}T02:39:00Z`, [...missing]);
        expect([r.ok, r.dld_status], `${m}-${day}`).toEqual([1, 'written_backup']);
      }
    }
    expect(stored(d)).toEqual(months('2025-01', '2029-03')); // no month lost, none duplicated
    expect(d.prepare("SELECT value FROM dld_month_totals WHERE month = '2026-10' AND trans_group = 'Sales'").get()).toEqual({ value: 77 });
  });

  it('the guard still refuses a real gap: the backup itself away for months, or a month missing from the store', async () => {
    const d = db();
    d.exec(official('off-1', '2026-11-26', months('2025-01', '2026-11')));
    expect((await runOn(d, '2027-01-10T02:39:00Z')).ok).toBe(1); // covers Oct to Jan
    const before = stored(d);
    expect(await runOn(d, '2027-06-10T02:39:00Z')).toMatchObject({ ok: 0, dld_status: 'guard_failed', error: expect.stringMatching(/gap before 2027-03/) });
    expect(stored(d)).toEqual(before); // nothing deleted
    expect((await runOn(d, '2027-04-10T02:39:00Z')).ok).toBe(1); // back in time: Jan to Apr joins up
    d.exec("DELETE FROM dld_month_totals WHERE month = '2026-12'");
    expect((await runOn(d, '2027-05-10T02:39:00Z')).dld_status).toBe('guard_failed');
  });

  it('a source that answers but stops moving is reported after 7 days (the run still writes)', async () => {
    const d = db();
    d.exec(official('off-1', '2026-11-26', months('2025-01', '2026-11')));
    expect((await runOn(d, '2027-01-09T02:39:00Z', ['2027-01'])).error).toMatch(/STALE DATA: the newest Dubai transaction is 2026-12-02, 38 days old \(limit 7\)/);
    expect((await runOn(d, '2027-01-09T02:39:00Z')).error).not.toMatch(/STALE/); // as_of 2 Jan: 7 days
  });

  it('the credit is not live yet: nothing from the backup is fetched or written, the official failure stands', async () => {
    const d = db();
    d.exec(official('off-1', '2026-11-26', months('2025-01', '2026-11')));
    const asked: string[] = [];
    const c = ctx(false);
    const r = await runApply({ ...c, fetch: async (u: string | Request | URL) => { asked.push(String(u)); return c.fetch(String(u)); } }, readDld('nope.json', 'failure', 'true', '2026-12-11'));
    expect(asked.some((u) => u.startsWith('https://datadubai.ae/'))).toBe(false);
    d.exec(r.sql);
    expect(d.prepare('SELECT ok, dld_status FROM market_sync_runs WHERE run_id = ?').get(r.runId)).toEqual({ ok: 0, dld_status: 'failed' });
  });
});

// ---- the Data.Dubai quota: stop at once ----------------------------------------------------------------------------

describe('spent Data.Dubai quota', () => {
  it('a 429 that says the Maximum Request Quota is exceeded stops at once (no 18-minute wait)', async () => {
    let calls = 0;
    const waits: number[] = [];
    const body = 'API Gateway encountered an error. Error Message: Invocation of the API is not allowed. Reason: You have exceeded the Maximum Request Quota.';
    const c: Ctx = { fetch: async () => { calls++; return new Response(body, { status: 429 }); }, log: () => {}, now: () => new Date(), uuid, apiKey: 'k', sleep: async (ms) => { waits.push(ms); } };
    await expect(fetchPage(c, 'https://apis.data.dubai/open/dld/x?limit=1', 'dataset 1')).rejects.toThrow(/request quota is used up/);
    expect(calls).toBe(1);
    expect(waits.filter((w) => w > 1000)).toEqual([]);
  });
});

describe('snapshot shape', () => {
  it('areas-ytd.json may carry backup_from (YYYY-MM) and nothing else new', () => {
    const body = { period: '2026-YTD11', prior_period: '2025-YTD11', first_month: '2026-01', last_month: '2026-11', prior_first_month: '2025-01', prior_last_month: '2025-11',
      dubai: { ytd: { sales_bn: 450, total_bn: 690, mortgages_bn: 185, as_of: '2026-12-10' }, top8: [{ rank: 1, area_en: 'Business Bay', label: null, value_bn: 12, share_pct: 4, change_pct: 1, prior_zero: false, offplan_pct: 50, prior_value_bn: 11 }], total_res_bn: 280, as_of: '2026-12-10' } };
    expect(checkAreas(body, new Date())).toEqual([]);
    expect(checkAreas({ ...body, backup_from: '2026-11' }, new Date())).toEqual([]);
    expect(checkAreas({ ...body, backup_from: 'Nov' }, new Date())).toEqual(['areas.backup_from: wrong type or value']);
    expect(checkAreas({ ...body, other: 1 }, new Date())).toEqual(['areas: unexpected key other']);
  });
});

// ---- Site credit line -------------------------------------------------------------------------------------------------

describe('site credit', () => {
  it('names Data Dubai and the months it supplies, only when the body says so', () => {
    expect(dubaiTxCredit('2026-01', '2026-11', '2026-11')).toBe('Dubai Land Department (DLD) Real Estate Transactions open data: Jan to Oct 2026 via Data.Dubai (Open Data Licence); Nov 2026 via the Data Dubai backup (datadubai.ae), CC BY 4.0');
    expect(dubaiTxCredit('2026-01', '2026-11', undefined)).not.toContain('datadubai');
    expect(dubaiTxCredit('2026-01', '2026-11', '<b>')).not.toContain('datadubai');
    const ytd = { sales_bn: 450, total_bn: 690, mortgages_bn: 185, as_of: '2026-12-10' };
    expect(renderYtd('dubai', { ...ytd, backup_from: '2026-11' })).toContain('Data Dubai backup (datadubai.ae), CC BY 4.0');
    expect(renderYtd('dubai', ytd)).not.toContain('datadubai');
    const top = { period: '2026-YTD11', areas: [{ rank: 1, area: 'Business Bay', label: null, value_bn: 12, share_pct: 4, change_pct: 1, prior_zero: false }] };
    expect(renderTop('dubai', { ...top, backup_from: '2026-11' })).toContain('Data Dubai backup (datadubai.ae), CC BY 4.0');
    expect(renderTop('dubai', top)).not.toContain('datadubai');
  });
});
