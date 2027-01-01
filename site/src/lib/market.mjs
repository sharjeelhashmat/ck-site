// Market figures on /areas, the area guides and /new-launches. Plain ESM + JSDoc so the Astro build, the browser and
// node:test share one implementation. Every renderer returns '' when it has nothing to show: production never shows an
// empty box, a zero, a spinner or a placeholder. Text colours come from Rules 1c tokens only (rises Ink, falls Brass Deep).
// Sources are named, never linked (owner decision 2026-11-06, "remove source links only"): the URLs below and any
// source_url in a response or data file are kept as data for verification and are never rendered as an <a href>.

import { changeAgrees, renderCardGrid, renderDataCard, sortOrder } from './chart.mjs';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SPANS = { H1: [1, 6], H2: [7, 12], Q1: [1, 3], Q2: [4, 6], Q3: [7, 9], Q4: [10, 12] };
const MINUS = '−';

export const SOURCES = {
  dubaiTx: { name: 'Dubai Land Department, Real Estate Transactions open data via Data.Dubai (Open Data Licence)', url: 'https://data.dubai/en/l/470061' },
  adrec: { name: 'Abu Dhabi Real Estate Centre (ADREC)', url: 'https://adrec.gov.ae/en' },
};
export const EMIRATES = { dubai: 'Dubai', abu_dhabi: 'Abu Dhabi' };

const MONTH_ID = /^\d{4}-(0[1-9]|1[0-2])$/;
const monthName = (m) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const prevMonth = (m) => { const y = Number(m.slice(0, 4)), n = Number(m.slice(5, 7)); return n === 1 ? `${y - 1}-12` : `${y}-${String(n - 1).padStart(2, '0')}`; };
/** "Nov 2026", "Jan to Oct 2026" or "Dec 2025 to Jan 2026". @param {string} a @param {string} b YYYY-MM */
const monthSpan = (a, b) => (a === b ? monthName(a) : a.slice(0, 4) === b.slice(0, 4) ? `${MONTHS[Number(a.slice(5, 7)) - 1]} to ${monthName(b)}` : `${monthName(a)} to ${monthName(b)}`);

/**
 * Which months of first..last (YYYY-MM) came from which source (owner EXECUTE 2026-12-16, "credit must accurately name DLD
 * open data and the Data Dubai backup"). backup_from is the Worker's first month served from the backup source (owner
 * decision 2026-12-11: Data Dubai while Data.Dubai's feed is unavailable; CC BY 4.0 requires the credit wherever those
 * figures are shown). Named, never linked. null when no month in the range is a backup month (or the input is malformed):
 * the source line is then the official one, unchanged.
 * @param {unknown} first @param {unknown} last @param {unknown} from
 * @returns {{official: string|null, backup: string}|null}
 */
export function sourceSplit(first, last, from) {
  if (![first, last, from].every((m) => typeof m === 'string' && MONTH_ID.test(m))) return null;
  const f = /** @type {string} */ (first), l = /** @type {string} */ (last), b = /** @type {string} */ (from);
  if (f > l || b > l) return null;
  const start = b > f ? b : f;
  return { official: b > f ? monthSpan(f, prevMonth(b)) : null, backup: monthSpan(start, l) };
}

const OFFICIAL_TX = 'Dubai Land Department, Real Estate Transactions open data via Data.Dubai (Open Data Licence)';
/**
 * The Dubai transactions credit for the months first..last, without the leading "Source: " and the closing full stop.
 * No backup month: the official credit as before. Otherwise each part names its months, e.g. "Dubai Land Department (DLD)
 * Real Estate Transactions open data: Jan to Oct 2026 via Data.Dubai (Open Data Licence); Nov 2026 via the Data Dubai
 * backup (datadubai.ae), CC BY 4.0".
 * @param {unknown} first @param {unknown} last @param {unknown} from
 */
export function dubaiTxCredit(first, last, from) {
  const s = sourceSplit(first, last, from);
  if (!s) return OFFICIAL_TX;
  const backup = `${s.backup} via the Data Dubai backup (datadubai.ae), CC BY 4.0`;
  return `Dubai Land Department (DLD) Real Estate Transactions open data: ${s.official ? `${s.official} via Data.Dubai (Open Data Licence); ` : ''}${backup}`;
}

