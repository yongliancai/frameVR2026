// 測試共用工具：每個測試檔用自己的暫存 SQLite，並提供可控制的時鐘
// 注意：必須在 require 任何 src/ 模組之前呼叫 useTempDb()
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const net = require('node:net');

function useTempDb(name = 'test') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framevr-' + name + '-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  return { dir, dbPath: process.env.DB_PATH };
}

// 讓 Date.now() 回傳可手動推進的時間
function fakeClock(start = Date.UTC(2026, 10, 27, 5, 0, 0)) {
  let now = start;
  const real = Date.now;
  Date.now = () => now;
  return {
    get now() { return now; },
    advance(ms) { now += ms; return now; },
    set(ms) { now = ms; },
    restore() { Date.now = real; },
  };
}

// 以子程序啟動真正的 server.js（黑箱測試 HTTP 行為）
async function startServer(env = {}) {
  const { dbPath, dir } = useTempDb('srv');
  // Copy only application code: never copy/read the checkout's .env or real data.
  const root = path.join(__dirname, '..');
  for (const entry of ['server.js', 'src', 'public']) fs.cpSync(path.join(root, entry), path.join(dir, entry), { recursive: true });
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const port = await new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.on('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const available = socket.address().port;
      socket.close(() => resolve(available));
    });
  });
  const child = spawn(process.execPath, [path.join(dir, 'server.js')], {
    cwd: dir,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(),
      ...env, DB_PATH: dbPath, PORT: String(port), HOST: '127.0.0.1', BASE_PATH: '/framevr' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  let spawnError;
  child.on('error', (error) => { spawnError = error; });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}/framevr`;
  try {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (spawnError || child.exitCode !== null) throw new Error('server exited before readiness');
      try {
        const response = await fetch(base + '/api/health', { signal: AbortSignal.timeout(500) });
        await response.arrayBuffer();
        if (response.ok) return { base, dbPath, dir, log: () => log, stop };
      } catch { /* 還沒啟動 */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('server readiness timeout');
  } catch (error) {
    await stop();
    throw new Error(`${error.message}: ${spawnError?.message || ''}\n${log}`);
  }
}

module.exports = { useTempDb, fakeClock, startServer };
