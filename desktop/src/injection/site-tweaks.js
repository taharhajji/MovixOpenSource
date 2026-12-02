'use strict';

/**
 * Retouches du site injectées avant tout script de la page, partagées entre
 * l'app de bureau (bridge-runtime.js) et l'app iOS/Android (générées dans
 * app/src/injection/site-tweaks-source.ts par apple/ios/apply-branding.mjs).
 *
 * Chaque retouche est indépendante et gardée par une option :
 *  - localVip         : statut VIP côté interface (clé `is_vip` épinglée) ;
 *  - hideSiteBranding : logo/intro cachés, « MOVIX » remplacé par le nom de l'app ;
 *  - adPopupAutoExpr  : expression JS évaluée dans la page ; vraie, le popup
 *                       « voir une pub » passe en mode auto (réglage du site) ;
 *  - swiftfluxSource  : 'last' relègue la source SwiftFlux (la seule dont la
 *                       lecture exige une vérification Turnstile côté API) en
 *                       fin de priorité, 'off' la désactive, 'keep' ne touche
 *                       à rien.
 *
 * Le code produit est du JS ES5 autonome (pas de dépendance au pont natif,
 * sauf ce que `adPopupAutoExpr` référence).
 */

const { buildDeviceSync } = require('./device-sync');

const DEFAULT_TOP_LEVEL_ORDER = [
  'nexus_hls', 'swiftflux', 'bravo', 'mp4', 'darkino',
  'fstream', 'omega', 'wiflix', 'j1f', 'swiftflow', 'viper', 'coflix',
  'custom', 'frembed', 'vox', 'kisskh', 'vostfr',
];
const DEFAULT_HOSTER_ORDER = [
  'voe', 'vidmoly', 'vidzy', 'uqload', 'sibnet', 'veev', 'doodstream',
  'lulustream', 'vidara',
  'seekstreaming', 'smoothpre', 'minochinos', 'darkibox',
  'supervideo', 'dropload', 'oneupload', 'fsvid',
];
const LANGUAGE_IDS = ['vf', 'vostfr', 'vj', 'va', 'vkr', 'vcn'];
const DEFAULT_ANIME_HOSTER_ORDER = ['vidmoly', 'sibnet', 'smoothpre', 'seekstreaming', 'minochinos'];

function buildLocalVip() {
  return `
  // --- Statut VIP local ------------------------------------------------------------
  // Le site lit son statut VIP dans localStorage ('is_vip' === 'true') et le
  // révoque dès que la vérification serveur échoue ou qu'aucun code n'est
  // enregistré. On épingle la clé au niveau du prototype Storage : toute
  // lecture rend 'true', toute écriture ou suppression est ignorée. Ce que
  // l'API sert uniquement aux vrais codes (x-access-key) n'est pas concerné.
  (function pinLocalVip() {
    var KEY = 'is_vip';
    try {
      var proto = Storage.prototype;
      var getItem = proto.getItem, setItem = proto.setItem, removeItem = proto.removeItem;
      var isLocal = function(storage) { try { return storage === window.localStorage; } catch (e) { return false; } };
      proto.getItem = function(key) {
        if (key === KEY && isLocal(this)) return 'true';
        return getItem.apply(this, arguments);
      };
      proto.setItem = function(key, value) {
        if (key === KEY && isLocal(this)) return setItem.call(this, KEY, 'true');
        return setItem.apply(this, arguments);
      };
      proto.removeItem = function(key) {
        if (key === KEY && isLocal(this)) return undefined;
        return removeItem.apply(this, arguments);
      };
      setItem.call(window.localStorage, KEY, 'true');
      window.__ORBIT_LOCAL_VIP__ = true;
    } catch (e) {}
  })();
`;
}

