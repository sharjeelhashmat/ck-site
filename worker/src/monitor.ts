// Health monitor (owner decision 2026-12-15, health check "Top 4"): GitHub's scheduled workflows ran the 30-minute
// uptime check only 10 of 336 times in a week, so the checks now also run here, on a Cloudflare Cron Trigger
// ("7,37 * * * *" in wrangler.toml). GitHub's uptime and readiness workflows stay as the backup (they also catch this
// Worker being down, which it cannot report itself).
//
// Two checks per run, read-only:
//   site     GET the public site root: 200 (up to 3 attempts, 10 s each).
//   market   the newest successful DLD write in D1 is at most 8 days old (the same rule as the sync's stale check).
// State (failing since, last alert) is kept in KV under one key. The owner gets ONE email when a check starts failing,
// a reminder at most once a day while it keeps failing, and one email when it recovers. Nothing else is sent, so the
// alerts stay far inside the email provider's daily limit. No personal data is read or sent.
import { safeError } from './log';

export const MONITOR_CRON = '7,37 * * * *';
/** The public site root, the same target as .github/uptime-targets.json. A fixed constant, never taken from input. */
export const MONITOR_SITE_URL = 'https://www.sharjeelhashmat.com/';
export const MONITOR_STATE_KEY = 'monitor:state:v1';
export const STALE_DAYS = 8;
export const REMIND_MS = 24 * 3600_000;
const ATTEMPTS = 3;
const TIMEOUT_MS = 10_000;

export type CheckName = 'site' | 'market';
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
}

const fresh = (): MonitorState => ({ site: { failing_since: null, last_alert_at: null }, market: { failing_since: null, last_alert_at: null }, started_at: null });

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
  try {
    last = (await d.db.prepare('SELECT MAX(finished_at) AS t FROM market_sync_runs WHERE dld_written = 1').first<{ t: string | null }>())?.t ?? null;
  } catch (e) {
    return { name: 'market', ok: false, detail: `D1 could not be read (${safeError(e)})` };
  }
  if (!last) return { name: 'market', ok: false, detail: 'no successful Dubai market data write recorded' };
  const ageDays = (d.now().getTime() - Date.parse(last)) / 86_400_000;
  if (!(ageDays <= STALE_DAYS)) return { name: 'market', ok: false, detail: `Dubai market data is stale: the newest write is ${last} (${ageDays.toFixed(1)} days old, limit ${STALE_DAYS})` };
  return { name: 'market', ok: true, detail: `Dubai market data fresh (${last})` };
}

async function readState(kv: KVNamespace): Promise<MonitorState> {
  try {
    const raw = await kv.get(MONITOR_STATE_KEY);
    if (!raw) return fresh();
    const s = JSON.parse(raw) as Partial<MonitorState>;
    const base = fresh();
    for (const k of ['site', 'market'] as const) if (s[k]) base[k] = { failing_since: s[k]!.failing_since ?? null, last_alert_at: s[k]!.last_alert_at ?? null };
    base.started_at = typeof s.started_at === 'string' ? s.started_at : null;
    return base;
  } catch {
    return fresh();
  }
}

const LABEL: Record<CheckName, string> = { site: 'Website', market: 'Market data' };

/** One monitor run: both checks, then at most one email per check (start, daily reminder, or recovery). */
export async function runMonitor(d: MonitorDeps): Promise<{ checks: CheckResult[]; sent: string[]; errors: string[] }> {
  const now = d.now();
  const iso = now.toISOString();
  const checks = await Promise.all([checkSite(d), checkMarket(d)]);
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
  // KV is written only when something changed (a handful of writes a week, far inside the free plan).
  if (JSON.stringify(state) !== JSON.stringify(before)) {
    try { await d.kv.put(MONITOR_STATE_KEY, JSON.stringify(state)); } catch (e) { errors.push(`state not saved (${safeError(e)})`); }
  }
  return { checks, sent, errors };
}
