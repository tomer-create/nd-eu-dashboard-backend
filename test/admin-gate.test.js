const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const TOKEN = 'test-admin-token';
const ROOT = path.join(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ADMIN_SETUP_TOKEN: TOKEN, DATABASE_URL: '' },
    stdio: 'ignore',
  });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return { base, child };
    } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill();
  throw new Error('server did not start');
}

const GATED = [
  '/api/diag/tiktok-discount-gap?start=2026-01-01&end=2026-01-05',
  '/api/yotpo/diag?site=com&start=2026-01-01&end=2026-01-05',
];

test('admin diagnostic routes refuse requests without the admin token', async (t) => {
  const { base, child } = await startServer();
  t.after(() => child.kill());
  for (const p of GATED) {
    const none = await fetch(base + p);
    assert.equal(none.status, 403, `${p} without token`);
    const wrong = await fetch(`${base}${p}&token=wrong`);
    assert.equal(wrong.status, 403, `${p} with wrong token`);
  }
});

test('admin diagnostic routes accept the admin token', async (t) => {
  const { base, child } = await startServer();
  t.after(() => child.kill());
  const r = await fetch(`${base}${GATED[0]}&token=${TOKEN}`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(['running', 'done', 'error'].includes(body.status));
});

test('creator-gmv stays open for the dashboard', async (t) => {
  const { base, child } = await startServer();
  t.after(() => child.kill());
  const r = await fetch(`${base}/api/tiktok-shop/creator-gmv?start=2026-01-01&end=2026-01-05`);
  assert.notEqual(r.status, 403);
});
