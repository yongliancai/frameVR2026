// Public GitHub API only: never load .env or use a token.
const REPO = 'yongliancai/frameVR2026';
const REQUIRED = ['check (20)', 'check (22)'];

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
      throw new Error(`${endpoint}: ${signal.aborted ? `API timeout after ${timeoutMs}ms` : error.message}`);
    }
  }
  async function pages(endpoint, key) {
    const items = [];
    for (let page = 1; page <= 100; page++) {
      const data = await get(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Number.isSafeInteger(data.total_count) || data.total_count < 0 || !Array.isArray(data[key])) {
        throw new Error(`${endpoint}: malformed GitHub response`);
      }
      items.push(...data[key]);
      if (items.length === data.total_count) return { data, items };
      if (!data[key].length || items.length > data.total_count) throw new Error(`${endpoint}: incomplete or changing results; retry later`);
    }
    throw new Error(`${endpoint}: too many pages; refusing incomplete results`);
  }
  const { items: runs } = await pages('check-runs?filter=latest', 'check_runs');
  if (!runs.length) throw new Error('No check runs found for this commit');
  for (const run of runs) {
    if (run.head_sha?.toLowerCase() !== sha.toLowerCase() || !run.name || run.status !== 'completed' || run.conclusion !== 'success') {
      throw new Error(`Check ${run.name || '(unknown)'}: ${run.status || 'unknown'}/${run.conclusion || 'no conclusion'} (must be completed/success for ${sha})`);
    }
  }
  for (const name of REQUIRED) {
    if (!runs.some((run) => run.name === name && run.app?.slug === 'github-actions')) {
      throw new Error(`Required GitHub Actions check missing: ${name}`);
    }
  }
  const { data: combined, items: statuses } = await pages('status', 'statuses');
  if (combined.sha?.toLowerCase() !== sha.toLowerCase() || !['success', 'pending', 'failure'].includes(combined.state)) {
    throw new Error('Commit status: malformed or mismatched response');
  }
  if (!statuses.length && combined.state !== 'pending') throw new Error('Commit status: inconsistent empty results');
  // GitHub returns pending when there are zero legacy statuses; Checks above remain mandatory.
  if (statuses.length && (combined.state !== 'success' || statuses.some((status) => status.state !== 'success'))) {
    throw new Error(`Commit statuses are not all successful: ${combined.state}`);
  }
  return `CI passed for ${sha}: ${runs.length} checks, ${statuses.length} commit statuses`;
}

module.exports = { checkCommit };
// Also supports node -e with source captured by deploy.sh before a rollback removes this file.
if (!module.parent) {
  checkCommit(process.argv.at(-1)).then(console.log).catch((error) => {
    console.error(`CI check BLOCKED deployment: ${error.message}`);
    process.exitCode = 1;
  });
}
