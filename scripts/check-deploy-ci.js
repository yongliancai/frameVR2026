// Public GitHub API only: never load .env or use a token.
const REPO = 'yongliancai/frameVR2026';
const REQUIRED = ['check (20)', 'check (22)'];

function blocked(message, reason = 'api') {
  return Object.assign(new Error(message), { ciReason: reason });
}

function recoveryHint(error, sha) {
  const reason = error.ciReason === 'failed'
    ? 'CI 已有檢查未通過；請到 GitHub 查看失敗工作，修正後再部署。'
    : error.ciReason === 'pending'
      ? 'CI 尚未完成或缺少必要檢查；剛合併時 CI 約需 1～2 分鐘，請等完成後重試。'
      : 'GitHub API／網路查詢異常，無法確認 CI；可稍後重試，剛合併時 CI 約需 1～2 分鐘。';
  const target = /^[a-f0-9]{40}$/i.test(sha || '') ? sha : '<完整40字元SHA>';
  return `${reason}\n若主人決定略過遠端 CI：sudo ./deploy.sh --rollback ${target} --skip-ci-check  # 本機檢查與測試仍照跑`;
}

async function checkCommit(sha, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  if (!/^[a-f0-9]{40}$/i.test(sha || '')) throw new Error('Expected a full 40-character commit SHA');
  const signal = AbortSignal.timeout(timeoutMs);
  async function get(endpoint) {
    try {
      const response = await fetchImpl(`https://api.github.com/repos/${REPO}/commits/${sha}/${endpoint}`, {
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'framevr-deploy' },
        signal,
        redirect: 'error',
      });
      if (response.status !== 200) throw new Error(`GitHub HTTP ${response.status} (unavailable or rate limited)`);
      return await response.json();
    } catch (error) {
      throw blocked(`${endpoint}: ${signal.aborted ? `API timeout after ${timeoutMs}ms` : error.message}`);
    }
  }
  async function pages(endpoint, key) {
    const items = [];
    for (let page = 1; page <= 100; page++) {
      const data = await get(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Number.isSafeInteger(data.total_count) || data.total_count < 0 || !Array.isArray(data[key])) {
        throw blocked(`${endpoint}: malformed GitHub response`);
      }
      items.push(...data[key]);
      if (items.length === data.total_count) return { data, items };
      if (!data[key].length || items.length > data.total_count) throw blocked(`${endpoint}: incomplete or changing results; retry later`);
    }
    throw blocked(`${endpoint}: too many pages; refusing incomplete results`);
  }
  const { items: runs } = await pages('check-runs?filter=latest', 'check_runs');
  if (!runs.length) throw blocked('No check runs found for this commit', 'pending');
  for (const run of runs) {
    if (run.head_sha?.toLowerCase() !== sha.toLowerCase() || !run.name) {
      throw blocked(`Check ${run.name || '(unknown)'}: mismatched or malformed result (must be completed/success for ${sha})`);
    }
    if (run.status !== 'completed' || run.conclusion !== 'success') {
      throw blocked(`Check ${run.name}: ${run.status || 'unknown'}/${run.conclusion || 'no conclusion'} (must be completed/success for ${sha})`, run.status === 'completed' ? 'failed' : 'pending');
    }
  }
  for (const name of REQUIRED) {
    if (!runs.some((run) => run.name === name && run.app?.slug === 'github-actions')) {
      throw blocked(`Required GitHub Actions check missing: ${name}`, 'pending');
    }
  }
  const { data: combined, items: statuses } = await pages('status', 'statuses');
  if (combined.sha?.toLowerCase() !== sha.toLowerCase() || !['success', 'pending', 'failure'].includes(combined.state)) {
    throw blocked('Commit status: malformed or mismatched response');
  }
  if (!statuses.length && combined.state !== 'pending') throw blocked('Commit status: inconsistent empty results');
  // GitHub returns pending when there are zero legacy statuses; Checks above remain mandatory.
  if (statuses.length && (combined.state !== 'success' || statuses.some((status) => status.state !== 'success'))) {
    throw blocked(`Commit statuses are not all successful: ${combined.state}`, combined.state === 'pending' ? 'pending' : 'failed');
  }
  return `CI passed for ${sha}: ${runs.length} checks, ${statuses.length} commit statuses`;
}

module.exports = { checkCommit, recoveryHint };
// Also supports node -e with source captured by deploy.sh before a rollback removes this file.
if (!module.parent) {
  checkCommit(process.argv.at(-1)).then(console.log).catch((error) => {
    console.error(`CI check BLOCKED deployment: ${error.message}`);
    console.error(recoveryHint(error, process.argv.at(-1)));
    process.exitCode = 1;
  });
}
