// Weekly gate for .github/workflows/market-data-sync.yml (owner EXECUTE 2026-10-17). The workflow fires twice a day
// (02:07 and 14:07 Dubai); this decides whether that run does anything. It runs on a GitHub-hosted runner with no
// secrets, straight from Node (no npm install):  node scripts/market-sync/gate.ts
//
// Owner decision 2026-12-15 (monthly website, latest figures for posts): run=true on EVERY run, so apply refreshes the
// latest figures twice a day from the backup and the snapshot copies them for posts. The website's figures change only
// once a month regardless (the Worker publishes them on the 5th). pc (decidePc) says whether the UAE PC job (the
// official Data.Dubai download, which can hold the run for up to 24 h while the PC is off) is queued: once a week, on
// Monday from 12:00 Dubai, never while the API key is refused for its quota this month, and always on a manual run.
//
// Self-contained on purpose (no imports), so Node can run it without dependencies.
import { appendFileSync } from 'node:fs';

/** The production Worker. A fixed constant: never taken from an input. */
export const STATUS_URL = 'https://ck-lead-worker.sharjeelhashmat.workers.dev/market/status';
const DUBAI_OFFSET_MS = 4 * 3600_000; // Asia/Dubai is UTC+4 all year (no daylight saving)
const WEEK_MS = 7 * 86_400_000;

/** The most recent Monday 12:00 in Dubai that is at or before `now`, as a UTC instant. 12:00, not 14:07: GitHub sometimes
 * fires the 14:07 run early (09:57 UTC on 14 Dec 2026), and that run must still open the week. */
export function weeklyCutoff(now: Date): Date {
  const local = new Date(now.getTime() + DUBAI_OFFSET_MS); // Dubai wall clock, read with getUTC*
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  const mondayLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - daysSinceMonday, 12, 0, 0, 0);
  let cutoff = mondayLocal - DUBAI_OFFSET_MS;
  if (cutoff > now.getTime()) cutoff -= WEEK_MS;
  return new Date(cutoff);
}

export interface Status { dld_synced_at: string | null; adrec_synced_at: string | null }

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** Strict shape check of /market/status: exactly the two keys, each null or an ISO instant not in the future. */
export function parseStatus(body: unknown, now: Date): Status | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  if (keys.length !== 2 || keys[0] !== 'adrec_synced_at' || keys[1] !== 'dld_synced_at') return null;
  for (const k of keys) {
    const v = o[k];
    if (v === null) continue;
    if (typeof v !== 'string' || !ISO_RE.test(v) || !(Date.parse(v) <= now.getTime() + 3600_000)) return null;
  }
  return o as unknown as Status;
}

/** Every run refreshes the latest figures (posts read them; the website is published monthly by the Worker). */
export function decide(input: { event: string }): { run: boolean; reason: string } {
  return { run: true, reason: input.event === 'workflow_dispatch' ? 'started by hand (workflow_dispatch)' : 'every run refreshes the latest figures' };
}

/** True from Monday 12:00 to Monday 23:59 Dubai: the one window a week in which a scheduled run queues the UAE PC job. */
export function inPcWindow(now: Date): boolean {
  const local = new Date(now.getTime() + DUBAI_OFFSET_MS); // Dubai wall clock, read with getUTC*
  return local.getUTCDay() === 1 && local.getUTCHours() >= 12;
}

/**
 * pc=false (the UAE PC job is not queued) on a scheduled run while Data.Dubai has refused the API key for its used-up
 * quota this calendar month (Dubai time): that job can only fail then, and when the PC is off it holds the run (and the
 * backup) for up to 24 hours in GitHub's queue. Outside the weekly window (inPcWindow) it is never queued. It is tried
 * again in the first window of each month (the quota looked monthly: it did not reset at midnight, 9 Dec 2026) and on
 * every manual run. A quota record that cannot be read counts as none (pc=true in the window). The field comes from /market/status?v=2 (dld_quota_hit_at); a Worker without it reads as null.
 */
export function decidePc(input: { event: string; now: Date; quotaHitAt: string | null }): { pc: boolean; reason: string } {
  if (input.event === 'workflow_dispatch') return { pc: true, reason: 'manual run: the UAE PC job always runs' };
  if (!inPcWindow(input.now)) return { pc: false, reason: 'not the weekly PC window (Monday from 12:00 Dubai): the backup refreshes the figures' };
  if (!input.quotaHitAt) return { pc: true, reason: 'no Data.Dubai quota refusal on record' };
  const local = new Date(input.now.getTime() + DUBAI_OFFSET_MS);
  const monthStart = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - DUBAI_OFFSET_MS;
  if (Date.parse(input.quotaHitAt) >= monthStart) {
    return { pc: false, reason: `Data.Dubai refused the key for quota at ${input.quotaHitAt} (this month): UAE PC job skipped, the backup is used; it is retried next month or on a manual run` };
  }
  return { pc: true, reason: `last quota refusal ${input.quotaHitAt} was before this month: trying the UAE PC again` };
}

/** dld_quota_hit_at from /market/status?v=2: null when missing, null, malformed or in the future (so pc stays true). */
export function parseQuotaHit(body: unknown, now: Date): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const v = (body as Record<string, unknown>).dld_quota_hit_at;
  if (typeof v !== 'string' || !ISO_RE.test(v) || !(Date.parse(v) <= now.getTime() + 3600_000)) return null;
  return v;
}

export async function readQuotaHit(fetchImpl: typeof fetch, now: Date): Promise<string | null> {
  try {
    const res = await fetchImpl(`${STATUS_URL}?v=2`, { headers: { accept: 'application/json', 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    return parseQuotaHit(await res.json(), now);
  } catch {
    return null;
  }
}

export async function readStatus(fetchImpl: typeof fetch, now: Date): Promise<Status | null> {
  try {
    const res = await fetchImpl(STATUS_URL, { headers: { accept: 'application/json', 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    return parseStatus(await res.json(), now);
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const now = new Date();
  const event = process.env.EVENT_NAME ?? '';
  const d = decide({ event });
  const p = decidePc({ event, now, quotaHitAt: event === 'workflow_dispatch' || !inPcWindow(now) ? null : await readQuotaHit(fetch, now) });
  console.log(`run=${d.run}: ${d.reason}`);
  console.log(`pc=${p.pc}: ${p.reason}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${d.run}\npc=${p.pc}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## market-data-sync gate\n\nrun=${d.run}: ${d.reason}\n\npc=${p.pc}: ${p.reason}\n`);
}

if (process.argv[1] && /gate\.ts$/.test(process.argv[1])) {
  main().catch((e) => {
    // Never block the weekly update on the gate itself: fail open.
    console.log(`run=true: gate error (${e instanceof Error ? e.message : 'unknown'}), running anyway`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'run=true\npc=false\n');
  });
}
