// Health monitor (owner decision 2026-12-15, health check "Top 4"): GitHub's scheduled workflows ran the 30-minute
// uptime check only 10 of 336 times in a week, so the checks now also run here, on a Cloudflare Cron Trigger
// ("7,37 * * * *" in wrangler.toml). GitHub's uptime and readiness workflows stay as the backup (they also catch this
// Worker being down, which it cannot report itself).
//
// Each run first does the website's monthly update when it is due (publishMonthly in market.ts: the 5th, 09:00 Dubai),
// then three checks:
//   site     GET the public site root: 200 (up to 3 attempts, 10 s each).
//   market   the latest figures (what posts read) are fresh: the newest DLD write at most 3 days old (the sync writes
//            twice a day), the newest transaction in it at most 7 days old (a source that answers but stopped moving,
//            e.g. a month file that never appears; weekends and most holidays are shorter), and the newest Abu Dhabi
//            read at most 8 days old.
//   publish  from the 5th 09:00 Dubai the website shows the previous month; a month that is not complete yet is never
//            published, so this fails (and alerts) until the data covers it and the next run publishes.
// Every run also records its time in KV (MONITOR_BEAT_KEY), which /market/status?v=2 shows as monitor_at: GitHub's uptime check reads
// it, so a monitor that stopped running is noticed (its own emails cannot report that). 48 KV writes a day (free: 1,000).
// State (failing since, last alert) is kept in KV under one key. The owner gets ONE email when a check starts failing,
// a reminder at most once a day while it keeps failing, and one email when it recovers. Nothing else is sent, so the
// alerts stay far inside the email provider's daily limit. No personal data is read or sent.
import { safeError } from './log';

export const MONITOR_CRON = '7,37 * * * *';
/** The public site root, the same target as .github/uptime-targets.json. A fixed constant, never taken from input. */
export const MONITOR_SITE_URL = 'https://www.sharjeelhashmat.com/';
export const MONITOR_STATE_KEY = 'monitor:state:v1';
export const MONITOR_BEAT_KEY = 'monitor:beat:v1';
export const STALE_DAYS = 3;
export const AS_OF_STALE_DAYS = 7;
export const ADREC_STALE_DAYS = 8;
export const REMIND_MS = 24 * 3600_000;
const ATTEMPTS = 3;
const TIMEOUT_MS = 10_000;

export type CheckName = 'site' | 'market' | 'publish';
export interface CheckResult { name: CheckName; ok: boolean; detail: string }
export interface CheckState { failing_since: string | null; last_alert_at: string | null }
/** started_at: when the one "monitor is on" email went out (the live proof after a deploy); null until it has. */
export type MonitorState = Record<CheckName, CheckState> & { started_at: string | null };

export interface MonitorDeps {
  now: () => Date;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  db: D1Database;
  kv: KVNamespace;
  siteUrl: string;
  /** Sends one owner email; throws on failure. */
  alert: (subject: string, text: string, idempotencyKey: string) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  /** The website's monthly update (publishMonthly); its result is the publish check. */
  publish: () => Promise<{ status: 'current' | 'published' | 'waiting'; month: string; detail?: string }>;
}

const NAMES = ['site', 'market', 'publish'] as const;
const fresh = (): MonitorState => ({ site: { failing_since: null, last_alert_at: null }, market: { failing_since: null, last_alert_at: null }, publish: { failing_since: null, last_alert_at: null }, started_at: null });

export async function checkSite(d: MonitorDeps): Promise<CheckResult> {
  let last = 'no answer';
  for (let i = 0; i < ATTEMPTS; i++) {
    try {
      const res = await d.fetch(d.siteUrl, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'ck-health-monitor' } });
      if (res.status === 200) return { name: 'site', ok: true, detail: 'site root 200' };
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = e instanceof Error && e.name ? e.name : 'network error';
    }
    if (i < ATTEMPTS - 1) await (d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(2000);
  }
  return { name: 'site', ok: false, detail: `site root did not return 200 in ${ATTEMPTS} attempts (last: ${last})` };
}

