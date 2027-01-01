// New Dubai projects, for posts only, while Data.Dubai refuses the official projects dataset (key quota used up since
// 8 Dec 2026; that dataset is itself refreshed about once a month). Read from Data Dubai's published JSON pages
// (datadubai.ae/api: free, no key, CC BY 4.0, credit and a link to the page required), never from its /data/dld/ files.
//
// It is a DIFFERENT measure from launches.json and never replaces it: this counts projects by the day DLD REGISTERED
// them, the official dataset by project start date, so for the same 90 days (to 1 Dec 2026) they give 78 and 66. It goes into its own file, is not
// written to D1 and never reaches the website. Totals only: no project, developer or area name is kept (the source mixes
// market names and DLD area names in one field, so a ranking by area would split places such as Dubai South).
//
// as_of is the day Data Dubai last imported the project register (weekly, sources.json), NOT the page's "through" date,
// which is the transactions' date and would overstate how fresh the projects are.
// Plain Node with type stripping: no enums or parameter properties.

export const NEW_PROJECTS_FILE = 'new-projects.json';
const BASE = 'https://datadubai.ae';
export const LAUNCHES_URL = `${BASE}/projects/launches.json`;
export const launchesYearUrl = (year: number) => `${BASE}/projects/launches/${year}.json`;
export const SOURCES_URL = `${BASE}/sources.json`;
export const REGISTER_NAME = 'Mashrooi project register';
export const WINDOW_DAYS = 90;
/** The register is imported weekly; older than this, the source has stopped and its figures are not new. */
export const MAX_AGE_DAYS = 30;
const MAX_BYTES = 2_000_000;
const TIMEOUT_MS = 20_000;

export interface NewProjects {
  new_projects_90d: number;
  units_90d: number;
  window_start: string;
  as_of: string;
  basis: string;
  source_label: string;
  source_url: string;
}

const BASIS = 'DLD registration date, all statuses; not comparable with launches.json, which counts by project start date';
const LABEL = 'Data Dubai (datadubai.ae), from Dubai Land Department open data, CC BY 4.0';
const PAGE = `${BASE}/projects/launches/`;

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function isoDay(x: unknown): string | null {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x)) return null;
  const d = new Date(`${x}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === x ? x : null;
}

/** "24 Dec 2026" to 2026-12-24, or null. */
export function registeredDay(x: unknown): string | null {
  const m = typeof x === 'string' ? /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/.exec(x) : null;
  if (!m) return null;
  const k = MONTHS.indexOf(m[2]!);
  return k < 0 ? null : isoDay(`${m[3]}-${String(k + 1).padStart(2, '0')}-${m[1]!.padStart(2, '0')}`);
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

interface YearFile { year: number; through: string; rows: { day: string; units: number }[]; last90: number | null }

/** One launches file, every row read or the whole file refused. */
export function parseYear(body: unknown): YearFile {
  if (!isObj(body) || !Array.isArray(body.projects)) throw new Error('launches: not the expected shape');
  const through = isoDay(body.through);
  const year = body.year;
  if (!through || typeof year !== 'number' || !Number.isInteger(year)) throw new Error('launches: no year or through date');
  if (body.license !== 'CC BY 4.0') throw new Error('launches: the licence is no longer CC BY 4.0');
  if (body.count !== body.projects.length) throw new Error(`launches ${year}: count does not match its rows`);
  const rows = body.projects.map((p: unknown) => {
    const day = isObj(p) ? registeredDay(p.registered) : null;
    const units = isObj(p) ? p.units : null;
    if (!day || Number(day.slice(0, 4)) !== year) throw new Error(`launches ${year}: a row has no readable registration date in ${year}`);
    if (units !== null && !(typeof units === 'number' && Number.isInteger(units) && units >= 0)) throw new Error(`launches ${year}: a row has unreadable units`);
    return { day, units: (units as number | null) ?? 0 };
  });
  const n = body.registered_last_90_days;
  return { year, through, rows, last90: typeof n === 'number' ? n : null };
}

/** The day the project register was last imported. */
export function registerDate(body: unknown): string {
  const list = isObj(body) && Array.isArray(body.datasets) ? body.datasets : [];
  const d = list.find((x: unknown) => isObj(x) && x.name === REGISTER_NAME) as Record<string, unknown> | undefined;
  const day = isoDay(d?.last_import);
  if (!day) throw new Error(`sources: no import date for "${REGISTER_NAME}"`);
  return day;
}

const inWindow = (rows: YearFile['rows'], end: string) => {
  const start = addDays(end, -WINDOW_DAYS);
  return rows.filter((r) => r.day > start && r.day <= end);
};

/** The figures, or a throw. `main` is the running year's file; `earlier` the year before, when the window reaches it. */
export function newProjects(main: YearFile, earlier: YearFile | null, asOf: string, today: string): NewProjects {
  if (asOf > today) throw new Error('the register import date is in the future');
  if (addDays(asOf, MAX_AGE_DAYS) < today) throw new Error(`the register was last imported on ${asOf}, over ${MAX_AGE_DAYS} days ago`);
  // A date in a year the running file does not cover (the turn of the year): the newest rows would be missing.
  const last = asOf > main.through ? asOf : main.through;
  if (Number(last.slice(0, 4)) > main.year) throw new Error(`the newest file is for ${main.year}, but the data runs to ${last}`);
  const first = [asOf, main.through].map((d) => addDays(d, 1 - WINDOW_DAYS)).sort()[0]!;
  if (Number(first.slice(0, 4)) < main.year && earlier?.year !== main.year - 1) throw new Error(`the ${main.year - 1} file is missing, and the 90 days reach into it`);
  const rows = [...main.rows, ...(earlier?.rows ?? [])];
  // The source states its own 90-day count to its "through" date: ours over the same days must equal it, or the
  // meaning of the file changed.
  const mine = inWindow(rows, main.through).length;
  if (main.last90 === null || mine !== main.last90) throw new Error(`our 90-day count (${mine}) differs from the source's own (${main.last90})`);
  const w = inWindow(rows, asOf);
  if (!w.length) throw new Error('no project registered in 90 days: not believable');
  return {
    new_projects_90d: w.length, units_90d: w.reduce((a, r) => a + r.units, 0), window_start: addDays(asOf, 1 - WINDOW_DAYS), as_of: asOf,
    basis: BASIS, source_label: LABEL, source_url: PAGE,
  };
}

