// Market-data sync (worker/scripts/market-sync): the RFC 4180 parser, filters, aggregation, the per-file sanity guard, the
// dld -> apply artifact (validated as untrusted input), SQL generation run against the real migrations in an in-memory
// SQLite, and the no-secret / no-signed-URL logging rule.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { buildArtifact, validateArtifact } from '../scripts/market-sync/artifact';
import { badRowsProblem, CsvParser, DLD_TX_COLUMNS, DldProjectsAggregator, DldTxAggregator, isoDate, parseAdrec, parseCsv, safeUrl } from '../scripts/market-sync/dld';
import { buildSql, cacheRows, checkSql, GUARD_BASELINE_FROM } from '../scripts/market-sync/sql';
import { priorPeriod, ytdPeriod } from '../src/market-core';
import { apiRecords, DLD_DATE_FILTERS, DLD_PAGE_SIZES, DLD_PROJECTS_API, DLD_RETRY_WAITS_MS, DLD_TX_API, f5SupportId, fetchPage, findDateFilter, findPageSize, pageByWindow, pageDataset, rateLimitInfo, retryAfterMs, DLD_RATE_WAITS_MS, DLD_MIN_GAP_MS, DLD_WINDOW_PAGE_SIZES, apiRequests, pageUrl, readDld, runApply, runDld, type Ctx } from '../scripts/market-sync/sync';
import { csvLine, fixtureLines, HEADER, row } from './market-fixture';

const TODAY = '2026-10-16';
const NOW = new Date('2026-10-16T02:23:00Z'); // 06:23 Dubai
const migrations = join(import.meta.dirname, '../migrations');

function db(): DatabaseSync {
  const d = new DatabaseSync(':memory:');
  for (const f of readdirSync(migrations).filter((n) => n.endsWith('.sql')).sort()) d.exec(readFileSync(join(migrations, f), 'utf8'));
  return d;
}

function aggregate(lines = fixtureLines(), eol = '\n') {
  const a = new DldTxAggregator(TODAY);
  for (const r of parseCsv(lines.join(eol))) a.record(r);
  return a;
}

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

// Runs on the post-2026-12-08 footing (the 90% guard compares only those): started after GUARD_BASELINE_FROM.
const AFTER = { startedAt: '2026-12-09T02:23:00.000Z' };

function sqlFor(a: DldTxAggregator, over: Partial<Parameters<typeof buildSql>[0]> = {}) {
  return buildSql({
    runId: uuid(), startedAt: '2026-10-16T02:23:00.000Z', finishedAt: '2026-10-16T02:30:00.000Z',
    dld: { rowsTotal: a.rowsTotal, rowsBad: a.rowsBad, asOf: a.asOf, areaMonths: a.areaMonths(), monthTotals: a.monthTotals() },
    rowsTotal: a.rowsTotal, rowsBad: a.rowsBad, projects: null, adrec: null, errors: [], uuid, ...over,
  });
}

// The real projects line shape the Coordinator saw on 2026-10-16 (Arabic replaced by "AR"): 38 fields, empty fields
// unquoted, a comma inside a quoted description. The header is synthetic: only the four column names the sync reads are
// real, at the positions this line implies; project and developer name columns are included to prove they are ignored.
const PROJECT_LINE = '"445","AR AR AR","Jabal Ali First",,,"7904755","AR","951","16","AR","121","AR","121","AR","Al Furjan","1","0","85","0","90.60000","AR","1","N/A","G+1P+10+R,Residential.The project designed.",,"529545309","AR AR 5","2744","2023-07-10","ACTIVE","AR","AR","1","950095296","AR","Trakhees","4","2026-06-15 15:24:01.000"';
const PROJECT_HEADER = Array.from({ length: 38 }, (_, i) => `col_${i}`);
Object.assign(PROJECT_HEADER, { 1: 'project_name', 2: 'area_name_en', 6: 'developer_name', 27: 'no_of_units', 28: 'project_start_date', 29: 'project_status', 37: 'load_timestamp' });
const projectLine = (status: string, start: string, area: string, units: string, loaded = '2026-06-15 15:24:01.000') =>
  PROJECT_LINE.replace('"Jabal Ali First"', `"${area}"`).replace('"2744"', `"${units}"`).replace('"2023-07-10"', `"${start}"`).replace('"ACTIVE"', `"${status}"`).replace('"2026-06-15 15:24:01.000"', `"${loaded}"`);

describe('RFC 4180 parser', () => {
  it('quoted and unquoted fields, empty unquoted fields, commas and doubled quotes inside quotes', () => {
    expect(parseCsv('"a","b, with comma",,"say ""hi""",plain,""\n')).toEqual([['a', 'b, with comma', '', 'say "hi"', 'plain', '']]);
    expect(parseCsv('a,,b\n,,\n')).toEqual([['a', '', 'b'], ['', '', '']]);
  });

  it('CRLF and LF line ends, a newline inside a quoted field, no final line end, blank lines skipped', () => {
    expect(parseCsv('"x","line1\r\nline2"\r\n"y","z"\r\n\r\nlast,row')).toEqual([['x', 'line1\r\nline2'], ['y', 'z'], ['last', 'row']]);
  });

  it('the real projects line shape: 38 fields, the quoted comma does not split', () => {
    const [r] = parseCsv(PROJECT_LINE);
    expect(r).toHaveLength(38);
    expect(r![3]).toBe('');
    expect(r![23]).toBe('G+1P+10+R,Residential.The project designed.');
    expect(r![28]).toBe('2023-07-10');
    expect(r![29]).toBe('ACTIVE');
  });

  it('stray quotes make one malformed record and parsing resumes on the next line', () => {
    expect(parseCsv('ab"c,d\n"ok",1\n"x"y,2\n"unterminated')).toEqual([null, ['ok', '1'], null, null]);
  });

  it('streams: the same records whatever the chunk boundaries (inside quotes, on "", on CRLF)', () => {
    const text = `${HEADER}\r\n${fixtureLines().slice(1, 40).join('\r\n')}\r\n"q","a ""b"" c","x\r\ny"\r\n`;
    const whole = parseCsv(text);
    for (const size of [1, 2, 3, 7, 64]) {
      const out: (string[] | null)[] = [];
      const p = new CsvParser((r) => out.push(r));
      for (let i = 0; i < text.length; i += size) p.feed(text.slice(i, i + size));
      p.end();
      expect(out).toEqual(whole);
    }
  });

  it('a byte-order mark before the header is dropped', () => {
    expect(parseCsv('﻿"area_name_en"\n')).toEqual([['area_name_en']]);
  });
});

