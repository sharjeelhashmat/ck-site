// Finish-all (owner instructions 2026-10-11 to 2026-10-16): go-live settings (B), newsletter fix (C), FAQ link (D),
// /areas (E), the 16 area guides (F) and the /new-launches panel and cards (A). Run after `npm run build`.
// Browser behaviour (the switch, sticky bar, 360px layout, newsletter success) is in tests/e2e/browser.e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GOLIVE_TEST } from './helpers/golive.mjs';
import { BUILD, PERSON_IDS, leadCaptureDist } from './helpers/build-mode.mjs';
import { decodeEntities, stripScripts, stripStyles, stripTags } from '../scripts/html-text.mjs';
import {
  checkAdrecAreas, checkLaunchReviews, dubaiRows, formatChange, fmtDate, fmtMonth, isHalfYear, isYtd, periodLabel, priorPeriodId, rankByChange,
  renderGuideCard, renderLaunchPanel, renderTop, renderYtd, servedPeriod,
} from '../src/lib/market.mjs';
import { decide } from '../src/lib/areas-page.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const read = (p) => readFileSync(join(dist, p), 'utf8');
const src = (p) => readFileSync(join(root, p), 'utf8');
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const htmlFiles = walk(dist).filter((f) => f.endsWith('.html'));
const main = (p) => read(p).match(/<main id="main">([\s\S]*?)<\/main>/)[1];
// The newsletter, the FAQ form answers and the "Ask me" lines exist only with lead capture (golive.ts LEAD_CAPTURE): their
// checks read a lead-capture build (site/dist when it has it); soft launch (site/dist otherwise) is checked for their absence.
const LEAD = leadCaptureDist().dir;
const readL = (p) => readFileSync(join(LEAD, p), 'utf8');
const mainL = (p) => readL(p).match(/<main id="main">([\s\S]*?)<\/main>/)[1];
const leadHtmlFiles = walk(LEAD).filter((f) => f.endsWith('.html'));
const text = (h) => decodeEntities(stripTags(stripStyles(stripScripts(h)), ' '))
  .replace(/\s+/g, ' ').replace(/ ([,.;:)])/g, '$1');
const GUIDES = JSON.parse(src('src/data/area-guides.json')).guides;
const ADREC = JSON.parse(src('src/data/adrec-areas.json'));

// ---------- B. Go-live settings ----------
test('B: golive.ts ships with every agency value empty, Abu Dhabi off, and soft launch on with indexing (Rules v5.9 section 8d)', () => {
  const g = src('src/lib/golive.ts').match(/const COMMITTED: GoLive = \{([\s\S]*?)\};/)[1];
  for (const k of ['agencyName', 'agencyOrn', 'agencyAddress', 'brokerBrn', 'advertiserPermitNo']) assert.match(g, new RegExp(`\\b${k}: '',`), k);
  for (const k of ['abuDhabiLicensed']) assert.match(g, new RegExp(`\\b${k}: false,`), k);
  // Soft launch (owner 2026-11-05): public and indexable with no agency, ORN, BRN or permit, and no lead capture.
  for (const k of ['indexing', 'softLaunch']) assert.match(g, new RegExp(`\\b${k}: true,`), k);
});

