import Foundation

/// Serves the embedded JSON fixtures with a simulated latency and scriptable failures.
/// Keeps progress and favorites in memory so the UI reacts like it will with the server.
final class MockCatalogClient: CatalogClient {
    private struct ChannelsFile: Decodable { let groups: [ChannelGroup]; let epg: [String: [String]] }
    private struct StateFile: Decodable {
        struct Entry: Decodable { let content_id: ContentID; let position: TimeInterval; let duration: TimeInterval; let finished: Bool? }
        let progress: [Entry]
        let favorites: [ContentID]
        let profiles: [Profile]
    }

    let scenario: MockScenario
    /// Read at the first call, not at launch: the app built on the server never pays for a megabyte of fixtures.
    private lazy var fixtures = MockFixtures.load()
    private var movies: [Card] { fixtures.movies }
    /// Groupings of fixture movies standing for TMDB collections: the fixtures hold no complete saga.
    private var sagaFixtures: [SagaFixture] { fixtures.sagas }
    /// Studio hubs over fixture movies.
    private var studioFixtures: [StudioFixture] { fixtures.studios }
    private var series: [Card] { fixtures.series }
    private var groups: [ChannelGroup] { fixtures.groups }
    private var epgTitles: [String: [String]] { fixtures.epgTitles }
    private lazy var progress: [ContentID: Progress] = fixtures.progress
    private lazy var favorites: Set<ContentID> = fixtures.favorites
    /// The household of the demo; the app's choice (`DeviceStore`) says which one `info` answers for.
    var profileID: Int?
    /// What the server keeps per profile, here for the demo and the tests: the settings changed, the variants chosen.
    private var settings: [Int: ProfileSettings] = [:]
    private(set) var remembered: [ContentID: RememberedVariant] = [:]
    private var pairingApproved = false
    private var pairingCreatedAt: Date?
    static let pageSize = 18
    /// Tests only: how many movies the fixtures hold, so a test never hard-codes the figure.
    var movieCount: Int { movies.count }
    static let rowSize = 20

    init(scenario: MockScenario) {
        self.scenario = scenario
    }

    /// The embedded JSON files, as the mock starts from.
    private struct MockFixtures {
        let movies: [Card]
        let sagas: [SagaFixture]
        let studios: [StudioFixture]
        let series: [Card]
        let groups: [ChannelGroup]
        let epgTitles: [String: [String]]
        let progress: [ContentID: Progress]
        let favorites: Set<ContentID>
        let profiles: [Profile]

        static func load() -> MockFixtures {
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            func load<T: Decodable>(_ name: String, as type: T.Type) -> T {
                guard let url = Bundle.main.url(forResource: name, withExtension: "json"),
                      let data = try? Data(contentsOf: url) else { fatalError("Fixture \(name).json manquante") }
                do { return try decoder.decode(T.self, from: data) } catch { fatalError("Fixture \(name).json : \(error)") }
            }
            // The fixtures' `demo://` stream URLs lead nowhere: the mock shows the catalogue, playback is the real server's job.
            let ch = load("channels", as: ChannelsFile.self)
            let state = load("state", as: StateFile.self)
            var progress: [ContentID: Progress] = [:]
            for e in state.progress {
                progress[e.content_id] = Progress(position: e.position, duration: e.duration, finished: e.finished ?? false)
            }
            return MockFixtures(movies: load("movies", as: [Card].self), sagas: load("sagas", as: [SagaFixture].self),
                                studios: load("studios", as: [StudioFixture].self), series: load("series", as: [Card].self),
                                groups: ch.groups, epgTitles: ch.epg, progress: progress, favorites: Set(state.favorites),
                                profiles: state.profiles)
        }
    }

    // MARK: - Plumbing

    /// Simulated latency, then the scripted failures. Device calls carry no token: no 401 for them.
    private func gate(authenticated: Bool = true) async throws {
        if scenario.latency > 0 {
            try? await Task.sleep(for: .seconds(scenario.latency))
        }
        if authenticated, scenario.unauthorized { throw CatalogError.unauthorized }
        if scenario.offline { throw CatalogError.offline }
    }

    private var allCards: [Card] { movies + series }

    /// Base card for lists, with the live progress. The hint is the list's, as `hintOf` writes it: only « VOSTF seul »;
    /// the sheet's own (« FR partielle S2 ») stays in `hint(for:)`.
    private func card(for d: Card) -> Card {
        let variants = d.kind == .series ? d.allEpisodes.flatMap(\.variants) : d.variants
        return Card(id: d.id, kind: d.kind, title: d.title, poster: d.poster, maxQuality: variants.maxQuality, dynamicRange: variants.maxDynamicRange,
                    languages: variants.languages, backdrop: d.backdrop, progress: progress[d.id], year: d.year, rating: d.rating,
                    genres: d.genres, hint: variants.languages == [.vostfr] ? "VOSTF seul" : nil, addedAt: d.addedAt, logo: d.logo, overview: d.overview)
    }

    /// The list item of a title, written as the server writes it (`contentItem` in `server/src/player/cards.ts`), hint included.
    private func item(for d: Card) -> ContentItem { Self.item(card(for: d)) }