/** YYYY-MM months of a period id ("2026-YTD11" -> 2026-01..2026-11), or null. @param {string} id */
const periodMonths = (id) => {
  const p = parsePeriod(id);
  return p ? [`${p.year}-${String(p.first).padStart(2, '0')}`, `${p.year}-${String(p.last).padStart(2, '0')}`] : null;
};

/** @param {string} s */
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * "2026-H1" -> {year, span, first: 1, last: 6}; the Dubai year to date "2026-YTD10" -> {year, span: 'YTD', first: 1, last: 10};
 * anything else null. @param {string} id
 */
export function parsePeriod(id) {
  const m = /^(\d{4})-(H1|H2|Q1|Q2|Q3|Q4|YTD(0[1-9]|1[0-2]))$/.exec(id ?? '');
  if (!m) return null;
  if (m[3]) return { year: Number(m[1]), span: 'YTD', first: 1, last: Number(m[3]) };
  const [first, last] = SPANS[m[2]];
  return { year: Number(m[1]), span: m[2], first, last };
}

/** @param {string} id */
export const isYtd = (id) => parsePeriod(id)?.span === 'YTD';

/** "2026-H1" -> "Jan to Jun 2026"; "2026-Q3" -> "Jul to Sep 2026"; "2026-YTD10" -> "Jan to Oct 2026"; "2026-YTD01" -> "Jan 2026". @param {string} id */
export function periodLabel(id) {
  const p = parsePeriod(id);
  if (!p) throw new Error(`bad period ${id}`);
  return p.first === p.last ? `${MONTHS[p.first - 1]} ${p.year}` : `${MONTHS[p.first - 1]} to ${MONTHS[p.last - 1]} ${p.year}`;
}

/** The same span one year earlier (a year to date: the same months). @param {string} id */
export function priorPeriodId(id) {
  const p = parsePeriod(id);
  if (!p) throw new Error(`bad period ${id}`);
  return `${p.year - 1}-${id.slice(5)}`;
}

const ym = (year, month) => `${year}-${String(month).padStart(2, '0')}`;

/**
 * The period a /market/areas or /market/area body was computed for, or '' when it cannot be trusted: its id must parse,
 * and the months the body names (first_month, last_month, prior_first_month, prior_last_month) must be exactly the id's.
 * A year to date must name them; a half or quarter from an older Worker may omit all four. The label on the page is built
 * from this id, so it always matches the months served.
 * @param {any} body
 */
export function servedPeriod(body) {
  const id = body?.period;
  const p = parsePeriod(id);
  if (!p) return '';
  const want = { first_month: ym(p.year, p.first), last_month: ym(p.year, p.last), prior_first_month: ym(p.year - 1, p.first), prior_last_month: ym(p.year - 1, p.last) };
  const keys = Object.keys(want);
  const named = keys.filter((k) => body[k] !== undefined);
  if (!named.length && p.span !== 'YTD') return id;
  if (named.length !== keys.length || keys.some((k) => body[k] !== want[k])) return '';
  if (body.prior_period !== undefined && body.prior_period !== priorPeriodId(id)) return '';
  return id;
}

/** The name ADREC gives the report: "2026-H1" -> "H1 2026", "2026-Q3" -> "Q3 2026". @param {string} id */
export function reportName(id) {
  const p = parsePeriod(id);
  if (!p) throw new Error(`bad period ${id}`);
  return `${p.span} ${p.year}`;
}

/** @param {string} id */
export const isHalfYear = (id) => /-H[12]$/.test(id);

/** "2026-10-09" -> "9 Oct 2026". @param {string} iso */
export function fmtDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  if (!m) return '';
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/** "2026-06-20" -> "Jun 2026". @param {string} iso */
export function fmtMonth(iso) {
  const m = /^(\d{4})-(\d{2})-\d{2}/.exec(iso ?? '');
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : '';
}

