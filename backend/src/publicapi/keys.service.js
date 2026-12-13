// API keys for /api/v1. A key is "bbk_" + 40 random characters; only its SHA-256 hash is kept,
// so a lost key can't be shown again: revoke it and create a new one.
const crypto = require('crypto');
const { query } = require('../db/pool');
const { notFound, badRequest, unauthorized } = require('../lib/errors');
const audit = require('../services/audit.service');

const PREFIX = 'bbk_';
const MAX_KEYS = 20;
const hash = (key) => crypto.createHash('sha256').update(key).digest('hex');

async function list(tenantId) {
  const { rows } = await query(
    `SELECT k.id, k.name, k.key_prefix, k.created_at, k.last_used_at, k.revoked_at,
            cu.full_name AS created_by_name, ru.full_name AS revoked_by_name
       FROM api_keys k
       LEFT JOIN users cu ON cu.id = k.created_by
       LEFT JOIN users ru ON ru.id = k.revoked_by
      WHERE k.tenant_id = $1
      ORDER BY (k.revoked_at IS NULL) DESC, k.created_at DESC`, [tenantId]);
  return rows;
}

/** @returns {{ key: object, secret: string }} secret is shown to the user once */
async function create(req, name) {
  const clean = String(name || '').trim();
  if (!clean || clean.length > 60) throw badRequest('Invalid input', [{ field: 'name', message: 'Give the key a name (up to 60 characters)' }]);
  const { rows: [{ n }] } = await query(`SELECT count(*)::int AS n FROM api_keys WHERE tenant_id = $1 AND revoked_at IS NULL`, [req.user.tenantId]);
  if (n >= MAX_KEYS) throw badRequest(`You can have up to ${MAX_KEYS} active keys. Revoke one you no longer use first.`);
  const secret = PREFIX + crypto.randomBytes(30).toString('base64url');
  const { rows: [key] } = await query(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, created_by) VALUES ($1,$2,$3,$4,$5)
     RETURNING id, name, key_prefix, created_at, last_used_at, revoked_at`,
    [req.user.tenantId, clean, secret.slice(0, PREFIX.length + 6), hash(secret), req.user.id]);
  await audit.fromReq(req, { action: 'api_key.create', entityType: 'api_key', entityId: key.id, after: { name: clean, prefix: key.key_prefix } });
  return { key, secret };
}

async function revoke(req, id) {
  const { rows: [key] } = await query(
    `UPDATE api_keys SET revoked_at = now(), revoked_by = $3 WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL
     RETURNING id, name, key_prefix`, [id, req.user.tenantId, req.user.id]);
  if (!key) throw notFound('Key not found or already revoked');
  await audit.fromReq(req, { action: 'api_key.revoke', entityType: 'api_key', entityId: key.id, before: { name: key.name, prefix: key.key_prefix } });
  return key;
}

/** The key sent with a request: "Authorization: Bearer <key>" or "X-API-Key: <key>". */
function keyFrom(req) {
  const auth = req.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(\S+)$/i);
  return (m ? m[1] : req.get('x-api-key') || '').trim();
}

/** Express middleware: sets req.apiKey = { id, tenantId, name } or answers 401. */
async function authenticate(req, res, next) {
  try {
    const key = keyFrom(req);
    if (!key) throw unauthorized('Send your API key as "Authorization: Bearer <key>"');
    if (!key.startsWith(PREFIX) || key.length > 200) throw unauthorized('Invalid API key');
    const { rows: [k] } = await query(
      `SELECT k.id, k.tenant_id, k.name, k.last_used_at FROM api_keys k JOIN tenants t ON t.id = k.tenant_id
        WHERE k.key_hash = $1 AND k.revoked_at IS NULL`, [hash(key)]);
    if (!k) throw unauthorized('Invalid or revoked API key');
    req.apiKey = { id: k.id, tenantId: k.tenant_id, name: k.name };
    // last used: at most once a minute per key
    if (!k.last_used_at || Date.now() - new Date(k.last_used_at).getTime() > 60_000) {
      await query(`UPDATE api_keys SET last_used_at = now() WHERE id = $1`, [k.id]);
    }
    next();
  } catch (err) { next(err); }
}

module.exports = { list, create, revoke, authenticate, hash, PREFIX };