    private static func item(_ c: Card) -> ContentItem {
        let facts = [c.year.map { String($0) }, c.rating.map { String(format: "★ %.1f", $0) }].compactMap { $0 }
        let resumable = c.progress?.isResumable == true
        return ContentItem(id: c.id, kind: ContentItem.Kind(rawValue: c.kind.rawValue) ?? .movie, title: c.title, logo: c.logo, poster: c.poster,
                           picture: c.backdrop, facts: facts.isEmpty ? nil : facts.joined(separator: " · "),
                           quality: c.qualityBadge, badges: [c.qualityBadge].compactMap { $0 } + c.languages.map(\.short), hint: c.hint,
                           progress: resumable ? c.progress?.fraction : nil, watched: c.progress?.isWatched ?? false,
                           caption: resumable ? [c.episode?.code, c.progress.map { Format.remaining($0.remaining) }].compactMap { $0 }.joined(separator: " · ") : nil)
    }

    /// A slide of the carousel, written as the server writes it (`heroOf`): « S2 É5 · 2026 · Drame · 2 h 16 ».
    private func heroItem(_ d: Card, episode e: Episode?, runtime: Int?) -> ContentItem {
        let i = item(for: d)
        let facts = [e?.ref.shortCode, d.year.map { String($0) }, d.genres.first, runtime.map(Format.runtime(minutes:))].compactMap { $0 }
        return ContentItem(id: i.id, kind: i.kind, title: i.title, logo: i.logo, poster: i.poster, picture: i.picture,
                           facts: facts.isEmpty ? nil : facts.joined(separator: " · "), quality: i.quality, badges: i.badges, progress: e == nil ? i.progress : nil,
                           watched: i.watched, overview: e?.overview ?? d.overview)
    }

    /// The player's « Similaires », written as the server writes it (`relatedItem`).
    private static func relatedItem(_ c: Card) -> ContentItem {
        let base = item(c)
        let caption = [c.kind == .series ? "Série" : nil, c.year.map { String($0) }, c.genres.first,
                       c.kind != .series ? c.runtime.map(Format.runtime(minutes:)) : nil].compactMap { $0 }
        return ContentItem(id: base.id, kind: base.kind, title: base.title, logo: base.logo, poster: base.poster, picture: base.picture,
                           facts: base.facts, quality: base.quality, badges: base.badges, hint: base.hint, caption: caption.isEmpty ? nil : caption.joined(separator: " · "))
    }

    /// « À suivre » after a title, written as the server writes it (`upNextItem`).
    private static func upNextItem(_ c: Card) -> ContentItem {
        let r = relatedItem(c)
        return ContentItem(id: r.id, kind: r.kind, title: r.title, logo: r.logo, poster: r.poster, picture: r.picture, facts: r.caption,
                           quality: r.quality, badges: r.badges, hint: r.hint, overview: c.overview)
    }

    /// The next episode's « À suivre », written as the server writes it (`nextEpisodeOf`).
    private static func nextEpisodeItem(_ e: Episode, series s: Card) -> ContentItem {
        let facts = [s.title, e.ref.code, e.runtime.map(Format.runtime(minutes:))].compactMap { $0 }.joined(separator: " · ")
        let quality = e.variants.maxQuality.map { q in e.variants.maxDynamicRange.flatMap { $0 == .sdr ? nil : "\(q.rawValue) \($0.shortLabel)" } ?? q.rawValue }
        return ContentItem(id: e.id, kind: .episode, title: e.title, picture: e.still, facts: facts,
                           quality: quality, badges: [quality].compactMap { $0 } + e.languages.map(\.short), overview: e.overview)
    }

    /// An episode's card and row, written as the server writes it (`episodeWire`).
    private static func episodeItem(_ e: Episode, progress p: Progress?) -> ContentItem {
        let runtime = e.runtime.map(Format.runtime(minutes:))
        let state = p.flatMap { $0.isResumable ? Format.remaining($0.remaining) : $0.isWatched ? "Vu" : nil }
        let facts = [runtime, state].compactMap { $0 }
        let quality = e.variants.maxQuality.map { q in e.variants.maxDynamicRange.flatMap { $0 == .sdr ? nil : "\(q.rawValue) \($0.shortLabel)" } ?? q.rawValue }
        return ContentItem(id: e.id, kind: .episode, title: e.title, picture: e.still, facts: facts.isEmpty ? nil : facts.joined(separator: " · "),
                           quality: quality, badges: [quality].compactMap { $0 } + e.languages.map(\.short),
                           hint: e.languages.count == 1 ? "\(e.languages[0].short) SEUL" : nil,
                           progress: p?.isResumable == true ? p?.fraction : nil, watched: p?.isWatched ?? false,
                           caption: ["É\(e.number)", runtime].compactMap { $0 }.joined(separator: " · "), overview: e.overview)
    }

    /// Resume card for an episode: the series card, the episode's progress and reference.
    private func resumeCard(series s: Card, episode e: Episode) -> Card {
        Card(id: e.id, kind: .episode, title: s.title, poster: s.poster, maxQuality: e.variants.maxQuality, dynamicRange: e.variants.maxDynamicRange,
             languages: e.languages, backdrop: s.backdrop, progress: progress[e.id], episode: e.ref)
    }

    /// The sheet's hint, as `sheets.ts` writes it (« FR partielle S2 » only exists there).
    private func hint(for d: Card) -> String? {
        if d.kind != .series {
            return d.variants.languages == [.vostfr] ? "VOSTF seul" : nil
        }
        let eps = d.allEpisodes
        let langs = eps.flatMap(\.variants).languages
        if langs == [.vostfr] { return "VOSTF seul" }
        if let last = d.seasons?.last, last.episodes.contains(where: { !$0.languages.contains(.vf) }), langs.contains(.vf) {
            return "FR partielle S\(last.number)"
        }
        return nil
    }

