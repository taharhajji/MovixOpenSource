// Tests de bout en bout contre `wrangler dev --local` (vrai runtime Workers + SQLite).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
let proc;
let ipSeq = 0;

async function api(method, path, { token, body, now, ip, origin, raw } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (now) headers['x-test-now'] = String(now);
  if (ip) headers['cf-connecting-ip'] = ip;
  if (origin) headers.origin = origin;
  const res = await fetch(BASE + path, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, headers: res.headers };
}
const freshIp = () => `10.0.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;
async function newGroup(name = 'PC') {
  const r = await api('POST', '/v1/groups', { body: { name }, ip: freshIp() });
  assert.equal(r.status, 200);
  return r.data.token;
}
async function pair(token, name = 'TV') {
  const s = await api('POST', '/v1/pair/start', { token });
  const c = await api('POST', '/v1/pair/claim', { body: { code: s.data.code, name }, ip: freshIp() });
  assert.equal(c.status, 200);
  return c.data.token;
}
const item = (id, updatedAt, data = { pos: 1 }) => ({ id, updatedAt, data });

before(async () => {
  proc = spawn('npx', ['wrangler', 'dev', '--local', '--port', String(PORT), '--var', 'TEST_MODE:1', '--persist-to', `.wrangler/test-${Date.now()}`],
    { stdio: 'ignore', detached: true });
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(BASE + '/v1/health')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('wrangler dev did not start');
});
after(() => { try { process.kill(-proc.pid, 'SIGKILL'); } catch {} });

test('création de groupe : jeton + un appareil', async () => {
  const token = await newGroup('Mon PC');
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const d = await api('GET', '/v1/devices', { token });
  assert.equal(d.data.devices.length, 1);
  assert.equal(d.data.devices[0].name, 'Mon PC');
  assert.equal(d.data.devices[0].current, true);
});

test('appairage : le second appareil rejoint le groupe et voit le suivi', async () => {
  const a = await newGroup();
  await api('PUT', '/v1/items', { token: a, body: { items: [item('movie:1', 1000, { pos: 42, dur: 100 })] } });
  const s = await api('POST', '/v1/pair/start', { token: a });
  assert.match(s.data.code, /^[A-HJ-NP-Z2-9]{6}$/);
  const b = await pair(a);
  assert.notEqual(a, b);
  const got = await api('GET', '/v1/items?since=0', { token: b });
  assert.deepEqual(got.data.items, [{ id: 'movie:1', updatedAt: 1000, deleted: false, data: { pos: 42, dur: 100 } }]);
  const devices = await api('GET', '/v1/devices', { token: b });
  assert.equal(devices.data.devices.length, 2);
});

test('cloisonnement : deux groupes ne voient jamais le suivi de l\'autre', async () => {
  const a = await newGroup(); const b = await newGroup();
  await api('PUT', '/v1/items', { token: a, body: { items: [item('movie:7', 1000, { who: 'a' })] } });
  await api('PUT', '/v1/items', { token: b, body: { items: [item('movie:7', 2000, { who: 'b' })] } });
  const ga = await api('GET', '/v1/items', { token: a });
  const gb = await api('GET', '/v1/items', { token: b });
  assert.deepEqual(ga.data.items.map((i) => i.data.who), ['a']);
  assert.deepEqual(gb.data.items.map((i) => i.data.who), ['b']);
  // B ne voit pas et ne peut pas retirer les appareils de A.
  const da = await api('GET', '/v1/devices', { token: a });
  const db = await api('GET', '/v1/devices', { token: b });
  assert.equal(db.data.devices.length, 1);
  const del = await api('DELETE', `/v1/devices/${da.data.devices[0].id}`, { token: b });
  assert.equal(del.status, 404);
  assert.equal((await api('GET', '/v1/items', { token: a })).status, 200);
});

test('code : usage unique', async () => {
  const a = await newGroup();
  const s = await api('POST', '/v1/pair/start', { token: a });
  const ip = freshIp();
  assert.equal((await api('POST', '/v1/pair/claim', { body: { code: s.data.code }, ip })).status, 200);
  assert.equal((await api('POST', '/v1/pair/claim', { body: { code: s.data.code }, ip })).status, 404);
});

test('code : expire après 10 minutes', async () => {
  const a = await newGroup();
  const t0 = 1_800_000_000_000;
  const s = await api('POST', '/v1/pair/start', { token: a, now: t0 });
  assert.equal(s.data.expiresAt, t0 + 600_000);
  const late = await api('POST', '/v1/pair/claim', { body: { code: s.data.code }, now: t0 + 600_001, ip: freshIp() });
  assert.equal(late.status, 404);
  assert.equal(late.data.error, 'invalid_code');
});

test('code : un nouveau code annule le précédent ; saisie tolérante (minuscules, tiret)', async () => {
  const a = await newGroup();
  const s1 = await api('POST', '/v1/pair/start', { token: a });
  const s2 = await api('POST', '/v1/pair/start', { token: a });
  assert.equal((await api('POST', '/v1/pair/claim', { body: { code: s1.data.code }, ip: freshIp() })).status, s1.data.code === s2.data.code ? 200 : 404);
  if (s1.data.code !== s2.data.code) {
    const typed = `${s2.data.code.slice(0, 3)}-${s2.data.code.slice(3)}`.toLowerCase();
    assert.equal((await api('POST', '/v1/pair/claim', { body: { code: typed }, ip: freshIp() })).status, 200);
  }
});

test('code : blocage après 8 essais ratés depuis la même adresse, même avec le bon code', async () => {
  const a = await newGroup();
  const s = await api('POST', '/v1/pair/start', { token: a });
  const ip = freshIp();
  for (let i = 0; i < 8; i++) assert.equal((await api('POST', '/v1/pair/claim', { body: { code: 'ZZZZZ2' }, ip })).status, 404);
  assert.equal((await api('POST', '/v1/pair/claim', { body: { code: s.data.code }, ip })).status, 429);
  // Une autre adresse n'est pas pénalisée.
  assert.equal((await api('POST', '/v1/pair/claim', { body: { code: s.data.code }, ip: freshIp() })).status, 200);
});

test('conflit : la mise à jour la plus récente gagne, l\'ancienne est ignorée', async () => {
  const a = await newGroup(); const b = await pair(a);
  await api('PUT', '/v1/items', { token: a, body: { items: [item('tv:5:s1e2', 5000, { pos: 300 })] } });
  const old = await api('PUT', '/v1/items', { token: b, body: { items: [item('tv:5:s1e2', 4000, { pos: 10 })] } });
  assert.deepEqual([old.data.accepted, old.data.stale], [0, 1]);
  const newer = await api('PUT', '/v1/items', { token: b, body: { items: [item('tv:5:s1e2', 6000, { pos: 900 })] } });
  assert.equal(newer.data.accepted, 1);
  const got = await api('GET', '/v1/items', { token: a });
  assert.equal(got.data.items[0].data.pos, 900);
});

test('synchronisation incrémentale : since ne renvoie que les nouveautés, suppression propagée', async () => {
  const a = await newGroup(); const b = await pair(a);
  const p1 = await api('PUT', '/v1/items', { token: a, body: { items: [item('movie:1', 1000), item('movie:2', 1000)] } });
  const first = await api('GET', '/v1/items?since=0', { token: b });
  assert.equal(first.data.items.length, 2);
  assert.equal(first.data.cursor, p1.data.cursor);
  await api('PUT', '/v1/items', { token: a, body: { items: [{ id: 'movie:1', updatedAt: 2000, deleted: true }] } });
  const next = await api('GET', `/v1/items?since=${first.data.cursor}`, { token: b });
  assert.deepEqual(next.data.items, [{ id: 'movie:1', updatedAt: 2000, deleted: true, data: null }]);
  const none = await api('GET', `/v1/items?since=${next.data.cursor}`, { token: b });
  assert.deepEqual([none.data.items.length, none.data.cursor, none.data.more], [0, next.data.cursor, false]);
});

test('date dans le futur : ramenée à maintenant + 5 min (un appareil mal réglé ne bloque pas les autres)', async () => {
  const a = await newGroup();
  const t0 = 1_800_000_000_000;
  await api('PUT', '/v1/items', { token: a, now: t0, body: { items: [item('movie:9', t0 + 86_400_000 * 365)] } });
  const got = await api('GET', '/v1/items', { token: a });
  assert.equal(got.data.items[0].updatedAt, t0 + 300_000);
});

test('retrait d\'un appareil : son jeton ne marche plus, les autres continuent', async () => {
  const a = await newGroup(); const b = await pair(a);
  const devices = (await api('GET', '/v1/devices', { token: a })).data.devices;
  const other = devices.find((d) => !d.current);
  const del = await api('DELETE', `/v1/devices/${other.id}`, { token: a });
  assert.deepEqual(del.data, { removed: other.id, groupDeleted: false });
  assert.equal((await api('GET', '/v1/items', { token: b })).status, 401);
  assert.equal((await api('GET', '/v1/items', { token: a })).status, 200);
});

test('dernier appareil retiré : le suivi du groupe est effacé', async () => {
  const a = await newGroup();
  await api('PUT', '/v1/items', { token: a, body: { items: [item('movie:1', 1000)] } });
  const me = (await api('GET', '/v1/devices', { token: a })).data.devices[0];
  const del = await api('DELETE', `/v1/devices/${me.id}`, { token: a });
  assert.equal(del.data.groupDeleted, true);
  assert.equal((await api('GET', '/v1/items', { token: a })).status, 401);
});

test('limite de 10 appareils par groupe', async () => {
  const a = await newGroup();
  for (let i = 0; i < 9; i++) await pair(a, `App ${i}`);
  const s = await api('POST', '/v1/pair/start', { token: a });
  const r = await api('POST', '/v1/pair/claim', { body: { code: s.data.code }, ip: freshIp() });
  assert.deepEqual([r.status, r.data.error], [409, 'too_many_devices']);
});

test('authentification : sans jeton ou jeton inconnu → 401', async () => {
  assert.equal((await api('GET', '/v1/items')).status, 401);
  assert.equal((await api('GET', '/v1/items', { token: 'x'.repeat(43) })).status, 401);
  assert.equal((await api('POST', '/v1/pair/start', { token: 'x'.repeat(43) })).status, 401);
  assert.equal((await api('GET', '/v1/devices', { token: 'x'.repeat(43) })).status, 401);
});

test('validation des entrées', async () => {
  const a = await newGroup();
  const put = (items) => api('PUT', '/v1/items', { token: a, body: { items } });
  assert.equal((await put([{ id: 'a b', updatedAt: 1, data: {} }])).data.error, 'invalid_item_id');
  assert.equal((await put([{ id: 'ok', updatedAt: 1.5, data: {} }])).data.error, 'invalid_updated_at');
  assert.equal((await put([{ id: 'ok', updatedAt: 1, data: [1] }])).data.error, 'invalid_item_data');
  assert.equal((await put([{ id: 'ok', updatedAt: 1, data: { x: 'y'.repeat(3000) } }])).data.error, 'item_too_large');
  assert.equal((await put('nope')).data.error, 'invalid_items');
  assert.equal((await put(Array.from({ length: 501 }, (_, i) => item(`m:${i}`, 1)))).data.error, 'too_many_items_in_batch');
  assert.equal((await api('PUT', '/v1/items', { token: a, raw: '{oops' })).data.error, 'invalid_json');
  assert.equal((await api('GET', '/v1/items?since=abc', { token: a })).data.error, 'invalid_since');
  assert.equal((await api('GET', '/v1/items', { token: a })).data.items.length, 0);
});

test('plafond de 5000 éléments : le lot en trop est refusé en entier (rien d\'écrit à moitié)', async () => {
  const a = await newGroup();
  for (let b = 0; b < 10; b++) {
    const r = await api('PUT', '/v1/items', { token: a, body: { items: Array.from({ length: 500 }, (_, i) => item(`m:${b}:${i}`, 1, {})) } });
    assert.equal(r.data.accepted, 500);
  }
  const over = await api('PUT', '/v1/items', { token: a, body: { items: [item('m:0:0', 2, { upd: 1 }), item('extra:1', 2, {})] } });
  assert.deepEqual([over.status, over.data.error], [413, 'too_many_items']);
  const check = await api('GET', '/v1/items?since=5000', { token: a });
  assert.deepEqual([check.data.items.length, check.data.cursor], [0, 5000]);
  // Mettre à jour un élément existant reste possible ; la pagination parcourt tout.
  assert.equal((await api('PUT', '/v1/items', { token: a, body: { items: [item('m:0:0', 2, { upd: 1 })] } })).data.accepted, 1);
  let since = 0; let total = 0; let pages = 0;
  for (;;) {
    const p = await api('GET', `/v1/items?since=${since}`, { token: a });
    total += p.data.items.length; since = p.data.cursor; pages += 1;
    if (!p.data.more) break;
  }
  assert.deepEqual([total, pages], [5000, 5]);
});

test('renommer son appareil ; nom nettoyé et tronqué', async () => {
  const a = await newGroup();
  const r = await api('PATCH', '/v1/devices/me', { token: a, body: { name: `  Salon\n${'x'.repeat(100)}` } });
  assert.equal(r.data.name.length, 40);
  assert.ok(r.data.name.startsWith('Salon x'));
});

test('création de groupes limitée à 20 par heure et par adresse', async () => {
  const ip = freshIp();
  for (let i = 0; i < 20; i++) assert.equal((await api('POST', '/v1/groups', { body: {}, ip })).status, 200);
  assert.equal((await api('POST', '/v1/groups', { body: {}, ip })).status, 429);
});

test('CORS : ouvert à toute origine (accès par jeton, aucun cookie)', async () => {
  const ok = await api('GET', '/v1/health', { origin: 'https://mewflix.pages.dev' });
  assert.equal(ok.headers.get('access-control-allow-origin'), '*');
  const mirror = await api('GET', '/v1/items', { origin: 'https://movix.example' });
  assert.equal(mirror.status, 401);
  assert.equal(mirror.headers.get('access-control-allow-origin'), '*');
  assert.equal(mirror.headers.get('access-control-allow-credentials'), null);
  const pre = await fetch(BASE + '/v1/items', { method: 'OPTIONS', headers: { origin: 'https://mewflix.pages.dev', 'access-control-request-method': 'PUT' } });
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
});

test('route inconnue → 404', async () => {
  assert.equal((await api('GET', '/v1/nope')).status, 404);
  assert.equal((await api('GET', '/')).status, 404);
});
