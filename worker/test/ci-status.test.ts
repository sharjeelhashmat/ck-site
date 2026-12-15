// Housekeeping route X (owner EXECUTE 2026-12-15): .github/scripts/ci-status.mjs writes one watched workflow's run result
// to status/<workflow>.json on the ci-status branch. Every value comes from the runner and is shape-checked; the file keeps
// the newest runs first; the checkout may hold nothing but README.md and status/<known workflow>.json.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', '..', '.github', 'scripts', 'ci-status.mjs');
interface Run { run_id: number; run_attempt: number; result: string; jobs: Record<string, string>; finished_at: string; url: string; event: string }
interface Mod {
  WORKFLOWS: string[];
  MAX_RUNS: number;
  README: string;
  overall(jobs: Record<string, string>): string;
  parseNeeds(raw: string): Record<string, string>;
  write(dir: string, workflow: string, env: Record<string, string | undefined>, now?: Date): Run;
  checkTree(dir: string): string[];
}
const mod = (await import(SCRIPT)) as Mod;

const ENV = {
  GITHUB_RUN_ID: '1234567890',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_RUN_NUMBER: '42',
  GITHUB_EVENT_NAME: 'schedule',
  GITHUB_SHA: 'a'.repeat(40),
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'owner/repo',
  NEEDS_JSON: JSON.stringify({ check: { result: 'success', outputs: {} } }),
};
const dir = () => mkdtempSync(join(tmpdir(), 'ci-status-'));
const read = (d: string, wf: string) => JSON.parse(readFileSync(join(d, 'status', `${wf}.json`), 'utf8'));

describe('ci-status overall result', () => {
  it('failure beats cancelled beats skipped-only beats success', () => {
    expect(mod.overall({ a: 'success', b: 'failure', c: 'cancelled' })).toBe('failure');
    expect(mod.overall({ a: 'success', b: 'cancelled' })).toBe('cancelled');
    expect(mod.overall({ a: 'skipped', b: 'skipped' })).toBe('skipped');
    expect(mod.overall({ a: 'success', b: 'skipped' })).toBe('success');
  });
});

describe('ci-status needs parsing', () => {
  it('reads job results and ignores outputs', () => {
    expect(mod.parseNeeds(JSON.stringify({ build: { result: 'success', outputs: { x: 'y' } }, deploy: { result: 'skipped' } }))).toEqual({ build: 'success', deploy: 'skipped' });
  });
  it.each([
    ['not json', '{'],
    ['an array', '[]'],
    ['no jobs', '{}'],
    ['an unknown result', JSON.stringify({ a: { result: 'neutral' } })],
    ['a bad job id', JSON.stringify({ 'a b': { result: 'success' } })],
  ])('refuses %s', (_n, raw) => {
    expect(() => mod.parseNeeds(raw)).toThrow();
  });
});

describe('ci-status write', () => {
  it('writes status/<workflow>.json and the README', () => {
    const d = dir();
    const run = mod.write(d, 'uptime', ENV, new Date('2026-12-15T15:00:00Z'));
    expect(run.result).toBe('success');
    const f = read(d, 'uptime');
    expect(f.workflow).toBe('uptime');
    expect(f.updated_at).toBe('2026-12-15T15:00:00.000Z');
    expect(f.latest).toEqual(f.runs[0]);
    expect(f.latest.url).toBe('https://github.com/owner/repo/actions/runs/1234567890');
    expect(f.latest.jobs).toEqual({ check: 'success' });
    expect(readFileSync(join(d, 'README.md'), 'utf8')).toBe(mod.README);
  });

  it('keeps the newest runs first, replaces a repeated attempt and caps the history', () => {
    const d = dir();
    for (let i = 1; i <= mod.MAX_RUNS + 5; i++) mod.write(d, 'uptime', { ...ENV, GITHUB_RUN_ID: String(i) }, new Date(Date.UTC(2026, 11, 15, 0, i)));
    mod.write(d, 'uptime', { ...ENV, GITHUB_RUN_ID: String(mod.MAX_RUNS + 5), NEEDS_JSON: JSON.stringify({ check: { result: 'failure' } }) });
    const f = read(d, 'uptime');
    expect(f.runs).toHaveLength(mod.MAX_RUNS);
    expect(f.runs[0].run_id).toBe(mod.MAX_RUNS + 5);
    expect(f.runs[0].result).toBe('failure');
    expect(f.runs.filter((r: Run) => r.run_id === mod.MAX_RUNS + 5)).toHaveLength(1);
    expect(f.runs[1].run_id).toBe(mod.MAX_RUNS + 4);
  });

  it('starts over when the previous file is unreadable', () => {
    const d = dir();
    mkdirSync(join(d, 'status'));
    writeFileSync(join(d, 'status', 'readiness.json'), 'not json');
    mod.write(d, 'readiness', ENV);
    expect(read(d, 'readiness').runs).toHaveLength(1);
  });

  it.each([
    ['an unknown workflow', 'ci', {}],
    ['a malformed sha', 'uptime', { GITHUB_SHA: 'zz' }],
    ['a non-numeric run id', 'uptime', { GITHUB_RUN_ID: '12;rm' }],
    ['another server', 'uptime', { GITHUB_SERVER_URL: 'https://example.com' }],
    ['a strange event name', 'uptime', { GITHUB_EVENT_NAME: 'push; x' }],
  ])('refuses %s and writes nothing', (_n, wf, extra) => {
    const d = dir();
    expect(() => mod.write(d, wf as string, { ...ENV, ...extra })).toThrow();
    expect(existsSync(join(d, 'status'))).toBe(false);
  });

  it('refuses a checkout holding anything else (market-data files never mix in)', () => {
    const d = dir();
    mkdirSync(join(d, 'data'));
    expect(mod.checkTree(d)).toEqual(['unexpected file in the ci-status checkout: data']);
    expect(() => mod.write(d, 'uptime', ENV)).toThrow(/unexpected file/);
    const e = dir();
    mkdirSync(join(e, 'status'));
    writeFileSync(join(e, 'status', 'ci.json'), '{}');
    expect(() => mod.write(e, 'uptime', ENV)).toThrow(/unexpected file in status/);
  });

  it('covers exactly the watched workflows', () => {
    expect(mod.WORKFLOWS).toEqual(['uptime', 'readiness', 'market-data-sync', 'deploy-site', 'deploy', 'deploy-staging', 'rollback']);
  });
});