/** One decimal, AED billions. @param {number} x */
export const fmtBn = (x) => `AED ${x.toFixed(1)}bn`;

/** A real, finite number above zero (never a numeric string, NaN or Infinity). @param {unknown} x */
const pos = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0;

/**
 * Change against the same period last year.
 *   positive "+N%", negative "−N%" (true minus), >= +200% "≈N×" with N = round(1 + pct/100),
 *   null "change n/p", Dubai prior_zero "new this year", ADREC change_text as given.
 * @param {{change_pct?: number|null, prior_zero?: boolean, change_text?: string}} a
 * @returns {{text: string, dir: 'rise'|'fall'|'flat'|'none', rank: [number, number]|null}}
 */
export function formatChange(a) {
  if (typeof a.change_text === 'string' && a.change_text) {
    const n = Number((/(\d+(?:\.\d+)?)/.exec(a.change_text) ?? [])[1]);
    return { text: a.change_text, dir: 'rise', rank: /×/.test(a.change_text) && Number.isFinite(n) ? [1, n] : null };
  }
  if (a.prior_zero) return { text: 'new this year', dir: 'none', rank: null };
  const pct = a.change_pct;
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return { text: 'change n/p', dir: 'none', rank: null };
  if (pct >= 200) {
    const n = Math.round(1 + pct / 100);
    return { text: `≈${n}×`, dir: 'rise', rank: [1, n] };
  }
  const r = Math.round(pct);
  if (r > 0) return { text: `+${r}%`, dir: 'rise', rank: [0, pct] };
  if (r < 0) return { text: `${MINUS}${Math.abs(r)}%`, dir: 'fall', rank: [0, pct] };
  return { text: '0%', dir: 'flat', rank: [0, pct] };
}

/** Areas that have a change, highest first; "≈N×" values rank above percentages. */
export function rankByChange(areas) {
  return areas
    .map((a) => ({ a, c: formatChange(a) }))
    .filter((x) => x.c.rank)
    .sort((x, y) => y.c.rank[0] - x.c.rank[0] || y.c.rank[1] - x.c.rank[1] || x.a.rank - y.a.rank);
}

/** @param {number} x */
const pct1 = (x) => `${x.toFixed(1)}%`;

// ---- /areas section 3: year to date ----------------------------------------------------------------------------------

/**
 * @param {'dubai'|'abu_dhabi'} emirate
 * @param {{sales_bn: number, total_bn: number, mortgages_bn: number, as_of: string, year?: number, backup_from?: string}|null} ytd
 */
export function renderYtd(emirate, ytd) {
  if (!ytd || !pos(ytd.sales_bn) || !pos(ytd.total_bn) || !pos(ytd.mortgages_bn) || !fmtDate(ytd.as_of)) return '';
  const year = String(ytd.year ?? Number(ytd.as_of.slice(0, 4)));
  const tiles = [
    [ytd.sales_bn, `sales, ${year} to date`],
    [ytd.total_bn, `total transactions, ${year} to date`],
    [ytd.mortgages_bn, `mortgages, ${year} to date`],
  ];
  const source = emirate === 'dubai'
    ? (sourceSplit(`${year}-01`, ytd.as_of.slice(0, 7), ytd.backup_from)
      ? `Source: ${esc(dubaiTxCredit(`${year}-01`, ytd.as_of.slice(0, 7), ytd.backup_from))}. Figures 1 Jan to ${esc(fmtDate(ytd.as_of))}.`
      : `Source: ${OFFICIAL_TX}, 1 Jan to ${esc(fmtDate(ytd.as_of))}.`)
    : `Source: Abu Dhabi Real Estate Centre (ADREC), published year-to-date figures, as of ${esc(fmtDate(ytd.as_of))}.`;
  return `<section class="mk-block" aria-labelledby="mk-ytd-${emirate}">
<h2 id="mk-ytd-${emirate}" class="mk-h2">${esc(year)} so far · ${EMIRATES[emirate]}</h2>
<div class="mk-tiles">${tiles.map(([v, l]) => `<div class="mk-tile"><p class="mk-tile-value">${fmtBn(v)}</p><p class="mk-tile-label">${esc(l)}</p></div>`).join('')}</div>
<p class="mk-src">${source}</p>
</section>`;
}