function buildHideBranding(brandIconUrl) {
  return `
  // --- Marque du site masquée dans la page -------------------------------------
  // Images de logo et intro animée cachées par CSS ; texte « MOVIX » du header
  // et du footer remplacé par le nom de l'app, rejoué dans le callback du
  // MutationObserver (microtâche, avant le rendu : aucun flash).
  (function hideSiteBranding() {
    // Le logo du site est tantôt un texte « MOVIX », tantôt un SVG
    // (span[data-movix-logo] > svg[aria-label="Movix"]) : les deux sont traités.
    var CSS = [
      'img[src*="/movix"], img[alt*="movix" i], .bb-logo { display: none !important; }',
      '[data-movix-logo], svg[aria-label*="movix" i] { display: none !important; }',
      '.orbit-brand-icon { width: 1.55em; height: 1.55em; border-radius: 24%; margin-right: .45em; vertical-align: middle; box-shadow: 0 2px 10px rgba(0,0,0,.35); flex: none; }',
      '.orbit-brand { display: inline-flex; align-items: center; font-weight: 800; letter-spacing: 0.08em; font-size: 1.5rem; line-height: 1; color: ' + ACCENT + '; }',
    ].join('\\n');
    var BRAND_RE = /^(\\s*)movix(\\s*)$/i;
    var BRAND_ANY_RE = /movix/gi;
    var scheduled = false;
    var BRAND_ICON = ${JSON.stringify(String(brandIconUrl || ''))};

    function addStyle() {
      if (document.getElementById('orbit-site-branding')) return true;
      var parent = document.head || document.documentElement;
      if (!parent) return false;
      var style = document.createElement('style');
      style.id = 'orbit-site-branding';
      style.textContent = CSS;
      parent.appendChild(style);
      return true;
    }

    function scrubTextNodes(root) {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      var node;
      while ((node = walker.nextNode())) {
        var value = node.nodeValue || '';
        var match = BRAND_RE.exec(value);
        if (match) {
          // Logo texte seul : respecte la casse (MOVIX → MEWFLIX) et prend la couleur accent.
          var original = value.trim();
          var replacement = original === original.toUpperCase() ? APP_NAME.toUpperCase() : APP_NAME;
          node.nodeValue = match[1] + replacement + match[2];
          var el = node.parentElement;
          if (el && /text-red/.test(el.className || '')) el.style.color = ACCENT;
        } else if (BRAND_ANY_RE.test(value)) {
          // Phrases du pied de page (« À propos de Movix », « © 2026 Movix ») : marque remplacée dans le texte.
          BRAND_ANY_RE.lastIndex = 0;
          node.nodeValue = value.replace(BRAND_ANY_RE, APP_NAME);
        }
        BRAND_ANY_RE.lastIndex = 0;
      }
    }

    // Le titre du document est réécrit par le site à chaque page (« Accueil -
    // Movix ») : on y remplace la marque aussi.
    function scrubTitle() {
      try {
        var t = document.title;
        if (/movix/i.test(t)) document.title = t.replace(/movix/gi, APP_NAME);
      } catch (e) {}
    }

    // Logo SVG : le lien du logo reçoit le nom de l'app en texte, une seule fois.
    function placeWordmark() {
      var links = document.querySelectorAll('header a[href="/"], footer a[href="/"]');
      for (var i = 0; i < links.length; i++) {
        var link = links[i];
        if (!link.querySelector('[data-movix-logo], svg[aria-label*="movix" i]')) continue;
        if (link.querySelector('.orbit-brand')) continue;
        var mark = document.createElement('span');
        mark.className = 'orbit-brand';
        mark.textContent = APP_NAME.toUpperCase();
        link.appendChild(mark);
      }
    }

    // Icône de la marque devant le nom, dans le lien d'accueil de l'en-tête
    // (nom en texte, ou SVG du site remplacé par .orbit-brand).
    function placeIcon() {
      if (!BRAND_ICON) return;
      var links = document.querySelectorAll('header a[href="/"]');
      for (var i = 0; i < links.length; i++) {
        var link = links[i];
        if (link.querySelector('.orbit-brand-icon')) continue;
        var text = (link.textContent || '').replace(/ +/g, ' ').trim();
        if (text.toUpperCase() !== APP_NAME.toUpperCase()) continue;
        var img = document.createElement('img');
        img.className = 'orbit-brand-icon';
        img.src = BRAND_ICON;
        img.alt = '';
        img.decoding = 'async';
        link.style.display = 'inline-flex';
        link.style.alignItems = 'center';
        link.insertBefore(img, link.firstChild);
      }
    }

    // Dons : liens vers la page de don et boutons « Faire un don / Soutenir / Donner ».
    var DONATE_RE = /^(faire un don|donner|soutenir(\\s+\\S+)?|make a donation|donate|support(\\s+\\S+)?)$/i;
    // Boutons communautaires sans lien (« Canal Telegram (t.me/…) », « Rejoindre Discord »…).
    var COMMUNITY_RE = /telegram|t\.me\\/|discord/i;
    function hideDonations() {
      var nodes = document.querySelectorAll('a[href*="/vip/don"], a[href*="/don"], a, button');
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (el.getAttribute('data-orbit-hidden')) continue;
        var href = el.getAttribute('href') || '';
        var text = (el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (/\\/vip\\/don/.test(href) || DONATE_RE.test(text) || (el.tagName === 'BUTTON' && COMMUNITY_RE.test(text))) {
          el.style.setProperty('display', 'none', 'important');
          el.setAttribute('data-orbit-hidden', '1');
        }
      }
    }

    // Page « À propos » : le récit du site est remplacé par une seule ligne.
    var ABOUT_TEXT = ${JSON.stringify('Fait par Tahar le super bg')};
    function overrideAbout() {
      if (location.pathname.replace(/\\/+$/, '') !== '/about') return;
      var containers = document.querySelectorAll('.container.mx-auto');
      for (var i = 0; i < containers.length; i++) {
        var c = containers[i];
        if (c.closest('header, footer')) continue;
        if (c.querySelector('.orbit-about')) return;
        if (!c.querySelector('a[href="/"]')) continue;
        c.innerHTML = '<div class="orbit-about" style="min-height:70vh;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:20px;padding:40px 16px">'
          + '<div style="font-size:2rem;font-weight:800;letter-spacing:0.12em;color:' + ACCENT + '">' + APP_NAME.toUpperCase() + '</div>'
          + '<div style="font-size:1.25rem;color:#fff">' + ABOUT_TEXT + '</div>'
          + '<a href="/" style="margin-top:12px;color:' + ACCENT + ';text-decoration:underline">Retour à l’accueil</a>'
          + '</div>';
        return;
      }
    }

    function scrub() {
      addStyle();
      scrubTitle();
      placeWordmark();
      placeIcon();
      hideDonations();
      overrideAbout();
      var roots = document.querySelectorAll('header, footer');
      for (var i = 0; i < roots.length; i++) scrubTextNodes(roots[i]);
    }

    // Reste de la page (textes des pages VIP, aide, conditions…) : passe différée
    // au prochain frame, une seule par rafale de mutations, header/footer exclus.
    var bodyPassPending = false;
    var bodyQueue = [];
    var bodyQueueWhole = true;
    function scrubRoot(root) {
      if (!root || root.nodeType !== 1) return;
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: function(node) {
          var p = node.parentElement;
          if (!p || p.closest('header, footer, script, style, textarea, input')) return NodeFilter.FILTER_REJECT;
          return BRAND_ANY_RE.test(node.nodeValue || '') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        }
      });
      var node;
      while ((node = walker.nextNode())) {
        BRAND_ANY_RE.lastIndex = 0;
        node.nodeValue = node.nodeValue.replace(BRAND_ANY_RE, APP_NAME);
      }
      BRAND_ANY_RE.lastIndex = 0;
    }
    // Seuls les sous-arbres touchés sont parcourus (le corps entier une fois).
    function scrubBodyText() {
      bodyPassPending = false;
      if (!document.body) return;
      var roots = bodyQueueWhole ? [document.body] : bodyQueue;
      bodyQueue = [];
      bodyQueueWhole = false;
      for (var i = 0; i < roots.length; i++) scrubRoot(roots[i]);
    }
    function queueMutations(mutations) {
      if (bodyQueueWhole || !mutations) return;
      for (var i = 0; i < mutations.length && bodyQueue.length < 200; i++) {
        var m = mutations[i];
        if (m.type === 'characterData') { if (m.target.parentElement) bodyQueue.push(m.target.parentElement); continue; }
        for (var j = 0; j < m.addedNodes.length; j++) {
          var n = m.addedNodes[j];
          bodyQueue.push(n.nodeType === 1 ? n : n.parentElement);
        }
      }
      if (bodyQueue.length >= 200) { bodyQueueWhole = true; bodyQueue = []; }
    }
    function scheduleBodyPass() {
      if (bodyPassPending) return;
      bodyPassPending = true;
      // rAF ne tourne pas dans un onglet en arrière-plan : un minuteur prend le relais.
      var done = false;
      var run = function() { if (done) return; done = true; scrubBodyText(); };
      requestAnimationFrame(run);
      setTimeout(run, 80);
    }

    function schedule(mutations) {
      if (scheduled) return;
      scheduled = true;
      try { scrub(); } finally { scheduled = false; }
      queueMutations(mutations);
      scheduleBodyPass();
    }

    if (!addStyle()) {
      new MutationObserver(function(_m, observer) {
        if (addStyle()) observer.disconnect();
      }).observe(document, { childList: true });
    }
    var start = function() {
      scrub();
      scheduleBodyPass();
      new MutationObserver(schedule).observe(document.documentElement, {
        childList: true, subtree: true, characterData: true
      });
    };
    if (document.documentElement) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
  })();
`;
}

function buildAdPopupAuto(expr, storagePrefix) {
  return `
  // --- Popup « voir une pub avant de regarder » --------------------------------
  // Le site propose un mode « auto » pour ce popup (réglage Intermission) :
  // rien n'est affiché, le lien pub est ouvert en arrière-plan (neutralisé par
  // l'app) et la lecture démarre. Forcé avant que le site ne lise le réglage ;
  // le réglage précédent est mémorisé et restauré si la condition retombe.
  (function syncAdPopupMode() {
    var KEY = 'settings_ad_popup_mode';
    var MARK = ${JSON.stringify(`${storagePrefix}:ad_popup_forced`)};
    try {
      var forced = !!(${expr});
      var current = localStorage.getItem(KEY);
      if (forced) {
        if (current !== 'auto') {
          localStorage.setItem(MARK, current === null ? '' : current);
          localStorage.setItem(KEY, 'auto');
        }
      } else if (localStorage.getItem(MARK) !== null) {
        var previous = localStorage.getItem(MARK);
        if (previous) localStorage.setItem(KEY, previous);
        else localStorage.removeItem(KEY);
        localStorage.removeItem(MARK);
      }
    } catch (e) {}
  })();
`;
}