async function getJson(fetchImpl: typeof fetch, url: string): Promise<unknown> {
  const res = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status !== 200) throw new Error(`GET ${url} answered ${res.status}`);
  const t = await res.text();
  if (t.length > MAX_BYTES) throw new Error(`GET ${url}: larger than ${MAX_BYTES} bytes`);
  try { return JSON.parse(t); } catch { throw new Error(`GET ${url}: not JSON`); }
}

/** Read the source and return the file's text. Throws on any doubt: the caller then keeps the file it already has. */
export async function fetchNewProjects(fetchImpl: typeof fetch, now: Date): Promise<string> {
  const asOf = registerDate(await getJson(fetchImpl, SOURCES_URL));
  const main = parseYear(await getJson(fetchImpl, LAUNCHES_URL));
  const reachesBack = [asOf, main.through].some((d) => Number(addDays(d, 1 - WINDOW_DAYS).slice(0, 4)) < main.year);
  const earlier = reachesBack ? parseYear(await getJson(fetchImpl, launchesYearUrl(main.year - 1))) : null;
  return `${JSON.stringify(newProjects(main, earlier, asOf, now.toISOString().slice(0, 10)))}\n`;
}

/** A stored or new file is exactly this shape, or it is not used. */
export function checkNewProjects(text: string): NewProjects | null {
  let x: unknown;
  try { x = JSON.parse(text); } catch { return null; }
  if (!isObj(x) || Object.keys(x).join() !== 'new_projects_90d,units_90d,window_start,as_of,basis,source_label,source_url') return null;
  const n = (v: unknown, min: number) => typeof v === 'number' && Number.isInteger(v) && v >= min;
  const ok = n(x.new_projects_90d, 1) && n(x.units_90d, 0) && isoDay(x.window_start) && isoDay(x.as_of) && x.basis === BASIS && x.source_label === LABEL && x.source_url === PAGE;
  return ok ? (x as unknown as NewProjects) : null;
}
