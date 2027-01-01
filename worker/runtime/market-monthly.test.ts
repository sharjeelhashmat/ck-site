// The monthly website / latest-posts split (owner decision 2026-12-15) in workerd, against real D1, seeded through the
// same SQL the sync applies. A dry run of the calendar from 15 Dec 2026 to 5 Jan 2027: the website's figures (default
// view) stay byte for byte the same inside a month, while the posts' copy (?view=latest) moves with every write; the
// website moves to the next month only from the 5th 09:00 Dubai, and never to a month the data does not fully cover.
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index';
import { clearMarketMemo, publishMonthly } from '../src/market';
import { buildSql } from '../scripts/market-sync/sql';
import { OPEN_LIMITS } from './helpers';

const ORIGIN = 'https://sharjeelhashmat.com';
const cf = env as unknown as Env;
const e = () => ({ ...cf, ...OPEN_LIMITS, SITE_URL: ORIGIN, STAGING_ORIGIN: '' }) as Env;

let n = 0;
const uuid = () => `mo-run-${++n}`;
const months = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = new Date(`${from}-01T00:00:00Z`); d.toISOString().slice(0, 7) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) out.push(d.toISOString().slice(0, 7));
  return out;
};

async function apply(sql: string) {
  const statements = sql.split(/;\n/).map((s) => s.split('\n').filter((l) => !l.startsWith('--')).join('\n').trim()).filter(Boolean);
  await cf.DB.batch(statements.map((s) => cf.DB.prepare(s)));
}

const projects = { new_projects_90d: 12, top_areas_90d: [{ area_en: 'Business Bay', count: 3 }], active_projects: 900, as_of: '2026-12-01' };
const adrec = (sales: number) => ({ transaction_value_aed: sales * 1.5, sales_value_aed: sales, mortgage_value_aed: sales / 3, year: 2026 });

const official = () => buildSql({
  runId: uuid(), startedAt: '2026-12-01T07:00:00.000Z', finishedAt: '2026-12-01T07:05:00.000Z', rowsTotal: 600_000, rowsBad: 0, projects, adrec: adrec(140e9), errors: [], uuid,
  dld: {
    rowsTotal: 600_000, rowsBad: 0, asOf: '2026-11-26',
    areaMonths: months('2025-01', '2026-11').flatMap((m) => [
      { area_en: 'Business Bay', month: m, res_sales_value: 1e9, res_sales_count: 100, res_offplan_count: 50 },
      { area_en: 'Marsa Dubai', month: m, res_sales_value: 0.8e9, res_sales_count: 80, res_offplan_count: 10 },
    ]),
    monthTotals: months('2025-01', '2026-11').flatMap((m) => [{ month: m, trans_group: 'Sales', value: 5e9, count: 900 }, { month: m, trans_group: 'Mortgages', value: 2e9, count: 300 }]),
  },
});

/** A backup run (Data Dubai) writing Nov and Dec to asOf; `nov` and `dec` are Business Bay's values for those months. */
const backup = (startedAt: string, asOf: string, nov: number, dec: number, adrecSales: number, jan = 0) => buildSql({
  runId: uuid(), startedAt, finishedAt: startedAt, rowsTotal: 60_000, rowsBad: 0, projects: null, adrec: { ...adrec(adrecSales), year: Number(startedAt.slice(0, 4)) }, errors: [],
  notes: ['official DLD not delivered; backup written'], uuid,
  dld: {
    rowsTotal: 60_000, rowsBad: 0, asOf, backup: { firstMonth: '2026-11' },
    areaMonths: [
      { area_en: 'Business Bay', month: '2026-11', res_sales_value: nov, res_sales_count: 200, res_offplan_count: 20 },
      { area_en: 'Business Bay', month: '2026-12', res_sales_value: dec, res_sales_count: 90, res_offplan_count: 9 },
      { area_en: 'Marsa Dubai', month: '2026-12', res_sales_value: 0.3e9, res_sales_count: 30, res_offplan_count: 1 },
    ],
    monthTotals: [{ month: '2026-11', trans_group: 'Sales', value: 6e9, count: 1000 }, { month: '2026-12', trans_group: 'Sales', value: dec * 3, count: 500 }, ...(jan ? [{ month: '2027-01', trans_group: 'Sales', value: jan, count: 9 }] : [])],
  },
});

