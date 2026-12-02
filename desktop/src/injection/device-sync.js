'use strict';

/**
 * Synchronisation du suivi entre appareils (sans compte), partagée par l'app
 * de bureau, l'app Android TV et le site web : le même script page est injecté
 * par buildSiteTweaks({ deviceSync }).
 *
 * Serveur : sync/ (Worker Cloudflare, voir sync/README.md).
 *
 * Ce qui est synchronisé — uniquement ce que le site range déjà dans
 * localStorage pour le suivi :
 *  - positions de lecture     `progress_<film>` / `progress_tv_<série>_s<S>_e<E>` ;
 *  - « Reprendre la lecture »  `continueWatching` ({ movies: [...], tv: [...] }) ;
 *  - films et séries vus       `watched_movie`, `watched_tv` ;
 *  - épisodes vus              `watched_episodes_tv_<série>`.
 * Chaque entrée devient un élément indépendant côté serveur : deux appareils
 * qui avancent sur des titres différents ne s'écrasent jamais. Pour un même
 * élément, la modification la plus récente gagne.
 *
 * Tant que l'appareil n'est relié à rien, aucune requête ne part.
 *
 * `deviceSyncRuntime` est écrit en ES5 autonome (il est injecté par
 * `.toString()`), et reçoit son environnement en paramètre pour être testé
 * hors navigateur (tests/deviceSync.test.mjs).
 */

