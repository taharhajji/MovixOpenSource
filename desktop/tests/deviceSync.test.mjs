import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { deviceSyncRuntime, buildDeviceSync } = require('../src/injection/device-sync.js');
const { buildSiteTweaks } = require('../src/injection/site-tweaks.js');

/** Serveur en mémoire : mêmes règles que sync/src/worker.js (la plus récente gagne, groupes cloisonnés). */
function fakeServer() {
  const tokens = new Map();   // jeton → { group, deviceId, name }
  const groups = new Map();   // groupe → { seq, items: Map }
  const codes = new Map();
  let counter = 0;
  const calls = [];
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  async function fetch(url, options = {}) {
    const { pathname, searchParams } = new URL(url);
    const method = options.method || 'GET';
    calls.push(`${method} ${pathname}`);
    const body = options.body ? JSON.parse(options.body) : {};
    const token = (options.headers?.authorization || '').replace(/^Bearer /, '');
    const me = tokens.get(token);
    const newDevice = (group, name) => {
      const t = `tok-${++counter}-${'x'.repeat(24)}`;
      const deviceId = `00000000-0000-0000-0000-${String(counter).padStart(12, '0')}`;
      tokens.set(t, { group, deviceId, name });
      return { token: t, deviceId };
    };
    if (pathname === '/v1/groups') {
      const group = `g${++counter}`;
      groups.set(group, { seq: 0, items: new Map() });
      return json(200, newDevice(group, body.name));
    }
    if (pathname === '/v1/pair/claim') {
      const group = codes.get(body.code);
      if (!group) return json(404, { error: 'invalid_code' });
      codes.delete(body.code);
      return json(200, newDevice(group, body.name));
    }
    if (!me) return json(401, { error: 'invalid_token' });
    const group = groups.get(me.group);
    if (pathname === '/v1/pair/start') {
      const code = `CODE${String(++counter).padStart(2, '2')}`.slice(0, 6);
      codes.set(code, me.group);
      return json(200, { code, expiresAt: Date.now() + 600000 });
    }
    if (pathname === '/v1/devices') {
      return json(200, { devices: [...tokens.values()].filter((d) => d.group === me.group)
        .map((d) => ({ id: d.deviceId, name: d.name, current: d.deviceId === me.deviceId })) });
    }
    if (pathname.startsWith('/v1/devices/') && method === 'DELETE') {
      const id = pathname.split('/').pop();
      for (const [t, d] of tokens) if (d.group === me.group && d.deviceId === id) tokens.delete(t);
      return json(200, { removed: id });
    }
    if (pathname === '/v1/items' && method === 'GET') {
      const since = Number(searchParams.get('since') || 0);
      const items = [...group.items.values()].filter((i) => i.seq > since).sort((a, b) => a.seq - b.seq)
        .map((i) => ({ id: i.id, updatedAt: i.updatedAt, deleted: i.deleted, data: i.deleted ? null : i.data }));
      return json(200, { items, cursor: Math.max(since, group.seq), more: false });
    }
    if (pathname === '/v1/items' && method === 'PUT') {
      let accepted = 0; let stale = 0;
      for (const item of body.items) {
        const old = group.items.get(item.id);
        if (old && old.updatedAt >= item.updatedAt) { stale += 1; continue; }
        group.items.set(item.id, { id: item.id, updatedAt: item.updatedAt, deleted: item.deleted === true, data: item.data ?? null, seq: ++group.seq });
        accepted += 1;
      }
      return json(200, { accepted, stale, cursor: group.seq });
    }
    return json(404, { error: 'not_found' });
  }
  return { fetch, calls, groups, tokens };
}