function buildSwiftfluxDemotion(mode) {
  return `
  // --- Source SwiftFlux reléguée ------------------------------------------------
  // La lecture SwiftFlux passe par une vérification Turnstile (« je ne suis pas
  // un robot ») exigée par l'API, même pour les admins. Pour que les films
  // démarrent sans cette étape, la source est placée en dernière position de
  // l'ordre de priorité du site (réglage « Sources »), ${mode === 'off' ? 'et désactivée' : 'mais reste disponible si rien d’autre n’existe'}.
  (function demoteSwiftflux() {
    var KEY = 'settings_source_priority_prefs';
    var MODE = ${JSON.stringify(mode)};
    var TOP = ${JSON.stringify(DEFAULT_TOP_LEVEL_ORDER)};
    var HOSTERS = ${JSON.stringify(DEFAULT_HOSTER_ORDER)};
    var LANGS = ${JSON.stringify(LANGUAGE_IDS)};
    var ANIME_HOSTERS = ${JSON.stringify(DEFAULT_ANIME_HOSTER_ORDER)};
    function defaults() {
      return {
        version: 4,
        categories: {
          moviesTv: {
            sourceOrder: TOP.map(function(id) { return { id: id, enabled: true }; }),
            hosterOrder: HOSTERS.slice(),
            languageOrder: LANGS.map(function(id) { return { id: id, enabled: id === 'vf' || id === 'vostfr' }; }),
            overrides: {}, pinnedSource: null, pinnedHoster: null, pinnedLanguage: null
          },
          anime: {
            languageOrder: LANGS.map(function(id) { return { id: id, enabled: true }; }),
            hosterOrder: ANIME_HOSTERS.slice(),
            overrides: {}, pinnedLanguage: null, pinnedHoster: null
          }
        },
        customHosters: [], patternOverrides: {}, updatedAt: Date.now()
      };
    }
    try {
      var raw = localStorage.getItem(KEY);
      var prefs = null;
      try { prefs = raw ? JSON.parse(raw) : null; } catch (e) { prefs = null; }
      // Un ancien schéma est laissé au site, qui le migre ; on repassera.
      if (prefs && prefs.version && prefs.version !== 4) return;
      var valid = prefs && prefs.version === 4 && prefs.categories && prefs.categories.moviesTv
        && Array.isArray(prefs.categories.moviesTv.sourceOrder)
        && prefs.categories.anime && Array.isArray(prefs.categories.anime.languageOrder);
      if (!valid) prefs = defaults();
      var tv = prefs.categories.moviesTv;
      var order = tv.sourceOrder;
      var idx = -1;
      for (var i = 0; i < order.length; i++) if (order[i] && order[i].id === 'swiftflux') idx = i;
      var wantEnabled = MODE !== 'off';
      var alreadyLast = idx === order.length - 1 && order[idx].enabled === wantEnabled;
      var pinned = tv.pinnedSource && tv.pinnedSource.id === 'swiftflux';
      if (alreadyLast && !pinned && raw) return;
      var entry = idx >= 0 ? order.splice(idx, 1)[0] : { id: 'swiftflux', enabled: true };
      entry.enabled = wantEnabled;
      order.push(entry);
      if (pinned) tv.pinnedSource = null;
      prefs.updatedAt = Date.now();
      localStorage.setItem(KEY, JSON.stringify(prefs));
      // Si le dernier lecteur mémorisé était SwiftFlux, il serait repris en
      // priorité (réglage « reprendre le dernier lecteur », clé playerLastId).
      try {
        var last = localStorage.getItem('playerLastId');
        if (last && /swiftflux/i.test(last)) localStorage.removeItem('playerLastId');
      } catch (e) {}
    } catch (e) {}
  })();
`;
}

function buildCommunityLinksHiding() {
  return `
  // --- Liens communauté / développeurs masqués -----------------------------------
  // Telegram, code source GitHub, liste des miroirs, bloc « Rejoignez la
  // communauté », colonne « Communauté » du pied de page et section « Conçu
  // avec » (technologies). Sélecteurs sur les href et la structure, rejoués
  // par le navigateur lui-même (CSS), donc valables après chaque re-rendu.
  (function hideCommunityLinks() {
    var CSS = [
      'a[href*="t.me/"], a[href*="telegram"], a[href*="github.com"], a[href*="movix.online"], a[href*="matrix.to"] { display: none !important; }',
      // Bloc « Rejoignez la communauté » (Matrix) : carte entière, pas seulement le bouton.
      'div:has(> div.grid a[href*="matrix.to"]), li:has(> a[href*="matrix.to"]) { display: none !important; }',
      'li:has(> a[href*="t.me/"]), li:has(> a[href*="telegram"]), li:has(> a[href*="github.com"]), li:has(> a[href*="movix.online"]) { display: none !important; }',
      'footer nav > div:has(a[href*="t.me/"]) { display: none !important; }',
      'section[aria-labelledby="footer-technologies"] { display: none !important; }',
      'div:has(> div.grid > a[href*="t.me/"]) { display: none !important; }',
      'a[href*="/extension"], li:has(> a[href*="/extension"]), a[href="/app"], li:has(> a[href="/app"]) { display: none !important; }',
      // Pied de page : après le copyright, les lignes « développé avec… » et crédits.
      'footer div.border-t > p:not(:first-child) { display: none !important; }',
    ].join('\\n');
    function addStyle() {
      if (document.getElementById('orbit-community-links')) return true;
      var parent = document.head || document.documentElement;
      if (!parent) return false;
      var style = document.createElement('style');
      style.id = 'orbit-community-links';
      style.textContent = CSS;
      parent.appendChild(style);
      return true;
    }
    if (!addStyle()) {
      new MutationObserver(function(_m, observer) {
        if (addStyle()) observer.disconnect();
      }).observe(document, { childList: true });
    }
  })();
`;
}

function buildIframeSandbox(exemptHosts) {
  return `
  // --- Lecteurs en iframe : bac à sable -------------------------------------------
  // Les lecteurs tiers (DoodStream, FStream, Wiflix…) ouvrent des popups
  // (window.open) ou redirigent la page parente (top.location) vers des régies.
  // Un iframe en bac à sable sans allow-popups ni allow-top-navigation en est
  // incapable, au niveau du navigateur. allow-scripts + allow-same-origin
  // laissent le lecteur fonctionner normalement. Les iframes du site lui-même
  // et quelques services (Turnstile, YouTube) sont exemptés.
  (function sandboxEmbeds() {
    if (typeof HTMLIFrameElement === 'undefined' || typeof Element === 'undefined') return;
    // allow-popups : sans lui, plusieurs hébergeurs refusent de lire
    // (« Sandbox not allowed »). Les popups ouverts héritent du bac à sable et
    // ne peuvent toujours pas rediriger la page ; la navigation du cadre
    // parent reste interdite.
    var SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-presentation allow-popups allow-orientation-lock allow-pointer-lock';
    var EXEMPT = ${JSON.stringify(exemptHosts)};
    var MARK = 'data-orbit-sandbox';
    function exempt(hostname) {
      for (var i = 0; i < EXEMPT.length; i++) {
        if (hostname === EXEMPT[i] || hostname.slice(-EXEMPT[i].length - 1) === '.' + EXEMPT[i]) return true;
      }
      return false;
    }
    function shouldSandbox(src) {
      try {
        var u = new URL(String(src || ''), location.href);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        if (u.origin === location.origin) return false;
        return !exempt(u.hostname);
      } catch (e) { return false; }
    }
    var rawSetAttribute = Element.prototype.setAttribute;
    var rawRemoveAttribute = Element.prototype.removeAttribute;
    function reconcile(frame, src) {
      if (shouldSandbox(src)) {
        if (!frame.hasAttribute('sandbox')) {
          rawSetAttribute.call(frame, 'sandbox', SANDBOX);
          rawSetAttribute.call(frame, MARK, '1');
        }
      } else if (frame.getAttribute(MARK) === '1') {
        rawRemoveAttribute.call(frame, 'sandbox');
        rawRemoveAttribute.call(frame, MARK);
      }
    }
    // src posé avant chargement : propriété et attribut interceptés.
    var desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
    if (desc && desc.set) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function(value) { reconcile(this, value); return desc.set.call(this, value); }
      });
    }
    Element.prototype.setAttribute = function(name, value) {
      if (this.tagName === 'IFRAME' && String(name).toLowerCase() === 'src') reconcile(this, value);
      return rawSetAttribute.apply(this, arguments);
    };
    // iframes insérés déjà chargés (innerHTML) : bac à sable puis rechargement.
    function sweep(root) {
      var frames = root.tagName === 'IFRAME' ? [root] : (root.querySelectorAll ? root.querySelectorAll('iframe') : []);
      for (var i = 0; i < frames.length; i++) {
        var f = frames[i];
        var src = f.getAttribute('src') || '';
        if (src && shouldSandbox(src) && !f.hasAttribute('sandbox')) {
          rawSetAttribute.call(f, 'sandbox', SANDBOX);
          rawSetAttribute.call(f, MARK, '1');
          rawSetAttribute.call(f, 'src', src);
        }
      }
    }
    function start() {
      sweep(document.documentElement);
      new MutationObserver(function(mutations) {
        for (var m = 0; m < mutations.length; m++) {
          var added = mutations[m].addedNodes;
          for (var n = 0; n < added.length; n++) if (added[n].nodeType === 1) sweep(added[n]);
        }
      }).observe(document.documentElement, { childList: true, subtree: true });
    }
    if (document.documentElement) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
  })();
`;
}

