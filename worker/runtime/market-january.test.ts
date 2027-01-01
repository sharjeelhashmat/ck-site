// The January update end to end in workerd against real D1 and KV: the sync's SQL, the Worker's publish and the health
// monitor that runs it. 31 December missing on 5 January (waiting, alert, retry), a month that never completes, the
// posts' labels meanwhile, Abu Dhabi by year, and the month and year boundaries.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index';
import { clearMarketMemo, lastCompleteMonth, publishMonthly, siteTargetMonth, ytdPeriod } from '../src/market';
import { MONITOR_STATE_KEY, runMonitor } from '../src/monitor';
import { buildSql } from '../scripts/market-sync/sql';
import { OPEN_LIMITS } from './helpers';

const cf = env as unknown as Env;
const e = () => ({ ...cf, ...OPEN_LIMITS, SITE_URL: 'https://sharjeelhashmat.com', STAGING_ORIGIN: '' }) as Env;
let n = 0;
const uuid = () => `jan-${++n}`;
const months = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = new Date(`${from}-01T00:00:00Z`); d.toISOString().slice(0, 7) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) out.push(d.toISOString().slice(0, 7));
  return out;
};
const apply = async (sql: string) => {
  await cf.DB.batch(sql.split(/;\n/).map((s) => s.split('\n').filter((l) => !l.startsWith('--')).join('\n').trim()).filter(Boolean).map((s) => cf.DB.prepare(s)));
};
const projects = { new_projects_90d: 12, top_areas_90d: [{ area_en: 'Business Bay', count: 3 }], active_projects: 900, as_of: '2026-12-01' };
type Ad = { transaction_value_aed: number; sales_value_aed: number; mortgage_value_aed: number; year: number } | null;
const ad = (year: number, total: number): Ad => ({ transaction_value_aed: total, sales_value_aed: total * 0.7, mortgage_value_aed: total * 0.3, year });
const data = (from: string, to: string, v = 1e9) => ({
  areaMonths: months(from, to).map((m) => ({ area_en: 'Business Bay', month: m, res_sales_value: v, res_sales_count: 100, res_offplan_count: 50 })),
  monthTotals: months(from, to).flatMap((m) => [{ month: m, trans_group: 'Sales', value: 5 * v, count: 900 }]),
});
const official = (asOf: string, adrec: Ad) => apply(buildSql({ runId: uuid(), startedAt: `${asOf}T20:00:00.000Z`, finishedAt: `${asOf}T20:00:00.000Z`, rowsTotal: 600_000, rowsBad: 0, projects, adrec, errors: [], uuid,
  dld: { rowsTotal: 600_000, rowsBad: 0, asOf, ...data('2025-01', asOf.slice(0, 7)) } }));
/** A backup run at `at`, data to asOf, the four months ending with at's month (as sync.ts reads them). */
const backup = (at: string, asOf: string, adrec: Ad) => {
  const first = new Date(`${at.slice(0, 7)}-01T00:00:00Z`);
  first.setUTCMonth(first.getUTCMonth() - 3);
  const firstMonth = first.toISOString().slice(0, 7);
  return apply(buildSql({ runId: uuid(), startedAt: at, finishedAt: at, rowsTotal: 60_000, rowsBad: 0, projects: null, adrec, errors: [], uuid,
    dld: { rowsTotal: 60_000, rowsBad: 0, asOf, backup: { firstMonth }, ...data(firstMonth, asOf.slice(0, 7)) } }));
};
const get = async (path: string) => { clearMarketMemo(); const r = await worker.fetch(new Request(`https://api.test${path}`), e()); return { status: r.status, text: await r.text() }; };
const json = async (path: string) => JSON.parse((await get(path)).text) as Record<string, any>;
const siteView = async () => [await get('/market/areas?period=ytd'), await get('/market/area/Business%20Bay?period=ytd'), await get('/market/launches')];
const dubai = (local: string) => new Date(Date.parse(`${local}Z`) - 4 * 3600_000);
/** The 30-minute cron at a Dubai wall-clock time: the real publish, the real checks, the emails it would send. */
const cron = async (local: string) => {
  const mails: { subject: string; text: string }[] = [];
  const now = dubai(local);
  const r = await runMonitor({ now: () => now, fetch: async () => new Response('ok'), db: cf.DB, kv: cf.KV, siteUrl: 'https://site.test/', sleep: async () => {},
    publish: () => publishMonthly(cf.DB, now), alert: async (subject, text) => { mails.push({ subject, text }); } });
  return { publish: r.checks[2]!, market: r.checks[1]!, mails };
};