/** Un « appareil » : son propre localStorage, son horloge, le moteur de synchro branché sur le faux serveur. */
function device(server, { name = 'Appareil', storage = {}, clock = { t: 1_800_000_000_000 } } = {}) {
  const store = new Map(Object.entries(storage));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
  };
  const env = {
    localStorage, fetch: server.fetch, TextEncoder,
    Date: { now: () => clock.t, parse: Date.parse },
    setTimeout() {}, setInterval() {},
  };
  const api = deviceSyncRuntime({ endpoint: 'https://sync.test', storagePrefix: 'mewflix_test', deviceName: name, autoStart: false }, env);
  const json = (key) => JSON.parse(store.get(key) ?? 'null');
  const set = (key, value) => store.set(key, JSON.stringify(value));
  return { api, store, json, set, clock };
}
const iso = (ms) => new Date(ms).toISOString();
const T = 1_800_000_000_000;

async function pairTwo(server, aOpts = {}, bOpts = {}) {
  const a = device(server, { name: 'PC', ...aOpts });
  const b = device(server, { name: 'Android TV', ...bOpts });
  const { code } = await a.api.createCode();
  await a.api.syncNow();
  await b.api.join(code);
  return { a, b };
}

test('appareil non relié : aucune requête, jamais', async () => {
  const server = fakeServer();
  const d = device(server, { storage: { progress_603: JSON.stringify({ position: 10, duration: 100, timestamp: iso(T) }) } });
  assert.equal(await d.api.syncNow(), false);
  d.api.flush();
  assert.deepEqual(server.calls, []);
  assert.equal(d.api.isPaired(), false);
});

test('lecture du suivi local : seules les clés de suivi sont prises', () => {
  const d = device(fakeServer(), { storage: {
    progress_603: JSON.stringify({ position: 10, duration: 100, timestamp: iso(T) }),
    progress_tv_1399_s1_e2: JSON.stringify({ position: 5, duration: 50, timestamp: iso(T + 1) }),
    continueWatching: JSON.stringify({ movies: [{ id: 603, lastAccessed: iso(T) }, 27205], tv: [{ id: 1399, currentEpisode: { season: 1, episode: 2 }, lastAccessed: iso(T) }] }),
    watched_movie: JSON.stringify([{ id: 11, type: 'movie', title: 'A', addedAt: iso(T) }]),
    watched_tv: JSON.stringify([{ id: 12, title: 'B' }]),
    watched_episodes_tv_1399: JSON.stringify({ S1E1: true, s1e2: true, S1E3: false, bad: true }),
    auth_token: 'secret', is_vip: 'true', settings_theme: 'dark', progress_evil: '{}', favorite_movie: '[{"id":1}]',
    'mewflix_test:pseudo': 'moi',
  } });
  assert.deepEqual(Object.keys(d.api._collect()).sort(), [
    'cm:27205', 'cm:603', 'ct:1399', 'p:progress_603', 'p:progress_tv_1399_s1_e2', 'we:1399:s1e1', 'we:1399:s1e2', 'wm:11', 'wt:12',
  ]);
});

test('appairage : le second appareil récupère tout le suivi du premier', async () => {
  const server = fakeServer();
  const { a, b } = await pairTwo(server, { storage: {
    progress_603: JSON.stringify({ position: 1234.5, duration: 8000, timestamp: iso(T - 5000) }),
    continueWatching: JSON.stringify({ movies: [{ id: 603, lastAccessed: iso(T - 5000) }], tv: [] }),
    watched_episodes_tv_1399: JSON.stringify({ S1E1: true }),
    watched_movie: JSON.stringify([{ id: 11, type: 'movie', title: 'A', poster_path: '/a.jpg', addedAt: iso(T - 9000) }]),
  } });
  assert.equal(b.api.isPaired(), true);
  assert.deepEqual(b.json('progress_603'), a.json('progress_603'));
  assert.deepEqual(b.json('continueWatching'), { movies: [{ id: 603, lastAccessed: iso(T - 5000) }], tv: [] });
  assert.deepEqual(b.json('watched_episodes_tv_1399'), { S1E1: true });
  assert.deepEqual(b.json('watched_movie'), a.json('watched_movie'));
  assert.equal((await a.api.devices()).length, 2);
});

