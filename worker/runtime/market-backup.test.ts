// GET /market/* in workerd while the backup source (scripts/market-sync/backup.ts) fills the newest months: live bodies
// name backup_from (the first month that is not official); /market/status keeps its
// two keys and ?v=2 adds dld_source. Seeded through the same SQL the sync workflow applies.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index';
import { clearMarketMemo, DLD_QUOTA_MARKER } from '../src/market';
import { buildSql } from '../scripts/market-sync/sql';
import { OPEN_LIMITS } from './helpers';

const ORIGIN = 'https://sharjeelhashmat.com';
const cf = env as unknown as Env;
const e = () => ({ ...cf, ...OPEN_LIMITS, SITE_URL: ORIGIN, STAGING_ORIGIN: '' }) as Env;
beforeEach(() => clearMarketMemo());

let n = 0;
const uuid = () => `bk-run-${++n}`;
const months = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = new Date(`${from}-01T00:00:00Z`); d.toISOString().slice(0, 7) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) out.push(d.toISOString().slice(0, 7));
  return out;
};

async function apply(sql: string) {
  const statements = sql.split(/;\n/).map((s) => s.split('\n').filter((l) => !l.startsWith('--')).join('\n').trim()).filter(Boolean);
  await cf.DB.batch(statements.map((s) => cf.DB.prepare(s)));
}

const official = () => buildSql({
  runId: uuid(), startedAt: '2026-12-01T07:00:00.000Z', finishedAt: '2026-12-01T07:05:00.000Z', rowsTotal: 600_000, rowsBad: 0, projects: null, adrec: null, errors: [], uuid,
  dld: {
    rowsTotal: 600_000, rowsBad: 0, asOf: '2026-11-26',
    areaMonths: months('2025-01', '2026-11').flatMap((m) => [
      { area_en: 'Business Bay', month: m, res_sales_value: 1e9, res_sales_count: 100, res_offplan_count: 50 },
      { area_en: 'Marsa Dubai', month: m, res_sales_value: 0.8e9, res_sales_count: 80, res_offplan_count: 10 },
    ]),
    monthTotals: months('2025-01', '2026-11').flatMap((m) => [{ month: m, trans_group: 'Sales', value: 5e9, count: 900 }, { month: m, trans_group: 'Mortgages', value: 2e9, count: 300 }]),
  },
});

const backup = () => buildSql({
  runId: uuid(), startedAt: '2026-12-11T06:00:00.000Z', finishedAt: '2026-12-11T06:05:00.000Z', rowsTotal: 60_000, rowsBad: 0, projects: null, adrec: null, errors: [],
  notes: ['official DLD not delivered; backup written'], uuid,
  dld: {
    rowsTotal: 60_000, rowsBad: 0, asOf: '2026-12-10', backup: { firstMonth: '2026-09' },
    areaMonths: months('2026-09', '2026-12').flatMap((m) => [{ area_en: 'Business Bay', month: m, res_sales_value: 2e9, res_sales_count: 200, res_offplan_count: 20 }]),
    monthTotals: months('2026-09', '2026-12').flatMap((m) => [{ month: m, trans_group: 'Sales', value: 7e9, count: 1000 }]),
  },
});

const get = async (path: string) => {
  clearMarketMemo();
  const r = await worker.fetch(new Request(`https://api.test${path}`, { headers: { origin: ORIGIN } }), e());
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

// Storage is shared across the tests in this file: empty, then official, then backup.
describe('/market/* and the backup source', () => {
  it('before any sync: status has its two keys; ?v=2 adds dld_source null', async () => {
    expect(Object.keys((await get('/market/status')).body).sort()).toEqual(['adrec_synced_at', 'dld_synced_at']);
    expect((await get('/market/status?v=2')).body).toEqual({ dld_synced_at: null, adrec_synced_at: null, dld_source: null, dld_quota_hit_at: null, site_month: null, monitor_at: null });
  });

  it('official data: no backup_from anywhere; dld_source official', async () => {
    await apply(official());
    const ytd = await get('/market/areas?period=ytd');
    expect([ytd.status, ytd.body.period, 'backup_from' in ytd.body]).toEqual([200, '2026-YTD10', false]);
    expect((await get('/market/status?v=2')).body.dld_source).toBe('official');
    expect(Object.keys((await get('/market/status')).body).sort()).toEqual(['adrec_synced_at', 'dld_synced_at']);
  });

  it('after a backup run: the year to date runs to Nov 2026 with Nov from the backup, names backup_from', async () => {
    await apply(backup());
    const ytd = await get('/market/areas?period=ytd');
    expect([ytd.status, ytd.body.period, ytd.body.backup_from]).toEqual([200, '2026-YTD11', '2026-11']);
    const d = ytd.body.dubai as { top8: { area_en: string; value_bn: number }[]; ytd: { sales_bn: number } };
    // Business Bay: 10 official months at 1 bn plus Nov from the backup at 2 bn.
    expect(d.top8.find((a) => a.area_en === 'Business Bay')?.value_bn).toBe(12);
    // Marsa Dubai has no backup rows: Jan to Oct official only (its Nov official row was replaced by the backup month).
    expect(d.top8.find((a) => a.area_en === 'Marsa Dubai')?.value_bn).toBe(8);
    expect(d.ytd.sales_bn).toBe(64); // 1 Jan to as_of: 10 x 5 bn official + 7 bn each for the backup's Nov and Dec
    const area = await get('/market/area/Business%20Bay?period=ytd');
    expect([area.status, area.body.backup_from]).toEqual([200, '2026-11']);
    const h1 = await get('/market/areas?period=2026-H1'); // official months only
    expect([h1.status, 'backup_from' in h1.body]).toEqual([200, false]);
    expect((await get('/market/status?v=2')).body.dld_source).toBe('backup');
    expect(Object.keys((await get('/market/status')).body).sort()).toEqual(['adrec_synced_at', 'dld_synced_at']);
  });
  it('?v=2 dld_quota_hit_at: the latest run Data.Dubai refused for quota, until an official write comes after it', async () => {
    expect((await get('/market/status?v=2')).body.dld_quota_hit_at).toBeNull(); // a backup run without the refusal
    const note = `official DLD not delivered (dld_transactions: https://apis.data.dubai/... returned HTTP 429: ${DLD_QUOTA_MARKER} (not retried)); backup written`;
    for (const startedAt of ['2026-12-09T18:29:00.000Z', '2026-12-15T06:30:00.000Z']) {
      await apply(buildSql({ runId: uuid(), startedAt, finishedAt: startedAt, rowsTotal: 0, rowsBad: 0, dld: null, projects: null, adrec: null, errors: [], notes: [note], uuid, dldWaiting: true }));
    }
    expect((await get('/market/status?v=2')).body.dld_quota_hit_at).toBe('2026-12-15T06:30:00.000Z');
    expect(Object.keys((await get('/market/status')).body).sort()).toEqual(['adrec_synced_at', 'dld_synced_at']); // v1 unchanged
    // The key works again: an official write after the refusal clears it.
    const ok = official().replaceAll('2026-12-01T07:00:00.000Z', '2026-12-16T07:00:00.000Z');
    await apply(ok);
    expect((await get('/market/status?v=2')).body.dld_quota_hit_at).toBeNull();
  });
});
