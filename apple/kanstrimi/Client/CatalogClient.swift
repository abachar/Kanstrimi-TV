import Foundation

nonisolated enum CatalogError: Error, LocalizedError, Equatable {
    /// Network unreachable or timeout.
    case offline
    /// 401: the device token was revoked.
    case unauthorized
    /// 404 `unknown_profile`: the profile this device was on no longer exists; the app picks again.
    case unknownProfile
    case notFound
    /// 409 `busy`: every provider of the variants asked for is playing on another device; the server's message says who.
    case busy(String)
    case server(String)
    case decoding(String)

    var errorDescription: String? {
        switch self {
        case .offline: "Serveur injoignable"
        case .unauthorized: "Cet appareil a été dissocié"
        case .unknownProfile: "Ce profil n'existe plus"
        case .notFound: "Introuvable"
        case .busy(let m): m
        case .server(let m): m
        case .decoding(let m): "Réponse illisible : \(m)"
        }
    }
}

nonisolated enum CatalogSort: String, CaseIterable, Codable, Sendable {
    case release, recent, title, year, rating, latestEpisodes = "latest_episodes"

    var label: String {
        switch self {
        case .release: "Date de sortie"
        case .recent: "Nouveautés"
        case .title: "Titre"
        case .year: "Année"
        case .rating: "Note"
        case .latestEpisodes: "Derniers épisodes"
        }
    }
    static func options(for kind: ContentKind) -> [CatalogSort] {
        kind == .series ? [.release, .latestEpisodes, .title, .year, .rating] : [.release, .recent, .title, .year, .rating]
    }
}

/// Query string of `GET /movies?genre=…` and `GET /series?genre=…` ("Voir tout").
nonisolated struct ListQuery: Hashable, Sendable {
    var kind: ContentKind
    var genre: String?
    var sort: CatalogSort
    var language: Language?
    var minQuality: Quality?
    var dynamicRange: DynamicRange?
    var vfAvailable = false
    /// `company:3`, `network:49`: the titles of one studio hub.
    var studio: String?
    var cursor: String?

    init(kind: ContentKind, genre: String? = nil) {
        self.kind = kind
        self.genre = genre
        self.sort = Self.defaultSort(kind: kind, genre: genre)
    }

    /// The server's order: « Nouveautés » / « Derniers épisodes » by arrival, every other row by release date.
    static func defaultSort(kind: ContentKind, genre: String?) -> CatalogSort {
        guard genre == "recent" else { return .release }
        return kind == .series ? .latestEpisodes : .recent
    }

    var hasFilters: Bool { language != nil || minQuality != nil || dynamicRange != nil || vfAvailable }
    /// The same list without the variant filters, back on its default order.
    var cleared: ListQuery { var q = ListQuery(kind: kind, genre: genre); q.studio = studio; return q }
}

/// `/player`, one method per route: `HTTPCatalogClient` (the server), `MockCatalogClient` (the demo fixtures).
protocol CatalogClient: AnyObject {
    // Devices
    /// `POST /devices`
    func createDevice() async throws -> PairingCode
    /// `GET /devices/{code}`
    func pollDevice(code: String) async throws -> PairingStatus
    /// `DELETE /devices/{code}`
    func deleteDevice(code: String) async throws
    /// `PUT /devices/me/push`: the APNs token of this phone, sent at each launch.
    func registerPush(_ registration: PushRegistration) async throws
    /// `DELETE /devices/me/push`
    func unregisterPush() async throws
    /// `GET /info`
    func info() async throws -> ServerInfo
    /// `GET /profiles`: the household, for the picker.
    func profiles() async throws -> [Profile]
    /// `PUT /profiles/me/settings`: the playback settings of the profile this device is on; answers the profile.
    func updateSettings(_ patch: ProfileSettingsPatch) async throws -> Profile

    // Home
    /// `GET /home`
    func home() async throws -> HomeScreen

    // Movies and series
    /// `GET /movies` · `GET /series`: rows by genre, twenty cards each.
    func rows(kind: ContentKind) async throws -> [CatalogRow]
    /// `GET /movies?genre=&cursor=` · `GET /series?genre=&cursor=`: "Voir tout".
    func list(_ query: ListQuery) async throws -> Page<ContentItem>
    /// `GET /movies/{id}` · `GET /series/{id}`: the full card, seasons and episodes included.
    func detail(id: ContentID) async throws -> Card
    /// `GET /movies/studios` · `GET /series/studios`: the studio hubs holding titles of that kind.
    func studios(kind: ContentKind) async throws -> [Studio]
    /// `GET /movies/sagas?cursor=`: the sagas with two visible movies or more, freshest first.
    func sagas(cursor: String?) async throws -> Page<ContentItem>
    /// `GET /movies/sagas/{id}`: one saga and its movies.
    func saga(id: String) async throws -> SagaSheet
    /// `GET /people/{id}`: an actor and their visible titles.
    func person(id: String) async throws -> PersonSheet

    // Live
    /// `GET /channels`: every category with its channels.
    func channels() async throws -> [ChannelGroup]
    /// `GET /channels/{id}`: one channel with `now` and `next`.
    func channel(id: ContentID) async throws -> Channel
    /// `GET /channels/{id}/programmes`: the programme on air, then the following ones until 6:00.
    /// In the guide of that variant (each quality may have its own), the channel's without one.
    func programmes(channel id: ContentID, variant: String?) async throws -> [Programme]

    // Playback
    /// `GET /playback/{id}`: movie, episode or channel.
    func playback(id: ContentID) async throws -> Playback
    /// « Si vous avez aimé… » and what follows a movie or the last episode of a series.
    func suggestions(id: ContentID) async throws -> Suggestions
    /// `POST /playback/{id}/markers`: the intro and the end credits of the file the player opened.
    func markers(id: ContentID, file: FileFacts) async throws -> PlaybackMarkers
    /// `POST /playback/{id}/measure`: the picture read in the variant playing, which says its real quality.
    func reportMeasure(id: ContentID, variantID: String, picture: PictureSize) async throws -> MeasureResult
    /// `PUT /playback/{id}/progress`
    func report(_ progress: ProgressReport) async throws
    /// `POST /playback/{id}/watch-time`: seconds of a channel played since the last report (« Chaînes les plus regardées »).
    func reportWatchTime(id: ContentID, seconds: Int) async throws
    /// `DELETE /playback/{id}/progress`: out of « Reprendre », the resume point forgotten.
    func removeFromResume(id: ContentID) async throws
    /// `PUT /playback/{id}/watched`: a movie or an episode; on a series id with `season`, that whole season.
    func setWatched(id: ContentID, _ watched: Bool, season: Int?) async throws
    /// `PUT /playback/{id}/variant`: the variant chosen for the title (an episode's: for the whole series).
    func rememberVariant(id: ContentID, _ variantID: String) async throws
    /// `DELETE /playback/{id}/variant`: the title starts on the best variant again.
    func forgetVariant(id: ContentID) async throws
    /// `PUT /connections/{session}`: the provider account a player may open a stream from, `variants` the one wanted
    /// first; sent again every 30 s while it plays. Throws `busy` when every provider listed plays on another device.
    func connect(session: String, id: ContentID, variants: [String]) async throws -> Connection
    /// `DELETE /connections/{session}`: the player stopped, its provider is free.
    func disconnect(session: String) async throws

    // Search and favourites
    /// `GET /search?q=`: films, series and channels at once.
    func search(_ query: String) async throws -> SearchResults
    /// `PUT` / `DELETE /favorites/{id}`
    func setFavorite(id: ContentID, _ favorite: Bool) async throws
}