describe('transactions', () => {
  it('reads the columns by name from the header (one constant), in any order', () => {
    expect(Object.values(DLD_TX_COLUMNS)).toEqual(['actual_worth', 'area_name_en', 'instance_date', 'master_project_en', 'procedure_area', 'property_usage_en', 'reg_type_en', 'trans_group_en']);
    expect(() => new DldTxAggregator(TODAY).record(['actual_worth', 'instance_date'])).toThrow(/area_name_en/);
  });

  it('counts records whose column count is not 47 (or that are malformed) as bad and skips them', () => {
    const a = aggregate([HEADER, row({ worth: 1e6, area: 'A', date: '2026-01-02' }), '"too","few"', 'x"y,z', row({ worth: 2e6, area: 'A', date: '2026-01-03' })]);
    expect(a.rowsTotal).toBe(4);
    expect(a.rowsBad).toBe(2);
    expect(a.areaMonths()).toEqual([{ area_en: 'A', month: '2026-01', res_sales_value: 3e6, res_sales_count: 2, res_offplan_count: 0 }]);
  });

  it('accepts unquoted and empty unquoted fields in the transactions file too', () => {
    const unquoted = row({ worth: 5e5, area: 'B', date: '2026-02-02' }).replace(/"x"/g, '').replace(/"/g, '');
    const a = aggregate([HEADER, unquoted]);
    expect(a.rowsBad).toBe(0);
    expect(a.areaMonths()[0]).toMatchObject({ area_en: 'B', res_sales_value: 5e5 });
  });

  it('a header at the top of every CSV part; CRLF files', () => {
    const a = aggregate([HEADER, row({ worth: 1, area: 'A', date: '2026-01-02' }), HEADER, row({ worth: 1, area: 'A', date: '2026-01-03' })], '\r\n');
    expect(a.rowsTotal).toBe(2);
    expect(a.rowsBad).toBe(0);
  });

  it('dates: ISO, DD-MM-YYYY and DD/MM/YYYY', () => {
    expect(isoDate('2026-03-04 00:00:00')).toBe('2026-03-04');
    expect(isoDate('04-03-2026')).toBe('2026-03-04');
    expect(isoDate('04/03/2026')).toBe('2026-03-04');
    expect(isoDate('nope')).toBeNull();
  });

  const a = aggregate();
  const am = a.areaMonths();
  const sum = (area: string, from: string, to: string) => am.filter((r) => r.area_en === area && r.month >= from && r.month <= to).reduce((s, r) => s + r.res_sales_value, 0);

  it('meta: rows_total counts every data row; as_of is the latest instance_date', () => {
    expect(a.rowsTotal).toBe(fixtureLines().length - 1);
    expect(a.rowsBad).toBe(0);
    expect(a.asOf).toBe('2026-10-09');
  });

  it('residential-sales filter: only Sales + Residential reach dld_area_month; rows before 2025 are dropped', () => {
    expect(sum('Area01', '2026-01', '2026-06')).toBe(6e6);
    expect(sum('Alpha', '2024-01', '2024-12')).toBe(0);
    expect(am.every((r) => r.month >= '2025-01')).toBe(true);
  });

  it('area-month aggregation: value, count and off-plan count', () => {
    expect(sum('Alpha', '2026-01', '2026-06')).toBe(300e6);
    expect(sum('Alpha', '2025-01', '2025-06')).toBe(150e6);
    const alphaH1 = am.filter((r) => r.area_en === 'Alpha' && r.month <= '2026-06' && r.month >= '2026-01');
    expect(alphaH1.reduce((s, r) => s + r.res_sales_count, 0)).toBe(6);
    expect(alphaH1.reduce((s, r) => s + r.res_offplan_count, 0)).toBe(3);
  });

  it('month totals: every trans_group_en, all usages', () => {
    const by = Object.fromEntries(a.monthTotals().filter((t) => t.month === '2026-01').map((t) => [t.trans_group, t]));
    expect(Object.keys(by).sort()).toEqual(['Gifts', 'Mortgages', 'Sales']);
    // Sales: Alpha 50 + Beta 30 + Gamma 20 + Delta 50 + 9 x (1 residential + 7 commercial) = 222M.
    expect(by.Sales!.value).toBe(222e6);
    expect(by.Mortgages!.value).toBe(27e6);
    expect(by.Gifts!.value).toBe(18e6);
  });
});

describe('projects', () => {
  it('counts new projects (90 days), top 5 areas (ties by name), ACTIVE-only projects and units; keeps no names', () => {
    const p = new DldProjectsAggregator(TODAY);
    const L = `${TODAY} 02:00:00.000`; // a file loaded today: the 90 days end today
    for (const r of parseCsv([csvLine(PROJECT_HEADER), projectLine('ACTIVE', '2026-10-01', 'Zeta', '100', L), projectLine('ACTIVE', '2026-09-01', 'Alpha', '50', L),
      projectLine('FINISHED', '2026-08-01', 'Alpha', '10', L), projectLine('PENDING', '2026-09-02', 'Beta', '7', L), projectLine('CONDITIONAL_ACTIVATING', '2026-01-01', 'Beta', '7', L),
      projectLine('ACTIVE', '2026-08-17', 'Zeta', '3', L), projectLine('ACTIVE', '2026-07-18', 'Old', '1', L)].join('\r\n'))) p.record(r);
    expect(p.rowsBad).toBe(0);
    const s = p.stats();
    expect(s).toEqual({
      new_projects_90d: 5,
      top_areas_90d: [{ area_en: 'Alpha', count: 2 }, { area_en: 'Zeta', count: 2 }, { area_en: 'Beta', count: 1 }],
      active_projects: 4, pipeline_units: 154, as_of: TODAY,
    });
    expect(JSON.stringify(s)).not.toMatch(/AR|Furjan|Trakhees/);
  });

  it('as_of is the latest load_timestamp, not the run date; the 90 days end at as_of', () => {
    // The real case (2026-10-17): every row loaded in 2026-06, so the data is as of June, whatever day the sync runs.
    const p = new DldProjectsAggregator(TODAY);
    for (const r of parseCsv([csvLine(PROJECT_HEADER),
      projectLine('ACTIVE', '2026-06-01', 'Alpha', '10', '2026-06-15 15:24:01.000'),
      projectLine('ACTIVE', '2026-03-23', 'Beta', '10', '2026-06-20 09:00:00.000'), // 89 days before as_of: in
      projectLine('ACTIVE', '2026-03-22', 'Gamma', '10', '2026-06-01 09:00:00.000'), // 90 days before as_of: out
      projectLine('ACTIVE', '2026-07-01', 'Delta', '10', '2026-06-02 09:00:00.000'), // after as_of: out
    ].join('\r\n'))) p.record(r);
    expect(p.stats()).toMatchObject({ as_of: '2026-06-20', new_projects_90d: 2, top_areas_90d: [{ area_en: 'Alpha', count: 1 }, { area_en: 'Beta', count: 1 }], active_projects: 4 });
  });

  it('without load_timestamp (column or values), as_of is the latest project_start_date up to today; future dates ignored', () => {
    const noCol = PROJECT_HEADER.map((c) => (c === 'load_timestamp' ? 'col_37' : c));
    const a = new DldProjectsAggregator(TODAY);
    for (const r of parseCsv([csvLine(noCol), projectLine('ACTIVE', '2026-07-01', 'Alpha', '1'), projectLine('ACTIVE', '2026-04-10', 'Beta', '1'), projectLine('PENDING', '2027-01-01', 'Gamma', '1')].join('\r\n'))) a.record(r);
    expect(a.stats()).toMatchObject({ as_of: '2026-07-01', new_projects_90d: 2 });
    const b = new DldProjectsAggregator(TODAY);
    for (const r of parseCsv([csvLine(PROJECT_HEADER), projectLine('ACTIVE', '2026-05-05', 'Alpha', '1', ''), projectLine('ACTIVE', '2026-05-01', 'Beta', '1', '2027-02-01 00:00:00.000')].join('\r\n'))) b.record(r);
    expect(b.stats().as_of).toBe('2026-05-05');
  });

  it('a file with no usable date fails rather than taking the run date', () => {
    const p = new DldProjectsAggregator(TODAY);
    for (const r of parseCsv([csvLine(PROJECT_HEADER), projectLine('ACTIVE', '', 'Alpha', '1', '')].join('\r\n'))) p.record(r);
    expect(() => p.stats()).toThrow(/no load_timestamp or project_start_date to date the file/);
  });

  it('the old split on "," would have marked the real line bad; the parser does not', () => {
    const p = new DldProjectsAggregator(TODAY);
    for (const r of parseCsv(`${csvLine(PROJECT_HEADER)}\n${PROJECT_LINE}\n`)) p.record(r);
    expect([p.rowsTotal, p.rowsBad]).toEqual([1, 0]);
    expect(PROJECT_LINE.slice(1, -1).split('","').length).not.toBe(38);
  });

  it('a missing confirmed column fails with its name', () => {
    expect(() => new DldProjectsAggregator(TODAY).record(['project_status', 'area_name_en'])).toThrow(/project_start_date, no_of_units/);
  });
});

describe('sanity guard', () => {
  it('per file: more than 1% bad rows, or no rows, blocks that file', () => {
    expect(badRowsProblem('dld_projects', 1000, 10)).toBeNull();
    expect(badRowsProblem('dld_projects', 1000, 11)).toMatch(/dld_projects: 11 bad rows of 1000 \(over 1%\)/);
    expect(badRowsProblem('dld_transactions', 0, 0)).toMatch(/no rows/);
  });

  it('rows_total below 90% of the previous run: DLD tables keep the previous data, run is not ok, events row written', () => {
    const d = db();
    d.exec(sqlFor(aggregate(), AFTER));
    const before = d.prepare('SELECT COUNT(*) AS c, SUM(res_sales_value) AS v FROM dld_area_month').get();
    d.exec(sqlFor(aggregate(fixtureLines().slice(0, 150)), { startedAt: '2026-12-10T02:23:00.000Z' }));
    expect(d.prepare('SELECT COUNT(*) AS c, SUM(res_sales_value) AS v FROM dld_area_month').get()).toEqual(before);
    const runs = d.prepare('SELECT ok, dld_written, error FROM market_sync_runs ORDER BY rowid').all() as { ok: number; dld_written: number; error: string | null }[];
    expect(runs.map((r) => [r.ok, r.dld_written])).toEqual([[1, 1], [0, 0]]);
    expect(runs[1]!.error).toMatch(/below 90% of the previous run/);
    expect(d.prepare("SELECT COUNT(*) AS c FROM events WHERE type = 'market_sync_failed'").get()).toEqual({ c: 1 });
  });

  it('the 90% guard ignores runs before GUARD_BASELINE_FROM (the full-file counts before the 2025-onward API read)', () => {
    const d = db();
    d.exec(sqlFor(aggregate(), { startedAt: '2026-12-01T06:57:00.000Z', finishedAt: '2026-12-01T07:00:00.000Z' }));
    d.exec(sqlFor(aggregate(fixtureLines().slice(0, 150))));
    const runs = d.prepare('SELECT ok, dld_written FROM market_sync_runs ORDER BY rowid').all() as { ok: number; dld_written: number }[];
    expect(runs.map((r) => [r.ok, r.dld_written])).toEqual([[1, 1], [1, 1]]);
    expect(GUARD_BASELINE_FROM).toBe('2026-12-08T14:30:00.000Z');
  });

  it('rows_total at or above 90% replaces the DLD tables in full (DELETE + INSERT)', () => {
    const d = db();
    d.exec(sqlFor(aggregate()));
    d.exec(sqlFor(aggregate(fixtureLines().filter((l) => !l.includes('"Gamma"')))));
    expect(d.prepare("SELECT COUNT(*) AS c FROM dld_area_month WHERE area_en = 'Gamma'").get()).toEqual({ c: 0 });
    expect(d.prepare("SELECT COUNT(*) AS c FROM events WHERE type = 'market_sync_failed'").get()).toEqual({ c: 0 });
  });
});

// ---- dld -> apply artifact ----

function artifactFrom(a: DldTxAggregator, over: Record<string, unknown> = {}) {
  const art = buildArtifact({
    today: TODAY, now: NOW,
    tx: { ok: true, rowsTotal: a.rowsTotal, rowsBad: a.rowsBad, asOf: a.asOf, parts: 2, areaMonths: a.areaMonths(), monthTotals: a.monthTotals() },
    projects: { ok: true, rowsTotal: 3040, rowsBad: 0, columns: PROJECT_HEADER, stats: { new_projects_90d: 12, top_areas_90d: [{ area_en: 'Palm Deira', count: 4 }], active_projects: 612, pipeline_units: 52000, as_of: TODAY } },
  });
  return JSON.parse(JSON.stringify({ ...art, ...over }));
}

describe('artifact: built on the UAE runner, validated as untrusted on the apply side', () => {
  it('a good artifact round-trips to the same aggregates', () => {
    const a = aggregate();
    const v = validateArtifact(artifactFrom(a), TODAY);
    expect(v.errors).toEqual([]);
    expect(v.tx!.areaMonths).toEqual(a.areaMonths());
    expect(v.tx!.monthTotals).toEqual(a.monthTotals());
    expect(v.projects!.active_projects).toBe(612);
    expect(v.projectsColumns).toEqual(PROJECT_HEADER);
  });

  it('carries no raw rows, names or URLs', () => {
    const s = JSON.stringify(artifactFrom(aggregate()));
    expect(s).not.toMatch(/Synthetic Master|https?:|instance_date/);
  });

  const reject = (mutate: (x: any) => void, why: RegExp) => {
    const x = artifactFrom(aggregate());
    mutate(x);
    const v = validateArtifact(x, TODAY);
    expect(v.tx).toBeNull();
    expect(v.projects).toBeNull();
    expect(v.errors.join()).toMatch(why);
  };

  it('rejects wrong types, ranges, lengths, character sets, duplicates and unexpected keys', () => {
    reject((x) => { x.v = 2; }, /version/);
    reject((x) => { x.extra = 1; }, /unexpected key/);
    reject((x) => { x.today = '2026-10-10'; }, /today/);
    reject((x) => { x.tx.rows_total = -1; }, /tx\.rows_total/);
    reject((x) => { x.tx.rows_bad = x.tx.rows_total + 1; }, /tx\.rows_bad/);
    reject((x) => { x.tx.as_of = '2026-10-17'; }, /tx\.as_of/);
    reject((x) => { x.tx.area_months[0][0] = "Area'); DROP TABLE leads;--"; }, /area_months\[0\]\.area/);
    reject((x) => { x.tx.area_months[0][0] = 'A'.repeat(81); }, /area_months\[0\]\.area/);
    reject((x) => { x.tx.area_months[0][0] = '<script>'; }, /area_months\[0\]\.area/);
    reject((x) => { x.tx.area_months[0][2] = 'NaN'; }, /area_months\[0\]\.value/);
    reject((x) => { x.tx.area_months[0][2] = 1e14; }, /area_months\[0\]\.value/);
    reject((x) => { x.tx.area_months[0][4] = x.tx.area_months[0][3] + 1; }, /offplan/);
    reject((x) => { x.tx.area_months[0][1] = '2026-13'; }, /month/);
    reject((x) => { x.tx.area_months[0][1] = '2024-12'; }, /out of range/);
    reject((x) => { x.tx.area_months.push(x.tx.area_months[0]); }, /duplicate/);
    reject((x) => { x.tx.month_totals[0][1] = 'Sales<b>'; }, /month_totals\[0\]\.group/);
    reject((x) => { x.projects.stats.top_areas_90d.push(...Array(5).fill({ area_en: 'X', count: 1 })); }, /top_areas_90d/);
    reject((x) => { x.projects.stats.project_name = 'Secret Tower'; }, /unexpected key/);
    reject((x) => { x.projects.columns = ['ok', 'bad;column']; }, /projects\.columns\[1\]/);
  });

  it('re-applies the 1% bad-row guard per file instead of trusting the producer', () => {
    const x = artifactFrom(aggregate());
    x.tx.rows_bad = Math.floor(x.tx.rows_total * 0.02);
    x.projects.rows_bad = 100;
    const v = validateArtifact(x, TODAY);
    expect(v.tx).toBeNull();
    expect(v.projects).toBeNull();
    expect(v.errors.join(' | ')).toMatch(/dld_transactions: \d+ bad rows of \d+ \(over 1%\) \| dld_projects: 100 bad rows of 3040 \(over 1%\)/);
  });

  it('a failure reported by the dld job is recorded (cleaned: no URLs, ASCII, one line)', () => {
    const x = artifactFrom(aggregate());
    x.tx = { ok: false, rows_total: 0, rows_bad: 0, error: 'listing https://data.dubai/o/x?sig=SECRET returned HTTP 403\nRequest Rejected' };
    const v = validateArtifact(x, TODAY);
    expect(v.tx).toBeNull();
    expect(v.errors[0]).toBe('dld job: listing data.dubai/o/x returned HTTP 403 Request Rejected');
  });

  it('classification: success -> validated; not success and never started -> waiting; not success after starting -> failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ck-dld-'));
    const ok = join(dir, 'ok.json');
    writeFileSync(ok, JSON.stringify(artifactFrom(aggregate())));
    // success: the artifact is read and validated (started is always true then; it is not needed).
    const good = readDld(ok, 'success', 'true', TODAY);
    expect([good.errors, good.waiting, good.tx !== null]).toEqual([[], undefined, true]);
    // Never reached the PC: waiting, whatever GitHub reports for an expired or skipped queued job (success included:
    // the job has continue-on-error, so an expired queue can be reported as success).
    for (const result of ['cancelled', 'skipped', 'failure', 'success', '']) {
      const w = readDld(ok, result, '', TODAY);
      expect([w.waiting, w.errors, w.tx], result).toEqual([true, [], null]);
    }
    // Started on the PC, then did not succeed: a failure.
    for (const result of ['failure', 'cancelled']) {
      const f = readDld(ok, result, 'true', TODAY);
      expect([f.waiting, f.tx, f.errors], result).toEqual([undefined, null, [`dld job: ${result} after starting on the UAE runner`]]);
    }
    expect(readDld(ok, 'odd', 'true', TODAY).errors[0]).toMatch(/unknown result after starting/);
  });

  it('apply side: a missing, oversized or non-JSON artifact after a successful dld job is a failure with the reason', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ck-dld-'));
    expect(readDld(join(dir, 'missing.json'), 'success', 'true', TODAY).errors[0]).toMatch(/no artifact/);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{not json');
    expect(readDld(bad, 'success', 'true', TODAY).errors[0]).toMatch(/not JSON/);
    const big = join(dir, 'big.json');
    writeFileSync(big, ' '.repeat(10 * 1024 * 1024 + 1));
    expect(readDld(big, 'success', 'true', TODAY).errors[0]).toMatch(/too large/);
  });
});

