// Real server, temporary SQLite and synthetic events; no browser or production configuration.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

test('e2e smoke: /framevr login, health and Action Editor', { timeout: 20000 }, async (t) => {
  const key = 'smoke-test-key-only';
  const server = await startServer({ INGEST_KEY: key });
  t.after(() => server.stop());
  const request = (route, options = {}) => fetch(server.base + route, { ...options, signal: AbortSignal.timeout(2000) });

  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const landing = await request('/');
  assert.equal(landing.status, 200);
  assert.equal(landing.url, server.base + '/login.html');
  assert.match(landing.headers.get('content-type'), /text\/html/);
  const html = await landing.text();
  assert.match(html, /<form\b/);
  assert.match(html, /name="username"/);
  assert.match(html, /name="password"/);
  for (const asset of ['/style.css', '/i18n.js']) {
    const response = await request(asset);
    assert.equal(response.status, 200, asset);
    assert.ok((await response.text()).length > 0, asset);
  }

  const action = await request('/api/frame-action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
    body: JSON.stringify({ event: 'material', user: 'smoke-student', frame: 'smoke', asset_name: 'Smoke Poster', asset_type: 'images' }),
  });
  assert.equal(action.status, 200);
  assert.equal((await action.json()).ok, true);
  const denied = await request('/api/frame-action', { method: 'POST', headers: { 'X-API-Key': 'wrong' } });
  assert.equal(denied.status, 401);
  await denied.arrayBuffer();
});