function deviceSyncRuntime(config, env) {
  var ENDPOINT = String(config.endpoint || '').replace(/\/+$/, '');
  var STATE_KEY = String(config.storagePrefix || 'mewflix') + ':sync';
  var DEVICE_NAME = String(config.deviceName || 'Appareil');
  // Site web : plusieurs navigateurs se distinguent par leur système dans la liste.
  if (config.describePlatform) {
    var agent = String((env.navigator && env.navigator.userAgent) || '');
    var platform = /iPhone|iPod/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? 'Android'
      : /Windows/.test(agent) ? 'Windows' : /Macintosh|Mac OS X/.test(agent) ? 'Mac' : /CrOS/.test(agent) ? 'Chromebook' : /Linux/.test(agent) ? 'Linux' : '';
    if (platform) DEVICE_NAME += ' (' + platform + ')';
  }
  var INTERVAL_MS = config.intervalMs || 30000;
  var MAX_ITEM_BYTES = 1900;      // le serveur refuse au-delà de 2048
  var BATCH = 400;                // le serveur accepte 500 éléments par envoi
  var storage;
  try { storage = env.localStorage; } catch (e) { storage = null; }
  if (!ENDPOINT || !storage || typeof env.fetch !== 'function') return null;

  var PROGRESS_KEY = /^progress_(?:tv_\d+_s\d+_e\d+|\d+)$/;
  var EPISODES_KEY = /^watched_episodes_tv_(\d+)$/;
  var LISTS = { watched_movie: 'wm', watched_tv: 'wt' };
  var CONTINUE_KEY = 'continueWatching';

  function now() { return env.Date.now(); }
  function parse(raw, fallback) {
    if (raw == null) return fallback;
    try { var value = JSON.parse(raw); return value == null ? fallback : value; } catch (e) { return fallback; }
  }
  function isObject(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
  function byteLength(text) {
    try { return new env.TextEncoder().encode(text).length; } catch (e) { return text.length * 3; }
  }
  function stamp(value) {
    var time = typeof value === 'string' ? env.Date.parse(value) : NaN;
    return time > 0 ? Math.floor(time) : 0;
  }

  // ---- État local (jeton, curseur, dernière version connue de chaque élément) ----
  function emptyState() { return { token: '', deviceId: '', cursor: 0, shadow: {}, name: DEVICE_NAME, lastSync: 0 }; }
  function loadState() {
    var state = parse(storage.getItem(STATE_KEY), null);
    if (!isObject(state) || typeof state.token !== 'string') return emptyState();
    if (!isObject(state.shadow)) state.shadow = {};
    state.cursor = Number(state.cursor) || 0;
    return state;
  }
  var state = loadState();
  function saveState() {
    try { storage.setItem(STATE_KEY, JSON.stringify(state)); return true; } catch (e) { return false; }
  }
  function forget() {
    state = emptyState();
    try { storage.removeItem(STATE_KEY); } catch (e) { /* stockage refusé */ }
    notify();
  }

  // ---- Lecture du suivi local : { idÉlément: { data, ts } } ----------------------
  // `ts` est la date portée par l'entrée elle-même quand le site en range une.
  function collect() {
    var items = {};
    var keys = [];
    var i;
    for (i = 0; i < storage.length; i++) keys.push(storage.key(i));
    keys.forEach(function (key) {
      if (typeof key !== 'string') return;
      var raw = storage.getItem(key);
      var match;
      if (PROGRESS_KEY.test(key)) {
        var progress = parse(raw, null);
        if (isObject(progress)) items['p:' + key] = { data: progress, ts: stamp(progress.timestamp) };
        return;
      }
      match = EPISODES_KEY.exec(key);
      if (match) {
        var episodes = parse(raw, null);
        if (!isObject(episodes)) return;
        Object.keys(episodes).forEach(function (episode) {
          if (!episodes[episode] || !/^s\d+e\d+$/i.test(episode)) return;
          items['we:' + match[1] + ':' + episode.toLowerCase()] = { data: { k: episode }, ts: 0 };
        });
        return;
      }
      if (LISTS[key]) {
        var list = parse(raw, null);
        if (!Array.isArray(list)) return;
        list.forEach(function (entry) {
          if (!isObject(entry) || !/^\d+$/.test(String(entry.id))) return;
          items[LISTS[key] + ':' + entry.id] = { data: entry, ts: stamp(entry.addedAt) };
        });
        return;
      }
      if (key === CONTINUE_KEY) {
        var resume = parse(raw, null);
        if (!isObject(resume)) return;
        [['movies', 'cm'], ['tv', 'ct']].forEach(function (pair) {
          if (!Array.isArray(resume[pair[0]])) return;
          resume[pair[0]].forEach(function (entry) {
            // Ancien format des films : un simple numéro.
            if (typeof entry === 'number') entry = { id: entry };
            if (!isObject(entry) || !/^\d+$/.test(String(entry.id))) return;
            items[pair[1] + ':' + entry.id] = { data: entry, ts: stamp(entry.lastAccessed) };
          });
        });
      }
    });
    return items;
  }

  // ---- Écriture d'un élément reçu dans le stockage du site -----------------------
  function writeJson(key, value, empty) {
    if (empty) storage.removeItem(key); else storage.setItem(key, JSON.stringify(value));
  }
  function applyRemote(id, data, deleted) {
    var parts = id.split(':');
    var kind = parts[0];
    if (kind === 'p') {
      var progressKey = id.slice(2);
      if (!PROGRESS_KEY.test(progressKey)) return;
      writeJson(progressKey, data, deleted || !isObject(data));
      return;
    }
    if (kind === 'we') {
      if (parts.length !== 3 || !/^\d+$/.test(parts[1]) || !/^s\d+e\d+$/.test(parts[2])) return;
      var episodesKey = 'watched_episodes_tv_' + parts[1];
      var episodes = parse(storage.getItem(episodesKey), {});
      if (!isObject(episodes)) episodes = {};
      Object.keys(episodes).forEach(function (name) { if (name.toLowerCase() === parts[2]) delete episodes[name]; });
      if (!deleted) {
        var name = isObject(data) && typeof data.k === 'string' && data.k.toLowerCase() === parts[2] ? data.k : parts[2].toUpperCase();
        episodes[name] = true;
      }
      writeJson(episodesKey, episodes, Object.keys(episodes).length === 0);
      return;
    }
    var numericId = Number(parts[1]);
    if (parts.length !== 2 || !/^\d+$/.test(parts[1])) return;
    if (!deleted && (!isObject(data) || Number(data.id) !== numericId)) return;
    if (kind === 'wm' || kind === 'wt') {
      var listKey = kind === 'wm' ? 'watched_movie' : 'watched_tv';
      var list = parse(storage.getItem(listKey), []);
      if (!Array.isArray(list)) list = [];
      var index = -1;
      list.forEach(function (entry, position) { if (isObject(entry) && Number(entry.id) === numericId) index = position; });
      if (deleted) { if (index !== -1) list.splice(index, 1); }
      else if (index !== -1) list[index] = data;
      else list.push(data);
      writeJson(listKey, list, false);
      return;
    }
    if (kind === 'cm' || kind === 'ct') {
      var field = kind === 'cm' ? 'movies' : 'tv';
      var resume = parse(storage.getItem(CONTINUE_KEY), {});
      if (!isObject(resume)) resume = {};
      if (!Array.isArray(resume.movies)) resume.movies = [];
      if (!Array.isArray(resume.tv)) resume.tv = [];
      resume[field] = resume[field].filter(function (entry) {
        return (typeof entry === 'number' ? entry : isObject(entry) ? Number(entry.id) : NaN) !== numericId;
      });
      if (!deleted) resume[field].push(data);
      // Le site garde le plus récent en tête.
      resume[field] = resume[field].map(function (entry, position) { return { entry: entry, position: position }; })
        .sort(function (a, b) {
          var diff = stamp(isObject(b.entry) ? b.entry.lastAccessed : '') - stamp(isObject(a.entry) ? a.entry.lastAccessed : '');
          return diff || a.position - b.position;
        }).map(function (wrapped) { return wrapped.entry; });
      writeJson(CONTINUE_KEY, resume, false);
    }
  }

  // ---- Réseau ---------------------------------------------------------------------
  function request(method, path, body, token, keepalive) {
    var headers = {};
    if (token) headers.authorization = 'Bearer ' + token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    var options = { method: method, headers: headers, cache: 'no-store', credentials: 'omit' };
    if (body !== undefined) options.body = JSON.stringify(body);
    if (keepalive) options.keepalive = true;
    return env.fetch(ENDPOINT + path, options).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (response.ok) return data;
        var error = new Error((data && data.error) || 'http_' + response.status);
        error.status = response.status;
        error.code = (data && data.error) || '';
        throw error;
      });
    });
  }
  function authed(method, path, body, keepalive) {
    var token = state.token;
    return request(method, path, body, token, keepalive).catch(function (error) {
      // Appareil retiré depuis un autre : on repasse en mode local, sans rien effacer du suivi.
      if (error.status === 401 && state.token === token) forget();
      throw error;
    });
  }

  // ---- Un cycle : repérer les changements locaux, tirer, pousser -----------------
  function localChanges(current) {
    var changes = {};
    var time = now();
    Object.keys(current).forEach(function (id) {
      var json = JSON.stringify(current[id].data);
      var known = state.shadow[id];
      if (known && !known.d && known.h === json) return;
      if (byteLength(json) > MAX_ITEM_BYTES) return;
      var updatedAt = current[id].ts || time;
      // Une vraie modification locale doit dépasser la version déjà connue.
      if (known && updatedAt <= known.u) updatedAt = current[id].ts ? known.u + 1 : Math.max(time, known.u + 1);
      changes[id] = { id: id, updatedAt: updatedAt, data: current[id].data, json: json };
    });
    Object.keys(state.shadow).forEach(function (id) {
      var known = state.shadow[id];
      if (known.d || current[id]) return;
      changes[id] = { id: id, updatedAt: Math.max(time, known.u + 1), deleted: true };
    });
    return changes;
  }

  function pullAll(changes) {
    function page() {
      return authed('GET', '/v1/items?since=' + state.cursor).then(function (result) {
        var applied = [];
        (result.items || []).forEach(function (item) {
          if (!item || typeof item.id !== 'string') return;
          var known = state.shadow[item.id];
          var pending = changes[item.id];
          // Version locale non encore envoyée et plus récente : elle sera poussée juste après.
          if (pending && pending.updatedAt >= item.updatedAt) return;
          if (known && known.u >= item.updatedAt) return;
          try { applyRemote(item.id, item.data, item.deleted === true); } catch (e) { return; }
          delete changes[item.id];
          state.shadow[item.id] = { u: item.updatedAt, h: '', d: item.deleted ? 1 : 0 };
          applied.push(item.id);
        });
        if (applied.length) {
          // Empreinte relue depuis le stockage : exactement ce que collect() verra ensuite.
          var after = collect();
          applied.forEach(function (id) {
            if (after[id]) state.shadow[id].h = JSON.stringify(after[id].data);
            else if (!state.shadow[id].d) delete state.shadow[id];
          });
        }
        state.cursor = Number(result.cursor) || state.cursor;
        return result.more ? page() : null;
      });
    }
    return page();
  }

  function pushAll(changes, keepalive) {
    var list = Object.keys(changes).map(function (id) { return changes[id]; });
    function next(offset) {
      if (offset >= list.length) return Promise.resolve();
      var slice = list.slice(offset, offset + BATCH);
      var body = { items: slice.map(function (change) {
        return change.deleted ? { id: change.id, updatedAt: change.updatedAt, deleted: true }
          : { id: change.id, updatedAt: change.updatedAt, data: change.data };
      }) };
      return authed('PUT', '/v1/items', body, keepalive).then(function () {
        slice.forEach(function (change) {
          state.shadow[change.id] = { u: change.updatedAt, h: change.deleted ? '' : change.json, d: change.deleted ? 1 : 0 };
        });
        return next(offset + BATCH);
      });
    }
    return next(0);
  }

  var running = null;
  var lastError = '';
  function syncNow() {
    if (!state.token) return Promise.resolve(false);
    if (running) return running;
    var token = state.token;
    var changes;
    try { changes = localChanges(collect()); } catch (e) { return Promise.resolve(false); }
    running = pullAll(changes).then(function () { return pushAll(changes); }).then(function () {
      state.lastSync = now();
      lastError = '';
      return true;
    }).catch(function (error) {
      lastError = (error && (error.code || error.message)) || 'network';
      return false;
    }).then(function (ok) {
      running = null;
      if (state.token === token) saveState();
      notify();
      return ok;
    });
    return running;
  }

  // Fermeture de la page : dernier envoi sans attendre la réponse.
  function flush() {
    if (!state.token || running) return;
    var changes;
    try { changes = localChanges(collect()); } catch (e) { return; }
    var ids = Object.keys(changes);
    if (!ids.length) return;
    var small = {};
    ids.slice(0, 40).forEach(function (id) { small[id] = changes[id]; });
    pushAll(small, true).then(saveState).catch(function () { /* repris au prochain lancement */ });
  }

  // ---- Appairage ------------------------------------------------------------------
  function adopt(result) {
    state = emptyState();
    state.token = result.token;
    state.deviceId = result.deviceId;
    saveState();
    notify();
  }
  function ensureGroup() {
    if (state.token) return Promise.resolve();
    return request('POST', '/v1/groups', { name: DEVICE_NAME }).then(adopt);
  }
  function createCode() {
    return ensureGroup().then(function () { return authed('POST', '/v1/pair/start'); }).then(function (result) {
      syncNow();
      return { code: result.code, expiresAt: result.expiresAt };
    });
  }
  function join(code) {
    var previous = state.token ? { token: state.token, deviceId: state.deviceId } : null;
    return request('POST', '/v1/pair/claim', { code: String(code || ''), name: DEVICE_NAME }).then(function (result) {
      adopt(result);
      // L'appareil quitte son ancien groupe ; son suivi local est fusionné dans le nouveau.
      if (previous && previous.deviceId) request('DELETE', '/v1/devices/' + previous.deviceId, undefined, previous.token).catch(function () {});
      return syncNow();
    });
  }
  function devices() {
    if (!state.token) return Promise.resolve([]);
    return authed('GET', '/v1/devices').then(function (result) { return result.devices || []; });
  }
  function removeDevice(id) {
    return authed('DELETE', '/v1/devices/' + id).then(function () { if (id === state.deviceId) forget(); });
  }
  function leave() {
    if (!state.token) return Promise.resolve();
    return removeDevice(state.deviceId).catch(function (error) { if (error.status !== 401) forget(); });
  }

  var listeners = [];
  function notify() { listeners.slice().forEach(function (listener) { try { listener(); } catch (e) { /* écouteur fautif */ } }); }

  var api = {
    isPaired: function () { return !!state.token; },
    status: function () { return { paired: !!state.token, deviceId: state.deviceId, lastSync: state.lastSync, error: lastError }; },
    createCode: createCode,
    join: join,
    devices: devices,
    removeDevice: removeDevice,
    leave: leave,
    syncNow: syncNow,
    flush: flush,
    onChange: function (listener) { listeners.push(listener); },
    // Exposés pour les tests.
    _collect: collect,
    _applyRemote: applyRemote,
  };

  if (config.autoStart !== false) {
    env.setTimeout(function () { syncNow(); }, 2500);
    env.setInterval(function () {
      if (env.document && env.document.visibilityState === 'hidden') return;
      syncNow();
    }, INTERVAL_MS);
    if (env.document && env.document.addEventListener) {
      env.document.addEventListener('visibilitychange', function () {
        if (env.document.visibilityState === 'hidden') flush(); else syncNow();
      });
    }
    if (env.addEventListener) env.addEventListener('pagehide', flush);
  }
  return api;
}