export async function checkMarket(d: MonitorDeps): Promise<CheckResult> {
  let last: string | null;
  let adrec: string | null;
  let asOf: string | null;
  try {
    const r = await d.db.prepare(`SELECT (SELECT MAX(finished_at) FROM market_sync_runs WHERE dld_written = 1) AS t,
      (SELECT MAX(finished_at) FROM market_sync_runs WHERE adrec_ok = 1) AS a,
      (SELECT as_of FROM market_sync_runs WHERE dld_written = 1 ORDER BY started_at DESC LIMIT 1) AS o`).first<{ t: string | null; a: string | null; o: string | null }>();
    last = r?.t ?? null;
    adrec = r?.a ?? null;
    asOf = r?.o ?? null;
  } catch (e) {
    return { name: 'market', ok: false, detail: `D1 could not be read (${safeError(e)})` };
  }
  if (!last) return { name: 'market', ok: false, detail: 'no successful Dubai market data write recorded' };
  const days = (t: string) => (d.now().getTime() - Date.parse(t)) / 86_400_000;
  if (!(days(last) <= STALE_DAYS)) return { name: 'market', ok: false, detail: `the latest Dubai figures (what posts read) are stale: the newest write is ${last} (${days(last).toFixed(1)} days old, limit ${STALE_DAYS})` };
  if (!asOf || !(days(`${asOf}T00:00:00Z`) <= AS_OF_STALE_DAYS + 1)) return { name: 'market', ok: false, detail: `the Dubai data has stopped moving: it is still written, but its newest transaction is ${asOf ?? 'unknown'} (limit ${AS_OF_STALE_DAYS} days). A long public holiday can cause this; otherwise the source is stuck` };
  if (!adrec || !(days(adrec) <= ADREC_STALE_DAYS)) return { name: 'market', ok: false, detail: `Abu Dhabi figures are stale: the newest ADREC read is ${adrec ?? 'missing'} (limit ${ADREC_STALE_DAYS} days)` };
  return { name: 'market', ok: true, detail: `latest Dubai figures fresh (${last}), Abu Dhabi read ${adrec}` };
}

export async function checkPublish(d: MonitorDeps): Promise<CheckResult> {
  try {
    const r = await d.publish();
    if (r.status === 'waiting') return { name: 'publish', ok: false, detail: `the website should show ${r.month} since the 5th 09:00 Dubai, but it is not published: ${r.detail} (retried every 30 minutes; a part month is never published)` };
    return { name: 'publish', ok: true, detail: r.status === 'published' ? `published ${r.month} to the website now` : `the website shows ${r.month}` };
  } catch (e) {
    return { name: 'publish', ok: false, detail: `the monthly update failed (${safeError(e)})` };
  }
}

/** When the monitor last finished a run (ISO), or null: never, or KV could not be read. Never throws. */
export async function monitorBeat(kv: KVNamespace): Promise<string | null> {
  try {
    const t = await kv.get(MONITOR_BEAT_KEY);
    return t && !Number.isNaN(Date.parse(t)) ? new Date(t).toISOString() : null;
  } catch {
    return null;
  }
}

async function readState(kv: KVNamespace): Promise<MonitorState> {
  try {
    const raw = await kv.get(MONITOR_STATE_KEY);
    if (!raw) return fresh();
    const s = JSON.parse(raw) as Partial<MonitorState>;
    const base = fresh();
    for (const k of NAMES) if (s[k]) base[k] = { failing_since: s[k]!.failing_since ?? null, last_alert_at: s[k]!.last_alert_at ?? null };
    base.started_at = typeof s.started_at === 'string' ? s.started_at : null;
    return base;
  } catch {
    return fresh();
  }
}

const LABEL: Record<CheckName, string> = { site: 'Website', market: 'Market data', publish: 'Monthly website update' };