beforeEach(async () => {
  await cf.DB.exec('DELETE FROM market_sync_runs; DELETE FROM market_cache; DELETE FROM market_stats; DELETE FROM dld_area_month; DELETE FROM dld_month_totals');
  await cf.KV.put(MONITOR_STATE_KEY, JSON.stringify({ started_at: '2026-12-15T00:07:00.000Z' }));
  await official('2026-11-30', ad(2026, 200e9));
  expect(await publishMonthly(cf.DB, dubai('2026-12-15T14:37:00'))).toEqual({ status: 'published', month: '2026-11' });
});

describe('5 January with 31 December missing', () => {
  it('waits, leaves the website byte for byte as it was, alerts once with the reason, and publishes on the first retry after 31 December appears', async () => {
    const site = await siteView();
    await backup('2027-01-05T02:00:00.000Z', '2026-12-30', ad(2026, 224e9));
    expect((await cron('2027-01-05T08:37:00')).mails).toEqual([]); // before 09:00: nothing due
    const first = await cron('2027-01-05T09:07:00');
    expect([first.publish.ok, first.mails.map((m) => m.subject)]).toEqual([false, ['ALERT: Monthly website update check failed']]);
    expect(first.mails[0]!.text).toMatch(/should show 2026-12.*the data runs to 2026-12-30, so 2026-12 is not complete/);
    expect(await siteView()).toEqual(site);
    expect([(await json('/market/areas?period=ytd')).period, (await json('/market/status?v=2')).site_month]).toEqual(['2026-YTD11', '2026-11']);
    expect((await cron('2027-01-05T09:37:00')).mails).toEqual([]); // one email, not one every 30 minutes

    await backup('2027-01-05T06:00:00.000Z', '2026-12-31', ad(2026, 224e9));
    const ok = await cron('2027-01-05T10:07:00');
    expect([ok.publish.ok, ok.publish.detail, ok.mails.map((m) => m.subject)]).toEqual([true, 'published 2026-12 to the website now', ['RECOVERED: Monthly website update check']]);
    const now = await json('/market/areas?period=ytd');
    expect([now.period, now.dubai.ytd.as_of, now.dubai.ytd.sales_bn]).toEqual(['2026-YTD12', '2026-12-31', 60]);
  });

  it('31 December never comes: still waiting on 20 January, a reminder a day, the data-age alert too, the website untouched', async () => {
    const site = await siteView();
    let publishMails = 0;
    for (let day = 5; day <= 20; day++) {
      const dd = String(day).padStart(2, '0');
      await backup(`2027-01-${dd}T02:00:00.000Z`, '2026-12-30', ad(2027, day * 1e9));
      const r = await cron(`2027-01-${dd}T09:07:00`);
      expect(r.publish.ok, dd).toBe(false);
      expect(r.market.ok, dd).toBe(day <= 6); // as_of 30 Dec is more than 7 days old from 7 January on
      publishMails += r.mails.filter((m) => /Monthly website update/.test(m.subject)).length;
    }
    expect(publishMails).toBe(16);
    expect(await siteView()).toEqual(site);
  });

  it('posts in that state: year to date says January to November, totals and month to date carry 30 December', async () => {
    await backup('2027-01-05T02:00:00.000Z', '2026-12-30', null);
    const y = await json('/market/areas?period=ytd&view=latest');
    expect([y.period, y.last_month, y.dubai.as_of, y.dubai.ytd.as_of, y.dubai.ytd.sales_bn]).toEqual(['2026-YTD11', '2026-11', '2026-12-30', '2026-12-30', 60]);
    const m = await json('/market/areas?period=mtd&view=latest');
    expect([m.month, m.as_of, m.partial]).toEqual(['2026-12', '2026-12-30', true]);
  });
});

