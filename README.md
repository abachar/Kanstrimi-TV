# Kanstrimi

Système de streaming **personnel, pour un foyer**. Il se branche sur un ou plusieurs fournisseurs
Xtream Codes (un préféré, les autres en secours), importe leurs catalogues, les nettoie, les enrichit via **TMDB** pour les films et les séries et via une référence de chaînes pour le direct (Claude lit les noms que ni l'une ni l'autre ne reconnaît) et les sert à
l'app Apple maison (Apple TV, iPhone et iPad) et à l'app Android (tablette, en construction).
Chaque personne a son **profil**, créé dans l'admin : ses filtres (ce qu'elle voit, dans quelles langues), ses
réglages de lecture, les variantes qu'elle a choisies, sa progression, ses lectures, ses chaînes récentes, sa liste et
ses films attendus ; tout est au serveur, rien de personnel ne reste sur un appareil, qui ne retient que le dernier
profil choisi (« Qui regarde ? »).

Principe directeur : **le serveur ne relaie jamais la vidéo**. Il sert des métadonnées, et chaque variante porte l'URL
du fournisseur, que l'app lit directement (sans passer par le serveur, donc par le VPN de l'appareil s'il en a un).
Cette URL contient le compte du fournisseur : seuls les appareils appairés la reçoivent. Un titre présent chez plusieurs
fournisseurs n'apparaît qu'une fois ; il porte une variante par flux, le fournisseur préféré d'abord à qualité égale,
et le lecteur bascule sur la variante équivalente suivante en cas de panne. Un compte fournisseur n'accepte qu'un flux à la
fois : chaque lecteur demande au serveur avant d'ouvrir un flux, et le serveur l'envoie chez un fournisseur libre ou
dit qui lit déjà. La qualité d'une variante est celle que le
lecteur a mesurée dans le flux quand il l'a déjà lu, pas celle que le fournisseur écrit dans son nom.

```
Fournisseurs Xtream ─► server/ ──► Postgres (catalogue filtré, enrichi, groupé)
                          │
                          ├──► API REST /player + images ──► apple/, android/
                          └──► URL du fournisseur ─────────► le flux vidéo, lu par l'app
```

## Composants

| Dossier | Rôle | Pile | Doc |
|---|---|---|---|
| `server/` | Import, enrichissement, groupement des variantes, masquage, diffusion, admin web | Node 22, Hono, Postgres + Drizzle, Hono JSX + HTMX + Tailwind 4 / Basecoat | [`server/README.md`](server/README.md) |
| `apple/` | Client natif Apple TV 4K, iPhone et iPad, consomme `/player` | SwiftUI, Swift 6, tvOS 27 + iOS 27, AetherEngine 7 (FFmpeg + VideoToolbox), une cible et trois destinations | [`apple/README.md`](apple/README.md) |
| `android/` | Client tablette Android (Galaxy Tab S9), consomme `/player` ; en construction | Kotlin, Jetpack Compose, Material 3 adaptive, Media3 ExoPlayer + décodeur FFmpeg de Jellyfin | [`android/README.md`](android/README.md) |

Le serveur porte la logique, l'app affiche : les listes envoient des `ContentItem` dont les textes (« 2019 · ★ 8.5 »,
badges, « 1 h 08 restantes ») sont déjà écrits, pour qu'un autre client n'ait rien à refaire. Le contrat entre les deux
est le code : `server/src/player/types.ts` côté serveur, `apple/kanstrimi/Contract/` côté app. De vraies réponses du
serveur (`apple/kanstrimiTests/Contract/`) le vérifient des deux côtés : le serveur échoue si leur forme change, l'app
si elle ne les décode plus. Les fixtures de `apple/kanstrimi/Client/Fixtures/` ne servent qu'au client de démo.

## Conventions communes

- **Français** dans l'interface, les messages d'erreur, les journaux, les commits et la doc ;
  **anglais** dans les commentaires de code.
- Chaque dossier porte ses décisions structurantes dans son `README.md`.
- **Une seule version** pour l'app et le serveur : `MARKETING_VERSION` de toutes les cibles Apple (extension Top Shelf
  comprise) et `version` de `server/package.json` (que l'app affiche dans ses réglages) avancent ensemble.
- **Dépendances** : Dependabot (`.github/dependabot.yml`) ouvre chaque lundi une PR groupée des mineures et correctifs
  pour le serveur, les actions GitHub et Android, et une PR par version majeure ; la fusion reste manuelle, puisqu'elle
  redémarre le serveur. Les paquets Swift de l'app Apple se mettent à jour à la main.
- **Logo** : `K.png` à la racine est la source ; les icônes en dérivent par `ffmpeg` (tvOS : couche arrière = la page
  `#06060A`, couche avant = le K détouré, Top Shelf ; iOS/iPadOS 1024 + variante teintée ; Android : avant-plan
  adaptatif par densité dans `mipmap-*` ; admin : `favicon.ico`/`.png` et `apple-touch-icon.png` dans `server/src/admin/assets`).

## Licence

Code source consultable, **non libre** : [PolyForm Strict 1.0.0](LICENSE.md).

- Autorisé : lire le code et l'utiliser à des fins non commerciales (usage personnel compris).
- Interdit sans accord écrit de l'auteur : toute distribution (gratuite ou payante), toute modification ou
  œuvre dérivée, tout usage commercial.

Copyright © 2026 Abdelhakim Bachar - Crafters.

## Pistes

Ce qui vient après la V1.4 (tvOS, iPhone, iPad), par version, puis les idées non planifiées.

- V1.5 :
  - **Tablette Android** : `android/` est posé (contrat, client, appairage, accueil, réglages, Films, Séries, Recherche,
    fiches, sagas, acteurs, lecteur Media3 des films et épisodes : versions, pistes, pannes, récap/intro/générique, suite,
    image dans l'image, Direct en trois colonnes avec aperçu, lecteur en direct, zapping, guide) ; reste l'essai sur la
    Galaxy Tab S9 (flux réels : aperçu, zapping, son HE-AAC à 50 i/s).

- Non planifiées :
  - **Fond qui suit le focus (tvOS, POC)** : un film qui prend le focus change le fond de l'écran pour son fond TMDB
    flouté, pour éviter les grands aplats noirs. POC sur l'écran Films, branche `poc/fond-focus`, mis de côté.
  - **Écran Films façon Prime Video (tvOS)** : deux rangées de films seulement en bas de l'écran ; le haut est un hero
    (fond, logo ou titre, infos) qui affiche le film en focus et change à chaque déplacement.
  - **Collections thématiques** : dernière rangée d'accueil prévue, par IA validée dans l'admin ou par genres et mots-clés TMDB.
  - **Plus de génériques** : le dernier chapitre d'un film pris pour son générique (souvent juste, parfois faux de
    plusieurs minutes), à mesurer d'abord sur de vrais fichiers.
  - **Chaînes mal reconnues au Direct** : une chaîne au nom d'une seule lettre (« E! », « A+ ») ne se rattache jamais
    (`nameKeys` écarte ces noms). À revérifier avant d'y toucher : Claude répond parfois une chaîne sœur (« CSTAR HITS »
    rangée sous C Star, « MTV LIVE » sous MTV) malgré sa consigne, et les chaînes qu'il nomme mais qu'iptv-org ne
    connaît pas se créent une par une dans l'admin (environ 420).
