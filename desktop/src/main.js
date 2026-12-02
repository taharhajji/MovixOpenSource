'use strict';

/**
 * Movix Desktop — processus principal.
 *
 * Charge le site Movix en direct (API et serveurs de production, ou un hôte
 * imposé par la team via --site / config.json), avec :
 *  - résolution automatique des miroirs et bascule si l'un tombe ;
 *  - l'extension Movix intégrée (userscript + pont GM natif, sans CORS) ;
 *  - règles d'en-têtes des hébergeurs sur les requêtes média du moteur web ;
 *  - liens externes dans le navigateur, OAuth Discord/Google dans la fenêtre ;
 *  - mises à jour automatiques depuis les releases GitHub (build packagé).
 */

const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  nativeImage,
  net,
  session,
  shell,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const { AppConfig } = require('./lib/config');
const { resolveAddressConfig } = require('./lib/addressResolver');
const { gmFetch, abortGmRequest } = require('./lib/gmFetch');
const { applyMediaProxyHeaderRules, isProviderUrl, hostnameOf, stripSecFetchHeaders } = require('./lib/mediaProxyHeaders');
const { classifyExternalUrl, isAllowedInApp, isHttpUrl, isSiteHost } = require('./lib/navigationPolicy');
const { buildInjectedJavaScript } = require('./injection/bridge-runtime');
const { buildMenu } = require('./lib/menu');
const { AdBlocker } = require('./lib/adBlock');
const tvRemote = require('./lib/tvRemote');
const { pickNext, controlVideo } = require('./lib/tvNav');
const BRAND = require('./branding');

// Serveur de synchronisation du suivi entre appareils ; vide = fonctionnalité absente.
function syncEndpoint() {
  const value = process.env.MEWFLIX_SYNC_URL != null ? process.env.MEWFLIX_SYNC_URL : BRAND.SYNC_ENDPOINT;
  return String(value || '').trim();
}

const APP_ID = BRAND.APP_ID;
const APP_NAME = BRAND.APP_NAME;
const IS_DEV = !app.isPackaged || process.argv.includes('--dev');
const MIRROR_DOWN_STATUSES = new Set([500, 502, 504, 520, 521, 522, 523, 524, 525, 526, 530]);
const ADDRESS_CACHE_FILE = 'address-cache.json';
const USERSCRIPT_PATH = path.join(__dirname, '..', 'resources', 'movix.user.js');
const ICON_PATH = path.join(__dirname, '..', 'build', 'icon.png');
const PAGES_DIR = path.join(__dirname, 'pages');

// ---------------------------------------------------------------------------
// Démarrage : instance unique, identité Windows, commutateurs Chromium
// ---------------------------------------------------------------------------

// Profil séparé (tests, second compte) : MOVIX_USER_DATA=<dossier>.
if (process.env.MOVIX_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.MOVIX_USER_DATA));
}

if (!app.requestSingleInstanceLock()) {
  console.log(`[movix] ${BRAND.APP_NAME} est déjà ouvert : cette instance se ferme et met l'autre au premier plan.`);
  app.quit();
} else {
  bootstrap();
}