describe('SQL generation', () => {
  it('quotes values, writes a run row, and the check passes only for an ok run', () => {
    const d = db();
    const a = aggregate([HEADER, row({ worth: 1e6, area: "O'Neil Area", date: '2026-02-01' })]);
    d.exec(sqlFor(a, { runId: 'run-ok' }));
    expect(d.prepare('SELECT area_en FROM dld_area_month').all()).toEqual([{ area_en: "O'Neil Area" }]);
    d.exec(checkSql('run-ok', '2026-10-16T02:31:00Z'));
    expect(() => d.exec(checkSql('missing-run', '2026-10-16T02:31:00Z'))).toThrow(/CHECK constraint/);
  });

  it('dld job failed after starting on the PC: ADREC is still written, a failure row and event are recorded, Dubai keeps its last data, the check fails', async () => {
    const d = db();
    d.exec(sqlFor(aggregate()));
    const count = d.prepare('SELECT COUNT(*) AS c FROM dld_area_month').get();
    const adrecFeed = [{ transactionValueYtdAed: 117e9, saleValueYtdAed: 86.1e9, mortgageValueYtdAed: 25.5e9, fdiValueYtdAed: 1 }];
    const ctx: Ctx = { fetch: async () => new Response(JSON.stringify(adrecFeed)), log: () => {}, now: () => NOW, uuid };
    const r = await runApply(ctx, readDld('nope.json', 'failure', 'true', TODAY));
    d.exec(r.sql);
    expect(d.prepare('SELECT COUNT(*) AS c FROM dld_area_month').get()).toEqual(count);
    expect(d.prepare("SELECT COUNT(*) AS c FROM market_stats WHERE source = 'adrec_ytd'").get()).toEqual({ c: 1 });
    expect(d.prepare('SELECT ok, dld_written, dld_status, error FROM market_sync_runs WHERE run_id = ?').get(r.runId)).toEqual({ ok: 0, dld_written: 0, dld_status: 'failed', error: 'dld job: failure after starting on the UAE runner; backup not used: the Data Dubai credit is not live yet on the deployed Worker and site' });
    expect(d.prepare("SELECT COUNT(*) AS c FROM events WHERE type = 'market_sync_failed'").get()).toEqual({ c: 1 });
    expect(() => d.exec(checkSql(r.runId, 'now'))).toThrow(/CHECK constraint/);
  });

  for (const result of ['cancelled', 'skipped', 'failure']) {
    it(`dld job ${result} without ever starting (UAE PC offline, queue expired): ADREC written, DLD "waiting_for_runner", no failure, the check passes`, async () => {
      const d = db();
      d.exec(sqlFor(aggregate()));
      const count = d.prepare('SELECT COUNT(*) AS c FROM dld_area_month').get();
      const adrecFeed = [{ transactionValueYtdAed: 117e9, saleValueYtdAed: 86.1e9, mortgageValueYtdAed: 25.5e9 }];
      const ctx: Ctx = { fetch: async () => new Response(JSON.stringify(adrecFeed)), log: () => {}, now: () => NOW, uuid };
      const r = await runApply(ctx, readDld('market-dld.json', result, '', TODAY));
      expect(r.summary.errors).toBe('none');
      d.exec(r.sql);
      expect(d.prepare('SELECT ok, dld_written, dld_status, adrec_ok, error FROM market_sync_runs WHERE run_id = ?').get(r.runId))
        .toEqual({ ok: 1, dld_written: 0, dld_status: 'waiting_for_runner', adrec_ok: 1, error: 'backup not used: the Data Dubai credit is not live yet on the deployed Worker and site' });
      expect(d.prepare('SELECT COUNT(*) AS c FROM dld_area_month').get()).toEqual(count);
      expect(d.prepare("SELECT COUNT(*) AS c FROM market_stats WHERE source = 'adrec_ytd'").get()).toEqual({ c: 1 });
      expect(d.prepare("SELECT COUNT(*) AS c FROM events WHERE type = 'market_sync_failed'").get()).toEqual({ c: 0 });
      d.exec(checkSql(r.runId, 'now')); // passes: no email for an offline PC
    });
  }

  it('dld job cancelled but ADREC down: that is a failure, the check fails', async () => {
    const d = db();
    const ctx: Ctx = { fetch: async () => new Response('', { status: 503 }), log: () => {}, now: () => NOW, uuid };
    const r = await runApply(ctx, readDld('market-dld.json', 'cancelled', '', TODAY));
    d.exec(r.sql);
    expect(d.prepare('SELECT ok, dld_status, adrec_ok FROM market_sync_runs WHERE run_id = ?').get(r.runId)).toEqual({ ok: 0, dld_status: 'waiting_for_runner', adrec_ok: 0 });
    expect(() => d.exec(checkSql(r.runId, 'now'))).toThrow(/CHECK constraint/);
  });

  it('an artifact that fails validation is a failure (dld_status failed), the check fails', async () => {
    const d = db();
    const dir = mkdtempSync(join(tmpdir(), 'ck-dld-'));
    const f = join(dir, 'a.json');
    const bad = artifactFrom(aggregate());
    bad.tx.area_months[0][0] = '<bad>';
    writeFileSync(f, JSON.stringify(bad));
    const ctx: Ctx = { fetch: async () => new Response(JSON.stringify([{ transactionValueYtdAed: 1, saleValueYtdAed: 1, mortgageValueYtdAed: 1 }])), log: () => {}, now: () => NOW, uuid };
    const r = await runApply(ctx, readDld(f, 'success', 'true', TODAY));
    d.exec(r.sql);
    expect(d.prepare('SELECT ok, dld_status FROM market_sync_runs WHERE run_id = ?').get(r.runId)).toEqual({ ok: 0, dld_status: 'failed' });
    expect(() => d.exec(checkSql(r.runId, 'now'))).toThrow(/CHECK constraint/);
  });

  it('a good artifact plus ADREC: everything written, ok run, the check passes', async () => {
    const d = db();
    const dir = mkdtempSync(join(tmpdir(), 'ck-dld-'));
    const f = join(dir, 'a.json');
    writeFileSync(f, JSON.stringify(artifactFrom(aggregate())));
    const adrecFeed = [{ transactionValueYtdAed: 117e9, saleValueYtdAed: 86.1e9, mortgageValueYtdAed: 25.5e9 }];
    const ctx: Ctx = { fetch: async () => new Response(JSON.stringify(adrecFeed)), log: () => {}, now: () => NOW, uuid };
    const r = await runApply(ctx, readDld(f, 'success', 'true', TODAY));
    expect(r.summary.errors).toBe('none');
    d.exec(r.sql);
    expect(d.prepare('SELECT ok, dld_written, dld_status, adrec_ok, as_of FROM market_sync_runs WHERE run_id = ?').get(r.runId)).toEqual({ ok: 1, dld_written: 1, dld_status: 'written', adrec_ok: 1, as_of: '2026-10-09' });
    expect(d.prepare("SELECT COUNT(*) AS c FROM market_stats").get()).toEqual({ c: 2 });
    d.exec(checkSql(r.runId, 'now'));
  });

  it('ADREC figures are stored only when they differ from the last stored ones', () => {
    const d = db();
    const adrec = { transaction_value_aed: 100e9, sales_value_aed: 70e9, mortgage_value_aed: 30e9, year: 2026 };
    const a = aggregate();
    d.exec(sqlFor(a, { adrec }));
    d.exec(sqlFor(a, { adrec, finishedAt: '2026-10-17T02:30:00.000Z' }));
    expect(d.prepare("SELECT COUNT(*) AS c FROM market_stats WHERE source = 'adrec_ytd'").get()).toEqual({ c: 1 });
    d.exec(sqlFor(a, { adrec: { ...adrec, sales_value_aed: 71e9 }, finishedAt: '2026-10-18T02:30:00.000Z' }));
    expect(d.prepare("SELECT as_of FROM market_stats WHERE source = 'adrec_ytd' ORDER BY fetched_at").all()).toEqual([{ as_of: '2026-10-16' }, { as_of: '2026-10-18' }]);
  });

  describe('ADREC names no year and no date: a reading is stored only when it is surely the run\'s year', () => {
    const last = { transaction_value_aed: 224.3e9, sales_value_aed: 156.3e9, mortgage_value_aed: 61e9, year: 2026 };
    const PROJ1 = { new_projects_90d: 2, top_areas_90d: [{ area_en: 'Alpha', count: 2 }], active_projects: 5, pipeline_units: 10, as_of: '2026-12-01' };
    let k = 0;
    /** One run on `date` reading `a`; returns [adrec_ok, held note?, stored rows as year/total/as_of]. */
    const read = (d: DatabaseSync, date: string, a: Partial<typeof last>) => {
      const runId = `ad-${++k}`;
      const at = `${date}T02:30:00.000Z`;
      d.exec(sqlFor(aggregate(), { runId, startedAt: at, finishedAt: at, projects: PROJ1, adrec: { ...last, ...a, year: Number(date.slice(0, 4)) } }));
      const r = d.prepare('SELECT ok, adrec_ok, error FROM market_sync_runs WHERE run_id = ?').get(runId) as { ok: number; adrec_ok: number; error: string | null };
      const rows = (d.prepare("SELECT payload_json AS p, as_of FROM market_stats WHERE source = 'adrec_ytd' ORDER BY fetched_at").all() as { p: string; as_of: string }[]).map((x) => [JSON.parse(x.p).year, JSON.parse(x.p).transaction_value_aed / 1e9, x.as_of]);
      return { ok: r.ok, adrecOk: r.adrec_ok, held: /cannot be this year/.test(r.error ?? ''), rows, launches: d.prepare("SELECT COUNT(*) AS c FROM market_cache WHERE key = 'launches'").get() as { c: number } };
    };
    const KEPT = [[2026, 224.3, '2026-12-31']];
    const seeded = () => { const d = db(); expect(read(d, '2026-12-31', {}).rows).toEqual(KEPT); return d; };

    it.each([
      ['unchanged', {}],
      ['revised up', { transaction_value_aed: 225e9 }],
      ['revised down', { transaction_value_aed: 221e9 }],
      ['revised down hard', { transaction_value_aed: 150e9 }],
      ['flat total, sales and mortgages moved', { sales_value_aed: 150e9, mortgage_value_aed: 67e9 }],
    ])('January, last year\'s total still shown, %s: held, noted, adrec_ok 0, the last good row and its date stay', (_n, a) => {
      for (const date of ['2027-01-01', '2027-01-20', '2027-03-15']) {
        const r = read(seeded(), date, a);
        expect([r.ok, r.adrecOk, r.held, r.rows, r.launches.c], date).toEqual([1, 0, true, KEPT, 0]);
      }
    });

    it('a lagging feed never gets a 31 December date it does not have: the last row keeps the day it was read', () => {
      const d = db();
      read(d, '2026-12-28', { transaction_value_aed: 220e9 });
      expect(read(d, '2027-01-03', { transaction_value_aed: 222e9 }).rows).toEqual([[2026, 220, '2026-12-28']]);
    });

    it('the restarted total is the new year, then moves and is revised freely inside the year', () => {
      const d = seeded();
      expect(read(d, '2027-01-06', { transaction_value_aed: 2e9 })).toMatchObject({ adrecOk: 1, held: false });
      expect(read(d, '2027-01-07', { transaction_value_aed: 3e9 }).adrecOk).toBe(1);
      expect(read(d, '2027-01-08', { transaction_value_aed: 2.9e9 }).rows).toEqual([...KEPT, [2027, 2, '2027-01-06'], [2027, 3, '2027-01-07'], [2027, 2.9, '2027-01-08']]);
      expect(read(d, '2027-01-09', { transaction_value_aed: 225e9 }).adrecOk).toBe(1); // same year: growth is never refused
    });

    it('a feed that restarts before midnight on 31 December is not stored as the old year', () => {
      expect(read(seeded(), '2026-12-31', { transaction_value_aed: 0.2e9 })).toMatchObject({ adrecOk: 0, held: true, rows: KEPT });
    });

    it('the date is the Dubai day: the 02:07 run on 1 January is 1 January, a run over midnight stays in its year', () => {
      const at = (finishedAt: string, year: number, total: number) => {
        const d = seeded();
        d.exec(sqlFor(aggregate(), { runId: 'night', startedAt: finishedAt, finishedAt, adrec: { ...last, year, transaction_value_aed: total } }));
        return d.prepare("SELECT as_of, json_extract(payload_json, '$.year') AS y FROM market_stats WHERE source = 'adrec_ytd' ORDER BY fetched_at DESC LIMIT 1").get();
      };
      expect(at('2026-12-31T22:07:00.000Z', 2027, 1e9)).toEqual({ as_of: '2027-01-01', y: 2027 });
      expect(at('2026-12-31T20:00:10.000Z', 2026, 224.4e9)).toEqual({ as_of: '2026-12-31', y: 2026 });
    });

    it('no stored row: nothing to compare with, so January to March are held and April on is trusted', () => {
      for (const date of ['2027-01-02', '2027-03-31']) expect(read(db(), date, {})).toMatchObject({ adrecOk: 0, held: true, rows: [] });
      expect(read(db(), '2027-04-01', {}).rows).toEqual([[2027, 224.3, '2027-04-01']]);
    });

    it('the next year end works the same (2027 to 2028)', () => {
      const d = seeded();
      read(d, '2027-01-06', { transaction_value_aed: 2e9 });
      read(d, '2027-12-31', { transaction_value_aed: 260e9 });
      expect(read(d, '2028-01-02', { transaction_value_aed: 259e9 }).held).toBe(true);
      expect(read(d, '2028-01-05', { transaction_value_aed: 4e9 }).rows.at(-1)).toEqual([2028, 4, '2028-01-05']);
    });
  });

  it('stores no raw rows and no project or developer names', () => {
    expect(sqlFor(aggregate())).not.toMatch(/Synthetic Master|instance_date|actual_worth/);
  });
});