test('appairage : le suivi déjà présent sur les deux appareils est fusionné, pas écrasé', async () => {
  const server = fakeServer();
  const { a, b } = await pairTwo(server,
    { storage: { progress_1: JSON.stringify({ position: 1, duration: 9, timestamp: iso(T - 100) }), continueWatching: JSON.stringify({ movies: [{ id: 1, lastAccessed: iso(T - 100) }], tv: [] }) } },
    { storage: { progress_2: JSON.stringify({ position: 2, duration: 9, timestamp: iso(T - 50) }), continueWatching: JSON.stringify({ movies: [{ id: 2, lastAccessed: iso(T - 50) }], tv: [] }) } });
  await a.api.syncNow();
  for (const d of [a, b]) {
    assert.ok(d.json('progress_1') && d.json('progress_2'));
    assert.deepEqual(d.json('continueWatching').movies.map((m) => m.id), [2, 1]); // le plus récent en tête
  }
});

test('reprise de lecture : la position avance sur un appareil, l\'autre la reçoit', async () => {
  const server = fakeServer();
  const { a, b } = await pairTwo(server);
  a.clock.t = T + 60_000;
  a.set('progress_tv_1399_s1_e2', { position: 300, duration: 3000, timestamp: iso(T + 60_000) });
  a.set('continueWatching', { movies: [], tv: [{ id: 1399, currentEpisode: { season: 1, episode: 2 }, lastAccessed: iso(T + 60_000) }] });
  await a.api.syncNow();
  await b.api.syncNow();
  assert.equal(b.json('progress_tv_1399_s1_e2').position, 300);
  assert.deepEqual(b.json('continueWatching').tv[0].currentEpisode, { season: 1, episode: 2 });
  // B continue plus loin : A se met à jour.
  b.set('progress_tv_1399_s1_e2', { position: 900, duration: 3000, timestamp: iso(T + 120_000) });
  await b.api.syncNow();
  await a.api.syncNow();
  assert.equal(a.json('progress_tv_1399_s1_e2').position, 900);
});

test('conflit sur le même titre : la lecture la plus récente gagne, quel que soit l\'ordre d\'envoi', async () => {
  const server = fakeServer();
  const { a, b } = await pairTwo(server);
  a.set('progress_603', { position: 100, duration: 8000, timestamp: iso(T + 10_000) }); // plus ancien
  b.set('progress_603', { position: 700, duration: 8000, timestamp: iso(T + 20_000) }); // plus récent
  await b.api.syncNow();
  await a.api.syncNow(); // A arrive après avec une version plus ancienne
  await b.api.syncNow();
  assert.equal(a.json('progress_603').position, 700);
  assert.equal(b.json('progress_603').position, 700);
});

test('titres différents sur chaque appareil : rien n\'est perdu', async () => {
  const server = fakeServer();
  const { a, b } = await pairTwo(server);
  a.set('watched_movie', [{ id: 1, title: 'Un', addedAt: iso(T + 1000) }]);
  b.set('watched_movie', [{ id: 2, title: 'Deux', addedAt: iso(T + 2000) }]);
  a.set('watched_episodes_tv_5', { S1E1: true });
  b.set('watched_episodes_tv_5', { S1E2: true });
  await a.api.syncNow(); await b.api.syncNow(); await a.api.syncNow();
  for (const d of [a, b]) {
    assert.deepEqual(d.json('watched_movie').map((m) => m.id).sort(), [1, 2]);
    assert.deepEqual(Object.keys(d.json('watched_episodes_tv_5')).sort(), ['S1E1', 'S1E2']);
  }
});

