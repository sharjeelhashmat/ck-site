// Run after `npm run build`. Guards the promises made in MIGRATION.md and the Worker contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { GOLIVE_TEST } from './helpers/golive.mjs';
import { BUILD, SITEMAP_LINE, leadCaptureDist } from './helpers/build-mode.mjs';
import { stripScripts, stripTags } from '../scripts/html-text.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const read = (p) => readFileSync(join(dist, p), 'utf8');
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const htmlFiles = walk(dist).filter((f) => f.endsWith('.html'));
// Lead capture (golive.ts LEAD_CAPTURE) builds the forms, the WhatsApp buttons and the Privacy and Terms pages; their checks
// read a lead-capture build (site/dist when it has it). Soft launch (site/dist otherwise) is checked for their absence.
const LEAD = leadCaptureDist().dir;
const readLead = (p) => readFileSync(join(LEAD, p), 'utf8');
const leadHtmlFiles = walk(LEAD).filter((f) => f.endsWith('.html'));
// Not built in soft launch (404): they exist only with lead capture. Privacy is built in every mode (Rules 8d v7.6).
const GATED = ['/terms', '/investor-profile'];

// Every path in the live sitemap on 2026-09-20 (see MIGRATION.md).
const LEGACY = ['/', '/buy', '/invest', '/sell', '/areas', '/new-launches', '/insights', '/about', '/contact', '/privacy', '/terms',
  '/areas/downtown-dubai', '/areas/dubai-marina', '/areas/dubai-hills', '/areas/dubai-creek-harbour', '/areas/dubai-islands',
  '/areas/palm-jumeirah', '/areas/palm-jebel-ali', '/areas/dubai-maritime-city'];

test('every legacy URL still resolves to a built page (301 map is identity); soft launch: Terms is not built, Privacy is', () => {
  for (const p of LEGACY) {
    const f = p === '/' ? 'index.html' : p.slice(1) + '.html';
    assert.ok(existsSync(join(LEAD, f)), `lead capture: missing ${f}`);
    if (!BUILD.leadCapture && GATED.includes(p)) assert.ok(!existsSync(join(dist, f)), `soft launch: ${f} must not be built`);
    else assert.ok(existsSync(join(dist, f)), `missing ${f}`);
  }
});

test('page required by the approved lead-reply templates exists and the Worker still points at it', () => {
  assert.ok(existsSync(join(dist, 'investment-approach.html')));
  const pipeline = readFileSync(join(root, '../worker/src/pipeline.ts'), 'utf8');
  assert.match(pipeline, /\$\{c\.siteUrl\}\/investment-approach/);
});

test('every page has one title, one h1, is noindex in non-production builds, and carries canonical and og:url only when indexed', () => {
  // Canonical URLs (www, no .html) on the public build: tests/audit-fixes.test.mjs (audit B3).
  for (const f of htmlFiles) {
    const h = readFileSync(f, 'utf8');
    assert.equal((h.match(/<title>/g) ?? []).length, 1, f);
    assert.equal((h.match(/<h1[ >]/g) ?? []).length, 1, `${f}: h1 count`);
    const indexed = /<meta name="robots" content="index,follow,max-image-preview:large">/.test(h);
    if (!BUILD.indexable) assert.ok(!indexed && /<meta name="robots" content="noindex,nofollow">/.test(h), `${f}: noindex`);
    else assert.ok(indexed || /<meta name="robots" content="noindex,nofollow">/.test(h), `${f}: robots`);
    // Canonical and og:url exactly on the indexed pages (none on a noindex build).
    assert.equal(/rel="canonical"/.test(h), indexed, `${f}: canonical`);
    assert.equal(/property="og:url"/.test(h), indexed, `${f}: og:url`);
  }
  if (BUILD.indexable) assert.match(read('index.html'), /<meta name="robots" content="index,follow,max-image-preview:large">/);
  // Crawlers may read the pages (and so the noindex); no sitemap in a noindex build (audit item 22).
  assert.equal(read('robots.txt'), BUILD.indexable ? `User-agent: *\nAllow: /\n\n${SITEMAP_LINE}\n` : 'User-agent: *\nAllow: /\n');
});

