#!/usr/bin/env node
// Workflow guard (P1β CS-1): static policy checks over .github/workflows/*.yml|*.yaml.
//
//   node workflow-guard.mjs --self-test      good/ fixtures must pass, bad/ fixtures must fail with their expected rule
//   node workflow-guard.mjs --mode=audit     report violations, always exit 0
//   node workflow-guard.mjs --mode=enforce   report violations, exit 1 if any (default when --mode is omitted)
//
// Audit hardening (H5, owner instruction 2026-10-17): triggers are an allow-list per workflow (R2); any runs-on label
// that is not GitHub-hosted counts as self-hosted (R12); no container:/services: (R13); shells bash/cmd/pwsh only
// (R14); github.event.*, github.head_ref and inputs.* reach run: only through env: (R15).
//
// Narrow exception (owner EXECUTE 2026-10-16, weekly gate 2026-10-17): market-data-sync.yml, and only that file, may run on
// two fixed daily crons (02:07 and 14:07 Dubai; its gate job decides whether the weekly update is due)
// in its own "market-data" environment and write to D1 through one fixed "wrangler d1 execute ... --file" command (R2, R4,
// R7, R9 below). Every other workflow keeps R2 and R7 unchanged: no schedule, no "d1 execute".
// Its jobs are exactly gate, dld and apply. "gate" is GitHub-hosted and credential-free; "dld", and only that job anywhere,
// runs on the owner's self-hosted UAE runner [self-hosted, ck-uae] with no secrets, no environment, no wrangler,
// read-only permissions and one output (started, set by a fixed first step before checkout); "apply" may use
// "<ref guard> && always() && <gate open>" (R4, R12).
//
// PC decoupled (owner decision 2026-12-16, "jobs done whether the PC is online or offline"): market-data-sync.yml may
// also have a job "apply-pc", the same D1 writer as apply, that needs exactly [gate, dld] and runs only when dld reached
// the PC (if exactly "<ref guard> && always() && needs.dld.outputs.started == 'true'"). With apply-pc, apply must need
// exactly gate (it never waits for the PC), the workflow must not set workflow-level concurrency (a dld waiting 24 h for
// an offline PC would hold every later run), and each job's own concurrency group is fixed: apply and apply-pc
// "market-data-sync" (the D1 writers stay serial), dld "market-data-sync-pc", snapshot "market-data-sync-snapshot";
// gate and ci-status (no D1 write) may have none. ci-status may then need every other job except dld and apply-pc.
// Without apply-pc the earlier rules stand unchanged (R4, R9, R12).
//
// Data.Dubai API key (owner EXECUTE token sync 2026-12-08, "allow this one key only" 2026-12-08): the public DLD file
// listing is blocked by data.dubai, so dld reads Data.Dubai's documented Data API with the owner's API key. The UAE job may
// reference exactly one secret, ${{ secrets.DATA_DUBAI_TOKEN }}, exactly once: as the value of env DATA_DUBAI_TOKEN (its
// only env key) on the one step whose run: is exactly "node scripts/market-sync/sync.ts dld --out market-dld.json". Any
// other secret, a second reference, or the key anywhere else in the job (job env, another step, with:, if:) still fails
// R12, and the UAE job still may not use an environment (R12); R4 does not ask for one for this key alone.
//
// Market data snapshot (owner EXECUTE 2026-11-19, "two PRs, guard first" 2026-11-20): market-data-sync.yml may also have a
// fourth job, "snapshot", the only job anywhere allowed a write permission (R5). It copies the Worker's public read-only
// /market answers to JSON files on the market-data branch, so tools that cannot reach the Worker can read them from
// raw.githubusercontent.com. Its limits (R12): permissions exactly {contents: write}; needs apply and runs only when apply
// succeeded (if exactly "<ref guard> && needs.apply.result == 'success'", or the same with "always() && " before the apply check, so it also runs when the run was cancelled by the UAE PC's 24 h queue expiry, or "always() && (needs.apply.result == 'success' || needs.apply.result == 'skipped')" so it also re-copies when the weekly gate is closed); GitHub-hosted; no secrets, environment or
// outputs; only actions/checkout (persist-credentials: false) and actions/setup-node; no npm, npx, yarn, pnpm, curl, wget
// or wrangler; every git push exactly "git push origin HEAD:refs/heads/market-data" (no force, no other ref); and the
// workflow token (github.token) only in the env of the step that runs that push.
//
// Uptime monitor (audit item 31, Coordinator 2026-10-18): uptime.yml may run on one fixed cron (every 30 minutes) plus
// workflow_dispatch, on GitHub-hosted runners only, and must not reference secrets or use an environment (R2, R3, R12).
//
// Staging site (PR 2b item 2, audit M5): deploy-staging.yml deploys the separate Worker ck-site-staging. It is a deploy
// workflow (R1: workflow_dispatch only; R4: "production" environment and the ref guard, like every secret-bearing job;
// R9 group staging-ck-site-staging). R16 keeps it non-indexable and on its own target: PUBLIC_INDEXABLE is 'false'
// wherever it is set and on every job that builds the site, GOLIVE_OVERRIDES never appears, and every wrangler command
// uses --config wrangler.staging.jsonc and names no Worker other than ck-site-staging.
//
// Readiness check (PR 2c item 6, gap G08, Coordinator briefs 2026-10-25 and 2026-10-26): readiness.yml may run on one
// fixed daily cron (05:23 UTC) plus workflow_dispatch, GitHub-hosted only, with the ref guard like every secret-bearing
// job (R2, R4, R12). It runs unattended, so it uses the "market-data" environment (no required reviewer) and that
// environment's D1-only token: R4 and R17 require environment market-data for it, and R17 allows only the secrets
// CF_D1_TOKEN and CLOUDFLARE_ACCOUNT_ID. market-data stays closed to every other workflow (R4: production for them).
// R17 also keeps it read-only and quiet: its one job is "check"; a d1 command in a run: step
// must be exactly one "npx --no-install wrangler d1 execute ck-leads --remote --json --command SELECT ..." with no write
// keyword (the checks themselves live in .github/scripts/readiness.mjs, whose test asserts every statement is a SELECT);
// wrangler is otherwise allowed only as --version; no step summary and no artifact upload (public logs).
//
// Live site (owner decision 2026-11-05, "refuse unticked"): ck-site-web serves www.sharjeelhashmat.com, so deploy-site.yml
// must refuse a run whose "public" input is not true before anything is built (R18). The refusal is a step with no if: and
// no continue-on-error that takes ${{ inputs.public }} through env: (R15) and runs
// `if [ "$VAR" != "true" ]; then ... exit <non-zero> ... fi`; in every job that builds the site it comes before the first
// build step, and at least one job has it.
//
// CI status (owner EXECUTE "Housekeeping route X" 2026-12-15): the Housekeeping task cannot read the GitHub API, so each
// watched workflow (uptime, readiness, market-data-sync, deploy-site, deploy, deploy-staging, rollback; never ci.yml) may
// end with one job "ci-status" that records its run's result on the orphan branch ci-status (status/<workflow>.json,
// .github/scripts/ci-status.mjs), readable from raw.githubusercontent.com. Its limits (R5, R12): permissions exactly
// {contents: write}; continue-on-error: true (a status write never fails the run); needs every other job of the workflow
// and if exactly "<ref guard> && always()"; GitHub-hosted; no secrets, environment, outputs or services; only
// actions/checkout (persist-credentials: false); no npm, npx, yarn, pnpm, curl, wget or wrangler; node runs only
// "node $GITHUB_WORKSPACE/.github/scripts/ci-status.mjs --dir $d --workflow <this workflow>"; every git push exactly
// "git push origin HEAD:refs/heads/ci-status" (no force, no other ref, never market-data); the workflow token only in the
// env of the step that runs that push. readiness.yml and rollback.yml keep their job rules; ci-status is the one extra job
// each may have, and it needs no environment (R17).
//
// Rules (see RULES below). R0 covers scope (.github/actions/, workflow files outside .github/workflows/) and YAML
// parsing (any parse error or warning, alias explosion). Rules for deploy/deploy-site/rollback key off the file name
// stem, case-insensitive, so deploy.yaml and Deploy.yml get the same rules as deploy.yml.
//
// Fixture headers (first lines of each fixture):  "# as: <workflow file name>"  and, for bad/, "# expect: R<n>".
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument, parse, LineCounter, isMap, isSeq, isAlias, isScalar } from 'yaml';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// GUARD_ROOT: the tree to check. CI runs the base commit's copy of this script over a pull request's tree with it.
const REPO = process.env.GUARD_ROOT ? path.resolve(process.env.GUARD_ROOT) : path.resolve(HERE, '..', '..');