    /// The full card with live progress, favourite, series aggregates.
    private func merged(_ d: Card) -> Card {
        if d.kind == .series {
            let seasons = (d.seasons ?? []).map { s in
                Season(number: s.number, title: s.title, year: s.year, episodes: s.episodes.map { e in
                    Episode(id: e.id, season: e.season, number: e.number, title: e.title, overview: e.overview, runtime: e.runtime,
                            still: e.still, airDate: e.airDate, variants: e.variants, progress: progress[e.id],
                            item: Self.episodeItem(e, progress: progress[e.id]))
                })
            }
            let eps = seasons.flatMap(\.episodes)
            let current = eps.first { $0.progress?.isResumable == true } ?? eps.first { $0.progress == nil }
            // The series' own variants: one per language × quality of its episodes, which play nothing.
            let variants = eps.flatMap(\.variants).deduplicatedByLanguageQuality().map {
                Variant(id: "series-\($0.id)", language: $0.language, quality: $0.quality, dynamicRange: $0.dynamicRange, edition: $0.edition,
                        provider: $0.provider, name: d.title, category: $0.category, container: $0.container, streamURL: nil)
            }
            return Card(id: d.id, kind: d.kind, title: d.title, poster: d.poster, maxQuality: variants.maxQuality, dynamicRange: variants.maxDynamicRange,
                        languages: variants.languages, backdrop: d.backdrop, progress: current?.progress, year: d.year, rating: d.rating,
                        genres: d.genres, hint: hint(for: d), addedAt: d.addedAt, originalTitle: d.originalTitle, endYear: d.endYear,
                        overview: d.overview, runtime: d.runtime, certification: d.certification, cast: d.cast, director: d.director,
                        trailer: d.trailer, hasTMDB: d.hasTMDB, providerCategory: d.providerCategory, rawTitle: d.rawTitle,
                        variants: variants, isFavorite: favorites.contains(d.id), seasons: seasons, currentEpisode: current?.ref,
                        tagline: "SÉRIE · \(seasons.count) SAISON\(seasons.count > 1 ? "S" : "")", facts: Self.sheetFacts(d), ratingLabel: Self.ratingLabel(d),
                        playLabel: Self.playLabel(current?.progress, series: current?.ref),
                        related: related(to: d).prefix(10).map { item(for: $0) })
        }
        return Card(id: d.id, kind: d.kind, title: d.title, poster: d.poster, maxQuality: d.variants.maxQuality, dynamicRange: d.variants.maxDynamicRange,
                    languages: d.variants.languages, backdrop: d.backdrop, progress: progress[d.id], year: d.year, rating: d.rating,
                    genres: d.genres, hint: hint(for: d), addedAt: d.addedAt, originalTitle: d.originalTitle, endYear: d.endYear,
                    overview: d.overview, runtime: d.runtime, certification: d.certification, cast: d.cast, director: d.director,
                    trailer: d.trailer, hasTMDB: d.hasTMDB, providerCategory: d.providerCategory, rawTitle: d.rawTitle,
                    variants: d.variants, isFavorite: favorites.contains(d.id), saga: sagaFixtures.first { $0.movies.contains(d.id) }?.ref,
                    tagline: "FILM", facts: Self.sheetFacts(d), ratingLabel: Self.ratingLabel(d), playLabel: Self.playLabel(progress[d.id]),
                    related: related(to: d).prefix(10).map { item(for: $0) })
    }

