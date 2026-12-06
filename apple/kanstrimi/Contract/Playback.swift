import Foundation

/// Pointer to the next episode, season change included. The app asks its own playback.
nonisolated struct NextEpisode: Codable, Hashable, Sendable {
    let id: ContentID
    let title: String?
    let season: Int
    let number: Int
    let runtime: Int?
    let languages: [Language]
    let maxQuality: Quality?
    let dynamicRange: DynamicRange?
    let still: URL?
    /// What « À suivre » draws: the still, « Vincenzo · S1 · É3 · 1 h 20 », the badges, the overview.
    let item: ContentItem
    /// « ÉPISODE SUIVANT »: the player adds the countdown.
    let heading: String

    enum CodingKeys: String, CodingKey {
        case id, title, season, number, runtime, languages, still, item, heading
        case maxQuality = "max_quality"
        case dynamicRange = "dynamic_range"
    }

    init(id: ContentID, title: String?, season: Int, number: Int, runtime: Int?, languages: [Language], maxQuality: Quality?,
         dynamicRange: DynamicRange?, still: URL?, item: ContentItem, heading: String) {
        self.id = id; self.title = title; self.season = season; self.number = number; self.runtime = runtime; self.languages = languages
        self.maxQuality = maxQuality; self.dynamicRange = dynamicRange; self.still = still; self.item = item; self.heading = heading
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(ContentID.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        season = try c.decode(Int.self, forKey: .season)
        number = try c.decode(Int.self, forKey: .number)
        runtime = try c.decodeIfPresent(Int.self, forKey: .runtime)
        languages = try c.decodeIfPresent([Language].self, forKey: .languages) ?? []
        maxQuality = try c.decodeIfPresent(Quality.self, forKey: .maxQuality)
        dynamicRange = try c.decodeIfPresent(DynamicRange.self, forKey: .dynamicRange)
        still = try c.decodeIfPresent(URL.self, forKey: .still)
        item = try c.decodeIfPresent(ContentItem.self, forKey: .item) ?? ContentItem(id: id, kind: .episode, title: title ?? "", picture: still)
        heading = try c.decodeIfPresent(String.self, forKey: .heading) ?? ""
    }
    var ref: EpisodeRef { EpisodeRef(season: season, number: number, title: title) }
}

/// `GET /playback/{id}`: the same shape for a movie, an episode or a channel. Asked for a series, the
/// server plays the episode it resumes on and names it in `episode`.
nonisolated struct Playback: Codable, Hashable, Sendable {
    let variants: [Variant]
    let resumeAt: TimeInterval?
    let duration: TimeInterval?
    let next: NextEpisode?
    /// The player's « Distribution » panel: the movie's cast, or the series'; empty for a channel.
    var cast: [Person] = []
    /// The variant this profile chose for the title (the series' for an episode); nil when none.
    var remembered: RememberedVariant? = nil
    var episode: PlaybackEpisode? = nil

    enum CodingKeys: String, CodingKey {
        case variants, duration, next, cast, episode, remembered
        case resumeAt = "resume_at"
    }
}

/// The episode a series id resolved to.
nonisolated struct PlaybackEpisode: Codable, Hashable, Sendable {
    let id: ContentID
    let season: Int
    let number: Int
    let title: String?
    var ref: EpisodeRef { EpisodeRef(season: season, number: number, title: title) }
}

/// `GET /playback/{id}/suggestions`, asked once playback has started. `related`: the player's « Si vous
/// avez aimé… » panel, five at most, a series playing through its own id. `next`: what follows a movie,
/// or the last known episode of a series, nothing seen or in progress.
nonisolated struct Suggestions: Codable, Hashable, Sendable {
    let related: [ContentItem]
    let next: Suggestion?
}

nonisolated struct Suggestion: Codable, Hashable, Sendable {
    enum Reason: String, Codable, Sendable {
        case saga, recommended
        /// A reason this variant does not know: shown as a plain recommendation.
        case other
        init(from decoder: Decoder) throws {
            self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other
        }
    }
    /// What « À suivre » draws: « 2003 · Action · 2 h 18 », the badges, the overview.
    let item: ContentItem
    let reason: Reason
    /// « À SUIVRE · SUITE DE LA SAGA »: the player adds the countdown.
    let heading: String
}

/// What the player read in the file it opened, in seconds: the body of `POST /playback/{id}/markers`.
nonisolated struct FileFacts: Codable, Hashable, Sendable {
    nonisolated struct Chapter: Codable, Hashable, Sendable {
        let name: String
        let start: TimeInterval
        let end: TimeInterval
    }
    let duration: TimeInterval
    let chapters: [Chapter]
}

/// `POST /playback/{id}/markers`, asked once the file is open: what can be skipped in it and where its end credits
/// are. `skips`: the recap and the intro the server knows, in the order of the file; for each, a button named
/// `label` shows from `start` to `end` and jumps to `end`. `credits`: « À suivre » shows from `at` and counts
/// `countdown` seconds down, the title is then seen; nil when the server does not know.
nonisolated struct PlaybackMarkers: Codable, Hashable, Sendable {
    nonisolated struct Skip: Codable, Hashable, Sendable {
        let start: TimeInterval
        let end: TimeInterval
        let label: String
    }
    nonisolated struct Credits: Codable, Hashable, Sendable {
        let at: TimeInterval
        let countdown: Int
    }
    let skips: [Skip]
    let credits: Credits?
}

/// `PUT /playback/{id}/progress` body.
nonisolated struct ProgressReport: Codable, Hashable, Sendable {
    let contentID: ContentID
    let position: TimeInterval
    let duration: TimeInterval
    let sentAt: Date

    enum CodingKeys: String, CodingKey {
        case position, duration
        case contentID = "content_id"
        case sentAt = "sent_at"
    }
}

/// What the app hands the player: who it is, plus the playback the server gave.
nonisolated struct PlaybackContent: Hashable, Sendable {
    let id: ContentID
    let kind: ContentKind
    let title: String
    /// Series name for an episode, programme for a channel.
    let subtitle: String?
    let episode: EpisodeRef?
    let backdrop: URL?
}

/// The picture the player read in the stream it opened, in pixels: what the server makes the variant's quality of
/// (`POST /playback/{id}/measure`), whatever the provider's name says.
nonisolated struct PictureSize: Hashable, Sendable {
    let width: Int
    let height: Int
}

/// What the server answers a measure: the quality it read in the picture, and `changed` when it is another than the
/// one the variant was served with: the variants held are then out of date, and asked for again.
nonisolated struct MeasureResult: Codable, Hashable, Sendable {
    let quality: Quality
    let changed: Bool
}

/// `PUT /connections/{session}`: the variant the player may open, one of those it sent (the one it wanted, else one it
/// listed after it on a provider nobody plays from), and `notice`, written by the server, when it is not the one wanted.
nonisolated struct Connection: Codable, Hashable, Sendable {
    let variant: String
    let notice: String?
}

nonisolated struct PlaybackContext: Hashable, Sendable {
    let content: PlaybackContent
    let variants: [Variant]
    let resumeAt: TimeInterval?
    let duration: TimeInterval?
    let next: NextEpisode?
    let cast: [Person]
    /// The variant the profile chose for the title (the series' for an episode), as the server served it.
    let remembered: RememberedVariant?

    init(content: PlaybackContent, variants: [Variant], resumeAt: TimeInterval? = nil, duration: TimeInterval? = nil, next: NextEpisode? = nil,
         cast: [Person] = [], remembered: RememberedVariant? = nil) {
        self.content = content; self.variants = variants; self.resumeAt = resumeAt; self.duration = duration; self.next = next; self.cast = cast
        self.remembered = remembered
    }
    init(content: PlaybackContent, playback: Playback) {
        self.init(content: content, variants: playback.variants, resumeAt: playback.resumeAt, duration: playback.duration, next: playback.next,
                  cast: playback.cast, remembered: playback.remembered)
    }

    /// The same playback with its variants as the server now says them, everything else kept.
    func with(variants: [Variant]) -> PlaybackContext {
        PlaybackContext(content: content, variants: variants, resumeAt: resumeAt, duration: duration, next: next, cast: cast, remembered: remembered)
    }

    /// The same title from `position` (nil: from the start), everything else kept.
    func resuming(at position: TimeInterval?) -> PlaybackContext {
        PlaybackContext(content: content, variants: variants, resumeAt: position, duration: duration, next: next, cast: cast, remembered: remembered)
    }

    /// A list item: a movie as itself, a series through the episode `/playback/{series}` resolved.
    init(item: ContentItem, playback: Playback) {
        let content = playback.episode.map {
            PlaybackContent(id: $0.id, kind: .episode, title: $0.title ?? item.title, subtitle: item.title, episode: $0.ref, backdrop: item.picture)
        } ?? PlaybackContent(id: item.id, kind: item.kind.content ?? .movie, title: item.title, subtitle: nil, episode: nil, backdrop: item.picture)
        self.init(content: content, playback: playback)
    }

    /// `tmdb:tv:1396:s01e05` → `tmdb:tv:1396`, for the series language preference.
    var seriesID: ContentID? { content.kind == .episode ? content.id.seriesID : nil }
    /// The title a chosen variant is kept under: the series for an episode, the title itself otherwise.
    var rememberID: ContentID { seriesID ?? content.id }
}
