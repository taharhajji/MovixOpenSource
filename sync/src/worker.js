/* MEWFLIX — synchronisation du suivi entre appareils, sans compte.
 *
 * Principe :
 *  - un appareil crée un « groupe » (POST /v1/groups) et reçoit un jeton secret ;
 *  - pour relier un autre appareil, il demande un code à 6 caractères
 *    (POST /v1/pair/start), valable 10 minutes et une seule fois ;
 *  - l'autre appareil échange ce code contre SON propre jeton (POST /v1/pair/claim) ;
 *  - chaque appareil pousse et tire le suivi du groupe (PUT/GET /v1/items).
 *
 * Cloisonnement : toute lecture ou écriture est filtrée par le groupe du jeton
 * présenté. Le serveur ne garde que l'empreinte SHA-256 des jetons. Le contenu
 * d'un élément de suivi est opaque pour le serveur (JSON libre, borné en taille).
 * Conflits : pour un même élément, la mise à jour la plus récente gagne.
 */
import { DurableObject } from 'cloudflare:workers';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sans I, O, 0, 1
const CODE_LENGTH = 6;
const CODE_TTL_MS = 10 * 60 * 1000;
const CLAIM_WINDOW_MS = 10 * 60 * 1000;
const CLAIM_MAX_FAILS = 8;          // essais ratés par adresse et par fenêtre
const CREATE_WINDOW_MS = 60 * 60 * 1000;
const CREATE_MAX = 20;              // groupes créés par adresse et par heure
const MAX_DEVICES = 10;
const MAX_ITEMS = 5000;
const MAX_ITEM_BYTES = 2048;
const MAX_BATCH = 500;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_NAME = 40;
const FUTURE_SKEW_MS = 5 * 60 * 1000;
const PAGE = 1000;