test('suppression : un titre retiré sur un appareil disparaît de l\'autre', async () => {
  const server = fakeServer();
  const { a, b } = await pairTwo(server, { storage: {
    progress_603: JSON.stringify({ position: 10, duration: 100, timestamp: iso(T - 1000) }),
    continueWatching: JSON.stringify({ movies: [{ id: 603, lastAccessed: iso(T - 1000) }, { id: 604, lastAccessed: iso(T - 2000) }], tv: [] }),
    watched_episodes_tv_5: JSON.stringify({ S1E1: true }),
  } });
  assert.ok(b.json('progress_603'));
  a.clock.t = T + 5000;
  a.store.delete('progress_603');
  a.set('continueWatching', { movies: [{ id: 604, lastAccessed: iso(T - 2000) }], tv: [] });
  a.store.delete('watched_episodes_tv_5');
  await a.api.syncNow();
  await b.api.syncNow();
  assert.equal(b.store.has('progress_603'), false);
  assert.deepEqual(b.json('continueWatching').movies.map((m) => m.id), [604]);
  assert.equal(b.store.has('watched_episodes_tv_5'), false);
  // Et un titre supprimé ne « ressuscite » pas au cycle suivant.
  await a.api.syncNow(); await b.api.syncNow();
  assert.equal(a.store.has('progress_603'), false);
});

test('rien n\'a changé : aucun envoi', async () => {
  const server = fakeServer();
  const { a } = await pairTwo(server, { storage: { progress_603: JSON.stringify({ position: 10, duration: 100, timestamp: iso(T) }) } });
  await a.api.syncNow();
  server.calls.length = 0;
  await a.api.syncNow();
  assert.deepEqual(server.calls, ['GET /v1/items']);
});

test('deux groupes : aucun mélange entre utilisateurs', async () => {
  const server = fakeServer();
  const mine = await pairTwo(server, { storage: { progress_1: JSON.stringify({ position: 1, duration: 9, timestamp: iso(T) }) } });
  const theirs = await pairTwo(server, { storage: { progress_2: JSON.stringify({ position: 2, duration: 9, timestamp: iso(T) }) } });
  for (const d of [mine.a, mine.b, theirs.a, theirs.b]) await d.api.syncNow();
  assert.equal(mine.b.store.has('progress_2'), false);
  assert.equal(theirs.b.store.has('progress_1'), false);
  assert.equal(server.groups.size, 2);
});

test('appareil retiré depuis un autre : il repasse en local et garde son suivi', async () => {
  const server = fakeServer();
  const { a, b } = await pairTwo(server, { storage: { progress_1: JSON.stringify({ position: 1, duration: 9, timestamp: iso(T) }) } });
  const other = (await a.api.devices()).find((d) => !d.current);
  await a.api.removeDevice(other.id);
  assert.equal(await b.api.syncNow(), false);
  assert.equal(b.api.isPaired(), false);
  assert.ok(b.json('progress_1'));
  assert.equal(b.store.has('mewflix_test:sync'), false);
  server.calls.length = 0;
  await b.api.syncNow();
  assert.deepEqual(server.calls, []);
});

test('« ne plus synchroniser » : le suivi reste sur l\'appareil, plus aucun échange', async () => {
  const server = fakeServer();
  const { a, b } = await pairTwo(server, { storage: { progress_1: JSON.stringify({ position: 1, duration: 9, timestamp: iso(T) }) } });
  await b.api.leave();
  assert.equal(b.api.isPaired(), false);
  assert.ok(b.json('progress_1'));
  assert.equal((await a.api.devices()).length, 1);
});

test('code faux : erreur lisible, l\'appareil garde son état', async () => {
  const server = fakeServer();
  const d = device(server);
  await assert.rejects(d.api.join('ZZZZZZ'), (error) => error.code === 'invalid_code');
  assert.equal(d.api.isPaired(), false);
});

test('rejoindre un autre groupe : l\'appareil quitte l\'ancien', async () => {
  const server = fakeServer();
  const first = await pairTwo(server);
  const second = device(server, { name: 'Mac' });
  const { code } = await second.api.createCode();
  await first.b.api.join(code);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal((await first.a.api.devices()).length, 1);
  assert.equal((await second.api.devices()).length, 2);
});

