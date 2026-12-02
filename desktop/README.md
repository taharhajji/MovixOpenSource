# MEWFLIX — Application de bureau (Windows)

Application Windows (`.exe`) construite avec Electron, qui charge le site Movix sous une identité propre (« MEWFLIX »). Même principe que l'[app mobile](../app/README.md) : elle charge le site Movix en direct — donc l'API et les serveurs de production, sans copie du front à maintenir — avec l'extension Movix intégrée (le userscript + un pont `GM_*` natif, sans CORS) et la bascule automatique entre miroirs.

## Ce que fait l'app

- **Résolution des miroirs** : `rentry.co/movix` → `https://<hôte>/address.json` → cache local → liste codée en dur (même chaîne que l'app mobile). Le dernier miroir qui a répondu est essayé en premier.
- **Bascule automatique** : erreur réseau ou HTTP 5xx/52x sur un miroir → le suivant ; tous en échec → page d'erreur avec « Réessayer ».
- **Extension intégrée** : `userscript/movix.user.js` est injecté dans la page avant tout script du site. `GM_xmlhttpRequest` est exécuté par le processus principal (en-têtes `Origin`/`Referer`/`User-Agent` libres, redirections suivies avec les règles d'en-têtes par hébergeur). Le site détecte l'extension exactement comme avec Tampermonkey.
- **Requêtes média natives** : les règles d'en-têtes des hébergeurs (Fsvid, Vidzy, Uqload, LuluStream, Veev, Vidara) sont aussi appliquées aux requêtes émises par le moteur web (`<video>`, segments), l'équivalent des règles `declarativeNetRequest` de l'extension Chrome. CORS ouvert pour les ressources tierces demandées par le site, sans toucher aux en-têtes posés par l'API Movix.
- **Navigation** : les domaines Movix et l'OAuth Discord/Google restent dans la fenêtre ; régies pub, Telegram et liens externes s'ouvrent dans le navigateur par défaut.
- **Session persistante** (connexion, profils, préférences), fenêtre restaurée, zoom, plein écran (F11), menu caché (touche Alt).
- **Mises à jour automatiques** depuis les releases GitHub du dépôt (build packagé uniquement).

## Identité de l'app (dissociée du site)

L'interface ne mentionne pas Movix : nom de fenêtre, menus, pages de chargement/erreur, boîtes de dialogue, nom de l'exe et icône sont ceux d'**MEWFLIX**. Le titre de la fenêtre reste « MEWFLIX » quel que soit le `<title>` du site, et les miroirs sont présentés comme « Serveur 1, 2, … », jamais par leur domaine. Dans la page elle-même, la marque du site est masquée : images de logo et intro animée cachées par CSS injecté, texte « MOVIX » du header et du footer remplacé par le nom de l'app (couleur accent), rejoué après chaque re-rendu React. Les autres mentions dans le contenu (textes d'aide, page « C'est quoi… ») restent telles quelles. Pour réafficher la marque du site : `MEWFLIX.exe --site-branding=on`, `MOVIX_SITE_BRANDING=1`, ou `"hideSiteBranding": false` dans `config.json`.

Tout part de [`src/branding.js`](src/branding.js) (nom, slogan, identifiant, couleurs, jeton User-Agent `MewflixDesktop/<version>`). Pour renommer : modifier ce fichier et les champs `name` / `productName` / `build.appId` / `build.nsis.shortcutName` de `package.json`, puis `npm run icon` pour regénérer `build/icon.png` : le script détecte le carré arrondi clair dans `build/logo-source.jpg` (le visuel fourni par la team), le recadre et le masque en carré arrondi 1024×1024, rendu hors écran par Electron. Pour changer de logo, remplacer `build/logo-source.jpg` (ou `.png`) et relancer `npm run icon`.

Les données locales (session, config, cache des filtres) vivent dans `%APPDATA%\MEWFLIX`.

## Blocage des publicités (phase de test)

Tant que l'app n'est pas publiée, **toutes les pubs sont bloquées par défaut**, sur trois couches :

1. **Liste intégrée** de régies, popunders, smartlinks et traqueurs (`src/lib/adBlock.js`), active hors ligne dès le démarrage.
2. **Moteur de filtres Ghostery** (`@ghostery/adblocker`) avec EasyList + EasyPrivacy : les listes sont téléchargées au premier lancement puis mises en cache dans `%APPDATA%\Movix\adblock-engine.bin`. Les requêtes bloquées échouent côté page en `ERR_BLOCKED_BY_CLIENT`, exactement comme avec uBlock.
3. **Popups et redirections sortantes** : `window.open` vers un hôte externe non sûr renvoie une fenêtre factice ; les navigations vers des smartlinks sont ignorées. Telegram, GitHub, Discord, YouTube, TMDB, Wikipédia restent ouvrables dans le navigateur.
4. **Plus de fenêtre « voir une pub avant de regarder »** : le site possède un mode « auto » pour ce popup (réglage Intermission, clé `settings_ad_popup_mode`). L'app le force avant le chargement de la page : rien n'est affiché, le lien pub est ouvert en arrière-plan (donc neutralisé par la couche 3) et la lecture démarre directement. Le réglage précédent est restauré si le blocage est désactivé. La porte SwiftFlux (catalogue MP4) garde son étape « voir une pub » : un clic, aucune pub ne part, puis Turnstile.

Jamais bloqués : le site et ses miroirs, l'hôte imposé, l'API, TMDB, l'OAuth Discord/Google, Turnstile, les résolveurs de miroirs, les hébergeurs vidéo connus de l'extension, les flux média et WebSockets, et toutes les requêtes émises par l'extension (`GM_xmlhttpRequest`) — comme Tampermonkey échappe à uBlock.

## Statut VIP local (phase de test)

Le site lit son statut VIP dans `localStorage` (`is_vip`) et le révoque dès que la vérification serveur échoue ou qu'aucun code n'est saisi. L'app épingle cette clé à `true` (lecture forcée, écriture et suppression ignorées) avant tout script du site : le compte connecté est traité comme VIP côté interface — pas de popup pub, sources, réglages et badges VIP visibles.

Limite : ce qui est servi **par l'API** uniquement aux vrais codes (en-tête `x-access-key`, par exemple certains flux premium ou le téléchargement) reste soumis à un code valide, qui vit dans la table `access_keys` de la base MySQL (voir `API/Mainapi/checkVip.js`). Pour un vrai VIP, insérer un code en base puis le saisir dans les réglages du site ; l'app n'en a pas besoin pour le reste.

Menu MEWFLIX › « Statut VIP local », `--local-vip=off` ou `MOVIX_LOCAL_VIP=0` pour le couper. **À passer à `false` (`DEFAULTS.localVip`) avant publication.**

## Vérification « robot » au lancement des films (Turnstile)

Une seule source du site demande une vérification Cloudflare Turnstile avant la lecture : **SwiftFlux** (catalogue MP4, composant `SwiftfluxGate`). Cette vérification est exigée **par l'API** (`API/Mainapi/routes/swiftflow.js` vérifie le jeton côté serveur, même pour les admins) : une app ne peut pas la supprimer sans casser ces sources. Les autres sources (Vidzy, Uqload, LuluStream, Vidmoly, Darkino…) n'ont pas d'étape visible.

L'app agit donc sur l'**ordre des sources** du site (réglage « Sources », clé `settings_source_priority_prefs`) avant le chargement de la page : SwiftFlux est placée en dernière position, donc jamais choisie automatiquement tant qu'une autre source existe, et le « dernier lecteur mémorisé » est oublié s'il s'agissait de SwiftFlux. Les autres réglages de l'utilisateur sont conservés.

| Valeur | Effet |
| --- | --- |
| `last` (défaut) | SwiftFlux en dernier, reste disponible si rien d'autre n'existe (la vérification apparaît alors) |
| `off` | SwiftFlux désactivée : jamais de vérification, mais les films disponibles uniquement en SwiftFlux ne se lisent pas |
| `keep` | Ordre du site inchangé |

Réglable par `--swiftflux=off`, `MOVIX_SWIFTFLUX=off` ou `"swiftfluxSource": "off"` dans `config.json`. Les vérifications Turnstile *invisibles* (commentaires, likes, Darkino) ne demandent rien à l'utilisateur et ne sont pas concernées.

## Suivi partagé entre appareils (1.1.8)

Profil MEWFLIX › « Mes appareils » (et Réglages en mode TV) : un appareil affiche un code à 6 caractères, l'autre le
saisit, et les deux partagent ensuite la reprise de lecture, les positions et les titres vus. Sans compte ; chaque
groupe d'appareils a son espace. Tant qu'un appareil n'est relié à rien, aucune requête ne part.

- Moteur commun au bureau, à Android TV et au site web : [`src/injection/device-sync.js`](src/injection/device-sync.js),
  branché par `buildSiteTweaks({ deviceSync })`. Serveur : [`sync/`](../sync/README.md) (Worker Cloudflare).
- Adresse du serveur : `SYNC_ENDPOINT` de `src/branding.js`, surchargeable par `MEWFLIX_SYNC_URL` (vide = fonction absente).
- Vérification dans l'app réelle : `MOVIX_SMOKE=1 MOVIX_SMOKE_SYNC=1 npx electron .` crée un groupe sur le serveur,
  demande un code puis quitte le groupe.
- Windows se construit par le workflow [`desktop-windows.yml`](../.github/workflows/desktop-windows.yml) au push du
  tag `vX.Y.Z` : il attache l'installeur à la release (créée en brouillon avec les fichiers macOS et Linux) et la publie.

## macOS et iOS

Voir [`apple/README.md`](../apple/README.md) : macOS est la même app Electron (`npm run build:mac` sur un Mac, ou le workflow `Desktop macOS`), iOS est l'app mobile React Native du dépôt habillée MEWFLIX (`apple/ios/apply-branding.mjs` + workflow `iOS MEWFLIX unsigned IPA`). Les retouches de site sont partagées via [`src/injection/site-tweaks.js`](src/injection/site-tweaks.js).

## DNS sécurisé (contournement du filtrage FAI)

Même rôle que le DNS 1.1.1.1 de l'app mobile : la résolution DNS de toute l'app passe en DNS-over-HTTPS (Cloudflare, Google, Quad9 en secours). Les fournisseurs d'accès qui filtrent des hébergeurs vidéo en détournant leur DNS (symptômes : `ERR_CERT_AUTHORITY_INVALID`, `ERR_CONNECTION_RESET` sur Veev, VOE, DoodStream…) sont contournés. Actif par défaut ; menu MEWFLIX › « DNS sécurisé », `--secure-dns=off` ou `MOVIX_SECURE_DNS=0` pour le couper. Un blocage par inspection de paquets (DPI) n'est pas contourné : il faut alors un VPN.

## Diagnostic réseau d'un hébergeur

```bash
PROBE_DOH=1 PROBE_URLS="https://vidzy.cc/embed-x.html,https://veev.to/e/y" node node_modules/electron/cli.js scripts/gm-probe.js
```

Pour chaque URL : `net.request` nu, avec les règles d'en-têtes, puis `gmFetch` (le `GM_xmlhttpRequest` natif de l'app), avec le détail des erreurs de certificat (émetteur, sujet). Un émetteur du type « Fortiguard SDNS Blocked Page » ou « FG… » signale un pare-feu FortiGate (DNS détourné ou inspection SSL) : le DNS sécurisé règle le premier cas, pas le second.

## Test de lecture vidéo

```bash
MOVIX_SMOKE=1 MOVIX_SMOKE_PLAY=/watch/movie/27205 npx electron .
```

Après le test de fumée, l'app ouvre la page de lecture, attend qu'un `<video>` avance réellement (jusqu'à 2 min), capture `smoke-play.png` et sort avec 0 si la lecture a démarré. Sous Git Bash, préfixer par `MSYS_NO_PATHCONV=1` pour que le chemin ne soit pas converti.

Pour couper le blocage (par exemple pour tester la monétisation) :

```bash
MEWFLIX.exe --adblock=off        # ou MOVIX_ADBLOCK=0, ou le menu MEWFLIX › « Bloquer les publicités »
```

Le réglage du menu est mémorisé dans `config.json` (`"adBlock": false`). **Avant la publication**, passer la valeur par défaut à `false` dans `src/lib/config.js` (`DEFAULTS.adBlock`) ou retirer la fonctionnalité. Le menu « À propos » affiche le nombre de requêtes et de popups bloqués, avec les hôtes les plus fréquents.

## Pour la team : pointer un autre serveur

Trois façons d'imposer l'URL du site (par ordre de priorité) :

```bash
# 1. ligne de commande
MEWFLIX.exe --site=http://localhost:3000

# 2. variable d'environnement
set MOVIX_SITE_URL=https://staging.exemple.tld

# 3. fichier %APPDATA%\MEWFLIX\config.json  (menu MEWFLIX › Ouvrir le dossier de configuration)
{ "siteUrl": "https://staging.exemple.tld" }
```

Le front chargé continue d'utiliser ses propres `VITE_MAIN_API` / `VITE_WATCHPARTY_API` : pour tester une API locale, lancez `npm run dev` à la racine avec un `.env` qui pointe dessus, puis l'app avec `--site=http://localhost:3000`. Le userscript s'injecte aussi sur `localhost`.

Les sessions bureau sont identifiables côté API par le suffixe `MewflixDesktop/<version>` du User-Agent (libellées « Movix Desktop » dans `sessionDeviceInfo.js`).

## Prérequis

- Node.js 20+ (22 recommandé)
- Windows 10/11 pour produire l'installeur (electron-builder construit la cible `nsis` et `portable` nativement ; sous Linux/macOS il faut Wine)

## Installation et lancement

```bash
cd desktop
npm install
npm start          # copie le userscript puis lance l'app
npm run dev        # idem + DevTools détachés + journal console de la page dans le terminal
npm test           # tests unitaires (règles d'en-têtes, résolution d'adresse, navigation, config)
```

`npm start`/`npm run build` exécutent `scripts/sync-userscript.mjs`, qui copie `../userscript/movix.user.js` dans `resources/` (ignoré par git). Si vous modifiez le userscript, relancez simplement `npm start`.

## Build de l'exécutable

```bash
cd desktop
npm run build
```

Produit dans `desktop/dist/` :

| Fichier | Rôle |
| --- | --- |
| `MEWFLIX-Setup-<version>.exe` | Installeur NSIS (choix du dossier, raccourcis bureau + menu Démarrer, mises à jour auto) |
| `MEWFLIX-<version>-portable.exe` | Exécutable portable, sans installation |
| `latest.yml` | Manifeste lu par l'auto-updater |

L'icône de l'exe est générée depuis `build/icon.png` (`npm run icon`).

### Publier une release (mises à jour automatiques)

Le workflow [`desktop-windows.yml`](../.github/workflows/desktop-windows.yml) compile sur `windows-latest` à chaque PR touchant `desktop/`. Sur un tag `desktop-v*` il **crée la release GitHub** (installeur, portable, blockmap, `latest.yml`) puis **commite `desktop/release/latest.yml` sur `main`** :

```bash
# bump de version dans desktop/package.json (doit égaler le tag), puis :
git tag desktop-v1.0.0
git push origin desktop-v1.0.0
```

Pourquoi un manifeste dans le dépôt : le dépôt publie aussi des releases iOS (`ios-v*`), et l'auto-updater GitHub d'Electron ne regarde que la release « latest ». L'app lit donc `https://raw.githubusercontent.com/movixstream/MovixOpenSource/main/desktop/release/latest.yml` (URL stable, même principe que `app/version.json` pour l'APK), dont les entrées pointent vers les assets de la release `desktop-v<version>`. Pour le régénérer à la main après un build : `npm run release:manifest`.

Les apps installées (NSIS) détectent la nouvelle version au démarrage, la téléchargent et proposent de redémarrer. La version portable ne se met pas à jour toute seule.

Le build n'est pas signé : SmartScreen affichera un avertissement « éditeur inconnu » au premier lancement (« Informations complémentaires » → « Exécuter quand même »). Un certificat de signature de code (`win.certificateFile` / `WIN_CSC_LINK` dans electron-builder) le supprime.

## Architecture

```
desktop/
├── src/
│   ├── branding.js               # Identité de l'app (nom, couleurs, jeton UA) — dissociée du site
│   ├── main.js                   # Processus principal : fenêtre, miroirs, failover, menu, IPC, auto-update
│   ├── preload.js                # Expose window.__movixDesktop et injecte pont + userscript (document-start)
│   ├── injection/
│   │   └── bridge-runtime.js     # API Tampermonkey (GM_xmlhttpRequest, GM_getValue…, unsafeWindow) côté page
│   ├── lib/
│   │   ├── gmFetch.js            # GM_xmlhttpRequest natif (net.request, redirections manuelles, binaire en base64)
│   │   ├── mediaProxyHeaders.js  # Règles d'en-têtes par hébergeur (port de app/src/services/mediaProxyHeaders.ts)
│   │   ├── addressResolver.js    # rentry → address.json → cache → fallback (port de app/src/services/addressResolver.ts)
│   │   ├── navigationPolicy.js   # Ce qui reste dans la fenêtre / part dans le navigateur
│   │   ├── config.js             # %APPDATA%/MEWFLIX/config.json, --site, MOVIX_SITE_URL
│   │   └── menu.js               # Menu applicatif (FR)
│   └── pages/                    # loading.html, error.html
├── scripts/sync-userscript.mjs   # Copie le userscript du dépôt dans resources/
├── scripts/render-icon.js        # Dessine l'icône (SVG) et la rend en PNG via Electron
├── resources/movix.user.js       # Généré, ignoré par git
├── build/icon.png                # Icône (→ .ico par electron-builder)
└── tests/                        # node --test
```

### Flux d'une requête du userscript

1. Le site appelle l'extension (`window.postMessage` `MOVIX_WEB` → le userscript, comme dans Tampermonkey).
2. Le userscript fait `GM_xmlhttpRequest(details)`.
3. `bridge-runtime.js` sérialise la requête (corps binaire en base64) et appelle `window.__movixDesktop.gmFetch`.
4. Le preload relaie par IPC (`gm:fetch`) au processus principal.
5. `gmFetch.js` exécute `net.request` avec les cookies de session, applique `applyMediaProxyHeaderRules` à chaque saut de redirection, renvoie statut/en-têtes/corps.
6. Le pont reconstruit la réponse Tampermonkey (`responseText`, `response` en ArrayBuffer/Blob/JSON selon `responseType`, `responseHeaders`, `finalUrl`) et appelle `onload`.

## Limites connues

- **DRM (Widevine)** : non disponible dans un Electron standard. Les sources protégées par DRM ne se lisent pas ; les autres (HLS, MP4, DASH en clair) oui.
- **Proxy média local** (`GM_openMediaProxy`) : spécifique au mobile, absent ici — le moteur web lit les flux directement, les en-têtes sont posés par `webRequest`.
- **Discord Rich Presence** : pas intégré (voir [`PreMid/`](../PreMid)).
- Windows x64 uniquement dans la config de build ; macOS/Linux se rajoutent dans `package.json › build` (sans signature Apple, macOS exigera un clic droit → Ouvrir).

## Thème MEWFLIX dans l'app

Le site en ligne garde sa palette rouge ; l'app injecte `src/injection/theme.css`
(règles du site recolorées en bleu ardoise, générées par
`node web/scripts/extract-theme-css.mjs` à partir du build web) en fin de `<body>`.
Désactivé quand « marque du site visible » est choisi (`--site-branding=0`).
Le test de fumée vérifie la présence de la feuille (`theme: true`).

## Mises à jour (releases GitHub du fork)

Canal : https://github.com/taharhajji/MovixOpenSource/releases (`build.publish` = provider
`github`). Publier une version = `gh release create vX.Y.Z` avec, pour Windows,
`MEWFLIX-Setup-X.Y.Z.exe`, son `.blockmap` et `latest.yml` (electron-updater télécharge et
installe au redémarrage) ; pour macOS les zips + `latest-mac.yml` ; pour Linux les `.deb`
(macOS et Linux : voir ci-dessous).