test('owner decisions hold: no Gmail, no "Investment Advisor", no Firebase, no "broker" word, no trademark symbol', () => {
  for (const f of htmlFiles) {
    const h = stripScripts(readFileSync(f, 'utf8'));
    assert.doesNotMatch(h, /gmail/i, f);
    assert.doesNotMatch(h, /investment advis[eo]r/i, f);
    assert.doesNotMatch(h, /firebase|firestore/i, f);
    assert.doesNotMatch(h, /\bbroker\b/i, f);
    assert.doesNotMatch(h, /™/, `${f}: no trademark symbol`);
    assert.doesNotMatch(h, /affiliated with any employer/i, f);
    assert.doesNotMatch(h, /every listed property/i, f);
  }
});

// The sitemap exists only in a public build: tests/audit-pr2.test.mjs builds one and checks what it lists.
test('a noindex build has no sitemap at all, a public build has the index and one sitemap (audit item 22)', () => {
  assert.deepEqual(readdirSync(dist).filter((f) => /sitemap/.test(f)).sort(), BUILD.indexable ? ['sitemap-0.xml', 'sitemap-index.xml'] : []);
});

test('form field values are a subset of what the Worker accepts', () => {
  const types = readFileSync(join(root, '../worker/src/types.ts'), 'utf8');
  const enumOf = (name) => [...types.match(new RegExp(`${name} = \\[([^\\]]+)\\]`))[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const allowed = { intent: enumOf('INTENTS'), budget_band: enumOf('BUDGETS'), timeline: enumOf('TIMELINES'), funding: enumOf('FUNDINGS') };
  for (const page of ['contact.html', 'sell.html']) {
    const h = readLead(page);
    for (const [name, set] of Object.entries(allowed)) {
      const sel = h.match(new RegExp(`<select[^>]*name="${name}"[^>]*>([\\s\\S]*?)</select>`));
      const hidden = h.match(new RegExp(`<input type="hidden" name="${name}" value="([^"]+)"`));
      const vals = sel ? [...sel[1].matchAll(/value="([^"]*)"/g)].map((m) => m[1]) : hidden ? [hidden[1]] : [];
      for (const v of vals) assert.ok(set.includes(v), `${page}: ${name}=${v} not accepted by Worker`);
    }
    assert.match(h, /name="company_website"/, `${page}: honeypot field name must match Worker`);
    assert.match(h, /data-sitekey="0x4AAAAAAE9Ndhe9on1juQ_h"/, `${page}: turnstile key`);
  }
});

test('CSP: no unsafe-inline for scripts, and every inline script is hash-covered', () => {
  const headers = read('_headers');
  const scriptSrc = headers.match(/script-src ([^;]+);/)[1];
  assert.doesNotMatch(scriptSrc, /unsafe-inline|unsafe-eval/);
  for (const f of htmlFiles) {
    const h = readFileSync(f, 'utf8');
    for (const m of h.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (/ld\+json/.test(m[1])) continue;
      const hash = `'sha256-${createHash('sha256').update(m[2]).digest('base64')}'`;
      assert.ok(scriptSrc.includes(hash), `${f}: inline script not covered by CSP`);
    }
  }
});

test('llms.txt lists every published article, no drafts, and every link resolves to a built page', () => {
  const llms = read('llms.txt');
  const urls = [...llms.matchAll(/\]\((https:\/\/[^)]+)\)/g)].map((m) => new URL(m[1]));
  for (const u of urls) assert.equal(u.origin, 'https://www.sharjeelhashmat.com', `llms.txt link ${u.href} must use the canonical www origin`);
  const links = urls.map((u) => u.pathname);
  assert.ok(links.length > 0);
  // The Investor Profile works only from the link shown after an enquiry, so it is never offered as a page to visit.
  assert.ok(!links.includes('/investor-profile'), 'llms.txt must not list /investor-profile');
  for (const p of links) {
    const f = p === '/' ? 'index.html' : p.slice(1) + '.html';
    assert.ok(existsSync(join(dist, f)), `llms.txt links to ${p}, which is not a built page`);
  }
  const dataDir = join(root, 'src/data/insights');
  for (const f of readdirSync(dataDir).filter((n) => n.endsWith('.json'))) {
    const a = JSON.parse(readFileSync(join(dataDir, f), 'utf8'));
    const listed = links.includes(`/insights/${a.slug}`);
    if (a.status === 'published') assert.ok(listed, `llms.txt is missing published article ${a.slug}`);
    else assert.ok(!listed, `llms.txt lists unpublished article ${a.slug}`);
  }
});