function buildPopupNeutralizer(safeHosts) {
  return `
  // --- Popups vers l'extérieur neutralisés (version web, sans pont natif) -------
  // Les régies ouvrent leurs liens par window.open : hors du site et des hôtes
  // sûrs (support, réseaux), la page reçoit une fenêtre factice et rien ne
  // s'ouvre. Les flux « voir une pub » se valident sans pub.
  (function neutralizeExternalPopups() {
    var SAFE = ${JSON.stringify(safeHosts)};
    function safeHost(hostname) {
      hostname = String(hostname || '').toLowerCase();
      for (var i = 0; i < SAFE.length; i++) {
        if (hostname === SAFE[i] || hostname.slice(-SAFE[i].length - 1) === '.' + SAFE[i]) return true;
      }
      return false;
    }
    function external(url) {
      try {
        var absolute = new URL(String(url == null ? '' : url), location.href);
        return (absolute.protocol === 'http:' || absolute.protocol === 'https:')
          && absolute.origin !== location.origin && !safeHost(absolute.hostname) ? absolute : null;
      } catch (e) { return null; }
    }
    var nativeOpen = typeof window.open === 'function' ? window.open.bind(window) : null;
    window.open = function(url, target, features) {
      var absolute = external(url);
      if (absolute) {
        var fake = { closed: false, close: function() { fake.closed = true; }, focus: function() {}, blur: function() {},
          postMessage: function() {}, location: { href: absolute.href }, opener: null };
        return fake;
      }
      return nativeOpen ? nativeOpen(url, target, features) : null;
    };
    // Liens cliqués vers l'extérieur (régies posées en <a target="_blank">,
    // redirections au clic sur un lecteur) : ignorés, sauf hôtes sûrs.
    document.addEventListener('click', function(event) {
      var anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!anchor) return;
      if (external(anchor.getAttribute('href'))) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    document.addEventListener('auxclick', function(event) {
      var anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (anchor && external(anchor.getAttribute('href'))) event.preventDefault();
    }, true);
  })();
`;
}

// Sources « lecteurs embed » du site : iframes de lecteurs tiers (Frembed,
// Omega, Multi, FStream, Lynx, SwiftFlow, Viper, Coflix, Vox, KissKH, VOSTFR…).
const EMBED_SOURCE_IDS = [
  'fstream', 'omega', 'wiflix', 'j1f', 'swiftflow', 'viper', 'coflix',
  'custom', 'frembed', 'vox', 'kisskh', 'vostfr',
];

function buildEmbedSourcesOff(storagePrefix, exemptHosts) {
  return `
  // --- Lecteurs embed désactivés (version web) ---------------------------------
  // Les lecteurs tiers en iframe portent leurs propres publicités (bannières
  // dans l'image, « installez tel navigateur »…), impossibles à retirer de
  // l'extérieur. Par défaut ils sont désactivés dans l'ordre de priorité du
  // site (jamais choisis automatiquement) et leur section disparaît du
  // panneau Paramètres. L'utilisateur peut les autoriser depuis l'écran
  // MEWFLIX « pas de source sans pub » (clé <prefixe>:embeds_mode = on) ;
  // le réglage est relu à chaque chargement, dans les deux sens.
  (function gateEmbedSources() {
    var KEY = 'settings_source_priority_prefs';
    var MODE_KEY = ${JSON.stringify(storagePrefix + ':embeds_mode')};
    var EMBEDS = ${JSON.stringify(EMBED_SOURCE_IDS)};
    function isEmbed(id) { return EMBEDS.indexOf(id) >= 0; }
    var allowed = false;
    try { allowed = localStorage.getItem(MODE_KEY) === 'on'; } catch (e) {}
    function applyMode(on) {
      try {
        var raw = localStorage.getItem(KEY);
        var prefs = raw ? JSON.parse(raw) : null;
        var tv = prefs && prefs.categories && prefs.categories.moviesTv;
        if (tv && Array.isArray(tv.sourceOrder)) {
          for (var i = 0; i < tv.sourceOrder.length; i++) {
            var entry = tv.sourceOrder[i];
            if (entry && isEmbed(entry.id)) entry.enabled = !!on;
          }
          if (!on && tv.pinnedSource && isEmbed(tv.pinnedSource.id)) tv.pinnedSource = null;
          prefs.updatedAt = Date.now();
          localStorage.setItem(KEY, JSON.stringify(prefs));
        }
        if (!on) {
          var last = localStorage.getItem('playerLastId');
          if (last && isEmbed(String(last).split('_')[0])) localStorage.removeItem('playerLastId');
        }
      } catch (e) {}
    }
    // Partagé avec les extras de la version web (écran « pas de source sans pub »).
    window.__orbitEmbeds = {
      allowed: allowed,
      exemptHosts: ${JSON.stringify(exemptHosts || [])},
      setMode: function(on) {
        try { if (on) localStorage.setItem(MODE_KEY, 'on'); else localStorage.removeItem(MODE_KEY); } catch (e) {}
        applyMode(on);
      }
    };
    applyMode(allowed);
    if (allowed) return;

    // Section « Lecteurs Embed » du panneau Paramètres du lecteur.
    // Sans antislash : la chaîne passe par un gabarit JS puis par le build web.
    var EMBED_HEADING_RE = /^ *lecteurs? +embed *$/i;
    var pending = false;
    function hideEmbedGroups() {
      pending = false;
      var headings = document.querySelectorAll('h4');
      for (var i = 0; i < headings.length; i++) {
        var h = headings[i];
        if (!EMBED_HEADING_RE.test(h.textContent || '')) continue;
        var group = h.parentElement && h.parentElement.parentElement;
        if (group && !group.getAttribute('data-orbit-hidden')) {
          group.style.setProperty('display', 'none', 'important');
          group.setAttribute('data-orbit-hidden', 'embed');
        }
      }
    }
    function schedule() {
      if (pending) return;
      pending = true;
      setTimeout(hideEmbedGroups, 50);
    }
    var start = function() {
      hideEmbedGroups();
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
  })();
`;
}

function buildThemeInjection(css) {
  return `
  // --- Thème MEWFLIX (app de bureau) ---------------------------------------
  // Le site en ligne garde sa palette rouge : ces règles, extraites du build
  // web déjà recoloré (web/scripts/extract-theme-css.mjs), sont posées en fin
  // de <body>, donc après toutes les feuilles du site, même chargées plus tard.
  (function applyTheme() {
    var CSS = ${JSON.stringify(String(css))};
    function place() {
      if (document.getElementById('orbit-theme')) return true;
      var parent = document.body;
      if (!parent) return false;
      var style = document.createElement('style');
      style.id = 'orbit-theme';
      style.textContent = CSS;
      parent.appendChild(style);
      return true;
    }
    if (!place()) document.addEventListener('DOMContentLoaded', place, { once: true });
    // Si le site remplace le corps de page, la feuille revient.
    new MutationObserver(function() {
      if (document.body && !document.getElementById('orbit-theme')) place();
    }).observe(document.documentElement, { childList: true });
  })();
`;
}

