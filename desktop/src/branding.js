'use strict';

/**
 * Identité de l'application de bureau — volontairement dissociée du site
 * qu'elle charge. Tout ce que l'utilisateur voit (nom de fenêtre, menus,
 * pages locales, boîtes de dialogue, nom de l'exe via package.json) part d'ici.
 *
 * Pour renommer l'app : modifier ce fichier ET les champs `name`,
 * `productName`, `build.appId`, `build.nsis.shortcutName` de package.json
 * (electron-builder ne lit pas ce module), puis `npm run icon` si l'icône
 * doit changer.
 */

module.exports = Object.freeze({
  APP_NAME: 'MEWFLIX',
  TAGLINE: 'Lecteur de streaming',
  APP_ID: 'com.mewflix.player',
  // Suffixe du User-Agent : identifie les sessions bureau côté API sans
  // mentionner le site. Reconnu par API/Mainapi/utils/sessionDeviceInfo.js.
  UA_TOKEN: 'MewflixDesktop',
  // Charte du logo : carré bleu glacé, lettres ardoise, halo froid sur fond
  // anthracite. ACCENT sert au texte de marque sur le header sombre du site.
  ACCENT: '#dbe6f6',
  ACCENT_SOFT: '#9fb3d1',
  SLATE: '#4a5570',
  BACKGROUND: '#141518',
  LICENSE_LINE: 'Licence CC BY-NC 4.0',
  // Clé TMDB du site public (présente telle quelle dans son bundle, voir
  // web/scripts/build.mjs) : catalogue de l'interface du mode TV.
  // Surchargeable par MOVIX_TMDB_KEY.
  TMDB_PUBLIC_KEY: 'f3d757824f08ea2cff45eb8f47ca3a1e',
  // Serveur de synchronisation du suivi entre appareils (sync/, Worker Cloudflare).
  // Surchargeable par MEWFLIX_SYNC_URL ; chaîne vide = fonctionnalité absente.
  SYNC_ENDPOINT: 'https://mewflix-sync.mewflix.workers.dev',
});