describe('ADREC parsing and logging', () => {
  it('ADREC feed: reads transaction, sales and mortgage value; rejects a changed shape', () => {
    expect(parseAdrec([{ transactionValueYtdAed: 1e11, saleValueYtdAed: '7e10', mortgageValueYtdAed: 3e10, fdiValueYtdAed: 1 }], 2026))
      .toEqual({ transaction_value_aed: 1e11, sales_value_aed: 7e10, mortgage_value_aed: 3e10, year: 2026 });
    expect(() => parseAdrec({}, 2026)).toThrow(/shape/);
    expect(() => parseAdrec([], 2027)).toThrow(/feed is empty/); // the live answer on 1 Jan 2027
    expect(() => parseAdrec([{ transactionValueYtdAed: 0 }], 2026)).toThrow(/transactionValueYtdAed/);
  });

  it('dld job: API key only in the x-gateway-apikey header; logs host, path, status and counts only', async () => {
    const KEY = 'API-KEY-SECRET';
    process.env.CLOUDFLARE_API_TOKEN = 'TOKEN-SECRET';
    const logs: string[] = [];
    const urls: string[] = [];
    const keys = new Set<string>();
    // The fixture plus one sale in the probe week (2-9 Mar 2025), which the date-filter check needs.
    const lines = [...fixtureLines(), row({ worth: 3e6, area: 'Alpha', date: '2025-03-04' })];
    const txRows = toObjects(lines);
    const since2025 = txRows.filter((r) => r.instance_date! >= '2025-01-01' && r.instance_date! <= TODAY).length;
    const projRows = toObjects([csvLine(PROJECT_HEADER), PROJECT_LINE]);
    const fake: typeof fetch = async (input, init) => {
      const u = String(input);
      urls.push(u);
      keys.add(String((init?.headers as Record<string, string>)['x-gateway-apikey']));
      if (u.startsWith(`${DLD_TX_API}?`)) return servePage(txRows, u);
      if (u.startsWith(`${DLD_PROJECTS_API}?`)) return servePage(projRows, u);
      return new Response('{}', { status: 500 });
    };
    const ctx: Ctx = { fetch: fake, log: (s) => logs.push(s), now: () => NOW, uuid, apiKey: KEY, sleep: async () => {} };
    const { artifact, summary, allFailed } = await runDld(ctx);
    const all = [...logs, JSON.stringify(summary), JSON.stringify(artifact)].join('\n');
    expect(allFailed).toBe(false);
    expect([...keys]).toEqual([KEY]);
    for (const secret of [KEY, 'TOKEN-SECRET']) expect(all).not.toContain(secret);
    expect(logs.join('\n')).not.toContain('?');
    expect(urls.every((u) => !u.includes(KEY))).toBe(true);
    expect(logs).toContain('dataset 470061: date filter form 1 works (1 rows in the probe week)');
    expect(logs.some((l) => l.startsWith(`dataset 470061: done, HTTP 200, ${since2025} rows in 94 weeks`))).toBe(true);
    expect(summary.rows_total).toBe(since2025);
    expect(since2025).toBeLessThan(lines.length - 1); // rows before 2025 are not read
    expect(summary.projects_rows).toBe(1);
    expect(summary.projects_rows_bad).toBe(0);
    expect(summary.errors).toBe('none');
    const v = validateArtifact(JSON.parse(JSON.stringify(artifact)), TODAY);
    expect(v.errors).toEqual([]);
    // Same aggregates as the CSV path on the same rows.
    expect(v.tx!.areaMonths).toEqual(aggregate(lines).areaMonths());
    expect(v.tx!.monthTotals).toEqual(aggregate(lines).monthTotals());
    expect(v.tx!.asOf).toBe(aggregate(lines).asOf);
    // Dated by load_timestamp (15 Jun), not the run date, all the way into the validated artifact.
    expect(v.projects!.as_of).toBe('2026-06-15');
    delete process.env.CLOUDFLARE_API_TOKEN;
  });

  it('dld job: every dataset failing (no key, or HTML from the firewall) sets allFailed', async () => {
    const html: typeof fetch = async () => new Response('<html><head><title>Request Rejected</title></head><body>Your support ID is: 1234567890123456789</body></html>', { headers: { 'content-type': 'text/html' } });
    const r = await runDld({ fetch: html, log: () => {}, now: () => NOW, uuid, apiKey: 'K', sleep: async () => {} });
    expect(r.allFailed).toBe(true);
    expect(r.summary.errors).toMatch(/returned HTML, HTTP 200 \(likely blocked by the data\.dubai firewall\), support ID 1234567890123456789/);
    expect(r.summary.errors).not.toMatch(/Request Rejected|<html/);
    const noKey = await runDld({ fetch: html, log: () => {}, now: () => NOW, uuid, apiKey: '', sleep: async () => {} });
    expect(noKey.allFailed).toBe(true);
    expect(noKey.summary.errors).toMatch(/DATA_DUBAI_TOKEN is not set/);
  });
});