test('B: the build under test shows its go-live values and nothing else: none with GOLIVE empty (and every page noindex)', () => {
  const permit = BUILD.golive.advertiserPermitNo;
  const disclosure = BUILD.affiliation ? `${BUILD.affiliation}${permit ? ` · UAE Media Council advertiser permit ${permit}` : ''}` : '';
  for (const f of htmlFiles) {
    const h = read(f.slice(dist.length + 1));
    assert.doesNotMatch(h, /RERA card/, f);
    assert.doesNotMatch(h, /"worksFor"/, `${f}: JSON-LD (no agency address in either test mode)`);
    if (!BUILD.affiliation) {
      assert.doesNotMatch(h, /Working with|\bORN\b|\bBRN\b|advertiser permit|<p class="disclosure">/, f);
      assert.doesNotMatch(h, /"identifier"/, `${f}: JSON-LD`);
    } else {
      assert.ok(h.includes(`<p class="disclosure">${disclosure}</p>`), `${f}: footer disclosure`);
      const ld = JSON.parse(h.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
      const person = ld['@graph'] ? ld['@graph'].find((n) => n['@type'] === 'Person') : ld;
      assert.deepEqual((person.identifier ?? []).map((i) => [i.name, i.value]), PERSON_IDS, `${f}: JSON-LD identifiers`);
    }
    if (!BUILD.indexable) assert.match(h, /<meta name="robots" content="noindex,nofollow">/, f);
  }
  assert.match(read('robots.txt'), BUILD.indexable ? /^User-agent: \*\nAllow: \/\n\nSitemap: https:\/\/www\.sharjeelhashmat\.com\/sitemap-index\.xml\n$/ : /^User-agent: \*\nAllow: \/\n$/);
});

test('B: a full GOLIVE public build shows each value where it belongs; GOLIVE without the deploy switch stays noindex', () => {
  const env = (indexable) => ({ ...process.env, PUBLIC_INDEXABLE: indexable, GOLIVE_OVERRIDES: JSON.stringify({ ...JSON.parse(GOLIVE_TEST), agencyAddress: 'Office 1, Example Tower, Dubai' }) });
  const out = mkdtempSync(join(tmpdir(), 'ck-golive-'));
  const r = spawnSync('npx', ['astro', 'build', '--outDir', out], { cwd: root, env: env('true'), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const page = (p) => readFileSync(join(out, p), 'utf8');
  const footer = page('index.html').match(/<footer[\s\S]*<\/footer>/)[0];
  // Owner 2026-10-26: ORN = the agency, BRN = the broker (the RERA card number), so there is no separate card line.
  assert.match(footer, /<p class="disclosure">Working with Example Agency · ORN TEST-ORN · BRN TEST-BRN · UAE Media Council advertiser permit TEST-PERMIT<\/p>/);
  assert.match(page('about.html'), /<p class="fine"[^>]*>Working with Example Agency · ORN TEST-ORN · BRN TEST-BRN<\/p>/);
  assert.match(page('faq.html'), /Working with Example Agency · ORN TEST-ORN · BRN TEST-BRN<\/p>/);
  assert.match(page('index.html'), /<p>Working with Example Agency · ORN TEST-ORN · BRN TEST-BRN<\/p>/, 'print header');
  for (const f of walk(out).filter((p) => p.endsWith('.html'))) {
    const h = readFileSync(f, 'utf8');
    assert.doesNotMatch(h, /RERA card/, `${f}: no RERA card line`);
    assert.doesNotMatch(h, /BRN TEST-ORN|ORN TEST-BRN/, `${f}: ORN and BRN never swapped`);
  }
  // Audit item 16: Person and the agency in an @graph, linked by @id; the ORN on the agency, the BRN and permit on the person.
  const ld = JSON.parse(page('index.html').match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  const [person, agency] = ld['@graph'];
  assert.equal(person['@type'], 'Person');
  assert.deepEqual(person.worksFor, { '@id': 'https://www.sharjeelhashmat.com/#agency' });
  assert.deepEqual(person.identifier.map((i) => [i.name, i.value]), [['BRN', 'TEST-BRN'], ['UAE Media Council advertiser permit', 'TEST-PERMIT']]);
  assert.deepEqual(agency, {
    '@type': 'RealEstateAgent', '@id': 'https://www.sharjeelhashmat.com/#agency', name: 'Example Agency',
    identifier: [{ '@type': 'PropertyValue', name: 'ORN', value: 'TEST-ORN' }],
    address: { '@type': 'PostalAddress', streetAddress: 'Office 1, Example Tower, Dubai', addressCountry: 'AE' },
    areaServed: 'United Arab Emirates',
  });
  assert.match(page('areas/hudayriyat-island.html'), /<meta name="robots" content="index,follow/);
  assert.match(page('robots.txt'), /Allow: \/\n\nSitemap: https:\/\/www\.sharjeelhashmat\.com\/sitemap-index\.xml/);
  assert.doesNotMatch(page('index.html'), /\bbroker\b/i);

  const staging = mkdtempSync(join(tmpdir(), 'ck-golive-staging-'));
  const s = spawnSync('npx', ['astro', 'build', '--outDir', staging], { cwd: root, env: env('false'), encoding: 'utf8' });
  assert.equal(s.status, 0, s.stdout + s.stderr);
  assert.match(readFileSync(join(staging, 'index.html'), 'utf8'), /<meta name="robots" content="noindex,nofollow">/);
  assert.equal(readFileSync(join(staging, 'robots.txt'), 'utf8'), 'User-agent: *\nAllow: /\n');
});

test('A.9/B: launch cards need permit number, QR, agency and ORN; Abu Dhabi refused unless licensed; hidden until GOLIVE allows', () => {
  const ok = { emirate: 'dubai', project: 'P', area: 'A', note: 'N', permit_number: '1', permit_qr: '/permits/qr-1.png', agency_name: 'X', agency_orn: '2' };
  assert.deepEqual(checkLaunchReviews([], { abuDhabiLicensed: false }), []);
  assert.deepEqual(checkLaunchReviews([ok], { abuDhabiLicensed: false }), []);
  for (const k of ['permit_number', 'permit_qr', 'agency_name', 'agency_orn']) {
    assert.match(checkLaunchReviews([{ ...ok, [k]: '' }], { abuDhabiLicensed: false }).join(), new RegExp(`${k} is required`), k);
  }
  assert.match(checkLaunchReviews([{ ...ok, emirate: 'abu_dhabi' }], { abuDhabiLicensed: false }).join(), /refused while GOLIVE\.abuDhabiLicensed is false/);
  // Audit item 19: the QR is a self-hosted /permits/*.png|svg file, nothing else.
  assert.deepEqual(checkLaunchReviews([{ ...ok, permit_qr: '/permits/qr-1.svg' }], { abuDhabiLicensed: false }), []);
  for (const bad of ['/qr.png', 'https://example.com/permits/qr.png', '/permits/qr.jpg', '/permits/../x.png', '/permits/sub/qr.png', '//cdn.example/permits/qr.png']) {
    assert.match(checkLaunchReviews([{ ...ok, permit_qr: bad }], { abuDhabiLicensed: false }).join(), /self-hosted \/permits\//, bad);
  }
  assert.deepEqual(checkLaunchReviews([{ ...ok, emirate: 'abu_dhabi' }], { abuDhabiLicensed: true }), []);
  assert.deepEqual(JSON.parse(src('src/data/launch-reviews.json')), [], 'launch-reviews.json ships empty');
  const page = src('src/pages/new-launches.astro');
  assert.match(page, /if \(reviewProblems\.length\) throw new Error/, 'a bad item fails the build');
  assert.match(page, /LAUNCH_CARDS_ALLOWED \? \(reviews as Review\[\]\)\.slice\(0, 5\) : \[\]/, 'at most five, only when GOLIVE allows');
  assert.match(checkLaunchReviews([{ ...ok, agency_orn: undefined, agency_brn: '2' }], { abuDhabiLicensed: false }).join(), /agency_orn is required/, 'the old agency_brn field is not accepted');
  assert.match(page, /\{r\.agency_name\} · ORN \{r\.agency_orn\}/, 'each card reads "<agency> · ORN <n>"');
  assert.doesNotMatch(page, /agency_brn|· BRN \{/);
  assert.match(src('src/lib/golive.ts'), /LAUNCH_CARDS_ALLOWED = Boolean\(GOLIVE\.agencyName && GOLIVE\.agencyOrn && GOLIVE\.brokerBrn && GOLIVE\.advertiserPermitNo\)/);
  assert.doesNotMatch(main('new-launches.html'), /Launches I'm watching|Launches I&#39;m watching/);
});

// ---------- C. Newsletter security check ----------
test('C: only newsletter forms are bound (data-newsletter); no other element shares the nl-form class, with or without a lead form', () => {
  // Soft launch: no newsletter sign-up on any page.
  if (!BUILD.leadCapture) for (const f of htmlFiles) assert.doesNotMatch(readFileSync(f, 'utf8'), /nl-form|data-newsletter/, `${f}: soft launch, no newsletter`);
  let withLead = 0;
  for (const f of leadHtmlFiles) {
    const h = readFileSync(f, 'utf8');
    if (h.includes('id="lead-form"')) withLead++;
    const nl = [...h.matchAll(/class="nl-form"/g)].length;
    const bound = [...h.matchAll(/<form class="nl-form" data-newsletter /g)].length;
    assert.ok(nl >= 1, `${f}: newsletter form`);
    assert.equal(nl, bound, `${f}: every .nl-form is a newsletter <form data-newsletter>`);
  }
  assert.ok(withLead >= 3, 'pages with a lead form are covered');
  assert.doesNotMatch(src('src/pages/new-launches.astro'), /class="nl-form"/, 'the launch form wrapper no longer borrows the newsletter class');
  const nl = src('src/components/NewsletterSignup.astro');
  assert.match(nl, /document\.querySelectorAll<HTMLFormElement>\('form\[data-newsletter\]'\)/);
  assert.match(nl, /\.catch\(\(e: unknown\) => \{ loading = null; throw e; \}\)/, 'a failed load is not remembered');
  assert.match(nl, /\.catch\(\(e: unknown\) => \{ widget = null; throw e; \}\)/, 'a failed render is not remembered');
  assert.match(nl, /if \(w\.turnstile\) \{ done = true; resolve\(w\.turnstile\)/, 'an already-loaded api.js is detected');
  assert.match(nl, /data-sitekey=\{SITE\.turnstileSiteKey\}/, 'same Turnstile key');
});

// ---------- D. FAQ link ----------
test('D: "website\'s forms" links to /contact in the visible FAQ; the JSON-LD keeps the identical plain words', () => {
  const h = readL('faq.html');
  assert.match(h, /Enquiries sent through the <a href="\/contact">website&#39;s forms<\/a> are answered within 24 hours/);
  const ld = JSON.parse(h.match(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema.org","@type":"FAQPage"[\s\S]*?)<\/script>/)[1]);
  const q = ld.mainEntity.find((x) => x.name === 'How quickly do you respond to enquiries?');
  assert.equal(q.acceptedAnswer.text, "Enquiries sent through the website's forms are answered within 24 hours, by the contact method you choose.");
});

// ---------- E. /areas ----------
test('E: period labels, prior period and the half-year rule', () => {
  assert.equal(periodLabel('2026-H1'), 'Jan to Jun 2026');
  assert.equal(periodLabel('2026-H2'), 'Jul to Dec 2026');
  assert.equal(periodLabel('2026-Q3'), 'Jul to Sep 2026');
  assert.equal(priorPeriodId('2026-H1'), '2025-H1');
  assert.equal(periodLabel(priorPeriodId('2026-Q3')), 'Jul to Sep 2025');
  assert.equal(isHalfYear('2026-H2'), true);
  assert.equal(isHalfYear('2026-Q3'), false);
  assert.equal(fmtDate('2026-10-09'), '9 Oct 2026');
  // Dubai year to date (Worker period=ytd): 1 January to the last complete month, against the same months a year earlier.
  assert.equal(periodLabel('2026-YTD10'), 'Jan to Oct 2026');
  assert.equal(periodLabel(priorPeriodId('2026-YTD10')), 'Jan to Oct 2025');
  assert.equal(periodLabel('2026-YTD01'), 'Jan 2026');
  assert.equal(isYtd('2026-YTD10'), true);
  assert.equal(isYtd('2026-H1'), false);
  assert.equal(isHalfYear('2026-YTD06'), false);
});

test('E: change formatting: +N%, true-minus −N%, change n/p, new this year, ≈N× at +200% and above, ADREC text as given', () => {
  assert.equal(formatChange({ change_pct: 16.4 }).text, '+16%');
  assert.equal(formatChange({ change_pct: -14.2 }).text, '−14%');
  assert.equal(formatChange({ change_pct: -14.2 }).text.charCodeAt(0), 0x2212);
  assert.equal(formatChange({ change_pct: null }).text, 'change n/p');
  assert.equal(formatChange({ change_pct: null, prior_zero: true }).text, 'new this year');
  assert.equal(formatChange({ change_pct: 199 }).text, '+199%');
  assert.equal(formatChange({ change_pct: 200 }).text, '≈3×');
  assert.equal(formatChange({ change_pct: 1407 }).text, '≈15×');
  assert.equal(formatChange({ change_text: '≈8×' }).text, '≈8×');
  assert.equal(formatChange({ change_pct: -41 }).dir, 'fall');
  assert.equal(formatChange({ change_pct: 63 }).dir, 'rise');
});

// The owner's expected Dubai output for 2026-H1 (data to 2026-10-09), used as a fixture.
const EXPECTED_DUBAI = {
  period: '2026-H1', prior_period: '2025-H1',
  dubai: {
    ytd: { sales_bn: 391.7, total_bn: 591.6, mortgages_bn: 154.7, as_of: '2026-10-09' }, total_res_bn: 182.9, as_of: '2026-10-09',
    top8: [
      ['Al Yelayiss 1', null, 11.07, 6.1, 1407], ['Madinat Al Mataar', 'Dubai South', 10.92, 6.0, 16], ['Palm Deira', 'Dubai Islands', 10.16, 5.6, 80],
      ['Hadaeq Sheikh Mohammed Bin Rashid', 'Dubai Hills Estate', 8.51, 4.7, -14], ['Wadi Al Safa 3', 'Majan', 8.31, 4.5, 33], ['Business Bay', null, 8.04, 4.4, -41],
      ['Marsa Dubai', 'Dubai Marina, Dubai Harbour', 7.08, 3.9, -58], ['Wadi Al Safa 5', 'Dubailand Residence Complex', 6.99, 3.8, -40],
    ].map(([area_en, label, value_bn, share_pct, change_pct], i) => ({ rank: i + 1, area_en, label, value_bn, share_pct, change_pct, prior_zero: false, offplan_pct: 50 })),
  },
};

test('E: Dubai top 8 cards from the expected output: rank, common name over the DLD name, share of Dubai total, change', () => {
  const html = renderTop('dubai', { period: '2026-H1', areas: dubaiRows(EXPECTED_DUBAI) });
  const t = text(html);
  // One section with the sort toggle (Rules 1c v6.9): "Top areas · Dubai".
  assert.match(t, /Top areas · Dubai/);
  assert.doesNotMatch(t, /Top areas by sales value · Dubai|Change vs last year · Dubai/);
  assert.match(html, /<p class="mk-chip">Jan to Jun 2026 vs Jan to Jun 2025<\/p>/);
  // No emirate claims the other's period any more (owner decision 2026-11-05): the old shared sentence is gone, and an
  // explicit half year on Dubai carries no period sentence.
  assert.doesNotMatch(t, /Both emirates|stay comparable|move to a newer period together/);
  assert.doesNotMatch(html, /class="mk-note"/);
  assert.equal([...html.matchAll(/<article class="dc[ "]/g)].length, 8);
  // Common name first, the DLD name under it; Al Yelayiss 1 has no common name and no sub line. Without the prior period
  // in this fixture the cards show the value and no bars.
  assert.match(t, /#1 Al Yelayiss 1 AED 11\.1bn 6\.1% of Dubai total ≈15×/);
  assert.match(t, /#2 Dubai South DLD: Madinat Al Mataar AED 10\.9bn 6\.0% of Dubai total \+16%/);
  assert.match(t, /#4 Dubai Hills Estate DLD: Hadaeq Sheikh Mohammed Bin Rashid AED 8\.5bn 4\.7% of Dubai total −14%/);
  assert.doesNotMatch(t, /DLD: Al Yelayiss 1|DLD: Business Bay/);
  assert.match(html, /<span class="dc-change dc-fall">−14%<\/span>/);
  assert.match(t, /Source: Dubai Land Department, Real Estate Transactions open data via Data\.Dubai \(Open Data Licence\)\. Residential sales value\. Area names as registered by DLD\./);
});

test('E: Dubai year to date: the chip and the one Dubai sentence name the served months; Abu Dhabi its own ADREC period', () => {
  const ytd = { ...EXPECTED_DUBAI, period: '2026-YTD10', prior_period: '2025-YTD10', first_month: '2026-01', last_month: '2026-10', prior_first_month: '2025-01', prior_last_month: '2025-10' };
  const html = renderTop('dubai', { period: servedPeriod(ytd), areas: dubaiRows(ytd) });
  assert.match(html, /<p class="mk-chip">Jan to Oct 2026 vs Jan to Oct 2025<\/p>/);
  assert.match(html, /<p class="mk-note">Dubai: Jan to Oct 2026 against the same months of 2025, from DLD open data, updated monthly\. The latest month can still rise slightly as late registrations arrive\.<\/p>/);
  assert.doesNotMatch(html, /ADREC|Abu Dhabi|Jun 2026/);
  const ad = renderTop('abu_dhabi', { period: '2026-H1', areas: [{ rank: 1, area: 'Saadiyat Island', value_bn: 13.3, share_pct: 18.9, change_pct: 63 }, { rank: 2, area: 'Yas Island', value_bn: 7.3, share_pct: 10.4, change_pct: 91 }] });
  assert.match(ad, /<p class="mk-chip">Jan to Jun 2026 vs Jan to Jun 2025<\/p>/);
  assert.match(ad, /<p class="mk-note">Abu Dhabi: Jan to Jun 2026, the latest period ADREC publishes by area\.<\/p>/);
  assert.doesNotMatch(ad, /Dubai|DLD|Oct/);
  // A later ADREC period moves the Abu Dhabi sentence with it, never the Dubai one.
  assert.match(renderTop('abu_dhabi', { period: '2026-Q3', areas: [{ rank: 1, area: 'X', value_bn: 1, share_pct: 1, change_pct: 1 }] }), /Abu Dhabi: Jul to Sep 2026, the latest period ADREC publishes by area\./);
});

test('E: the Dubai label always matches the months the Worker served (for every as_of across two years)', async () => {
  // The Worker's own period code (worker/src/market-core.ts) builds the body; the site labels what that body names.
  const core = await import('../../worker/src/market-core.ts');
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const cur = [{ area_en: 'Alpha', value: 2e9, count: 2, offplan: 1 }];
  const prior = [{ area_en: 'Alpha', value: 1e9, count: 1, offplan: 0 }];
  for (let t = Date.UTC(2026, 0, 1); t <= Date.UTC(2027, 11, 31); t += 86400000) {
    const asOf = new Date(t).toISOString().slice(0, 10);
    const body = core.areasBody(core.ytdPeriod(asOf), cur, prior, [], asOf);
    const id = servedPeriod(body);
    const last = core.lastCompleteMonth(asOf);
    const [y, m] = [Number(last.slice(0, 4)), Number(last.slice(5, 7))];
    const want = m === 1 ? `Jan ${y}` : `Jan to ${MON[m - 1]} ${y}`;
    assert.equal(periodLabel(id), want, asOf);
    assert.equal(periodLabel(priorPeriodId(id)), want.replace(String(y), String(y - 1)), asOf);
    assert.equal(body.last_month, last, asOf);
    // The month on screen is never later than the data: its last day is on or before as_of.
    assert.ok(core.parsePeriod(id).endDate <= asOf, asOf);
    const area = core.areaBodies(core.ytdPeriod(asOf), cur, prior, asOf).get('Alpha');
    assert.equal(servedPeriod(area), id, asOf);
  }
  // Data dated 31 Oct covers October; data dated 30 Oct does not.
  assert.equal(periodLabel(servedPeriod(core.areasBody(core.ytdPeriod('2026-10-31'), cur, prior, [], '2026-10-31'))), 'Jan to Oct 2026');
  assert.equal(periodLabel(servedPeriod(core.areasBody(core.ytdPeriod('2026-10-30'), cur, prior, [], '2026-10-30'))), 'Jan to Sep 2026');
});

test('E: a body whose named months disagree with its period is not shown (no label that could be wrong)', () => {
  const ok = { period: '2026-YTD10', prior_period: '2025-YTD10', first_month: '2026-01', last_month: '2026-10', prior_first_month: '2025-01', prior_last_month: '2025-10' };
  assert.equal(servedPeriod(ok), '2026-YTD10');
  for (const bad of [
    { ...ok, last_month: '2026-09' }, { ...ok, first_month: '2026-02' }, { ...ok, prior_last_month: '2025-09' }, { ...ok, prior_period: '2025-H1' },
    { period: '2026-YTD10' }, { ...ok, period: '2026-YTD13' }, { ...ok, period: 'ytd' }, { ...ok, period: '2026-H1' }, null, {},
  ]) assert.equal(servedPeriod(bad), '', JSON.stringify(bad));
  // A half or quarter from a Worker that does not name months yet is still accepted; named months must agree.
  assert.equal(servedPeriod({ period: '2026-H1', prior_period: '2025-H1' }), '2026-H1');
  assert.equal(servedPeriod({ period: '2026-H1', first_month: '2026-01', last_month: '2026-06', prior_first_month: '2025-01', prior_last_month: '2025-06' }), '2026-H1');
  assert.equal(servedPeriod({ period: '2026-H1', first_month: '2026-01', last_month: '2026-10', prior_first_month: '2025-01', prior_last_month: '2025-10' }), '');
  // Nothing renders for an untrusted period.
  assert.equal(renderTop('dubai', { period: servedPeriod({ ...ok, last_month: '2026-09' }), areas: dubaiRows(EXPECTED_DUBAI) }), '');
  assert.equal(renderGuideCard('dubai', { period: '', area: { rank: 1, area: 'A', value_bn: 1, share_pct: 1, change_pct: 1 } }), '');
});

test('E: the built /areas: Dubai asks the Worker for its year to date; Abu Dhabi shows ADREC\'s period with its own sentence', () => {
  const m = main('areas.html');
  assert.match(m, /<div class="wrap" id="mk-root" data-worker="https:\/\/ck-lead-worker\.sharjeelhashmat\.workers\.dev" data-period="ytd">/);
  const panel = m.match(/<div class="mk-panel" data-emirate="abu_dhabi"[\s\S]*?(<p class="mk-ask"|<section class="mk-guides")/)[0];
  assert.match(panel, /<p class="mk-chip">Jan to Jun 2026 vs Jan to Jun 2025<\/p><p class="mk-note">Abu Dhabi: Jan to Jun 2026, the latest period ADREC publishes by area\.<\/p>/);
  assert.equal(ADREC.period, '2026-H1');
  for (const f of htmlFiles) assert.doesNotMatch(readFileSync(f, 'utf8'), /Both emirates show|stay comparable\. Both move/, f);
  assert.match(src('src/pages/areas/index.astro'), /servedPeriod\(areas\)/, 'the Dubai label comes from the served body');
  assert.match(src('src/pages/areas/[slug].astro'), /period: servedPeriod\(b\)/, 'the guide card label comes from the served body');
});

test('E: the Dubai cards sort by change (≈N× above percentages), rises Ink, falls Brass Deep; Dubai has no change table', () => {
  const html = renderTop('dubai', { period: '2026-H1', areas: dubaiRows(EXPECTED_DUBAI) });
  const cards = [...html.matchAll(/<article class="dc[^"]*" data-order-value="(\d+)" data-order-change="(\d+)"[^>]*><p class="dc-rank" data-rank-value="([^"]*)" data-rank-change="([^"]*)">[^<]*<\/p><h3 class="dc-name">([^<]+)<\/h3>/g)]
    .map((m) => ({ value: Number(m[1]), change: Number(m[2]), rankValue: m[3], rankChange: m[4], name: m[5] }));
  assert.deepEqual(cards.map((c) => c.value), [0, 1, 2, 3, 4, 5, 6, 7], 'the markup is in sales value order');
  assert.deepEqual([...cards].sort((a, b) => a.change - b.change).map((c) => c.name),
    ['Al Yelayiss 1', 'Dubai Islands', 'Majan', 'Dubai South', 'Dubai Hills Estate', 'Dubailand Residence Complex', 'Business Bay', 'Dubai Marina, Dubai Harbour']);
  assert.deepEqual(cards.map((c) => c.rankValue), ['#1', '#2', '#3', '#4', '#5', '#6', '#7', '#8']);
  assert.equal(cards.find((c) => c.name === 'Majan').rankChange, '#3 by change');
  assert.match(html, /<div class="dc-sort" role="group" aria-labelledby="dc-sort-dubai"><span class="dc-sort-label" id="dc-sort-dubai">Sort by<\/span><div class="dc-sort-buttons"><button type="button" data-sort="value" aria-pressed="true">Sales value<\/button><button type="button" data-sort="change" aria-pressed="false">Change vs last year<\/button><\/div><\/div>/);
  assert.doesNotMatch(html, /<table|Change vs last year ·/);
  const css = src('src/styles/data-card.css');
  assert.match(css, /\.dc-rise, \.dc-flat, \.dc-none \{ color: var\(--ink\); \}/);
  assert.match(css, /\.dc-fall \{ color: var\(--brass-deep\); \}/);
});

test('E: Abu Dhabi matches Dubai: one section, the Sort by toggle, ≈N× ranks first, n/p areas last with the note, both source lines', () => {
  const areas = [
    { rank: 1, area: 'Hudayriyat Island', value_bn: 19, share_pct: 27, change_text: '≈8×', guide: 'hudayriyat-island' },
    { rank: 2, area: 'Saadiyat Island', value_bn: 13.3, prior_value_bn: 8.2, share_pct: 18.9, change_pct: 63, guide: 'saadiyat-island' },
    { rank: 3, area: 'Al Ramhan Island', value_bn: 2.9, share_pct: 4.1, change_pct: null, guide: 'ramhan-island' },
    { rank: 4, area: 'Zayed City', value_bn: 1.9, share_pct: 2.7, change_pct: null, guide: 'zayed-city' },
  ];
  const d = { period: '2026-H1', published: '2026-08-18', total_res_bn: 70.4, source_url: 'https://adrec.gov.ae/en/news/x', chart_caption: 'Caption.', areas };
  const html = renderTop('abu_dhabi', d);
  assert.match(html, /<h2 id="mk-top-abu_dhabi" class="mk-h2">Top areas · Abu Dhabi<\/h2>/);
  assert.match(html, /<div class="dc-sort" role="group" aria-labelledby="dc-sort-abu_dhabi"><span class="dc-sort-label" id="dc-sort-abu_dhabi">Sort by<\/span><div class="dc-sort-buttons"><button type="button" data-sort="value" aria-pressed="true">Sales value<\/button><button type="button" data-sort="change" aria-pressed="false">Change vs last year<\/button><\/div><\/div><div class="dc-grid dc-grid--4" data-sortable="yes">/);
  assert.doesNotMatch(html, /<table|Change vs last year ·/, 'no separate change table');
  const cards = [...html.matchAll(/data-order-value="(\d+)" data-order-change="(\d+)"[^>]*><p class="dc-rank" data-rank-value="([^"]*)" data-rank-change="([^"]*)">[^<]*<\/p><h3 class="dc-name">([^<]+)<\/h3>/g)]
    .map((m) => ({ change: Number(m[2]), rankChange: m[4], name: m[5] }));
  assert.deepEqual([...cards].sort((a, b) => a.change - b.change).map((c) => [c.name, c.rankChange]),
    [['Hudayriyat Island', '#1 by change'], ['Saadiyat Island', '#2 by change'], ['Al Ramhan Island', ''], ['Zayed City', '']], 'n/p areas go last, without a change rank');
  // Under the grid: the n/p note, then the two source lines as before.
  assert.match(html, /<\/article><\/div>\n<p class="mk-src">ADREC did not publish a year-on-year change for 2 of the top areas \(n\/p = not published\)\. They are left out of this ranking rather than estimated\.<\/p>\n<p class="dc-src">Caption\.<\/p>\n<p class="mk-src">Source: Abu Dhabi Real Estate Centre \(ADREC\), H1 2026 market report \(published 18 Aug 2026\)\. Residential sales value\.<\/p>\n<\/section>$/);
  assert.match(text(html), /#3 Al Ramhan Island AED 2\.9bn 4\.1% of Abu Dhabi total change n\/p/);
  assert.equal(rankByChange(areas).length, 2);
  // A file that is odd-sized, or points at a guide that does not exist, fails the build.
  assert.match(checkAdrecAreas({ ...d, areas: areas.slice(0, 3) }, ['hudayriyat-island', 'saadiyat-island', 'ramhan-island']).join(), /even/);
  assert.match(checkAdrecAreas({ ...d, areas: [{ ...areas[0], guide: 'nope' }, areas[1]] }, ['saadiyat-island']).join(), /guide nope/);
});

test('E: year-to-date tiles and source lines, one decimal; nothing renders without data', () => {
  const t = text(renderYtd('dubai', EXPECTED_DUBAI.dubai.ytd));
  assert.match(t, /2026 so far · Dubai AED 391\.7bn sales, 2026 to date AED 591\.6bn total transactions, 2026 to date AED 154\.7bn mortgages, 2026 to date/);
  assert.match(t, /Source: Dubai Land Department, Real Estate Transactions open data via Data\.Dubai \(Open Data Licence\), 1 Jan to 9 Oct 2026\./);
  // Named, never linked (owner decision 2026-11-06, "remove source links only").
  assert.doesNotMatch(renderYtd('dubai', EXPECTED_DUBAI.dubai.ytd), /<a\b|href=/);
  const ad = text(renderYtd('abu_dhabi', { sales_bn: 86.1, total_bn: 117, mortgages_bn: 25.5, as_of: '2026-10-16', year: 2026 }));
  assert.match(ad, /2026 so far · Abu Dhabi AED 86\.1bn sales, 2026 to date AED 117\.0bn total transactions/);
  assert.match(ad, /Source: Abu Dhabi Real Estate Centre \(ADREC\), published year-to-date figures, as of 16 Oct 2026\./);
  for (const empty of [renderYtd('dubai', null), renderTop('dubai', { period: '2026-H1', areas: [] }), renderTop('abu_dhabi', { period: '2026-H1', areas: [] }), renderLaunchPanel({ dubai: null, abu_dhabi: null }), renderGuideCard('dubai', null)]) {
    assert.equal(empty, '');
  }
});

test('E: the switch shows only when both emirates have data; one emirate shows alone; none hides every figure', () => {
  assert.deepEqual(decide({ dubai: true, abu_dhabi: true }), { shown: ['dubai', 'abu_dhabi'], selected: 'dubai', switchVisible: true });
  assert.deepEqual(decide({ dubai: false, abu_dhabi: true }), { shown: ['abu_dhabi'], selected: 'abu_dhabi', switchVisible: false });
  assert.deepEqual(decide({ dubai: true, abu_dhabi: false }), { shown: ['dubai'], selected: 'dubai', switchVisible: false });
  assert.deepEqual(decide({ dubai: false, abu_dhabi: false }), { shown: [], selected: null, switchVisible: false });
});

test('E: /areas title, meta, eyebrow, H1, lede, closing line and switch markup are exact', () => {
  const h = read('areas.html');
  assert.match(h, /<title>Areas: Dubai and Abu Dhabi · Sharjeel Hashmat<\/title>/);
  assert.match(h, /<meta name="description" content="Where Dubai and Abu Dhabi property money is going: top areas by residential sales value, change against last year, and area guides\. From official records\.">/);
  const m = main('areas.html');
  assert.match(m, /<p class="eyebrow"[^>]*>Areas<\/p>/);
  assert.match(m, /Where to buy <em[^>]*>matters as much as what\.<\/em>/);
  assert.match(text(m), /Where the money is going, and how each area is moving against last year\. Dubai and Abu Dhabi measured the same way, from official records\. What it means for a specific unit comes from me\./);
  if (BUILD.leadCapture) assert.match(m, /Want to know what these numbers mean for a specific unit\? <a href="\/contact"[^>]*>Ask me\.<\/a>/);
  else assert.doesNotMatch(m, /mk-ask|Want to know what these numbers mean|href="\/contact"/, 'soft launch: no closing "Ask me" line');
  assert.match(mainL('areas.html'), /Want to know what these numbers mean for a specific unit\? <a href="\/contact"[^>]*>Ask me\.<\/a>/);
  assert.match(mainL('areas.html'), /id="mk-ask"[^>]*hidden|hidden[^>]*id="mk-ask"/, 'lead capture: mk-ask starts hidden');
  assert.match(m, /<span class="mk-switch-label" id="mk-switch-label"[^>]*>Show figures for<\/span>/);
  assert.match(m, /role="radiogroup" aria-labelledby="mk-switch-label"/);
  assert.equal([...m.matchAll(/role="radio"/g)].length, 2);
  // The switch and the closing line start hidden; the browser shows what has data. The build-time Abu Dhabi figures are
  // visible in the markup (audit H11, tests/audit-fixes.test.mjs).
  for (const id of BUILD.leadCapture ? ['mk-switch', 'mk-ask'] : ['mk-switch']) assert.match(m, new RegExp(`id="${id}"[^>]*hidden|hidden[^>]*id="${id}"`), id);
  // Area guides: 8 per emirate, in Part F order, each the guide H1 + one-liner.
  for (const e of ['dubai', 'abu_dhabi']) {
    const sec = m.match(new RegExp(`<section class="mk-guides" data-emirate="${e}"[\\s\\S]*?</section>`))[0];
    const hrefs = [...sec.matchAll(/href="\/areas\/([^"]+)"/g)].map((x) => x[1]);
    assert.deepEqual(hrefs, GUIDES.filter((g) => g.emirate === e).map((g) => g.slug));
  }
  assert.match(text(m), /Area guides · Dubai/);
  assert.match(text(m), /Area guides · Abu Dhabi/);
});

test('E: adrec-areas.json holds exactly the figures confirmed in ADREC\'s own H1 2026 report (Coordinator, 2026-10-16)', () => {
  assert.deepEqual(ADREC, {
    period: '2026-H1', published: '2026-08-18', total_res_bn: 70.4, prior_total_res_bn: 25.3,
    chart_caption: "Source: Abu Dhabi Real Estate Centre (ADREC), H1 2026 market report. H1 2025 values for Saadiyat, ADGM and Yas calculated from ADREC's published change; Hudayriyat as stated by ADREC.",
    source_url: 'https://adrec.gov.ae/-/media/adrec/market-reports/marketreportslatest/adrec-h1-2026-spread-3.pdf',
    areas: [
      // prior_value_bn (owner decision 2026-11-07, AD option B): Hudayriyat as stated by ADREC ("8x up from AED 2.4 Bn",
      // H1 2026 report p.48); the other three are value_bn / (1 + change_pct / 100), rounded to one decimal.
      { rank: 1, area: 'Hudayriyat Island', value_bn: 19.0, prior_value_bn: 2.4, share_pct: 27.0, change_text: '≈8×', guide: 'hudayriyat-island' },
      { rank: 2, area: 'Saadiyat Island', value_bn: 13.3, prior_value_bn: 8.2, share_pct: 18.9, change_pct: 63, guide: 'saadiyat-island' },
      { rank: 3, area: 'Al Reem Island + Al Maryah Island', value_bn: 10.5, prior_value_bn: 4.2, share_pct: 14.9, change_pct: 153, guide: 'al-reem-al-maryah-island' },
      { rank: 4, area: 'Yas Island', value_bn: 7.3, prior_value_bn: 3.8, share_pct: 10.4, change_pct: 91, guide: 'yas-island' },
      { rank: 5, area: 'Al Ramhan Island', value_bn: 2.9, share_pct: 4.1, change_pct: null, guide: 'ramhan-island' },
      { rank: 6, area: 'Al Fahid Island', value_bn: 2.9, share_pct: 4.1, change_pct: null, guide: 'fahid-island' },
      { rank: 7, area: 'Ghadeer Al Tayr', value_bn: 2.4, share_pct: 3.4, change_pct: null, guide: 'ghadeer-al-tayr' },
      { rank: 8, area: 'Zayed City', value_bn: 1.9, share_pct: 2.7, change_pct: null, guide: 'zayed-city' },
    ],
  });
  assert.deepEqual(checkAdrecAreas(ADREC, GUIDES.filter((g) => g.emirate === 'abu_dhabi').map((g) => g.slug)), []);
  assert.match(checkAdrecAreas({ ...ADREC, areas: [{ ...ADREC.areas[0], share_pct: 25 }, ADREC.areas[1]] }, ['hudayriyat-island', 'saadiyat-island']).join(), /share_pct 25 does not match/);
  // Rendered at build time on /areas (Abu Dhabi panel): one section, 8 cards, then the n/p note, the caption and the
  // report line (owner symmetry rule 2026-11-07: no separate change table).
  // Lead capture ends the panel at the "Ask me" line; soft launch has none, so the panel runs to the guide lists.
  const m = main('areas.html');
  const panel = m.match(/<div class="mk-panel" data-emirate="abu_dhabi"[\s\S]*?(<p class="mk-ask"|<section class="mk-guides")/)[0];
  assert.equal([...panel.matchAll(/<article class="dc[ "]/g)].length, 8);
  const t = text(panel);
  // Data cards (Rules 1c v6.9): the four areas with both periods carry the bar pair (H1 2025 only inside the chart).
  assert.match(t, /#1 Hudayriyat Island 2025 AED 2\.4bn 2026 AED 19\.0bn 27\.0% of Abu Dhabi total ≈8×/);
  assert.match(t, /#3 Al Reem Island \+ Al Maryah Island 2025 AED 4\.2bn 2026 AED 10\.5bn 14\.9% of Abu Dhabi total \+153%/);
  assert.match(t, /#5 Al Ramhan Island AED 2\.9bn 4\.1% of Abu Dhabi total change n\/p/);
  assert.match(t, /Top areas · Abu Dhabi Jan to Jun 2026 vs Jan to Jun 2025 Abu Dhabi: Jan to Jun 2026, the latest period ADREC publishes by area\. Sort by Sales value Change vs last year #1 Hudayriyat Island/);
  assert.match(t, /#8 Zayed City AED 1\.9bn 2\.7% of Abu Dhabi total change n\/p ADREC did not publish a year-on-year change for 4 of the top areas \(n\/p = not published\)\. They are left out of this ranking rather than estimated\. Source: Abu Dhabi Real Estate Centre \(ADREC\), H1 2026 market report\. H1 2025 values for Saadiyat, ADGM and Yas calculated from ADREC's published change; Hudayriyat as stated by ADREC\. Source: Abu Dhabi Real Estate Centre \(ADREC\), H1 2026 market report \(published 18 Aug 2026\)\. Residential sales value\.\s*(<p class="mk-ask"|<section class="mk-guides")/);
  assert.doesNotMatch(panel, /<table|Change vs last year ·/, 'no separate change table');
  // The report is named, never linked (owner decision 2026-11-06); source_url stays in the data file as the record.
  assert.doesNotMatch(panel, /href="https:\/\/adrec\.gov\.ae/);
  // And on each Abu Dhabi guide page.
  // A guide with both periods: one data card, the bar pair, and one source line, the approved caption (Coordinator
  // decision 2026-11-07: the duplicate report line under it is gone on these four guides only).
  const saadiyat = text(main('areas/saadiyat-island.html'));
  assert.match(saadiyat, /Jan to Jun 2026 vs Jan to Jun 2025 AED 13\.3bn residential sales value, Jan to Jun 2026 2025 AED 8\.2bn 2026 AED 13\.3bn 18\.9% of Abu Dhabi total \+63% Source: Abu Dhabi Real Estate Centre \(ADREC\), H1 2026 market report\. H1 2025 values for Saadiyat, ADGM and Yas calculated from ADREC's published change; Hudayriyat as stated by ADREC\. What it is/);
  for (const g of ['hudayriyat-island', 'saadiyat-island', 'al-reem-al-maryah-island', 'yas-island']) assert.doesNotMatch(text(main(`areas/${g}.html`)), /published 18 Aug 2026/, g);
  // Al Reem: the ADREC name differs from the guide's name, so it shows under it.
  assert.match(text(main('areas/al-reem-al-maryah-island.html')), /Jan to Jun 2026 vs Jan to Jun 2025 ADREC: Al Reem Island \+ Al Maryah Island AED 10\.5bn/);
  // A guide without the prior period: no chart, the report line as before.
  assert.match(text(main('areas/zayed-city.html')), /AED 1\.9bn residential sales value, Jan to Jun 2026 2\.7% of Abu Dhabi total change n\/p Source: Abu Dhabi Real Estate Centre \(ADREC\), H1 2026 market report \(published 18 Aug 2026\)\. Residential sales value\./);
});

test('E: Rules 1c only: no #B3261E, no green, no Slate text on light in the market styles', () => {
  const css = src('src/styles/market.css');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, 'tokens only');
  assert.doesNotMatch(css, /var\(--(sky|ok|wa|err)\)|green/i);
  for (const f of walk(dist).filter((p) => /\.(html|css|js)$/.test(p))) {
    const t = readFileSync(f, 'utf8');
    assert.doesNotMatch(t, /#b3261e/i, f);
  }
});

// ---------- F. Area guides ----------
test('F: 22 guides in the approved order; every copy field has no digit except the proper noun "Pier 7"', () => {
  // The five Dubai guides of 2026-11-08 (Rules 8d v6.7) follow the first eight in the file, then Jebel Ali Hills (24 Nov
  // 2026); /areas orders the cards.
  assert.deepEqual(GUIDES.map((g) => g.slug), [
    'downtown-dubai', 'dubai-marina', 'dubai-hills', 'dubai-creek-harbour', 'dubai-islands', 'palm-jumeirah', 'palm-jebel-ali', 'dubai-maritime-city',
    'dubai-south', 'business-bay', 'majan', 'dubailand-residence-complex', 'al-yelayiss', 'jebel-ali-hills',
    'hudayriyat-island', 'saadiyat-island', 'al-reem-al-maryah-island', 'yas-island', 'ramhan-island', 'fahid-island', 'ghadeer-al-tayr', 'zayed-city',
  ]);
  for (const g of GUIDES) {
    for (const t of [g.h1, g.one_liner, g.what_it_is, g.who_buys, ...g.things_to_consider, g.my_view]) {
      assert.doesNotMatch(t.replace(/\bPier 7\b/g, ''), /\d/, `${g.slug}: ${t.slice(0, 50)}`);
      assert.doesNotMatch(t, /[‘’“”]/, `${g.slug}: straight quotes as approved`);
    }
  }
  assert.deepEqual(Object.fromEntries(GUIDES.filter((g) => g.dld_area).map((g) => [g.slug, g.dld_area])), {
    'downtown-dubai': 'Burj Khalifa', 'dubai-marina': 'Marsa Dubai', 'dubai-hills': 'Hadaeq Sheikh Mohammed Bin Rashid', 'dubai-creek-harbour': 'Al Khairan First',
    'dubai-islands': 'Palm Deira', 'palm-jumeirah': 'Palm Jumeirah', 'palm-jebel-ali': 'Palm Jabal Ali', 'dubai-maritime-city': 'Madinat Dubai Almelaheyah',
    'dubai-south': 'Madinat Al Mataar', 'business-bay': 'Business Bay', majan: 'Wadi Al Safa 3', 'dubailand-residence-complex': 'Wadi Al Safa 5', 'al-yelayiss': 'Al Yelayiss 1',
    'jebel-ali-hills': 'Saih Shuaib 1',
  });
});

test('F: every guide page renders the exact approved copy in the template order, title and meta from the copy', () => {
  for (const g of GUIDES) {
    for (const lead of [...new Set([true, BUILD.leadCapture])]) checkGuide(g, lead);
  }
  function checkGuide(g, lead) {
    // Lead capture: the guide ends with "Ask me about <guide>." (a lead-capture build); soft launch: that line is not rendered.
    const h = lead ? readL(`areas/${g.slug}.html`) : read(`areas/${g.slug}.html`);
    const m = lead ? mainL(`areas/${g.slug}.html`) : main(`areas/${g.slug}.html`);
    const t = text(m);
    assert.match(h, new RegExp(`<title>${g.h1.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · Sharjeel Hashmat</title>`), g.slug);
    // The meta description is the one-liner, or its shorter meta_description when the one-liner is over 160 characters.
    assert.equal(h.match(/<meta name="description" content="([^"]*)">/)[1].replace(/&#39;/g, "'").replace(/&quot;/g, '"'), g.meta_description ?? g.one_liner, g.slug);
    assert.ok(g.one_liner.length <= 160 || g.meta_description, `${g.slug}: one-liner over 160 characters needs meta_description`);
    const emirate = g.emirate === 'dubai' ? 'Dubai' : 'Abu Dhabi';
    const expected = [
      `Area guide · ${emirate}`, g.h1, g.one_liner,
      'What it is', g.what_it_is, 'Who buys here', g.who_buys, 'Things to consider', ...g.things_to_consider,
      // The five guides of 2026-11-08 carry their own heading; the rest the file's.
      g.view_heading ?? 'My view, October 2026', g.my_view, ...(lead ? [`Ask me about ${g.h1}.`] : []),
    ];
    let at = 0;
    for (const piece of expected) {
      const i = t.indexOf(piece, at);
      assert.ok(i >= 0, `${g.slug}: missing or out of order: ${piece.slice(0, 60)}`);
      at = i + piece.length;
    }
    if (lead) assert.match(m, new RegExp(`<p class="lede guide-close"[^>]*><a href="/contact"[^>]*>Ask me</a> about ${g.h1.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.</p>`), g.slug);
    else assert.doesNotMatch(m, /guide-close|Ask me about|href="\/contact"/, `${g.slug}: soft launch, no "Ask me" line`);
    assert.match(m, new RegExp(`<p class="lede"[^>]*>`), g.slug);
    assert.equal([...m.matchAll(/<h2[ >]/g)].length, 4, `${g.slug}: four H2s`);
    assert.equal([...m.matchAll(/<li[ >]/g)].length, g.things_to_consider.length, `${g.slug}: bullets`);
  }
});

test('F: the live figures card: Dubai loads /market/area/<DLD area> for Dubai\'s year to date; hidden when there is no data', () => {
  for (const g of GUIDES.filter((x) => x.emirate === 'dubai')) {
    const m = main(`areas/${g.slug}.html`);
    // Dubai's own period (the Worker's latest year to date), not ADREC's: the two emirates never share a period.
    assert.match(m, new RegExp(`<div class="mk-guide-card" id="guide-figures" hidden data-worker="https://ck-lead-worker\\.sharjeelhashmat\\.workers\\.dev" data-area="${g.dld_area}" data-period="ytd"`), g.slug);
    assert.doesNotMatch(m, new RegExp(`data-period="${ADREC.period}"`), g.slug);
  }
  for (const g of GUIDES.filter((x) => x.emirate === 'abu_dhabi')) {
    const listed = ADREC.areas.some((a) => a.guide === g.slug);
    assert.equal(main(`areas/${g.slug}.html`).includes('class="mk-guide-card"'), listed, g.slug);
  }
  const card = text(renderGuideCard('abu_dhabi', { period: '2026-H1', published: '2026-08-21', area: { rank: 2, area: 'Saadiyat Island', value_bn: 13.3, share_pct: 18.9, change_pct: 63 } }));
  assert.match(card, /Jan to Jun 2026 vs Jan to Jun 2025 AED 13\.3bn residential sales value, Jan to Jun 2026 18\.9% of Abu Dhabi total \+63%/);
  const dubai = text(renderGuideCard('dubai', { period: '2026-H1', dldArea: 'Burj Khalifa', area: { rank: 9, area: 'Burj Khalifa', value_bn: 5.04, share_pct: 2.8, change_pct: -31 } }));
  assert.match(dubai, /AED 5\.0bn residential sales value, Jan to Jun 2026 2\.8% of Dubai total −31%/);
  // On the guide the DLD name shows under the guide's own name only when they differ (Downtown Dubai: DLD Burj Khalifa).
  assert.match(text(renderGuideCard('dubai', { period: '2026-H1', name: 'Downtown Dubai', dldArea: 'Burj Khalifa', area: { rank: 9, area: 'Burj Khalifa', value_bn: 5.04, share_pct: 2.8, change_pct: -31 } })), /^\s*Jan to Jun 2026 vs Jan to Jun 2025 DLD: Burj Khalifa AED 5\.0bn/);
  assert.doesNotMatch(text(renderGuideCard('dubai', { period: '2026-H1', name: 'Palm Jumeirah', dldArea: 'Palm Jumeirah', area: { rank: 9, area: 'Palm Jumeirah', value_bn: 5.04, share_pct: 2.8, change_pct: -31 } })), /DLD:/);
  assert.match(dubai, /Residential sales value for the DLD area Burj Khalifa\./);
  const ytdCard = text(renderGuideCard('dubai', { period: '2026-YTD10', dldArea: 'Burj Khalifa', area: { rank: 9, area: 'Burj Khalifa', value_bn: 5.04, share_pct: 2.8, change_pct: -31 } }));
  assert.match(ytdCard, /Jan to Oct 2026 vs Jan to Oct 2025 AED 5\.0bn residential sales value, Jan to Oct 2026 2\.8% of Dubai total −31%/);
});

test('F: the old placeholder sections and the old "Ask Sharjeel about" line are gone everywhere', () => {
  for (const f of walk(dist).filter((p) => /\.(html|js|txt|xml)$/.test(p))) {
    assert.doesNotMatch(readFileSync(f, 'utf8'), /Ask Sharjeel for current data on this|Ask Sharjeel about/, f);
  }
  // The six old section labels, on the area pages (the Terms page legitimately mentions "Sharjeel's View" of a property).
  for (const f of walk(join(dist, 'areas'))) {
    assert.doesNotMatch(text(readFileSync(f, 'utf8')), /Who Buys Here|Price Range|Rental Profile|Investment Case|Things to Consider|Sharjeel's View/, f);
  }
  assert.equal(GUIDES.length, 22);
  for (const g of GUIDES) assert.ok(existsSync(join(dist, 'areas', `${g.slug}.html`)), g.slug);
});

// ---------- A. /new-launches panel ----------
test('A.8: Launch activity panel: under the hero, hidden by default, both cards / one full-width card / hidden; exact wording', () => {
  // Lead capture (a lead-capture build): the panel sits between the hero button and the first content H2, and ends with
  // "Ask me" linking to the question form.
  const ml = mainL('new-launches.html');
  assert.ok(ml.indexOf('id="launch-activity"') > ml.indexOf('Ask me about a launch →') && ml.indexOf('id="launch-activity"') < ml.indexOf('Why a launch needs a different check'));
  assert.match(ml, /<section class="launch-activity"[^>]*id="launch-activity" hidden/);
  // Owner decision 2026-10-17, cadence changed 2026-12-16: the figures update monthly (the 5th), and the page says so (the as-of dates stay in the source lines).
  assert.match(text(ml), /Updated monthly\. Want to know what they mean for a specific launch\? Ask me\./);
  assert.match(ml, /<a href="#ask"[^>]*>Ask me<\/a>\./);
  // This build: soft launch keeps the panel under the hero (there is no hero button) and only "Updated monthly."
  const m = main('new-launches.html');
  assert.ok(m.indexOf('id="launch-activity"') > m.indexOf('New launches, checked.') && m.indexOf('id="launch-activity"') < m.indexOf('Why a launch needs a different check'));
  assert.match(m, /<section class="launch-activity"[^>]*id="launch-activity" hidden/);
  if (!BUILD.leadCapture) {
    assert.match(text(m), /Updated monthly\./);
    assert.doesNotMatch(m, /href="#ask"|Want to know what they mean/, 'soft launch: no "Ask me"');
  }
  for (const f of [...htmlFiles, ...leadHtmlFiles]) assert.doesNotMatch(readFileSync(f, 'utf8'), /update automatically|updated daily/i, f);
  const dubai = { new_projects_90d: 12, top_areas_90d: [{ area_en: 'Palm Deira', label: 'Dubai Islands', count: 4 }, { area_en: 'Business Bay', label: null, count: 3 }], active_projects: 1, pipeline_units: 52000, as_of: '2026-10-16', source_url: 'https://data.dubai/en/l/467654' };
  const ad = { transaction_value_bn: 117.04, sales_value_bn: 86.1, mortgage_value_bn: 25.5, year: 2026, as_of: '2026-10-16', source_url: 'https://adrec.gov.ae/en' };
  const both = renderLaunchPanel({ dubai, abu_dhabi: ad }, '2026-10-17');
  assert.match(both, /class="mk-launch-grid"/);
  const t = text(both);
  assert.match(t, /Dubai 12 new projects registered in the 90 days to Oct 2026 Top areas Palm Deira Dubai Islands 4 Business Bay 3 1 active project 52,000 units across active projects/);
  assert.match(t, /Abu Dhabi AED 86\.1bn in sales, 2026 to date AED 117\.0bn total transactions AED 25\.5bn mortgages/);
  assert.match(t, /Source: Dubai Land Department, Real Estate Projects open data via Data\.Dubai \(Open Data Licence\), as of Oct 2026\./);
  assert.match(renderLaunchPanel({ dubai: null, abu_dhabi: ad }, '2026-10-17'), /mk-launch-grid mk-launch-grid--one/);
  assert.equal(renderLaunchPanel(null), '');
  // No project names or developer names reach the panel: the Worker sends area counts only.
  assert.doesNotMatch(src('src/lib/market.mjs'), /project_name|developer/);
});

test('A.8 freshness: the Dubai card shows the month its data is from, hides past 120 days, "new projects" only when > 0', () => {
  const ad = { transaction_value_bn: 117.04, sales_value_bn: 86.1, mortgage_value_bn: 25.5, year: 2026, as_of: '2026-10-17', source_url: 'https://adrec.gov.ae/en' };
  // The real case on 2026-10-17: the projects file was loaded in June, nothing started in the 90 days to its load date.
  const june = { new_projects_90d: 0, top_areas_90d: [], active_projects: 865, pipeline_units: 52000, as_of: '2026-06-20', source_url: 'https://data.dubai/en/l/467654' };
  const shown = text(renderLaunchPanel({ dubai: june, abu_dhabi: ad }, '2026-10-17')); // 119 days old
  assert.match(shown, /Dubai 865 active projects 52,000 units across active projects Source: Dubai Land Department, Real Estate Projects open data via Data\.Dubai \(Open Data Licence\), as of Jun 2026\./);
  assert.doesNotMatch(shown, /new project|17 Oct 2026 \.|20 Jun/);
  assert.match(text(renderLaunchPanel({ dubai: { ...june, as_of: '2026-06-19' }, abu_dhabi: ad }, '2026-10-17')), /^\s*Dubai /); // 120 days: shown
  // 121 days: no Dubai card, Abu Dhabi alone at full width (no empty column).
  const stale = renderLaunchPanel({ dubai: { ...june, as_of: '2026-06-18', new_projects_90d: 3 }, abu_dhabi: ad }, '2026-10-17');
  assert.match(stale, /^<div class="mk-launch-grid mk-launch-grid--one"><article class="mk-launch"><h3>Abu Dhabi<\/h3>/);
  assert.doesNotMatch(stale, /Dubai Land Department|<h3>Dubai/);
  assert.equal(renderLaunchPanel({ dubai: { ...june, as_of: '2026-06-18' }, abu_dhabi: null }, '2026-10-17'), '');
  // "new projects" appears only when there are some in the 90 days ending at the data's date.
  assert.match(text(renderLaunchPanel({ dubai: { ...june, new_projects_90d: 1 }, abu_dhabi: null }, '2026-10-17')), /^\s*Dubai 1 new project registered in the 90 days to Jun 2026 865 active projects/);
  // The month comes from the data, never a constant: the same card dated in March says Mar.
  assert.match(text(renderLaunchPanel({ dubai: { ...june, new_projects_90d: 2, as_of: '2026-03-31' }, abu_dhabi: null }, '2026-04-02')), /2 new projects registered in the 90 days to Mar 2026/);
  assert.equal(fmtMonth('2026-06-20'), 'Jun 2026');
  assert.equal(fmtMonth('bad'), '');
});

// ---------- Whole build ----------
test('build: the words EXAMPLE and MOCK are absent; "no data", "loading" and spinners never ship', () => {
  for (const f of walk(dist).filter((p) => /\.(html|js|css|txt|xml|json)$/.test(p))) {
    const raw = readFileSync(f, 'utf8');
    assert.doesNotMatch(raw, /EXAMPLE|MOCK/, f);
    if (f.endsWith('.html')) {
      const t = text(raw);
      assert.doesNotMatch(t, /\bmock\b|\bno data\b|\bloading\b/i, f);
      assert.doesNotMatch(raw, /spinner/i, f);
    }
  }
});
