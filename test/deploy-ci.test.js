const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkCommit, recoveryHint } = require('../scripts/check-deploy-ci');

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

test('CI recovery guidance distinguishes API issues, pending CI and failed CI', async (t) => {
  const failed = checks(); failed[0].conclusion = 'failure';
  const pending = checks(); pending[0].status = 'in_progress'; pending[0].conclusion = null;
  for (const [options, reason] of [
    [{ error: 'network unavailable' }, /GitHub API／網路查詢異常.*可稍後重試/],
    [{ runs: pending }, /CI 尚未完成.*1～2 分鐘/],
    [{ runs: failed }, /CI 已有檢查未通過.*修正後再部署/],
  ]) {
    await assert.rejects(checkCommit(SHA, { fetchImpl: mockFetch(options) }), (error) => {
      const hint = recoveryHint(error, SHA);
      assert.match(hint, reason);
      assert.ok(hint.includes(`sudo ./deploy.sh --rollback ${SHA} --skip-ci-check`));
      assert.match(hint, /本機檢查與測試仍照跑/);
      assert.equal(hint.split('\n').length, 2);
      t.diagnostic(hint);
      return true;
    });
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
    }) }), (error) => {
      assert.match(error.message, /API timeout after 30ms/);
      assert.match(recoveryHint(error, SHA), /GitHub API／網路查詢異常.*可稍後重試/);
      return true;
    });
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
      status: process.env.CI_SCENARIO === 'pending' ? 'in_progress' : 'completed',
      conclusion: process.env.CI_SCENARIO === 'pending' ? null : process.env.CI_SCENARIO === 'failure' ? 'failure' : 'success', app: { slug: 'github-actions' } }));
    return { status: 200, json: async () => url.includes('/check-runs?')
      ? { total_count: runs.length, check_runs: runs }
      : { sha, state: 'pending', total_count: 0, statuses: [] } };
  };`);
  const script = 'source ./deploy.sh; parse_args "$@"; CI_CHECK_SOURCE="$(cat scripts/check-deploy-ci.js)"; printf "mode=%s target=%s\\n" "$MODE" "$TARGET"; check_ci "$TEST_SHA"; printf "ALLOW\\n"';
  const run = (scenario, args = []) => spawnSync('bash', ['-c', script, 'guard-test', ...args], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 5000,
    env: { ...process.env, TEST_SHA: SHA, CI_SCENARIO: scenario, NODE_OPTIONS: `--require "${preload.replace(/\\/g, '/')}"` },
  });
  for (const scenario of ['green', 'failure', 'api-error', 'pending', 'skip']) {
    const result = run(scenario, scenario === 'skip' ? ['--skip-ci-check'] : []);
    assert.ifError(result.error);
    assert.equal(result.status, ['green', 'skip'].includes(scenario) ? 0 : 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, scenario === 'skip' ? /WARNING: --skip-ci-check/ : scenario === 'green' ? /CI passed/ : /CI check BLOCKED deployment/);
    if (['failure', 'api-error', 'pending'].includes(scenario)) {
      assert.ok(result.stderr.includes(`sudo ./deploy.sh --rollback ${SHA} --skip-ci-check`));
      assert.match(result.stderr, /本機檢查與測試仍照跑/);
      assert.match(result.stderr, scenario === 'failure' ? /CI 已有檢查未通過/ : scenario === 'pending' ? /CI 尚未完成.*1～2 分鐘/ : /GitHub API／網路查詢異常.*可稍後重試/);
    }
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
  for (const target of [SHA.slice(0, 7), SHA.slice(0, 39), SHA + 'a', '']) {
    const result = run('green', ['--rollback', target]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /完整 40 字元 SHA/);
  }
  const recovery = spawnSync('bash', ['-c', 'source ./deploy.sh; rollback_hint "$TEST_SHA"'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, TEST_SHA: SHA },
  });
  assert.equal(recovery.status, 0, recovery.stderr);
  assert.ok(recovery.stderr.includes(`sudo ./deploy.sh --rollback ${SHA}\n`));
  assert.ok(recovery.stderr.includes(`sudo ./deploy.sh --rollback ${SHA} --skip-ci-check`));
  assert.match(recovery.stderr, /本機檢查與測試仍照跑/);
  t.diagnostic(`health failure rollback guidance:\n${recovery.stderr}`);
});

test('short deployment receipts normalize before comparison; automatic rollback accepts old short receipts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framevr-receipts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(__dirname, '..');
  const gitSha = (ref) => {
    const result = spawnSync('git', ['rev-parse', ref], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const head = gitSha('HEAD');
  const other = 'b'.repeat(40); // Synthetic receipt; no parent history is needed in Actions' shallow checkout.
  const previousFile = path.join(dir, '.previous-commit');
  fs.writeFileSync(previousFile, other + '\n');
  const run = (script) => {
    const result = spawnSync('bash', ['-c', 'source ./deploy.sh; REPO_DIR="$PWD"; APP_DIR="$TEST_RECEIPT_DIR"; ' + script], {
      cwd: root, encoding: 'utf8', env: { ...process.env, TEST_RECEIPT_DIR: dir }, timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  run('NEW_COMMIT="$(git rev-parse HEAD)"; PREV_COMMIT="${NEW_COMMIT:0:7}"; normalize_previous_commit; [[ "$PREV_COMMIT" == "$NEW_COMMIT" ]]; record_deployment');
  assert.equal(fs.readFileSync(previousFile, 'utf8').trim(), other, 'same-version deploy must preserve the actual previous version');
  assert.equal(fs.readFileSync(path.join(dir, '.deployed-commit'), 'utf8').trim(), head);
  run(`NEW_COMMIT=${other}; PREV_COMMIT="$(git rev-parse --short HEAD)"; normalize_previous_commit; record_deployment`);
  assert.equal(fs.readFileSync(previousFile, 'utf8').trim(), head, 'different-version deploy records the expanded previous SHA');
  fs.writeFileSync(previousFile, head.slice(0, 7) + '\n');
  assert.equal(run('parse_args --rollback; load_rollback_target; printf "%s" "$TARGET"'), head.slice(0, 7));
  t.diagnostic('same-version short SHA: .previous-commit preserved; different-version short SHA: expanded; automatic rollback: legacy short SHA accepted');
});
