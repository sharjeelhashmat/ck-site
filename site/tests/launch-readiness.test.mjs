// Launch-readiness check (PR 2b item 3, scripts/readiness.mjs). Run after `npm run build`: the real build must pass, and
// a copy of it with one seeded defect must fail on exactly that rule, for every rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkReadiness, PRIVACY_RETENTION_REQUIRED, RULES, unpublishedInsights } from '../scripts/readiness.mjs';
import { BUILD, leadCaptureDist } from './helpers/build-mode.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const indexable = process.env.PUBLIC_INDEXABLE === 'true';
const fails = (r) => [...new Set(r.filter((x) => x.level === 'FAIL').map((x) => x.rule))];
// The enquiry form (#lead-next, the WhatsApp fallback) and the Privacy page exist only with lead capture (golive.ts
// LEAD_CAPTURE): those rules are seeded on a lead-capture build (site/dist when it has it), checked in its own mode.
const { dir: LEAD, mode: LEAD_MODE } = leadCaptureDist();
const LEAD_OPTS = { indexable: LEAD_MODE.indexable, leadCapture: true };

/** A copy of the real build (or `base`) with one change; returns the rules that FAIL on it. */
function seeded(edit, opts = {}, base = dist) {
  const d = mkdtempSync(join(tmpdir(), 'ck-ready-'));
  try {
    cpSync(base, d, { recursive: true });
    const file = (f) => join(d, f);
    edit({ dir: d, read: (f) => readFileSync(file(f), 'utf8'), write: (f, s) => writeFileSync(file(f), s), file });
    return fails(checkReadiness(d, { indexable, ...opts }));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}
const replaceIn = (f, from, to) => ({ read, write }) => {
  const h = read(f);
  assert.ok(h.includes(from), `${f} contains the text to replace`);
  write(f, h.replace(from, to));
};

test('the real build passes every rule (Privacy retention is a warning until PRIVACY_RETENTION_REQUIRED)', () => {
  const r = checkReadiness(dist, { indexable });
  assert.deepEqual(r.filter((x) => x.level === 'FAIL'), []);
  assert.deepEqual(checkReadiness(LEAD, LEAD_OPTS).filter((x) => x.level === 'FAIL'), [], 'the lead-capture build passes too');
  for (const w of r.filter((x) => x.level === 'WARN')) console.log(`WARNING (launch readiness, ${w.rule}): ${w.message}`);
  assert.equal(PRIVACY_RETENTION_REQUIRED, false, 'flipped to true only by the lawyer-approved Privacy PR');
  assert.deepEqual(RULES, ['links', 'insights', 'meta', 'privacy', 'noindex', 'wording', 'whatsapp']);
});

test('links: an <a> wrapping #lead-next fails', () => {
  const from = '<p class="fine" id="lead-next" hidden style="margin-top:var(--space-4)"></p>';
  assert.deepEqual(seeded(replaceIn('contact.html', from, `<a href="#x">${from}</a>`), LEAD_OPTS, LEAD), ['links']);
});

test('links: an unclosed <a> fails, and a nested <a> fails', () => {
  assert.deepEqual(seeded(({ read, write }) => write('about.html', read('about.html').replace(/<\/a>(?![\s\S]*<\/a>)/, ''))), ['links']);
  assert.deepEqual(seeded(replaceIn('about.html', '<a class="skip" href="#main">', '<a class="skip" href="#main"><a href="/x">x</a>')), ['links']);
});

test('insights: an archived insight in the sitemap, llms.txt, /insights, an internal link or as a built page fails', () => {
  const slug = 'dubai-q1-2026-who-is-buying';
  assert.ok(unpublishedInsights().includes(slug), `${slug} is archived`);
  const link = `<a href="/insights/${slug}">old</a>`;
  assert.deepEqual(seeded(({ write }) => write('sitemap-0.xml', `<url><loc>https://www.sharjeelhashmat.com/insights/${slug}</loc></url>`), { indexable: true }), ['insights']);
  assert.deepEqual(seeded(({ read, write }) => write('llms.txt', `${read('llms.txt')}- [Old](https://www.sharjeelhashmat.com/insights/${slug})\n`)), ['insights']);
  assert.deepEqual(seeded(replaceIn('insights.html', '</main>', `${link}</main>`)), ['insights']);
  assert.deepEqual(seeded(replaceIn('about.html', '</main>', `${link}</main>`)), ['insights']);
  assert.deepEqual(seeded(({ read, write }) => write(`insights/${slug}.html`, read('insights/costs-investors-forget-before-yield.html'))), ['insights']);
  // A draft counts the same as archived.
  const d = mkdtempSync(join(tmpdir(), 'ck-ins-'));
  writeFileSync(join(d, 'x.json'), JSON.stringify({ slug: 'costs-investors-forget-before-yield', status: 'draft' }));
  assert.deepEqual(fails(checkReadiness(dist, { indexable, insightsDir: d })), ['insights']);
  rmSync(d, { recursive: true, force: true });
});

test('meta: a title over 60 characters, or a description under 70 or over 160, fails', () => {
  const t = 'About · Sharjeel Hashmat';
  assert.deepEqual(seeded(replaceIn('about.html', `<title>${t}</title>`, `<title>${'x'.repeat(61)}</title>`)), ['meta']);
  assert.deepEqual(seeded(replaceIn('about.html', `<title>${t}</title>`, `<title>${'x'.repeat(60)}</title>`)), []);
  for (const n of [69, 161]) {
    assert.deepEqual(seeded(({ read, write }) => write('about.html', read('about.html').replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${'d'.repeat(n)}">`))), ['meta'], String(n));
  }
});

test('privacy: missing retention periods warn now, fail once PRIVACY_RETENTION_REQUIRED is true, pass when present', () => {
  const r = checkReadiness(LEAD, { ...LEAD_OPTS, privacyRequired: false }).filter((x) => x.rule === 'privacy');
  assert.equal(r.length, 1);
  assert.equal(r[0].level, 'WARN');
  assert.deepEqual(fails(checkReadiness(LEAD, { ...LEAD_OPTS, privacyRequired: true })), ['privacy']);
  const ok = replaceIn('privacy.html', '</main>', '<p>Kept 30 days, 24 months and 12 months.</p></main>');
  assert.deepEqual(seeded(ok, { ...LEAD_OPTS, privacyRequired: true }, LEAD), []);
  assert.deepEqual(seeded(replaceIn('privacy.html', '</main>', '<p>Kept 30 days and 730 days.</p></main>'), { ...LEAD_OPTS, privacyRequired: true }, LEAD), ['privacy']);
  // With lead capture a missing Privacy page fails.
  assert.deepEqual(seeded(({ file }) => rmSync(file('privacy.html')), LEAD_OPTS, LEAD), ['privacy']);
});

test('privacy, soft launch: the Privacy page is built (Rules 8d v7.6, Meta lead forms); a build without it fails', () => {
  if (BUILD.leadCapture) return;
  assert.deepEqual(checkReadiness(dist, { indexable }).filter((x) => x.rule === 'privacy' && x.level === 'FAIL'), [], 'no privacy failure');
  assert.deepEqual(seeded(({ file }) => rmSync(file('privacy.html'))), ['privacy']);
});

test('noindex: a non-indexable build with a sitemap, a Sitemap line, a page without noindex or no X-Robots-Tag fails', () => {
  if (indexable) return;
  assert.deepEqual(seeded(({ write }) => write('sitemap-index.xml', '<sitemapindex/>')), ['noindex']);
  assert.deepEqual(seeded(({ read, write }) => write('robots.txt', `${read('robots.txt')}\nSitemap: https://www.sharjeelhashmat.com/sitemap-index.xml\n`)), ['noindex']);
  assert.deepEqual(seeded(replaceIn('about.html', '<meta name="robots" content="noindex,nofollow">', '<meta name="robots" content="index,follow">')), ['noindex']);
  assert.deepEqual(seeded(replaceIn('_headers', '  X-Robots-Tag: noindex\n', '')), ['noindex']);
  // The same build checked as public: these rules do not apply.
  assert.ok(!fails(checkReadiness(dist, { indexable: true })).includes('noindex'));
});

test('wording: "Book a call", "Broker", "Real Estate Consultant", a Gmail address or "Royals Field" on a page fails', () => {
  for (const w of ['Book a call', 'Broker', 'brokers', 'Real Estate Consultant', 'someone@gmail.com', 'Royals Field']) {
    assert.deepEqual(seeded(replaceIn('faq.html', '</main>', `<p>${w}</p></main>`)), ['wording'], w);
  }
});

test('whatsapp: an extra WhatsApp link on /new-launches fails; the hidden form fallback does not count', () => {
  const wa = '<a href="https://wa.me/971555414468?text=Hi">WhatsApp</a>';
  assert.deepEqual(seeded(replaceIn('new-launches.html', '<h2 class="nl-h2" id="ask"', `${wa}<h2 class="nl-h2" id="ask"`), LEAD_OPTS, LEAD), ['whatsapp']);
  assert.match(readFileSync(join(LEAD, 'new-launches.html'), 'utf8'), /id="lead-alert-tpl" hidden>[\s\S]*?wa\.me/);
  // Soft launch has no site-wide WhatsApp link, so any WhatsApp link on /new-launches fails.
  if (!BUILD.leadCapture) assert.deepEqual(seeded(replaceIn('new-launches.html', '<h2 class="nl-sources-title"', `${wa}<h2 class="nl-sources-title"`)), ['whatsapp']);
});