describe('Abu Dhabi by year', () => {
  const abu = async (view = '') => (await json(`/market/launches${view}`)).abu_dhabi;
  it('December update after ADREC restarted: the website shows 2026 as last read, posts show 2027', async () => {
    await backup('2026-12-31T17:50:00.000Z', '2026-12-30', ad(2026, 224e9));
    await backup('2027-01-05T02:00:00.000Z', '2027-01-04', ad(2027, 2e9));
    expect((await cron('2027-01-05T09:07:00')).publish.ok).toBe(true);
    expect([(await abu()).year, (await abu()).as_of, (await abu()).transaction_value_bn]).toEqual([2026, '2026-12-31', 224]);
    expect((await abu('?view=latest')).year).toBe(2027);
  });
  it('last year\'s total still on the feed in January, revised down: never shown as 2027', async () => {
    await backup('2026-12-31T17:50:00.000Z', '2026-12-30', ad(2026, 224e9));
    await backup('2027-01-05T02:00:00.000Z', '2027-01-04', ad(2027, 221e9));
    await cron('2027-01-05T09:07:00');
    for (const v of ['', '?view=latest']) expect([(await abu(v)).year, (await abu(v)).transaction_value_bn], v).toEqual([2026, 224]);
  });
  it('nothing for the published year: the last earlier year, under its own year; nothing at all up to it: no Abu Dhabi block, Dubai still published', async () => {
    await backup('2027-02-05T02:00:00.000Z', '2027-02-03', null);
    expect((await cron('2027-02-05T09:07:00')).publish.ok).toBe(true);
    expect([(await json('/market/areas?period=ytd')).period, (await abu()).year]).toEqual(['2027-YTD01', 2026]);
    await cf.DB.exec("DELETE FROM market_cache; UPDATE market_stats SET payload_json = json_set(payload_json, '$.year', 2028) WHERE source = 'adrec_ytd'");
    expect(await publishMonthly(cf.DB, dubai('2027-02-05T09:37:00'))).toEqual({ status: 'published', month: '2027-01' });
    expect(await abu()).toBeNull();
    expect((await json('/market/launches')).dubai.active_projects).toBe(900);
  });
});

describe('boundaries', () => {
  it('a prior-year year to date asked for later in the year keeps its own totals', async () => {
    await backup('2027-01-20T02:00:00.000Z', '2027-01-19', null);
    await backup('2027-04-10T02:00:00.000Z', '2027-04-09', null);
    const d = await json('/market/areas?period=2026-YTD12&view=latest');
    expect([d.period, d.dubai.ytd]).toEqual(['2026-YTD12', { sales_bn: 60, total_bn: 60, mortgages_bn: 0, as_of: '2026-12-31' }]);
    expect((await json('/market/areas?period=2026-YTD10')).dubai.ytd).toMatchObject({ sales_bn: 50, as_of: '2026-10-31' });
    expect((await json('/market/areas?period=ytd&view=latest')).dubai.ytd).toMatchObject({ sales_bn: 20, as_of: '2027-04-09' });
  });

  it('a whole year on the backup alone, then 2027 to 2028 and leap February: every month publishes on its 5th', async () => {
    for (const m of months('2026-12', '2028-03')) {
      const last = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
      const next = new Date(Date.parse(last) + 86_400_000).toISOString().slice(0, 7);
      await backup(`${next}-01T02:00:00.000Z`, last, null); // the 1st: no file for the new month, the data ends on the last day
      const r = await cron(`${next}-05T09:07:00`);
      expect(r.publish.detail, m).toBe(`published ${m} to the website now`);
      const b = await json('/market/areas?period=ytd');
      expect([b.last_month, b.dubai.ytd.as_of, b.dubai.ytd.sales_bn], m).toEqual([m, last, 5 * Number(m.slice(5, 7))]);
    }
  });

  it('leap February and year-end dates', () => {
    expect([lastCompleteMonth('2028-02-28'), lastCompleteMonth('2028-02-29'), lastCompleteMonth('2027-02-28')]).toEqual(['2028-01', '2028-02', '2027-02']);
    expect([ytdPeriod('2027-12-31').id, ytdPeriod('2028-01-03').id]).toEqual(['2027-YTD12', '2027-YTD12']);
    expect([siteTargetMonth(dubai('2028-01-05T08:59:00')), siteTargetMonth(dubai('2028-01-05T09:00:00')), siteTargetMonth(dubai('2028-03-05T09:00:00'))]).toEqual(['2027-11', '2027-12', '2028-02']);
  });
});
