# mewflix-sync

Synchronisation du suivi (films, séries, positions de lecture) entre appareils, sans compte.
En ligne : `https://mewflix-sync.mewflix.workers.dev`

## Principe

- Tant qu'un appareil n'est relié à rien, il n'appelle jamais ce serveur.
- Le premier appareil crée un **groupe** privé et reçoit un jeton secret.
- Pour relier un autre appareil, il demande un **code à 6 caractères** (10 minutes, usage unique).
- L'autre appareil échange le code contre **son propre jeton**. Les deux partagent alors le même suivi.
- Chaque requête est filtrée par le groupe du jeton : deux groupes ne se voient jamais.

## API

Toutes les réponses sont en JSON. Erreurs : `{ "error": "<code>" }`.
Authentification : `Authorization: Bearer <jeton>` (sauf création de groupe et saisie du code).

| Méthode | Chemin | Corps | Réponse |
|---|---|---|---|
| POST | `/v1/groups` | `{ name }` | `{ token, deviceId }` |
| POST | `/v1/pair/start` | – | `{ code, expiresAt }` |
| POST | `/v1/pair/claim` | `{ code, name }` | `{ token, deviceId }` |
| GET | `/v1/devices` | – | `{ devices: [{ id, name, createdAt, lastSeen, current }] }` |
| PATCH | `/v1/devices/me` | `{ name }` | `{ id, name }` |
| DELETE | `/v1/devices/:id` | – | `{ removed, groupDeleted }` |
| GET | `/v1/items?since=<curseur>` | – | `{ items, cursor, more }` |
| PUT | `/v1/items` | `{ items: [...] }` | `{ accepted, stale, cursor }` |

Un élément : `{ id, updatedAt, data }` ou `{ id, updatedAt, deleted: true }`.

- `id` : identifiant stable, par exemple `movie:603` ou `tv:1399:s1e2` (lettres, chiffres, `: . _ -`, 120 max).
- `updatedAt` : date de modification sur l'appareil, en millisecondes.
- `data` : objet libre (2 Ko max), par exemple `{ pos, dur, watched }`. Le serveur ne l'interprète pas.

## Côté client

1. Garder localement `token` et `cursor`.
2. Envoyer les changements avec `PUT /v1/items` : à la pause, à la fermeture, et au plus toutes les 30 s en lecture.
3. Tirer avec `GET /v1/items?since=<cursor>` au démarrage et au retour au premier plan ; répéter tant que `more` vaut `true`.
4. Pour chaque élément reçu, ne l'appliquer que si son `updatedAt` est plus récent que la version locale.
5. Sur une réponse 401, l'appareil a été retiré : effacer le jeton et repasser en mode local.

## Limites

10 appareils par groupe, 5000 éléments par groupe, 500 éléments par envoi,
8 codes faux par adresse sur 10 minutes, 20 créations de groupe par adresse et par heure.

## Développement

```
npm install
npm test        # 20 tests de bout en bout sur le vrai runtime Workers
npx wrangler deploy
```
