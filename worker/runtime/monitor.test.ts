// The Cloudflare health monitor (src/monitor.ts) against real D1 and KV in workerd: checks, alert timing (start,
// daily reminder, recovery, one email each), state only written on change, and the scheduled handler routing.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index';
import { MONITOR_BEAT_KEY, MONITOR_CRON, MONITOR_STATE_KEY, monitorBeat, runMonitor, type MonitorDeps } from '../src/monitor';

const cf = env as unknown as Env;
const T0 = new Date('2026-12-15T12:07:00Z');
const at = (h: number) => new Date(T0.getTime() + h * 3600_000);
const daysAgo = (d: number) => new Date(T0.getTime() - d * 86_400_000).toISOString();

async function syncRun(id: string, finishedAt: string, asOf: string | null = daysAgo(1).slice(0, 10)) {
  await cf.DB.prepare(`INSERT INTO market_sync_runs (run_id, started_at, finished_at, ok, dld_written, dld_status, adrec_ok, as_of)
    VALUES (?1, ?2, ?2, 1, 1, 'written_backup', 1, ?3)`).bind(id, finishedAt, asOf).run();
}

function deps(over: { now?: Date; site?: number | 'throw'; alertFails?: boolean; publish?: 'waiting' | 'throw' } = {}) {
  const mails: { subject: string; key: string }[] = [];
  const fetched: string[] = [];
  const d: MonitorDeps = {
    now: () => over.now ?? T0,
    fetch: async (u) => {
      fetched.push(u);
      if (over.site === 'throw') throw new TypeError('network');
      return new Response('x', { status: over.site ?? 200 });
    },
    db: cf.DB,
    kv: cf.KV,
    siteUrl: 'https://www.sharjeelhashmat.com/',
    alert: async (subject, _text, key) => { if (over.alertFails) throw new Error('no_email_key'); mails.push({ subject, key }); return {}; },
    sleep: async () => {},
    publish: async () => {
      if (over.publish === 'throw') throw new Error('d1 down');
      return over.publish === 'waiting' ? { status: 'waiting', month: '2026-11', detail: 'the data runs to 2026-11-29, so 2026-11 is not complete' } : { status: 'current', month: '2026-11' };
    },
  };
  return { d, mails, fetched };
}

beforeEach(async () => {
  await cf.DB.exec('DELETE FROM market_sync_runs');
  // The one-time start email has gone out (tested on its own below).
  await cf.KV.put(MONITOR_STATE_KEY, JSON.stringify({ started_at: '2026-12-15T00:07:00.000Z' }));
});

describe('first run after the deploy', () => {
  it('sends one "Health monitor is on" email with both results, then never again', async () => {
    await cf.KV.delete(MONITOR_STATE_KEY);
    await syncRun('r1', daysAgo(1));
    const { d, mails } = deps();
    expect((await runMonitor(d)).sent).toEqual(['Health monitor is on']);
    expect(mails).toEqual([{ subject: 'Health monitor is on', key: 'monitor-started-v1' }]);
    await runMonitor(deps({ now: at(0.5) }).d);
    const again = deps({ now: at(1) });
    expect((await runMonitor(again.d)).sent).toEqual([]);
  });
  it('if that email cannot be sent, the next run tries again', async () => {
    await cf.KV.delete(MONITOR_STATE_KEY);
    await syncRun('r1', daysAgo(1));
    expect((await runMonitor(deps({ alertFails: true }).d)).errors).toEqual(['start email not sent (no_email_key)']);
    expect((await runMonitor(deps({ now: at(0.5) }).d)).sent).toEqual(['Health monitor is on']);
  });
});