    /// « 2019 – 2022 · Drame, Crime · 52 min », written as the server writes it (`sheetFacts`).
    private static func sheetFacts(_ d: Card) -> String? {
        let parts = [d.year.map { y in d.endYear.flatMap { $0 == y ? nil : "\(y) – \($0)" } ?? String(y) },
                     d.genres.isEmpty ? nil : d.genres.prefix(2).joined(separator: ", "),
                     d.runtime.map(Format.runtime(minutes:))].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func ratingLabel(_ d: Card) -> String? { d.rating.map { String(format: "★ %.1f", $0) } }

    /// The play buttons, written as the server writes them (`playLabel`): a movie's, a series' on its current episode.
    private static func playLabel(_ p: Progress?) -> String {
        if p?.isWatched == true { return "Revoir" }
        return p?.isResumable == true ? "Reprendre · \(Format.remaining(p!.remaining))" : "Lecture"
    }

    private static func playLabel(_ p: Progress?, series current: EpisodeRef?) -> String {
        guard let current else { return "Lecture" }
        return "\(p?.isResumable == true ? "Reprendre" : "Lire") \(current.shortCode)"
    }

    /// Stands for TMDB's recommendations: the same kind sharing a genre, best rated first, nothing seen.
    private func related(to d: Card) -> [Card] {
        (d.kind == .series ? series : movies)
            .filter { $0.id != d.id && $0.isMatched && !isSeen($0) && !Set($0.genres).isDisjoint(with: d.genres) }
            .sorted { ($0.rating ?? 0) > ($1.rating ?? 0) }
    }

    /// A movie watched to the end; a series whose last episode was.
    private func isSeen(_ c: Card) -> Bool {
        if c.kind == .series { return c.allEpisodes.last.flatMap { progress[$0.id] }?.isWatched == true }
        return progress[c.id]?.isWatched == true
    }

    /// Something to resume: a movie, or an episode of the series.
    private func isStarted(_ c: Card) -> Bool {
        if c.kind == .series { return c.allEpisodes.contains { progress[$0.id] != nil } }
        return progress[c.id] != nil
    }

    private func episode(_ id: ContentID) -> (series: Card, episode: Episode)? {
        for s in series {
            if let e = s.allEpisodes.first(where: { $0.id == id }) { return (s, e) }
        }
        return nil
    }

    private func rawChannel(_ id: ContentID) -> Channel? {
        groups.flatMap(\.channels).first { $0.id == id }
    }

    // MARK: - Devices and info

    func createDevice() async throws -> PairingCode {
        try await gate(authenticated: false)
        pairingApproved = false
        pairingCreatedAt = .now
        let alphabet = Array("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")
        let code = String((0..<6).map { _ in alphabet.randomElement()! })
        let ttl: TimeInterval = scenario.pairingExpires ? 6 : 600
        return PairingCode(code: code, expiresAt: .now.addingTimeInterval(ttl),
                           url: URL(string: "https://kanstrimi.crafters.dev/admin/pair/\(code)")!, token: "mock-" + UUID().uuidString.lowercased())
    }

    func pollDevice(code: String) async throws -> PairingStatus {
        try await gate(authenticated: false)
        if scenario.pairingExpires, let created = pairingCreatedAt, Date.now.timeIntervalSince(created) > 6 { return .expired }
        if scenario.pairingApprovalDelay > 0, let created = pairingCreatedAt,
           Date.now.timeIntervalSince(created) > scenario.pairingApprovalDelay { pairingApproved = true }
        guard pairingApproved else { return .pending }
        // A freshly approved device gets a valid token: the "revoked" scenario ends here.
        scenario.unauthorized = false
        return .approved(deviceName: "Salon")
    }

    func deleteDevice(code: String) async throws { try await gate() }
    func registerPush(_ registration: PushRegistration) async throws { try await gate() }
    func unregisterPush() async throws { try await gate() }

    private var currentProfile: Profile {
        let profiles = fixtures.profiles
        var profile = profiles.first { $0.id == profileID } ?? profiles.first { $0.isDefault } ?? profiles[0]
        if let s = settings[profile.id] { profile.settings = s }
        return profile
    }

    func info() async throws -> ServerInfo {
        try await gate()
        let profile = currentProfile
        return ServerInfo(serverVersion: "0.9.3 (maquette)", counts: CatalogCounts(movies: 35_219, series: 22_174, channels: 722),
                          lastImport: Calendar.current.date(bySettingHour: 4, minute: 10, second: 0, of: .now), tmdbRate: 0.97,
                          catalogLanguages: [.vf, .vostfr, .vo], profile: profile)
    }
    func profiles() async throws -> [Profile] {
        try await gate()
        return fixtures.profiles.map { p in
            var p = p
            if let s = settings[p.id] { p.settings = s }
            return p
        }
    }
    func updateSettings(_ patch: ProfileSettingsPatch) async throws -> Profile {
        try await gate()
        var s = currentProfile.settings
        if let q = patch.maxQuality { s.maxQuality = q }
        if let a = patch.autoPlayNext { s.autoPlayNext = a }
        if let r = patch.rememberVariants { s.rememberVariants = r }
        if let f = patch.switchVariantOnFailure { s.switchVariantOnFailure = f }
        settings[currentProfile.id] = s
        return currentProfile
    }

    /// The title a choice is kept under: the series for an episode.
    private func rememberID(_ id: ContentID) -> ContentID { id.seriesID ?? id }
    private func served(_ id: ContentID) -> RememberedVariant? { currentProfile.settings.rememberVariants ? remembered[rememberID(id)] : nil }

    func rememberVariant(id: ContentID, _ variantID: String) async throws {
        try await gate()
        // One of the title's own (a series': picked on its sheet), or one of the episode playing.
        let own = (try? await detail(id: rememberID(id)).variants) ?? []
        let variants = try await own + playback(id: id).variants
        guard let v = variants.first(where: { $0.id == variantID }) else { throw CatalogError.server("Variante inconnue pour ce titre") }
        if currentProfile.settings.rememberVariants { remembered[rememberID(id)] = RememberedVariant(v) }
    }
    func forgetVariant(id: ContentID) async throws {
        try await gate()
        remembered.removeValue(forKey: rememberID(id))
    }

    /// The demo plays alone: every provider is free. Tests: what each player asked and let go, and the answer (`connectAnswer`).
    private(set) var connects: [(session: String, id: ContentID, variants: [String])] = []
    private(set) var disconnects: [String] = []
    var connectAnswer: ([String]) throws -> Connection = { Connection(variant: $0[0], notice: nil) }
    func connect(session: String, id: ContentID, variants: [String]) async throws -> Connection {
        connects.append((session, id, variants))
        try await gate()
        return try connectAnswer(variants)
    }
    func disconnect(session: String) async throws {
        disconnects.append(session)
        try await gate()
    }

    // MARK: - Home

    func home() async throws -> HomeScreen {
        try await gate()
        let recentMovies = movies.filter(\.isMatched).sorted { ($0.addedAt ?? .distantPast) > ($1.addedAt ?? .distantPast) }
        let recentSeries = series.sorted { ($0.addedAt ?? .distantPast) > ($1.addedAt ?? .distantPast) }
        var resume: [Card] = []
        for (id, p) in progress where p.isResumable {
            if let m = movies.first(where: { $0.id == id }) { resume.append(card(for: m)) }
            else if let (s, e) = episode(id) { resume.append(resumeCard(series: s, episode: e)) }
        }
        // The fixtures have no watch timestamp: the furthest along comes first.
        resume.sort { ($0.progress?.fraction ?? 0) > ($1.progress?.fraction ?? 0) }
        var rows: [HomeRow] = []
        if !resume.isEmpty { rows.append(HomeRow(id: "resume", kind: .resume, title: "Reprendre", cards: resume.map(Self.item))) }
        let watched = mostWatched.map { ContentItem(id: $0.id, kind: .live, title: $0.name, poster: $0.logo) }
        rows.append(HomeRow(id: "most-watched-channels", kind: .mostWatchedChannels, title: "Chaînes les plus regardées", cards: watched))
        let recommended = movies.filter { $0.isMatched && !isStarted($0) && !favorites.contains($0.id) }
            .sorted { ($0.rating ?? 0) > ($1.rating ?? 0) }.prefix(6) + series.filter { !isStarted($0) }.prefix(4)
        rows.append(HomeRow(id: "recent-movies", kind: .recentMovies, title: "Nouveautés", cards: recentMovies.prefix(12).map { item(for: $0) }))
        rows.append(HomeRow(id: "recent-series", kind: .recentSeries, title: "Derniers épisodes", cards: recentSeries.prefix(12).map { item(for: $0) }))
        let favs = allCards.filter { favorites.contains($0.id) }.map { item(for: $0) }
        if !favs.isEmpty { rows.append(HomeRow(id: "favorites", kind: .favorites, title: "Ma liste", cards: favs)) }
        rows.append(HomeRow(id: "recommended", kind: .recommended, title: "Recommandé pour vous", cards: recommended.map { item(for: $0) }))
        // The carousel as the server composes it: an awaited movie that arrived, a new episode, the week's top.
        let slides = recentMovies.filter { $0.backdrop != nil }.prefix(4)
        var heroes = slides.enumerated().map { i, m in
            let p = progress[m.id]?.isResumable == true ? progress[m.id] : nil
            return HomeHero(item: heroItem(m, episode: nil, runtime: m.runtime), tagline: i == 0 ? "FILM · ENFIN DISPONIBLE" : "FILM · N° \(i) CETTE SEMAINE",
                            overview: m.overview, runtime: m.runtime, certification: m.certification, variants: m.variants, playID: m.id, episode: nil,
                            isFavorite: favorites.contains(m.id),
                            playLabel: Self.playLabel(p), resumeAt: p?.position, duration: p?.duration ?? m.runtime.map { TimeInterval($0 * 60) },
                            remembered: served(m.id))
        }
        if let s = recentSeries.first(where: { $0.backdrop != nil }), let e = s.allEpisodes.last {
            heroes.insert(HomeHero(item: heroItem(s, episode: e, runtime: e.runtime), tagline: "SÉRIE · NOUVEL ÉPISODE · \(e.ref.shortCode)",
                                   overview: e.overview ?? s.overview, runtime: e.runtime, certification: s.certification, variants: e.variants,
                                   playID: e.id, episode: e.ref, isFavorite: favorites.contains(s.id), playLabel: Self.playLabel(nil, series: e.ref), duration: e.runtime.map { TimeInterval($0 * 60) },
                                   remembered: served(s.id)),
                          at: min(1, heroes.count))
        }
        return HomeScreen(heroes: heroes, rows: rows, generatedAt: .now)
    }

    // MARK: - Movies and series

    func rows(kind: ContentKind) async throws -> [CatalogRow] {
        try await gate()
        let pool = (kind == .series ? series : movies).map { card(for: $0) }
        let recent = pool.sorted { ($0.addedAt ?? .distantPast) > ($1.addedAt ?? .distantPast) }
        var rows = [CatalogRow(id: "recent", name: kind == .series ? "Derniers épisodes" : "Nouveautés", total: recent.count,
                               cards: recent.prefix(Self.rowSize).map(Self.item))]
        var byGenre: [String: [Card]] = [:]
        for c in pool { for g in c.genres { byGenre[g, default: []].append(c) } }
        for (genre, cards) in byGenre.sorted(by: { $0.value.count != $1.value.count ? $0.value.count > $1.value.count : $0.key < $1.key }) {
            rows.append(CatalogRow(id: genre.lowercased(), name: genre, total: cards.count, cards: cards.prefix(Self.rowSize).map(Self.item)))
        }
        return rows
    }

    func list(_ query: ListQuery) async throws -> Page<ContentItem> {
        try await gate()
        let offset = Int(query.cursor ?? "0") ?? 0
        if scenario.failingSecondPage, offset > 0 { throw CatalogError.server("Le fournisseur n'a pas répondu (page \(offset / Self.pageSize + 1))") }
        let all = filtered(query)
        let slice = Array(all.dropFirst(offset).prefix(Self.pageSize))
        let next = offset + slice.count < all.count ? String(offset + slice.count) : nil
        return Page(items: slice.map(Self.item), nextCursor: next)
    }

    private func filtered(_ query: ListQuery) -> [Card] {
        var cards = (query.kind == .series ? series : movies).map { card(for: $0) }
        if let s = query.studio { cards = cards.filter { studioFixtures.first { $0.id == s }?.movies.contains($0.id) ?? false } }
        if let g = query.genre, g != "recent" { cards = cards.filter { $0.genres.contains { $0.lowercased() == g } } }
        if let l = query.language { cards = cards.filter { $0.languages.contains(l) } }
        if let q = query.minQuality { cards = cards.filter { ($0.maxQuality ?? .sd) >= q } }
        if let dr = query.dynamicRange { cards = cards.filter { ($0.dynamicRange ?? .sdr) >= dr } }
        if query.vfAvailable { cards = cards.filter { $0.languages.contains(.vf) } }
        switch query.sort {
        case .release, .year: cards.sort { ($0.year ?? 0) > ($1.year ?? 0) }
        case .recent, .latestEpisodes: cards.sort { ($0.addedAt ?? .distantPast) > ($1.addedAt ?? .distantPast) }
        case .title: cards.sort { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        case .rating: cards.sort { ($0.rating ?? 0) > ($1.rating ?? 0) }
        }
        return cards
    }

    /// Tests only: how many times a sheet was asked for.
    private(set) var detailCalls = 0

    func detail(id: ContentID) async throws -> Card {
        detailCalls += 1
        try await gate()
        if scenario.failingDetail { throw CatalogError.server("Le fournisseur n'a pas répondu.") }
        if let d = allCards.first(where: { $0.id == id }) {
            var card = merged(d)
            card.remembered = served(id)
            return card
        }
        throw CatalogError.notFound
    }

    func studios(kind: ContentKind) async throws -> [Studio] {
        try await gate()
        guard kind == .movie else { return [] }
        return studioFixtures.map { f in
            let latest = movies.filter { f.movies.contains($0.id) && $0.backdrop != nil }.max { ($0.year ?? 0) < ($1.year ?? 0) }
            return Studio(id: f.id, name: f.name, logo: f.logo, count: f.movies.count, backdrop: latest?.backdrop)
        }
    }

    func sagas(cursor: String?) async throws -> Page<ContentItem> {
        try await gate()
        return Page(items: sagaFixtures.map(\.item), nextCursor: nil, total: sagaFixtures.count)
    }

    func saga(id: String) async throws -> SagaSheet {
        try await gate()
        guard let f = sagaFixtures.first(where: { $0.id == id }) else { throw CatalogError.notFound }
        let cards = movies.filter { f.movies.contains($0.id) }.sorted { ($0.year ?? 0) > ($1.year ?? 0) }.map { item(for: $0) }  // latest first, like the server
        return SagaSheet(id: f.id, name: f.name, count: cards.count, poster: f.poster, backdrop: f.backdrop, heading: "SAGA",
                         facts: cards.count > 1 ? "\(cards.count) films" : "\(cards.count) film", movies: cards)
    }

    func person(id: String) async throws -> PersonSheet {
        try await gate()
        let titles = (movies + series).filter { $0.cast.contains { $0.id == id } }.sorted { ($0.year ?? 0) > ($1.year ?? 0) }  // latest first, like the server
        guard let me = titles.first?.cast.first(where: { $0.id == id }) else { throw CatalogError.notFound }
        let items = titles.map { item(for: $0) }
        return PersonSheet(id: id, name: me.name, photo: me.photo, facts: items.count > 1 ? "\(items.count) titres" : "\(items.count) titre", movies: items.filter { $0.kind == .movie }, series: items.filter { $0.kind == .series })
    }

    // MARK: - Live

    func channels() async throws -> [ChannelGroup] {
        try await gate()
        let ranks = Dictionary(mostWatched.enumerated().map { ($1.id, $0 + 1) }, uniquingKeysWith: { a, _ in a })
        return groups.map { g in
            ChannelGroup(id: g.id, name: g.name, section: g.section, theme: g.theme, channels: g.channels.map { c in
                var c = withFavorite(c)
                c.watchedRank = ranks[c.id]
                c.remembered = served(c.id)
                return c
            })
        }
    }

    /// The demo has no watch time: the first channels of the list stand for the most watched.
    private var mostWatched: [Channel] { Array(groups.flatMap(\.channels).prefix(6)) }

    func channel(id: ContentID) async throws -> Channel {
        channelsAsked.append(id)
        try await gate()
        guard let c = rawChannel(id) else { throw CatalogError.notFound }
        let day = scenario.emptyEPG || c.hasEPG == false ? [] : schedule(for: c)
        let (now, next) = (day.first, day.dropFirst().first)
        return Channel(id: c.id, name: c.name, number: c.number, logo: c.logo, maxQuality: c.maxQuality, hasEPG: c.hasEPG,
                       isFavorite: favorites.contains(c.id) || c.isFavorite == true, variants: c.variants, now: now, next: next,
                       remembered: served(c.id))
    }

    private func withFavorite(_ c: Channel) -> Channel {
        var c = c
        c.isFavorite = favorites.contains(c.id) || c.isFavorite == true
        return c
    }

    func programmes(channel id: ContentID, variant: String?) async throws -> [Programme] {
        try await gate()
        guard let c = rawChannel(id) else { throw CatalogError.notFound }
        return scenario.emptyEPG || c.hasEPG == false ? [] : schedule(for: c)
    }

    /// Deterministic schedule: slots of 45 to 120 minutes anchored on the hour, seeded by the channel,
    /// from the one on air until the next 6:00 (the end of the broadcast day, as the server cuts it).
    private func schedule(for c: Channel) -> [Programme] {
        let group = groups.first { $0.channels.contains { $0.id == c.id } }
        guard let titles = group.flatMap({ epgTitles[$0.name] }), !titles.isEmpty else { return [] }
        let seed = c.name.unicodeScalars.reduce(0) { $0 + Int($1.value) }
        let slot = TimeInterval([45, 60, 90, 120][seed % 4] * 60)
        let anchor = Calendar.current.startOfDay(for: .now)
        let first = Int(Date.now.timeIntervalSince(anchor) / slot)
        var sixAM = Calendar.current.date(bySettingHour: 6, minute: 0, second: 0, of: .now)!
        if sixAM <= .now { sixAM = Calendar.current.date(byAdding: .day, value: 1, to: sixAM)! }
        return Array((first...).lazy.map { index in
            let start = anchor.addingTimeInterval(TimeInterval(index) * slot)
            return Programme(title: titles[(index + seed) % titles.count], start: start, end: start.addingTimeInterval(slot),
                             overview: index == first ? "Programme de démonstration généré par le client mock." : nil)
        }
        .prefix { $0.start < sixAM })
    }

    // MARK: - Playback

    func playback(id: ContentID) async throws -> Playback {
        playbacksAsked.append(id)
        try await gate()
        if let m = movies.first(where: { $0.id == id }) {
            let p = progress[id]
            return Playback(variants: m.variants, resumeAt: p?.isResumable == true ? p?.position : nil,
                            duration: p?.duration ?? m.runtime.map { TimeInterval($0 * 60) }, next: nil, cast: m.cast, remembered: served(id))
        }
        if let (s, e) = episode(id) {
            let eps = s.allEpisodes
            let idx = eps.firstIndex(of: e)!
            let nextEp = idx + 1 < eps.count ? eps[idx + 1] : nil
            let p = progress[id]
            var playback = Playback(variants: e.variants, resumeAt: p?.isResumable == true ? p?.position : nil,
                                    duration: p?.duration ?? e.runtime.map { TimeInterval($0 * 60) },
                                    next: nextEp.map { n in NextEpisode(id: n.id, title: n.title, season: n.season, number: n.number, runtime: n.runtime,
                                                                        languages: n.languages, maxQuality: n.variants.maxQuality,
                                                                        dynamicRange: n.variants.maxDynamicRange, still: n.still,
                                                                        item: Self.nextEpisodeItem(n, series: s), heading: "ÉPISODE SUIVANT") },
                                    cast: s.cast)
            // Named, as the server does: « Reprendre » plays an episode from its id alone.
            playback.episode = PlaybackEpisode(id: e.id, season: e.season, number: e.number, title: e.title)
            playback.remembered = served(id)
            return playback
        }
        // A series plays the episode it resumes on, as the server does.
        if let s = series.first(where: { $0.id == id }) {
            let eps = s.allEpisodes
            guard let e = eps.first(where: { progress[$0.id]?.isResumable == true }) ?? eps.first(where: { progress[$0.id] == nil }) ?? eps.first
            else { throw CatalogError.notFound }
            var p = try await playback(id: e.id)
            p.episode = PlaybackEpisode(id: e.id, season: e.season, number: e.number, title: e.title)
            return p
        }
        if let c = rawChannel(id) {
            return Playback(variants: c.variants, resumeAt: nil, duration: nil, next: nil, remembered: served(id))
        }
        throw CatalogError.notFound
    }

    func suggestions(id: ContentID) async throws -> Suggestions {
        try await gate()
        guard let d = allCards.first(where: { $0.id == id }) ?? episode(id)?.series else { throw CatalogError.notFound }
        let related = related(to: d)
        var next: Suggestion?
        if d.kind == .movie {
            if let saga = sagaFixtures.first(where: { $0.movies.contains(d.id) }),
               let after = saga.movies.drop(while: { $0 != d.id }).dropFirst().compactMap({ id in movies.first { $0.id == id } }).first(where: { !isStarted($0) }) {
                next = Suggestion(item: Self.upNextItem(merged(after)), reason: .saga, heading: "À SUIVRE · SUITE DE LA SAGA")
            } else if let first = related.first(where: { !isStarted($0) }) {
                next = Suggestion(item: Self.upNextItem(merged(first)), reason: .recommended, heading: first.kind == .series ? "À SUIVRE · NOUVELLE SÉRIE" : "À SUIVRE")
            }
        } else if d.allEpisodes.last?.id == id, let first = related.first(where: { !isStarted($0) }) {
            next = Suggestion(item: Self.upNextItem(merged(first)), reason: .recommended, heading: first.kind == .series ? "À SUIVRE · NOUVELLE SÉRIE" : "À SUIVRE")
        }
        return Suggestions(related: related.prefix(5).map { Self.relatedItem(merged($0)) }, next: next)
    }

    /// Tests only: what the server answers for the file opened (the demo has no file), and what it was sent.
    var markersAnswer = PlaybackMarkers(skips: [], credits: nil)
    private(set) var markersAsked: [FileFacts] = []
    /// Tests only: the pictures reported, each with the variant it was read in.
    private(set) var measures: [(variantID: String, picture: PictureSize)] = []
    /// Tests only: what a measure is answered, and the playbacks asked.
    var measureAnswer = MeasureResult(quality: .hd, changed: false)
    private(set) var playbacksAsked: [ContentID] = []
    private(set) var channelsAsked: [ContentID] = []
    /// Tests only: what was reported as watched.
    func reported(_ id: ContentID) -> Progress? { progress[id] }

    func reportMeasure(id: ContentID, variantID: String, picture: PictureSize) async throws -> MeasureResult {
        measures.append((variantID, picture))
        try await gate()
        return measureAnswer
    }

    func markers(id: ContentID, file: FileFacts) async throws -> PlaybackMarkers {
        markersAsked.append(file)
        try await gate()
        return markersAnswer
    }

    func report(_ report: ProgressReport) async throws {
        try await gate()
        progress[report.contentID] = Progress(position: report.position, duration: report.duration,
                                              finished: report.duration > 0 && report.position / report.duration >= 0.9)
    }

    func reportWatchTime(id: ContentID, seconds: Int) async throws {
        try await gate()
    }

    // MARK: - Search and favourites

    func search(_ query: String) async throws -> SearchResults {
        try await gate()
        let q = query.trimmingCharacters(in: .whitespaces).folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current)
        if q.isEmpty || scenario.emptySearch { return SearchResults(query: query, items: []) }
        func matches(_ d: Card) -> Bool {
            let hay = ([d.title, d.director ?? ""] + d.cast.map(\.name)).joined(separator: " ")
                .folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current)
            return hay.contains(q)
        }
        let m = movies.filter(matches).map { card(for: $0) }
        let s = series.filter(matches).map { card(for: $0) }
        let l = groups.flatMap { g in g.channels.filter {
            $0.name.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current).contains(q)
        }.map { c in
            Card(id: c.id, kind: .live, title: c.name, poster: c.logo, maxQuality: c.maxQuality, languages: c.variants.languages, genres: [g.name])
        } }
        // Ranking is an approximation (the server's is richer): titles starting with the query first, then the best
        // rated, every kind together; a series says so, a channel gives its group.
        let ranked = (m + s + l).enumerated().sorted { x, y in
            let tx = x.element.title.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current).hasPrefix(q)
            let ty = y.element.title.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: .current).hasPrefix(q)
            if tx != ty { return tx }
            if (x.element.rating ?? 0) != (y.element.rating ?? 0) { return (x.element.rating ?? 0) > (y.element.rating ?? 0) }
            return x.offset < y.offset
        }.map(\.element)
        let items = ranked.prefix(40).map { c -> ContentItem in
            if c.kind == .live {
                return ContentItem(id: c.id, kind: .live, title: c.title, poster: c.poster, facts: c.genres.first,
                                   quality: c.qualityBadge, badges: [c.qualityBadge].compactMap { $0 })
            }
            let i = Self.item(c)
            guard c.kind == .series else { return i }
            return ContentItem(id: i.id, kind: i.kind, title: i.title, logo: i.logo, poster: i.poster, picture: i.picture,
                               facts: ["Série", i.facts].compactMap { $0 }.joined(separator: " · "), quality: i.quality, badges: i.badges, hint: i.hint,
                               progress: i.progress, watched: i.watched, caption: i.caption)
        }
        return SearchResults(query: query, items: Array(items))
    }

    func removeFromResume(id: ContentID) async throws {
        try await gate()
        progress[id] = nil
    }

    /// Like the server: « vu » = the position at the end, « non vu » = no progress at all.
    func setWatched(id: ContentID, _ watched: Bool, season: Int?) async throws {
        try await gate()
        let ids = series.first { $0.id == id }.map { s in
            (s.seasons ?? []).filter { season == nil || $0.number == season }.flatMap(\.episodes).map(\.id)
        } ?? [id]
        for id in ids {
            let d = max(1, progress[id]?.duration ?? 1)
            progress[id] = watched ? Progress(position: d, duration: d, finished: true) : nil
        }
    }

    func setFavorite(id: ContentID, _ favorite: Bool) async throws {
        try await gate()
        if favorite { favorites.insert(id) } else { favorites.remove(id) }
    }
}

