# Kanstrimi — serveur

Node 22 · Hono · TypeScript · Postgres + Drizzle · Biome · Vitest · esbuild. Admin rendue côté serveur (Hono JSX, HTMX,
Tailwind CSS 4 et Basecoat, icônes Lucide ; **aucun CSS ni JS maison**, à une exception près : `assets/avatar.js`, la glu
de Cropper.js pour recadrer la photo d'un profil).
Le serveur importe le catalogue de chaque fournisseur, le nettoie, l'enrichit et le sert aux apps ; la vidéo ne le
traverse jamais (l'app lit l'URL du fournisseur).

## Démarrage

```bash
cp .env.example .env                       # DATABASE_URL, SESSION_SECRET (32+ car.), DATA_DIR, TMDB_API_KEY, ANTHROPIC_API_KEY
npm run hash-password -- <mot-de-passe>    # 12 car. min → ADMIN_PASSWORD_HASH dans .env
npm install
npm run db:migrate
npm run dev                                # http://localhost:3000/admin
```

Puis dans l'admin : **Fournisseurs** (les comptes Xtream, dans l'ordre de préférence), **Paramètres** (URL publique,
langue TMDB, planification), **Tâches → Traitement complet**, **Profils** (les personnes du foyer, chacune avec ses
filtres) et **Appareils** pour appairer l'Apple TV ou l'iPhone. En local, `DEV_PASSWORD` dans `.env` saute la connexion
(refusé en production).

| Script | Rôle |
|---|---|
| `npm run format` · `typecheck` · `test` · `build` | à lancer après chaque modification |
| `npm run check` | linter et format sans rien réécrire (`biome ci`, comme la CI) |
| `npm run db:generate` | migration après un changement de `src/db/schema.ts` |
| `npm run db:migrate` | applique `drizzle/*.sql` (en production : le conteneur `kanstrimi-migrate`) |
| `scripts/tmdb-cache-clean.sh [--fix]` | trouve, et vide avec `--fix`, les documents illisibles de `cache_tmdb` |

Les tests `*.db.test.ts` utilisent une base de test (`TEST_DATABASE_URL`, sinon `kanstrimi_test`), jamais la base de dev.
Les tests vivent dans un `__tests__/` à côté du code.

**Contrat avec l'app** : `player/__tests__/contract.db.test.ts` écrit de vraies réponses de `/player` (horloge fixe) dans
`apple/kanstrimiTests/Contract/`, que l'app décode. Une réponse dont la forme change fait échouer le test ;
si le changement est voulu, réécrire les fichiers : `UPDATE_CONTRACT=1 npx vitest run src/player/__tests__/contract.db.test.ts`.

## Traitement

Quatre tâches (`catalog/pipeline.ts`), chacune avec son cron dans Paramètres : **Traitement complet** (quatre étapes),
**EPG**, **Tendances TMDB** et **Import SkipDB**. Chaque étape n'écrit que ce qui change ; le traitement peut repartir d'une étape
(**Tâches → Lancer à partir de…**).

| Étape | Rôle |
|---|---|
| `source` | les listes Xtream de chaque fournisseur actif, écrites par différence dans `xtream_streams` et `xtream_categories` (un flux qui change est mis à jour, un nouveau inséré, un disparu supprimé : son `id` ne bouge pas), refusées pour lui si vides ou si son catalogue fond de moitié (panne) ; un fournisseur illisible garde ce qu'il avait, les autres passent, l'étape finit en échec sans arrêter le passage (`PartialFailure`) ; puis chaque flux nouveau reçoit sa variante, un flux renommé repart vers TMDB, et les noms sont lus (titre, année, marché, langue, qualité, édition) |
| `enrich` | les titres sans fiche redemandés à TMDB (`catalog/matching.ts`) : ceux jamais demandés, ceux demandés il y a plus d'une semaine, et ceux que Claude (`providers/claude`, Sonnet) vient de lire, une fois, parmi les visibles que TMDB a déjà refusés (un titre en attente d'une relance passe d'abord par TMDB) : il suggère le titre à chercher, ou dit « hors TMDB » (concert, karaoké, combat) ; la suggestion est un titre de plus à chercher, jugé par les mêmes scores avec l'année exigée, jamais un verdict. Un titre sans fiche que TMDB connaît enfin devient ce titre, ou donne ses flux à celui que le catalogue a déjà. Puis une part des fiches anciennes est relue, et une fiche que TMDB n'a plus (supprimée, fusionnée) rend son titre à l'identification : sans fiche, il est cherché de nouveau par son nom ; puis chaque flux du direct est attaché à sa chaîne (`catalog/channels.ts`) : celle de la référence, trouvée ou créée, sinon une chaîne à son propre nom (« Événements » ou « Non reconnus ») ; la chaîne dit, d'après tous ses flux, si elle est reconnue, son thème, son pays dans une région et son drapeau adulte. L'un en panne n'empêche pas l'autre, et iptv-org injoignable n'empêche pas d'attacher les flux à la référence telle qu'elle est |
| `group` | chaque flux nouveau de film ou de série est identifié et attaché à son titre (`attachTitles`), et un titre n'est créé qu'en dernier : l'identifiant TMDB fourni quand la fiche porte bien ce nom (fiche en cache si le catalogue a déjà ce titre), sinon le même titre et la même année qu'un flux déjà attaché, sans réseau, sinon une recherche TMDB par lecture, sinon un titre sans fiche. Puis les fiches tirées du cache TMDB, les agrégats sur les variantes visibles, et les titres ou chaînes restés sans flux sont retirés |
| `filters` | les filtres de chaque profil (`catalog/filters/`) gardent ou écartent chaque variante pour ce profil (`app_profile_streams`) ; `filtered` = écartée par tous ; puis les contenus touchés recomptent leurs agrégats, `visible` (vue par un profil au moins), ce que voit chaque profil (`app_profile_titles`, `app_profile_channels`) et les arrivées de la liste d'attente. Une variante qu'aucun filtre n'a encore vue est écartée |

