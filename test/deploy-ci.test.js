const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkCommit } = require('../scripts/check-deploy-ci');

const SHA = 'a'.repeat(40);
const checks = () => ['check (20)', 'check (22)'].map((name) => ({
  name, head_sha: SHA, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' },
}));
function mockFetch({ runs = checks(), statuses = [], state = statuses.length ? 'success' : 'pending', error, status = 200 } = {}) {
  return async (url, options) => {
    assert.equal(new URL(url).hostname, 'api.github.com');
    assert.equal(options.headers.Authorization, undefined, 'public API must not use credentials');
    assert.ok(url.includes(`/commits/${SHA}/`), 'must query exact commit');
    if (error) throw new Error(error);
    return { status, json: async () => url.includes('/check-runs?')
      ? { total_count: runs.length, check_runs: runs }
      : { sha: SHA, state, total_count: statuses.length, statuses } };
  };
}

test('CI guard allows all green checks and no legacy statuses', async () => {
  assert.match(await checkCommit(SHA, { fetchImpl: mockFetch() }), /CI passed/);
  assert.match(await checkCommit(SHA, { fetchImpl: mockFetch({ statuses: [{ state: 'success' }] }) }), /1 commit statuses/);
});

test('CI guard rejects every incomplete or non-success check conclusion', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'neutral', 'action_required', 'stale', null]) {
    const runs = checks(); runs[1].conclusion = conclusion;
    await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch({ runs }) }), /check \(22\)/);
  }
  for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
    const runs = checks(); runs[0].status = status;
    await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch({ runs }) }), /check \(20\)/);
  }
});

test('CI guard rejects absent, mismatched or malformed results and failing legacy statuses', async () => {
  await assert.rejects(checkCommit('main'), /full 40-character/);
  await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch({ runs: [] }) }), /No check runs/);
  await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch({ runs: checks().slice(0, 1) }) }), /check \(22\)/);
  const mismatched = checks(); mismatched[0].head_sha = 'b'.repeat(40);
  await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch({ runs: mismatched }) }), /must be completed\/success/);
  const spoofed = checks(); spoofed[0].app.slug = 'another-app';
  await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch({ runs: spoofed }) }), /Required GitHub Actions/);
  await assert.rejects(checkCommit(SHA, { fetchImpl: async () => ({ status: 200, json: async () => ({}) }) }), /malformed/);
  await assert.rejects(checkCommit(SHA, { fetchImpl: async () => ({ status: 200, json: async () => { throw new SyntaxError('bad JSON'); } }) }), /bad JSON/);
  for (const state of ['failure', 'pending', 'error']) {
    await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch({ statuses: [{ state }], state: state === 'error' ? 'failure' : state }) }), /not all successful/);
  }
});

test('CI guard rejects HTTP errors, network failure and a bounded timeout', async (t) => {
  for (const status of [403, 404, 429, 500]) await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch({ status }) }), new RegExp(`HTTP ${status}`));
  await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch({ error: 'network unavailable' }) }), /network unavailable/);
  // Keep the event loop alive while AbortSignal.timeout (an unref'ed timer) fires.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(checkCommit(SHA, { timeoutMs: 30, fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) }), /API timeout after 30ms/);
    t.diagnostic('timeout: BLOCKED with API timeout after 30ms (production deadline: 15000ms)');
  } finally { clearInterval(keepAlive); }
});

test('CI guard checks subsequent pages and refuses a failure beyond page one', async () => {
  const runs = [...checks(), ...Array.from({ length: 99 }, (_, i) => ({ ...checks()[0], name: `extra ${i}` }))];
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const page = Number(new URL(url).searchParams.get('page'));
    return { status: 200, json: async () => ({ total_count: runs.length, check_runs: runs.slice((page - 1) * 100, page * 100) }) };
  };
  runs[100].conclusion = 'failure';
  await assert.rejects(checkCommit(SHA, { fetchImpl }), /extra 98/);
  assert.equal(calls, 2);
});

test('deploy.sh guard: green allows, failure/API error block, skip warns; rollback uses same gate', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framevr-ci-mock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Preload a fake fetch into the actual node -e invocation used by deploy.sh.
  const preload = path.join(dir, 'mock-fetch.cjs');
  fs.writeFileSync(preload, `global.fetch = async (url) => {
    if (process.env.CI_SCENARIO === 'skip') throw new Error('skip must not contact API');
    if (process.env.CI_SCENARIO === 'api-error') return { status: 503 };
    const sha = process.env.TEST_SHA;
    const runs = ['check (20)', 'check (22)'].map(name => ({ name, head_sha: sha,
      status: 'completed', conclusion: process.env.CI_SCENARIO === 'failure' ? 'failure' : 'success', app: { slug: 'github-actions' } }));
    return { status: 200, json: async () => url.includes('/check-runs?')
      ? { total_count: runs.length, check_runs: runs }
      : { sha, state: 'pending', total_count: 0, statuses: [] } };
  };`);
  const script = 'source ./deploy.sh; parse_args "$@"; CI_CHECK_SOURCE="$(cat scripts/check-deploy-ci.js)"; printf "mode=%s target=%s\\n" "$MODE" "$TARGET"; check_ci "$TEST_SHA"; printf "ALLOW\\n"';
  const run = (scenario, args = []) => spawnSync('bash', ['-c', script, 'guard-test', ...args], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 5000,
    env: { ...process.env, TEST_SHA: SHA, CI_SCENARIO: scenario, NODE_OPTIONS: `--require "${preload.replace(/\\/g, '/')}"` },
  });
  for (const scenario of ['green', 'failure', 'api-error', 'skip']) {
    const result = run(scenario, scenario === 'skip' ? ['--skip-ci-check'] : []);
    assert.ifError(result.error);
    assert.equal(result.status, ['green', 'skip'].includes(scenario) ? 0 : 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, scenario === 'skip' ? /WARNING: --skip-ci-check/ : scenario === 'green' ? /CI passed/ : /CI check BLOCKED deployment/);
    t.diagnostic(`${scenario}: exit=${result.status}\n${result.stdout}${result.stderr}`);
  }
  const rollback = run('failure', ['--rollback', SHA]);
  assert.equal(rollback.status, 1);
  assert.match(rollback.stdout, new RegExp(`mode=rollback target=${SHA}`));
  assert.match(rollback.stderr, /BLOCKED/);
  for (const args of [['--skip-ci-check', '--rollback', SHA], ['--rollback', SHA, '--skip-ci-check']]) {
    const result = run('skip', args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /WARNING/);
  }
  for (const args of [['--typo'], ['--rollback', 'bad;command']]) assert.equal(run('green', args).status, 1);
});