/** " (Nov 2026 via the Data Dubai backup)" when the period has backup months, else ''. @param {{period: string, backup_from?: string}} d */
const backupNote = (d) => {
  const s = sourceSplit(...(periodMonths(d.period) ?? []), d.backup_from);
  return s ? ` (${esc(s.backup)} via the Data Dubai backup)` : '';
};

// ---- Data cards (Rules 1c v6.9, "Brand data standard") ----------------------------------------------------------------

const GAP = ' data-chart-gap="prior-period-not-in-data"';
const OFFICIAL = { dubai: 'DLD', abu_dhabi: 'ADREC' };

/** The bar pair for one area: '' (null) unless both periods are in the data; the prior is never estimated in code. */
function areaPair(period, a, name) {
  if (!pos(a.prior_value_bn) || !pos(a.value_bn)) return null;
  const prior = priorPeriodId(period);
  return {
    name, earlierLabel: String(parsePeriod(prior).year), laterLabel: String(parsePeriod(period).year),
    earlierName: periodLabel(prior), laterName: periodLabel(period),
    earlier: a.prior_value_bn, later: a.value_bn, earlierText: fmtBn(a.prior_value_bn), laterText: fmtBn(a.value_bn), change: formatChange(a).text,
  };
}

/**
 * The /areas cards, in sales value order. Common name first (the Worker's label), the DLD or ADREC name under it when
 * they differ; a row with no common name (e.g. Al Yelayiss 1) shows its official name only. A card with both periods
 * carries the bar pair (its current value is printed on the bar); a card without them shows the value and records the
 * gap. The rank label reads "#n" and, for the sort toggle, "#n by change" ('' for a row with no comparable change).
 * @param {'dubai'|'abu_dhabi'} emirate @param {string} period @param {AreaRow[]} areas
 */
export function areaCards(emirate, period, areas) {
  const order = sortOrder(areas.map((a) => ({ changeRank: formatChange(a).rank })), 'change');
  const byChange = new Map(order.filter((i) => formatChange(areas[i]).rank).map((i, n) => [i, n + 1]));
  return areas.map((a, i) => {
    const c = formatChange(a);
    const name = a.label || a.area;
    const pair = areaPair(period, a, name);
    return {
      name, official: a.label && a.label !== a.area ? `${OFFICIAL[emirate]}: ${a.area}` : '',
      rank: { value: `#${a.rank}`, change: byChange.has(i) ? `#${byChange.get(i)} by change` : '' },
      value: pair ? '' : fmtBn(a.value_bn), pair,
      foot: { left: `${pct1(a.share_pct)} of ${EMIRATES[emirate]} total`, change: c.text, dir: c.dir },
      attrs: ` data-order-value="${i}" data-order-change="${order.indexOf(i)}"${pair ? '' : GAP}`,
    };
  });
}

// ---- /areas: top areas ------------------------------------------------------------------------------------------------

/**
 * One section per emirate, the same for both (owner symmetry rule, 2026-11-07): "Top areas · <emirate>", the period chip
 * and sentence, the Sort by toggle (Sales value, the default and the order in the markup; Change vs last year) over one
 * grid of the cards (lib/card-sort.mjs reorders them), then the notes and source lines. There is no separate change
 * table: the cards carry the change. Abu Dhabi: the n/p note, the approved chart caption and the report line under the
 * grid; in change order the n/p areas go last, without a change rank.
 * @param {'dubai'|'abu_dhabi'} emirate
 * @param {{period: string, areas: AreaRow[], published?: string|null, chart_caption?: string, backup_from?: string}} d
 */
