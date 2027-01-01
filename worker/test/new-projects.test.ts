// New Dubai projects for posts (scripts/market-sync/new-projects.ts): counts, the turn of the year, and every doubt refused.
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkNewProjects, fetchNewProjects, LAUNCHES_URL, launchesYearUrl, REGISTER_NAME, registeredDay, SOURCES_URL } from '../scripts/market-sync/new-projects';
import { ENDPOINTS, findSecrets, writeSnapshot, type Fetched } from '../scripts/market-sync/snapshot';

const row = (registered: string, units: number | null = 100, status = 'Active') => ({ name: 'Secret Tower', developer: 'Dev LLC', where: 'Somewhere', registered, units, status });
const year = (y: number, through: string, projects: unknown[], last90?: number) =>
  ({ year: y, through, license: 'CC BY 4.0', count: projects.length, projects, ...(last90 === undefined ? {} : { registered_last_90_days: last90 }) });
const sources = (day: string) => ({ datasets: [{ name: 'DLD registered transactions', last_import: '2026-12-31' }, { name: REGISTER_NAME, last_import: day }] });
// 90 days to 31 Dec start on 3 Oct; to 27 Dec on 29 Sep.
const Y2026 = year(2026, '2026-12-31', [row('24 Dec 2026'), row('3 Oct 2026', 50), row('2 Oct 2026', 7), row('29 Sep 2026', null), row('28 Sep 2026')], 2);

const fake = (bodies: Record<string, unknown>) => {
  const asked: string[] = [];
  const f = (async (u: string) => { asked.push(u); return u in bodies ? new Response(JSON.stringify(bodies[u])) : new Response('no', { status: 404 }); }) as unknown as typeof fetch;
  return { f, asked };
};
const run = async (bodies: Record<string, unknown>, now = '2027-01-01T10:00:00Z') => JSON.parse(await fetchNewProjects(fake(bodies).f, new Date(now)));

describe('the figures', () => {
  it('counts the 90 days to the register import, not to the page\'s later "through" date, and keeps no names', async () => {
    const { f, asked } = fake({ [SOURCES_URL]: sources('2026-12-27'), [LAUNCHES_URL]: Y2026 });
    const text = await fetchNewProjects(f, new Date('2027-01-01T10:00:00Z'));
    expect(JSON.parse(text)).toMatchObject({ new_projects_90d: 4, units_90d: 157, window_start: '2026-09-29', as_of: '2026-12-27' });
    expect(text).not.toMatch(/Secret|Dev LLC|Somewhere/);
    expect(checkNewProjects(text)).not.toBeNull();
    expect(findSecrets(text, {})).toEqual([]);
    expect(asked).toEqual([SOURCES_URL, LAUNCHES_URL]); // never the /data/dld/ files
  });

  it('January: joins the year before', async () => {
    const r = await run({ [SOURCES_URL]: sources('2027-01-03'), [LAUNCHES_URL]: year(2027, '2027-01-05', [row('2 Jan 2027')], 2), [launchesYearUrl(2026)]: Y2026 }, '2027-01-06T10:00:00Z');
    expect(r).toMatchObject({ new_projects_90d: 2, as_of: '2027-01-03', window_start: '2026-10-06' });
  });

  it('reads registration dates strictly', () => {
    expect(['24 Dec 2026', '3 Oct 2026', '31 Feb 2026', '2026-12-24', '1 Foo 2026', null].map(registeredDay)).toEqual(['2026-12-24', '2026-10-03', null, null, null, null]);
  });
});

describe('any doubt is refused (the last good file then stays)', () => {
  const S = sources('2026-12-27');
  const cases: [string, Record<string, unknown>, RegExp, string?][] = [
    ['source down', {}, /404/],
    ['January without the year before', { [SOURCES_URL]: sources('2027-01-03'), [LAUNCHES_URL]: year(2027, '2027-01-05', [row('2 Jan 2027')], 1) }, /2026\.json answered 404/, '2027-01-06T10:00:00Z'],
    ['the running file still on the old year', { [SOURCES_URL]: sources('2027-01-03'), [LAUNCHES_URL]: Y2026 }, /newest file is for 2026/, '2027-01-06T10:00:00Z'],
    ['count differs from the source\'s own', { [SOURCES_URL]: S, [LAUNCHES_URL]: { ...Y2026, registered_last_90_days: 3 } }, /differs from the source/],
    ['no count of its own', { [SOURCES_URL]: S, [LAUNCHES_URL]: { ...Y2026, registered_last_90_days: undefined } }, /differs from the source/],
    ['rows cut off', { [SOURCES_URL]: S, [LAUNCHES_URL]: { ...Y2026, count: 337 } }, /count does not match/],
    ['unreadable date', { [SOURCES_URL]: S, [LAUNCHES_URL]: year(2026, '2026-12-31', [row('soon')], 1) }, /registration date/],
    ['licence changed', { [SOURCES_URL]: S, [LAUNCHES_URL]: { ...Y2026, license: 'All rights reserved' } }, /licence/],
    ['register stopped', { [SOURCES_URL]: sources('2026-11-20'), [LAUNCHES_URL]: Y2026 }, /over 30 days ago/],
    ['register gone from the sources', { [SOURCES_URL]: { datasets: [] }, [LAUNCHES_URL]: Y2026 }, /no import date/],
    ['import date in the future', { [SOURCES_URL]: sources('2027-02-01'), [LAUNCHES_URL]: Y2026 }, /future/],
  ];
  for (const [name, bodies, why, now] of cases) it(name, async () => { await expect(run(bodies, now)).rejects.toThrow(why); });
});