describe('health monitor checks', () => {
  it('all healthy: no email, no state written', async () => {
    await syncRun('r1', daysAgo(1));
    const { d, mails } = deps();
    const r = await runMonitor(d);
    expect(r.checks.map((c) => [c.name, c.ok])).toEqual([['site', true], ['market', true], ['publish', true]]);
    expect(mails).toEqual([]);
    expect(JSON.parse((await cf.KV.get(MONITOR_STATE_KEY))!)).toEqual({ started_at: '2026-12-15T00:07:00.000Z' }); // untouched
  });

  it('site: 3 attempts, then fails with the last status', async () => {
    await syncRun('r1', daysAgo(1));
    const { d, fetched } = deps({ site: 503 });
    const r = await runMonitor(d);
    expect(fetched).toHaveLength(3);
    expect(r.checks[0]).toMatchObject({ name: 'site', ok: false });
    expect(r.checks[0]!.detail).toMatch(/HTTP 503/);
  });

  it('market: the latest figures are stale after 3 days, and no write at all is a failure', async () => {
    await syncRun('r1', daysAgo(3.5));
    expect((await runMonitor(deps().d)).checks[1]).toMatchObject({ name: 'market', ok: false });
    await cf.DB.exec('DELETE FROM market_sync_runs');
    await cf.KV.delete(MONITOR_STATE_KEY);
    expect((await runMonitor(deps().d)).checks[1]!.detail).toMatch(/no successful/);
  });

  it('market: written today but the data itself stopped moving: fine at 7 days, an alert email at 8, one on recovery', async () => {
    await syncRun('r1', daysAgo(0.1), daysAgo(7).slice(0, 10));
    expect((await runMonitor(deps().d)).checks[1]).toMatchObject({ name: 'market', ok: true });
    await cf.DB.exec('DELETE FROM market_sync_runs');
    await syncRun('r2', daysAgo(0.1), daysAgo(8).slice(0, 10));
    const a = deps();
    const r = await runMonitor(a.d);
    expect([r.checks[1]!.ok, r.checks[1]!.detail]).toEqual([false, expect.stringMatching(/stopped moving.*newest transaction is 2026-12-07 \(limit 7 days\)/)]);
    expect(a.mails.map((m) => m.subject)).toEqual(['ALERT: Market data check failed']);
    await syncRun('r3', T0.toISOString());
    const b = deps({ now: at(1) });
    await runMonitor(b.d);
    expect(b.mails.map((m) => m.subject)).toEqual(['RECOVERED: Market data check']);
  });

  it('market: Abu Dhabi stale after 8 days even while Dubai is fresh', async () => {
    await cf.DB.prepare(`INSERT INTO market_sync_runs (run_id, started_at, finished_at, ok, dld_written, dld_status, adrec_ok, as_of)
      VALUES ('d1', ?1, ?1, 1, 1, 'written_backup', 0, '2026-12-14'), ('a1', ?2, ?2, 1, 0, 'failed', 1, NULL)`).bind(daysAgo(1), daysAgo(8.5)).run();
    const c = (await runMonitor(deps().d)).checks[1]!;
    expect([c.ok, c.detail]).toEqual([false, expect.stringMatching(/Abu Dhabi figures are stale/)]);
  });

  it('publish: a month that is not complete on the 5th alerts (it is never published part-way); an error alerts too', async () => {
    await syncRun('r1', daysAgo(1));
    const w = deps({ publish: 'waiting' });
    const r = await runMonitor(w.d);
    expect(r.checks[2]).toMatchObject({ name: 'publish', ok: false });
    expect(r.checks[2]!.detail).toMatch(/2026-11 is not complete.*a part month is never published/);
    expect(w.mails.map((m) => m.subject)).toEqual(['ALERT: Monthly website update check failed']);
    await cf.KV.put(MONITOR_STATE_KEY, JSON.stringify({ started_at: '2026-12-15T00:07:00.000Z' }));
    expect((await runMonitor(deps({ publish: 'throw' }).d)).checks[2]!.detail).toMatch(/the monthly update failed \(d1 down\)/);
  });
});