test('panne réseau : le cycle échoue sans rien casser, puis reprend', async () => {
  const server = fakeServer();
  const { a, b } = await pairTwo(server);
  a.set('progress_9', { position: 9, duration: 90, timestamp: iso(T + 1000) });
  const real = server.fetch;
  let down = true;
  const flaky = (...args) => (down ? Promise.reject(new TypeError('network')) : real(...args));
  const offline = device({ fetch: flaky }, { storage: Object.fromEntries(a.store) });
  assert.equal(await offline.api.syncNow(), false);
  assert.equal(offline.api.status().error, 'network');
  down = false;
  assert.equal(await offline.api.syncNow(), true);
  await b.api.syncNow();
  assert.equal(b.json('progress_9').position, 9);
});

test('données reçues invalides : ignorées, jamais écrites n\'importe où', () => {
  const d = device(fakeServer());
  d.api._applyRemote('p:auth_token', { x: 1 }, false);
  d.api._applyRemote('p:progress_evil', { x: 1 }, false);
  d.api._applyRemote('wm:12', { id: 99, title: 'autre' }, false);
  d.api._applyRemote('we:5:../x', { k: 'S1E1' }, false);
  d.api._applyRemote('zz:1', { id: 1 }, false);
  d.api._applyRemote('cm:abc', { id: 1 }, false);
  assert.deepEqual([...d.store.keys()], []);
});

test('entrée trop grosse : laissée de côté, le reste part quand même', async () => {
  const server = fakeServer();
  const a = device(server, { storage: {
    watched_movie: JSON.stringify([{ id: 1, title: 'x'.repeat(4000) }, { id: 2, title: 'ok', addedAt: iso(T) }]),
  } });
  await a.api.createCode();
  await a.api.syncNow();
  const [group] = [...server.groups.values()];
  assert.deepEqual([...group.items.keys()], ['wm:2']);
});

test('code injecté : syntaxe valide, absent sans adresse de serveur, présent via buildSiteTweaks', () => {
  assert.equal(buildDeviceSync({ endpoint: '' }), '');
  assert.equal(buildDeviceSync({ endpoint: 'http://pas-https.example' }), '');
  assert.equal(buildDeviceSync({ endpoint: 'https://x.example/"onload=' }), '');
  const code = buildDeviceSync({ endpoint: 'https://sync.example', deviceName: 'PC' });
  assert.doesNotThrow(() => new Function(code));
  assert.match(code, /__mewflixSync/);
  const without = buildSiteTweaks({ appName: 'MEWFLIX' });
  const withSync = buildSiteTweaks({ appName: 'MEWFLIX', deviceSync: { endpoint: 'https://sync.example', deviceName: 'PC' } });
  assert.doesNotMatch(without, /__mewflixSync/);
  assert.match(withSync, /https:\/\/sync\.example/);
  assert.doesNotThrow(() => new Function(withSync));
});

test('profil MEWFLIX sur le web : drapeaux servis en images, adresse et codes filtrés', () => {
  const ok = buildSiteTweaks({ appName: 'MEWFLIX', localProfile: true, profileFlags: { baseUrl: 'https://cdn.example/flags/1x1/', codes: ['fr', 'gb-sct', 'FR', '../x', 'xyz'] } });
  assert.match(ok, /var WEB_FLAGS = \{"baseUrl":"https:\/\/cdn\.example\/flags\/1x1","codes":\["fr","gb-sct"\]\};/);
  assert.doesNotThrow(() => new Function(ok));
  for (const bad of [null, { baseUrl: 'http://cdn.example', codes: ['fr'] }, { baseUrl: 'https://cdn.example/"onerror=', codes: ['fr'] }, { baseUrl: 'https://cdn.example', codes: 'fr' }]) {
    assert.match(buildSiteTweaks({ appName: 'MEWFLIX', localProfile: true, profileFlags: bad }), /var WEB_FLAGS = null;/);
  }
});