| Tâche à part | Rôle |
|---|---|
| `epg` | guide des programmes des chaînes visibles, deux fois par jour (un fournisseur ne couvre qu'un jour et demi), l'EPG de chaque variante, complété par les sources de secours ; décalages horaires corrigés dans l'admin |
| `trending` | tendances TMDB de la semaine (rangées « Top 10 », Top Shelf), une fois par jour ; sans clé TMDB, le cron passe son tour |
| `markers` | export quotidien de SkipDB (récaps, intros, génériques, aperçus du prochain épisode), remplacé en entier ; un export vide ou fondu de moitié garde le précédent |

Un film ou une série est identifié une fois, sur son titre (`catalog_titles` : ce qui a été cherché, le verdict, la lecture de
Claude) : ses flux s'y attachent, aucun n'est recherché de nouveau, et chacun dit comment il est venu (`how` : `provided`, `title`,
`search`, `none`, `manual`). Un flux sans titre attend : TMDB injoignable (réseau, 429 qui dure, clé refusée), il n'est pas servi tant
que TMDB n'a pas répondu, l'étape `group` finit alors en échec en disant combien attendent (le passage continue, l'alerte de fin de
traitement et le tableau de bord le disent). Sans clé TMDB, chaque lecture reçoit tout de suite son titre sans fiche. Les filtres
passent en dernier : ils lisent le contenu tel que l'app le montre. L'étape peut ne juger qu'un profil (`applyFilters({ profileId })`,
« Appliquer maintenant », un profil créé) : l'union se recalcule quand même.
Le matching est un seul algorithme, `explainMatch` : `group` et `enrich` appliquent son verdict, l'admin l'affiche sous « Pourquoi ? ».
La similarité de deux titres se juge alphabet par alphabet (`shared/text.ts`) : ce qu'ils disent en lettres latines, ou dans une autre écriture (arabe, grec, cyrillique…), l'arabe ramené à une seule graphie ; un nom dans les deux écritures vaut pour chacune. Le mot qui dit ce qu'est un nom arabe (« فيلم », « مسلسل ») n'est pas son titre.
Le client TMDB ne dépasse pas 35 requêtes par seconde. Un flux renommé par le fournisseur quitte son titre et est identifié de
nouveau (sauf attaché à la main) ; un flux posé sur un titre sans fiche, dont la grammaire change la lecture (titre ou année), aussi.
Sans `ANTHROPIC_API_KEY`, Claude n'est pas consulté et tout le reste marche. Dans l'admin, la recherche `ia:oui` de l'écran Flux montre ce qu'il a lu : les flux des titres qu'on lui a demandés, ceux reconnus par le nom qu'il y lit et ceux des noms restés sans chaîne qu'il a lus ; sur les écrans Films et Séries, sa lecture se lit sous chaque titre trouvé.
Un passage s'arrête à la première étape en échec, sauf `enrich` (réseau externe). Chaque passage laisse une ligne dans
`task_runs`, une par étape dans `task_steps`, et un fichier de log dans `DATA_DIR/logs/` avec le détail de chaque
partie d'une étape ; il peut être arrêté depuis l'admin. La fin de chaque passage purge lignes et fichiers de plus de 5 jours.

## Tables