describe('alert timing', () => {
  it('one email when a check starts failing, none on the next run, a reminder after 24 h, one on recovery', async () => {
    await syncRun('r1', daysAgo(1));
    const a = deps({ site: 500 });
    await runMonitor(a.d);
    expect(a.mails.map((m) => m.subject)).toEqual(['ALERT: Website check failed']);

    const b = deps({ site: 500, now: at(0.5) });
    await runMonitor(b.d);
    expect(b.mails).toEqual([]);

    const c = deps({ site: 500, now: at(24) });
    await runMonitor(c.d);
    expect(c.mails.map((m) => m.subject)).toEqual(['STILL FAILING: Website check failed']);

    const ok = deps({ now: at(24.5) });
    await runMonitor(ok.d);
    expect(ok.mails.map((m) => m.subject)).toEqual(['RECOVERED: Website check']);

    const quiet = deps({ now: at(25) });
    await runMonitor(quiet.d);
    expect(quiet.mails).toEqual([]);
    expect(JSON.parse((await cf.KV.get(MONITOR_STATE_KEY))!).site).toEqual({ failing_since: null, last_alert_at: at(24).toISOString() });
  });

  it('a new failure after recovery alerts again at once', async () => {
    await syncRun('r1', daysAgo(1));
    await runMonitor(deps({ site: 500 }).d);
    await runMonitor(deps({ now: at(1) }).d);
    const again = deps({ site: 'throw', now: at(2) });
    await runMonitor(again.d);
    expect(again.mails.map((m) => m.subject)).toEqual(['ALERT: Website check failed']);
  });

  it('a failure that recovers before any email was sent sends no recovery email', async () => {
    await syncRun('r1', daysAgo(1));
    await runMonitor(deps({ site: 500, alertFails: true }).d);
    const ok = deps({ now: at(0.5) });
    await runMonitor(ok.d);
    expect(ok.mails).toEqual([]);
  });

  it('an email that cannot be sent is retried on the next run and reported as an error', async () => {
    await syncRun('r1', daysAgo(9));
    const r = await runMonitor(deps({ alertFails: true }).d);
    expect(r.errors[0]).toMatch(/market: alert not sent/);
    const next = deps({ now: at(0.5) });
    await runMonitor(next.d);
    expect(next.mails.map((m) => m.subject)).toEqual(['ALERT: Market data check failed']);
  });

  it('both checks failing: one email each, keys differ', async () => {
    await syncRun('r1', daysAgo(9));
    const x = deps({ site: 404 });
    await runMonitor(x.d);
    expect(x.mails.map((m) => m.subject).sort()).toEqual(['ALERT: Market data check failed', 'ALERT: Website check failed']);
    expect(new Set(x.mails.map((m) => m.key)).size).toBe(2);
  });
});

describe('monitor_at on /market/status?v=2 (read by the GitHub uptime check)', () => {
  const beat = async () => ((await (await worker.fetch(new Request('https://api.test/market/status?v=2'), cf)).json()) as { monitor_at: unknown }).monitor_at;
  beforeEach(async () => { await cf.KV.delete(MONITOR_BEAT_KEY); });

  it('null before the first run, then the time of the last run, also when every check fails', async () => {
    expect(await beat()).toBeNull();
    await syncRun('r1', daysAgo(1));
    await runMonitor(deps().d);
    expect(await beat()).toBe(T0.toISOString());
    await runMonitor(deps({ now: at(0.5), site: 'throw', publish: 'throw', alertFails: true }).d);
    expect(await beat()).toBe(at(0.5).toISOString());
  });
  it('a KV failure never breaks the status or the run; the plain status keeps its two keys and /health its exact body', async () => {
    const broken = { get: async () => { throw new Error('kv'); }, put: async () => { throw new Error('kv'); } } as unknown as KVNamespace;
    expect(await monitorBeat(broken)).toBeNull();
    const get = async (path: string) => (await worker.fetch(new Request(`https://api.test${path}`), { ...cf, KV: broken })).json();
    expect(await get('/market/status?v=2')).toMatchObject({ monitor_at: null, dld_quota_hit_at: null });
    expect(Object.keys((await get('/market/status')) as object)).toEqual(['dld_synced_at', 'adrec_synced_at']);
    expect(await get('/health')).toEqual({ ok: true });
    await syncRun('r1', daysAgo(1));
    expect((await runMonitor({ ...deps().d, kv: broken })).errors).toContain('beat not saved (kv)');
  });
});

describe('scheduled handler', () => {
  it('the monitor cron runs the monitor, not retention', async () => {
    await syncRun('r1', daysAgo(1));
    await cf.DB.exec('DELETE FROM retention_runs');
    const waits: Promise<unknown>[] = [];
    // No real network in tests: the global fetch is stubbed for this run (the site check then passes).
    const realFetch = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (u: RequestInfo | URL) => { asked.push(String(u)); return new Response('ok', { status: 200 }); }) as typeof fetch;
    try {
    await worker.scheduled!({ scheduledTime: Date.now(), cron: MONITOR_CRON, noRetry() {} } as ScheduledController, cf,
      { waitUntil: (p: Promise<unknown>) => waits.push(p.catch(() => undefined)), passThroughOnException() {} } as unknown as ExecutionContext);
    await Promise.all(waits);
    } finally { globalThis.fetch = realFetch; }
    expect(asked).toEqual(['https://www.sharjeelhashmat.com/']);
    expect((await cf.DB.prepare('SELECT COUNT(*) AS n FROM retention_runs').first<{ n: number }>())!.n).toBe(0);
  });
});
