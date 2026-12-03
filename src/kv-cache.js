// Small Postgres-backed cache for slow live pulls (2026-11-30): TikTok Shop
// payouts and the Triple Whale channel changes. The in-memory maps in
// server.js and windsor-tiktok.js are lost on every deploy/restart, and a cold
// pull of a month takes 10–40 s. A saved copy survives restarts: it is served
// at once and refreshed in the background once it is past its expiry.
// Without DATABASE_URL this is a no-op and the callers fall back to memory.
const { getPool } = require('./yotpo');

let schemaReady = null;
function ensureSchema() {
  const p = getPool();
  if (!p) return Promise.resolve(false);
  if (!schemaReady) {
    schemaReady = p.query(`
      CREATE TABLE IF NOT EXISTS app_kv_cache (
        namespace TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        payload JSONB NOT NULL,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (namespace, cache_key)
      );`).then(() => true).catch((err) => {
      console.error('kv-cache: schema failed:', err.message);
      schemaReady = null;
      return false;
    });
  }
  return schemaReady;
}

// -> { payload, expiresAt (ms), fetchedAt (ms) } or null
async function readKv(namespace, key) {
  try {
    const p = getPool();
    if (!p || !(await ensureSchema())) return null;
    const { rows } = await p.query(
      'SELECT payload, fetched_at, expires_at FROM app_kv_cache WHERE namespace = $1 AND cache_key = $2',
      [namespace, key]
    );
    if (!rows[0]) return null;
    return { payload: rows[0].payload, fetchedAt: new Date(rows[0].fetched_at).getTime(), expiresAt: new Date(rows[0].expires_at).getTime() };
  } catch (err) {
    console.error(`kv-cache: read ${namespace} failed:`, err.message);
    return null;
  }
}

async function writeKv(namespace, key, payload, ttlMs) {
  try {
    const p = getPool();
    if (!p || !(await ensureSchema())) return;
    await p.query(
      `INSERT INTO app_kv_cache (namespace, cache_key, payload, fetched_at, expires_at)
       VALUES ($1, $2, $3, now(), now() + ($4::double precision * interval '1 millisecond'))
       ON CONFLICT (namespace, cache_key) DO UPDATE SET payload = EXCLUDED.payload, fetched_at = now(), expires_at = EXCLUDED.expires_at`,
      [namespace, key, JSON.stringify(payload), ttlMs]
    );
  } catch (err) {
    console.error(`kv-cache: write ${namespace} failed:`, err.message);
  }
}

module.exports = { readKv, writeKv };