function bootstrap() {
  app.setAppUserModelId(APP_ID);
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');

  const config = new AppConfig(app.getPath('userData'), { argv: process.argv, env: process.env });

  // User-Agent Chrome standard : Google refuse l'OAuth aux navigateurs
  // embarqués qu'il reconnaît (signature « Electron/ »). Le suffixe permet à
  // l'API Movix d'identifier les sessions bureau.
  app.userAgentFallback =
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) `
    + `Chrome/${process.versions.chrome} Safari/537.36 ${BRAND.UA_TOKEN}/${app.getVersion()}`;

  /** @type {BrowserWindow | null} */
  let mainWindow = null;
  // Audit des lecteurs externes (MOVIX_AUDIT_EMBED) : hôtes laissés passer.
  let auditAllowed = null;
  /** @type {{ primaryUrl: string, mirrors: string[], githubUrl: string, telegramUrl: string, source: string }} */
  let address = null;
  /** @type {string[]} */
  let chain = [];
  let chainIndex = 0;
  let currentMirrorUrl = '';
  let injectionCode = '';
  // Mode TV : interface injectée en plus (fenêtre principale seulement) et
  // serveur de télécommande { server, port, token, qrFor, qr }.
  let tvMode = config.tvModeEnabled;
  let tvInjectionCode = '';
  let remote = null;
  let lastFailure = '';

  // Blocage des pubs (phase de test) : liste intégrée active tout de suite,
  // moteur EasyList/EasyPrivacy chargé en arrière-plan après la fenêtre.
  const adBlocker = new AdBlocker({
    cacheDir: app.getPath('userData'),
    isSiteHost: (hostname) => isSiteHost(hostname, siteExtraHosts()),
    log: console,
  });
  adBlocker.enabled = config.adBlockEnabled;
  adBlocker.strictEmbeds = config.strictEmbedsEnabled;

  /**
   * Contexte « lecteur externe » d'une requête : hôte du cadre demandeur et
   * hôte du lecteur posé par le site (l'iframe de premier niveau). null pour
   * une requête de la page du site elle-même ou d'un cadre du site.
   */
  function embedContextOf(details) {
    try {
      const frame = details.frame;
      if (!frame) return null;
      // Navigation d'un sous-cadre : le demandeur est le cadre parent.
      const requester = details.resourceType === 'subFrame' ? frame.parent : frame;
      if (!requester || !requester.parent) return null;
      const hostOf = (f) => {
        try {
          const u = new URL(f.url);
          return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname : '';
        } catch {
          return '';
        }
      };
      let requesterHost = '';
      let root = requester;
      for (let cursor = requester; cursor && cursor.parent; cursor = cursor.parent) {
        if (!requesterHost) requesterHost = hostOf(cursor);
        root = cursor;
      }
      const rootHost = hostOf(root) || requesterHost;
      if (!rootHost || isSiteHost(rootHost, siteExtraHosts())) return null;
      return { requesterHost: requesterHost || rootHost, rootHost };
    } catch {
      return null; // cadre détruit entre-temps
    }
  }

  function setStrictEmbeds(enabled) {
    adBlocker.strictEmbeds = Boolean(enabled);
    config.set('strictEmbeds', adBlocker.strictEmbeds);
    console.log(`[adblock] mode strict des lecteurs externes ${adBlocker.strictEmbeds ? 'activé' : 'désactivé'}`);
    refreshMenu();
    if (mainWindow) mainWindow.webContents.reload();
  }

  function setAdBlock(enabled) {
    adBlocker.enabled = Boolean(enabled);
    config.set('adBlock', adBlocker.enabled);
    for (const contents of require('electron').webContents.getAllWebContents()) {
      try {
        contents.send('movix:adblock-state', adBlocker.enabled);
      } catch {
        // fenêtre en cours de fermeture
      }
    }
    console.log(`[adblock] ${adBlocker.enabled ? 'activé' : 'désactivé'}`);
    refreshMenu();
  }

  /**
   * Ouvre une URL externe dans le navigateur, sauf si le blocage des pubs est
   * actif et que l'hôte n'est pas une destination sûre connue (Telegram,
   * GitHub…) : une pub (smartlink, popunder) est alors simplement ignorée.
   */
  function openExternalOrBlock(url) {
    const kind = classifyExternalUrl(url, { extraHosts: siteExtraHosts(), adBlockEnabled: adBlocker.enabled });
    if (kind === 'blocked') {
      adBlocker.recordBlockedPopup(url);
      if (IS_DEV) console.log(`[adblock] popup ignoré : ${String(url).slice(0, 120)}`);
      return false;
    }
    if (!isHttpUrl(url)) return false;
    shell.openExternal(String(url)).catch(() => {});
    return true;
  }

  // --- Userscript + pont GM --------------------------------------------------

  function loadInjectionCode() {
    try {
      const userscriptSource = fs.readFileSync(USERSCRIPT_PATH, 'utf8');
      // Feuille de style de la marque (règles du site recolorées, voir
      // web/scripts/extract-theme-css.mjs) : optionnelle, le site reste
      // utilisable sans.
      let themeCss = '';
      try {
        if (config.hideSiteBranding) themeCss = fs.readFileSync(path.join(__dirname, 'injection', 'theme.css'), 'utf8');
      } catch (_) { /* pas de thème : palette du site */ }
      // Icône de la marque dans l'en-tête (PNG 96 px embarqué en data: URL).
      let brandIconUrl = '';
      try {
        brandIconUrl = `data:image/png;base64,${fs.readFileSync(path.join(__dirname, 'injection', 'brand-icon.png')).toString('base64')}`;
      } catch (_) { /* pas d'icône : nom seul */ }
      injectionCode = buildInjectedJavaScript({
        version: app.getVersion(),
        userscriptSource,
        appName: APP_NAME,
        accent: BRAND.ACCENT,
        hideSiteBranding: config.hideSiteBranding,
        localVip: config.localVipEnabled,
        swiftfluxSource: config.swiftfluxSource,
        themeCss,
        brandIconUrl,
        deviceSync: syncEndpoint() ? { endpoint: syncEndpoint(), deviceName: process.platform === 'darwin' ? 'Mac' : 'PC' } : null,
      });
      tvInjectionCode = tvMode ? buildTvInjection(brandIconUrl) : '';
      console.log(`[movix] thème ${themeCss ? `appliqué (${(themeCss.length / 1024).toFixed(0)} Ko)` : 'du site'}`);
      console.log(`[movix] source SwiftFlux (vérification robot) : ${config.swiftfluxSource}`);
      console.log(`[movix] marque du site ${config.hideSiteBranding ? 'masquée' : 'visible'} dans la page`);
      console.log(`[movix] statut VIP local ${config.localVipEnabled ? 'actif' : 'désactivé'}`);
      console.log(`[movix] userscript chargé (${(userscriptSource.length / 1024).toFixed(0)} Ko)`);
    } catch (err) {
      injectionCode = '';
      tvInjectionCode = '';
      console.error('[movix] userscript introuvable : lancez `npm run sync:userscript`', err.message);
    }
  }

  /**
   * Interface du mode TV (src/injection/tv-app.js) précédée de sa
   * configuration. Isolée dans un try : une erreur ici ne prive pas la page
   * du pont GM ni du userscript, injectés à la suite.
   */
  function buildTvInjection(brandIconUrl) {
    try {
      const source = fs.readFileSync(path.join(__dirname, 'injection', 'tv-app.js'), 'utf8');
      const tvConfig = {
        appName: APP_NAME,
        accent: BRAND.ACCENT,
        tmdbKey: process.env.MOVIX_TMDB_KEY || BRAND.TMDB_PUBLIC_KEY,
        icon: brandIconUrl,
      };
      return [
        'try {',
        `window.__MEWFLIX_TV_CONFIG__ = ${JSON.stringify(tvConfig)};`,
        `window.__mewflixPickNext = ${pickNext.toString()};`,
        `window.__mewflixControlVideo = ${controlVideo.toString()};`,
        source,
        '} catch (e) { console.error("[tv] interface indisponible", e); }',
        '',
      ].join('\n');
    } catch (err) {
      console.error('[tv] interface du mode TV introuvable :', err.message);
      return '';
    }
  }

  // --- Miroirs ----------------------------------------------------------------

  function addressCachePath() {
    return path.join(app.getPath('userData'), ADDRESS_CACHE_FILE);
  }

  async function resolveAddress() {
    address = await resolveAddressConfig({
      fetchImpl: (url, init) => net.fetch(url, init),
      readCache: () => {
        try {
          return JSON.parse(fs.readFileSync(addressCachePath(), 'utf8'));
        } catch {
          return null;
        }
      },
      writeCache: (value) => fs.writeFileSync(addressCachePath(), JSON.stringify(value), 'utf8'),
      warn: (msg, err) => console.warn(msg, err && err.message ? err.message : ''),
    });
    console.log(`[movix] adresses résolues via ${address.source} : ${address.primaryUrl} (+${address.mirrors.length} miroirs)`);
    rebuildChain();
  }

  function rebuildChain() {
    const forced = config.forcedSiteUrl;
    if (forced) {
      chain = [forced];
    } else {
      const ordered = [address.primaryUrl, ...address.mirrors];
      const last = config.get('lastMirror');
      if (last && ordered.includes(last)) {
        ordered.splice(ordered.indexOf(last), 1);
        ordered.unshift(last);
      }
      chain = [...new Set(ordered)];
    }
    chainIndex = 0;
  }

  function siteExtraHosts() {
    const forced = config.forcedSiteUrl;
    if (!forced) return [];
    try {
      return [new URL(forced).hostname];
    } catch {
      return [];
    }
  }

  function loadMirror(index, pathname = '/') {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    chainIndex = index;
    currentMirrorUrl = chain[index];
    const target = `${currentMirrorUrl}${pathname}`;
    console.log(`[movix] chargement ${target}`);
    refreshMenu();
    mainWindow.loadURL(target).catch((err) => {
      // loadURL rejette aussi sur un did-fail-load, déjà traité par l'écouteur.
      if (IS_DEV) console.warn('[movix] loadURL', err && err.message);
    });
  }

  function advanceMirror(reason) {
    lastFailure = reason;
    console.warn(`[movix] miroir ${chain[chainIndex]} en échec : ${reason}`);
    if (chainIndex + 1 < chain.length) {
      loadMirror(chainIndex + 1);
    } else {
      showErrorPage();
    }
  }

  function loadLocalPage(file) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.loadFile(path.join(PAGES_DIR, file), { query: { name: APP_NAME } }).catch(() => {});
  }

  function showErrorPage() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    currentMirrorUrl = '';
    refreshMenu();
    loadLocalPage('error.html');
  }

  async function restartFromScratch() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    loadLocalPage('loading.html');
    await resolveAddress();
    loadMirror(0);
  }

  function isChainUrl(url) {
    const host = hostnameOf(url);
    if (!host) return false;
    return chain.some((entry) => hostnameOf(entry) === host);
  }

  // --- Fenêtre ----------------------------------------------------------------

  function windowOptions(extra = {}) {
    const icon = fs.existsSync(ICON_PATH) ? nativeImage.createFromPath(ICON_PATH) : undefined;
    return {
      width: 1280,
      height: 800,
      minWidth: 900,
      minHeight: 560,
      backgroundColor: BRAND.BACKGROUND,
      title: APP_NAME,
      icon,
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
        backgroundThrottling: false,
        additionalArguments: [
          `--movix-version=${app.getVersion()}`,
          ...siteExtraHosts().map((host) => `--movix-site-host=${host}`),
        ],
      },
      ...extra,
    };
  }

  function createMainWindow() {
    const bounds = config.get('windowBounds');
    const options = windowOptions(bounds && typeof bounds === 'object' ? {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    } : {});
    mainWindow = new BrowserWindow(options);
    if (bounds && bounds.maximized) mainWindow.maximize();

    mainWindow.once('ready-to-show', () => mainWindow.show());
    applyTvWindowState();

    const persistBounds = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const maximized = mainWindow.isMaximized();
      // En plein écran (mode TV), on garde la taille de la fenêtre normale.
      const current = maximized || mainWindow.isFullScreen() ? mainWindow.getNormalBounds() : mainWindow.getBounds();
      config.set('windowBounds', { ...current, maximized });
    };
    mainWindow.on('close', persistBounds);
    mainWindow.on('closed', () => {
      mainWindow = null;
    });
    // Mode TV : quitter le plein écran d'une vidéo ne doit pas rendre la fenêtre.
    mainWindow.on('leave-full-screen', () => {
      if (!tvMode || TV_WINDOWED) return;
      setTimeout(() => {
        if (tvMode && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFullScreen()) mainWindow.setFullScreen(true);
      }, TV_FULLSCREEN_RESTORE_MS);
    });

    const wc = mainWindow.webContents;
    wc.on('zoom-changed', () => {
      if (!tvMode) config.set('zoomFactor', wc.getZoomFactor());
    });

    // La fenêtre garde le nom de l'app : jamais le <title> du site.
    mainWindow.on('page-title-updated', (event) => {
      event.preventDefault();
      if (mainWindow.getTitle() !== APP_NAME) mainWindow.setTitle(APP_NAME);
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // -3 : navigation annulée (normal)
      if (!isChainUrl(validatedURL) || hostnameOf(validatedURL) !== hostnameOf(currentMirrorUrl)) return;
      advanceMirror(`${errorDescription} (${errorCode})`);
    });

    wc.on('did-navigate', (_event, url, httpResponseCode) => {
      if (!isChainUrl(url)) return;
      if (MIRROR_DOWN_STATUSES.has(httpResponseCode)) {
        advanceMirror(`HTTP ${httpResponseCode}`);
        return;
      }
      if (httpResponseCode >= 200 && httpResponseCode < 400 && !config.forcedSiteUrl) {
        const origin = new URL(url).origin;
        if (chain.includes(origin) && config.get('lastMirror') !== origin) {
          config.set('lastMirror', origin);
        }
        if (chain.includes(origin) && currentMirrorUrl !== origin) {
          currentMirrorUrl = origin;
          chainIndex = chain.indexOf(origin);
          refreshMenu();
        }
      }
    });

    if (IS_DEV) {
      wc.on('console-message', (_event, level, message) => {
        const tag = ['verbose', 'info', 'warning', 'error'][level] || 'log';
        console.log(`[page:${tag}] ${String(message).slice(0, 600)}`);
      });
    }

    if (process.env.MOVIX_SMOKE) {
      // Capture de l'écran de chargement (logo, nom) avant la page du site.
      wc.once('did-finish-load', async () => {
        try {
          await new Promise((resolve) => setTimeout(resolve, 400));
          const shot = await wc.capturePage();
          fs.writeFileSync(path.join(__dirname, '..', 'smoke-loading.png'), shot.toPNG());
        } catch {
          // capture facultative
        }
        runSmokeTest(wc);
      });
    }

    wc.on('render-process-gone', (_event, details) => {
      console.error('[movix] renderer terminé :', details.reason);
      if (details.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed()) {
        loadMirror(chainIndex);
      }
    });

    return mainWindow;
  }

  function attachNavigationPolicy(contents) {
    const extra = siteExtraHosts();

    contents.on('will-navigate', (event, url) => {
      if (isAllowedInApp(url, extra)) return;
      event.preventDefault();
      openExternalOrBlock(url);
    });

    contents.setWindowOpenHandler(({ url }) => {
      if (isAllowedInApp(url, extra) && isHttpUrl(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: windowOptions({ width: 1100, height: 760, show: true }),
        };
      }
      openExternalOrBlock(url);
      return { action: 'deny' };
    });

    contents.on('context-menu', (_event, params) => {
      const template = [];
      if (params.linkURL) {
        template.push({
          label: 'Ouvrir le lien dans le navigateur',
          click: () => shell.openExternal(params.linkURL).catch(() => {}),
        });
        template.push({ label: 'Copier l’adresse du lien', click: () => require('electron').clipboard.writeText(params.linkURL) });
        template.push({ type: 'separator' });
      }
      if (params.isEditable) {
        template.push({ label: 'Couper', role: 'cut' }, { label: 'Copier', role: 'copy' }, { label: 'Coller', role: 'paste' });
      } else if (params.selectionText) {
        template.push({ label: 'Copier', role: 'copy' });
      }
      if (template.length) template.push({ type: 'separator' });
      template.push({ label: 'Page précédente', enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() });
      template.push({ label: 'Recharger', click: () => contents.reload() });
      if (IS_DEV) template.push({ label: 'Inspecter', click: () => contents.inspectElement(params.x, params.y) });
      Menu.buildFromTemplate(template).popup();
    });
  }

  // --- Réseau : en-têtes des hébergeurs, CORS, CSP --------------------------

  function installWebRequestHooks(ses) {
    const filter = { urls: ['http://*/*', 'https://*/*'] };
    const mediaTypes = new Set(['media', 'xhr', 'xmlhttprequest', 'other', 'subFrame', 'image', 'script', 'stylesheet', 'font']);

    // Unique hook onBeforeRequest de l'app (Electron n'en accepte qu'un par
    // session) : blocage des pubs, toutes couches confondues.
    ses.webRequest.onBeforeRequest(filter, (details, callback) => {
      const fromMainProcess = details.webContentsId == null;
      if (adBlocker.shouldBlock({ url: details.url, resourceType: details.resourceType, referrer: details.referrer, fromMainProcess })) {
        if (IS_DEV) console.log(`[adblock] bloqué ${details.resourceType} ${details.url.slice(0, 120)}`);
        callback({ cancel: true });
        return;
      }
      if (!fromMainProcess && adBlocker.enabled && adBlocker.strictEmbeds) {
        const context = embedContextOf(details);
        if (context && adBlocker.shouldBlockEmbedRequest({ url: details.url, resourceType: details.resourceType, ...context })) {
          if (IS_DEV) console.log(`[adblock] strict ${details.resourceType} ${details.url.slice(0, 120)} (lecteur ${context.rootHost})`);
          callback({ cancel: true });
          return;
        }
      }
      if (auditAllowed && !fromMainProcess) {
        const key = `${hostnameOf(details.url)} ${details.resourceType}`;
        auditAllowed.set(key, (auditAllowed.get(key) || 0) + 1);
      }
      callback({});
    });

    ses.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
      if (!isProviderUrl(details.url) || !mediaTypes.has(details.resourceType)) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      // Les Sec-Fetch-* d'origine (calculés par Chromium) sont conservés tels quels.
      const ruled = stripSecFetchHeaders(applyMediaProxyHeaderRules(details.url, details.requestHeaders));
      for (const [name, value] of Object.entries(details.requestHeaders)) {
        if (/^sec-fetch-/i.test(name)) ruled[name] = value;
      }
      callback({ requestHeaders: ruled });
    });

    ses.webRequest.onHeadersReceived(filter, (details, callback) => {
      const headers = { ...(details.responseHeaders || {}) };
      const targetHost = hostnameOf(details.url);
      const extra = siteExtraHosts();
      const fromSite = (() => {
        const ref = details.referrer ? hostnameOf(details.referrer) : null;
        return ref ? isSiteHost(ref, extra) : false;
      })();

      const lower = Object.fromEntries(Object.keys(headers).map((key) => [key.toLowerCase(), key]));

      // Un Movix servi avec une CSP stricte bloquerait le script injecté :
      // comme un gestionnaire de userscripts, on la retire sur le site lui-même.
      if (details.resourceType === 'mainFrame' && isSiteHost(targetHost, extra)) {
        for (const name of ['content-security-policy', 'content-security-policy-report-only', 'x-frame-options']) {
          if (lower[name]) delete headers[lower[name]];
        }
      }

      // Parité avec la règle n°1 de l'extension Chrome : CORS ouvert pour les
      // ressources tierces demandées par le site (sources, sous-titres, images…).
      // L'API Movix pose déjà ses propres en-têtes CORS : on ne les touche pas.
      if (fromSite && targetHost && !isSiteHost(targetHost, extra) && !lower['access-control-allow-origin']) {
        headers['Access-Control-Allow-Origin'] = ['*'];
        headers['Access-Control-Allow-Methods'] = ['GET, POST, OPTIONS, HEAD, PUT, DELETE, PATCH'];
        headers['Access-Control-Allow-Headers'] = ['*'];
        headers['Access-Control-Expose-Headers'] = ['*'];
      }
      callback({ responseHeaders: headers });
    });
  }

  // --- Mode TV ----------------------------------------------------------------
  //
  // Plein écran, interface dédiée injectée dans la page du site (tv-app.js) et
  // téléphone en télécommande : un petit serveur HTTP sur le réseau local
  // (lib/tvRemote.js) reçoit les appuis et les rejoue dans la fenêtre.

  const REMOTE_PAGE_PATH = path.join(PAGES_DIR, 'remote.html');
  const NATIVE_KEYS = Object.freeze({ up: 'Up', down: 'Down', left: 'Left', right: 'Right', ok: 'Enter', back: 'Escape' });
  const FRAME_SCRIPT_TIMEOUT_MS = 800;
  const TV_FULLSCREEN_RESTORE_MS = 200;
  // Développement : MOVIX_TV_WINDOWED=1 garde une fenêtre normale en mode TV.
  const TV_WINDOWED = !app.isPackaged && process.env.MOVIX_TV_WINDOWED === '1';

  function tvContents(sender) {
    if (!tvMode || !mainWindow || mainWindow.isDestroyed()) return null;
    const wc = mainWindow.webContents;
    return !sender || sender === wc ? wc : null;
  }

  /** Évalue une expression dans la page et ramène toujours une chaîne. */
  function runInTvPage(expression) {
    const wc = tvContents();
    if (!wc) return Promise.resolve('no-tv');
    const code = `(function(){try{var r=(${expression});return typeof r==='string'?r:'done';}catch(e){return 'error';}})()`;
    return wc.executeJavaScript(code, true).then((r) => (typeof r === 'string' ? r : 'done')).catch(() => 'no-tv');
  }

  /** Lecteur externe : la vidéo vit dans l'iframe d'un autre site. */
  async function controlFrameVideo(wc, key) {
    const code = `(${controlVideo.toString()})(document, ${JSON.stringify(key)})`;
    let frames = [];
    try {
      frames = wc.mainFrame.framesInSubtree.filter((frame) => frame !== wc.mainFrame);
    } catch {
      return '';
    }
    for (const frame of frames) {
      try {
        const label = await Promise.race([
          frame.executeJavaScript(code, true),
          new Promise((resolve) => setTimeout(() => resolve(''), FRAME_SCRIPT_TIMEOUT_MS)),
        ]);
        if (typeof label === 'string' && label) return label;
      } catch {
        // cadre détruit ou pas encore chargé : on passe au suivant
      }
    }
    return '';
  }

  function sendNativeKey(wc, key) {
    const keyCode = NATIVE_KEYS[key];
    if (!keyCode) return;
    wc.sendInputEvent({ type: 'keyDown', keyCode });
    wc.sendInputEvent({ type: 'keyUp', keyCode });
  }

  /** Vrai clic au centre : lance un lecteur qui attend un appui pour démarrer. */
  function clickCenter(wc) {
    const [width, height] = mainWindow.getContentSize();
    const point = { x: Math.round(width / 2), y: Math.round(height / 2), button: 'left', clickCount: 1 };
    wc.sendInputEvent({ type: 'mouseDown', ...point });
    wc.sendInputEvent({ type: 'mouseUp', ...point });
  }

  // Une touche à la fois : un appui maintenu (répétition toutes les 140 ms) ne
  // s'empile pas pendant qu'un lecteur externe met du temps à répondre.
  let remoteKeyBusy = false;
  async function handleRemoteKey(key) {
    if (remoteKeyBusy) return;
    remoteKeyBusy = true;
    try {
      await dispatchRemoteKey(key);
    } finally {
      remoteKeyBusy = false;
    }
  }

  async function dispatchRemoteKey(key) {
    const wc = tvContents();
    if (!wc) return;
    const arg = JSON.stringify(key);
    const result = await runInTvPage(`window.__mewflixTvKey ? window.__mewflixTvKey(${arg}) : 'no-tv'`);
    if (result === 'no-tv') {
      // Page locale (chargement, erreur) : touche clavier native.
      sendNativeKey(wc, key);
      return;
    }
    if (result !== 'no-video') return;
    const label = await controlFrameVideo(wc, key);
    if (label) {
      await runInTvPage(`window.__mewflixTvHud ? window.__mewflixTvHud(${JSON.stringify(label)}) : 'done'`);
      return;
    }
    const fallback = await runInTvPage(`window.__mewflixTvFallback ? window.__mewflixTvFallback(${arg}) : 'none'`);
    if (fallback === 'none' && (key === 'ok' || key === 'playpause')) clickCenter(wc);
  }

  /** Commande validée par lib/tvRemote.js (liste close de touches et d'écrans). */
  function handleRemoteCommand(command) {
    const wc = tvContents();
    if (!wc) return;
    // La télécommande ramène l'app au premier plan si une autre fenêtre l'a recouverte.
    if (!TV_WINDOWED && !mainWindow.isFocused()) mainWindow.focus();
    let work = Promise.resolve();
    if (command.type === 'key') {
      work = handleRemoteKey(command.key);
    } else if (command.type === 'nav') {
      work = runInTvPage(`window.__mewflixTvNav ? window.__mewflixTvNav(${JSON.stringify(command.screen)}) : 'no-tv'`)
        .then((result) => {
          if (result === 'no-tv' && currentMirrorUrl) loadMirror(chainIndex);
        });
    } else if (command.type === 'text') {
      work = runInTvPage(
        `window.__mewflixTvText ? window.__mewflixTvText(${JSON.stringify(command.text)}, ${command.submit === true}) : 'no-tv'`,
      );
    }
    work.catch((err) => console.warn('[tv] commande ignorée :', err && err.message));
  }

  /** Routes de diagnostic du serveur de télécommande (jamais dans un build packagé). */
  function devRemoteRoute(req, res, url) {
    if (req.method !== 'GET' || (url.pathname !== '/shot' && url.pathname !== '/debug')) return false;
    const wc = tvContents();
    const fail = (status) => {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end('indisponible');
    };
    if (!wc) {
      fail(503);
      return true;
    }
    if (url.pathname === '/shot') {
      wc.capturePage().then((image) => {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(image.toPNG());
      }).catch(() => fail(500));
      return true;
    }
    const probe = `JSON.stringify({ path: location.pathname, tv: Boolean(window.__MEWFLIX_TV_ACTIVE__),
      focus: document.activeElement ? (document.activeElement.getAttribute('data-fk') || document.activeElement.tagName) : '',
      focusText: document.activeElement ? String(document.activeElement.textContent || '').slice(0, 60) : '',
      cards: document.querySelectorAll('#mewflix-tv [data-f]').length,
      rows: Array.prototype.map.call(document.querySelectorAll('#mewflix-tv .tv-row:not([hidden]) h2'), function (h) { return h.textContent; }),
      heading: (document.querySelector('#mewflix-tv h1') || {}).textContent || '',
      layer: (document.querySelector('#mewflix-tv .tv-layer, #mewflix-tv .tv-live') || {}).className || '',
      videos: Array.prototype.map.call(document.querySelectorAll('video'), function (v) { return { ready: v.readyState, paused: v.paused, t: Math.round(v.currentTime), vol: v.volume, w: v.videoWidth }; }),
      frames: document.querySelectorAll('iframe').length })`;
    runInTvPage(probe).then((json) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(json);
    }).catch(() => fail(500));
    return true;
  }

  // Un seul démarrage à la fois : deux bascules rapprochées ne créent pas deux
  // serveurs dont l'un resterait à l'écoute sans propriétaire.
  let remoteStarting = null;
  function startRemote() {
    if (remote) return Promise.resolve(remote);
    if (!remoteStarting) {
      remoteStarting = openRemote().finally(() => {
        remoteStarting = null;
      });
    }
    return remoteStarting;
  }

  async function openRemote() {
    let token = String(config.get('tvRemoteToken') || '');
    // Moins de 16 caractères : jeton d'une version de développement, régénéré.
    if (!/^[0-9a-f]{16,64}$/.test(token)) {
      token = tvRemote.newToken();
      config.set('tvRemoteToken', token);
    }
    const server = tvRemote.createRemoteServer({
      token,
      pagePath: REMOTE_PAGE_PATH,
      onCommand: handleRemoteCommand,
      getState: () => ({ app: APP_NAME, version: app.getVersion() }),
      extraRoute: app.isPackaged ? null : devRemoteRoute,
      // Build packagé : seules les machines du réseau commandent, jamais ce PC
      // (le site chargé dans la fenêtre connaît l'adresse et le jeton).
      allowLocal: !app.isPackaged,
    });
    try {
      const port = await tvRemote.listen(server, config.tvRemotePort);
      // Mode TV quitté pendant l'ouverture du port : on referme aussitôt.
      if (!tvMode) {
        server.close();
        return null;
      }
      remote = { server, port, token, qrFor: '', qr: '' };
      console.log(`[tv] télécommande à l'écoute sur le port ${port}`);
      if (!app.isPackaged) console.log(`[tv] adresse (dev) : ${remoteUrl()}`);
    } catch (err) {
      remote = null;
      console.error('[tv] télécommande indisponible :', err && err.message);
    }
    return remote;
  }

  function stopRemote() {
    if (!remote) return;
    const { server } = remote;
    remote = null;
    try {
      server.close();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch {
      // serveur déjà arrêté
    }
  }

  /** Adresse à ouvrir sur le téléphone ; recalculée (l'IP du PC peut changer). */
  function remoteUrl() {
    return remote ? `http://${tvRemote.lanAddress()}:${remote.port}/?t=${remote.token}` : '';
  }

  async function remoteInfo() {
    // Démarrage raté (port, autorisation) : nouvel essai à chaque affichage du QR code.
    if (tvMode && !remote) await startRemote();
    const url = remoteUrl();
    if (!url) return { url: '', qr: '' };
    if (remote.qrFor !== url) {
      let qr = '';
      try {
        qr = await require('qrcode').toDataURL(url, { margin: 2, width: 560, errorCorrectionLevel: 'M' });
      } catch (err) {
        console.warn('[tv] QR code indisponible :', err && err.message);
      }
      if (remote) remote = { ...remote, qrFor: url, qr };
      return { url, qr };
    }
    return { url, qr: remote.qr };
  }

  // Lancement à l'ouverture de session Windows, directement en mode TV. Build
  // portable : l'exe à relancer est celui de l'utilisateur, pas la copie
  // temporaire qu'il extrait.
  function loginItemOptions() {
    return { path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--tv'] };
  }

  function tvAutoStartEnabled() {
    if (!app.isPackaged) return config.get('tvAutoStart') === true;
    try {
      return app.getLoginItemSettings(loginItemOptions()).openAtLogin === true;
    } catch {
      return false;
    }
  }

  function setTvAutoStart(enabled) {
    config.set('tvAutoStart', enabled === true);
    if (app.isPackaged) {
      try {
        app.setLoginItemSettings({ openAtLogin: enabled === true, ...loginItemOptions() });
      } catch (err) {
        console.warn('[tv] lancement au démarrage non réglable :', err && err.message);
      }
    }
    return tvAutoStartEnabled();
  }

  /** Plein écran sans barre de menus en mode TV, fenêtre habituelle sinon. */
  function applyTvWindowState() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setAutoHideMenuBar(!tvMode);
    mainWindow.setMenuBarVisibility(false);
    const savedZoom = Number(config.get('zoomFactor'));
    const zoom = !tvMode && savedZoom > 0.3 && savedZoom < 4 ? savedZoom : 1;
    mainWindow.webContents.setZoomFactor(zoom);
    if (TV_WINDOWED) return;
    if (mainWindow.isFullScreen() !== tvMode) mainWindow.setFullScreen(tvMode);
  }

  // Bascules traitées l'une après l'autre (F9 répété, menu, télécommande).
  let tvModeQueue = Promise.resolve();
  function setTvMode(enabled) {
    const next = () => applyTvMode(enabled);
    tvModeQueue = tvModeQueue.then(next, next);
    return tvModeQueue;
  }

  async function applyTvMode(enabled) {
    tvMode = Boolean(enabled);
    config.set('tvMode', tvMode);
    if (tvMode) await startRemote();
    else stopRemote();
    loadInjectionCode();
    applyTvWindowState();
    refreshMenu();
    console.log(`[tv] mode TV ${tvMode ? 'activé' : 'désactivé'}`);
    if (mainWindow && !mainWindow.isDestroyed() && currentMirrorUrl) loadMirror(chainIndex);
  }

  // --- IPC ------------------------------------------------------------------

  function registerIpc() {
    ipcMain.on('movix:injection-code', (event) => {
      // L'interface TV ne va que dans la fenêtre principale, jamais dans une
      // fenêtre secondaire ouverte par le site.
      event.returnValue = tvContents(event.sender) ? tvInjectionCode + injectionCode : injectionCode;
    });
    ipcMain.on('tv:enabled', (event) => {
      event.returnValue = Boolean(tvContents(event.sender));
    });
    // Bouton « Mode TV » de la barre du site (posé par le preload, clic réel exigé).
    const mainContents = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null);
    ipcMain.on('tv:can-enter', (event) => {
      event.returnValue = !tvMode && event.sender === mainContents();
    });
    ipcMain.handle('tv:enter', (event) => {
      const wc = mainContents();
      if (!wc || tvMode || event.sender !== wc || event.senderFrame !== wc.mainFrame) return false;
      setTvMode(true).catch((err) => console.warn('[tv]', err && err.message));
      return true;
    });
    // Appels du pont TV : cadre principal de la fenêtre principale uniquement
    // (jamais l'iframe d'un lecteur ni une fenêtre secondaire).
    const fromTvPage = (event) => {
      const wc = tvContents(event.sender);
      return Boolean(wc && event.senderFrame === wc.mainFrame);
    };
    // Photo de profil MEWFLIX (drapeaux) : cadre principal de la fenêtre principale uniquement.
    const fromMainPage = (event) => Boolean(mainWindow && !mainWindow.isDestroyed()
      && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame);
    ipcMain.handle('profile:flags', (event) => (fromMainPage(event) ? require('./lib/flags').listFlags() : []));
    ipcMain.handle('profile:flag', (event, code) => (fromMainPage(event) ? require('./lib/flags').flagSvg(String(code)) : ''));
    ipcMain.handle('tv:info', async (event) => {
      if (!fromTvPage(event)) return {};
      const info = await remoteInfo();
      return { version: app.getVersion(), remoteUrl: info.url, qr: info.qr, autoStart: tvAutoStartEnabled() };
    });
    ipcMain.handle('tv:set-autostart', (event, enabled) => (fromTvPage(event) ? setTvAutoStart(enabled === true) : false));
    ipcMain.handle('tv:exit', (event) => {
      if (fromTvPage(event)) setTvMode(false).catch((err) => console.warn('[tv]', err && err.message));
    });
    ipcMain.handle('tv:quit', (event) => {
      if (fromTvPage(event)) app.quit();
    });
    ipcMain.handle('gm:fetch', (event, message) => gmFetch(message || {}, event.sender.session));
    ipcMain.handle('gm:abort', (_event, id) => abortGmRequest(id));
    ipcMain.handle('movix:open-external', (_event, url) => openExternalOrBlock(String(url)));
    ipcMain.on('movix:adblock-state', (event) => {
      event.returnValue = adBlocker.enabled;
    });
    ipcMain.on('movix:popup-blocked', (_event, url) => {
      adBlocker.recordBlockedPopup(String(url));
      if (IS_DEV) console.log(`[adblock] popup neutralisé : ${String(url).slice(0, 120)}`);
    });
    ipcMain.handle('movix:retry', () => restartFromScratch());
    ipcMain.handle('movix:status', () => ({
      version: app.getVersion(),
      tried: chain,
      lastFailure,
      forcedSiteUrl: config.forcedSiteUrl,
      githubUrl: address ? address.githubUrl : 'https://github.com/movixstream/MovixOpenSource',
      telegramUrl: address ? address.telegramUrl : 'https://t.me/movix_site',
      source: address ? address.source : '',
    }));
  }

  // --- Menu -----------------------------------------------------------------

  function refreshMenu() {
    if (!address) return;
    // Les serveurs sont numérotés, jamais nommés par leur domaine.
    const mirrors = chain.map((url, index) => ({ url, label: `Serveur ${index + 1}` }));
    const menu = buildMenu({
      appName: APP_NAME,
      reload: () => mainWindow && mainWindow.webContents.reload(),
      home: () => loadMirror(chainIndex >= 0 && chainIndex < chain.length ? chainIndex : 0),
      back: () => mainWindow && mainWindow.webContents.navigationHistory.goBack(),
      forward: () => mainWindow && mainWindow.webContents.navigationHistory.goForward(),
      mirrors,
      currentMirrorUrl,
      siteForced: Boolean(config.forcedSiteUrl),
      adBlockEnabled: adBlocker.enabled,
      toggleAdBlock: setAdBlock,
      strictEmbedsEnabled: adBlocker.strictEmbeds,
      toggleStrictEmbeds: setStrictEmbeds,
      tvModeEnabled: tvMode,
      toggleTvMode: (enabled) => {
        setTvMode(enabled).catch((err) => console.warn('[tv]', err && err.message));
      },
      secureDnsEnabled: config.secureDnsEnabled,
      toggleSecureDns: setSecureDns,
      localVipEnabled: config.localVipEnabled,
      toggleLocalVip: (enabled) => {
        config.set('localVip', Boolean(enabled));
        loadInjectionCode();
        refreshMenu();
        if (mainWindow) mainWindow.webContents.reload();
      },
      selectMirror: (url) => {
        const index = chain.indexOf(url);
        if (index >= 0) {
          config.set('lastMirror', url);
          loadMirror(index);
        }
      },
      refreshMirrors: () => restartFromScratch(),
      checkUpdates: () => checkForUpdates(true),
      openExternal: (url) => shell.openExternal(url).catch(() => {}),
      openConfigFolder: () => shell.openPath(app.getPath('userData')),
      about: showAbout,
      githubUrl: address.githubUrl,
      telegramUrl: address.telegramUrl,
    });
    Menu.setApplicationMenu(menu);
  }

  function showAbout() {
    const serverIndex = chain.indexOf(currentMirrorUrl);
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: `À propos de ${APP_NAME}`,
      message: `${APP_NAME} ${app.getVersion()} — ${BRAND.TAGLINE}`,
      detail: [
        `Serveur : ${serverIndex >= 0 ? `n°${serverIndex + 1}` : '(aucun)'}${config.forcedSiteUrl ? ' (imposé par la configuration)' : ''} · ${chain.length} connus`,
        (() => {
          const s = adBlocker.summary();
          return s.enabled
            ? `Blocage des pubs : actif (moteur ${s.engine}) — ${s.requests} requêtes et ${s.popups} popups bloqués${s.top.length ? ` · ${s.top.join(', ')}` : ''}`
            : 'Blocage des pubs : désactivé';
        })(),
        `DNS sécurisé (DoH) : ${config.secureDnsEnabled ? 'actif' : 'désactivé'}`,
        `Statut VIP local : ${config.localVipEnabled ? 'actif' : 'désactivé'}`,
        `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
      ].join('\n'),
      buttons: ['Fermer'],
    }).catch(() => {});
  }

  // --- Mises à jour (releases GitHub, build packagé uniquement) ---------------

  let autoUpdater = null;

  // Windows : téléchargement et installation automatiques (electron-updater,
  // releases GitHub du fork). macOS et Linux : l'installation automatique
  // exige une app signée (Apple) ou un AppImage ; on vérifie la dernière
  // release et on propose le téléchargement.
  const RELEASES_API = 'https://api.github.com/repos/taharhajji/MovixOpenSource/releases/latest';
  const RELEASES_PAGE = 'https://github.com/taharhajji/MovixOpenSource/releases/latest';

  function versionParts(v) {
    return String(v || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  }
  function isNewerVersion(candidate, current) {
    const a = versionParts(candidate);
    const b = versionParts(current);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    }
    return false;
  }

  async function checkReleasesPage(interactive) {
    try {
      const { net } = require('electron');
      const res = await net.fetch(RELEASES_API, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': `${APP_NAME}/${app.getVersion()}` },
      });
      if (!res.ok) throw new Error(`GitHub ${res.status}`);
      const data = await res.json();
      const latest = String(data.tag_name || data.name || '').replace(/^v/i, '');
      console.log(`[movix] mise à jour : dernière release ${latest || '?'}, installée ${app.getVersion()}`);
      if (latest && isNewerVersion(latest, app.getVersion())) {
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'Nouvelle version',
          message: `${APP_NAME} ${latest} est disponible (installée : ${app.getVersion()}).`,
          detail: process.platform === 'darwin'
            ? 'Télécharge le zip pour ton Mac, puis remplace l’app dans Applications.'
            : 'Télécharge le paquet pour ton système, puis installe-le par-dessus la version actuelle.',
          buttons: ['Télécharger', 'Plus tard'],
          defaultId: 0,
          cancelId: 1,
        });
        if (response === 0) shell.openExternal(RELEASES_PAGE);
      } else if (interactive) {
        await dialog.showMessageBox(mainWindow, {
          type: 'info', title: 'Mises à jour', message: `${APP_NAME} ${app.getVersion()} est à jour.`, buttons: ['OK'],
        });
      }
    } catch (err) {
      console.warn('[movix] mise à jour :', err && err.message);
      if (interactive) {
        dialog.showMessageBox(mainWindow, {
          type: 'warning', title: 'Mises à jour', message: 'Impossible de vérifier les mises à jour.',
          detail: err && err.message ? err.message : String(err), buttons: ['OK'],
        }).catch(() => {});
      }
    }
  }

  // macOS et Linux : téléchargement et installation par l'app elle-même
  // (lib/selfUpdate.js), au redémarrage ou à la fermeture.
  const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
  let selfUpdater = null;
  let selfInstallOnQuit = false;
  let selfInstalling = false;
  let offeredVersion = '';

  async function applySelfUpdate(restart) {
    selfInstalling = true;
    const result = await selfUpdater.install();
    if (result.ok) {
      if (restart && result.relaunch === 'restart') app.relaunch();
      app.quit();
      return;
    }
    selfInstalling = false;
    console.warn('[movix] mise à jour : installation impossible :', result.reason);
    if (result.reason === 'no-sudo' && result.file) {
      shell.openPath(result.file);
      return;
    }
    const translocated = result.reason === 'translocated';
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Mise à jour',
      message: translocated
        ? `Pour les mises à jour automatiques, glisse ${APP_NAME} dans le dossier Applications.`
        : 'La mise à jour n’a pas pu s’installer toute seule.',
      detail: translocated ? '' : `${result.reason}. Tu peux la télécharger à la main.`,
      buttons: ['Télécharger', 'Fermer'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) shell.openExternal(RELEASES_PAGE);
  }

  async function offerSelfUpdate(version) {
    if (offeredVersion === version) return;
    offeredVersion = version;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      title: 'Mise à jour prête',
      message: `${APP_NAME} ${version} est téléchargé.`,
      detail: 'Redémarrer maintenant pour l’installer ? Sinon elle s’installera à la fermeture.',
      buttons: ['Redémarrer', 'Plus tard'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) applySelfUpdate(true);
    else selfInstallOnQuit = true;
  }

  async function checkSelfUpdate(interactive) {
    const state = await selfUpdater.check();
    if (state.status === 'ready') {
      if (interactive) offeredVersion = '';
      offerSelfUpdate(state.version);
    } else if (state.status === 'none') {
      if (interactive) {
        dialog.showMessageBox(mainWindow, {
          type: 'info', title: 'Mises à jour', message: `${APP_NAME} ${app.getVersion()} est à jour.`, buttons: ['OK'],
        }).catch(() => {});
      }
    } else if (interactive || offeredVersion !== state.version) {
      // Pas de fichier pour ce système ou échec : ancienne méthode (page de
      // téléchargement), proposée une fois par version.
      offeredVersion = state.version;
      checkReleasesPage(interactive);
    }
  }

  function initAutoUpdate() {
    if (!app.isPackaged) return;
    setInterval(() => checkForUpdates(false), UPDATE_CHECK_INTERVAL_MS);
    if (process.platform !== 'win32') {
      selfUpdater = require('./lib/selfUpdate').createSelfUpdater({
        app,
        fetchImpl: (url, init) => require('electron').net.fetch(url, init),
        releasesApi: RELEASES_API,
        isNewer: isNewerVersion,
        log: (msg) => console.log(`[movix] mise à jour : ${msg}`),
      });
      app.on('before-quit', (event) => {
        if (!selfInstallOnQuit || selfInstalling) return;
        event.preventDefault();
        selfInstallOnQuit = false;
        applySelfUpdate(false);
      });
      checkSelfUpdate(false);
      return;
    }
    try {
      ({ autoUpdater } = require('electron-updater'));
    } catch (err) {
      console.warn('[movix] electron-updater indisponible :', err.message);
      return;
    }
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('error', (err) => console.warn('[movix] mise à jour :', err && err.message));
    autoUpdater.on('update-available', (info) => console.log(`[movix] mise à jour : ${info.version} disponible, téléchargement…`));
    autoUpdater.on('update-not-available', () => console.log(`[movix] mise à jour : ${app.getVersion()} est à jour`));
    autoUpdater.on('update-downloaded', (info) => {
      // Vérification toutes les 6 h : la même version n'est proposée qu'une fois.
      if (offeredVersion === info.version) return;
      offeredVersion = info.version;
      dialog.showMessageBox(mainWindow, {
        type: 'question',
        title: 'Mise à jour prête',
        message: `${APP_NAME} ${info.version} est téléchargé.`,
        detail: 'Redémarrer maintenant pour l’installer ? Sinon elle s’installera à la fermeture.',
        buttons: ['Redémarrer', 'Plus tard'],
        defaultId: 0,
        cancelId: 1,
      }).then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall();
      }).catch(() => {});
    });
    checkForUpdates(false);
  }

  function checkForUpdates(interactive) {
    if (process.platform !== 'win32' && app.isPackaged) {
      if (selfUpdater) return checkSelfUpdate(interactive);
      return checkReleasesPage(interactive);
    }
    if (!autoUpdater) {
      if (interactive) {
        dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'Mises à jour',
          message: app.isPackaged
            ? 'Le module de mise à jour n’est pas disponible.'
            : 'Les mises à jour automatiques ne s’appliquent qu’au build packagé.',
          buttons: ['OK'],
        }).catch(() => {});
      }
      return;
    }
    autoUpdater.checkForUpdates().then((result) => {
      if (!interactive) return;
      const available = result && result.updateInfo && result.updateInfo.version !== app.getVersion();
      if (!available) {
        dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'Mises à jour',
          message: `${APP_NAME} ${app.getVersion()} est à jour.`,
          buttons: ['OK'],
        }).catch(() => {});
      }
    }).catch((err) => {
      if (interactive) {
        dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Mises à jour',
          message: 'Impossible de vérifier les mises à jour.',
          detail: err && err.message ? err.message : String(err),
          buttons: ['OK'],
        }).catch(() => {});
      }
    });
  }

  // --- Test de fumée (MOVIX_SMOKE=1) : vérifie l'injection et le pont GM ------

  async function runSmokeTest(wc) {
    const pageUrl = wc.getURL();
    if (!isChainUrl(pageUrl)) {
      wc.once('did-finish-load', () => runSmokeTest(wc));
      return;
    }
    const probeUrl = `${new URL(pageUrl).origin}/`;
    const snippet = `
      new Promise((resolve) => {
        const out = {
          url: location.href,
          bridge: window.__MOVIX_DESKTOP_BRIDGE_READY === true,
          gm: typeof GM_xmlhttpRequest,
          userscript: window.hasMovixUserscript === true || window.__MOVIX_EXTENSION_INSTALLED === true,
          dataset: document.documentElement.dataset.movixExtension,
          chromeShim: typeof chrome === 'object' && !!chrome.declarativeNetRequest,
          adPopupMode: (function() { try { return localStorage.getItem('settings_ad_popup_mode'); } catch (e) { return null; } })(),
          swiftflux: (function() {
            try {
              var prefs = JSON.parse(localStorage.getItem('settings_source_priority_prefs') || 'null');
              var order = prefs && prefs.categories && prefs.categories.moviesTv && prefs.categories.moviesTv.sourceOrder;
              if (!order) return null;
              var idx = order.findIndex(function(e) { return e && e.id === 'swiftflux'; });
              return { position: idx + 1, of: order.length, enabled: idx >= 0 ? order[idx].enabled : null };
            } catch (e) { return null; }
          })(),
          theme: !!document.getElementById('orbit-theme'),
          heroPromos: (function() { try { return localStorage.getItem('hero_promos_cache'); } catch (e) { return null; } })(),
          heroPromoVisible: /jouer sur roblox|fait par les mêmes développeurs/i.test(document.body ? document.body.innerText : ''),
          vip: (function() {
            try {
              localStorage.removeItem('is_vip');
              return localStorage.getItem('is_vip') === 'true' && window.__ORBIT_LOCAL_VIP__ === true;
            } catch (e) { return false; }
          })(),
        };
        if (typeof GM_xmlhttpRequest !== 'function') return resolve(out);
        // Pub : une requête vers une régie connue doit échouer (ERR_BLOCKED_BY_CLIENT)
        // et un popup vers un smartlink doit être neutralisé (objet factice, pas d'ouverture).
        const adProbe = fetch('https://www.google-analytics.com/analytics.js', { mode: 'no-cors', cache: 'no-store' })
          .then(() => 'chargé', () => 'bloqué');
        try {
          const popup = window.open('https://smartlink.example-ads.test/go?x=1', '_blank');
          out.adPopup = popup && typeof popup.close === 'function' ? 'neutralisé' : 'ouvert';
        } catch (e) { out.adPopup = 'erreur'; }
        // Marque du site : attend le header React, puis lit le texte du lien logo.
        const brandProbe = new Promise((done) => {
          const started = Date.now();
          let firstSeenAt = 0;
          (function poll() {
            const link = document.querySelector('header a[href="/"]');
            const text = link ? link.textContent.trim() : '';
            if (text) {
              if (!firstSeenAt) firstSeenAt = Date.now();
              // Laisse 1,5 s au remplacement après l'apparition du header.
              if (!/movix/i.test(text) || Date.now() - firstSeenAt > 1500) return done(text);
            }
            if (Date.now() - started > 20000) return done(text || null);
            setTimeout(poll, 100);
          })();
        });
        const finish = (extra) => Promise.all([adProbe, brandProbe])
          .then(([adResult, brandResult]) => resolve({ ...out, adProbe: adResult, headerBrand: brandResult, ...extra }));
        const timer = setTimeout(() => finish({ probe: 'timeout' }), 15000);
        GM_xmlhttpRequest({
          method: 'GET',
          url: ${JSON.stringify(probeUrl)},
          headers: { 'X-Movix-Smoke': '1' },
          onload: (r) => { clearTimeout(timer); finish({ probe: { status: r.status, finalUrl: r.finalUrl, bytes: (r.responseText || '').length, headers: r.responseHeaders.split('\\r\\n').length } }); },
          onerror: (e) => { clearTimeout(timer); finish({ probe: { error: e.error } }); },
        });
      })`;
    let result;
    try {
      result = await wc.executeJavaScript(snippet, true);
    } catch (err) {
      result = { error: err && err.message };
    }
    if (result) {
      result.adBlock = adBlocker.summary();
      result.windowTitle = mainWindow ? mainWindow.getTitle() : null;
    }
    // Suivi partagé (MOVIX_SMOKE_SYNC=1) : depuis la page du site, crée un groupe
    // sur le vrai serveur, demande un code, puis quitte le groupe (effacé côté serveur).
    if (result && process.env.MOVIX_SMOKE_SYNC) {
      try {
        result.sync = await wc.executeJavaScript(`(async function() {
          var sync = window.__mewflixSync;
          if (!sync) return 'absent';
          if (sync.isPaired()) return 'déjà relié';
          try {
            var created = await sync.createCode();
            var devices = await sync.devices();
            await sync.leave();
            return /^[A-Z2-9]{6}$/.test(created.code) && devices.length === 1 && !sync.isPaired() ? 'ok (' + devices[0].name + ')' : 'réponse inattendue';
          } catch (e) { return 'erreur ' + (e && (e.code || e.message)); }
        })()`, true);
      } catch (err) {
        result.sync = `erreur ${err && err.message}`;
      }
    }
    const syncOk = !process.env.MOVIX_SMOKE_SYNC || (result && /^ok /.test(String(result.sync)));
    const adOk = !adBlocker.enabled
      || (result && result.adProbe === 'bloqué' && result.adPopup === 'neutralisé' && result.adPopupMode === 'auto');
    const titleOk = result && result.windowTitle === APP_NAME;
    const brandOk = !config.hideSiteBranding
      || (result && typeof result.headerBrand === 'string' && !/movix/i.test(result.headerBrand));
    const vipOk = !config.localVipEnabled || (result && result.vip === true);
    const swiftfluxOk = config.swiftfluxSource === 'keep'
      || (result && result.swiftflux && result.swiftflux.position === result.swiftflux.of
        && result.swiftflux.enabled === (config.swiftfluxSource !== 'off'));
    const ok = result && result.bridge && result.gm === 'function' && result.userscript
      && result.probe && result.probe.status === 200 && adOk && titleOk && brandOk && vipOk && swiftfluxOk && syncOk;
    // Capture de la fenêtre pour vérification visuelle (desktop/smoke.png).
    try {
      const shot = await wc.capturePage();
      fs.writeFileSync(path.join(__dirname, '..', 'smoke.png'), shot.toPNG());
    } catch (err) {
      console.warn('[movix:smoke] capture impossible :', err && err.message);
    }
    console.log(`[movix:smoke] ${JSON.stringify(result)}`);
    console.log(`[movix:smoke] ${ok ? 'OK' : 'ÉCHEC'}`);
    if (ok && process.env.MOVIX_AUDIT_EMBED) {
      await runEmbedAudit(wc, process.env.MOVIX_AUDIT_EMBED);
      setTimeout(() => app.exit(0), 200);
      return;
    }
    if (ok && process.env.MOVIX_SMOKE_PLAY) {
      const playOk = await runPlaybackTest(wc, process.env.MOVIX_SMOKE_PLAY);
      setTimeout(() => app.exit(playOk ? 0 : 2), 200);
      return;
    }
    if (ok && process.env.MOVIX_SMOKE_TV_BUTTON) {
      const buttonOk = await runTvButtonTest(wc);
      setTimeout(() => app.exit(buttonOk ? 0 : 3), 200);
      return;
    }
    setTimeout(() => app.exit(ok ? 0 : 1), 200);
  }

  // Boutons du mode TV : MOVIX_SMOKE_TV_BUTTON=1 (avec MOVIX_TV_WINDOWED=1 pour
  // rester en fenêtre). Vrais clics souris : « Mode TV » dans la barre du site
  // doit activer le mode, « Quitter le mode TV » du menu latéral le couper ; un
  // clic simulé par un script de la page ne doit rien faire.
  async function runTvButtonTest(wc) {
    const SMOKE_POLL_MS = 250;
    const SMOKE_POLLS = 60;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const centerOf = (selector) => wc.executeJavaScript(`(function () {
      var node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return null;
      var r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2, text: String(node.textContent || '').trim() } : null;
    })()`, true).catch(() => null);
    const click = (point) => {
      const zoom = wc.getZoomFactor();
      const at = { x: Math.round(point.x * zoom), y: Math.round(point.y * zoom), button: 'left', clickCount: 1 };
      wc.sendInputEvent({ type: 'mouseDown', ...at });
      wc.sendInputEvent({ type: 'mouseUp', ...at });
    };
    const until = async (test) => {
      for (let i = 0; i < SMOKE_POLLS; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        if (await test()) return true;
        // eslint-disable-next-line no-await-in-loop
        await wait(SMOKE_POLL_MS);
      }
      return false;
    };
    const shoot = async (name) => {
      try {
        fs.writeFileSync(path.join(__dirname, '..', name), (await wc.capturePage()).toPNG());
      } catch (err) {
        console.warn('[movix:smoke] capture impossible :', err && err.message);
      }
    };
    const report = { button: null, scriptedClickIgnored: false, entered: false, exitButton: null, left: false };
    const onSelector = '[data-mewflix-tv-toggle]';
    await until(async () => Boolean(await centerOf(onSelector)));
    const on = await centerOf(onSelector);
    report.button = on ? on.text : null;
    if (on) {
      await shoot('smoke-tv-button.png');
      await wc.executeJavaScript(`document.querySelector(${JSON.stringify(onSelector)}).click()`, true).catch(() => {});
      await wait(1500);
      report.scriptedClickIgnored = !tvMode;
      click(on);
      report.entered = await until(async () => tvMode);
    }
    if (report.entered) {
      // La boîte du QR code s'ouvre au premier affichage : on la ferme d'abord.
      const dialog = '#mewflix-tv .tv-dialog .tv-btn';
      if (await until(async () => Boolean(await centerOf(dialog)))) {
        click(await centerOf(dialog));
        await wait(600);
      }
      const offSelector = '#mewflix-tv [data-fk="nav:exit"]';
      const off = await centerOf(offSelector);
      report.exitButton = off ? 'présent' : null;
      await shoot('smoke-tv-mode.png');
      if (off) {
        click(off);
        report.left = await until(async () => !tvMode);
      }
    }
    const ok = Boolean(report.button && report.scriptedClickIgnored && report.entered && report.exitButton && report.left);
    console.log(`[movix:smoke] boutons mode TV ${JSON.stringify(report)}`);
    console.log(`[movix:smoke] boutons mode TV : ${ok ? 'OK' : 'ÉCHEC'}`);
    return ok;
  }

  // Audit des lecteurs externes : MOVIX_AUDIT_EMBED=/watch/movie/<id>
  // [MOVIX_AUDIT_SOURCE=omega|frembed|…] [MOVIX_AUDIT_OUT=<dossier>].
  // Désactive les sources directes pour forcer un lecteur en iframe, clique
  // dans le lecteur, puis écrit une capture d'écran et l'inventaire : cadres
  // chargés, hôtes tiers laissés passer, requêtes et popups bloqués.
  async function runEmbedAudit(wc, pathname) {
    const outDir = process.env.MOVIX_AUDIT_OUT || path.join(__dirname, '..');
    const source = process.env.MOVIX_AUDIT_SOURCE || '';
    const origin = new URL(wc.getURL()).origin;
    const DIRECT = ['nexus_hls', 'bravo', 'mp4', 'darkino', 'swiftflux', 'nexus_file'];
    await wc.executeJavaScript(`(function() {
      try {
        var KEY = 'settings_source_priority_prefs';
        var prefs = JSON.parse(localStorage.getItem(KEY));
        var tv = prefs.categories.moviesTv;
        var direct = ${JSON.stringify(DIRECT)};
        var wanted = ${JSON.stringify(source)};
        tv.sourceOrder.forEach(function(e) { e.enabled = direct.indexOf(e.id) < 0; });
        if (wanted) {
          var i = tv.sourceOrder.findIndex(function(e) { return e.id === wanted; });
          if (i > 0) tv.sourceOrder.unshift(tv.sourceOrder.splice(i, 1)[0]);
        }
        tv.pinnedSource = null;
        localStorage.setItem(KEY, JSON.stringify(prefs));
        localStorage.removeItem('playerLastId');
        return true;
      } catch (e) { return String(e); }
    })()`, true).catch(() => {});
    auditAllowed = new Map();
    const blockedBefore = adBlocker.stats ? { ...adBlocker.stats } : {};
    console.log(`[movix:audit] ${origin}${pathname} (source ${source || 'auto'})`);
    await wc.loadURL(`${origin}${pathname}`).catch(() => {});
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(22000);
    const shoot = async (name) => {
      try {
        const shot = await wc.capturePage();
        fs.writeFileSync(path.join(outDir, name), shot.toPNG());
      } catch (err) { console.warn('[movix:audit] capture impossible :', err && err.message); }
    };
    await shoot(`audit-${source || 'auto'}-1.png`);
    // Deux clics au centre du lecteur : c'est là que les régies accrochent leurs popups.
    const [w, h] = mainWindow.getContentSize();
    for (let i = 0; i < 2; i++) {
      wc.sendInputEvent({ type: 'mouseDown', x: Math.round(w / 2), y: Math.round(h / 2), button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x: Math.round(w / 2), y: Math.round(h / 2), button: 'left', clickCount: 1 });
      await wait(4000);
    }
    await shoot(`audit-${source || 'auto'}-2.png`);
    const frames = wc.mainFrame.framesInSubtree.map((f) => String(f.url).slice(0, 110)).filter((u) => u && u !== 'about:blank');
    const page = await wc.executeJavaScript(`({
      videos: document.querySelectorAll('video').length,
      iframes: Array.from(document.querySelectorAll('iframe')).map(function(f) { return String(f.src).slice(0, 110); }),
      text: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 160)
    })`, true).catch((e) => ({ error: e && e.message }));
    // État de la vidéo dans chaque cadre : le lecteur doit encore lire en mode strict.
    const frameVideos = [];
    for (const f of wc.mainFrame.framesInSubtree) {
      if (f === wc.mainFrame) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        const state = await f.executeJavaScript(`Array.from(document.querySelectorAll('video')).map(function(v) {
          return { rs: v.readyState, t: Math.round(v.currentTime), paused: v.paused, w: v.videoWidth };
        })`, true);
        frameVideos.push({ frame: String(f.url).slice(0, 60), videos: state });
      } catch (err) { frameVideos.push({ frame: String(f.url).slice(0, 60), error: err && err.message }); }
    }
    page.frameVideos = frameVideos;
    const allowed = Array.from(auditAllowed.entries()).sort((a, b) => b[1] - a[1]).slice(0, 60).map(([k, n]) => `${k} (${n})`);
    auditAllowed = null;
    const report = { pathname, source, page, frames, allowed, blockedBefore, blockedAfter: adBlocker.stats, summary: adBlocker.summary ? adBlocker.summary() : null };
    fs.writeFileSync(path.join(outDir, `audit-${source || 'auto'}.json`), JSON.stringify(report, null, 2));
    console.log(`[movix:audit] ${JSON.stringify({ page, frames: frames.length, allowedHosts: allowed.length })}`);
  }

  // Lecture vidéo réelle : MOVIX_SMOKE_PLAY=/watch/movie/<id>. Attend qu'un
  // <video> de la page avance (lecture effective), capture desktop/smoke-play.png.
  async function runPlaybackTest(wc, pathname) {
    const origin = new URL(wc.getURL()).origin;
    console.log(`[movix:play] navigation vers ${origin}${pathname}`);
    await wc.loadURL(`${origin}${pathname}`).catch(() => {});
    const snippet = `
      new Promise((resolve) => {
        const started = Date.now();
        const seen = { videos: 0, iframes: 0, maxReadyState: 0, maxTime: 0, src: '' };
        (function poll() {
          const videos = Array.from(document.querySelectorAll('video'));
          seen.videos = videos.length;
          seen.iframes = document.querySelectorAll('iframe').length;
          for (const v of videos) {
            seen.maxReadyState = Math.max(seen.maxReadyState, v.readyState);
            seen.maxTime = Math.max(seen.maxTime, v.currentTime || 0);
            if (!seen.src && (v.currentSrc || v.src)) seen.src = String(v.currentSrc || v.src).slice(0, 80);
            if (v.readyState >= 3 && v.currentTime > 1 && !v.paused) {
              return resolve({ playing: true, elapsedMs: Date.now() - started, ...seen });
            }
            if (v.paused && v.readyState >= 2 && v.currentTime < 0.5) { try { v.muted = true; v.play().catch(() => {}); } catch (e) {} }
          }
          if (Date.now() - started > 120000) return resolve({ playing: false, elapsedMs: Date.now() - started, ...seen });
          setTimeout(poll, 500);
        })();
      })`;
    let result;
    try {
      result = await wc.executeJavaScript(snippet, true);
    } catch (err) {
      result = { playing: false, error: err && err.message };
    }
    try {
      const shot = await wc.capturePage();
      fs.writeFileSync(path.join(__dirname, '..', 'smoke-play.png'), shot.toPNG());
    } catch {
      // capture facultative
    }
    console.log(`[movix:play] ${JSON.stringify(result)}`);
    console.log(`[movix:play] ${result.playing ? 'LECTURE OK' : 'PAS DE LECTURE'}`);
    return Boolean(result.playing);
  }

  // --- Cycle de vie -----------------------------------------------------------

  app.on('second-instance', (_event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    // Relancée avec --tv alors qu'elle tourne déjà : on passe en mode TV.
    if (Array.isArray(argv) && argv.includes('--tv') && !tvMode) {
      setTvMode(true).catch((err) => console.warn('[tv]', err && err.message));
    }
  });

  app.on('web-contents-created', (_event, contents) => {
    attachNavigationPolicy(contents);
  });

  app.on('window-all-closed', () => app.quit());

  // DNS sécurisé (DNS-over-HTTPS) : même rôle que le DNS 1.1.1.1 de l'app
  // mobile. Les fournisseurs d'accès filtrent certains hébergeurs vidéo en
  // détournant leur DNS (réponses ERR_CERT_AUTHORITY_INVALID /
  // ERR_CONNECTION_RESET) ; la résolution chiffrée via Cloudflare/Google/Quad9
  // contourne ce détournement pour toute l'app (pages, extension, flux).
  function applySecureDns() {
    const enabled = config.secureDnsEnabled;
    try {
      app.configureHostResolver(enabled ? {
        enableBuiltInResolver: true,
        secureDnsMode: 'secure',
        secureDnsServers: [
          'https://cloudflare-dns.com/dns-query',
          'https://dns.google/dns-query',
          'https://dns.quad9.net/dns-query',
        ],
      } : { secureDnsMode: 'off' });
      console.log(`[dns] DNS sécurisé ${enabled ? 'actif (DoH Cloudflare/Google/Quad9)' : 'désactivé'}`);
    } catch (err) {
      console.warn('[dns] configuration impossible :', err && err.message);
    }
  }

  function setSecureDns(enabled) {
    config.set('secureDns', Boolean(enabled));
    applySecureDns();
    refreshMenu();
  }

  app.whenReady().then(async () => {
    applySecureDns();
    loadInjectionCode();
    installWebRequestHooks(session.defaultSession);
    registerIpc();
    if (tvMode) await startRemote();

    createMainWindow();
    loadLocalPage('loading.html');
    if (IS_DEV && process.argv.includes('--dev')) mainWindow.webContents.openDevTools({ mode: 'detach' });

    await resolveAddress();
    loadMirror(0);
    initAutoUpdate();
    console.log(`[adblock] ${adBlocker.enabled ? 'actif' : 'désactivé'} (config/--adblock/MOVIX_ADBLOCK)`);
    adBlocker.load((url, init) => net.fetch(url, init)).catch(() => {});
  }).catch((err) => {
    console.error('[movix] démarrage impossible', err);
    dialog.showErrorBox(APP_NAME, `Démarrage impossible : ${err && err.message ? err.message : err}`);
    app.quit();
  });
}