/** One monitor run: both checks, then at most one email per check (start, daily reminder, or recovery). */
export async function runMonitor(d: MonitorDeps): Promise<{ checks: CheckResult[]; sent: string[]; errors: string[] }> {
  const now = d.now();
  const iso = now.toISOString();
  // The monthly update first, so the publish check and the market check see this run's result.
  const pub = await checkPublish(d);
  const checks = [...(await Promise.all([checkSite(d), checkMarket(d)])), pub];
  const before = await readState(d.kv);
  const state: MonitorState = JSON.parse(JSON.stringify(before));
  const sent: string[] = [];
  const errors: string[] = [];
  for (const c of checks) {
    const s = state[c.name];
    let mail: { subject: string; text: string; key: string } | null = null;
    if (!c.ok) {
      if (!s.failing_since) s.failing_since = iso;
      const due = !s.last_alert_at || now.getTime() - Date.parse(s.last_alert_at) >= REMIND_MS || Date.parse(s.last_alert_at) < Date.parse(s.failing_since);
      if (due) {
        const first = !s.last_alert_at || Date.parse(s.last_alert_at) < Date.parse(s.failing_since);
        mail = {
          subject: `${first ? 'ALERT' : 'STILL FAILING'}: ${LABEL[c.name]} check failed`,
          text: `${LABEL[c.name]} check failed at ${iso}.\n\n${c.detail}\n\nFailing since ${s.failing_since}. You will get a reminder at most once a day until it recovers, and one email when it does.\n\n(Cloudflare health monitor, ck-lead-worker)`,
          key: `monitor-${c.name}-fail-${s.failing_since}-${iso.slice(0, 10)}`,
        };
      }
    } else if (s.failing_since) {
      if (s.last_alert_at && Date.parse(s.last_alert_at) >= Date.parse(s.failing_since)) {
        mail = {
          subject: `RECOVERED: ${LABEL[c.name]} check`,
          text: `${LABEL[c.name]} check is passing again at ${iso} (failing since ${s.failing_since}).\n\n${c.detail}\n\n(Cloudflare health monitor, ck-lead-worker)`,
          key: `monitor-${c.name}-ok-${s.failing_since}`,
        };
      }
      s.failing_since = null;
    }
    if (mail) {
      try {
        await d.alert(mail.subject, mail.text, mail.key);
        if (!c.ok) s.last_alert_at = iso;
        sent.push(mail.subject);
      } catch (e) {
        errors.push(`${c.name}: alert not sent (${safeError(e)})`);
      }
    }
  }
  // Once, on the first run after the deploy: one email with both results, so the owner sees the monitor works end to
  // end (site fetch, D1 read, email) without waiting for a real failure. Retried on the next run if it cannot be sent.
  if (!state.started_at) {
    const lines = checks.map((c) => `${LABEL[c.name]}: ${c.ok ? 'OK' : 'FAILING'} (${c.detail})`).join('\n');
    try {
      await d.alert('Health monitor is on', `The Cloudflare health monitor ran for the first time at ${iso}.\n\n${lines}\n\nFrom now on it checks every 30 minutes and emails only when a check fails (at most one reminder a day) and when it recovers.\n\n(Cloudflare health monitor, ck-lead-worker)`, 'monitor-started-v1');
      state.started_at = iso;
      sent.push('Health monitor is on');
    } catch (e) {
      errors.push(`start email not sent (${safeError(e)})`);
    }
  }
  // The state is written only when something changed.
  if (JSON.stringify(state) !== JSON.stringify(before)) {
    try { await d.kv.put(MONITOR_STATE_KEY, JSON.stringify(state)); } catch (e) { errors.push(`state not saved (${safeError(e)})`); }
  }
  // Last, so it means a whole run finished, whatever the checks found.
  try { await d.kv.put(MONITOR_BEAT_KEY, iso); } catch (e) { errors.push(`beat not saved (${safeError(e)})`); }
  return { checks, sent, errors };
}
