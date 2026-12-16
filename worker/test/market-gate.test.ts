// The weekly gate (worker/scripts/market-sync/gate.ts): Monday 12:00 Dubai cutoff maths, the decision, and fail-open.
import { describe, expect, it } from 'vitest';
import { decide, decidePc, inPcWindow, parseQuotaHit, parseStatus, readQuotaHit, readStatus, STATUS_URL, weeklyCutoff } from '../scripts/market-sync/gate';

// Monday 19 Oct 2026, 12:00 Dubai = 08:00 UTC. The Monday before is 12 Oct.
const MON = '2026-10-19T08:00:00.000Z';
const PREV_MON = '2026-10-12T08:00:00.000Z';
const at = (iso: string) => new Date(iso);
const status = (dld: string | null, adrec: string | null = dld) => ({ dld_synced_at: dld, adrec_synced_at: adrec });

describe('weekly cutoff: the most recent Monday 12:00 Dubai at or before now', () => {
  it('just before and just after Monday 12:00 Dubai', () => {
    expect(weeklyCutoff(at('2026-10-19T07:59:59.999Z')).toISOString()).toBe(PREV_MON);
    expect(weeklyCutoff(at('2026-10-19T08:00:00.000Z')).toISOString()).toBe(MON);
    expect(weeklyCutoff(at('2026-10-19T08:00:00.001Z')).toISOString()).toBe(MON);
  });

  it('Monday 11:59 Dubai, and the Monday 02:07 run, still belong to last week', () => {
    expect(weeklyCutoff(at('2026-10-19T07:59:00Z')).toISOString()).toBe(PREV_MON);
    expect(weeklyCutoff(at('2026-10-18T22:07:00Z')).toISOString()).toBe(PREV_MON); // Mon 02:07 Dubai, still Sunday in UTC
  });

  it('Sunday (in Dubai, and Sunday UTC that is already Monday in Dubai)', () => {
    expect(weeklyCutoff(at('2026-10-18T08:00:00Z')).toISOString()).toBe(PREV_MON); // Sun 12:00 Dubai
    expect(weeklyCutoff(at('2026-10-18T20:30:00Z')).toISOString()).toBe(PREV_MON); // Mon 00:30 Dubai
    expect(weeklyCutoff(at('2026-10-25T19:59:59Z')).toISOString()).toBe(MON); // Sun 23:59 Dubai, end of the week
  });

  it('Tuesday and later in the week, across a month end', () => {
    expect(weeklyCutoff(at('2026-10-20T10:07:00Z')).toISOString()).toBe(MON);
    expect(weeklyCutoff(at('2026-11-02T10:07:00Z')).toISOString()).toBe('2026-11-02T08:00:00.000Z');
    expect(weeklyCutoff(at('2026-11-01T12:00:00Z')).toISOString()).toBe('2026-10-26T08:00:00.000Z');
  });
});

describe('decision: every run refreshes the latest figures', () => {
  it('scheduled and manual runs always run apply', () => {
    expect(decide({ event: 'schedule' }).run).toBe(true);
    expect(decide({ event: 'workflow_dispatch' }).run).toBe(true);
  });
});

describe('the weekly PC window: Monday from 12:00 to 23:59 Dubai', () => {
  it('opens at Monday 12:00 Dubai (also for a run GitHub fires early) and closes at midnight', () => {
    expect(inPcWindow(at('2026-12-14T07:59:00Z'))).toBe(false); // Mon 11:59 Dubai
    expect(inPcWindow(at('2026-12-14T08:00:00Z'))).toBe(true);
    expect(inPcWindow(at('2026-12-14T09:57:00Z'))).toBe(true); // the 14:07 run fired 10 min early (14 Dec 2026)
    expect(inPcWindow(at('2026-12-14T19:59:00Z'))).toBe(true); // Mon 23:59 Dubai
    expect(inPcWindow(at('2026-12-14T20:00:00Z'))).toBe(false); // Tue 00:00 Dubai
    expect(inPcWindow(at('2026-12-13T22:07:00Z'))).toBe(false); // Mon 02:07 Dubai run
    expect(inPcWindow(at('2026-12-15T10:07:00Z'))).toBe(false); // Tue 14:07 Dubai
  });
});