function buildNavShortcut({ label, href }) {
  return `
  // --- Raccourci de navigation (TV en direct) ---------------------------------
  // Un lien « TV » après « Anime », dans la barre du haut et dans le menu
  // mobile : copie du style du lien Anime, icône télé, navigation SPA par
  // popstate (React Router écoute cet événement).
  (function addNavShortcut() {
    var LABEL = ${JSON.stringify(String(label))};
    var HREF = ${JSON.stringify(String(href))};
    var TV_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg>';
    function go(event) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button === 1) return;
      event.preventDefault();
      if (location.pathname === HREF) return;
      history.pushState({}, '', HREF);
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    }
    function place() {
      var anchors = document.querySelectorAll('a[href="/anime"]');
      for (var i = 0; i < anchors.length; i++) {
        var anime = anchors[i];
        var next = anime.nextElementSibling;
        if (next && next.getAttribute && next.getAttribute('data-orbit-nav') === HREF) continue;
        if (anime.closest('[data-orbit-nav]')) continue;
        var link = document.createElement('a');
        link.href = HREF;
        link.className = anime.className;
        link.setAttribute('data-orbit-nav', HREF);
        var sized = anime.querySelector('svg');
        link.innerHTML = TV_SVG + '<span>' + LABEL + '</span>';
        var svg = link.querySelector('svg');
        if (sized) { svg.setAttribute('width', sized.getAttribute('width') || '16'); svg.setAttribute('height', sized.getAttribute('height') || '16'); if (sized.getAttribute('class')) svg.setAttribute('class', sized.getAttribute('class')); }
        var animeSpan = anime.querySelector('span');
        if (animeSpan && animeSpan.className) link.querySelector('span').className = animeSpan.className;
        link.addEventListener('click', go);
        anime.parentNode.insertBefore(link, anime.nextSibling);
      }
      var mine = document.querySelectorAll('a[data-orbit-nav="' + HREF + '"]');
      for (var j = 0; j < mine.length; j++) mine[j].setAttribute('aria-current', location.pathname === HREF ? 'page' : 'false');
    }
    var pending = false;
    function schedule() { if (pending) return; pending = true; setTimeout(function() { pending = false; place(); }, 60); }
    var start = function() {
      place();
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
      window.addEventListener('popstate', schedule);
    };
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
  })();
`;
}

function buildMediaRelay(relayPath, hosts) {
  return `
  // --- Relais média (version web) -------------------------------------------
  // Le CDN de certaines sources HLS refuse les requêtes dont l'Origin n'est pas
  // un domaine Movix (403). Pour ces hôtes, chaque requête du lecteur (XHR de
  // hls.js, fetch, src natif <video>) est détournée vers le relais du site,
  // qui va chercher le flux sans Origin et réécrit les playlists.
  (function relayBlockedMedia() {
    var RELAY = ${JSON.stringify(String(relayPath))};
    // Chemin relatif (/media, relais du site) ou adresse absolue (relais sur un
    // autre domaine, pour que la vidéo ne transite pas par l'hébergeur du site).
    var RELAY_BASE = /^https?:\\/\\//i.test(RELAY) ? RELAY.replace(/\\/+$/, '') : location.origin + RELAY;
    var HOSTS = ${JSON.stringify(hosts)};
    function hostMatch(hostname) {
      hostname = String(hostname || '').toLowerCase();
      for (var i = 0; i < HOSTS.length; i++) {
        if (hostname === HOSTS[i] || hostname.slice(-HOSTS[i].length - 1) === '.' + HOSTS[i]) return true;
      }
      return false;
    }
    function relayed(url) {
      if (url == null) return null;
      try {
        var absolute = new URL(String(url), location.href);
        if (absolute.origin === location.origin) return null;
        if (absolute.href.indexOf(RELAY_BASE + '/') === 0) return null;
        if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') return null;
        if (!hostMatch(absolute.hostname)) return null;
        var segments = absolute.pathname.split('/');
        var name = segments[segments.length - 1] || 'media';
        return RELAY_BASE + '/' + encodeURIComponent(name) + '?u=' + encodeURIComponent(absolute.href);
      } catch (e) { return null; }
    }
    window.__orbitRelayMediaUrl = relayed;
    var xhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url) {
      var target = relayed(url);
      if (target) {
        var args = Array.prototype.slice.call(arguments);
        args[1] = target;
        return xhrOpen.apply(this, args);
      }
      return xhrOpen.apply(this, arguments);
    };
    if (typeof window.fetch === 'function') {
      var nativeFetch = window.fetch;
      window.fetch = function(input, init) {
        var url = typeof input === 'string' ? input : (input && typeof input.href === 'string' ? input.href : (input && input.url));
        var target = relayed(url);
        if (target) {
          input = (typeof input === 'object' && input && typeof input.url === 'string' && !(input instanceof URL))
            ? new Request(target, input) : target;
        }
        return nativeFetch.call(window, input, init);
      };
    }
    function wrapSrc(proto) {
      if (!proto) return;
      var desc = Object.getOwnPropertyDescriptor(proto, 'src');
      if (!desc || !desc.set) return;
      Object.defineProperty(proto, 'src', {
        configurable: true, enumerable: desc.enumerable, get: desc.get,
        set: function(value) { desc.set.call(this, relayed(value) || value); }
      });
    }
    if (typeof HTMLMediaElement !== 'undefined') wrapSrc(HTMLMediaElement.prototype);
    if (typeof HTMLSourceElement !== 'undefined') wrapSrc(HTMLSourceElement.prototype);
    var setAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
      if (String(name).toLowerCase() === 'src'
          && ((typeof HTMLMediaElement !== 'undefined' && this instanceof HTMLMediaElement)
            || (typeof HTMLSourceElement !== 'undefined' && this instanceof HTMLSourceElement))) {
        var target = relayed(value);
        if (target) value = target;
      }
      return setAttribute.call(this, name, value);
    };
  })();
`;
}