describe('market_cache in the sync import (B1)', () => {
  const PROJ = { new_projects_90d: 2, top_areas_90d: [{ area_en: 'Palm Deira', count: 2 }], active_projects: 10, pipeline_units: 500, as_of: '2026-06-20' };
  const ADREC = { transaction_value_aed: 117e9, sales_value_aed: 86.1e9, mortgage_value_aed: 25.5e9, year: 2026 };

  it('writes areas and area bodies for every complete period, in the same import and behind the same sanity guard', () => {
    const d = db();
    d.exec(sqlFor(aggregate(), AFTER));
    const keys = (d.prepare('SELECT key FROM market_cache ORDER BY key').all() as { key: string }[]).map((r) => r.key);
    expect(keys.some((k) => k.startsWith('areas:2026-H1'))).toBe(true);
    expect(keys.some((k) => k.startsWith('area:2026-H1:'))).toBe(true);
    expect(keys.every((k) => !k.includes('2026-H2') && !k.includes('2026-Q4'))).toBe(true);
    // A run that fails the sanity guard leaves the old bodies with the old data.
    const before = d.prepare('SELECT key, body FROM market_cache ORDER BY key').all();
    d.exec(sqlFor(aggregate(fixtureLines().slice(0, 3)), { runId: 'run-small', startedAt: '2026-12-10T02:23:00.000Z' }));
    expect(d.prepare("SELECT dld_written FROM market_sync_runs WHERE run_id = 'run-small'").get()).toEqual({ dld_written: 0 });
    expect(d.prepare('SELECT key, body FROM market_cache ORDER BY key').all()).toEqual(before);
  });

  it('writes the latest Dubai year to date under the ytd keys, its body naming the period; only with the prior months in the data', () => {
    const d = db();
    d.exec(sqlFor(aggregate()));
    const row = d.prepare("SELECT body FROM market_cache WHERE key = 'areas:ytd'").get() as { body: string } | undefined;
    expect(row).toBeDefined();
    const b = JSON.parse(row!.body);
    const want = ytdPeriod(b.dubai.as_of);
    expect([b.period, b.first_month, b.last_month, b.prior_period, b.prior_first_month, b.prior_last_month])
      .toEqual([want.id, '2026-01', want.lastMonth, priorPeriod(want).id, '2025-01', priorPeriod(want).lastMonth]);
    expect((d.prepare("SELECT COUNT(*) AS n FROM market_cache WHERE key LIKE 'area:ytd:%'").get() as { n: number }).n).toBeGreaterThan(0);
    // The cached ytd body is the same body the explicit period gives.
    const a = aggregate();
    const rows = new Map(cacheRows({ asOf: a.asOf, areaMonths: a.areaMonths(), monthTotals: a.monthTotals() }));
    expect(rows.get('areas:ytd')).toBe(row!.body);
    // No ytd rows when the prior year's months are not in the data (DLD data starts in January 2025).
    const early = cacheRows({ asOf: '2025-10-31', areaMonths: a.areaMonths(), monthTotals: a.monthTotals() });
    expect(early.some(([k]) => k === 'areas:ytd' || k.startsWith('area:ytd:'))).toBe(false);
  });

  it('the next successful DLD write replaces every areas and area body, so bodies cached before prior_value_bn gain it', () => {
    const d = db();
    d.exec(sqlFor(aggregate(), { runId: 'old' }));
    // Bodies as an earlier Worker version cached them: no prior_value_bn anywhere.
    const strip = (body: string) => {
      const b = JSON.parse(body);
      for (const a of b.dubai?.top8 ?? []) delete a.prior_value_bn;
      if (b.area) delete b.area.prior_value_bn;
      return JSON.stringify(b);
    };
    const rows = d.prepare("SELECT key, body FROM market_cache WHERE key LIKE 'areas:%' OR key LIKE 'area:%'").all() as { key: string; body: string }[];
    expect(rows.length).toBeGreaterThan(0);
    const upd = d.prepare('UPDATE market_cache SET body = ? WHERE key = ?');
    for (const r of rows) upd.run(strip(r.body), r.key);
    expect((d.prepare("SELECT COUNT(*) AS n FROM market_cache WHERE body LIKE '%prior_value_bn%'").get() as { n: number }).n).toBe(0);
    d.exec(sqlFor(aggregate(), { runId: 'new' }));
    const after = d.prepare("SELECT key, body FROM market_cache WHERE key LIKE 'areas:%' OR key LIKE 'area:%' ORDER BY key").all() as { key: string; body: string }[];
    expect(after.map((r) => r.key)).toEqual(rows.map((r) => r.key).sort());
    for (const r of after) {
      const b = JSON.parse(r.body);
      for (const a of r.key.startsWith('areas:') ? b.dubai.top8 : [b.area]) expect(a, r.key).toHaveProperty('prior_value_bn');
    }
  });

  it('launches: written only when this run read both sources; the ADREC as_of comes from the stored row', () => {
    const d = db();
    d.exec(sqlFor(aggregate(), { runId: 'r1', projects: PROJ, adrec: ADREC, finishedAt: '2026-10-09T02:30:00.000Z' }));
    // Same ADREC figures next run: not stored again, so the cached as_of keeps the first-seen date.
    d.exec(sqlFor(aggregate(), { runId: 'r2', projects: PROJ, adrec: ADREC, finishedAt: '2026-10-16T02:30:00.000Z' }));
    const body = JSON.parse((d.prepare("SELECT body FROM market_cache WHERE key = 'launches'").get() as { body: string }).body);
    expect(body.dubai).toMatchObject({ new_projects_90d: 2, as_of: '2026-06-20' });
    expect(body.abu_dhabi).toMatchObject({ sales_value_bn: 86.1, as_of: '2026-10-09' });
    // A run without the projects figures (UAE PC offline) removes the row: the Worker then computes it live.
    d.exec(sqlFor(aggregate(), { runId: 'r3', projects: null, adrec: ADREC }));
    expect(d.prepare("SELECT body FROM market_cache WHERE key = 'launches'").get()).toBeUndefined();
  });

  it('the dld job runs under plain Node (no npm install on the PC): the whole import graph loads with type stripping', () => {
    let code = 0;
    let err = '';
    try {
      execFileSync(process.execPath, [join(import.meta.dirname, '../scripts/market-sync/sync.ts')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      code = (e as { status: number }).status;
      err = (e as { stderr: string }).stderr;
    }
    expect(code).toBe(2);
    expect(err).toMatch(/^usage: sync\.ts dld/m);
    expect(err).not.toMatch(/ERR_|SyntaxError|Cannot find/);
  });
});

describe('Data.Dubai API pager', () => {
  const ctxWith = (fetchImpl: typeof fetch, log: string[] = []): Ctx => ({ fetch: fetchImpl, log: (l) => log.push(l), now: () => NOW, uuid, apiKey: 'K', sleep: async () => {} });
  const COLS = ['a_col', 'b_col'];

  it('builds limit/offset/order_by URLs', () => {
    expect(pageUrl(DLD_TX_API, 1000, 2000, 'transaction_id')).toBe(`${DLD_TX_API}?limit=1000&offset=2000&order_by=transaction_id`);
    expect(pageUrl(DLD_TX_API, 100, 0, null)).toBe(`${DLD_TX_API}?limit=100&offset=0`);
    expect(DLD_PAGE_SIZES[0]).toBe(1000);
  });

  it('pages until an empty page, header first, columns matched case-insensitively, null/number values as text', async () => {
    const rows = Array.from({ length: 2345 }, (_, i) => ({ A_COL: i, b_col: i % 2 ? null : `v${i}`, other: 'x' }));
    const out: (string[] | null)[] = [];
    const log: string[] = [];
    const r = await pageDataset(ctxWith(async (u) => servePage(rows, String(u)), log), DLD_TX_API, 'tx', 'id', COLS, [], (f) => out.push(f));
    expect(r).toMatchObject({ pages: 3, rows: 2345 });
    expect(out[0]).toEqual(COLS);
    expect(out[1]).toEqual(['0', 'v0']);
    expect(out[2]).toEqual(['1', '']);
    expect(out).toHaveLength(2346);
    expect(log.at(-1)).toBe('tx: done, HTTP 200, 2345 rows in 3 pages');
  });

  it('a server that caps limit silently still pages by the rows it returned', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ a_col: i, b_col: 1 }));
    const capped: typeof fetch = async (u) => servePage(rows, String(u), 100);
    let n = 0;
    const r = await pageDataset(ctxWith(capped), DLD_TX_API, 'tx', 'id', COLS, [], () => { n++; });
    expect(r.rows).toBe(250);
    expect(n).toBe(251);
  });

  it('steps the page size down on HTTP 400, then drops order_by; never on a later page', async () => {
    const rows = [{ a_col: 1, b_col: 2 }];
    const seen: string[] = [];
    const picky: typeof fetch = async (u) => {
      const url = new URL(String(u));
      seen.push(`${url.searchParams.get('limit')}/${url.searchParams.get('order_by') ?? '-'}`);
      if (url.searchParams.get('order_by')) return new Response('{"error":"bad"}', { status: 400, headers: { 'content-type': 'application/json' } });
      return servePage(rows, String(u));
    };
    const log: string[] = [];
    const r = await pageDataset(ctxWith(picky, log), DLD_TX_API, 'tx', 'id', COLS, [], () => {});
    expect(r.rows).toBe(1);
    expect(seen.slice(0, 5)).toEqual(['1000/id', '500/id', '200/id', '100/id', '1000/-']);
    expect(log.some((l) => l.includes('paging without order_by'))).toBe(true);
    const later: typeof fetch = async (u) => (new URL(String(u)).searchParams.get('offset') === '0' ? servePage([{ a_col: 1, b_col: 1 }], String(u)) : new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } }));
    await expect(pageDataset(ctxWith(later), DLD_TX_API, 'tx', 'id', COLS, [], () => {})).rejects.toThrow(/HTTP 400/);
  });

  it('HTML (the F5 firewall page) is an error with the support ID only, never the body or query', async () => {
    const f5 = '<html><head><title>Request Rejected</title></head><body>The requested URL was rejected.<br><br>Your support ID is: 9876543210987654321<br></body></html>';
    expect(f5SupportId(f5)).toBe('9876543210987654321');
    expect(f5SupportId('<html>nothing</html>')).toBe('');
    // HTTP 200 + text/html, as data.dubai answered on 2026-12-08; and HTML served as JSON.
    for (const headers of [{ 'content-type': 'text/html; charset=utf-8' }, { 'content-type': 'application/json' }]) {
      const err = await fetchPage(ctxWith(async () => new Response(f5, { headers })), `${DLD_TX_API}?limit=1&offset=0`, 'dataset 470061').catch((e: Error) => e.message);
      expect(err).toBe('dataset 470061: apis.data.dubai/open/dld/dld_transactions-open-api returned HTML, HTTP 200 (likely blocked by the data.dubai firewall), support ID 9876543210987654321');
    }
  });

  it('401/403 name the secret; the real unauthorised answer shape (8 Dec 2026) is recognised', async () => {
    const unauth = '{"Exception":"API Gateway encountered an error. Error Message:  Unauthorized application request. Request Details: Service"}';
    const err = await fetchPage(ctxWith(async () => new Response(unauth, { status: 401, headers: { 'content-type': 'application/json' } })), `${DLD_TX_API}?limit=1`, 'tx').catch((e: Error) => e.message);
    expect(err).toBe('tx: apis.data.dubai/open/dld/dld_transactions-open-api rejected the API key (HTTP 401); check the DATA_DUBAI_TOKEN secret');
    expect(() => apiRecords(JSON.parse(unauth), 'tx')).toThrow(/gateway answered with an error object \(keys: Exception\)/);
  });

  it('retries network errors, 408 and 5xx with backoff, then gives up', async () => {
    let calls = 0;
    const flaky: typeof fetch = async (u) => { calls++; if (calls === 1) throw new TypeError('fetch failed'); if (calls === 2) return new Response('', { status: 503 }); return servePage([{ a_col: 1, b_col: 1 }], String(u)); };
    const waits: number[] = [];
    const ctx = { ...ctxWith(flaky), sleep: async (ms: number) => { if (ms !== DLD_MIN_GAP_MS) waits.push(ms); } };
    expect((await fetchPage(ctx, `${DLD_TX_API}?limit=1&offset=0`, 'tx')).records).toHaveLength(1);
    expect(waits).toEqual([DLD_RETRY_WAITS_MS[0], DLD_RETRY_WAITS_MS[1]]);
    const down: typeof fetch = async () => new Response('', { status: 502 });
    await expect(fetchPage({ ...ctxWith(down) }, `${DLD_TX_API}?limit=1`, 'tx')).rejects.toThrow(/HTTP 502 after 4 tries/);
  });

  it('response shapes: top-level array, wrapper keys, or a clear error listing key names only', () => {
    expect(apiRecords([{ a: 1 }], 't')).toHaveLength(1);
    expect(apiRecords({ results: [{ a: 1 }, { a: 2 }], total: 2 }, 't')).toHaveLength(2);
    expect(apiRecords({ meta: {}, payload: [1] }, 't')).toEqual([1]);
    expect(() => apiRecords({ a: 1, b: 'secret value' }, 't')).toThrow(/keys: a b\)/);
  });

  it('missing required columns stop the dataset and list the API field names; an ignored offset is caught', async () => {
    const wrong = [{ AreaName: 'x', Value: 1 }];
    await expect(pageDataset(ctxWith(async (u) => servePage(wrong, String(u))), DLD_TX_API, 'tx', 'id', COLS, [], () => {}))
      .rejects.toThrow('tx: API rows lack column(s) a_col, b_col; the API sends: AreaName Value');
    const same: typeof fetch = async () => new Response(JSON.stringify([{ a_col: 1, b_col: 1 }]), { headers: { 'content-type': 'application/json' } });
    await expect(pageDataset(ctxWith(same), DLD_TX_API, 'tx', 'id', COLS, [], () => {})).rejects.toThrow(/same page twice/);
  });

  it('no key: fails before any request', async () => {
    let calls = 0;
    await expect(pageDataset({ ...ctxWith(async () => { calls++; return new Response('[]'); }), apiKey: '' }, DLD_TX_API, 'tx', 'id', COLS, [], () => {})).rejects.toThrow(/DATA_DUBAI_TOKEN is not set/);
    expect(calls).toBe(0);
  });

  it('date filter: picks the first form the API honours; an ignored filter (rows outside the week) is not accepted', async () => {
    const rows = [{ instance_date: '2025-03-04', a_col: 1 }, { instance_date: '2024-01-01', a_col: 2 }];
    // Form 1 answers 400, form 2 is ignored (returns everything), form 3 works.
    const api: typeof fetch = async (u) => {
      const f = new URL(String(u)).searchParams.get('filter') ?? '';
      if (f.includes(">='2025-03-02'")) return new Response('{"e":1}', { status: 400, headers: { 'content-type': 'application/json' } });
      if (f.includes('00:00:00')) return new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify([rows[0]]), { headers: { 'content-type': 'application/json' } });
    };
    const log: string[] = [];
    expect(await findDateFilter(ctxWith(api, log), DLD_TX_API, 'tx', 'instance_date', isoDate)).toBe(2);
    expect(log).toEqual(['tx: date filter form 3 works (1 rows in the probe week)']);
    const none: typeof fetch = async () => new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json' } });
    await expect(findDateFilter(ctxWith(none), DLD_TX_API, 'tx', 'instance_date', isoDate)).rejects.toThrow(/no date filter form works \(form 1: HTTP 200, 2 rows, not all in the week; form 2/);
    expect(DLD_DATE_FILTERS[0]!('instance_date', '2025-01-01', '2025-01-02')).toBe("instance_date>='2025-01-01' AND instance_date<'2025-01-02'");
    expect(pageUrl(DLD_TX_API, 1000, 0, null, "instance_date>='2025-01-01' AND instance_date<'2025-01-02'")).toBe(`${DLD_TX_API}?limit=1000&offset=0&filter=instance_date%3E='2025-01-01'%20AND%20instance_date%3C'2025-01-02'`);
  });

  it('429: logs the limit details (no key, no URL), honours Retry-After, else waits minutes; then gives up', async () => {
    const body = JSON.stringify({ Exception: 'Quota exceeded for key KEY-123 on https://apis.data.dubai/x?y=1, resets 00:00' });
    let n = 0;
    const limited: typeof fetch = async (u) => (++n <= 2
      ? new Response(body, { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '90', 'x-ratelimit-remaining': '0' } })
      : servePage([{ a_col: 1 }], String(u)));
    const waits: number[] = [];
    const log: string[] = [];
    const ctx = { ...ctxWith(limited, log), apiKey: 'KEY-123', sleep: async (ms: number) => { if (ms !== DLD_MIN_GAP_MS) waits.push(ms); } };
    expect((await fetchPage(ctx, `${DLD_TX_API}?limit=1&offset=0`, 'tx')).records).toHaveLength(1);
    expect(waits).toEqual([90_000, 90_000]);
    expect(log[0]).toBe('tx: HTTP 429 (rate limit): retry-after=90, x-ratelimit-remaining=0; Quota exceeded for key [key] on [url] resets 00:00');
    expect(log.join('\n')).not.toMatch(/KEY-123|apis\.data\.dubai\/x/);
    const always: typeof fetch = async () => new Response('{}', { status: 429, headers: { 'content-type': 'application/json' } });
    const w2: number[] = [];
    await expect(fetchPage({ ...ctxWith(always), sleep: async (ms: number) => { if (ms !== DLD_MIN_GAP_MS) w2.push(ms); } }, `${DLD_TX_API}?limit=1`, 'tx'))
      .rejects.toThrow(/HTTP 429 \(rate limit\) after 5 tries over about 18 minutes/);
    expect(w2).toEqual([...DLD_RATE_WAITS_MS]);
    expect(retryAfterMs('120', 0)).toBe(120_000);
    expect(retryAfterMs('Wed, 09 Dec 2026 08:00:00 GMT', Date.parse('2026-12-09T07:59:00Z'))).toBe(60_000);
    expect(retryAfterMs(null, 0)).toBeNull();
    expect(rateLimitInfo(new Response('x'), 'x', 'k')).toBe('no rate-limit headers or message');
  });

  it('keeps at least DLD_MIN_GAP_MS between requests and counts them', async () => {
    let t = Date.parse('2030-01-01T00:00:00Z');
    const gaps: number[] = [];
    const before = apiRequests();
    const ctx: Ctx = { ...ctxWith(async (u) => servePage([{ a_col: 1 }], String(u))), now: () => new Date(t), sleep: async (ms) => { gaps.push(ms); t += ms; } };
    await fetchPage(ctx, `${DLD_TX_API}?limit=1&offset=0`, 'tx');
    await fetchPage(ctx, `${DLD_TX_API}?limit=1&offset=0`, 'tx');
    expect(gaps).toEqual([DLD_MIN_GAP_MS]);
    expect(apiRequests() - before).toBe(2);
  });

  it('page size: uses the largest size the API serves in full, learns a silent cap, steps down on 400 or 408', async () => {
    const month = Array.from({ length: 30_000 }, (_, i) => ({ instance_date: '2025-03-15', a_col: i }));
    const full: typeof fetch = async (u) => servePage(month, String(u));
    expect(await findPageSize(ctxWith(full), DLD_TX_API, 'tx', 'id', 'instance_date', 0)).toBe(DLD_WINDOW_PAGE_SIZES[0]);
    const capped: typeof fetch = async (u) => servePage(month, String(u), 2500);
    const log: string[] = [];
    expect(await findPageSize(ctxWith(capped, log), DLD_TX_API, 'tx', 'id', 'instance_date', 0)).toBe(2500);
    expect(log).toEqual(['tx: the API caps pages at 2500 rows (asked for 10000)']);
    const picky: typeof fetch = async (u) => {
      const lim = Number(new URL(String(u)).searchParams.get('limit'));
      if (lim === 10_000) return new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
      if (lim === 5_000) return new Response('{}', { status: 408, headers: { 'content-type': 'application/json' } });
      return servePage(month, String(u));
    };
    expect(await findPageSize(ctxWith(picky), DLD_TX_API, 'tx', 'id', 'instance_date', 0)).toBe(2_000);
  });

  it('by window: weekly windows, a window larger than a page, a 408 at a size steps the size down; reads only since..until', async () => {
    const rows = [
      ...Array.from({ length: 30_000 }, (_, i) => ({ instance_date: '2025-03-15', a_col: `m${i}` })), // probe month
      { instance_date: '2025-03-04', a_col: 'p' }, // probe week
      ...Array.from({ length: 12_500 }, (_, i) => ({ instance_date: '2026-01-05', a_col: String(i) })),
      { instance_date: '2026-01-09', a_col: 'q' },
      { instance_date: '2025-12-31', a_col: 'old' },
    ];
    let timeouts = 0;
    const api: typeof fetch = async (u) => {
      const q = new URL(String(u)).searchParams;
      if (q.get('offset') === '10000' && q.get('limit') === '10000') { timeouts++; return new Response('{}', { status: 408, headers: { 'content-type': 'application/json' } }); }
      return servePage(rows, String(u));
    };
    const out: (string[] | null)[] = [];
    const log: string[] = [];
    const r = await pageByWindow(ctxWith(api, log), DLD_TX_API, 'tx', 'id', ['instance_date', 'a_col'], '2026-01-01', '2026-01-14', isoDate, (f) => out.push(f));
    expect(r).toMatchObject({ rows: 12_501, windows: 2 });
    expect(out[0]).toEqual(['instance_date', 'a_col']);
    expect(out).toHaveLength(12_502);
    expect(log.some((l) => l.includes('page size 10000 -> 5000 from window 1'))).toBe(true);
    expect(r.pageSize).toBe(5_000);
    expect(timeouts).toBe(4); // one try and three retries at 10,000, then 5,000
  });

  it('simulated full run: 2025 onward (~6,000 rows a week), a 60-a-minute rate limit and a 5,000-row cap finish in ~150 requests', async () => {
    const rows: { instance_date: string; a_col: number }[] = [];
    for (let d = '2025-01-01'; d <= '2026-12-09'; d = dayAfterT(d)) for (let i = 0; i < 860; i++) rows.push({ instance_date: d, a_col: i });
    let t = Date.parse('2026-12-09T07:00:00Z');
    const stamps: number[] = [];
    let calls = 0;
    let limited = 0;
    const api: typeof fetch = async (u) => {
      calls++;
      stamps.push(t);
      while (stamps.length && stamps[0]! <= t - 60_000) stamps.shift();
      if (stamps.length > 60) { limited++; return new Response('{"Exception":"rate"}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } }); }
      t += 3_000; // each page takes 3 s
      return servePage(rows, String(u), 5_000);
    };
    const ctx: Ctx = { fetch: api, log: () => {}, now: () => new Date(t), uuid, apiKey: 'K', sleep: async (ms) => { t += ms; } };
    const t0 = t;
    let n = 0;
    const r = await pageByWindow(ctx, DLD_TX_API, 'tx', 'id', ['instance_date', 'a_col'], '2025-01-01', '2026-12-09', isoDate, () => { n++; });
    expect(r.rows).toBe(rows.length);
    expect(r.pageSize).toBe(5_000);
    expect(calls).toBeLessThan(260);
    expect(limited).toBe(0);
    expect((t - t0) / 60_000).toBeLessThan(30);
    // ~590,000 simulated rows: about 2 s alone, but 5.7 s on CI's 2-core runner beside the other files (PR 191 run of
    // 16 Dec), past vitest's 5 s default. The limit is on wall time, not on what is tested.
  }, 30_000);

  it('epoch-millisecond dates are read too', () => {
    expect(isoDate('1767225600000')).toBe('2026-01-01');
  });
});

