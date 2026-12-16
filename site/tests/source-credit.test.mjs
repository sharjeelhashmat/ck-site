// Dubai transactions credit (owner EXECUTE 2026-12-16): every Dubai source line names which months came from DLD open data
// via Data.Dubai and which from the Data Dubai backup (datadubai.ae, CC BY 4.0), driven by the Worker's backup_from.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dubaiTxCredit, renderGuideCard, renderTop, renderYtd, sourceSplit } from '../src/lib/market.mjs';

const OFFICIAL = 'Dubai Land Department, Real Estate Transactions open data via Data.Dubai (Open Data Licence)';
const area = { area: 'Al Jadaf', value_bn: 13.6, share_pct: 4.6, prior_value_bn: 9.1, change_pct: 49.5, rank: 1, label: null };

test('sourceSplit: months before backup_from are official, the rest backup', () => {
  assert.deepEqual(sourceSplit('2026-01', '2026-11', '2026-11'), { official: 'Jan to Oct 2026', backup: 'Nov 2026' });
  assert.deepEqual(sourceSplit('2026-01', '2026-11', '2026-09'), { official: 'Jan to Aug 2026', backup: 'Sep to Nov 2026' });
  assert.deepEqual(sourceSplit('2026-01', '2026-11', '2026-01'), { official: null, backup: 'Jan to Nov 2026' });
  assert.deepEqual(sourceSplit('2025-11', '2026-02', '2025-12'), { official: 'Nov 2025', backup: 'Dec 2025 to Feb 2026' });
  assert.deepEqual(sourceSplit('2026-02', '2026-03', '2026-02'), { official: null, backup: 'Feb to Mar 2026' });
  assert.deepEqual(sourceSplit('2025-12', '2026-02', '2026-01'), { official: 'Dec 2025', backup: 'Jan to Feb 2026' });
});

test('sourceSplit: no backup month in range, or malformed input, means official only', () => {
  assert.equal(sourceSplit('2026-01', '2026-11', '2026-12'), null);
  assert.equal(sourceSplit('2026-01', '2026-11', undefined), null);
  assert.equal(sourceSplit('2026-01', '2026-11', '2026-13'), null);
  assert.equal(sourceSplit(undefined, undefined, '2026-11'), null);
  assert.equal(dubaiTxCredit('2026-01', '2026-11', null), OFFICIAL);
});

test('dubaiTxCredit names both sources with their months', () => {
  assert.equal(dubaiTxCredit('2026-01', '2026-11', '2026-11'),
    'Dubai Land Department (DLD) Real Estate Transactions open data: Jan to Oct 2026 via Data.Dubai (Open Data Licence); Nov 2026 via the Data Dubai backup (datadubai.ae), CC BY 4.0');
});

test('/areas year to date, top areas and note carry the split; official-only lines are unchanged', () => {
  const ytd = { sales_bn: 458.24, total_bn: 707.59, mortgages_bn: 185.47, as_of: '2026-11-30' };
  assert.match(renderYtd('dubai', { ...ytd, backup_from: '2026-11' }), /Jan to Oct 2026 via Data\.Dubai \(Open Data Licence\); Nov 2026 via the Data Dubai backup \(datadubai\.ae\), CC BY 4\.0\. Figures 1 Jan to 30 Nov 2026\./);
  assert.match(renderYtd('dubai', ytd), new RegExp(`Source: ${OFFICIAL.replace(/[().]/g, '\\$&')}, 1 Jan to 30 Nov 2026\\.`));
  const top = renderTop('dubai', { period: '2026-YTD11', areas: [area], backup_from: '2026-11' });
  assert.match(top, /from DLD open data \(Nov 2026 via the Data Dubai backup\), updated monthly\./);
  assert.match(top, /Nov 2026 via the Data Dubai backup \(datadubai\.ae\), CC BY 4\.0\. Residential sales value\. Area names as registered by DLD\./);
  const plain = renderTop('dubai', { period: '2026-YTD11', areas: [area] });
  assert.match(plain, /from DLD open data, updated monthly\./);
  assert.doesNotMatch(plain, /datadubai/);
});

test('area guide card carries the split', () => {
  const card = renderGuideCard('dubai', { period: '2026-YTD11', area, dldArea: 'Al Jadaf', backup_from: '2026-11' });
  assert.match(card, /Jan to Oct 2026 via Data\.Dubai \(Open Data Licence\); Nov 2026 via the Data Dubai backup \(datadubai\.ae\), CC BY 4\.0\. Residential sales value for the DLD area Al Jadaf\./);
});
