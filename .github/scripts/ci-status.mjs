#!/usr/bin/env node
// CI status writer (owner EXECUTE "Housekeeping route X", 2026-12-15). Plain Node, no dependencies.
//
// The Housekeeping scheduled task cannot read the GitHub API (its sessions get 403 for this repository), but it can read
// raw.githubusercontent.com. So each watched workflow ends with a "ci-status" job that records its run's result here, in
// status/<workflow>.json on the orphan branch ci-status, and pushes it (the push itself is in the workflow, where the
// workflow guard can see it). The branch holds only this README and status/*.json. It is separate from market-data on
// purpose: the market-data snapshot pushes once without retrying and refuses unknown folders, so sharing that branch
// could stop the market figures that Content reads.
//
//   node .github/scripts/ci-status.mjs --dir <ci-status checkout> --workflow <name>
//
// Inputs come from the runner only: NEEDS_JSON (${{ toJSON(needs) }}, the results of the jobs this one waits for) and
// GitHub's default variables. Every value is checked against a fixed shape before it is written; nothing else from the
// run (no logs, no inputs, no secrets) reaches the file. Each file keeps the newest MAX_RUNS runs, newest first.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WORKFLOWS = ['uptime', 'readiness', 'market-data-sync', 'deploy-site', 'deploy', 'deploy-staging', 'rollback'];
export const MAX_RUNS = 100;
const RESULTS = ['success', 'failure', 'cancelled', 'skipped'];
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EVENT_RE = /^[a-z_]{1,40}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const DIGITS_RE = /^[0-9]{1,20}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const README = `# ci-status

Written by the ci-status job at the end of each watched workflow (.github/scripts/ci-status.mjs on phase2-site), so the
Housekeeping task can read CI health from raw.githubusercontent.com. This is an orphan branch: it holds only this README
and status/<workflow>.json, one file per workflow, each with its newest runs (newest first). result is the overall
result of the run: failure if any job failed, else cancelled if any was cancelled, else skipped if every job was
skipped, else success. A file that is missing means that workflow has not finished a run since the writer was added.
`;

/** Overall result from the needs context: failure > cancelled > skipped (all) > success. */
export function overall(jobs) {
  const r = Object.values(jobs);
  if (!r.length) throw new Error('no job results');
  if (r.includes('failure')) return 'failure';
  if (r.includes('cancelled')) return 'cancelled';
  if (r.every((x) => x === 'skipped')) return 'skipped';
  return 'success';
}

/** Job id -> result, from ${{ toJSON(needs) }}; throws on anything that is not that shape. */
export function parseNeeds(raw) {
  let needs;
  try { needs = JSON.parse(raw); } catch { throw new Error('NEEDS_JSON is not JSON'); }
  if (needs === null || typeof needs !== 'object' || Array.isArray(needs)) throw new Error('NEEDS_JSON must be an object');
  const jobs = {};
  for (const [id, v] of Object.entries(needs)) {
    if (!JOB_ID_RE.test(id)) throw new Error('bad job id in NEEDS_JSON');
    const result = v && typeof v === 'object' ? v.result : undefined;
    if (!RESULTS.includes(result)) throw new Error(`bad result for job ${id}`);
    jobs[id] = result;
  }
  if (!Object.keys(jobs).length) throw new Error('NEEDS_JSON has no jobs');
  return jobs;
}

/** One run entry from the runner's environment and the needs results. */
export function entry(env, jobs, now = new Date()) {
  const need = (k, re) => {
    const v = env[k];
    if (typeof v !== 'string' || !re.test(v)) throw new Error(`${k} missing or malformed`);
    return v;
  };
  const runId = need('GITHUB_RUN_ID', DIGITS_RE);
  const repo = need('GITHUB_REPOSITORY', REPO_RE);
  if (env.GITHUB_SERVER_URL !== 'https://github.com') throw new Error('GITHUB_SERVER_URL must be https://github.com');
  return {
    run_id: Number(runId),
    run_attempt: Number(need('GITHUB_RUN_ATTEMPT', DIGITS_RE)),
    run_number: Number(need('GITHUB_RUN_NUMBER', DIGITS_RE)),
    event: need('GITHUB_EVENT_NAME', EVENT_RE),
    result: overall(jobs),
    jobs,
    finished_at: now.toISOString(),
    sha: need('GITHUB_SHA', SHA_RE),
    url: `https://github.com/${repo}/actions/runs/${runId}`,
  };
}

/** The new file body: this run first, then earlier runs (other attempts of this run kept), at most MAX_RUNS. */
export function merge(previous, workflow, run) {
  const prior = previous && Array.isArray(previous.runs) ? previous.runs : [];
  const kept = prior.filter((r) => r && typeof r === 'object' && !(r.run_id === run.run_id && r.run_attempt === run.run_attempt));
  const runs = [run, ...kept].slice(0, MAX_RUNS);
  return { workflow, updated_at: run.finished_at, latest: run, runs };
}

/** Problems with the checkout: only .git, README.md and status/<known workflow>.json may be there. */
export function checkTree(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir)) if (!['.git', 'README.md', 'status'].includes(f)) out.push(`unexpected file in the ci-status checkout: ${f}`);
  const s = path.join(dir, 'status');
  if (fs.existsSync(s)) for (const f of fs.readdirSync(s)) if (!WORKFLOWS.map((w) => `${w}.json`).includes(f)) out.push(`unexpected file in status/: ${f}`);
  return out;
}

export function write(dir, workflow, env, now = new Date()) {
  if (!WORKFLOWS.includes(workflow)) throw new Error(`unknown workflow: ${workflow}`);
  const problems = checkTree(dir);
  if (problems.length) throw new Error(problems.join('; '));
  const jobs = parseNeeds(env.NEEDS_JSON ?? '');
  const run = entry(env, jobs, now);
  const file = path.join(dir, 'status', `${workflow}.json`);
  let previous = null;
  if (fs.existsSync(file)) {
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { previous = null; }
  }
  fs.mkdirSync(path.join(dir, 'status'), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(merge(previous, workflow, run), null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'README.md'), README);
  return run;
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const dir = arg('--dir');
  const workflow = arg('--workflow');
  if (!dir || !workflow) {
    console.error('usage: ci-status.mjs --dir <ci-status checkout> --workflow <name>');
    return 2;
  }
  try {
    const run = write(dir, workflow, process.env);
    // Public logs: the shape only.
    console.log(`ci-status: ${workflow} run ${run.run_id} attempt ${run.run_attempt}: ${run.result}`);
    return 0;
  } catch (e) {
    console.error(`ci-status: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