function buildLocalProfile(storagePrefix, accent, webFlags) {
  // Hors app de bureau (site web) : pas de pont natif pour lire les drapeaux sur
  // le disque. Ils sont alors chargés comme de simples images depuis une
  // adresse fixe (webFlags.baseUrl + '/<code>.svg'), pour les seuls codes listés.
  const flags = webFlags && /^https:\/\/[a-z0-9.-]+(\/[A-Za-z0-9@._\/-]*)?$/.test(String(webFlags.baseUrl || '')) && Array.isArray(webFlags.codes)
    ? { baseUrl: String(webFlags.baseUrl).replace(/\/+$/, ''), codes: webFlags.codes.filter((code) => /^(?:[a-z]{2}|gb-(?:eng|sct|wls|nir))$/.test(String(code))) }
    : null;
  return `
  // --- Profil MEWFLIX (pseudo local) à la place de la connexion du site -------------
  // Le bouton « Connexion » du site (Discord, Google, phrase secrète, parrainage)
  // est masqué et remplacé par un profil propre à l'app : un pseudo gardé sur
  // cet appareil, sans compte ni serveur, et l'accès aux Paramètres du site.
  (function localProfile() {
    var KEY = ${JSON.stringify(String(storagePrefix) + ':pseudo')};
    var ACCENT_COLOR = ${JSON.stringify(String(accent))};
    var MAX_LENGTH = 24;
    // Photo de profil : un drapeau (code pays), fourni par l'app (lib/flags.js).
    var AVATAR_KEY = ${JSON.stringify(String(storagePrefix) + ':avatar')};
    var FLAG_CODE = /^(?:[a-z]{2}|gb-(?:eng|sct|wls|nir))$/;
    var flagCache = {};
    var allFlags = null;
    var WEB_FLAGS = ${JSON.stringify(flags)};
    function webFlagSrc(code) {
      return WEB_FLAGS && FLAG_CODE.test(code) && WEB_FLAGS.codes.indexOf(code) !== -1 ? WEB_FLAGS.baseUrl + '/' + code + '.svg' : '';
    }
    var CSS = [
      '[data-profile-trigger] { display: none !important; }',
      '#mewflix-profile { display: inline-flex; align-items: center; gap: 8px; height: 36px; padding: 0 12px 0 4px; border-radius: 999px; border: 1px solid rgba(255,255,255,.12); background: transparent; color: rgba(255,255,255,.88); font: 600 14px system-ui, sans-serif; cursor: pointer; flex-shrink: 0; }',
      '#mewflix-profile:hover, #mewflix-profile[aria-expanded="true"] { background: rgba(255,255,255,.06); border-color: rgba(255,255,255,.22); color: #fff; }',
      '#mewflix-profile .mp-avatar { width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; background: ' + ACCENT_COLOR + '; color: #1a2030; font-weight: 800; font-size: 14px; }',
      // Largeur bornée : la barre du site réserve une place fixe à ce bouton
      // (au-delà, la pastille passe sur la loupe de recherche).
      '#mewflix-profile .mp-name { max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '@media (max-width: 640px) { #mewflix-profile { padding: 0 4px; } #mewflix-profile .mp-name { display: none; } }',
      '#mewflix-profile-panel { position: fixed; z-index: 2147483000; top: 64px; right: 16px; width: min(320px, calc(100vw - 32px)); padding: 16px; border-radius: 14px; background: #16181d; border: 1px solid rgba(255,255,255,.1); box-shadow: 0 18px 50px rgba(0,0,0,.55); color: #e9eef6; font: 14px/1.45 system-ui, sans-serif; }',
      '#mewflix-profile-panel h2 { margin: 0 0 4px; font-size: 16px; font-weight: 700; color: #fff; }',
      '#mewflix-profile-panel p { margin: 0 0 12px; color: rgba(233,238,246,.6); font-size: 13px; }',
      '#mewflix-profile-panel label { display: block; margin-bottom: 6px; font-size: 13px; color: rgba(233,238,246,.8); }',
      '#mewflix-profile-panel input { width: 100%; box-sizing: border-box; height: 40px; padding: 0 12px; border-radius: 10px; border: 1px solid rgba(255,255,255,.16); background: #0f1013; color: #fff; font: inherit; outline: none; }',
      '#mewflix-profile-panel input:focus { border-color: ' + ACCENT_COLOR + '; }',
      '#mewflix-profile-panel .mp-row { display: flex; gap: 8px; margin-top: 12px; }',
      '#mewflix-profile-panel button, #mewflix-profile-panel a { flex: 1; display: inline-flex; align-items: center; justify-content: center; height: 38px; border-radius: 10px; font: 600 14px system-ui, sans-serif; text-decoration: none; cursor: pointer; }',
      '#mewflix-profile-panel .mp-save { border: 0; background: ' + ACCENT_COLOR + '; color: #1a2030; }',
      '#mewflix-profile-panel .mp-settings { border: 1px solid rgba(255,255,255,.16); background: transparent; color: #e9eef6; }',
      '#mewflix-profile-panel .mp-done { margin-top: 8px; min-height: 18px; font-size: 12px; color: ' + ACCENT_COLOR + '; }',
      '#mewflix-profile .mp-avatar img { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; display: block; }',
      '#mewflix-profile-panel { max-height: calc(100vh - 90px); overflow-y: auto; }',
      '#mewflix-profile-panel .mp-photo-label { margin-top: 16px; }',
      '#mewflix-profile-panel .mp-flags { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; max-height: 216px; overflow-y: auto; margin-top: 8px; padding: 3px; }',
      '#mewflix-profile-panel .mp-flag { flex: none; width: 100%; height: auto; aspect-ratio: 1; padding: 0; border-radius: 50%; border: 2px solid transparent; background: #0f1013; overflow: hidden; color: #e9eef6; font-size: 10px; font-weight: 600; }',
      '#mewflix-profile-panel .mp-flag img { width: 100%; height: 100%; display: block; border-radius: 50%; }',
      '#mewflix-profile-panel .mp-flag:hover { border-color: rgba(255,255,255,.35); }',
      '#mewflix-profile-panel .mp-flag[aria-pressed="true"] { border-color: ' + ACCENT_COLOR + '; box-shadow: 0 0 0 2px ' + ACCENT_COLOR + '; }',
      '#mewflix-profile-panel .mp-empty { grid-column: 1 / -1; color: rgba(233,238,246,.6); font-size: 13px; }',
    ].join('\\n');

    function clean(value) {
      return String(value || '').replace(/[\\u0000-\\u001f\\u007f<>]/g, '').replace(/\\s+/g, ' ').trim().slice(0, MAX_LENGTH);
    }
    function readPseudo() {
      try { return clean(localStorage.getItem(KEY)); } catch (e) { return ''; }
    }
    function writePseudo(value) {
      try {
        if (value) localStorage.setItem(KEY, value);
        else localStorage.removeItem(KEY);
        return true;
      } catch (e) { return false; }
    }
    function readAvatar() {
      try {
        var value = String(localStorage.getItem(AVATAR_KEY) || '');
        return FLAG_CODE.test(value) ? value : '';
      } catch (e) { return ''; }
    }
    function writeAvatar(code) {
      try {
        if (code) localStorage.setItem(AVATAR_KEY, code);
        else localStorage.removeItem(AVATAR_KEY);
        return true;
      } catch (e) { return false; }
    }
    function flagSrc(svg) {
      return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(String(svg || ''));
    }
    var SPECIAL_NAMES = { 'gb-eng': 'Angleterre', 'gb-sct': 'Écosse', 'gb-wls': 'Pays de Galles', 'gb-nir': 'Irlande du Nord', eu: 'Union européenne', un: 'Nations unies' };
    var regionNames = null;
    try { regionNames = new Intl.DisplayNames(['fr'], { type: 'region' }); } catch (e) { /* navigateur ancien */ }
    function flagName(code) {
      if (SPECIAL_NAMES[code]) return SPECIAL_NAMES[code];
      try {
        var name = regionNames && regionNames.of(code.toUpperCase());
        if (name && name !== code.toUpperCase()) return name;
      } catch (e) { /* code inconnu */ }
      return code.toUpperCase();
    }
    function simplify(text) {
      return String(text || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase();
    }
    function desktopBridge() {
      var bridge = window.__movixDesktop;
      return bridge && typeof bridge.profileFlag === 'function' && typeof bridge.profileFlags === 'function' ? bridge : null;
    }
    function loadFlag(code) {
      if (!code) return Promise.resolve('');
      if (flagCache[code]) return Promise.resolve(flagCache[code]);
      var bridge = desktopBridge();
      if (!bridge) {
        var remote = webFlagSrc(code);
        if (remote) flagCache[code] = remote;
        return Promise.resolve(remote);
      }
      return bridge.profileFlag(code).then(function(svg) {
        if (svg) flagCache[code] = flagSrc(svg);
        return flagCache[code] || '';
      }, function() { return ''; });
    }
    function loadAllFlags() {
      if (allFlags) return Promise.resolve(allFlags);
      var bridge = desktopBridge();
      if (!bridge) {
        allFlags = (WEB_FLAGS ? WEB_FLAGS.codes : []).map(function(code) {
          flagCache[code] = webFlagSrc(code);
          return { code: code, src: flagCache[code], name: flagName(code) };
        }).sort(function(a, b) { return a.name.localeCompare(b.name, 'fr'); });
        return Promise.resolve(allFlags);
      }
      return bridge.profileFlags().then(function(list) {
        allFlags = (Array.isArray(list) ? list : []).filter(function(flag) {
          return flag && FLAG_CODE.test(String(flag.code));
        }).map(function(flag) {
          var code = String(flag.code);
          flagCache[code] = flagSrc(flag.svg);
          return { code: code, src: flagCache[code], name: flagName(code) };
        }).sort(function(a, b) { return a.name.localeCompare(b.name, 'fr'); });
        return allFlags;
      }, function() { return []; });
    }
    function go(path) {
      if (location.pathname === path) return;
      history.pushState({}, '', path);
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    }
    function addStyle() {
      if (document.getElementById('mewflix-profile-style')) return;
      var parent = document.head || document.documentElement;
      if (!parent) return;
      var style = document.createElement('style');
      style.id = 'mewflix-profile-style';
      style.textContent = CSS;
      parent.appendChild(style);
    }

    var panel = null;
    function closePanel() {
      if (panel) { panel.remove(); panel = null; }
      var button = document.getElementById('mewflix-profile');
      if (button) button.setAttribute('aria-expanded', 'false');
    }
    function render(button) {
      var pseudo = readPseudo();
      var avatar = button.querySelector('.mp-avatar');
      var name = button.querySelector('.mp-name');
      avatar.textContent = pseudo ? pseudo.charAt(0).toUpperCase() : '?';
      avatar.style.background = '';
      name.textContent = pseudo || 'Profil';
      button.setAttribute('aria-label', pseudo ? 'Profil de ' + pseudo : 'Choisir un pseudo');
      var code = readAvatar();
      if (!code) return;
      loadFlag(code).then(function(src) {
        if (!src || readAvatar() !== code || !avatar.isConnected) return;
        avatar.textContent = '';
        var img = document.createElement('img');
        img.alt = '';
        img.src = src;
        avatar.appendChild(img);
        avatar.style.background = 'transparent';
      });
    }
    function openPanel(button) {
      closePanel();
      panel = document.createElement('div');
      panel.id = 'mewflix-profile-panel';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', 'Profil MEWFLIX');
      var title = document.createElement('h2');
      title.textContent = 'Ton profil MEWFLIX';
      var hint = document.createElement('p');
      hint.textContent = 'Pas de compte à créer : ton pseudo reste sur cet appareil.';
      var label = document.createElement('label');
      label.setAttribute('for', 'mewflix-pseudo');
      label.textContent = 'Pseudo';
      var input = document.createElement('input');
      input.id = 'mewflix-pseudo';
      input.type = 'text';
      input.maxLength = MAX_LENGTH;
      input.autocomplete = 'nickname';
      input.placeholder = 'Ex. : CinéphileDu13';
      input.value = readPseudo();
      var done = document.createElement('div');
      done.className = 'mp-done';
      var row = document.createElement('div');
      row.className = 'mp-row';
      var save = document.createElement('button');
      save.type = 'button';
      save.className = 'mp-save';
      save.textContent = 'Enregistrer';
      var settings = document.createElement('a');
      settings.href = '/settings';
      settings.className = 'mp-settings';
      settings.textContent = 'Paramètres';
      function commit() {
        var value = clean(input.value);
        input.value = value;
        done.textContent = writePseudo(value) ? (value ? 'Pseudo enregistré.' : 'Pseudo effacé.') : 'Impossible d\\u2019enregistrer sur cet appareil.';
        render(button);
      }
      save.addEventListener('click', commit);
      input.addEventListener('keydown', function(event) {
        if (event.key === 'Enter') { event.preventDefault(); commit(); }
      });
      settings.addEventListener('click', function(event) {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button === 1) return;
        event.preventDefault();
        closePanel();
        go('/settings');
      });
      row.appendChild(save);
      row.appendChild(settings);
      // Suivi partagé entre appareils (device-sync.js), quand l'app l'embarque.
      var devicesRow = null;
      if (window.__mewflixSync && typeof window.__mewflixSync.open === 'function') {
        devicesRow = document.createElement('div');
        devicesRow.className = 'mp-row';
        var devicesButton = document.createElement('button');
        devicesButton.type = 'button';
        devicesButton.className = 'mp-settings';
        devicesButton.textContent = 'Mes appareils';
        devicesButton.addEventListener('click', function() { closePanel(); window.__mewflixSync.open(); });
        devicesRow.appendChild(devicesButton);
      }
      var photoLabel = document.createElement('label');
      photoLabel.className = 'mp-photo-label';
      photoLabel.setAttribute('for', 'mewflix-flag-search');
      photoLabel.textContent = 'Photo de profil';
      var search = document.createElement('input');
      search.id = 'mewflix-flag-search';
      search.type = 'search';
      search.placeholder = 'Chercher un pays';
      search.autocomplete = 'off';
      var grid = document.createElement('div');
      grid.className = 'mp-flags';
      function flagButton(code, labelText, src) {
        var item = document.createElement('button');
        item.type = 'button';
        item.className = 'mp-flag';
        item.title = labelText;
        item.setAttribute('aria-label', labelText);
        item.setAttribute('aria-pressed', String(readAvatar() === code));
        if (src) {
          var img = document.createElement('img');
          img.alt = '';
          img.loading = 'lazy';
          img.src = src;
          item.appendChild(img);
        } else {
          item.textContent = labelText;
        }
        item.addEventListener('click', function() {
          writeAvatar(code);
          render(button);
          Array.prototype.forEach.call(grid.querySelectorAll('.mp-flag'), function(other) {
            other.setAttribute('aria-pressed', String(other === item));
          });
          done.textContent = code ? 'Photo : ' + labelText + '.' : 'Photo retirée.';
        });
        return item;
      }
      function fill() {
        var query = simplify(search.value.trim());
        grid.textContent = '';
        if (!query) grid.appendChild(flagButton('', 'Aucune', ''));
        var shown = 0;
        (allFlags || []).forEach(function(flag) {
          if (query && simplify(flag.name).indexOf(query) < 0 && flag.code !== query) return;
          grid.appendChild(flagButton(flag.code, flag.name, flag.src));
          shown += 1;
        });
        if (query && !shown) {
          var empty = document.createElement('div');
          empty.className = 'mp-empty';
          empty.textContent = 'Aucun pays ne correspond.';
          grid.appendChild(empty);
        }
      }
      search.addEventListener('input', fill);
      loadAllFlags().then(function(list) {
        if (!panel) return;
        if (!list.length) {
          photoLabel.remove();
          search.remove();
          grid.remove();
          return;
        }
        fill();
      });
      [title, hint, label, input, row, devicesRow, photoLabel, search, grid, done].forEach(function(node) { if (node) panel.appendChild(node); });
      var rect = button.getBoundingClientRect();
      panel.style.top = Math.round(rect.bottom + 8) + 'px';
      document.body.appendChild(panel);
      button.setAttribute('aria-expanded', 'true');
      setTimeout(function() { input.focus(); input.select(); }, 0);
    }
    function makeButton() {
      var button = document.createElement('button');
      button.type = 'button';
      button.id = 'mewflix-profile';
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-expanded', 'false');
      var avatar = document.createElement('span');
      avatar.className = 'mp-avatar';
      avatar.setAttribute('aria-hidden', 'true');
      var name = document.createElement('span');
      name.className = 'mp-name';
      button.appendChild(avatar);
      button.appendChild(name);
      button.addEventListener('click', function(event) {
        event.preventDefault();
        event.stopPropagation();
        if (panel) closePanel();
        else openPanel(button);
      });
      render(button);
      return button;
    }
    // Front du dépôt (site web MEWFLIX) : le bouton de profil du site n'y porte pas
    // encore l'attribut data-profile-trigger du site en ligne. On le retrouve par
    // sa place dans l'en-tête (le conteneur du menu de profil, seul à porter un
    // avatar rond) et on le marque, pour que le masquage et le placement
    // s'appliquent. Aucun texte n'est lu : les libellés changent avec la langue.
    function markLegacyTrigger() {
      var candidates = document.querySelectorAll('header div.cursor-pointer.relative.shrink-0');
      for (var i = 0; i < candidates.length; i++) {
        if (candidates[i].querySelector('img.rounded-full')) {
          candidates[i].setAttribute('data-profile-trigger', '');
          return candidates[i];
        }
      }
      return null;
    }
    function place() {
      addStyle();
      var trigger = document.querySelector('[data-profile-trigger]') || markLegacyTrigger();
      if (!trigger || !trigger.parentNode) return;
      var mine = document.getElementById('mewflix-profile');
      if (mine && mine.previousElementSibling === trigger) return;
      if (mine) mine.remove();
      trigger.parentNode.insertBefore(makeButton(), trigger.nextSibling);
    }
    // Page de création de compte du site : renvoyée à l'accueil.
    function guardRoutes() {
      if (location.pathname === '/create-account') location.replace('/');
    }
    document.addEventListener('click', function(event) {
      if (!panel) return;
      var target = event.target;
      if (panel.contains(target)) return;
      var button = document.getElementById('mewflix-profile');
      if (button && button.contains(target)) return;
      closePanel();
    }, true);
    document.addEventListener('keydown', function(event) {
      if (panel && event.key === 'Escape') closePanel();
    }, true);
    var pending = false;
    function schedule() { if (pending) return; pending = true; setTimeout(function() { pending = false; place(); guardRoutes(); }, 60); }
    var start = function() {
      guardRoutes();
      place();
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
      window.addEventListener('popstate', function() { closePanel(); schedule(); });
    };
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
  })();
`;
}

