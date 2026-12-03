// Shared helpers: Plaid client, storage, and the password check.
const crypto = require('crypto');
const { Configuration, PlaidApi, PlaidEnvironments } = require('plaid');
const { Redis } = require('@upstash/redis');

function env(name) {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : null;
}

function plaid() {
  const clientId = env('PLAID_CLIENT_ID');
  const secret = env('PLAID_SECRET');
  if (!clientId || !secret) throw new Error('PLAID_CLIENT_ID and PLAID_SECRET are not set in Vercel yet.');
  const name = (env('PLAID_ENV') || 'production').toLowerCase();
  const basePath = PlaidEnvironments[name] || PlaidEnvironments.production;
  return new PlaidApi(new Configuration({
    basePath,
    baseOptions: { headers: { 'PLAID-CLIENT-ID': clientId, 'PLAID-SECRET': secret } },
  }));
}

// Works with either naming the Vercel/Upstash integration uses.
function redis() {
  const url = env('KV_REST_API_URL') || env('UPSTASH_REDIS_REST_URL');
  const token = env('KV_REST_API_TOKEN') || env('UPSTASH_REDIS_REST_TOKEN');
  if (!url || !token) throw new Error('Upstash Redis storage is not connected to this Vercel project yet.');
  return new Redis({ url, token });
}

// Every request must carry the site password (BRIDGE_KEY) in the x-bridge-key header.
function authorized(req) {
  const key = env('BRIDGE_KEY');
  if (!key || key.length < 24) return false;
  const given = String(req.headers['x-bridge-key'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function send(res, status, body) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).send(JSON.stringify(body));
}

function guard(req, res, method) {
  if (req.method !== method) { send(res, 405, { error: 'Method not allowed' }); return false; }
  if (!authorized(req)) { send(res, 401, { error: 'Wrong or missing password' }); return false; }
  return true;
}

function plaidError(e) {
  const d = e && e.response && e.response.data;
  return d ? { error: d.error_message || 'Plaid error', code: d.error_code, type: d.error_type } : { error: (e && e.message) || 'Unknown error' };
}

const ITEMS_KEY = 'plaid:items'; // hash: item_id -> JSON {access_token, institution, institution_id, added}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  return {};
}

module.exports = { env, plaid, redis, guard, send, plaidError, ITEMS_KEY, readJsonBody };