export function renderTop(emirate, d) {
  const areas = (d?.areas ?? []).filter((a) => a.value_bn > 0);
  if (!areas.length || !parsePeriod(d.period)) return '';
  const label = periodLabel(d.period);
  const prior = periodLabel(priorPeriodId(d.period));
  const cards = areaCards(emirate, d.period, areas);
  const charted = cards.some((c) => c.pair);
  // One sentence per emirate, naming its own period (owner decision 2026-11-05): Dubai shows its latest year to date
  // from DLD, Abu Dhabi ADREC's latest by-area period. The two never claim to share a period.
  const note = emirate === 'dubai'
    ? (isYtd(d.period) ? `<p class="mk-note">Dubai: ${esc(label)} against the same months of ${esc(String(parsePeriod(d.period).year - 1))}, from DLD open data${backupNote(d)}, updated monthly. The latest month can still rise slightly as late registrations arrive.</p>` : '')
    : `<p class="mk-note">Abu Dhabi: ${esc(label)}, the latest period ADREC publishes by area.</p>`;
  const sort = cards.some((c) => c.rank.change)
    ? `<div class="dc-sort" role="group" aria-labelledby="dc-sort-${emirate}"><span class="dc-sort-label" id="dc-sort-${emirate}">Sort by</span><div class="dc-sort-buttons">`
      + `<button type="button" data-sort="value" aria-pressed="true">Sales value</button><button type="button" data-sort="change" aria-pressed="false">Change vs last year</button></div></div>`
    : '';
  let after;
  if (emirate === 'dubai') {
    after = `<p class="mk-src">Source: ${esc(dubaiTxCredit(...(periodMonths(d.period) ?? []), d.backup_from))}. Residential sales value. Area names as registered by DLD.</p>`;
  } else {
    const missing = cards.filter((c) => !c.rank.change).length;
    const np = missing > 0
      ? `<p class="mk-src">ADREC did not publish a year-on-year change for ${missing} of the top areas (n/p = not published). They are left out of this ranking rather than estimated.</p>\n`
      : '';
    const caption = charted && d.chart_caption ? `<p class="dc-src">${esc(d.chart_caption)}</p>\n` : '';
    after = `${np}${caption}<p class="mk-src">Source: Abu Dhabi Real Estate Centre (ADREC), ${esc(reportName(d.period))} market report${d.published ? ` (published ${esc(fmtDate(d.published))})` : ''}. Residential sales value.</p>`;
  }
  return `<section class="mk-block" aria-labelledby="mk-top-${emirate}">
<h2 id="mk-top-${emirate}" class="mk-h2">Top areas · ${EMIRATES[emirate]}</h2>
<p class="mk-chip">${esc(label)} vs ${esc(prior)}</p>${note}
${sort}${renderCardGrid(cards, { cols: 4, attrs: ' data-sortable="yes"' })}
${after}
</section>`;
}

/**
 * Dubai /market/areas -> the rows the renderers take. A malformed row (rank not a positive whole number, no area name,
 * value_bn or share_pct not a finite number, change_pct neither a finite number nor null/absent) is dropped, never shown
 * as NaN or undefined.
 */
export function dubaiRows(body) {
  const top = body?.dubai?.top8;
  if (!Array.isArray(top)) return [];
  return top
    .filter((a) => a && typeof a === 'object'
      && Number.isInteger(a.rank) && a.rank > 0
      && typeof a.area_en === 'string' && a.area_en.trim() !== ''
      && pos(a.value_bn)
      && typeof a.share_pct === 'number' && Number.isFinite(a.share_pct) && a.share_pct >= 0
      && (a.change_pct == null || (typeof a.change_pct === 'number' && Number.isFinite(a.change_pct))))
    .map((a) => ({
      rank: a.rank, area: a.area_en, label: typeof a.label === 'string' && a.label ? a.label : null, value_bn: a.value_bn,
      share_pct: a.share_pct, change_pct: a.change_pct ?? null, prior_zero: a.prior_zero === true,
      // The same months a year earlier, once the Worker returns it (only a finite number above zero; otherwise absent).
      ...(pos(a.prior_value_bn) ? { prior_value_bn: a.prior_value_bn } : {}),
    }));
}

// ---- Area guide: live figures card ----------------------------------------------------------------------------------