nonisolated extension Array where Element == Variant {
    /// One entry per language × quality × dynamic range, keeping the first occurrence.
    func deduplicatedByLanguageQuality() -> [Variant] {
        var seen = Set<String>()
        return filter { seen.insert("\($0.language.rawValue)/\($0.quality.rawValue)/\($0.dynamicRange?.rawValue ?? "")").inserted }
    }
}

/// `Fixtures/sagas.json`: a saga and the fixture movies it groups.
private nonisolated struct SagaFixture: Decodable {
    let id: String
    let name: String
    let poster: URL?
    let backdrop: URL?
    let movies: [ContentID]

    var ref: SagaRef { SagaRef(id: id, name: name, count: movies.count, label: "\(name) · \(movies.count > 1 ? "\(movies.count) films" : "\(movies.count) film")") }
    /// A saga in a list, written as the server writes it.
    var item: ContentItem {
        ContentItem(id: ContentID(id), kind: .saga, title: name, poster: poster, picture: backdrop,
                    facts: movies.count > 1 ? "\(movies.count) films" : "\(movies.count) film")
    }
}

/// `Fixtures/studios.json`: a studio hub and the fixture movies it holds.
private nonisolated struct StudioFixture: Decodable {
    let id: String
    let name: String
    let logo: URL?
    let movies: [ContentID]
}

/// The server derives `resumable`; the demo does the same (5 % up to « Vu ») when it writes a progress.
private nonisolated extension Progress {
    init(position: TimeInterval, duration: TimeInterval, finished: Bool) {
        self.init(position: position, duration: duration, finished: finished,
                  resumable: !finished && duration > 0 && position / duration >= 0.05)
    }
}