function buildHeroPromoBlock() {
  return `
  // --- Promos maison du carrousel d'accueil ------------------------------------------
  // Les admins du site peuvent glisser des diapos « PUBLICITÉ » dans le carrousel
  // (jeu Roblox « fait par les mêmes développeurs »…), servies par
  // GET /api/hero-promos et gardées en cache dans localStorage. La liste est
  // remplacée par une liste vide, le cache vidé, et les liens de suivi
  // (/go, /click) ne partent jamais : aucune promo, actuelle ou future.
  (function blockHeroPromos() {
    var EMPTY = '{"promos":[],"carousels":{}}';
    var PROMO_PATH = new RegExp('/api/hero-promos(?:[/?#]|$)');
    try { localStorage.setItem('hero_promos_cache', EMPTY); } catch (e) { /* stockage indisponible */ }
    function isPromoUrl(url) {
      try { return PROMO_PATH.test(new URL(String(url), location.href).pathname); } catch (e) { return false; }
    }
    if (typeof window.fetch === 'function') {
      var promoFetch = window.fetch;
      window.fetch = function(input, init) {
        var url = typeof input === 'string' ? input : (input && typeof input.href === 'string' ? input.href : (input && input.url));
        if (url && isPromoUrl(url)) {
          return Promise.resolve(new Response(EMPTY, { status: 200, headers: { 'content-type': 'application/json' } }));
        }
        return promoFetch.apply(this, arguments);
      };
    }
    if (navigator.sendBeacon) {
      var beacon = navigator.sendBeacon;
      navigator.sendBeacon = function(url) {
        if (isPromoUrl(url)) return true;
        return beacon.apply(navigator, arguments);
      };
    }
  })();
`;
}