/**
 * The figures card on a guide page: one data card (value, share, the DLD or ADREC name when it differs from the guide's
 * name, the bar pair, change). On an Abu Dhabi guide with a chart the source line is the approved chart caption, which
 * names the same ADREC report (Coordinator decision 2026-11-07: one source line); otherwise the report line as before.
 * @param {'dubai'|'abu_dhabi'} emirate
 * @param {{period: string, area: AreaRow, name?: string, dldArea?: string, published?: string|null, source_url?: string, chart_caption?: string, backup_from?: string}|null} d
 */
export function renderGuideCard(emirate, d) {
  const a = d?.area;
  if (!a || !(a.value_bn > 0) || !parsePeriod(d.period)) return '';
  const label = periodLabel(d.period);
  const prior = periodLabel(priorPeriodId(d.period));
  const c = formatChange(a);
  const officialName = emirate === 'dubai' ? d.dldArea : a.area;
  const name = d.name || officialName || a.area;
  const pair = areaPair(d.period, a, name);
  // A Dubai name that is the DLD area plus a qualifier in brackets (its DLD label, e.g. "Saih Shuaib 1 (incl. Jebel Ali
  // Hills)") is shown in full on the DLD line, so the card says what the figures cover even when there is no chart.
  const qualified = emirate === 'dubai' && Boolean(d.dldArea) && name.startsWith(`${d.dldArea} (`);
  const source = emirate === 'dubai'
    ? `Source: ${esc(dubaiTxCredit(...(periodMonths(d.period) ?? []), d.backup_from))}. Residential sales value${d.dldArea ? ` for the DLD area ${esc(d.dldArea)}` : ''}.`
    : pair && d.chart_caption
      ? esc(d.chart_caption)
      : `Source: Abu Dhabi Real Estate Centre (ADREC), ${esc(reportName(d.period))} market report${d.published ? ` (published ${esc(fmtDate(d.published))})` : ''}. Residential sales value.`;
  return renderDataCard({
    single: true, heading: 'none', name,
    top: `<p class="mk-chip">${esc(label)} vs ${esc(prior)}</p>`,
    official: qualified ? `${OFFICIAL[emirate]}: ${name}` : officialName && officialName !== name ? `${OFFICIAL[emirate]}: ${officialName}` : '',
    value: fmtBn(a.value_bn), valueLabel: `residential sales value, ${label}`,
    pair,
    foot: { left: `${pct1(a.share_pct)} of ${EMIRATES[emirate]} total`, change: c.text, dir: c.dir },
    src: `<p class="mk-src">${source}</p>`,
  });
}

// ---- /new-launches: Launch activity ---------------------------------------------------------------------------------

/** @param {number} n */
const int = (n) => n.toLocaleString('en-GB');
const plural = (n, one, many) => `${int(n)} ${n === 1 ? one : many}`;

/** The DLD projects dataset is not refreshed every week: older than this, the Dubai card is not shown at all. */
export const LAUNCH_MAX_AGE_DAYS = 120;
const todayIso = () => new Date().toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/** @param {any} d @param {string} [today] YYYY-MM-DD */
export function renderLaunchDubai(d, today = todayIso()) {
  if (!d || !fmtMonth(d.as_of) || !(daysBetween(d.as_of, today) <= LAUNCH_MAX_AGE_DAYS)) return '';
  const lines = [];
  // The 90 days end at the data's date, so the label names that month (owner-approved copy 2026-10-18, audit item 33).
  if (d.new_projects_90d > 0) lines.push(`<p class="mk-lead">${plural(d.new_projects_90d, 'new project', 'new projects')} registered in the 90 days to ${esc(fmtMonth(d.as_of))}</p>`);
  const top = (d.top_areas_90d ?? []).filter((a) => a.count > 0).slice(0, 5);
  if (top.length) {
    lines.push(`<p class="mk-sub">Top areas</p><ol class="mk-list">${top.map((a) => `<li><span>${esc(a.area_en)}${a.label ? ` <span class="mk-label">${esc(a.label)}</span>` : ''}</span><span class="mk-num">${int(a.count)}</span></li>`).join('')}</ol>`);
  }
  if (d.active_projects > 0) lines.push(`<p class="mk-line">${plural(d.active_projects, 'active project', 'active projects')}</p>`);
  if (d.pipeline_units > 0) lines.push(`<p class="mk-line">${plural(d.pipeline_units, 'unit', 'units')} across active projects</p>`);
  if (!lines.length) return '';
  // The month the data is from (the dataset's load date), never the day the sync ran.
  return `<article class="mk-launch"><h3>Dubai</h3>${lines.join('')}
<p class="mk-src">Source: Dubai Land Department, Real Estate Projects open data via Data.Dubai (Open Data Licence), as of ${esc(fmtMonth(d.as_of))}.</p></article>`;
}