describe('in the snapshot', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const NOW = new Date('2027-01-01T10:00:00Z');
  const AREA = { rank: 1, area_en: 'Business Bay', label: null, value_bn: 1, share_pct: 5, offplan_pct: 50 };
  const B: Record<string, unknown> = {
    'status.json': { dld_synced_at: '2027-01-01T09:00:00.000Z', adrec_synced_at: '2027-01-01T09:00:00.000Z' },
    'areas-ytd.json': { period: '2026-YTD12', prior_period: '2025-YTD12', first_month: '2026-01', last_month: '2026-12', prior_first_month: '2025-01', prior_last_month: '2025-12', dubai: { ytd: null, top8: [{ ...AREA, change_pct: null, prior_zero: false, prior_value_bn: 1 }], total_res_bn: 20, as_of: '2026-12-31' } },
    'areas-mtd.json': { month: '2026-12', as_of: '2026-12-31', partial: false, dubai: { top8: [{ ...AREA, sales_count: 9 }], total_res_bn: 20 } },
    'launches.json': { dubai: { new_projects_90d: 66, top_areas_90d: [], active_projects: 1, as_of: '2026-12-01', source_label: 'DLD', source_url: 'https://data.dubai/en/l/467654' }, abu_dhabi: { transaction_value_bn: 2, sales_value_bn: 1, mortgage_value_bn: 1, year: 2026, as_of: '2026-12-31', source_label: 'ADREC', source_url: 'https://adrec.gov.ae/en' } },
  };
  const items: Fetched[] = ENDPOINTS.map((e) => ({ file: e.file, path: e.path, body: B[e.file], text: JSON.stringify(B[e.file]) }));
  const good = () => fetchNewProjects(fake({ [SOURCES_URL]: sources('2026-12-27'), [LAUNCHES_URL]: Y2026 }).f, NOW);

  it('written beside the Worker\'s files, which stay as they are; a failed refresh keeps the last good copy', async () => {
    const d = mkdtempSync(join(tmpdir(), 'np-')); dirs.push(d);
    const at = (f: string) => readFileSync(join(d, 'data/market', f), 'utf8');
    const text = await good();
    expect(writeSnapshot(d, items, NOW, {}, text)).toMatchObject({ changed: true, problems: [] });
    expect(at('new-projects.json')).toBe(text);
    expect(at('launches.json')).toBe(items[3]!.text);
    const m = JSON.parse(at('manifest.json'));
    expect(m.as_of_by_source).toMatchObject({ dubai_projects: '2026-12-01', dubai_new_projects: '2026-12-27' });
    expect(m.files['new-projects.json'].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(writeSnapshot(d, items, NOW, {}, null)).toEqual({ changed: false, files: [], problems: [] });
    const moved = items.map((i) => (i.file === 'status.json' ? { ...i, body: { ...(i.body as object), dld_synced_at: '2027-01-01T09:30:00.000Z' }, text: i.text.replace('09:00', '09:30') } : i));
    expect(writeSnapshot(d, moved, NOW, {}, null).changed).toBe(true);
    expect(at('new-projects.json')).toBe(text);
    expect(JSON.parse(at('manifest.json')).as_of_by_source.dubai_new_projects).toBe('2026-12-27');
  });

  it('never read yet, or a wrong shape: the Worker\'s files are still written, without it', () => {
    for (const extra of [null, '{"new_projects_90d":1}', 'x']) {
      const d = mkdtempSync(join(tmpdir(), 'np-')); dirs.push(d);
      expect(writeSnapshot(d, items, NOW, {}, extra)).toMatchObject({ changed: true, problems: [] });
      expect(existsSync(join(d, 'data/market/new-projects.json'))).toBe(false);
    }
  });
});
