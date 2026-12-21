# Kanstrimi — app Apple (Apple TV, iPhone, iPad)

`kanstrimi.xcodeproj` : **une cible `kanstrimi`, trois destinations** (tvOS 27, iOS 27 iPhone et iPad), plus l'extension tvOS
`TopShelf`. SwiftUI en français, Swift 6 (isolation `MainActor` par défaut), Swift Testing, **AetherEngine 7.x** en SPM
(FFmpeg démuxe, VideoToolbox décode, le moteur pilote HDR et Dolby Vision). Le fournisseur ne sert pas de HLS : le moteur
lit tout, TS en direct, MKV et MP4 en VOD, sans relais ni AVPlayer d'hôte.

## Structure

| Dossier | Rôle |
|---|---|
| `App/` | Démarrage, `AppEnvironment` (services partagés, navigation, profils), `RootView` (appairage, puis « Qui regarde ? » si l'appareil n'est sur aucun profil, puis onglets, lecteur, liens profonds, hooks de debug), `Preferences`, `DeviceStore` (jeton et profil choisi en Keychain, injectable pour les tests), `DeepLink` (seuls nos identifiants), `PushNotifications+iOS` (les alertes du serveur sur l'iPhone). `Preferences` ne garde que ce qui est à l'appareil (serveur, nom, démo) et une copie des réglages du profil. |
| `Contract/` | Types calqués sur `/player` (`server/src/player/types.ts`). |
| `Client/` | `CatalogClient` : `HTTPCatalogClient` (le serveur), `MockCatalogClient` (fixtures JSON de démo), `SwitchingCatalogClient`. |
| `Player/` | Le lecteur, service transverse unique : `PlayerCore` (moteur, surface, options d'ouverture, partagé avec l'aperçu du Direct `LivePreview`), `PlayerService` (bascules, gels, zapping ; il parle au moteur par la façade `PlaybackEngine`, que les tests remplacent), `PlaybackReporter` (progression et file hors ligne), `PlayerMenus` (panneaux et menus communs aux deux plateformes), `VariantChooser`, `PlayerScreen` (+ `+tvOS`, `+iOS`), `SubtitleOverlay`, Picture-in-Picture. |
| `Features/` | Un dossier par écran, une seule vue pour les deux plateformes ; `Profiles/` = « Qui regarde ? », l'écran Profil et l'avatar. |
| `Shared/` | `Platform.swift` (`Metrics`, `Platform.isTV` / `isPad`, modificateurs par plateforme), `Theme`, `CardViews` (images, rangées, grilles, menu d'une affiche), `ChannelViews` (logo, `LoadedChannelCard`, `channelItem`), `Stores`. |
| `Shared/Cards/` | Les cartes (`PosterCard`, `WideCard`, `ChannelCard`, `ProgrammeCard`, `UpNextCard`, `HeroBanner`, `SeeAllCard`, `RetryCard`, `StudioTile`, `CastCell`, `VariantList`), un fichier chacune avec ses `#Preview` (données fixes). Composants bêtes : un modèle (`ContentItem` du contrat, `ChannelItem`…) et des actions en entrée, jamais `AppEnvironment` ni `.task` (vérifié par `CardsArchitectureTests`) ; charger, garder l'état, le focus et agir reste à l'écran. Le parent (rangée, grille, colonne) fixe la largeur, souvent depuis `Metrics` ; la carte prend toute celle qu'on lui donne et en tire sa hauteur. |
| `../TopShelf/` | Extension Top Shelf (tvOS seul) : appelle `GET /player/top-shelf` pour le profil de l'Apple TV (`X-Profile` lu dans le Keychain partagé), carrousel plein écran. |
| `../Entitlements/` | Groupe de Keychain partagé par l'app et l'extension. |
| `scripts/` | `shot.sh` / `shot-all.sh` : captures du client de démo dans `ui-review/` (hors git). |
| `../kanstrimiTests/` | Swift Testing : client HTTP, choix de variante, progression et file hors ligne, pannes du lecteur (faux moteur `FakePlaybackEngine` : bascule de variante, essais, dialogue, coupure), liens. |

## Une vue, trois appareils

Les vues ne contiennent pas de `#if os(...)`. Ce qui diffère passe par trois niveaux :

1. **`Metrics`** (`@Environment(\.metrics)`) : tailles, marges, colonnes. Trois jeux, `Metrics.tv`, `Metrics.phone` et
   `Metrics.pad`, choisis à l'exécution (`adaptiveMetrics()` à la racine et sur le lecteur) : l'iPad prend `pad` en largeur
   régulière et `phone` en fenêtre étroite (Split View, Slide Over). `metrics.compact` choisit une disposition tenue en
   main ; l'iPad large reprend les dispositions de la télé (hero, Direct en colonnes, fiche sur fond) sans leur focus :
   ce qui tient au focus (place pour la levée, libellé sous l'icône focalisée, bouton dessiné) demande `Platform.isTV`.
2. **Modificateurs de `Platform.swift`** qui cachent une API absente d'une plateforme (`cardButtonStyle`, `onBackCommand`,
   `platformSheet`, `touchContextMenu`…).
3. **Un fichier par plateforme** (`+tvOS.swift`, `+iOS.swift`, entièrement sous `#if os`) seulement là où l'entrée diffère :
   lecteur, Picture-in-Picture, orientation, Top Shelf. Aucune exception de membre dans le groupe synchronisé du projet,
   sauf l'`Info.plist` partiel.

`Platform.isTV` dans une vue ne sert qu'aux capacités (focus, couvertures, télécommande), `Platform.isPad` à ce que la
tablette a en propre (onglet Réglages, orientations libres, pas de bouton de rotation) ; une disposition passe par `metrics.compact`.

`env.open(id)` est l'unique entrée vers une fiche : cover sur tvOS, push dans l'onglet courant sur iPhone et iPad. Les
onglets sont `sidebarAdaptable` sur iOS : barre en bas sur l'iPhone, barre en haut et barre latérale sur l'iPad. Une saga, un studio, un acteur ou une grille s'ouvre de même par `env.open(route, cover: $cover)` : l'écran qui ouvre garde un `@State cover: Route?` et le modificateur `.routeCover($cover)` (couverture sur tvOS, rien sur iPhone).

## Choix et pièges

- **Profils** : `GET /profiles` au lancement une fois appairé, à chaque ouverture de l'écran Profil et au retour après une
  longue absence (un profil créé dans l'admin apparaît sans relancer) ; chaque appel porte `X-Profile` avec le profil choisi sur
  cet appareil (`DeviceStore.profileID`, Keychain partagé avec le Top Shelf), rien tant qu'aucun n'est choisi (le serveur
  répond alors pour le profil par défaut). Plusieurs profils et aucun choisi : « Qui regarde ? » avant les onglets ; un
  seul : choisi d'office. Le choix tient jusqu'au suivant ; le changer stoppe le lecteur, vide les caches et rebâtit les
  onglets (`profileRevision`). Un `unknown_profile` (profil supprimé dans l'admin) efface le choix et redemande. tvOS et
  iPad : un onglet en tête de barre, la seule photo du profil (la barre ne dessine que des images : `TabAvatar` la
  télécharge et la découpe en rond) ; iPhone : l'avatar en haut à gauche de l'accueil. L'écran est celui de « Qui
  regarde ? », façon YouTube : des cercles sans plateau qui grossissent au focus avec un anneau blanc, l'actuel cerclé d'ambre. Les filtres, la
  liste et les photos se gèrent dans l'admin ; l'app n'a plus de réglage « Langue audio » : l'ordre des variantes est
  celui du serveur, le filtre du profil (`[Variant].languages` le garde, `VariantChooser` sans ordre le suit).
- **Rien de personnel sur l'appareil** : Réglages › Lecture (qualité maximale, suite automatique, variantes mémorisées,
  changement de variante) sont ceux du profil, lus dans `/info` et envoyés par `PUT /profiles/me/settings`
  (`env.updateSettings`, remis comme avant si le serveur refuse) ; `Preferences.profileSettings` n'en est que la copie,
  pour jouer avant que `/info` réponde. La variante choisie pour un titre (sélecteur, changement dans le
  lecteur) part au serveur (`PUT /playback/{id}/variant`, sous la série pour un épisode) et revient en `remembered`
  sur la fiche, `/playback`, `/channels` et les diapositives ; `PlayerService.chosenVariants` garde les choix faits
  depuis le lancement pour qu'ils s'appliquent avant que les listes ne soient rechargées. Les chaînes récentes
  viennent de `recent_rank` sur `/channels` (`RecentChannelsStore.seed`), les zaps du moment devant, en mémoire seulement.

- **Une seule connexion au fournisseur** : `maxConcurrentSourceRequests: 1`, et l'aperçu du Direct (son propre
  `PlayerCore`, sonore dès que l'image paraît) est coupé avant toute lecture. La vignette tient un second flux, toujours
  chez un autre fournisseur que la grande vidéo ; tant qu'elle ou le lecteur réduit joue, l'aperçu reste coupé. Pas d'option du moteur qui ouvrirait une seconde connexion (`confirmAtmos`).
  Entre les appareils du foyer, c'est le serveur qui arbitre (`ProviderLease`, `PUT /connections/{session}`) : la
  grande vidéo, la vignette et l'aperçu ont chacun leur session, demandent avant d'ouvrir un flux (la variante voulue,
  puis ses replis de même langue, `VariantChooser.fallbacks`), redemandent toutes les 30 s et rendent la main à
  l'arrêt. Rien ne s'ouvre avant la réponse (les événements du flux précédent sont ignorés entre-temps). Le serveur
  rend la voulue ou un repli sur un fournisseur libre (son `notice` en toast) ; tout est pris ailleurs : son message
  (qui lit, où) et OK, sans « Réessayer » ; l'aperçu et la vignette l'écrivent à la place de l'image. Serveur
  injoignable : la lecture part quand même.
- **ATS** : `NSAllowsArbitraryLoads`, les `stream_url` sont des URL `http://` du fournisseur.
- **Direct** : décodé par le moteur (`preferredDecodePath: .software`), image en 0,6 s contre 6 s par le HLS local
  d'AVPlayer ; jamais de pause, comme une télé. Fenêtre de retour de 30 s (`dvrWindowSeconds`) : seule voie où le moteur
  décode le son à part, sinon une chaîne HE-AAC à 50 i/s (Canal+ Foot) saccade ; le son démarre ~0,8 s plus tard.
- **Variantes** : un titre porte une variante par flux de fournisseur (`Variant`), dans l'ordre du serveur (langues du
  profil, qualité décroissante, fournisseur préféré d'abord), avec ses textes (`badge` « 4K DV », `label`
  « FR · 4K DV ») et le nom et la catégorie que le fournisseur lui donne, qui distinguent deux variantes de même
  qualité. Une seule présentation, la liste (`VariantList`, `Shared/Cards/VariantList.swift` ; un intertitre par langue,
  ou la langue sur la ligne) : feuille « Variantes » de la fiche et de l'accueil, dialogue d'échec, et dans le lecteur
  une liste à droite de la vidéo (`VariantListOverlay`, `Player/SideLists.swift`), pendant de celle des chaînes à
  gauche, ouverte par le bouton rond de la barre et, en direct sur Apple TV, par ▶ ; l'iPhone tenu droit la fait
  monter du bas. Dans cette liste, plus étroite que celle des chaînes, une variante tient en deux petites lignes : son
  nom et ses pastilles (langue si la fiche en a plusieurs, qualité), puis « fournisseur · catégorie » et « EN COURS » ou
  « EN ÉCHEC » ; sur tvOS les lignes ont le style carte, le bouton standard blanchissant sous le focus. Elle marque la variante en cours, celles en échec récent sur l'appareil et celle que Lecture jouerait. Infos nomme
  celle en cours. Les variantes propres d'une série ne se lisent pas : celle choisie est mémorisée pour tous ses épisodes.
- **Vignette (Apple TV)** : « Réduire en vignette » (barre, ▼) cache le lecteur ; ce qui joue continue, avec le son,
  en bas à droite au-dessus de l'app (`MiniPlayer` : une fenêtre à part qui ne prend jamais le focus), et l'écran
  d'origine revient. ⏯ sur n'importe quel écran le ramène en grand. Une autre chaîne ou un titre lancé pendant ce
  temps passe en grand, et la chaîne réduite part dans la vignette du lecteur (`Vignette`, son propre `PlayerCore`,
  muette, sans mode d'affichage), une fois la nouvelle à l'image : elle se rouvre chez son fournisseur, que la
  nouvelle évite (une seule connexion par compte) ; un film réduit s'arrête. Le bouton « Vignette » de la barre
  échange les deux vidéos, fait écouter la vignette ou la ferme ; Retour la ferme d'abord. La grande vidéo reprend
  toujours son fournisseur : une bascule ou une panne vers celui de la vignette la ferme. La vidéo passe d'un écran à
  l'autre sans rouvrir le flux (`VideoSurface` la reprend en s'affichant).
- **Qualité mesurée** : une fois l'image affichée, `PlayerService` envoie la taille de l'image que le moteur a lue dans
  le flux (`POST /playback/{id}/measure`, une fois par ouverture) ; le serveur en fait la qualité de la variante, quoi
  qu'en dise le nom du fournisseur. Quand la mesure change cette qualité, l'app redemande ses variantes sans
  toucher à la lecture : le bandeau se met à jour. Infos montre déjà l'écart en direct (`StreamFacts`, pastille ambre).
- **Pannes** : un seul chemin (`handleStreamFailure`) : la variante équivalente suivante (même langue, qualité, plage
  dynamique et montage, chez un autre fournisseur), deux essais, puis le dialogue, qui propose « Réessayer » et toutes
  les autres variantes ; une reprise
  rouvre les liens du fournisseur tels quels (ils n'expirent pas), seul « Réessayer » les redemande au serveur
  (`/playback`, `/channels/{id}`). Seuils dans `PlayerService` (`Patience`). Pas d'image après 10 s : panne. Un film
  dont l'image est affichée mais qui remplit encore son tampon (un 4K chez un fournisseur à peine plus rapide que le
  fichier) a 45 s en tout : le rouvrir jette ce qui est chargé et recommence la même attente. Les essais ne repartent
  de zéro qu'après 30 s de lecture : un flux qui montre une image puis retombe finit au dialogue.
- **Retour après 10 min d'absence** : l'accueil et le Direct se rechargent (`resumeRevision`). Une action qui échoue
  hors de la vue (Reprendre, lien, marquer vu) le dit par un message commun (`env.attempt`).
- **Sous-titres** : dessinés par l'app (`SubtitleOverlay`), le moteur ne le fait pas ; placés sur le cadre de l'image.
- **iPad** : tourne librement (l'iPhone reste en portrait hors lecteur, `OrientationLock`), le lecteur est celui du
  tactile avec les marges de `Metrics.pad`, les cartes se lèvent sous le pointeur (`hoverEffect`). Direct en trois colonnes
  sans focus : un tap choisit la chaîne (aperçu et programme à droite, carte soulignée), un second tap, l'aperçu ou
  « Regarder » la lit. Réglages est un onglet ; le sélecteur de variantes est une feuille. Qualité plafonnée à FHD comme
  l'iPhone (`VariantChooser.Capabilities`).
- **Picture-in-Picture (iPhone)** : le lecteur ne se cache qu'une fois l'image dans l'image démarrée, sinon iOS
  l'abandonne ; lancée par iOS au balayage vers l'accueil, elle ne cache rien.
- **Carte « En lecture » (iPhone)** : par `MPNowPlayingInfoCenter` directement, la session du moteur laissant le direct sans carte.
- **Variante de départ** (`VariantChooser.choose`) : celle que le profil a choisie pour le titre ou la chaîne (`remembered`,
  exacte si elle existe encore, sinon la même chose chez un autre fournisseur, sinon la même langue à la meilleure
  qualité), sinon la meilleure. La lecture, l'aperçu
  du Direct et le guide affiché s'en servent : TF1 passée en FHD rouvre, s'aperçoit et se guide en FHD.
- **Programme en cours** : une seule règle, `env.nowPlaying(on:)` (guide de la liste, sinon le détail reçu tant que
  le programme dure), portée par `env.channelItem` jusqu'à `ChannelCard` ; `LoadedChannelCard` le demande. Les lignes
  du Direct tvOS ne demandent rien : la colonne de droite montre déjà celui de la chaîne en focus.
- **Guide du direct** : celui de la variante lue, ou de départ (`env.guide(of:)`) ; une qualité sans guide prend celui
  de la qualité inférieure la plus proche, sinon supérieure (calculé par le serveur).
- **Chaînes les plus regardées** : `PlayerService` envoie le temps regardé (`POST /playback/{id}/watch-time`) ; l'accueil
  et le Direct se rechargent en quittant le lecteur.
- **Top Shelf** : tvOS n'affiche aucun titre dans le carrousel et l'API publique n'a pas de logo séparé : le serveur dessine
  le logo dans l'image. Jeton et adresse du serveur passent par le Keychain partagé ; Jouer et En savoir plus ouvrent
  `kanstrimi://play/<id>` et `kanstrimi://open/<id>`. L'extension ne partage aucun fichier avec l'app.
- **Relais privé iCloud (iPhone, iPad)** : il fait passer tout le trafic HTTP non chiffré des apps par les relais
  Apple/Cloudflare, dont les résolveurs appliquent les blocages judiciaires français et dont les adresses de sortie
  sont refusées par le fournisseur : les flux (`http://`) meurent en « connexion réseau perdue », 0 octet, alors que
  l'API (HTTPS) répond. Symptôme vu le 2026-10-11 en 4G avec « Limiter le suivi de l'adresse IP » actif sur le
  cellulaire. Rien à faire dans l'app : désactiver cette option pour le réseau concerné (ou le relais privé), ou un
  jour relayer le flux en HTTPS par le serveur.
- **Alertes (iPhone)** : `PushRegistrar` demande la permission une fois l'appareil appairé (depuis `loadInfo`, jamais
  avec le client de démo), envoie le jeton APNs au serveur à chaque lancement (`PUT /devices/me/push`) avec le
  guichet qu'il vise, lu dans l'entitlement `aps-environment` du profil embarqué (`development` = bac à sable, Xcode ;
  `production` = TestFlight). Une alerte reçue app ouverte s'affiche en bannière ; touchée, son `link`
  (`kanstrimi://open/<id>`) passe par `DeepLink`. L'iPad et l'Apple TV ne s'enregistrent pas (l'entitlement est
  partagé, le code est sous `!Platform.isPad`). Réglages › Appareil montre l'état et renvoie aux réglages système si refusé.
- **Éditions** (« Version longue », « Director's Cut ») : des variantes à part, jamais choisies d'office tant que le
  montage habituel existe ; une édition se prend dans le sélecteur, puis le choix de la série la garde.
- **« Si vous avez aimé… »** : « Titres similaires » en bas de la fiche ; dans le lecteur, `PlayerService` demande
  `/playback/{id}/suggestions` 3 s après le démarrage (panneau « Similaires », carte « À suivre » après un film ou le
  dernier épisode). Une série suggérée se lit par `/playback/{série}`, qui renvoie l'épisode où elle reprend.
- **Distribution dans le lecteur** : panneau « Distribution » (film, ou série pour un épisode) tiré de `cast` de
  `/playback`, la même bande que la fiche (`CastStrip`). Choisir un acteur quitte le lecteur (position gardée) pour ses
  titres ; tvOS les montre en couverture (`presentedPerson`), comme une fiche.
- **Récap, intro et générique** : une fois le fichier ouvert, `PlayerService` envoie sa durée et ses chapitres
  (`mediaChapters` du moteur) à `POST /playback/{id}/markers` ; le serveur répond ce qui se passe (`skips` : le récap,
  l'intro, chacun avec le nom de son bouton) et le début du générique, l'app ne décide rien. « Passer le récap » et
  « Passer l'intro » sautent à leur fin : un bouton sur iPhone ; sur tvOS un bouton dessiné, le clic sur la vidéo le
  prend (la surface garde la télécommande). Passé le début du générique, le titre est rapporté vu.
- **Enchaînement** : la carte « À suivre » paraît au début du générique quand le serveur le donne, pour le décompte
  qu'il dit, puis la suite part ; sinon les 15 dernières secondes du fichier se décomptent sur le temps restant (la
  carte atteint 0 à la vraie fin). Puis 1 s de noir et la suite, sa barre affichée. Sans fin du moteur 2 s après 0, la
  suite part quand même ; lecture automatique coupée ou carte annulée : retour à la fiche. Revenir avant le moment de la
  carte la retire.
- **Accueil** : un type de rangée inconnu de l'app s'affiche en rangée simple au lieu de faire échouer l'écran.
- **Carrousel de l'accueil** : les éléments du serveur, un toutes les 8 s, retenu tant que ses boutons ont le focus
  (tvOS), qu'un doigt le touche (iPhone) ou que le sélecteur de variantes est ouvert. tvOS : deux butées invisibles
  de part et d'autre des boutons tournent le carrousel ; elles ne prennent le focus qu'une fois dans la rangée.
  « Lecture » joue `play_id` (l'épisode pour une série), « Fiche » ouvre la carte.
- **tvOS 27** : la liste poussée par un `Picker` s'ouvre noire ; `ChoiceRow` ouvre un menu à la place. À retester à
  chaque version.
- **iOS 27** : le champ de recherche reste en haut de son écran (avec `role: .search`, il n'apparaît pas), toujours
  affiché (`searchField`) : sinon iOS le cache jusqu'à ce qu'on tire le contenu, et l'écran vide n'a rien à tirer.

## Vérifier

Pas de `Simulator.app` : ni télécommande ni doigt à piloter.

- **À chaque modification**, compiler et tester sur les trois destinations (« Apple TV 4K (3rd generation) »,
  « iPhone 17 Pro » et « iPad Pro 13-inch (M5) », runtimes 27) : outils Xcode (`BuildProject`, `RunAllTests`) ou
  `xcodebuild -scheme kanstrimi -destination 'id=<udid>' test`. Démarrer le simulateur iPhone avant.
- **Simulateur tvOS en arm64 seulement** (`LibDovi`).
- **Écrans** : `#Preview` de `Features/ScreenPreviews.swift` et `Player/PlayerPreviews.swift` ; captures par
  `scripts/shot.sh <écran> <tvos|iphone|ipad>` (l'iPad dans l'orientation du simulateur, portrait au démarrage). L'app se pilote par des clés `debug.*` dans `UserDefaults`, listées dans
  `RootView.debugHooks`. Ce qui demande focus ou défilement passe par la visite `ScreenTour` (cible `kanstrimiUITests`).
- **Appareils réels** : `xcodebuild … -destination 'id=<udid>' -allowProvisioningUpdates build`, puis
  `xcrun devicectl device install app` et `device process launch`.

## Défauts constatés sur appareil

- **Son perdu sur le direct** sans réaction de l'app (le chien de garde ne voit que la phase du moteur). Si ça se
  reproduit : relever les journaux `AetherEngine` et `dev.crafters.kanstrimi` dans Console.app autour de la coupure.

## Licence

[PolyForm Strict 1.0.0](../LICENSE.md) — voir le [README principal](../README.md#licence).