export function renderLaunchAbuDhabi(d) {
  if (!d || !(d.sales_value_bn > 0) || !(d.transaction_value_bn > 0) || !(d.mortgage_value_bn > 0) || !fmtDate(d.as_of)) return '';
  return `<article class="mk-launch"><h3>Abu Dhabi</h3>
<p class="mk-lead">${fmtBn(d.sales_value_bn)} in sales, ${esc(String(d.year))} to date</p>
<p class="mk-line">${fmtBn(d.transaction_value_bn)} total transactions</p>
<p class="mk-line">${fmtBn(d.mortgage_value_bn)} mortgages</p>
<p class="mk-src">Source: Abu Dhabi Real Estate Centre (ADREC), published year-to-date figures, as of ${esc(fmtDate(d.as_of))}.</p></article>`;
}

/** Both cards, or one full-width card, or '' (panel hidden). @param {any} body @param {string} [today] YYYY-MM-DD */
export function renderLaunchPanel(body, today = todayIso()) {
  const cards = [renderLaunchDubai(body?.dubai, today), renderLaunchAbuDhabi(body?.abu_dhabi)].filter(Boolean);
  if (!cards.length) return '';
  return `<div class="mk-launch-grid${cards.length === 1 ? ' mk-launch-grid--one' : ''}">${cards.join('')}</div>`;
}

// ---- Build-time checks for the two hand-maintained data files ------------------------------------------------------

/**
 * A prior derived from ADREC's published change (owner decision 2026-11-07, AD option B): value_bn / (1 + change_pct / 100),
 * rounded to one decimal. That rounding moves it by at most 0.05bn, so the stored prior must lie within 0.05bn of the
 * quotient (plus 1e-9 for floating point). This is the only tolerance added; changeAgrees keeps its own bounds.
 * @param {number} prior @param {number} value @param {number} pct
 */
export const derivedPriorAgrees = (prior, value, pct) => Math.abs(prior - value / (1 + pct / 100)) <= 0.05 + 1e-9;

/**
 * site/src/data/adrec-areas.json. Figures enter only when confirmed against ADREC's own report (Rules 3, relay rule);
 * the card count stays even. Returns the problems; the build fails on any.
 * @param {any} f @param {string[]} guideSlugs
 */