class HttpError extends Error {
  // rollback : annule les écritures déjà faites par l'opération en cours.
  constructor(status, code, rollback = false) { super(code); this.status = status; this.code = code; this.rollback = rollback; }
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomCode() {
  // 32 symboles : un octet & 31 est uniforme.
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  let out = '';
  for (const b of bytes) out += CODE_ALPHABET[b & 31];
  return out;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function cleanName(value) {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_NAME);
  return name || 'Appareil';
}

function normalizeCode(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export class SyncStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        token_hash TEXT PRIMARY KEY, group_id TEXT NOT NULL, device_id TEXT NOT NULL,
        name TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS devices_group ON devices (group_id);
      CREATE TABLE IF NOT EXISTS codes (
        code TEXT PRIMARY KEY, group_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS items (
        group_id TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL,
        updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL,
        PRIMARY KEY (group_id, item_id));
      CREATE INDEX IF NOT EXISTS items_seq ON items (group_id, seq);
      CREATE TABLE IF NOT EXISTS groups (group_id TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS attempts (kind TEXT NOT NULL, ip TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS attempts_ip ON attempts (kind, ip, at);
    `);
  }

  one(query, ...args) { return this.sql.exec(query, ...args).toArray()[0] || null; }

  countAttempts(kind, ip, windowMs, now) {
    this.sql.exec('DELETE FROM attempts WHERE kind = ? AND at < ?', kind, now - windowMs);
    return this.one('SELECT COUNT(*) AS n FROM attempts WHERE kind = ? AND ip = ?', kind, ip).n;
  }

  auth(tokenHash, now) {
    const device = this.one('SELECT group_id, device_id, name FROM devices WHERE token_hash = ?', tokenHash);
    if (!device) throw new HttpError(401, 'invalid_token');
    this.sql.exec('UPDATE devices SET last_seen = ? WHERE token_hash = ?', now, tokenHash);
    return device;
  }

  addDevice(groupId, tokenHash, name, now) {
    const deviceId = crypto.randomUUID();
    this.sql.exec('INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?)', tokenHash, groupId, deviceId, name, now, now);
    return deviceId;
  }

  // Point d'entrée unique, appelé par le Worker. `now` est injecté pour les tests.
  async handle(op, a) {
    const now = a.now || Date.now();
    const fail = (err) => ({ ok: false, status: err.status, code: err.code });
    try {
      // Une opération = une transaction. Une erreur « métier » ordinaire garde ses
      // écritures (ex. le compteur d'essais ratés) ; une erreur rollback annule tout.
      return this.ctx.storage.transactionSync(() => {
        try {
          return { ok: true, result: this[op](a, now) };
        } catch (err) {
          if (err instanceof HttpError && !err.rollback) return fail(err);
          throw err;
        }
      });
    } catch (err) {
      if (err instanceof HttpError) return fail(err);
      throw err;
    }
  }

  createGroup({ ip, tokenHash, name }, now) {
    if (this.countAttempts('create', ip, CREATE_WINDOW_MS, now) >= CREATE_MAX) throw new HttpError(429, 'too_many_requests');
    this.sql.exec('INSERT INTO attempts VALUES (?, ?, ?)', 'create', ip, now);
    const groupId = crypto.randomUUID();
    this.sql.exec('INSERT INTO groups VALUES (?, 0)', groupId);
    return { deviceId: this.addDevice(groupId, tokenHash, name, now) };
  }

  pairStart({ tokenHash }, now) {
    const device = this.auth(tokenHash, now);
    this.sql.exec('DELETE FROM codes WHERE expires_at <= ? OR group_id = ?', now, device.group_id);
    let code;
    do { code = randomCode(); } while (this.one('SELECT 1 AS x FROM codes WHERE code = ?', code));
    const expiresAt = now + CODE_TTL_MS;
    this.sql.exec('INSERT INTO codes VALUES (?, ?, ?)', code, device.group_id, expiresAt);
    return { code, expiresAt };
  }

  pairClaim({ ip, code, tokenHash, name }, now) {
    if (this.countAttempts('claim', ip, CLAIM_WINDOW_MS, now) >= CLAIM_MAX_FAILS) throw new HttpError(429, 'too_many_requests');
    const row = code.length === CODE_LENGTH
      ? this.one('SELECT group_id, expires_at FROM codes WHERE code = ?', code) : null;
    if (!row || row.expires_at <= now) {
      if (row) this.sql.exec('DELETE FROM codes WHERE code = ?', code);
      this.sql.exec('INSERT INTO attempts VALUES (?, ?, ?)', 'claim', ip, now);
      throw new HttpError(404, 'invalid_code');
    }
    const count = this.one('SELECT COUNT(*) AS n FROM devices WHERE group_id = ?', row.group_id).n;
    if (count >= MAX_DEVICES) throw new HttpError(409, 'too_many_devices');
    this.sql.exec('DELETE FROM codes WHERE code = ?', code); // usage unique
    return { deviceId: this.addDevice(row.group_id, tokenHash, name, now) };
  }

  listDevices({ tokenHash }, now) {
    const me = this.auth(tokenHash, now);
    const devices = this.sql.exec(
      'SELECT device_id, name, created_at, last_seen FROM devices WHERE group_id = ? ORDER BY created_at', me.group_id,
    ).toArray().map((d) => ({
      id: d.device_id, name: d.name, createdAt: d.created_at, lastSeen: d.last_seen, current: d.device_id === me.device_id,
    }));
    return { devices };
  }

  renameDevice({ tokenHash, name }, now) {
    const me = this.auth(tokenHash, now);
    this.sql.exec('UPDATE devices SET name = ? WHERE token_hash = ?', name, tokenHash);
    return { id: me.device_id, name };
  }

  removeDevice({ tokenHash, deviceId }, now) {
    const me = this.auth(tokenHash, now);
    const target = this.one('SELECT 1 AS x FROM devices WHERE group_id = ? AND device_id = ?', me.group_id, deviceId);
    if (!target) throw new HttpError(404, 'unknown_device');
    this.sql.exec('DELETE FROM devices WHERE group_id = ? AND device_id = ?', me.group_id, deviceId);
    const left = this.one('SELECT COUNT(*) AS n FROM devices WHERE group_id = ?', me.group_id).n;
    if (left === 0) {
      // Plus aucun appareil ne peut y accéder : on efface tout le suivi du groupe.
      this.sql.exec('DELETE FROM items WHERE group_id = ?', me.group_id);
      this.sql.exec('DELETE FROM codes WHERE group_id = ?', me.group_id);
      this.sql.exec('DELETE FROM groups WHERE group_id = ?', me.group_id);
    }
    return { removed: deviceId, groupDeleted: left === 0 };
  }

  getItems({ tokenHash, since }, now) {
    const me = this.auth(tokenHash, now);
    const rows = this.sql.exec(
      'SELECT item_id, data, updated_at, deleted, seq FROM items WHERE group_id = ? AND seq > ? ORDER BY seq LIMIT ?',
      me.group_id, since, PAGE + 1,
    ).toArray();
    const more = rows.length > PAGE;
    const page = rows.slice(0, PAGE);
    const cursor = page.length ? page[page.length - 1].seq
      : Math.max(since, this.one('SELECT seq FROM groups WHERE group_id = ?', me.group_id)?.seq || 0);
    return {
      items: page.map((r) => ({
        id: r.item_id, updatedAt: r.updated_at, deleted: !!r.deleted, data: r.deleted ? null : JSON.parse(r.data),
      })),
      cursor, more,
    };
  }

  putItems({ tokenHash, items }, now) {
    const me = this.auth(tokenHash, now);
    let seq = this.one('SELECT seq FROM groups WHERE group_id = ?', me.group_id)?.seq || 0;
    let count = this.one('SELECT COUNT(*) AS n FROM items WHERE group_id = ?', me.group_id).n;
    let accepted = 0; let stale = 0;
    for (const item of items) {
      const updatedAt = Math.min(item.updatedAt, now + FUTURE_SKEW_MS);
      const existing = this.one('SELECT updated_at FROM items WHERE group_id = ? AND item_id = ?', me.group_id, item.id);
      if (existing && existing.updated_at >= updatedAt) { stale += 1; continue; }
      if (!existing) {
        if (count >= MAX_ITEMS) throw new HttpError(413, 'too_many_items', true);
        count += 1;
      }
      seq += 1;
      this.sql.exec(
        `INSERT INTO items (group_id, item_id, data, updated_at, deleted, seq) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (group_id, item_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at,
           deleted = excluded.deleted, seq = excluded.seq`,
        me.group_id, item.id, item.deleted ? 'null' : item.data, updatedAt, item.deleted ? 1 : 0, seq,
      );
      accepted += 1;
    }
    this.sql.exec('UPDATE groups SET seq = ? WHERE group_id = ?', seq, me.group_id);
    return { accepted, stale, cursor: seq };
  }
}

// ───────────────────────── Worker HTTP ─────────────────────────

// CORS ouvert à toute origine : les apps de bureau et Android TV appellent ce
// serveur depuis la page du site, dont le domaine change avec les miroirs. Sans
// risque ici : aucun cookie, l'accès tient uniquement au jeton envoyé dans
// l'en-tête Authorization, qu'une page tierce ne possède pas.
function allowedOrigin(request) {
  return request.headers.get('origin') ? '*' : '';
}

function json(status, body, origin) {
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  if (origin) headers['access-control-allow-origin'] = origin;
  return new Response(JSON.stringify(body), { status, headers });
}

async function readJson(request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_BODY_BYTES) throw new HttpError(413, 'body_too_large');
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, 'body_too_large');
  if (!text) return {};
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch { throw new HttpError(400, 'invalid_json'); }
}

async function bearerHash(request) {
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(request.headers.get('authorization') || '');
  if (!match) throw new HttpError(401, 'missing_token');
  return sha256Hex(match[1]);
}

function validateItems(raw) {
  if (!Array.isArray(raw)) throw new HttpError(400, 'invalid_items');
  if (raw.length > MAX_BATCH) throw new HttpError(413, 'too_many_items_in_batch');
  return raw.map((item) => {
    if (!item || typeof item !== 'object') throw new HttpError(400, 'invalid_item');
    const id = item.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9:._-]{1,120}$/.test(id)) throw new HttpError(400, 'invalid_item_id');
    if (!Number.isSafeInteger(item.updatedAt) || item.updatedAt <= 0) throw new HttpError(400, 'invalid_updated_at');
    const deleted = item.deleted === true;
    let data = 'null';
    if (!deleted) {
      if (!item.data || typeof item.data !== 'object' || Array.isArray(item.data)) throw new HttpError(400, 'invalid_item_data');
      data = JSON.stringify(item.data);
      if (new TextEncoder().encode(data).length > MAX_ITEM_BYTES) throw new HttpError(413, 'item_too_large');
    }
    return { id, updatedAt: item.updatedAt, deleted, data };
  });
}

async function route(request, env, url) {
  const store = env.SYNC.get(env.SYNC.idFromName('global'));
  // Horloge injectable, uniquement en mode test (jamais défini en production).
  const testNow = env.TEST_MODE === '1' ? Number(request.headers.get('x-test-now')) || 0 : 0;
  const call = async (op, args) => {
    const out = await store.handle(op, testNow ? { ...args, now: testNow } : args);
    if (!out.ok) throw new HttpError(out.status, out.code);
    return out.result;
  };
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const m = request.method;

  if (path === '/v1/health' && m === 'GET') return { ok: true };

  if (path === '/v1/groups' && m === 'POST') {
    const body = await readJson(request);
    const token = randomToken();
    const { deviceId } = await call('createGroup', { ip, tokenHash: await sha256Hex(token), name: cleanName(body.name) });
    return { token, deviceId };
  }
  if (path === '/v1/pair/start' && m === 'POST') {
    return call('pairStart', { tokenHash: await bearerHash(request) });
  }
  if (path === '/v1/pair/claim' && m === 'POST') {
    const body = await readJson(request);
    const token = randomToken();
    const { deviceId } = await call('pairClaim', {
      ip, code: normalizeCode(body.code), tokenHash: await sha256Hex(token), name: cleanName(body.name),
    });
    return { token, deviceId };
  }
  if (path === '/v1/devices' && m === 'GET') return call('listDevices', { tokenHash: await bearerHash(request) });
  if (path === '/v1/devices/me' && m === 'PATCH') {
    const body = await readJson(request);
    return call('renameDevice', { tokenHash: await bearerHash(request), name: cleanName(body.name) });
  }
  const del = /^\/v1\/devices\/([0-9a-f-]{36})$/.exec(path);
  if (del && m === 'DELETE') return call('removeDevice', { tokenHash: await bearerHash(request), deviceId: del[1] });

  if (path === '/v1/items' && m === 'GET') {
    const raw = url.searchParams.get('since') || '0';
    if (!/^\d{1,15}$/.test(raw)) throw new HttpError(400, 'invalid_since');
    return call('getItems', { tokenHash: await bearerHash(request), since: Number(raw) });
  }
  if (path === '/v1/items' && m === 'PUT') {
    const tokenHash = await bearerHash(request);
    const body = await readJson(request);
    return call('putItems', { tokenHash, items: validateItems(body.items) });
  }
  throw new HttpError(404, 'not_found');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = allowedOrigin(request);
    if (request.method === 'OPTIONS') {
      const headers = { 'access-control-max-age': '86400' };
      if (origin) {
        headers['access-control-allow-origin'] = origin;
        headers['access-control-allow-methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
        headers['access-control-allow-headers'] = 'authorization, content-type';
      }
      return new Response(null, { status: 204, headers });
    }
    try {
      return json(200, await route(request, env, url), origin);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.code }, origin);
      console.error('sync error', err && err.stack || err);
      return json(500, { error: 'internal_error' }, origin);
    }
  },
};
