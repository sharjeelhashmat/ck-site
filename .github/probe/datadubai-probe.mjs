// TEMPORARY probe (deleted before the fix PR): proves the Data.Dubai API key in DATA_DUBAI_TOKEN works from the UAE PC.
// Prints only status, content-type, JSON shape, counts and field NAMES. Never the key, values or signed URLs.
const KEY = process.env.DATA_DUBAI_TOKEN ?? '';
const say = (title, msg) => console.log(`::notice title=${title}::${msg}`);
if (!KEY) { console.log('::error title=probe::DATA_DUBAI_TOKEN is empty in this job (secret missing or not exposed)'); process.exit(1); }
say('probe', `key present, length ${KEY.length}`);
const red = (s) => String(s).split(KEY).join('[key]').replace(/https?:\/\/\S+/g, (u) => u.split('?')[0]).replace(/[\r\n]+/g, ' ');
const shape = (j) => {
  if (Array.isArray(j)) return { kind: 'array', n: j.length, first: j[0] };
  if (j && typeof j === 'object') {
    for (const k of Object.keys(j)) if (Array.isArray(j[k])) return { kind: `object.${k}`, n: j[k].length, first: j[k][0], keys: Object.keys(j) };
    return { kind: 'object', n: 0, keys: Object.keys(j) };
  }
  return { kind: typeof j, n: 0 };
};
async function probe(label, url, withKey = true) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers: { accept: 'application/json', ...(withKey ? { 'x-gateway-apikey': KEY } : {}) }, signal: AbortSignal.timeout(120_000) });
    const body = await res.text();
    const ct = res.headers.get('content-type') ?? 'none';
    let line = `HTTP ${res.status}, ${ct}, ${body.length} bytes, ${Date.now() - t0} ms`;
    let j; try { j = JSON.parse(body); } catch { line += ', NOT JSON' + (body.trimStart().startsWith('<') ? ' (HTML)' : ''); }
    if (j !== undefined) {
      const s = shape(j);
      line += `, JSON ${s.kind} records=${s.n}`;
      if (s.keys) line += `, top keys: ${s.keys.slice(0, 15).join(' ')}`;
      for (const k of ['total', 'count', 'totalCount', 'total_count', 'record_count', 'max_limit', 'limit']) if (j && typeof j[k] === 'number') line += `, ${k}=${j[k]}`;
      if (s.first && typeof s.first === 'object') line += `, fields(${Object.keys(s.first).length}): ${Object.keys(s.first).join(' ')}`;
      if (!res.ok) line += `, message: ${red(JSON.stringify(j)).slice(0, 200)}`;
    }
    say(label, line.slice(0, 1800));
    return res.status;
  } catch (e) { say(label, `request failed: ${red(e?.message ?? e)}`); return 0; }
}
const TX = 'https://apis.data.dubai/open/dld/dld_transactions-open-api';
const PJ = 'https://apis.data.dubai/open/dld/dld_projects-open-api';
const a = await probe('A tx limit=1 (apis.data.dubai)', `${TX}?limit=1`);
await probe('B tx limit=1 (apis.dubai.gov.ae)', 'https://apis.dubai.gov.ae/open/dld/dld_transactions-open-api?limit=1');
await probe('C projects limit=1', `${PJ}?limit=1`);
await probe('D tx no-key control', `${TX}?limit=1`, false);
await probe('E tx limit=1000', `${TX}?limit=1000`);
await probe('F tx limit=100000 (max-limit probe)', `${TX}?limit=100000`);
await probe('G tx offset paging', `${TX}?limit=1&order_by=transaction_id&offset=1000000`);
await probe('H old file listing with key', 'https://data.dubai/o/dda/data-services/dataset-download?datasetId=470061&page=1&pageSize=30&sortDir=desc');
if (a !== 200) { console.log('::error title=probe::the key did not return HTTP 200 on the transactions API'); process.exit(1); }