export function checkAdrecAreas(f, guideSlugs) {
  const e = [];
  if (!parsePeriod(f?.period)) e.push('period must look like 2026-H1, 2026-H2 or 2026-Q3');
  if (!Array.isArray(f?.areas)) return [...e, 'areas must be a list'];
  if (f.areas.length % 2) e.push('keep the card count even');
  if (f.areas.length) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.published ?? '')) e.push('published (YYYY-MM-DD) is required once areas are listed');
    // Stored as the verification record only: the source line names ADREC and is never a link (owner decision 2026-11-06).
    if (!/^https:\/\/adrec\.gov\.ae\//.test(f.source_url ?? '')) e.push("source_url must be ADREC's own page or report");
    if (!(f.total_res_bn > 0)) e.push('total_res_bn is required once areas are listed');
  }
  // Shares are value / emirate total, one decimal: a typo in either shows up here.
  if (f.total_res_bn > 0) {
    f.areas.forEach((a, i) => {
      if (a.value_bn > 0 && Math.abs(Math.round((a.value_bn / f.total_res_bn) * 1000) / 10 - a.share_pct) > 0.1) e.push(`areas[${i}]: share_pct ${a.share_pct} does not match value_bn / total_res_bn`);
    });
  }
  f.areas.forEach((a, i) => {
    const at = `areas[${i}]`;
    if (a.rank !== i + 1) e.push(`${at}: rank must be ${i + 1}`);
    if (typeof a.area !== 'string' || !a.area) e.push(`${at}: area`);
    if (!(a.value_bn > 0)) e.push(`${at}: value_bn`);
    if (!(a.share_pct > 0)) e.push(`${at}: share_pct`);
    const hasText = typeof a.change_text === 'string';
    if (hasText === ('change_pct' in a)) e.push(`${at}: exactly one of change_pct (number or null) and change_text`);
    if ('change_pct' in a && a.change_pct !== null && typeof a.change_pct !== 'number') e.push(`${at}: change_pct`);
    // Optional: the same period a year earlier, as ADREC states it or derived from its published change (charted; Rules 1c
    // v6.6). It must agree with the published change; a row without a published change cannot carry one.
    if ('prior_value_bn' in a) {
      const stated = hasText ? a.change_text : typeof a.change_pct === 'number' ? `${a.change_pct}%` : null;
      if (!pos(a.prior_value_bn)) e.push(`${at}: prior_value_bn must be a number above zero`);
      else if (stated === null) e.push(`${at}: prior_value_bn needs a published change`);
      else if (!changeAgrees(a.prior_value_bn, a.value_bn, stated) && !(typeof a.change_pct === 'number' && derivedPriorAgrees(a.prior_value_bn, a.value_bn, a.change_pct))) e.push(`${at}: prior_value_bn ${a.prior_value_bn} does not match value_bn ${a.value_bn} and change ${stated}`);
    }
    if (!guideSlugs.includes(a.guide)) e.push(`${at}: guide ${a.guide} is not an Abu Dhabi guide`);
  });
  // The chart caption says where the prior values come from: required once any row carries one, plain text, no link.
  if (f.areas.some((a) => 'prior_value_bn' in a) && !(typeof f.chart_caption === 'string' && f.chart_caption.trim())) e.push('chart_caption is required once a prior_value_bn is listed');
  if ('chart_caption' in f && (typeof f.chart_caption !== 'string' || /[<>]|https?:|www\./i.test(f.chart_caption))) e.push('chart_caption must be plain text with no link');
  return e;
}

/**
 * site/src/data/launch-reviews.json ("Launches I'm watching"). Ships empty. Every item needs its permit number and QR
 * and the agency name and ORN; Abu Dhabi items are refused until GOLIVE.abuDhabiLicensed.
 * @param {any} items @param {{abuDhabiLicensed: boolean}} golive
 */
export const PERMIT_QR_RE = /^\/permits\/[a-z0-9][a-z0-9_-]{0,80}\.(png|svg)$/;

export function checkLaunchReviews(items, golive) {
  if (!Array.isArray(items)) return ['launch-reviews.json must be a list'];
  const e = [];
  items.forEach((it, i) => {
    for (const k of ['permit_number', 'permit_qr', 'agency_name', 'agency_orn']) if (typeof it?.[k] !== 'string' || !it[k].trim()) e.push(`item ${i + 1}: ${k} is required`);
    // The permit QR is a file in site/public/permits/ (audit item 19): never a remote image another host could change.
    if (typeof it?.permit_qr === 'string' && it.permit_qr.trim() && !PERMIT_QR_RE.test(it.permit_qr)) {
      e.push(`item ${i + 1}: permit_qr must be a self-hosted /permits/<name>.png or .svg path`);
    }
    if (it?.emirate !== 'dubai' && it?.emirate !== 'abu_dhabi') e.push(`item ${i + 1}: emirate must be dubai or abu_dhabi`);
    if (it?.emirate === 'abu_dhabi' && !golive.abuDhabiLicensed) e.push(`item ${i + 1}: Abu Dhabi items are refused while GOLIVE.abuDhabiLicensed is false`);
  });
  return e;
}