Le préfixe dit la portée : `xtream_` (ce que les fournisseurs envoient : `xtream_accounts`, les comptes, un par fournisseur, dans l'ordre de préférence, ses flux et ses catégories, `account_id` sur chaque ligne), `cache_` (les copies des sources externes, toutes reconstructibles : TMDB, iptv-org, SkipDB, TheIntroDB, IntroDB, fiches Xtream, guide des programmes),
`catalog_` (ce que construit le pipeline, plus les corrections de l'admin sur les variantes, les épisodes construits à l'ouverture d'une fiche et les studios ; `catalog_channel_guides` = les guides liés à la main à une chaîne), `app_` (les personnes du foyer, `app_profiles` avec leurs réglages de lecture, leurs filtres, et ce que l'app enregistre pour chacune : favoris,
progression, lectures (`app_plays`), variantes choisies (`app_profile_variants`), temps regardé du direct, liste d'attente ; les flux qu'elle garde, `app_profile_streams` (par son filtre, ou par un choix à la main, `app_profile_stream_overrides`), les titres et les chaînes qu'elle voit, `app_profile_titles` et `app_profile_channels` ; les appareils, leurs alertes), `settings` et `settings_` (les réglages du serveur, les sources et décalages EPG), `task_` (journal).
Un flux (`xtream_streams`) est une entrée d'un fournisseur, unique par (`account_id`, `kind`, `upstream_id`) : deux fournisseurs
réutilisent les mêmes numéros. Il porte ce que le fournisseur envoie, ce qu'on lit dans son nom, relisible à tout moment sans réseau, et ce qu'un lecteur y a mesuré (`measured_*`) ;
les lignes séparatrices y restent (`separator`), elles nomment les sections. Sa ligne dans `catalog_streams` (une par flux, sous son id : `xtream_id`) porte ce que le
catalogue en décide : le titre ou la chaîne auquel il est attaché, comment (`how`) et si c'est à la main (`manual`), gardé par aucun profil (`filtered`). Le code lit les deux ensemble par `variants` (`db/variants.ts`)
et écrit dans la table qui possède la colonne. Au-dessus, les contenus : un titre (`catalog_titles`, un film ou une série) ou une chaîne (`catalog_channels`), chacun avec sa `key`, la seule identité exposée à l'app ; leurs identifiants sortent de la même séquence, un id de contenu désigne une seule ligne. Une variante nomme le sien par `title_id` ou `channel_id`. Le code les lit sous une même forme (`titleContent`, `channelContent`, `db/contents.ts`). Un titre présent chez
plusieurs fournisseurs est un contenu qui porte une variante par flux, le fournisseur préféré d'abord à qualité égale.
Une chaîne est sa chaîne de référence dans son marché (`live:<marché>-<nom de référence>`), quel que soit le nom que
chaque fournisseur lui donne ; une entrée du direct sans chaîne de référence reste seule (`live:x:…`).
Tout ce qui est personnel porte un `profile_id` ; un profil est par défaut (`is_default`, un seul) : celui des appareils tant que
l'app n'en dit pas d'autre, du Top Shelf et de l'admin quand elle regarde « avec les yeux de l'app ». Il ne se supprime pas ;
supprimer un autre profil emporte tout ce qu'il a enregistré.

## API

| Route | Rôle |
|---|---|
| `/player/*` | API des apps. Contrat : `src/player/types.ts`. Jeton d'appareil `Bearer`, sauf l'appairage (`/devices`) ; `X-Profile: <id>` dit pour quel profil (sans : le profil par défaut ; supprimé depuis : `unknown_profile`, l'app rechoisit) ; `GET /profiles` les liste, `/info` dit celui qui répond, avec ses réglages de lecture (`PUT /profiles/me/settings` les change) ; `PUT /devices/me/push` enregistre le jeton APNs d'un iPhone. |
| `/img/…` | images TMDB et logos iptv-org en cache disque (un téléchargement demande une URL signée par le serveur (`?k=`) ; un fichier déjà en cache se sert à tous) ; `/img/shelf/…` = images du Top Shelf, logo du titre dessiné sur le fond par `sharp` ; `/img/avatars/{id}.webp?v=…` = la photo d'un profil, lue en base (une initiale sur une couleur s'il n'en a pas) |
| `/admin` | administration |
| `/health` | santé (base joignable) ; en production, la cause d'une panne reste dans le journal |

## Structure

Un dossier par chose que fait le système, chacun importé par son `index.ts` (`@/catalog`, jamais un chemin profond).
Dépendances de bas en haut, vérifiées par `src/__tests__/architecture.test.ts` :
`shared ← db ← config ← providers/* ← catalog ← devices ← notify ← player ← admin`.

```
main.ts     démarrage : écoute, planification, arrêt propre
app.ts      l'application HTTP : montages, /health, erreurs
admin/      pages de l'admin ; aucune écriture en base (vérifié), elle appelle le domaine
player/     /player, un fichier par ressource ; types.ts = le contrat
catalog/    le domaine : grammaire des noms, clés, profils et leurs filtres, groupement, épisodes, pipeline
devices/    appairage, jetons, enregistrement push des téléphones
notify/     les alertes de l'app (APNs) : textes, envoi, journal ; branché sur les événements du catalogue par main.ts
providers/  xtream/, xmltv/ (lecture d'un guide XMLTV, gzip compris), tmdb/ (dont le cache d'images), claude/ (lecture des noms inconnus de TMDB et de la référence des chaînes, sans table), iptv/, skipdb/, theintrodb/, introdb/ ; un provider ne connaît pas le catalogue et ne touche que ses tables (`xtream_`, `cache_`), vérifié par `architecture.test.ts`
config/     réglages (base et environnement), mot de passe
db/         client, schéma, migrations, prédicats de visibilité
shared/     utilitaires ; n'importe jamais `@/`
```

`player` ne connaît pas TMDB (ni ses tables) et ne prend aux providers que `upstreamStreamUrl` ; `admin` lit `player`
par son index.

## Conventions et pièges

- **Une lib plutôt qu'une roue réinventée** : `croner`, `cronstrue`, zod, `hono/secure-headers`. Restent maison à dessein :
  la similarité de titres, les clients Xtream et TMDB, le logger, `singleFlight` (un appel par clé à la fois : TMDB à
  l'ouverture d'une fiche, téléchargements d'images).
- **Biome** formate et vérifie (linter) ; `noUnusedLocals` côté TypeScript. Une erreur inattendue de l'admin s'affiche
  en page, ou en toast pour une requête HTMX.
- **Admin** : uniquement des classes Tailwind et Basecoat écrites en entier, pas d'attribut `style`. CSP stricte
  (`script-src 'self'`, `app.ts`) : htmx, Basecoat, Cropper.js et `avatar.js` servis depuis `/admin/assets` (copiés par
  `npm run css` ; une page les demande par `page(c, …, { assets })`), aucun script ni gestionnaire en ligne (`onsubmit`,
  `hx-on`), une confirmation passe par `hx-confirm` (`back()` répond alors `HX-Redirect`). Toute écriture (POST, PUT,
  PATCH, DELETE) doit venir du site, quel que soit son `Content-Type`.
- **Profils** (admin › Application) : la liste, et une page par profil : nom, photo (choisie et recadrée carrée dans le
  navigateur, envoyée en data URL, réencodée en WebP 256 px par `sharp`, gardée en base), ses réglages de lecture
  (qualité maximale, suite automatique, variantes mémorisées, changement de variante : les mêmes sur tous ses appareils,
  l'app les change aussi par `PUT /profiles/me/settings` ; un téléphone ou une tablette plafonne de lui-même à FHD),
  ses trois filtres avec prévisualisation et « Désactiver » / « Activer », « Appliquer maintenant » (l'étape `filters` pour ce seul profil, en fond), « Définir par défaut »,
  « Supprimer ». Un profil créé est jugé aussitôt en fond. Favoris, Historique et Liste d'attente montrent le profil de
  chaque ligne (la liste d'attente ajoute pour le profil choisi en tête du formulaire) ; la fiche d'un contenu agit pour
  le profil choisi (`?profile=`, onglets « Pour »), le profil par défaut sans rien dire ; les écrans Live, Films, Séries
  regardent avec les yeux du profil par défaut.
- **Langage de filtre** (`catalog/query/`, aide dans l'admin) : `genre:anim` contient, `genre:"animation"` égal,
  `a,b` l'un de, `pays:aucun` sans valeur, `< <= > >= = ..` pour les nombres, `/regex/`, `-` nie ; `&&` « et », `||` « ou » (plus faible),
  toujours écrits (un espace seul entre deux termes est une erreur ; des mots libres qui se suivent forment un seul
  texte : `casa de papel`), `( … )` groupe, `-( … )` nie un groupe ; casse et accents ignorés. Chaque type
  (Direct, Films, Séries) a ses mots, dans un seul registre (`catalog/query/fields.ts`) qui sert aux recherches, aux
  filtres et à l'aide, chacun sous son préfixe : `catalogue.` pour notre fiche (ses colonnes, sa fiche TMDB en cache),
  `xtream.` pour un flux d'un fournisseur (ce qu'il en dit, ce qu'on lit dans son nom : marché, langue, qualité). Les
  écrans du catalogue (Live, Films, Séries, EPG) cherchent nos fiches par leurs seuls mots, sans préfixe
  (`pays:maroc`, `région:"ar"` pour ce qu'un fournisseur range sous une région) : un mot de flux y est refusé, il se
  cherche dans l'écran Flux, où ce sont les mots du flux qui s'écrivent sans préfixe. Un filtre de profil, qui juge
  les deux, écrit toujours le préfixe. Un filtre et une recherche de flux se jugent flux par flux, leurs mots de
  fiche lus sur la fiche du flux. Vérifiée mot par mot avant tout SQL, ses valeurs toujours en paramètres.
- **Filtres** (`app_profile_filters`) : par profil, un au plus par type, une requête qui dit ce que ce profil voit, comme une
  recherche dit ce qu'elle affiche ; sans filtre (vide, ou désactivé : `enabled` false, sa requête gardée), le profil voit tout. Il se juge variante par variante, ses champs de
  fiche lus sur la fiche de la variante (`app_profile_streams` : gardée pour ce profil ; `catalog_streams.filtered` :
  true écartée par tous, null pas encore jugée) ; une fiche sans variante gardée disparaît pour ce profil. Par exemple
  `xtream.marché:"fr" || (xtream.marché:"ar" && (catalogue.pays:maroc || (catalogue.thème:"sport" && catalogue.pays:aucun)))`
  pour le direct, `xtream.langue:"vf","vo","ar" && xtream.marché:"fr","ar","en"` pour les films. Ils s'appliquent à l'étape `filters` ;
  enregistrer un filtre ne l'applique pas (`applied_at` null : bandeau) ; un profil créé ne voit rien tant que l'étape ne l'a pas
  jugé. Un regroupement manuel (séparer, fusionner, associer TMDB ou iptv-org) fait juger aussitôt ce qu'il touche.
  Au-dessus du filtre, un choix à la main par profil et par variante (`app_profile_stream_overrides`, sur la fiche du
  contenu) : « Visible », le profil la voit quoi que dise son filtre ; « Masquée », jamais ; « Auto » (pas de ligne), le
  filtre décide. L'étape `filters` le lit avant le filtre, et un choix fait juger aussitôt sa fiche.
  Un profil d'enfant se fait par le filtre : `catalogue.genre:"animation" && catalogue.classification:"TP","U","G" && xtream.langue:"vf"`
  (la classification TMDB manque sur la moitié des films : `|| catalogue.classification:aucun` les garde), `catalogue.thème:"jeunesse"` au Direct.
  Les langues que le filtre Films ou Séries nomme (`xtream.langue:"vf","vo"`), dans l'ordre écrit, sont l'ordre des variantes
  servies au profil et donc son ordre de lecture (`filterLanguages`, `ctx.languageOrder`) ; sans langue nommée, VF, VOSTFR, VO.
- **Écran Flux de l'admin** (`admin/streams/`) : ce que les fournisseurs envoient, en liste plate par type (Direct,
  Films, Séries), chaque flux avec son fournisseur, sa catégorie, ce qu'on lit dans son nom, la fiche où il est rangé,
  comment il y est venu et ce que l'app en fait (gardé, écarté). Sa recherche est le langage de filtre vu du
  flux : ses mots sans préfixe (`langue:"vostfr"`, `catégorie:nfl`, `fournisseur:backup`, `ia:oui`, `manuel:oui`, `mesuré:oui`, `tmdb:oui` quand le fournisseur donne un identifiant TMDB : `tmdb:oui && catalogue.tmdb:non` montre ceux restés sans fiche), le
  texte libre lu dans le nom du fournisseur, ceux de la fiche sous `catalogue.` (`catalogue.tmdb:non`,
  `catalogue.thème:"non reconnus"`). Sur la ligne : ranger le flux sous une autre fiche (recherche, puis un clic), le
  détacher en une fiche à part, ou le rendre au rangement automatique ; son nom ouvre le flux sur sa fiche.
- **Écrans Live, Films, Séries de l'admin** : ce que l'app affiche, par les fonctions mêmes de `/player` : ses rangées
  repliées, chacune dépliée en tableau de tous ses titres (studios et sagas sur deux niveaux) ; la recherche porte sur les
  contenus. Tout mène à la fiche d'un contenu (`/admin/content/:id`), ses variantes dépliables avec leurs données Xtream,
  leur visibilité profil par profil (Auto, Visible, Masquée, et « Tous les profils ») et les corrections (TMDB, iptv-org, séparer, fusionner), et des boutons, pour le profil
  choisi : « Ma liste », et pour un film ou une série « Marquer comme vu » / « Retirer de mes vus » (la série entière, ou un épisode dans sa liste) ; `/admin/item/:id` y redirige
  (une variante pas encore groupée s'y montre seule). Plus d'écran pour masquer une catégorie : celles masquées à la main
  le restent. La fiche d'une chaîne montre aussi son rapprochement EPG (les
  identifiants que chaque variante essaie, dans l'ordre de l'app, et la source de secours) et tous ses programmes en base.
  Un fil d'Ariane dans l'en-tête place chaque page sous son entrée du menu (`page(…, { under })` pour une page de détail).
- **Visibilité** : un seul jeu de prédicats (`db/visibility.ts`). Une variante est visible si un profil la garde (son filtre, ou
  un choix à la main qui passe avant), que sa catégorie n'est pas masquée et que son fournisseur est activé ; un contenu est visible si une de ses variantes l'est. Les agrégats (tris, dates, badges, compteurs)
  se calculent sur ces variantes-là : ceux du foyer, pas d'un profil. Côté app, `player/contents.ts` y ajoute le profil du
  contexte (`ctx.profile`, ses tables de verdict) et le réglage adulte : `visibleContent` pour les contenus, `servedVariant` pour
  les variantes (un contenu mixte reste servi, sans ses variantes adultes).
  Les genres de Films et Séries restent en mémoire jusqu'à ce que le groupement réécrive les contenus
  (`contentsGeneration`) : une écriture directe dans `catalog_titles` ne les rafraîchit pas.
- **Fournisseurs** (`config/accounts.ts`, page Fournisseurs) : les comptes Xtream en base, en clair (l'app les reçoit de toute
  façon dans chaque `stream_url`), dans l'ordre de préférence ; à qualité égale, `position` ordonne les variantes d'un titre : la première
  joue par défaut et l'app bascule sur la suivante en panne. Désactivé : son catalogue reste en base mais `visibleItem`
  l'écarte (relancer à partir de `group`, l'admin le fait) ; supprimé : tout ce qu'il a apporté part en cascade. Au premier
  démarrage, `XTREAM_URL`, `XTREAM_USERNAME`, `XTREAM_PASSWORD` de l'environnement remplissent le compte que la migration a
  créé pour le catalogue en place, puis ces variables n'ont plus d'usage. Les guides EPG des fournisseurs partagent leurs
  identifiants (« TF1.fr ») : le préféré donne ses programmes, le suivant ne remplit que les chaînes qu'il a laissées vides.
  Un filtre de profil peut nommer un fournisseur : `xtream.fournisseur:backup`. L'arbre des épisodes d'une série
  (`catalog/episodes.ts`, 12 h de fraîcheur) se reconstruit dès qu'une variante jamais interrogée rejoint le contenu :
  la copie d'un second fournisseur se joue sans attendre.
- **Dates** : arrivée = date du fournisseur (`added`, `last_modified` pour une série) ; sortie = TMDB, tri par défaut.
- **Données amont non fiables** : l'identifiant du fournisseur (`upstream_id`) n'est pas un identifiant, les champs manquent, l'identifiant TMDB fourni
  n'est jamais cru sur parole.
- **Mises à jour massives** par `unnest()` avec le client postgres-js, pas le `sql` de Drizzle qui éclate les tableaux, ou
  par `jsonb_to_recordset` d'un seul paramètre (les cartes, colonnes décrites une fois dans `group.ts`). Une carte
  n'est réécrite que si elle change.
  Le merge, les filtres et le groupement passent l'un après l'autre (`withCatalogLock`).
- **Secrets** : les clés TMDB et Anthropic viennent de l'environnement (secrets podman en production), jamais de la base ; l'admin les montre
  sans les modifier, un changement demande un redémarrage. Un seul mot de passe (bcrypt),
  celui de l'admin : `/admin/login` passe toujours par bcrypt et, par adresse, après cinq échecs, double l'attente à chaque nouvel échec (429).
  Le cookie de session porte sa génération, sa date et une empreinte du hash : « Déconnecter toutes les sessions »
  (Paramètres), un nouveau mot de passe ou 30 jours le rendent caduc. Une erreur inattendue s'affiche sans son détail,
  avec une référence à chercher dans le journal ; un identifiant de route passe par `intParam()` (404 sinon).
- **Textes des cartes** (`player/cards.ts`) : les listes, l'accueil, la recherche, « À suivre » et les épisodes envoient des
  `ContentItem` dont le serveur écrit les textes (« 2019 · ★ 8.5 », badges dans l'ordre, `quality` = le badge de qualité seul, « S2 · É4 · 1 h 08 restantes »,
  en-têtes « À SUIVRE ») ; l'app les dispose sans les recalculer. La fiche reste un `Card`.
- **Recherche** (`player/search.ts`) : une seule liste de 40, films, séries et chaînes mêlés, triée par pertinence (titre égal, puis le
  plus proche, puis le plus voté) ; une série le dit (« Série · 2025 »), une chaîne donne son groupe du Direct. un terme d'un caractère est un mot entier, un préfixe à partir de deux ; seuls les
  200 contenus les plus votés par type (préfixes, et mots entiers pour qu'un titre égal à la requête reste) sont classés.
- **Ce que le profil garde de ses lectures** (rien ne reste sur un appareil, un profil retrouve tout partout) :
  - *Variante choisie* (`app_profile_variants`, `player/remembered.ts`) : `PUT /playback/{id}/variant` garde la
    variante prise dans le sélecteur ou dans le lecteur : le flux lui-même (`stream_id`) et ce qu'elle était (langue ×
    qualité × plage dynamique × édition) ; un film ou une chaîne sous sa clé, une série sous la sienne depuis sa
    fiche ou n'importe quel épisode (le flux de la série, dont chaque épisode joue alors sa propre variante). Servie
    en `remembered` sur la fiche, `/playback`, `/channels` et les diapositives de l'accueil, son `id` étant la
    variante correspondante parmi celles servies à côté ; un flux disparu ou un épisode qui n'y est pas : l'app
    prend la plus proche, par ce qu'elle était. `DELETE …/variant` l'oublie ; rien n'est servi quand le réglage
    « variantes mémorisées » du profil est coupé.
  - *Lectures* (`app_plays`, `player/plays.ts`) : comptées sur les rapports de position, une lecture = des rapports à
    moins de 6 h d'écart ; « Marquer non vu » efface la position, pas les lectures. Rangée d'accueil « Vos plus
    regardés » : un film lu deux fois au moins, une série dont les lectures d'épisodes atteignent cinq ; admin ›
    Historique les montre (« Les plus regardés », colonne Lectures).
  - *Chaînes récentes* : `app_live_watch.updated_at`, touché par chaque rapport de temps regardé ; `recent_rank` sur
    `/channels` (1 = la dernière quittée, 20 au plus). L'app part de là et y ajoute ses zaps du moment.
- **Appairage** : `POST /player/devices` rend le code et le jeton de l'appareil (seule son empreinte est en base) ; le jeton
  ne vaut qu'une fois le code approuvé dans l'admin, `GET /player/devices/{code}` ne donne que le statut.
- **Variantes d'un titre** (`player/variants.ts`) : une par flux de fournisseur, sans regroupement : l'app reçoit la
  liste à plat, dans l'ordre où elle l'affiche et l'essaie (langues du profil, montage habituel avant une édition,
  qualité décroissante puis plage dynamique, fournisseurs dans l'ordre de préférence). Chacune porte ses textes prêts,
  `badge` (« 4K DV ») et `label` (« FR · 4K DV · Version longue »), et le nom et la catégorie que son fournisseur lui
  donne (`name`, `category`), qui distinguent deux variantes de même qualité. Une série a ses propres variantes, ses
  flux, qui ne se lisent pas (`stream_url` null) ; ce sont celles de ses épisodes qui se lisent. Une chaîne donne en
  plus ses pastilles de qualité (`chips`). Les apps affichent, elles ne nomment rien.
- **Qualité mesurée** (`catalog/measure.ts`, `POST /playback/{id}/measure`) : le nom d'un flux est une promesse (« 4K » sur un
  fichier en 1080p, rien du tout sur une chaîne) ; le lecteur, lui, lit l'image. Une fois l'image affichée, l'app envoie la
  variante lue et la taille de son image en pixels : le serveur en tire SD, HD, FHD ou 4K (`qualityOfPicture`, par la
  largeur d'abord, un film en scope étant moins haut que son nom) et en fait la qualité du flux, `quality` et
  `quality_rank`, donc partout où une qualité compte : variante servie, ordre de la liste, meilleure qualité d'un titre,
  filtre d'un profil. Ce que disait le nom reste à côté (`announced_quality`), et le nommage ne touche plus à la qualité
  d'un flux mesuré. Un épisode mesure le flux de sa série, donc tous ses épisodes. La réponse dit la qualité mesurée et si elle change celle qui
  était servie (`changed`) : l'app redemande alors ses variantes, sans toucher à la lecture. Aucune remise à zéro : chaque lecture
  mesure de nouveau, et un flux que le fournisseur remplace sous le même identifiant est corrigé à sa prochaine lecture ;
  un flux jamais lu garde ce que dit son nom. La plage dynamique (HDR, DV) reste celle du nom. Le serveur n'ouvre aucun
  flux lui-même. Dans l'admin, l'écran Flux montre « mesuré 1920 × 1080 · annoncé 4K » et cherche par `mesuré:oui`.
- **Liens de lecture** : `stream_url` est l'URL du fournisseur de la variante, compte compris, envoyée aux seuls appareils appairés ;
  l'app la lit elle-même (le fournisseur répond encore un `302` vers son backend) et ne redemande `/playback` qu'au « Réessayer » d'une panne.
- **Un flux à la fois par compte** (`player/connections.ts`) : un second flux sur le même compte, depuis un autre
  appareil, fait bloquer tout le monde par le fournisseur pendant un moment. Chaque lecteur d'une app (la grande vidéo,
  la vignette de l'Apple TV, l'aperçu du Direct) est une session qui demande avant d'ouvrir un flux
  (`PUT /connections/{session}` : le contenu et les variantes qu'il accepte, la voulue d'abord), redemande toutes les
  30 s tant qu'il lit et rend la main à l'arrêt (`DELETE`) ; muette 90 s, la session lâche son compte. La voulue est
  accordée sauf si un autre appareil lit sur son compte (une autre session du même appareil lui cède : l'app ferme sa
  vignette ou son aperçu) ; sinon la première de la liste sur un compte libre, avec `notice` (« iPTVisions est pris :
  Lina regarde « Dune » sur « iPhone ». Lecture chez AliBaba. ») ; aucune : 409 `busy`, dont le message dit qui lit,
  et l'app bloque. En mémoire : après un redémarrage, les relances des lecteurs reprennent leurs comptes. La page
  Fournisseurs montre qui lit sur chaque compte.
- **Ne jamais journaliser une URL brute** : le mot de passe Xtream y circule. Passer par `requestLogger()`.
- **Liste d'attente** (`catalog/waitlist.ts`, admin › Application) : des films cherchés sur TMDB avant que le fournisseur ne les ait,
  chacun pour un profil. Dès qu'un contenu que ce profil voit porte leur clé `tmdb:movie:<id>`, ils passent en tête de son Top
  Shelf et de son carrousel de l'accueil, jusqu'à 5 % de lecture.
- **Alertes sur l'iPhone** (`notify/`) : deux alertes, « Film attendu arrivé » (une par film, avec le lien `kanstrimi://open/<id>`)
  et « Traitement complet terminé » (le résumé du passage `pipeline` : durée, ajoutés et supprimés, fiches TMDB
  associées, attendus arrivés, l'erreur s'il y en a). Chacune est un interrupteur par appareil dans admin › Appareils,
  qui montre aussi le journal des envois et un bouton « Envoyer un test ». Le catalogue n'importe pas `notify` : il
  expose `onWaitlistAvailable` et `onRunFinished`, `main.ts` les branche. APNs en HTTP/2 avec jeton fournisseur (JWT
  ES256 signé par la clé `.p8`, renouvelé toutes les 50 min), `apns-topic` = `dev.crafters.kanstrimi` ; un jeton
  d'appareil mort (`BadDeviceToken`, `Unregistered`) efface l'enregistrement. Sans `APNS_*`, tout reste au journal en échec.
- **Carrousel de l'accueil** : le Top Shelf sans « Reprendre » (`shelfPicks`), six au plus ; sans rien à y mettre, les
  dernières nouveautés. `trending` refuse une liste vide et garde celle de la semaine précédente. Un film mal reconnu (clé `fallback:`) ne se détecte qu'une fois son match TMDB corrigé.
- **Référence des chaînes** (`catalog/channels.ts`, `catalog/reference.ts`, écran Live de l'admin) : les films ont TMDB, les
  chaînes ont iptv-org, complété par ce que l'admin dit d'une chaîne, porté par la chaîne elle-même (`catalog_channels` :
  `aliases`, les noms que les fournisseurs lui donnent, et `edited`, les champs posés à la main : nom, thème, pays ; une
  chaîne qu'iptv-org ne connaît pas se crée de la même façon). Une chaîne dont l'admin a dit quelque chose reste quand
  plus aucun fournisseur ne la liste, sans rien à lire, et se renomme en place. Le nom du fournisseur ne sert qu'à
  trouver la chaîne et à lire la qualité (« LQ », « ᵁᴴᴰ », « 720 », « FHD+ »). Dans l'ordre : épinglage à la main, un
  nom de nos chaînes dans le marché, iptv-org (identifiant EPG puis nom : dans le pays du préfixe, dans le marché,
  unique au monde, sauf un nombre ou deux lettres : « 06 » est un flux numéroté, pas « 0-6 TV »), enfin le nom que Claude y lit (une fois par nom, dans les marchés qu'un profil regarde, avec la
  liste des chaînes du marché : seul un nom que la référence porte compte ; sa lecture reste sur la chaîne « non
  reconnue » de ce nom, gardée même sans flux pour ne pas le redemander). Une édition de langue à la fin du nom
  (`liveEdition` : « BEIN SPORTS 1 FRANCE », « BEIN SPORTS FRENCH 1 », « BEIN SPORTS 1 EN 4K » ; ni en préfixe, ni
  entre parenthèses, ni en premier mot, ni après une préposition) donne la langue du flux et va à l'édition que la
  référence connaît dans le marché (beIN Sports French 1, English 1) ; sinon, la chaîne du nom, comme avant (« AFRICA
  NEWS FR »). Une radio n'est jamais une chaîne. Sans
  chaîne de référence, l'entrée va sous « Événements » (catégorie ou section PPV, EVENT, LIVE ; nom qui porte une date,
  une heure, deux équipes, un flux numéroté) ou « Non reconnus » : un filtre de profil les écarte. L'écran Live est
  le seul écran des chaînes : un seul arbre, pays → thème → chaînes (`catalog/live-tree.ts` ; une chaîne sans pays va
  sous sa région, « Monde arabe »), pour tout ce que porte un
  fournisseur en service, les noms restés sans chaîne y étant des chaînes à leur nom sous « Non reconnus » et
  « Événements ». La recherche l'élague (`pays:maroc`, `thème:sport`, `profil:inès`) ; ses raccourcis (dans
  l'app de chaque profil, toutes les chaînes, non rattachées et événements des pays et régions regardés) sont des
  recherches écrites d'avance, avec ce qu'elles trouvent. L'arbre vient replié, une branche chargée à son ouverture, et déplié quand il reste peu de
  chaînes ; un nom se rattache sur sa ligne (suggestions à un clic, ou « Autre… » : recherche dans toute la
  référence et création), pour tous les fournisseurs, et le marché est relu aussitôt ; le nom, le thème, le pays et
  les noms d'une chaîne se changent sur sa fiche. Une chaîne dont la clé change emmène ce que les profils y avaient
  enregistré (liste, temps regardé, variante choisie).
- **Groupes du direct** : pays × thème (« France · Sport », `section` et `theme` dans `/channels`), le thème venant de
  la référence. Une chaîne a un seul thème : celui posé à la main, sinon le plus fréquent de ses variantes. Son pays
  est celui de son marché quand le marché en est un (`homeCountries`) : le code d'un fournisseur n'est pas celui d'un
  pays (« is » est Israël, « sp » du sport américain, « usa » les États-Unis), ce sont donc ses chaînes reconnues
  qui le disent, par le pays d'où vient la plupart (le code du marché étant le sien, ou 60 % d'au moins dix chaînes) ;
  toutes ses chaînes vont alors sous ce pays, la beIN française sous France. Les autres marchés sont des régions
  (Monde arabe, Afrique), sans pays. Un préfixe de pays d'une région connue (« |MA| », « MA - ») range la chaîne dans la région (`ar`), qui se
  découpe par pays (`regionCountry`) : celui du préfixe, sinon celui d'iptv-org s'il est dans la région, sinon celui
  de la section du fournisseur, ou de sa catégorie quand il ne trace pas de sections ; une chaîne rangée sous un
  thème ou un bouquet seulement (beIN, OSN) reste sous « Monde arabe ». Le pays posé à la main l'emporte.
- **« Si vous avez aimé… »** (`catalog/recommendations.ts`, `player/related.ts`) : recommandations TMDB (`/recommendations`,
  une page) demandées à la volée (ouverture d'une fiche, lecture, graines de l'accueil en fond), gardées 7 jours dans
  `cache_tmdb_recommendations` (ids seuls), croisées avec le catalogue visible à chaque lecture. Jamais un titre vu ; la suite
  d'un titre écarte aussi ceux en cours, l'accueil aussi « Ma liste ». `/playback/{id}/suggestions` : panneau du lecteur
  et suite (saga d'abord) ; `/playback/{série}` lit l'épisode où elle reprend.
- **Récaps, intros et génériques** (`catalog/markers.ts`, `POST /playback/{id}/markers`) : l'app envoie ce qu'elle lit
  dans le fichier qu'elle ouvre (durée, chapitres) et reçoit ce qui se passe (`skips` : « Passer le récap » pour un
  épisode, « Passer l'intro », jamais superposés) et le début du générique (« À suivre » dès ce moment, 20 s de
  décompte). Le serveur n'ouvre aucun fichier : le fournisseur limite le débit (429 après une dizaine de requêtes
  rapprochées). Dans l'ordre : les chapitres nommés du fichier (« Recap », « Intro », « Credits », ceux des originaux
  Netflix et Amazon), puis SkipDB (importée, lue par l'id IMDb que TMDB donne), puis TheIntroDB et IntroDB, demandées
  ensemble à la lecture pour ce qui manque encore et gardées un mois (une semaine pour un titre inconnu ; 400 requêtes
  par jour au plus chacune). Elles apprennent donc ce qui est regardé, pas SkipDB. IntroDB ne dit pas sur quel fichier
  elle a mesuré : elle ne donne que le récap et l'intro d'un épisode. Un fichier qui nomme son intro et son générique
  dit tout : rien n'est demandé, pas même le récap. Le générique n'est donné que s'il est sûr, un faux couperait la
  fin : chapitre nommé en dernier, ou mesure d'une base sur un fichier de même durée (à 3 s près) et sans rien après
  que l'aperçu du prochain épisode. Le récap et l'intro sont donnés même non vérifiés ; quand les bases les font se
  chevaucher, l'intro commence où le récap finit. Un film dont TMDB annonce une scène pendant ou après le générique
  (mots-clés), ou dont les mots-clés sont inconnus, garde sa carte pour la fin du fichier.
- **Guide des programmes** (`catalog/epg.ts`, `epg-sources.ts`) : un import remplace chaîne par chaîne ce qu'il apporte ; une
  chaîne absente du fichier (XMLTV du fournisseur incomplet) garde ses programmes jusqu'à leur fin. Un fournisseur en panne
  ou vide n'efface rien, les sources passent quand même et l'étape finit en échec. **Sources de secours** (page EPG, une
  page chacune sous `/admin/epg/sources`) : des fichiers XMLTV (open-epg…) pour les chaînes visibles que le fournisseur laisse
  sans programme. Lien par le nom (`guideNameKey` : sans accents, pays, qualité ni parenthèses, titre ou id du fournisseur),
  ou à la main (une chaîne du fichier, ou aucune), qui vaut toujours. La première source de la liste qui a des programmes
  donne `catalog_channels.epg_fallback_id` (`@<source>/<id>`), que l'app essaie après les ids du fournisseur. Un décalage
  par source ; une règle de suffixe du fournisseur (`*.qa`) ne la touche pas.
- **Top Shelf** : tvOS garde les images par adresse ; changer leur mise en page = changer `SHELF_LAYOUT` et `?layout=`.

## Déploiement

Image `linux/amd64` construite par GitHub Actions et publiée sur `ghcr.io` ; Harbor (Fedora CoreOS, podman rootless,
Quadlet, derrière Caddy) la récupère seul. esbuild produit `dist/main.js` et `dist/db/migrate.js`, dépendances incluses ;
seul `sharp` (libvips natif) reste hors du bundle et forme l'unique `node_modules` de l'image.

- Variables : `ADMIN_PASSWORD_HASH`, `DATABASE_URL`, `SESSION_SECRET`, `ADMIN_EMAIL`, `DATA_DIR`, `PORT`, `TZ`, et
  `TMDB_API_KEY` et `ANTHROPIC_API_KEY` (secrets podman, `Secret=…,type=env,target=…` dans le Quadlet ; la seconde facultative) ; les alertes de l'iPhone avec `APNS_KEY`
  (le texte PEM de la clé `.p8`, `\n` échappés ou non), `APNS_KEY_ID` et `APNS_TEAM_ID`, facultatives. Les comptes des
  fournisseurs sont en base (page Fournisseurs) ; les anciens secrets `XTREAM_*` ne servent plus qu'au premier démarrage
  après la migration, puis se retirent.
- `DATA_DIR` ne contient que des caches reconstructibles et les logs : seule la base se sauvegarde.
- Le mot de passe circule en clair dans les URL Xtream : LAN ou HTTPS uniquement.

## Licence

[PolyForm Strict 1.0.0](../LICENSE.md) — voir le [README principal](../README.md#licence).