export const RULES = {
  R0: 'scope + YAML parse',
  R1: 'deploy/rollback triggers = {workflow_dispatch}',
  R2: 'triggers: per-workflow allow-list; ci.yml, market-data-sync.yml, uptime.yml and readiness.yml triggers',
  R3: 'secret placement',
  R4: 'production environment + ref guard',
  R5: 'permissions',
  R6: 'pinned actions/* only',
  R7: 'forbidden run commands',
  R8: 'no wrangler/npx in failure()/always() steps',
  R9: 'static deploy concurrency',
  R10: 'static working-directory',
  R11: 'rollback.yml structure',
  R12: 'runner labels; anything not GitHub-hosted is self-hosted, allowed only for market-data-sync job dld; market-data-sync jobs, and the limits of its snapshot job and of every ci-status job',
  R13: 'no container: or services: in any job',
  R14: 'shell is bash, cmd or pwsh',
  R15: 'no ${{ github.event.* / github.head_ref / inputs.* }} inside run:',
  R16: 'deploy-staging.yml: non-indexable build, ck-site-staging only',
  R17: 'readiness.yml: read-only SELECTs, no step summary, no artifact',
  R18: 'deploy-site.yml: refuse an unticked public input before the build',
};

const SECRET_RE = /\$\{\{[\s\S]*?\bsecrets\b[\s\S]*?\}\}/i;
const GUARD = "github.ref == 'refs/heads/phase2-site'";
const DEPLOY_STEMS = new Set(['deploy', 'deploy-site', 'deploy-staging', 'rollback']);
const ROLLBACK_TARGETS = { 'rollback-worker': 'ck-lead-worker', 'rollback-site': 'ck-site-web' };
const CONCURRENCY = { deploy: 'prod-ck-lead-worker', 'deploy-site': 'prod-ck-site-web', 'deploy-staging': 'staging-ck-site-staging', 'market-data-sync': 'market-data-sync' };
const ROLLBACK_CONCURRENCY = { 'rollback-worker': 'prod-ck-lead-worker', 'rollback-site': 'prod-ck-site-web' };
// Events each workflow may use (R2). Anything else, including pull_request_target, workflow_run, workflow_call,
// repository_dispatch, issue_comment, or schedule outside market-data-sync, is refused.
const EVENT_ALLOW = {
  ci: ['pull_request', 'push'],
  'market-data-sync': ['schedule', 'workflow_dispatch'],
  deploy: ['workflow_dispatch'],
  'deploy-site': ['workflow_dispatch'],
  'deploy-staging': ['workflow_dispatch'],
  rollback: ['workflow_dispatch'],
  uptime: ['schedule', 'workflow_dispatch'],
  readiness: ['schedule', 'workflow_dispatch'],
};
const DEFAULT_EVENTS = ['pull_request', 'push', 'workflow_dispatch'];
// GitHub-hosted runner labels. Any other label (a custom label, self-hosted, a larger-runner group name) counts as a
// self-hosted runner (R12).
const HOSTED_RE = /^(ubuntu-(latest|slim|\d{2}\.\d{2})(-arm)?|windows-(latest|\d{4}|11-arm)|macos-(latest|\d{2})(-large|-xlarge|-intel)?)$/;
const SHELLS = ['bash', 'cmd', 'pwsh'];
// Untrusted or caller-controlled values must reach a shell through env:, never be pasted into run: text (R15).
const UNTRUSTED_IN_RUN_RE = /\$\{\{[^}]*?(\bgithub\s*\.\s*event\s*[.[]|\bgithub\s*\.\s*head_ref\b|\bgithub\s*\[|\binputs\s*[.[])/;
const ACTION_RE = /^actions\/[A-Za-z0-9._-]+@[0-9a-f]{40}$/;
const MARKET_SYNC = 'market-data-sync';
const MARKET_SYNC_CRONS = ['7 22 * * *', '7 10 * * *'];
const MARKET_SYNC_ENV = 'market-data';
const UPTIME = 'uptime';
const UPTIME_CRONS = ['*/30 * * * *'];
const READINESS = 'readiness';
const READINESS_CRONS = ['23 5 * * *'];
const READINESS_JOB = 'check';
const READINESS_ENV = MARKET_SYNC_ENV;
const READINESS_SECRETS = ['CF_D1_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'];
const READINESS_D1_RE = /^npx --no-install wrangler d1 execute ck-leads --remote --json --command SELECT\s[^;&|]*$/i;
const WRITE_SQL_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|PRAGMA|VACUUM)\b/i;
// CI status job (see the header): the workflows that may have it, its id, its push and its one node command.
const CI_STATUS_JOB = 'ci-status';
const CI_STATUS_STEMS = new Set(['uptime', 'readiness', 'market-data-sync', 'deploy-site', 'deploy', 'deploy-staging', 'rollback']);
const CI_STATUS_PUSH = 'git push origin HEAD:refs/heads/ci-status';
const CI_STATUS_ACTIONS_RE = /^actions\/checkout@[0-9a-f]{40}$/;
const ciStatusNode = (stem) => `node $GITHUB_WORKSPACE/.github/scripts/ci-status.mjs --dir $d --workflow ${stem}`;
const STAGING = 'deploy-staging';
const STAGING_CONFIG = 'wrangler.staging.jsonc';
const STAGING_WORKER = 'ck-site-staging';
const BUILD_RE = /\b(npm run build|astro build)\b/;
const INDEXABLE_SET_RE = /\bPUBLIC_INDEXABLE\s*=(?!\s*false(\s|$))/;
const isFalse = (v) => v === 'false' || v === false;
const PUBLIC_INPUT_RE = /^\$\{\{\s*inputs\.public\s*\}\}$/;

/** R18: a step that fails the job when the public input is not true. */
function isPublicRefusal(step) {
  if (!isObj(step) || typeof step.run !== 'string' || 'if' in step || 'continue-on-error' in step) return false;
  const vars = isObj(step.env) ? Object.keys(step.env).filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && PUBLIC_INPUT_RE.test(String(step.env[k]).trim())) : [];
  return vars.some((v) => new RegExp(`(^|\\n)\\s*if \\[ "\\$(${v}|\\{${v}\\})" != "?true"? \\]; then\\n[\\s\\S]*?^\\s*exit [1-9][0-9]*\\s*$[\\s\\S]*?^\\s*fi\\b`, 'm').test(step.run));
}
const MARKET_SYNC_D1 = 'npx --no-install wrangler d1 execute ck-leads --remote --file market-sync.sql';
const MARKET_SYNC_VERSION_RE = /(^|[\s(=])npx --no-install wrangler --version$/;
const WRANGLER_CMD_RE = /(^|[^\w.\-])wrangler(?=\s|$|[;&|)<>])/i;
const GATE_JOB = 'gate';
const UAE_JOB = 'dld';
const UAE_LABELS = ['self-hosted', 'ck-uae'];
const APPLY_JOB = 'apply';
const APPLY_PC_JOB = 'apply-pc';
const APPLY_PC_IF = "always() && needs.dld.outputs.started == 'true'";
// Job-level concurrency groups when market-data-sync has apply-pc (no workflow-level concurrency then). null: none allowed
// to be required (the job may omit concurrency).
const SYNC_DECOUPLED_GROUPS = { gate: null, dld: 'market-data-sync-pc', apply: 'market-data-sync', 'apply-pc': 'market-data-sync', snapshot: 'market-data-sync-snapshot', 'ci-status': null };
const SNAPSHOT_JOB = 'snapshot';
const SNAPSHOT_IF = "needs.apply.result == 'success'";
// Also allowed: the same with always(), so the snapshot follows a successful apply in a run that GitHub marked cancelled
// because the UAE PC's dld job expired after 24 h in the queue (owner decision 2026-12-14).
const SNAPSHOT_IF_ALWAYS = "always() && needs.apply.result == 'success'";
// Also allowed (owner decision 2026-12-15): after a skipped apply too (the weekly gate closed), so every scheduled run
// re-copies the Worker's public answers when the market-data copy is behind; snapshot.ts commits only on change.
const SNAPSHOT_IF_OR_SKIPPED = "always() && (needs.apply.result == 'success' || needs.apply.result == 'skipped')";
const SNAPSHOT_PUSH = 'git push origin HEAD:refs/heads/market-data';
const SNAPSHOT_ACTIONS_RE = /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/;
const SNAPSHOT_TOOLS_RE = /(^|[^\w.-])(npm|npx|yarn|pnpm|corepack|curl|wget|wrangler)(?=\s|$|[;&|)<>])/i;
const TOKEN_RE = /\bgithub\s*\.\s*token\b|\bGITHUB_TOKEN\b/;
const GATE_OPEN = "needs.gate.outputs.run == 'true'";
// Also allowed for the UAE job (owner decision 2026-12-15): the gate's pc output too, so the PC job is not queued
// while Data.Dubai refuses the API key for its used-up quota (gate.ts decidePc); apply then uses the backup at once.
const PC_OPEN = "needs.gate.outputs.pc == 'true'";
// dld's only output: a first step, before checkout, that marks the job reached the UAE PC (apply tells "PC offline" from
// "started and failed" with it). Pinned so the PC cannot hand apply anything else through job outputs.
const UAE_MARKER = { id: 'started', 'working-directory': '.', run: 'echo started=true>>"%GITHUB_OUTPUT%"' };
const UAE_OUTPUTS = { started: '${{ steps.started.outputs.started }}' };
// The one secret the UAE job may hold (see the header): its env name, its exact value and the one step it may reach.
const UAE_KEY_ENV = 'DATA_DUBAI_TOKEN';
const UAE_KEY_VALUE = '${{ secrets.DATA_DUBAI_TOKEN }}';
const UAE_KEY_RUN = 'node scripts/market-sync/sync.ts dld --out market-dld.json';

/**
 * The UAE job without its one allowed key reference, or null when the key is placed anywhere but the allowed spot. A step
 * qualifies only when its env is exactly {DATA_DUBAI_TOKEN: <the secret>} and its run is exactly UAE_KEY_RUN; at most
 * one step may qualify. The caller then requires that nothing in what is left references a secret.
 */
function uaeJobWithoutKey(job) {
  if (!isObj(job) || !Array.isArray(job.steps)) return job;
  const hits = job.steps.map((st, i) => (isObj(st) && isObj(st.env) && same(Object.keys(st.env), [UAE_KEY_ENV]) && String(st.env[UAE_KEY_ENV]).trim() === UAE_KEY_VALUE && st.run === UAE_KEY_RUN ? i : -1)).filter((i) => i >= 0);
  if (hits.length > 1) return null;
  if (!hits.length) return job;
  const steps = job.steps.map((st, i) => {
    if (i !== hits[0]) return st;
    const { env: _env, ...rest } = st;
    return rest;
  });
  return { ...job, steps };
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const stemOf = (name) => name.replace(/\.ya?ml$/i, '').toLowerCase();
const collapse = (s) => String(s).replace(/\s+/g, ' ').trim();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function containsSecret(x) {
  if (typeof x === 'string') return SECRET_RE.test(x);
  if (Array.isArray(x)) return x.some(containsSecret);
  if (isObj(x)) return Object.entries(x).some(([k, v]) => SECRET_RE.test(k) || containsSecret(v));
  return false;
}

// Unwraps an optional single ${{ }} wrapper. Returns null when the text mixes literal text and expressions.
function unwrapExpr(s) {
  const t = String(s).trim();
  const m = t.match(/^\$\{\{([\s\S]*)\}\}$/);
  const inner = m ? m[1] : t;
  if (inner.includes('${{') || (m && inner.includes('}}'))) return null;
  return collapse(inner);
}

// Run text normalisation: join backslash-newline, drop quotes/backticks and stray backslashes, collapse whitespace.
// `commands` splits on newlines, ;, &&, || and | before collapsing, for per-command checks.
function prepRun(raw) {
  const joined = String(raw).replace(/\\\r?\n/g, '').replace(/['"`]/g, '').replace(/\\/g, '');
  return {
    flat: collapse(joined),
    commands: joined.split(/\r?\n|;|&&|\|\||\|/).map(collapse).filter(Boolean),
  };
}

function eventsOf(on) {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.map(String);
  if (isObj(on)) return Object.keys(on);
  return [];
}

// YAML node lookup for line numbers: walks maps/seqs, resolving aliases; falls back to the deepest node found.
function lineOf(doc, lc, p) {
  let node = doc.contents;
  let best = node;
  for (const k of p) {
    if (isAlias(node)) node = node.resolve(doc);
    if (isMap(node)) {
      const pair = node.items.find((it) => String(isScalar(it.key) ? it.key.value : it.key) === String(k));
      if (!pair) break;
      best = pair.key?.range ? pair.key : pair.value ?? best;
      node = pair.value;
    } else if (isSeq(node) && typeof k === 'number' && node.items[k]) {
      node = node.items[k];
      best = node;
    } else break;
    if (!node) break;
  }
  return best?.range ? lc.linePos(best.range[0]).line : null;
}

function checkConcurrency(c, expected) {
  if (c === undefined) return 'concurrency missing';
  if (!isObj(c)) return 'concurrency must be a mapping with group and cancel-in-progress: false';
  const extra = Object.keys(c).filter((k) => k !== 'group' && k !== 'cancel-in-progress');
  if (extra.length) return `unexpected concurrency key(s): ${extra.join(', ')}`;
  if (typeof c.group !== 'string' || c.group.includes('${{')) return 'concurrency group must be a static string';
  if (c.group !== expected) return `concurrency group must be "${expected}" (found "${c.group}")`;
  if (c['cancel-in-progress'] !== false) return 'cancel-in-progress must be false';
  return null;
}

/** R12: the limits of a ci-status job (see the header). `otherJobs` are the workflow's other job ids. */
function checkCiStatusJob(stem, job, otherJobs, bad, altJobs = null) {
  if (containsSecret(job)) bad('the ci-status job must not reference secrets');
  if ('environment' in job) bad('the ci-status job must not use an environment', 'environment');
  if ('outputs' in job) bad('the ci-status job must not have outputs', 'outputs');
  if (job['continue-on-error'] !== true) bad('the ci-status job must set continue-on-error: true', 'continue-on-error');
  const needs = typeof job.needs === 'string' ? [job.needs] : Array.isArray(job.needs) ? [...job.needs].map(String) : [];
  const okNeeds = same(needs.sort(), [...otherJobs].sort()) || (altJobs !== null && same(needs.sort(), [...altJobs].sort()));
  if (!okNeeds) bad(`the ci-status job must need exactly every other job: ${[...otherJobs].sort().join(', ')}${altJobs ? ` (or ${[...altJobs].sort().join(', ')})` : ''}`, 'needs');
  if (typeof job.if !== 'string' || unwrapExpr(job.if) !== `${GUARD} && always()`) bad(`the ci-status job if must be exactly: ${GUARD} && always()`, 'if');
  if (TOKEN_RE.test(JSON.stringify(job.env ?? {})) || TOKEN_RE.test(JSON.stringify(job.defaults ?? {}))) bad('the workflow token may appear only in the env of the push step', 'env');
  const steps = Array.isArray(job.steps) ? job.steps : [];
  steps.forEach((step, i) => {
    if (!isObj(step)) return;
    if ('uses' in step) {
      if (!CI_STATUS_ACTIONS_RE.test(String(step.uses))) bad(`the ci-status job may use only actions/checkout: ${step.uses}`, 'steps', i, 'uses');
      else if (step.with?.['persist-credentials'] !== false) bad('the ci-status job must check out with persist-credentials: false', 'steps', i, 'with');
    }
    const commands = step.run === undefined ? [] : prepRun(step.run).commands;
    for (const c of commands) {
      if (SNAPSHOT_TOOLS_RE.test(c)) bad(`the ci-status job must not run package managers, downloaders or wrangler: "${c}"`, 'steps', i, 'run');
      if (/(^|[^\w.-])git\b.*\bpush\b/.test(c) && c !== CI_STATUS_PUSH) bad(`every git push must be exactly "${CI_STATUS_PUSH}": "${c}"`, 'steps', i, 'run');
      if (/(^|[^\w.-])node(?=\s|$)/.test(c) && c !== ciStatusNode(stem)) bad(`node may run only as "${ciStatusNode(stem)}": "${c}"`, 'steps', i, 'run');
    }
    const pushStep = commands.includes(CI_STATUS_PUSH);
    const { env, ...rest } = step;
    if (TOKEN_RE.test(JSON.stringify(rest)) || (!pushStep && TOKEN_RE.test(JSON.stringify(env ?? {})))) bad('the workflow token may appear only in the env of the push step', 'steps', i);
  });
}

/** R12: the limits of market-data-sync's snapshot job (see the header). `bad(message, ...path)` records a violation. */
function checkSnapshotJob(job, bad) {
  if (containsSecret(job)) bad('the snapshot job must not reference secrets');
  if ('environment' in job) bad('the snapshot job must not use an environment', 'environment');
  if ('outputs' in job) bad('the snapshot job must not have outputs', 'outputs');
  if (!same(job.needs, APPLY_JOB) && !same(job.needs, [APPLY_JOB])) bad(`the snapshot job must need exactly ${APPLY_JOB}`, 'needs');
  const snapIfs = [`${GUARD} && ${SNAPSHOT_IF}`, `${GUARD} && ${SNAPSHOT_IF_ALWAYS}`, `${GUARD} && ${SNAPSHOT_IF_OR_SKIPPED}`];
  if (typeof job.if !== 'string' || !snapIfs.includes(unwrapExpr(job.if))) bad(`the snapshot job if must be exactly one of: ${snapIfs.join(' | ')}`, 'if');
  if (TOKEN_RE.test(JSON.stringify(job.env ?? {})) || TOKEN_RE.test(JSON.stringify(job.defaults ?? {}))) bad('the workflow token may appear only in the env of the push step', 'env');
  const steps = Array.isArray(job.steps) ? job.steps : [];
  steps.forEach((step, i) => {
    if (!isObj(step)) return;
    if ('uses' in step) {
      if (!SNAPSHOT_ACTIONS_RE.test(String(step.uses))) bad(`the snapshot job may use only actions/checkout and actions/setup-node: ${step.uses}`, 'steps', i, 'uses');
      if (/^actions\/checkout@/.test(String(step.uses)) && step.with?.['persist-credentials'] !== false) bad('the snapshot job must check out with persist-credentials: false', 'steps', i, 'with');
    }
    const commands = step.run === undefined ? [] : prepRun(step.run).commands;
    for (const c of commands) {
      if (SNAPSHOT_TOOLS_RE.test(c)) bad(`the snapshot job must not run package managers, downloaders or wrangler: "${c}"`, 'steps', i, 'run');
      if (/(^|[^\w.-])git\b.*\bpush\b/.test(c) && c !== SNAPSHOT_PUSH) bad(`every git push must be exactly "${SNAPSHOT_PUSH}": "${c}"`, 'steps', i, 'run');
    }
    const pushStep = commands.includes(SNAPSHOT_PUSH);
    const { env, ...rest } = step;
    if (TOKEN_RE.test(JSON.stringify(rest)) || (!pushStep && TOKEN_RE.test(JSON.stringify(env ?? {})))) bad('the workflow token may appear only in the env of the push step', 'steps', i);
  });
}

export function analyse(fileName, src) {
  const out = [];
  const stem = stemOf(fileName);
  const lc = new LineCounter();
  const doc = parseDocument(src, { uniqueKeys: true, merge: true, prettyErrors: true, lineCounter: lc });
  const add = (rule, job, message, p) =>
    out.push({ workflow: fileName, job: job ?? '-', rule, message, line: p ? lineOf(doc, lc, p) : null });
  for (const [kind, list] of [['error', doc.errors], ['warning', doc.warnings]]) {
    for (const e of list) {
      out.push({ workflow: fileName, job: '-', rule: 'R0', message: `YAML ${kind} ${e.code}: ${e.message.split('\n')[0]}`, line: e.linePos?.[0]?.line ?? null });
    }
  }
  if (out.length) return out;
  let wf;
  try {
    wf = doc.toJS({ maxAliasCount: 50 });
  } catch (e) {
    add('R0', null, `YAML could not be resolved: ${e.message}`);
    return out;
  }
  if (!isObj(wf)) {
    add('R0', null, 'workflow is not a mapping');
    return out;
  }
  const jobs = isObj(wf.jobs) ? wf.jobs : null;
  // market-data-sync with apply-pc: the PC is decoupled (see the header), so per-job concurrency groups apply.
  const syncDecoupled = stem === MARKET_SYNC && jobs !== null && APPLY_PC_JOB in jobs;
  if (!jobs) add('R0', null, 'jobs must be a mapping', ['jobs']);

  // Trigger key: "on", or a boolean-true key (YAML 1.1 reading of `on`).
  const trigKeys = Object.keys(wf).filter((k) => k === 'on' || k === 'true');
  const trigKey = trigKeys[0];
  const on = trigKey !== undefined ? wf[trigKey] : undefined;
  const events = eventsOf(on);
  if (trigKeys.length !== 1) add('R2', null, `expected exactly one trigger key, found ${trigKeys.length}`);

  // R1
  if (DEPLOY_STEMS.has(stem) && !same([...new Set(events)].sort(), ['workflow_dispatch'])) {
    add('R1', null, `triggers must be exactly {workflow_dispatch}; found {${events.join(', ')}}`, [trigKey]);
  }
  // R2: events are an allow-list per workflow.
  const allowed = EVENT_ALLOW[stem] ?? DEFAULT_EVENTS;
  for (const e of events) {
    if (!allowed.includes(e)) add('R2', null, `trigger ${e} is not allowed in ${fileName} (allowed: ${allowed.join(', ')})`, [trigKey, e]);
  }
  if (stem === MARKET_SYNC) {
    if (!same([...new Set(events)].sort(), ['schedule', 'workflow_dispatch'])) {
      add('R2', null, `market-data-sync triggers must be exactly {schedule, workflow_dispatch}; found {${events.join(', ')}}`, [trigKey]);
    }
    if (!isObj(on) || !same(on.schedule, MARKET_SYNC_CRONS.map((cron) => ({ cron })))) {
      add('R2', null, `market-data-sync schedule must be exactly ${MARKET_SYNC_CRONS.map((c) => `[cron: '${c}']`).join(', ')}`, [trigKey, 'schedule']);
    }
    const wd = isObj(on) ? on.workflow_dispatch : undefined;
    if (!(wd === null || wd === undefined || (isObj(wd) && !Object.keys(wd).length))) {
      add('R2', null, 'market-data-sync workflow_dispatch must have no inputs', [trigKey, 'workflow_dispatch']);
    }
  }
  if (stem === UPTIME) {
    if (!same([...new Set(events)].sort(), ['schedule', 'workflow_dispatch'])) {
      add('R2', null, `uptime triggers must be exactly {schedule, workflow_dispatch}; found {${events.join(', ')}}`, [trigKey]);
    }
    if (!isObj(on) || !same(on.schedule, UPTIME_CRONS.map((cron) => ({ cron })))) {
      add('R2', null, `uptime schedule must be exactly ${UPTIME_CRONS.map((c) => `[cron: '${c}']`).join(', ')}`, [trigKey, 'schedule']);
    }
    const wd = isObj(on) ? on.workflow_dispatch : undefined;
    if (!(wd === null || wd === undefined || (isObj(wd) && !Object.keys(wd).length))) {
      add('R2', null, 'uptime workflow_dispatch must have no inputs', [trigKey, 'workflow_dispatch']);
    }
  }
  if (stem === READINESS) {
    if (!same([...new Set(events)].sort(), ['schedule', 'workflow_dispatch'])) {
      add('R2', null, `readiness triggers must be exactly {schedule, workflow_dispatch}; found {${events.join(', ')}}`, [trigKey]);
    }
    if (!isObj(on) || !same(on.schedule, READINESS_CRONS.map((cron) => ({ cron })))) {
      add('R2', null, `readiness schedule must be exactly ${READINESS_CRONS.map((c) => `[cron: '${c}']`).join(', ')}`, [trigKey, 'schedule']);
    }
    const wd = isObj(on) ? on.workflow_dispatch : undefined;
    if (!(wd === null || wd === undefined || (isObj(wd) && !Object.keys(wd).length))) {
      add('R2', null, 'readiness workflow_dispatch must have no inputs', [trigKey, 'workflow_dispatch']);
    }
  }
  if (stem === 'ci') {
    if (!same([...new Set(events)].sort(), ['pull_request', 'push'])) {
      add('R2', null, `ci triggers must be exactly {pull_request, push}; found {${events.join(', ')}}`, [trigKey]);
    }
    if (isObj(on)) {
      const pr = on.pull_request;
      if (!(pr === null || pr === undefined || (isObj(pr) && !Object.keys(pr).length))) {
        add('R2', null, 'ci pull_request must have no filters', [trigKey, 'pull_request']);
      }
      if ('push' in on && !same(on.push, { branches: ['phase2-site'] })) {
        add('R2', null, 'ci push must be exactly branches: [phase2-site]', [trigKey, 'push']);
      }
    }
  }

  // R3 (workflow level): no secret reference anywhere outside jobs (covers env and defaults).
  for (const k of Object.keys(wf)) {
    if (k !== 'jobs' && containsSecret(wf[k])) add('R3', null, `workflow-level "${k}" references secrets`, [k]);
  }
  // R16 (workflow level): staging is never indexable and never takes go-live overrides.
  if (stem === STAGING) {
    if (isObj(wf.env) && 'PUBLIC_INDEXABLE' in wf.env && !isFalse(wf.env.PUBLIC_INDEXABLE)) add('R16', null, `env.PUBLIC_INDEXABLE must be 'false' (found ${JSON.stringify(wf.env.PUBLIC_INDEXABLE)})`, ['env', 'PUBLIC_INDEXABLE']);
    if (/GOLIVE_OVERRIDES/.test(JSON.stringify(wf))) add('R16', null, 'GOLIVE_OVERRIDES is forbidden in deploy-staging.yml');
  }
  // R5 (workflow level)
  if (!same(wf.permissions, { contents: 'read' })) {
    add('R5', null, `top-level permissions must be {contents: read}; found ${JSON.stringify(wf.permissions ?? null)}`, ['permissions']);
  }
  // R14 (workflow level)
  const wfShell = wf.defaults?.run?.shell;
  if (wfShell !== undefined && !SHELLS.includes(wfShell)) add('R14', null, `defaults.run.shell must be one of ${SHELLS.join(', ')} (found ${JSON.stringify(wfShell)})`, ['defaults', 'run', 'shell']);
  // R10 (workflow level)
  const wfWd = wf.defaults?.run?.['working-directory'];
  if (wfWd !== undefined && (typeof wfWd !== 'string' || wfWd.includes('${{'))) {
    add('R10', null, 'defaults.run.working-directory must be a plain string', ['defaults', 'run', 'working-directory']);
  }
  // R9 (workflow level)
  if (stem in CONCURRENCY && wf.concurrency !== undefined) {
    const err = checkConcurrency(wf.concurrency, CONCURRENCY[stem]);
    if (err) add('R9', null, err, ['concurrency']);
  }
  if (stem === 'rollback' && wf.concurrency !== undefined) {
    add('R9', null, 'workflow-level concurrency is forbidden in rollback.yml', ['concurrency']);
  }

  for (const [id, job] of Object.entries(jobs ?? {})) {
    const J = (...p) => ['jobs', id, ...p];
    if (!isObj(job)) {
      add('R0', id, 'job must be a mapping', J());
      continue;
    }
    // R3 (job level)
    if ('uses' in job) add('R3', id, `job-level uses (reusable workflow) is forbidden: ${job.uses}`, J('uses'));
    if ('secrets' in job) add('R3', id, `job-level secrets is forbidden: ${JSON.stringify(job.secrets)}`, J('secrets'));
    // R6 (job level)
    if ('uses' in job && !ACTION_RE.test(String(job.uses))) add('R6', id, `uses not allowed: ${job.uses}`, J('uses'));
    // R3 (uptime): a public check needs no credentials at all.
    if (stem === UPTIME && containsSecret(job)) add('R3', id, 'uptime.yml must not reference secrets', J());
    if (stem === UPTIME && 'environment' in job) add('R3', id, 'uptime.yml must not use an environment', J('environment'));

    // R4 (the UAE job's one allowed key alone does not make it a secret-bearing job; R12 checks where that key sits)
    const isUaeJob = stem === MARKET_SYNC && id === UAE_JOB;
    const uaeRest = isUaeJob ? uaeJobWithoutKey(job) : job;
    const hasSecret = uaeRest === null || containsSecret(uaeRest);
    if (hasSecret || 'environment' in job) {
      const env = job.environment;
      const envName = typeof env === 'string' ? env : isObj(env) && Object.keys(env).every((k) => k === 'name' || k === 'url') ? env.name : undefined;
      const wantEnv = stem === MARKET_SYNC ? MARKET_SYNC_ENV : stem === READINESS ? READINESS_ENV : 'production';
      if (envName !== wantEnv) {
        add('R4', id, `${hasSecret ? 'job references secrets; ' : ''}environment must be ${wantEnv} (found ${JSON.stringify(env ?? null)})`, J(env === undefined ? '' : 'environment').filter(Boolean));
      }
      const cond = typeof job.if === 'string' ? unwrapExpr(job.if) : null;
      if (stem === 'rollback' && id in ROLLBACK_TARGETS) {
        const want = `${GUARD} && inputs.target == '${ROLLBACK_TARGETS[id]}'`;
        if (cond !== want) add('R4', id, `if must be exactly: ${want} (found ${JSON.stringify(job.if ?? null)})`, J('if'));
      } else if (stem === MARKET_SYNC && id === APPLY_PC_JOB) {
        // Runs only when dld reached the PC, whatever dld's result (it has continue-on-error).
        const want = `${GUARD} && ${APPLY_PC_IF}`;
        if (cond !== want) add('R4', id, `if must be exactly: ${want} (found ${JSON.stringify(job.if ?? null)})`, J('if'));
      } else if (stem === MARKET_SYNC && id === APPLY_JOB) {
        // The one always(): apply must run when the UAE job failed or never ran, to record that and update ADREC.
        const want = `${GUARD} && always() && ${GATE_OPEN}`;
        if (cond !== want) add('R4', id, `if must be exactly: ${want} (found ${JSON.stringify(job.if ?? null)})`, J('if'));
      } else {
        const problems = [];
        if (cond === null) problems.push(job.if === undefined ? 'missing if' : 'if is not a single expression');
        else {
          if (!cond.startsWith(GUARD)) problems.push(`must start with ${GUARD}`);
          else {
            const rest = cond.slice(GUARD.length).trim();
            if (rest && !rest.startsWith('&&')) problems.push('guard may only be followed by && clauses');
          }
          if (cond.includes('||')) problems.push('|| is forbidden');
          if (/!\s*\(|!\s*github\.ref/.test(cond)) problems.push('negation of the guard is forbidden');
          if (/\balways\s*\(/i.test(cond)) problems.push('always() is forbidden');
        }
        if (problems.length) add('R4', id, `${hasSecret ? 'secret-bearing job' : 'environment job'} if: ${problems.join('; ')} (found ${JSON.stringify(job.if ?? null)})`, J('if'));
      }
    }

    // R17 (job level): the unattended environment and its D1-only token, nothing else.
    const ciStatusJob = CI_STATUS_STEMS.has(stem) && id === CI_STATUS_JOB;
    if (stem === READINESS && !ciStatusJob) {
      if (job.environment !== READINESS_ENV) add('R17', id, `readiness must use environment ${READINESS_ENV} (found ${JSON.stringify(job.environment ?? null)})`, J('environment'));
      const used = [...JSON.stringify(job).matchAll(/\bsecrets\s*\.\s*([A-Za-z0-9_]+)/g)].map((m) => m[1]);
      for (const name of new Set(used)) if (!READINESS_SECRETS.includes(name)) add('R17', id, `readiness may read only secrets ${READINESS_SECRETS.join(' and ')} (found ${name})`, J());
      if (/\bsecrets\s*\[/.test(JSON.stringify(job))) add('R17', id, 'readiness must name its secrets (no secrets[...] lookups)', J());
    }

    // R5 (job level). The one exception: market-data-sync's snapshot job, whose permissions are exactly {contents: write}.
    const snapshotJob = stem === MARKET_SYNC && id === SNAPSHOT_JOB;
    if (snapshotJob) {
      if (!same(job.permissions, { contents: 'write' })) add('R5', id, `the snapshot job permissions must be exactly {contents: write}; found ${JSON.stringify(job.permissions ?? null)}`, J('permissions'));
    } else if (ciStatusJob) {
      if (!same(job.permissions, { contents: 'write' })) add('R5', id, `the ci-status job permissions must be exactly {contents: write}; found ${JSON.stringify(job.permissions ?? null)}`, J('permissions'));
    } else if ('permissions' in job && !same(job.permissions, {}) && !same(job.permissions, { contents: 'read' })) {
      add('R5', id, `job permissions must be {} or {contents: read}; found ${JSON.stringify(job.permissions)}`, J('permissions'));
    }
    if (snapshotJob) checkSnapshotJob(job, (m, ...p) => add('R12', id, m, J(...p)));
    if (ciStatusJob) {
      const others = Object.keys(jobs ?? {}).filter((k) => k !== id);
      const alt = syncDecoupled ? others.filter((k) => k !== UAE_JOB && k !== APPLY_PC_JOB) : null;
      checkCiStatusJob(stem, job, others, (m, ...p) => add('R12', id, m, J(...p)), alt);
    }
    // R12: runner labels are static; self-hosted only for market-data-sync's UAE job, which must stay credential-free.
    const ro = job['runs-on'];
    const labels = typeof ro === 'string' ? [ro] : Array.isArray(ro) && ro.every((x) => typeof x === 'string') ? ro : null;
    if (!labels || labels.some((l) => l.includes('${{'))) add('R12', id, `runs-on must be static label(s) (found ${JSON.stringify(ro ?? null)})`, J('runs-on'));
    const selfHosted = (labels ?? []).some((l) => !HOSTED_RE.test(l));
    const uaeJob = stem === MARKET_SYNC && id === UAE_JOB;
    if (selfHosted && !uaeJob) add('R12', id, `self-hosted runners (any label that is not GitHub-hosted: ${JSON.stringify(labels)}) are allowed only for job dld in market-data-sync.yml`, J('runs-on'));
    if (uaeJob) {
      if (!same(labels, UAE_LABELS)) add('R12', id, `runs-on must be exactly [${UAE_LABELS.join(', ')}] (found ${JSON.stringify(ro ?? null)})`, J('runs-on'));
      if (uaeRest === null) add('R12', id, `the UAE job may reference ${UAE_KEY_VALUE} on one step only`, J('steps'));
      else if (containsSecret(uaeRest)) add('R12', id, `the UAE job must not reference secrets, except ${UAE_KEY_VALUE} as the only env of the step that runs exactly "${UAE_KEY_RUN}"`, J());
      if ('environment' in job) add('R12', id, 'the UAE job must not use an environment', J('environment'));
      if (!same(job.permissions, { contents: 'read' })) add('R12', id, 'the UAE job must declare permissions: {contents: read}', J('permissions'));
      const uaeIfs = [`${GUARD} && ${GATE_OPEN}`, `${GUARD} && ${GATE_OPEN} && ${PC_OPEN}`];
      if (typeof job.if !== 'string' || !uaeIfs.includes(unwrapExpr(job.if))) add('R12', id, `the UAE job if must be exactly one of: ${uaeIfs.join(' | ')}`, J('if'));
      if (!same(job.outputs, UAE_OUTPUTS)) add('R12', id, `the UAE job outputs must be exactly ${JSON.stringify(UAE_OUTPUTS)}`, J('outputs'));
      if (!Array.isArray(job.steps) || !same(job.steps[0], UAE_MARKER)) add('R12', id, `the UAE job's first step must be exactly ${JSON.stringify(UAE_MARKER)}`, J('steps'));
    }
    if (stem === MARKET_SYNC && id === GATE_JOB) {
      // The gate decides on public data only: GitHub-hosted (above), no credentials, no D1, read-only.
      if (containsSecret(job)) add('R12', id, 'the gate job must not reference secrets', J());
      if ('environment' in job) add('R12', id, 'the gate job must not use an environment', J('environment'));
      if (!same(job.permissions, { contents: 'read' })) add('R12', id, 'the gate job must declare permissions: {contents: read}', J('permissions'));
      if (typeof job.if !== 'string' || unwrapExpr(job.if) !== GUARD) add('R12', id, `the gate job if must be exactly: ${GUARD}`, J('if'));
    }

    // R13: no container or service containers anywhere (images run code outside the reviewed steps).
    for (const k of ['container', 'services']) if (k in job) add('R13', id, `${k}: is forbidden`, J(k));
    // R14 (job level)
    const jobShell = job.defaults?.run?.shell;
    if (jobShell !== undefined && !SHELLS.includes(jobShell)) add('R14', id, `defaults.run.shell must be one of ${SHELLS.join(', ')} (found ${JSON.stringify(jobShell)})`, J('defaults', 'run', 'shell'));
    // R10 (job level)
    const jobWd = job.defaults?.run?.['working-directory'];
    if (jobWd !== undefined && (typeof jobWd !== 'string' || jobWd.includes('${{'))) {
      add('R10', id, 'defaults.run.working-directory must be a plain string', J('defaults', 'run', 'working-directory'));
    }
    // R9 (job level)
    if (syncDecoupled) {
      const want = SYNC_DECOUPLED_GROUPS[id];
      if (want !== null && want !== undefined) {
        const err = checkConcurrency(job.concurrency, want);
        if (err) add('R9', id, err, J('concurrency'));
      } else if (job.concurrency !== undefined) add('R9', id, `the ${id} job must not set concurrency`, J('concurrency'));
    } else if (stem in CONCURRENCY) {
      if (wf.concurrency === undefined || job.concurrency !== undefined) {
        const err = checkConcurrency(job.concurrency, CONCURRENCY[stem]);
        if (err) add('R9', id, err, J('concurrency'));
      }
    }
    if (stem === 'rollback' && id in ROLLBACK_CONCURRENCY) {
      const err = checkConcurrency(job.concurrency, ROLLBACK_CONCURRENCY[id]);
      if (err) add('R9', id, err, J('concurrency'));
    }

    const steps = job.steps === undefined ? [] : job.steps;
    if (!Array.isArray(steps)) {
      add('R0', id, 'steps must be a list', J('steps'));
      continue;
    }
    const wranglerCommands = [];
    steps.forEach((step, i) => {
      const S = (...p) => J('steps', i, ...p);
      if (!isObj(step)) {
        add('R0', id, `step ${i} must be a mapping`, S());
        return;
      }
      // R6
      if ('uses' in step && !ACTION_RE.test(String(step.uses))) add('R6', id, `uses not allowed: ${step.uses}`, S('uses'));
      // R17
      if (stem === READINESS && /^actions\/upload-artifact@/.test(String(step.uses ?? ''))) add('R17', id, 'no artifact upload in readiness.yml (public logs)', S('uses'));
      // R10
      const wd = step['working-directory'];
      if (wd !== undefined && (typeof wd !== 'string' || wd.includes('${{'))) {
        add('R10', id, 'step working-directory must be a plain string', S('working-directory'));
      }
      // R14
      if ('shell' in step && !SHELLS.includes(step.shell)) add('R14', id, `step shell must be one of ${SHELLS.join(', ')} (found ${JSON.stringify(step.shell)})`, S('shell'));
      if (step.run === undefined) return;
      const { flat, commands } = prepRun(step.run);
      const R = S('run');
      // R15
      if (UNTRUSTED_IN_RUN_RE.test(String(step.run))) add('R15', id, 'github.event.*, github.head_ref and inputs.* may reach run: only through env:', R);
      // R7
      if (stem !== 'rollback' && commands.some((c) => /\bwrangler\b.*\brollback\b/i.test(c))) add('R7', id, '"wrangler rollback" is only allowed in rollback.yml', R);
      if (stem === 'rollback' && /\bd1\b/i.test(flat)) add('R7', id, '"d1" is forbidden in rollback.yml', R);
      if (/wrangler@/i.test(flat)) add('R7', id, '"wrangler@<version>" is forbidden (use the pinned devDependency)', R);
      // npx's own --yes/-y (auto-install), i.e. among the flags before the package name; --yes passed to the tool is R7's next check.
      if (commands.some((c) => /\b(npx|npm (exec|x))(\s+-\S+)*?\s+(--yes|-y)(?=\s|=|$)/i.test(c))) add('R7', id, '"npx --yes" is forbidden', R);
      if (stem !== 'rollback' && /(^|\s)--yes(?=\s|=|$)/.test(flat)) add('R7', id, '"--yes" is only allowed in rollback.yml', R);
      if (/\b(curl|wget)\b.*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/i.test(flat)) add('R7', id, 'piping curl/wget into a shell is forbidden', R);
      if (/\bd1\s+time-travel\s+restore\b/i.test(flat)) add('R7', id, '"wrangler d1 time-travel restore" is forbidden', R);
      if (stem === MARKET_SYNC) {
        // The exception: exactly one fixed d1 command; wrangler otherwise only for --version.
        for (const c of commands) {
          if (/\bd1\s+execute\b/i.test(c) && c !== MARKET_SYNC_D1) add('R7', id, `"d1 execute" must be exactly "${MARKET_SYNC_D1}": "${c}"`, R);
          else if (WRANGLER_CMD_RE.test(c) && c !== MARKET_SYNC_D1 && !MARKET_SYNC_VERSION_RE.test(c)) {
            add('R7', id, `wrangler may only run as "${MARKET_SYNC_D1}" or "npx --no-install wrangler --version": "${c}"`, R);
          }
        }
      } else if (stem === READINESS) {
        // R17: one read-only SELECT per d1 step; wrangler otherwise only for --version.
        if (/\bd1\s+execute\b/i.test(flat) && (!READINESS_D1_RE.test(flat) || WRITE_SQL_RE.test(flat))) {
          add('R17', id, `a d1 command must be exactly one "npx --no-install wrangler d1 execute ck-leads --remote --json --command SELECT ..." with no write: "${flat}"`, R);
        }
        for (const c of commands) {
          // echo text that mentions wrangler is not an invocation.
          if (/^\{?\s*echo\b/.test(c)) continue;
          if (WRANGLER_CMD_RE.test(c) && !/\bwrangler (--version|-v)$/i.test(c) && !READINESS_D1_RE.test(flat)) add('R17', id, `wrangler may only run as --version or a read-only d1 SELECT: "${c}"`, R);
        }
        if (/GITHUB_STEP_SUMMARY/.test(String(step.run))) add('R17', id, 'no step summary in readiness.yml (public logs)', R);
      } else if (/\bd1\s+execute\b/i.test(flat)) add('R7', id, '"wrangler d1 execute" is forbidden', R);
      // R8
      if (typeof step.if === 'string' && /\b(failure|always)\s*\(/i.test(step.if) && /\b(wrangler|npx)\b/i.test(flat)) {
        add('R8', id, 'a failure()/always() step must not run wrangler or npx', S('if'));
      }
      // R11 matcher: wrangler as an invoked command word (bare, after a path, or after ; && | ( $( ), including when
      // followed directly by a redirect (wrangler>file, wrangler<file); not wrangler.toml etc.
      for (const c of commands) if (/(^|[^\w.\-])wrangler(?=\s|$|[;&|)<>])/i.test(c)) wranglerCommands.push({ c, path: R });
      if (stem === MARKET_SYNC && (id === UAE_JOB || id === GATE_JOB) && /\bwrangler\b/i.test(flat)) add('R12', id, `the ${id} job must not run wrangler`, R);
    });

    // R16 (per job)
    if (stem === STAGING) {
      const jobIdx = isObj(job.env) ? job.env.PUBLIC_INDEXABLE : undefined;
      if (isObj(job.env) && 'PUBLIC_INDEXABLE' in job.env && !isFalse(jobIdx)) add('R16', id, `env.PUBLIC_INDEXABLE must be 'false' (found ${JSON.stringify(jobIdx)})`, J('env', 'PUBLIC_INDEXABLE'));
      if (steps.some((st) => isObj(st) && BUILD_RE.test(String(st.run ?? ''))) && !isFalse(jobIdx)) add('R16', id, "a job that builds the site must set env PUBLIC_INDEXABLE: 'false'", J('env'));
      steps.forEach((st, i) => {
        if (!isObj(st)) return;
        if (isObj(st.env) && 'PUBLIC_INDEXABLE' in st.env && !isFalse(st.env.PUBLIC_INDEXABLE)) add('R16', id, `step env.PUBLIC_INDEXABLE must be 'false' (found ${JSON.stringify(st.env.PUBLIC_INDEXABLE)})`, J('steps', i, 'env'));
        if (st.run !== undefined && INDEXABLE_SET_RE.test(prepRun(st.run).flat)) add('R16', id, 'run: may set PUBLIC_INDEXABLE only to false', J('steps', i, 'run'));
      });
      for (const { c, path: p } of wranglerCommands) {
        // echo text that mentions wrangler is not an invocation.
        if (/\bwrangler (--version|-v)$/i.test(c) || /^\{?\s*echo\b/.test(c)) continue;
        const configs = [...c.matchAll(/(?:--config|-c)(?:=|\s+)(\S+)/g)].map((m) => m[1]);
        const names = [...c.matchAll(/--name(?:=|\s+)(\S+)/g)].map((m) => m[1]);
        if (!configs.length || configs.some((x) => x !== STAGING_CONFIG)) add('R16', id, `wrangler must run with --config ${STAGING_CONFIG}: "${c}"`, p);
        if (names.some((n) => n !== STAGING_WORKER)) add('R16', id, `wrangler --name must be ${STAGING_WORKER}: "${c}"`, p);
      }
    }

    // R11 (per rollback job)
    if (stem === 'rollback' && id in ROLLBACK_TARGETS) {
      const target = ROLLBACK_TARGETS[id];
      if ('needs' in job) add('R11', id, 'needs is forbidden', J('needs'));
      if (job.strategy?.matrix !== undefined) add('R11', id, 'strategy.matrix is forbidden', J('strategy'));
      const real = wranglerCommands.filter(({ c }) => !/\bwrangler (--version|-v)$/i.test(c));
      if (!real.length) add('R11', id, `no wrangler command with --name ${target}`, J('steps'));
      for (const { c, path: p } of real) {
        const names = [...c.matchAll(/--name(?:=|\s+)(\S+)/g)].map((m) => m[1]);
        if (!names.length || names.some((n) => n !== target)) add('R11', id, `wrangler --name must be ${target}: "${c}"`, p);
      }
    }
  }

  // R12 (workflow level)
  const syncJobs = Object.keys(jobs ?? {}).filter((k) => k !== CI_STATUS_JOB).sort();
  const syncSets = [[APPLY_JOB, UAE_JOB, GATE_JOB], [APPLY_JOB, UAE_JOB, GATE_JOB, SNAPSHOT_JOB], [APPLY_JOB, APPLY_PC_JOB, UAE_JOB, GATE_JOB, SNAPSHOT_JOB]];
  if (stem === MARKET_SYNC && !syncSets.some((set) => same(syncJobs, [...set].sort()))) {
    add('R12', null, `market-data-sync jobs must be exactly ${GATE_JOB}, ${UAE_JOB}, ${APPLY_JOB} (and optionally ${SNAPSHOT_JOB}, or ${SNAPSHOT_JOB} and ${APPLY_PC_JOB}); found ${Object.keys(jobs ?? {}).join(', ')}`, ['jobs']);
  }
  if (syncDecoupled) {
    // The PC never holds the rest: no workflow-level concurrency, apply needs only gate, apply-pc needs exactly gate and dld.
    if (wf.concurrency !== undefined) add('R9', null, `workflow-level concurrency is forbidden in market-data-sync.yml with ${APPLY_PC_JOB} (a dld waiting for the PC would hold every later run)`, ['concurrency']);
    const needsOf = (j) => (typeof j?.needs === 'string' ? [j.needs] : Array.isArray(j?.needs) ? [...j.needs].map(String) : []).sort();
    if (!same(needsOf(jobs[APPLY_JOB]), [GATE_JOB])) add('R12', APPLY_JOB, `with ${APPLY_PC_JOB}, the ${APPLY_JOB} job must need exactly ${GATE_JOB} (never the PC)`, ['jobs', APPLY_JOB, 'needs']);
    if (!same(needsOf(jobs[APPLY_PC_JOB]), [UAE_JOB, GATE_JOB].sort())) add('R12', APPLY_PC_JOB, `the ${APPLY_PC_JOB} job must need exactly ${GATE_JOB} and ${UAE_JOB}`, ['jobs', APPLY_PC_JOB, 'needs']);
  }

  // R17 (workflow level)
  if (stem === READINESS && !same(Object.keys(jobs ?? {}).filter((k) => k !== CI_STATUS_JOB), [READINESS_JOB])) {
    add('R17', null, `readiness jobs must be exactly ${READINESS_JOB}; found ${Object.keys(jobs ?? {}).join(', ')}`, ['jobs']);
  }

  // R18 (workflow level): the live site is never deployed noindex.
  if (stem === 'deploy-site') {
    let found = false;
    for (const [id, job] of Object.entries(jobs ?? {})) {
      const steps = isObj(job) && Array.isArray(job.steps) ? job.steps : [];
      const refusal = steps.findIndex(isPublicRefusal);
      const build = steps.findIndex((st) => isObj(st) && BUILD_RE.test(String(st.run ?? '')));
      if (refusal >= 0) found = true;
      if (build >= 0 && (refusal < 0 || refusal > build)) {
        add('R18', id, 'a job that builds the site must first refuse an unticked public input: a step with env VAR: ${{ inputs.public }} and `if [ "$VAR" != "true" ]; then ... exit 1 ... fi`, before the build step', ['jobs', id, 'steps', build]);
      }
    }
    if (!found) add('R18', null, 'deploy-site.yml must refuse an unticked public input (step with env VAR: ${{ inputs.public }} and `if [ "$VAR" != "true" ]; then ... exit 1 ... fi`)', ['jobs']);
  }

  // R11 (workflow level)
  if (stem === 'rollback') {
    const ids = Object.keys(jobs ?? {}).filter((k) => k !== CI_STATUS_JOB).sort();
    if (!same(ids, ['rollback-site', 'rollback-worker'])) add('R11', null, `jobs must be exactly rollback-worker, rollback-site; found ${ids.join(', ')}`, ['jobs']);
    const target = isObj(on) ? on.workflow_dispatch?.inputs?.target : undefined;
    if (!isObj(target) || target.type !== 'choice' || !same(target.options, ['ck-lead-worker', 'ck-site-web'])) {
      add('R11', null, 'inputs.target must be type: choice with options exactly [ck-lead-worker, ck-site-web]', [trigKey, 'workflow_dispatch', 'inputs', 'target']);
    }
  }
  return out;
}

// Scope: every workflow file is in .github/workflows/ (top level); no .github/actions/; no workflow/action YAML
// anywhere else under .github/. The guard's own fixtures and node_modules are excluded.
function scope(root) {
  const gh = path.join(root, '.github');
  const violations = [];
  const workflows = [];
  const v = (rel, message) => violations.push({ workflow: rel, job: '-', rule: 'R0', message, line: null });
  if (fs.existsSync(path.join(gh, 'actions'))) v('.github/actions/', '.github/actions/ must not exist');
  const skip = new Set([path.join(gh, 'scripts', 'node_modules'), path.join(gh, 'scripts', 'fixtures')]);
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (skip.has(abs)) continue;
      if (ent.isDirectory()) { walk(abs); continue; }
      if (!/\.ya?ml$/i.test(ent.name)) continue;
      if (path.dirname(abs) === path.join(gh, 'workflows')) { workflows.push(rel); continue; }
      if (rel.startsWith('.github/workflows/')) { v(rel, 'workflow file in a subdirectory of .github/workflows/'); continue; }
      if (/^\.github\/dependabot\.ya?ml$/.test(rel)) continue;
      let parsed;
      try { parsed = parse(fs.readFileSync(abs, 'utf8')); } catch { v(rel, 'unparseable YAML outside .github/workflows/'); continue; }
      if (isObj(parsed) && ('jobs' in parsed || 'runs' in parsed || 'on' in parsed || 'true' in parsed)) {
        v(rel, 'workflow/action file outside .github/workflows/');
      }
    }
  };
  if (fs.existsSync(gh)) walk(gh);
  return { violations, workflows: workflows.sort() };
}

function rowsFor(file, violations) {
  const stem = stemOf(path.basename(file));
  const applicable = Object.keys(RULES).filter((r) =>
    (r !== 'R1' || DEPLOY_STEMS.has(stem)) && (r !== 'R9' || stem in CONCURRENCY || stem === 'rollback') && (r !== 'R11' || stem === 'rollback') && (r !== 'R16' || stem === STAGING) && (r !== 'R17' || stem === READINESS) && (r !== 'R18' || stem === 'deploy-site'));
  const rows = [];
  for (const r of applicable) {
    const hits = violations.filter((x) => x.rule === r);
    if (!hits.length) rows.push({ workflow: file, job: '-', rule: r, result: 'PASS', line: '', message: '' });
    for (const h of hits) rows.push({ workflow: file, job: h.job, rule: r, result: 'FAIL', line: h.line ?? '', message: h.message });
  }
  return rows;
}

const esc = (s) => String(s).replace(/[\\|]/g, '\\$&').replace(/\n/g, ' ');

function scan(mode) {
  const { violations: scopeV, workflows } = scope(REPO);
  const all = [...scopeV];
  const rows = scopeV.map((x) => ({ ...x, result: 'FAIL', line: '' }));
  if (!scopeV.length) rows.push({ workflow: '.github', job: '-', rule: 'R0', result: 'PASS', line: '', message: 'scope' });
  for (const rel of workflows) {
    const vs = analyse(path.basename(rel), fs.readFileSync(path.join(REPO, rel), 'utf8')).map((x) => ({ ...x, workflow: rel }));
    all.push(...vs);
    rows.push(...rowsFor(rel, vs));
  }
  const present = new Set(workflows.map((w) => stemOf(path.basename(w))));
  for (const s of DEPLOY_STEMS) {
    if (!present.has(s)) rows.push({ workflow: `.github/workflows/${s}.yml`, job: '-', rule: '-', result: 'ABSENT', line: '', message: 'file not present; its rules apply once it exists' });
  }

  const header = ['workflow', 'job', 'rule', 'result', 'line', 'detail'];
  const cells = rows.map((r) => [r.workflow, r.job, r.rule, r.result, String(r.line), r.message]);
  const title = mode === 'audit' ? 'Workflow guard (AUDIT mode: violations are reported, the job does not fail)' : 'Workflow guard (ENFORCE mode)';
  const verdict = `${all.length} violation(s) across ${workflows.length} workflow file(s)`;
  const md = [`## ${title}`, '', `**${verdict}**`, '', `| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`,
    ...cells.map((c) => `| ${c.map(esc).join(' | ')} |`), ''].join('\n');
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');

  const report = { mode, generatedAt: new Date().toISOString(), workflows, violationCount: all.length, violations: all, rows };
  const json = JSON.stringify(report, null, 2);
  fs.writeFileSync(path.join(process.cwd(), 'workflow-guard-report.json'), json + '\n');
  console.log('\nworkflow-guard-report.json:');
  console.log(json);
  return all.length;
}

function selfTest() {
  const dir = path.join(HERE, 'fixtures');
  let ok = true;
  const lines = ['| fixture | as | expected | got | result |', '|---|---|---|---|---|'];
  for (const kind of ['good', 'bad']) {
    const files = fs.readdirSync(path.join(dir, kind)).filter((f) => /\.ya?ml$/.test(f)).sort();
    if (!files.length) { ok = false; lines.push(`| ${kind}/ | - | - | no fixtures | FAIL |`); }
    for (const f of files) {
      const src = fs.readFileSync(path.join(dir, kind, f), 'utf8');
      const as = src.match(/^# as: (\S+)/m)?.[1] ?? f;
      const expect = src.match(/^# expect: (R\d+)/m)?.[1];
      let got;
      try { got = [...new Set(analyse(as, src).map((x) => x.rule))]; } catch (e) { got = [`crash: ${e.message}`]; }
      const pass = kind === 'good' ? got.length === 0 : Boolean(expect) && got.includes(expect);
      if (!pass) ok = false;
      lines.push(`| ${kind}/${f} | ${as} | ${kind === 'good' ? 'none' : expect ?? 'MISSING # expect'} | ${got.join(', ') || 'none'} | ${pass ? 'PASS' : 'FAIL'} |`);
    }
  }
  const md = [`## Workflow guard self-test: ${ok ? 'PASS' : 'FAIL'}`, '', ...lines, ''].join('\n');
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  return ok;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) {
    try { return selfTest() ? 0 : 1; } catch (e) { console.error(`self-test error: ${e.stack}`); return 1; }
  }
  const modeArg = args.find((a) => a.startsWith('--mode='));
  const mode = modeArg ? modeArg.slice('--mode='.length) : 'enforce';
  if (mode !== 'audit' && mode !== 'enforce') {
    console.error(`unknown mode: ${mode} (use --mode=audit or --mode=enforce)`);
    return 2;
  }
  try {
    const n = scan(mode);
    return mode === 'enforce' && n ? 1 : 0;
  } catch (e) {
    console.error(`workflow-guard error: ${e.stack}`);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Workflow guard ERROR\n\n${esc(e.message)}\n`);
    return mode === 'audit' ? 0 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