function dayAfterT(d: string): string {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
}

/** CSV lines (header first) as API-style JSON objects keyed by column name. */
function toObjects(lines: string[]): Record<string, string>[] {
  const [h, ...rows] = parseCsv(lines.join('\n')) as string[][];
  return rows.map((r) => Object.fromEntries(h!.map((k, i) => [k, r[i]!])));
}

/** Serves rows by the URL's limit/offset, as a JSON array (optionally capping the page size like a strict server). */
function servePage(rows: unknown[], url: string, cap = Infinity): Response {
  const q = new URL(url).searchParams;
  // Honours filter form 1 (instance_date>='F' AND instance_date<'T') like the real API is expected to.
  const m = /^instance_date>='(\d{4}-\d{2}-\d{2})' AND instance_date<'(\d{4}-\d{2}-\d{2})'$/.exec(q.get('filter') ?? '');
  if (q.get('filter') && !m) return new Response('{"error":"bad filter"}', { status: 400, headers: { 'content-type': 'application/json' } });
  if (m) rows = rows.filter((r) => { const d = String((r as Record<string, unknown>).instance_date); return d >= m[1]! && d < m[2]!; });
  const limit = Math.min(Number(q.get('limit')), cap);
  const offset = Number(q.get('offset'));
  return new Response(JSON.stringify(rows.slice(offset, offset + limit)), { headers: { 'content-type': 'application/json' } });
}