test('analytics: a default build has no beacon and the CSP does not allow Cloudflare Insights', () => {
  if (BUILD.analyticsToken) {
    // The deploy-site public build with PUBLIC_CF_ANALYTICS_TOKEN set: exactly one beacon on every page, and the CSP allows
    // exactly its two origins after the data-worker origins (script-src and connect-src), nowhere else.
    // The tag is matched by its structure and its token compared after decoding: Astro 5 escaped the quotes in the
    // attribute as &#34;, Astro 7 as &quot;, and a browser reads both as the same JSON (data-cf-beacon is what the
    // beacon script parses).
    const beacon = /<script defer src="https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js" data-cf-beacon="([^"]*)"><\/script>/g;
    for (const f of htmlFiles) {
      const h = readFileSync(f, 'utf8');
      const tags = [...h.matchAll(beacon)];
      assert.equal(tags.length, 1, `${f}: exactly one beacon`);
      assert.deepEqual(JSON.parse(tags[0][1].replace(/&#34;|&quot;/g, '"')), { token: BUILD.analyticsToken }, `${f}: beacon token`);
      assert.equal((h.match(/cloudflareinsights/g) ?? []).length, 1, `${f}: no other Cloudflare Insights reference`);
    }
    const csp = read('_headers').match(/Content-Security-Policy: (.*)/)[1];
    const origins = new Set();
    for (const f of htmlFiles) for (const m of readFileSync(f, 'utf8').matchAll(/\bdata-worker="([^"]*)"/g)) origins.add(new URL(m[1]).origin);
    const turnstile = BUILD.leadCapture ? ' https://challenges.cloudflare.com' : '';
    assert.equal(csp.match(/connect-src ([^;]+);/)[1], `'self' ${[...origins].sort().join(' ')}${turnstile} https://cloudflareinsights.com`);
    assert.match(csp.match(/script-src ([^;]+);/)[1], new RegExp(`^'self'( 'sha256-[A-Za-z0-9+/=]+')+${turnstile.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} https://static\\.cloudflareinsights\\.com$`));
    assert.equal((csp.match(/cloudflareinsights/g) ?? []).length, 2, 'the two beacon origins and nothing else');
    return;
  }
  for (const f of htmlFiles) assert.doesNotMatch(readFileSync(f, 'utf8'), /cloudflareinsights/, f);
  assert.doesNotMatch(read('_headers'), /cloudflareinsights/);
});

test('analytics: the beacon ships only on a public build with a token, and the CSP then allows exactly its origins', () => {
  const build = (outDir, env) => spawnSync('npx', ['astro', 'build', '--outDir', outDir], { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8' });
  const token = 'abcdef0123456789abcdef0123456789';

  const pub = '/tmp/ck-site-analytics-public';
  assert.equal(build(pub, { PUBLIC_INDEXABLE: 'true', GOLIVE_OVERRIDES: GOLIVE_TEST, PUBLIC_CF_ANALYTICS_TOKEN: token }).status, 0);
  for (const f of walk(pub).filter((p) => p.endsWith('.html'))) {
    assert.match(readFileSync(f, 'utf8'), new RegExp(`data-cf-beacon="\\{(&#34;|&quot;)token\\1:\\1${token}\\1\\}"`), `${f}: beacon`);
  }
  assert.equal(spawnSync('node', ['scripts/postbuild.mjs', pub], { cwd: root, encoding: 'utf8' }).status, 0);
  const headers = readFileSync(join(pub, '_headers'), 'utf8');
  assert.match(headers.match(/script-src ([^;]+);/)[1], / https:\/\/static\.cloudflareinsights\.com$/);
  assert.match(headers.match(/connect-src ([^;]+);/)[1], / https:\/\/cloudflareinsights\.com$/);

  const staging = '/tmp/ck-site-analytics-staging';
  assert.equal(build(staging, { PUBLIC_INDEXABLE: 'false', PUBLIC_CF_ANALYTICS_TOKEN: token }).status, 0);
  for (const f of walk(staging).filter((p) => p.endsWith('.html'))) assert.doesNotMatch(readFileSync(f, 'utf8'), /cloudflareinsights/, f);
});

test('a production-indexable build refuses to run until golive.ts has indexing, the agency, its ORN, the BRN and the permit', () => {
  const run = (overrides) => spawnSync('npx', ['astro', 'build', '--outDir', '/tmp/ck-site-brn-test'], { cwd: root, env: { ...process.env, PUBLIC_INDEXABLE: 'true', GOLIVE_OVERRIDES: overrides }, encoding: 'utf8' });
  // Outside soft launch: every value is required.
  const none = run(JSON.stringify({ softLaunch: false, indexing: false }));
  assert.notEqual(none.status, 0);
  assert.match(none.stdout + none.stderr, /requires golive\.ts: indexing, agencyName, agencyOrn, brokerBrn, advertiserPermitNo/);
  const noOrn = run(JSON.stringify({ ...JSON.parse(GOLIVE_TEST), agencyOrn: '' }));
  assert.notEqual(noOrn.status, 0);
  assert.match(noOrn.stdout + noOrn.stderr, /requires golive\.ts: agencyOrn\./);
  // Dubai advertising shows both numbers, so the broker's own BRN is required too (owner 2026-10-26).
  const noBrn = run(JSON.stringify({ ...JSON.parse(GOLIVE_TEST), brokerBrn: '' }));
  assert.notEqual(noBrn.status, 0);
  assert.match(noBrn.stdout + noBrn.stderr, /requires golive\.ts: brokerBrn\./);
});

test('soft launch: a production-indexable build needs only indexing (goLiveMissing() is empty for the committed golive.ts)', () => {
  const run = (overrides) => spawnSync('npx', ['astro', 'build', '--outDir', '/tmp/ck-site-soft-test'], { cwd: root, env: { ...process.env, PUBLIC_INDEXABLE: 'true', GOLIVE_OVERRIDES: overrides }, encoding: 'utf8' });
  const noIndexing = run(JSON.stringify({ softLaunch: true, indexing: false }));
  assert.notEqual(noIndexing.status, 0);
  assert.match(noIndexing.stdout + noIndexing.stderr, /requires golive\.ts: indexing\./);
  const committed = run('');
  assert.equal(committed.status, 0, committed.stdout + committed.stderr);
  assert.match(readFileSync('/tmp/ck-site-soft-test/index.html', 'utf8'), /<meta name="robots" content="index,follow,max-image-preview:large">/);
});

test('GOLIVE_OVERRIDES refuses the old key names agencyBrn and brokerCardNo, so a stale value fails loudly', () => {
  for (const k of ['agencyBrn', 'brokerCardNo']) {
    const r = spawnSync('npx', ['astro', 'build', '--outDir', '/tmp/ck-site-oldkey-test'], { cwd: root, env: { ...process.env, PUBLIC_INDEXABLE: 'false', GOLIVE_OVERRIDES: JSON.stringify({ [k]: 'X-1' }) }, encoding: 'utf8' });
    assert.notEqual(r.status, 0, k);
    assert.match(r.stdout + r.stderr, new RegExp(`GOLIVE_OVERRIDES: unknown key ${k}`), k);
  }
});


test('no wildcard redirect shadows a built page (Cloudflare applies _redirects before static assets)', () => {
  for (const line of read('_redirects').split('\n')) {
    const m = line.trim().match(/^(\/\S*)\/\*\s/);
    if (!m) continue;
    const prefix = m[1].slice(1);
    const shadowed = htmlFiles.map((f) => f.slice(dist.length + 1)).filter((f) => f.startsWith(prefix + '/'));
    assert.deepEqual(shadowed, [], `redirect ${m[1]}/* hides built pages`);
  }
});

test('FAQ: six approved questions, FAQPage data matches the visible copy, and the held-back figure questions are absent', () => {
  // Lead capture: six questions. Soft launch: the two whose answers describe the enquiry form are hidden, page and JSON-LD.
  const FORM_QUESTIONS = ['How do I start working with you?', 'How quickly do you respond to enquiries?'];
  for (const [h, lead] of [...new Map([[readLead('faq.html'), true], [read('faq.html'), BUILD.leadCapture]])]) checkFaq(h, lead);
  function checkFaq(h, lead) {
    const summaries = [...h.matchAll(/<summary>([\s\S]*?)<\/summary>/g)].map((m) => m[1]);
    assert.equal(summaries.length, lead ? 6 : 4);
    for (const q of FORM_QUESTIONS) assert.equal(summaries.includes(q), lead, q);
    const ld = JSON.parse(h.match(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema.org","@type":"FAQPage"[\s\S]*?)<\/script>/)[1]);
    assert.equal(ld.mainEntity.length, lead ? 6 : 4);
    const text = stripTags(h).replace(/&#39;/g, "'");
    for (const q of ld.mainEntity) {
      assert.ok(text.includes(q.name), `visible question: ${q.name}`);
      assert.ok(text.includes(q.acceptedAnswer.text), `visible answer: ${q.name}`);
    }
    assert.doesNotMatch(text, /golden visa|transfer fee|\bDLD\b/i, 'fee and Golden Visa answers need a cited figure first');
    // The Investor Profile works only from the link shown after an enquiry, so the FAQ must never link to it.
    assert.doesNotMatch(h, /href="\/investor-profile/, 'FAQ must not link to /investor-profile');
  }
  assert.match(read('index.html'), /<a href="\/faq">FAQ<\/a>/, 'footer links to the FAQ');
});

test('floating actions on every page: WhatsApp link uses the site number, scroll-to-top starts hidden; progress bar only on articles', () => {
  for (const f of [...new Set([...htmlFiles, ...leadHtmlFiles])]) {
    const h = readFileSync(f, 'utf8');
    const lead = f.startsWith(LEAD + '/') || BUILD.leadCapture;
    if (lead) assert.match(h, /class="fab-stack noprint"[\s\S]*?href="https:\/\/wa\.me\/971555414468\?text=/, `${f}: WhatsApp button`);
    else assert.doesNotMatch(h, /fab--wa|wa\.me/, `${f}: soft launch, no WhatsApp button`);
    assert.match(h, /<button class="fab fab--top" type="button" id="to-top" aria-label="Back to top" hidden>/, `${f}: scroll-to-top`);
    const article = /[\\/]insights[\\/][^\\/]+\.html$/.test(f);
    assert.equal(h.includes('class="read-progress noprint"'), article, `${f}: progress bar only on article pages`);
  }
});

test('print: every page carries the print-only mark header and a contact footer, with the agency line only once the agency is confirmed', () => {
  const contact = '<p>+971 55 541 4468 · hello@sharjeelhashmat.com · sharjeelhashmat.com</p>';
  const foot = `${contact}${BUILD.affiliation ? `<p>${BUILD.affiliation}</p>` : ''}</div>`;
  for (const f of htmlFiles) {
    const h = readFileSync(f, 'utf8');
    assert.match(h, /class="print-only print-head"[^>]*>\s*<img class="logo" src="\/logo-web-ink\.svg" alt="Sharjeel Hashmat"/, `${f}: print header with logo`);
    const m = h.match(/class="print-only print-foot"[^>]*>\s*([\s\S]*?<\/div>)/);
    assert.ok(m, `${f}: print footer`);
    assert.equal(m[1].replace(/>\s+</g, '><'), foot, `${f}: print footer`);
  }
});

// Owner decision 2026-10-10: no agency is named and no BRN line is shown until the new agency is confirmed.
// The previous agency's name is assembled from two parts so a repo-wide search for it stays empty.
const PREVIOUS_AGENCY = new RegExp('roy' + 'als', 'i');
test('built site names no previous agency and never shows "BRN pending"', () => {
  for (const f of walk(dist).filter((p) => /\.(html|txt|xml|js|json|css)$/.test(p))) {
    const t = readFileSync(f, 'utf8');
    assert.doesNotMatch(t, PREVIOUS_AGENCY, `${f}: previous agency name`);
    assert.doesNotMatch(t, /BRN pending/i, `${f}: BRN placeholder`);
  }
});

test('with the agency (GOLIVE.agencyName) empty, no page renders a "Working with" line; with it, every page does', () => {
  const golive = readFileSync(join(root, 'src/lib/golive.ts'), 'utf8');
  assert.match(golive, /^\s*agencyName: '',/m, 'GOLIVE.agencyName must stay empty until the owner confirms the agency');
  for (const f of htmlFiles) {
    const h = readFileSync(f, 'utf8');
    if (!BUILD.affiliation) {
      assert.doesNotMatch(h, /Working with/, `${f}: agency line must be hidden`);
      assert.doesNotMatch(h, /<p class="disclosure">/, `${f}: empty footer disclosure`);
      assert.doesNotMatch(h, /"name":"BRN"/, `${f}: BRN in structured data`);
    } else {
      assert.ok(h.includes(`<p class="disclosure">${BUILD.affiliation}`), `${f}: footer agency line`);
      assert.ok(h.includes(`"name":"BRN","value":"${BUILD.golive.brokerBrn}"`), `${f}: BRN in structured data`);
    }
  }
});