/**
 * Panneau « Mes appareils » du site (bureau en mode normal, site web). Le mode
 * TV a son propre écran dans tv-app.js, sur la même API `window.__mewflixSync`.
 */
function deviceSyncPanel(config, api, win) {
  var doc = win.document;
  var ACCENT = String(config.accent || '#dbe6f6');
  var APP = String(config.appName || 'MEWFLIX');
  var CSS = [
    '#mfs-open { position: fixed; z-index: 2147482000; right: 16px; bottom: 16px; height: 40px; padding: 0 16px; border-radius: 999px; border: 1px solid rgba(255,255,255,.16); background: #16181d; color: #e9eef6; font: 600 14px system-ui, sans-serif; cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,.45); }',
    '#mfs-open:hover { border-color: ' + ACCENT + '; color: #fff; }',
    '#mfs-back { position: fixed; z-index: 2147483600; inset: 0; background: rgba(0,0,0,.62); display: grid; place-items: center; padding: 16px; }',
    '#mfs-panel { width: min(420px, 100%); max-height: calc(100vh - 32px); overflow-y: auto; box-sizing: border-box; padding: 20px; border-radius: 16px; background: #16181d; border: 1px solid rgba(255,255,255,.1); color: #e9eef6; font: 14px/1.5 system-ui, sans-serif; }',
    '#mfs-panel h2 { margin: 0 0 6px; font-size: 18px; font-weight: 700; color: #fff; }',
    '#mfs-panel p { margin: 0 0 14px; color: rgba(233,238,246,.68); font-size: 13px; }',
    '#mfs-panel button { height: 40px; padding: 0 14px; border-radius: 10px; border: 1px solid rgba(255,255,255,.16); background: transparent; color: #e9eef6; font: 600 14px system-ui, sans-serif; cursor: pointer; }',
    '#mfs-panel button.mfs-main { border: 0; background: ' + ACCENT + '; color: #1a2030; }',
    '#mfs-panel button:disabled { opacity: .5; cursor: default; }',
    '#mfs-panel .mfs-row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }',
    '#mfs-panel .mfs-row > button { flex: 1 1 150px; }',
    '#mfs-panel .mfs-code { margin: 4px 0 6px; text-align: center; font: 800 38px/1.2 ui-monospace, Consolas, monospace; letter-spacing: .14em; color: #fff; overflow-wrap: anywhere; }',
    '#mfs-panel input { width: 100%; box-sizing: border-box; height: 48px; margin-bottom: 10px; padding: 0 12px; border-radius: 10px; border: 1px solid rgba(255,255,255,.16); background: #0f1013; color: #fff; font: 700 22px ui-monospace, Consolas, monospace; letter-spacing: .14em; text-align: center; text-transform: uppercase; outline: none; }',
    '#mfs-panel input:focus { border-color: ' + ACCENT + '; }',
    '#mfs-panel ul { list-style: none; margin: 0 0 12px; padding: 0; }',
    '#mfs-panel li { display: flex; align-items: center; gap: 10px; padding: 8px 0; border-top: 1px solid rgba(255,255,255,.08); }',
    '#mfs-panel li span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '#mfs-panel li small { color: rgba(233,238,246,.55); }',
    '#mfs-panel li button { height: 32px; font-size: 13px; }',
    '#mfs-panel .mfs-msg { min-height: 20px; margin: 4px 0 10px; font-size: 13px; color: ' + ACCENT + '; }',
    '#mfs-panel .mfs-msg.mfs-err { color: #ff9c9c; }',
  ].join('\n');
  var ERRORS = {
    invalid_code: 'Code incorrect ou expiré. Vérifie-le ou affiche-en un nouveau.',
    too_many_requests: 'Trop d’essais. Réessaie dans quelques minutes.',
    too_many_devices: 'Ce groupe a déjà 10 appareils. Retires-en un d’abord.',
  };
  function message(error) {
    return ERRORS[error && error.code] || 'Connexion impossible. Vérifie ta connexion et réessaie.';
  }
  function el(tag, props, children) {
    var node = doc.createElement(tag);
    Object.keys(props || {}).forEach(function (key) {
      if (key === 'text') node.textContent = props[key];
      else if (key === 'click') node.addEventListener('click', props[key]);
      else node.setAttribute(key, props[key]);
    });
    (children || []).forEach(function (child) { if (child) node.appendChild(child); });
    return node;
  }
  function addStyle() {
    if (doc.getElementById('mfs-style')) return;
    var style = el('style', { id: 'mfs-style' });
    style.textContent = CSS;
    (doc.head || doc.documentElement).appendChild(style);
  }

  var back = null;
  var timer = null;
  function close() {
    if (timer) { win.clearInterval(timer); timer = null; }
    if (back) { back.remove(); back = null; }
  }
  function open() {
    addStyle();
    close();
    var panel = el('div', { id: 'mfs-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Mes appareils' });
    back = el('div', { id: 'mfs-back' }, [panel]);
    back.addEventListener('click', function (event) { if (event.target === back) close(); });
    doc.body.appendChild(back);
    home(panel, '');
  }
  function fill(panel, nodes) {
    if (timer) { win.clearInterval(timer); timer = null; }
    panel.textContent = '';
    nodes.forEach(function (node) { if (node) panel.appendChild(node); });
  }
  function msg(text, isError) { return el('div', { class: 'mfs-msg' + (isError ? ' mfs-err' : ''), text: text || '' }); }

  function home(panel, note, isError) {
    var paired = api.isPaired();
    var list = el('ul');
    var info = msg(note, isError);
    var nodes = [
      el('h2', { text: 'Mes appareils' }),
      el('p', { text: paired
        ? 'Ton suivi (reprise de lecture, films et épisodes vus) est partagé entre ces appareils.'
        : 'Relie tes appareils pour retrouver ta reprise de lecture et tes titres vus partout. Aucun compte à créer.' }),
      paired ? list : null,
      info,
      el('div', { class: 'mfs-row' }, [
        el('button', { class: 'mfs-main', type: 'button', text: 'Afficher un code', click: function () { showCode(panel); } }),
        el('button', { type: 'button', text: 'Saisir un code', click: function () { enterCode(panel); } }),
      ]),
      el('div', { class: 'mfs-row' }, [
        paired ? el('button', { type: 'button', text: 'Ne plus synchroniser cet appareil', click: function () {
          api.leave().then(function () { home(panel, 'Cet appareil n’est plus synchronisé. Ton suivi reste dessus.'); });
        } }) : null,
        el('button', { type: 'button', text: 'Fermer', click: close }),
      ]),
    ];
    fill(panel, nodes);
    if (!paired) return;
    api.devices().then(function (devices) {
      if (!list.isConnected) return;
      devices.forEach(function (device) {
        list.appendChild(el('li', null, [
          el('span', { text: device.name }),
          device.current ? el('small', { text: 'cet appareil' })
            : el('button', { type: 'button', text: 'Retirer', click: function () {
              api.removeDevice(device.id).then(function () { home(panel, device.name + ' a été retiré.'); })
                .catch(function (error) { home(panel, message(error), true); });
            } }),
        ]));
      });
    }).catch(function (error) {
      if (!list.isConnected) return;
      if (!api.isPaired()) { home(panel, 'Cet appareil a été retiré depuis un autre.'); return; }
      info.textContent = message(error);
      info.className = 'mfs-msg mfs-err';
    });
  }

  function showCode(panel) {
    var code = el('div', { class: 'mfs-code', text: '······' });
    var info = msg('Création du code…');
    fill(panel, [
      el('h2', { text: 'Relier un autre appareil' }),
      el('p', { text: 'Sur l’autre appareil, ouvre ' + APP + ', va dans « Mes appareils » puis « Saisir un code », et tape :' }),
      code, info,
      el('div', { class: 'mfs-row' }, [el('button', { type: 'button', text: 'Retour', click: function () { home(panel, ''); } })]),
    ]);
    api.createCode().then(function (result) {
      if (!code.isConnected) return;
      code.textContent = result.code.slice(0, 3) + ' ' + result.code.slice(3);
      var known = -1;
      function tick() {
        var left = Math.max(0, Math.round((result.expiresAt - Date.now()) / 60000));
        info.textContent = left > 0 ? 'Valable encore ' + left + ' min, une seule fois.' : 'Code expiré. Reviens en arrière pour en afficher un nouveau.';
        // Dès qu'un appareil de plus apparaît, l'appairage a réussi.
        api.devices().then(function (devices) {
          if (!code.isConnected) return;
          if (known === -1) { known = devices.length; return; }
          if (devices.length > known) home(panel, 'Appareil relié. Le suivi se synchronise.');
        }).catch(function () { /* nouvel essai au prochain passage */ });
      }
      tick();
      timer = win.setInterval(tick, 4000);
    }).catch(function (error) {
      if (code.isConnected) home(panel, message(error), true);
    });
  }

  function enterCode(panel) {
    var input = el('input', { type: 'text', maxlength: '7', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', 'aria-label': 'Code à 6 caractères', placeholder: 'ABC 234' });
    var info = msg('');
    var go = el('button', { class: 'mfs-main', type: 'button', text: 'Relier' });
    function submit() {
      var value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (value.length !== 6) { info.textContent = 'Le code fait 6 caractères.'; info.className = 'mfs-msg mfs-err'; return; }
      go.disabled = true;
      info.textContent = 'Connexion…';
      info.className = 'mfs-msg';
      api.join(value).then(function () {
        if (input.isConnected) home(panel, 'Appareil relié. Le suivi se synchronise.');
      }).catch(function (error) {
        if (!input.isConnected) return;
        go.disabled = false;
        info.textContent = message(error);
        info.className = 'mfs-msg mfs-err';
      });
    }
    go.addEventListener('click', submit);
    input.addEventListener('keydown', function (event) { if (event.key === 'Enter') { event.preventDefault(); submit(); } });
    fill(panel, [
      el('h2', { text: 'Saisir un code' }),
      el('p', { text: 'Sur l’appareil déjà utilisé, ouvre « Mes appareils » puis « Afficher un code », et recopie-le ici.' }),
      input, info,
      el('div', { class: 'mfs-row' }, [go, el('button', { type: 'button', text: 'Retour', click: function () { home(panel, ''); } })]),
    ]);
    input.focus();
  }

  // Bouton d'entrée : pages Paramètres et Profil du site, jamais sous l'interface télé.
  function place() {
    var wanted = /^\/(settings|profile)(\/|$)/.test(win.location.pathname) && !win.__MEWFLIX_TV_ACTIVE__ && !!doc.body;
    var button = doc.getElementById('mfs-open');
    if (!wanted) { if (button) button.remove(); return; }
    if (button) return;
    addStyle();
    doc.body.appendChild(el('button', { id: 'mfs-open', type: 'button', text: 'Mes appareils', click: open }));
  }
  doc.addEventListener('keydown', function (event) { if (event.key === 'Escape' && back) close(); });
  win.setInterval(place, 800);
  api.open = open;
  api.close = close;
}

/**
 * @param {object} options
 * @param {string} options.endpoint       adresse du serveur de synchronisation
 * @param {string} [options.storagePrefix]
 * @param {string} [options.deviceName]   nom donné à cet appareil dans la liste
 * @param {string} [options.appName]
 * @param {string} [options.accent]
 * @param {boolean} [options.panel]       panneau « Mes appareils » du site (défaut : oui)
 * @param {boolean} [options.describePlatform]  ajoute le système au nom (« Navigateur (Windows) »)
 */
function buildDeviceSync({ endpoint, storagePrefix = 'mewflix', deviceName = 'Appareil', appName = 'MEWFLIX', accent = '#dbe6f6', panel = true, describePlatform = false } = {}) {
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(String(endpoint || ''))) return '';
  const config = JSON.stringify({ endpoint, storagePrefix, deviceName, appName, accent, describePlatform });
  return `
  // --- Synchronisation du suivi entre appareils (desktop/src/injection/device-sync.js) ---
  (function deviceSync() {
    if (window.top !== window || window.__mewflixSync) return;
    try {
      var config = ${config};
      var api = (${deviceSyncRuntime.toString()})(config, window);
      if (!api) return;
      window.__mewflixSync = api;
      ${panel ? `(${deviceSyncPanel.toString()})(config, api, window);` : ''}
    } catch (e) { /* la synchronisation ne doit jamais gêner le site */ }
  })();
`;
}

module.exports = { buildDeviceSync, deviceSyncRuntime, deviceSyncPanel };