const get = async (path: string) => {
  clearMarketMemo();
  const r = await worker.fetch(new Request(`https://api.test${path}`, { headers: { origin: ORIGIN } }), e());
  return { status: r.status, text: await r.text() };
};
const json = async (path: string) => JSON.parse((await get(path)).text) as Record<string, any>;
/** Everything the website reads (default view) and everything the posts' copy reads (latest view). */
const siteView = async () => [await get('/market/areas?period=ytd'), await get('/market/area/Business%20Bay?period=ytd'), await get('/market/launches')];
const postsView = async () => [await get('/market/areas?period=ytd&view=latest'), await get('/market/areas?period=mtd&view=latest'), await get('/market/launches?view=latest')];
const dubai = (iso: string) => new Date(new Date(`${iso}Z`).getTime() - 4 * 3600_000); // a Dubai wall-clock time

describe('monthly website, latest figures for posts (dry run, 15 Dec 2026 to 5 Jan 2027)', () => {
  beforeAll(async () => {
    await cf.DB.exec("DELETE FROM market_sync_runs; DELETE FROM market_cache; DELETE FROM market_stats; DELETE FROM dld_area_month; DELETE FROM dld_month_totals");
    await apply(official());
    await apply(backup('2026-12-15T06:30:00.000Z', '2026-12-14', 2e9, 0.5e9, 150e9));
  });

  let site15: { status: number; text: string }[];

  it('before the first publish (the hour after the deploy) the website gets the latest bodies, as today', async () => {
    expect((await json('/market/areas?period=ytd')).dubai.as_of).toBe('2026-12-14');
    expect((await json('/market/status?v=2')).site_month).toBeNull();
  });

  it('15 Dec: the first cron publishes November; the website stops at 30 Nov, posts run to 14 Dec', async () => {
    expect(await publishMonthly(cf.DB, dubai('2026-12-15T14:37:00'))).toEqual({ status: 'published', month: '2026-11' });
    const site = await json('/market/areas?period=ytd');
    expect([site.period, site.last_month, site.dubai.as_of, site.dubai.ytd.as_of, site.backup_from]).toEqual(['2026-YTD11', '2026-11', '2026-11-30', '2026-11-30', '2026-11']);
    expect(site.dubai.ytd.sales_bn).toBe(56); // Jan-Oct 10 x 5 bn official + Nov 6 bn backup; no December
    const latest = await json('/market/areas?period=ytd&view=latest');
    expect([latest.period, latest.dubai.as_of, latest.dubai.ytd.sales_bn]).toEqual(['2026-YTD11', '2026-12-14', 57.5]); // + Dec 1.5 bn
    const mtd = await json('/market/areas?period=mtd&view=latest');
    expect([mtd.month, mtd.as_of, mtd.partial, mtd.dubai.top8[0].area_en, mtd.backup_from]).toEqual(['2026-12', '2026-12-14', true, 'Business Bay', '2026-11']);
    expect((await get('/market/areas?period=mtd')).status).toBe(404); // the website never shows a part month
    expect((await json('/market/status?v=2')).site_month).toBe('2026-11');
    site15 = await siteView();
    expect(site15.map((r) => r.status)).toEqual([200, 200, 200]);
  });

  it('20 Dec: new data (December grows, November revised, Abu Dhabi moves): posts change, the website does not', async () => {
    const posts15 = await postsView();
    await apply(backup('2026-12-20T06:30:00.000Z', '2026-12-19', 2.1e9, 1.4e9, 158e9));
    expect(await publishMonthly(cf.DB, dubai('2026-12-20T14:37:00'))).toEqual({ status: 'current', month: '2026-11' });
    expect(await siteView()).toEqual(site15); // byte for byte
    const posts20 = await postsView();
    for (let i = 0; i < 3; i++) expect(posts20[i]!.text, `posts file ${i}`).not.toEqual(posts15[i]!.text);
    expect((await json('/market/launches?view=latest')).abu_dhabi.sales_value_bn).toBe(158);
    expect((await json('/market/launches')).abu_dhabi.sales_value_bn).toBe(150);
    expect((await json('/market/area/Business%20Bay?period=ytd&view=latest')).area.value_bn).toBe(12.1); // Nov revised to 2.1
    expect((await json('/market/area/Business%20Bay?period=ytd')).area.value_bn).toBe(12); // the website keeps 2.0
  });

  it('1 to 5 Jan: December is complete in the data, but the website waits for the fixed date (5th, 09:00 Dubai)', async () => {
    await apply(backup('2027-01-02T06:30:00.000Z', '2026-12-31', 2.1e9, 3e9, 160e9));
    for (const t of ['2027-01-01T02:07:00', '2027-01-04T23:37:00', '2027-01-05T08:59:00']) {
      expect(await publishMonthly(cf.DB, dubai(t)), t).toEqual({ status: 'current', month: '2026-11' });
    }
    expect(await siteView()).toEqual(site15);
  });

  it('5 Jan 09:00 Dubai with December NOT complete: nothing is published, the monitor gets "waiting"', async () => {
    // A data set that stops at 30 Dec (the source missed a day): never publish a part month.
    await apply(backup('2027-01-05T04:00:00.000Z', '2026-12-30', 2.1e9, 3e9, 160e9));
    const r = await publishMonthly(cf.DB, dubai('2027-01-05T09:07:00'));
    expect(r).toEqual({ status: 'waiting', month: '2026-12', detail: 'the data runs to 2026-12-30, so 2026-12 is not complete' });
    expect(await siteView()).toEqual(site15);
  });

  it('the next write covers 31 Dec: the next cron publishes December (2026-YTD12, totals to 31 Dec)', async () => {
    await apply(backup('2027-01-05T06:30:00.000Z', '2026-12-31', 2.1e9, 3.1e9, 161e9));
    expect(await publishMonthly(cf.DB, dubai('2027-01-05T10:37:00'))).toEqual({ status: 'published', month: '2026-12' });
    const site = await json('/market/areas?period=ytd');
    expect([site.period, site.dubai.as_of, site.dubai.ytd.as_of]).toEqual(['2026-YTD12', '2026-12-31', '2026-12-31']);
    // Read in January, 2026's total cannot be told from a stale one: the last December reading stays (sql.ts adrecAccepted).
    expect((await json('/market/launches')).abu_dhabi).toMatchObject({ sales_value_bn: 158, year: 2026, as_of: '2026-12-20' });
    expect((await json('/market/area/Business%20Bay?period=ytd')).area.value_bn).toBe(15.2); // 10 + 2.1 + 3.1
    expect((await get('/market/area/Nowhere?period=ytd')).status).toBe(404);
    expect(await publishMonthly(cf.DB, dubai('2027-01-05T11:07:00'))).toEqual({ status: 'current', month: '2026-12' });
  });

  it('January data arrives: posts keep the whole of 2026 under 2026-YTD12; a late publish never shows 2027 for Abu Dhabi', async () => {
    await apply(backup('2027-01-06T06:30:00.000Z', '2027-01-05', 2.1e9, 3.1e9, 2e9, 0.7e9));
    const latest = await json('/market/areas?period=ytd&view=latest');
    expect([latest.period, latest.dubai.as_of, latest.dubai.ytd]).toEqual(['2026-YTD12', '2027-01-05', { sales_bn: 65.3, total_bn: 85.3, mortgages_bn: 20, as_of: '2026-12-31' }]);
    const ad = async (view: string) => { const a = (await json(`/market/launches${view}`)).abu_dhabi; return [a.year, a.sales_value_bn]; };
    expect(await ad('?view=latest')).toEqual([2027, 2]);
    await cf.DB.exec("DELETE FROM market_cache WHERE key LIKE 'site:%'"); // December not published yet
    expect(await publishMonthly(cf.DB, dubai('2027-01-06T11:07:00'))).toEqual({ status: 'published', month: '2026-12' });
    expect(await ad('')).toEqual([2026, 158]);
    expect((await json('/market/areas?period=ytd')).dubai.ytd.sales_bn).toBe(65.3);
  });

  it('other periods and the v1 status are unchanged by the split', async () => {
    expect((await json('/market/areas?period=2026-H1')).period).toBe('2026-H1');
    expect(Object.keys(await json('/market/status')).sort()).toEqual(['adrec_synced_at', 'dld_synced_at']);
  });
});