describe('reading /market/status', () => {
  const now = at('2026-10-20T10:07:00Z');
  it('reads the fixed production URL, never an input', async () => {
    expect(STATUS_URL).toBe('https://ck-lead-worker.sharjeelhashmat.workers.dev/market/status');
    let asked = '';
    await readStatus(async (u) => { asked = String(u); return new Response(JSON.stringify(status(null, null))); }, now);
    expect(asked).toBe(STATUS_URL);
  });

  it('endpoint down, HTTP error, non-JSON, wrong shape, extra keys or a future date: null (so the gate runs)', async () => {
    const res = (body: string, s = 200) => async () => new Response(body, { status: s });
    expect(await readStatus(async () => { throw new Error('ECONNREFUSED'); }, now)).toBeNull();
    expect(await readStatus(res('{}', 503), now)).toBeNull();
    expect(await readStatus(res('<html>'), now)).toBeNull();
    expect(await readStatus(res(JSON.stringify({ dld_synced_at: null })), now)).toBeNull();
    expect(await readStatus(res(JSON.stringify({ ...status(null), extra: 1 })), now)).toBeNull();
    expect(await readStatus(res(JSON.stringify(status('yesterday'))), now)).toBeNull();
    expect(await readStatus(res(JSON.stringify(status('2027-01-01T00:00:00.000Z'))), now)).toBeNull();
    expect(await readStatus(res(JSON.stringify(status('2026-10-19T11:00:00.000Z', null))), now)).toEqual(status('2026-10-19T11:00:00.000Z', null));
  });

  it('parseStatus accepts exactly the two keys, null or ISO instants', () => {
    expect(parseStatus(status(null, '2026-10-19T11:00:00Z'), now)).toEqual(status(null, '2026-10-19T11:00:00Z'));
    expect(parseStatus([], now)).toBeNull();
    expect(parseStatus(null, now)).toBeNull();
  });
});

describe('pc: the UAE PC job only in the weekly window, and not while the key is refused for quota this month', () => {
  // Monday 14 Dec 2026, 14:07 Dubai = 10:07 UTC. December starts 30 Nov 20:00 UTC (1 Dec 00:00 Dubai).
  const now = at('2026-12-14T10:07:00Z');
  it('a quota refusal this month (Dubai time) skips the PC on a scheduled run', () => {
    expect(decidePc({ event: 'schedule', now, quotaHitAt: '2026-12-09T18:29:00.000Z' }).pc).toBe(false);
    expect(decidePc({ event: 'schedule', now, quotaHitAt: '2026-11-30T20:00:00.000Z' }).pc).toBe(false); // 1 Dec 00:00 Dubai
  });
  it('a refusal from last month: the PC is tried again (first window of the month)', () => {
    expect(decidePc({ event: 'schedule', now, quotaHitAt: '2026-11-30T19:59:59.000Z' }).pc).toBe(true);
    expect(decidePc({ event: 'schedule', now: at('2027-01-04T10:07:00Z'), quotaHitAt: '2026-12-28T08:30:00.000Z' }).pc).toBe(true);
  });
  it('no refusal on record: the PC runs in the window only; a manual run always tries it', () => {
    expect(decidePc({ event: 'schedule', now, quotaHitAt: null }).pc).toBe(true);
    expect(decidePc({ event: 'schedule', now: at('2026-12-15T10:07:00Z'), quotaHitAt: null }).pc).toBe(false); // Tuesday
    expect(decidePc({ event: 'schedule', now: at('2026-12-14T22:07:00Z'), quotaHitAt: null }).pc).toBe(false); // Tue 02:07 Dubai
    expect(decidePc({ event: 'workflow_dispatch', now: at('2026-12-15T10:07:00Z'), quotaHitAt: '2026-12-15T06:00:00.000Z' }).pc).toBe(true);
  });
  it('reads ?v=2 of the fixed URL; anything missing, odd or failing reads as null (pc stays true)', async () => {
    let asked = '';
    const hit = '2026-12-09T18:29:00.000Z';
    expect(await readQuotaHit(async (u) => { asked = String(u); return new Response(JSON.stringify({ ...status(null), dld_source: 'backup', dld_quota_hit_at: hit })); }, now)).toBe(hit);
    expect(asked).toBe(`${STATUS_URL}?v=2`);
    expect(await readQuotaHit(async () => { throw new Error('down'); }, now)).toBeNull();
    expect(await readQuotaHit(async () => new Response('{}', { status: 503 }), now)).toBeNull();
    expect(parseQuotaHit({ ...status(null), dld_source: 'backup' }, now)).toBeNull(); // Worker without the field (deployed today)
    expect(parseQuotaHit({ dld_quota_hit_at: 'yesterday' }, now)).toBeNull();
    expect(parseQuotaHit({ dld_quota_hit_at: '2027-01-01T00:00:00.000Z' }, now)).toBeNull();
    expect(parseQuotaHit([], now)).toBeNull();
  });
  it('the marker the Worker looks for is the text sync.ts writes on a quota refusal', async () => {
    const { readFileSync } = await import('node:fs');
    const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
    const marker = /export const DLD_QUOTA_MARKER = "([^"]+)";/.exec(read('../src/market.ts'))?.[1];
    expect(marker).toBe("the API key's request quota is used up");
    expect(read('../scripts/market-sync/sync.ts')).toContain(`returned HTTP 429: ${marker} (not retried)`);
  });
});