**Depuis la 1.1.6, macOS et Linux se mettent à jour seuls** (`src/lib/selfUpdate.js`) : lecture de la dernière
release, téléchargement du zip (selon le processeur) ou du `.deb` avec taille et SHA-256 (`digest` de l'API GitHub)
vérifiés, puis installation au redémarrage ou à la fermeture :
- macOS : script qui attend la fin de l'app, remplace `MEWFLIX.app` (ancienne version gardée tant que la copie n'a pas
  réussi), retire la quarantaine (`xattr -cr`) et relance. App lancée hors d'Applications (translocation) : message
  pour la déplacer.
- Linux : `sudo -n apt-get install -y` (Chromebook : sudo sans mot de passe), puis relance ; sans sudo, le `.deb` est
  ouvert dans l'installateur du système. Vérifié dans WSL Ubuntu : 1.1.4 → 1.1.5 téléchargée, vérifiée, installée.
Toutes les plateformes vérifient toutes les 6 h (en plus du démarrage) et ne proposent chaque version qu'une fois.
Les versions jusqu'à 1.1.5 sur macOS/Linux n'ont pas ce module : une dernière installation à la main est nécessaire.
Vérifié le 10 nov. 2026 : une 1.0.1 a détecté et téléchargé une 1.0.2 de test toute seule.
Builds macOS et Linux (WSL Ubuntu) : `scripts/build-mac-wsl.sh`, puis `scripts/sign-mac-wsl.sh` (signature ad hoc via rcodesign : sans elle macOS affiche « endommagé » au lieu du message d'app non vérifiée), puis `scripts/zip-mac-wsl.sh` ; `scripts/build-linux-wsl.sh` pour les .deb.

## Mode strict des lecteurs externes (1.0.2)

Les lecteurs en iframe chargent leurs régies depuis des domaines jetables, absents des listes de
filtres. Dans un lecteur externe, `AdBlocker.shouldBlockEmbedRequest` n'autorise que le site du
lecteur, les hébergeurs vidéo, les bibliothèques connues (`EMBED_LIBRARY_SUFFIXES`) et ce qui
ressemble à de la vidéo ; scripts, sous-cadres et appels de données vers un tiers inconnu sont bloqués.
Réglage : menu « Mode strict sur les lecteurs externes », `--strict-embeds=off`, `MOVIX_STRICT_EMBEDS=0`.
Audit : `MOVIX_SMOKE=1 MOVIX_AUDIT_EMBED=/watch/movie/<id> [MOVIX_AUDIT_SOURCE=omega] [MOVIX_AUDIT_OUT=<dossier>] npx electron .`
écrit des captures et un rapport JSON (cadres chargés, hôtes laissés passer, requêtes bloquées, état de la vidéo).

## Mode TV (1.1.0)

Pour un PC branché sur une télé : plein écran, interface dédiée, téléphone en télécommande.
(Sans PC, la même interface existe en appli pour télés Android : [`android-tv/`](../android-tv/README.md).)
Le site normal n'est pas modifié ; tout se passe dans une couche à part, active seulement en mode TV.

- **Boutons (1.1.1)** : « Mode TV » dans la barre du haut du site, après Anime / TV (posé par `preload.js`
  dans son monde isolé : la page n'a pas accès à l'IPC `tv:enter` et seul un clic `isTrusted` compte) ;
  « Quitter le mode TV » en bas du menu latéral de l'interface télé. Test : `MOVIX_SMOKE=1
  MOVIX_SMOKE_TV_BUTTON=1 MOVIX_TV_WINDOWED=1 npx electron .` clique les deux pour de vrai.
- **Activer / quitter** : `F9`, menu Affichage › « Mode TV », `--tv` (ou `--tv=on|off`), `MOVIX_TV=1`.
  Le choix est mémorisé (`tvMode` dans `config.json`). Réglages › « Lancer en mode TV au démarrage du PC »
  inscrit l'app à l'ouverture de session Windows avec `--tv`.
- **Interface** (`src/injection/tv-app.js`) : injectée dans la page du site, elle la recouvre entièrement
  (accueil en rangées, Films, Séries, fiche avec saisons/épisodes, recherche avec clavier à l'écran,
  TV en direct, réglages). Catalogue : TMDB ; « Reprendre la lecture » : `localStorage.continueWatching`
  du site ; chaînes : `/api/livetv` du site. La lecture ouvre la vraie page `/watch/…` du site, où seules
  les touches sont gérées (lecture/pause, ±10 s, ±30 s, volume, Retour).
- **Curseur** : navigation spatiale `pickNext` (`src/lib/tvNav.js`), flèches / Entrée / Échap au clavier.
  C'est une classe (`tv-on`) posée par le script, pas `:focus` : il reste visible fenêtre inactive.
- **Télécommande** (`src/lib/tvRemote.js`, page `src/pages/remote.html`) : serveur HTTP sur le réseau local,
  port `tvRemotePort` (8765, ou un port libre). Le QR code affiché à l'écran contient l'adresse et un jeton
  (`tvRemoteToken`, 16 caractères hexadécimaux ; le supprimer de `config.json` en génère un nouveau) ;
  sans lui tout est refusé (403), 20 mauvais jetons bloquent l'adresse une minute.
  Seules des commandes d'une liste close passent (`parseCommand`). Le serveur ne tourne qu'en mode TV.
  Sont aussi refusées : les requêtes venant du PC lui-même (le site chargé dans la fenêtre connaît
  l'adresse et le jeton, il ne doit pas pouvoir se faire passer pour le téléphone), celles portant
  l'origine d'un autre site, un nom de domaine à la place de l'IP (réassociation DNS) et tout envoi
  qui n'est pas du JSON. Le trafic est en HTTP clair sur le réseau local : à réserver au Wi-Fi de la maison.
  Au premier lancement Windows demande d'autoriser l'app sur le réseau : il faut accepter, et le
  téléphone doit être sur le même Wi-Fi.
- **Lecteurs externes** : la vidéo d'une iframe tierce est pilotée par `controlVideo` exécuté dans le cadre ;
  sans vidéo chargée, OK envoie un vrai clic au centre de l'écran (démarrage du lecteur).
- **Développement** : `MOVIX_TV=1 MOVIX_TV_WINDOWED=1 npx electron .` garde une fenêtre normale ; hors build
  packagé le serveur expose aussi `/shot` (capture PNG) et `/debug` (état de l'interface), derrière le jeton.