/**

 * @param {object} options
 * @param {string} options.appName
 * @param {string[]|null} [options.popupSafeHosts]  hôtes externes autorisés par window.open ;
 *   fourni, les autres popups externes sont neutralisés (version web)
 * @param {string} [options.accent]
 * @param {boolean} [options.hideSiteBranding]
 * @param {boolean} [options.localVip]
 * @param {string} [options.adPopupAutoExpr]  expression JS ('true', 'false' ou dynamique)
 * @param {'last'|'off'|'keep'} [options.swiftfluxSource]
 * @param {string} [options.storagePrefix]
 * @param {string} [options.brandIconUrl]  icône posée devant le nom dans l'en-tête (URL ou data:)
 * @param {{label: string, href: string}|null} [options.navShortcut]  lien ajouté après « Anime » (défaut : TV en direct)
 * @param {string} [options.themeCss]  feuille de style de la marque, posée en fin de body (app de bureau)
 * @param {boolean} [options.disableEmbedSources]  lecteurs embed (iframes tiers, avec pubs)
 *   désactivés dans l'ordre de priorité et masqués du panneau (version web)
 * @param {{path: string, hosts: string[]}|null} [options.mediaRelay]  relais /media du site web
 *   pour les hôtes HLS qui refusent l'Origin du site (null = aucun)
 * @param {boolean} [options.localProfile]  profil MEWFLIX (pseudo local) à la place de la connexion du site
 * @param {{baseUrl: string, codes: string[]}|null} [options.profileFlags]  drapeaux du profil servis en images (site web, sans pont natif)
 * @param {boolean} [options.blockHeroPromos]  retire les diapos « publicité » du carrousel d'accueil
 * @param {{endpoint: string, deviceName?: string, describePlatform?: boolean}|null} [options.deviceSync]  suivi partagé entre appareils (device-sync.js)
 * @returns {string} code JS à exécuter dans la page avant ses scripts
 */
function buildSiteTweaks({
  appName,
  accent = '#dbe6f6',
  hideSiteBranding = false,
  localVip = false,
  adPopupAutoExpr = null,
  swiftfluxSource = 'keep',
  storagePrefix = 'orbit_desktop',
  popupSafeHosts = null,
  hideCommunityLinks = hideSiteBranding,
  brandIconUrl = '',
  navShortcut = { label: 'TV', href: '/live-tv' },
  sandboxEmbeds = true,
  mediaRelay = null,
  disableEmbedSources = false,
  themeCss = '',
  blockHeroPromos = true,
  localProfile = false,
  profileFlags = null,
  deviceSync = null,
  sandboxExemptHosts = ['challenges.cloudflare.com', 'youtube.com', 'youtube-nocookie.com', 'player.vimeo.com', 'accounts.google.com', 'discord.com'],
} = {}) {
  const parts = [];
  parts.push(`
(function() {
  'use strict';
  var APP_NAME = ${JSON.stringify(String(appName || 'MEWFLIX'))};
  var ACCENT = ${JSON.stringify(String(accent))};
`);
  if (blockHeroPromos) parts.push(buildHeroPromoBlock());
  if (localVip) parts.push(buildLocalVip());
  if (hideSiteBranding) parts.push(buildHideBranding(brandIconUrl));
  if (navShortcut && navShortcut.href) parts.push(buildNavShortcut(navShortcut));
  if (hideCommunityLinks) parts.push(buildCommunityLinksHiding());
  if (localProfile) parts.push(buildLocalProfile(storagePrefix, accent, profileFlags));
  if (deviceSync && deviceSync.endpoint) {
    parts.push(buildDeviceSync({ endpoint: deviceSync.endpoint, deviceName: deviceSync.deviceName, describePlatform: deviceSync.describePlatform === true, storagePrefix, appName, accent }));
  }
  // Toujours inclus quand une expression est fournie, y compris 'false' : le
  // bloc restaure alors le réglage précédent s'il avait été forcé.
  if (adPopupAutoExpr != null) parts.push(buildAdPopupAuto(adPopupAutoExpr, storagePrefix));
  if (swiftfluxSource === 'last' || swiftfluxSource === 'off') parts.push(buildSwiftfluxDemotion(swiftfluxSource));
  if (Array.isArray(popupSafeHosts)) parts.push(buildPopupNeutralizer(popupSafeHosts));
  if (sandboxEmbeds) parts.push(buildIframeSandbox(sandboxExemptHosts));
  if (disableEmbedSources) parts.push(buildEmbedSourcesOff(storagePrefix, sandboxExemptHosts));
  if (themeCss) parts.push(buildThemeInjection(themeCss));
  if (mediaRelay && mediaRelay.path && Array.isArray(mediaRelay.hosts) && mediaRelay.hosts.length) {
    parts.push(buildMediaRelay(mediaRelay.path, mediaRelay.hosts));
  }
  parts.push(`
})();
`);
  return parts.join('');
}

module.exports = { buildSiteTweaks, buildLocalProfile, DEFAULT_TOP_LEVEL_ORDER, EMBED_SOURCE_IDS };
