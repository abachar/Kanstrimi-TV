import AVFoundation
import AetherEngine
import Combine
import Foundation
import Observation
import OSLog

private let log = Logger(subsystem: "dev.crafters.kanstrimi", category: "player")

/// The one player of the app. Wraps AetherEngine, owns the playback context, the variant in use, the
/// automatic switch to an equivalent one, the failure dialog and the next-episode countdown.
@Observable
final class PlayerService {
    enum Phase: Equatable {
        case idle, opening, buffering, playing, paused, ended
        case failed
    }

    struct Track: Identifiable, Hashable {
        let id: String
        let name: String
        let language: String?
        let isSelected: Bool
    }

    struct Toast: Equatable {
        let text: String
        let detail: String?
    }

    struct Failure: Equatable {
        let attempts: Int
        /// Nothing opened: every provider of the title plays on another device; the server's words, who plays.
        var busy: String? = nil
    }

    // MARK: - Public state

    private(set) var context: PlaybackContext?
    private(set) var variant: Variant?
    private(set) var phase: Phase = .idle
    private(set) var time: TimeInterval = 0
    private(set) var duration: TimeInterval = 0
    private(set) var bufferingProgress: Float = 0
    private(set) var audioTracks: [Track] = []
    private(set) var textTracks: [Track] = []
    private(set) var toast: Toast?
    private(set) var failure: Failure?
    /// Set when the next-episode card is showing; counts down to 0.
    private(set) var nextCountdown: Int?
    /// « Si vous avez aimé… » of the movie or episode playing, asked once it has started (TMDB may take
    /// a few seconds); nil before, and for a channel.
    private(set) var suggestions: Suggestions?
    /// Where the intro and the end credits of the file playing are, as the server answered what the engine read in
    /// it; nil until then, and for a channel.
    private(set) var markers: PlaybackMarkers?
    /// The second of black between a title and what follows it.
    private(set) var isChangingTitle = false
    /// The sheet of the title playing (its series for an episode), shared by the Infos and Épisodes panels.
    private(set) var titleCard: Card?
    private(set) var titleCardFailed = false
    private var titleCardID: ContentID?

    /// What the « À suivre » card offers: the next episode, else the title the server suggests.
    enum UpNext: Hashable { case episode(NextEpisode), title(Suggestion) }
    var upNext: UpNext? {
        if let next = context?.next { return .episode(next) }
        return suggestions?.next.map { .title($0) }
    }
    #if DEBUG
    /// Previews and debug states: a fake picture stands in for the video, so the overlays' transparency shows.
    private(set) var debugFrame = false
    #endif
    private(set) var nextContext: PlaybackContext?
    /// Live: the ordered channel list to zap through, and the current one.
    private(set) var channels: [Channel] = []
    private(set) var channel: Channel?
    /// The playing channel as `GET /channels/{id}` gives it: its guide, and each quality's own.
    private var channelDetail: Channel?
    private(set) var epg: Channel.Guide = .empty
    /// Fast forward / rewind while a direction is held: where the seek lands on release, and the
    /// signed rate (seconds of film per second of hold) shown next to the time.
    private(set) var scanTarget: TimeInterval?
    private(set) var scanRate: Double = 0
    var isPresented: Bool { context != nil }
    /// True while playback goes on with the player screen hidden (Picture-in-Picture on iOS).
    var isMinimized = false
    var isLive: Bool { context?.content.kind == .live }

    // MARK: - Dependencies

    private let client: CatalogClient
    private let preferences: Preferences
    private let failedVariants: FailedVariantsStore
    private let reporter: PlaybackReporter
    /// The engine and its surface, shared with the Direct preview's way of playing. Kept by the service: the surface
    /// outlives the player screen, which hides while Picture-in-Picture runs.
    private let core: PlayerCore
    /// The engine for the views that draw from it (subtitles, stream facts, Picture-in-Picture).
    var engine: AetherEngine { core.engine }
    /// What plays, as the service drives it: the core in the app, a fake in the tests.
    private let playback: any PlaybackEngine
    var videoView: AetherPlayerView { core.videoView }
    let pictureInPicture = PictureInPicture()
    /// Apple TV: the channel that played before another started, kept in a small window over the video.
    let vignette: Vignette
    /// Apple TV: the channel playing when the player was minimized, which the vignette takes once another one starts.
    private var minimizedChannel: (channel: Channel?, channels: [Channel])?
    private let nowPlaying = NowPlaying()
    /// One stream at a time per provider account, across the home's devices: the big video asks the server first.
    private let gate: any ConnectionGate
    /// The Direct preview's own hold, the same way (`LivePreview`).
    let previewGate: any ConnectionGate
    private let capabilities: VariantChooser.Capabilities
    private let patience: Patience
    @ObservationIgnored private var cancellables = Set<AnyCancellable>()

    private var startAttempts = 0
    private var startDeadline: Task<Void, Never>?
    /// True once the stream shows images: the start deadline hands over to the freeze watchdog.
    private var isStarted = false
    /// Live: since when the channel has been counted for « Chaînes les plus regardées », from its first image.
    private var liveWatchedFrom: Date?
    /// True once the session has been `.playing`: before that, rebuffering and seeking still read as opening.
    private var hasPlayed = false
    /// Last seek: the image stands still while the engine fetches the new position, not a freeze.
    private var lastSeek: Date?
    /// Seeks issued and not yet landed: the clock's ticks would show the old position meanwhile.
    private var pendingSeeks = 0
    /// Bumped at each start: a seek of the previous file landing late must not count against this one.
    private var seekGeneration = 0
    /// A restart under way (the next turn, or fresh links asked for by « Réessayer »); failures meanwhile are the same one.
    private var restartTask: Task<Void, Never>?
    /// Between a start and the server's answer: the engine still plays what was open before, its events are not this one's.
    private var awaitingConnection = false
    /// Live: restarts asked by the source itself on the chosen channel, and when the last one ran.
    private var liveResets = 0
    private var lastLiveReset: Date?
    private var deferredReset: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    private var scanTask: Task<Void, Never>?
    private var progressTicker: Task<Void, Never>?
    private var toastTask: Task<Void, Never>?
    private var countdownTask: Task<Void, Never>?
    private var suggestionsTask: Task<Void, Never>?
    private var markersTask: Task<Void, Never>?
    /// The markers of the file open were asked for: once per opening.
    private var markersAsked = false
    /// The picture of the stream open was reported: once per opening.
    private var measureSent = false
    private var nextTriggered = false
    /// Bumped once the final report of a playback has reached the server (or the offline queue):
    /// the screens that show progress (home, sheet) reload on it.
    private(set) var progressRevision = 0
    /// Called after every state, time or seek change: what mirrors playback elsewhere (PiP) listens here.
    var onPlaybackChanged: (() -> Void)?

    /// How long the player waits before it calls a start failed, and how long a stream must play before its failed
    /// attempts are forgotten; the tests shorten them.
    nonisolated struct Patience: Sendable {
        /// No picture after this long: the stream does not open.
        var start: Duration = .seconds(10)
        /// Films and episodes: a picture shows and the engine still fills its buffer, this long in all.
        var slowStart: Duration = .seconds(45)
        /// Seconds played since the opening before the attempts are counted from zero again.
        var healthy: TimeInterval = 30
    }
    static let progressInterval: Duration = .seconds(30)
    /// Without the start of the end credits, the « À suivre » card counts down the last seconds of the file; a second
    /// of black then marks the change.
    static let nextCountdownSeconds = 15
    static let nextBlack: Duration = .seconds(1)
    /// The countdown at 0 without the engine's end: past this, what follows starts anyway.
    static let endWait: Duration = .seconds(2)
    static let suggestionsDelay: Duration = .seconds(3)
    /// Live: no new picture for this long means the source froze.
    static let freezeTimeout: TimeInterval = 4
    /// Films and episodes: longer, a seek in a remote MKV can hold the image for a few seconds.
    static let vodFreezeTimeout: TimeInterval = 15
    /// Live: at most this many source restarts per chosen channel, at least `liveResetGap` apart.
    static let maxLiveResets = 3
    static let liveResetGap: TimeInterval = 5
    /// Films and episodes: a stop further than this from the end is a cut, not the end of the file.
    static let endMargin: TimeInterval = 60
    /// Fast forward / rewind speeds, one more level every 2 s of hold.
    static let scanRates: [TimeInterval] = [10, 30, 60, 120, 300]

    init(client: CatalogClient, preferences: Preferences, failedVariants: FailedVariantsStore, progressQueue: ProgressQueue,
         capabilities: VariantChooser.Capabilities = .current, patience: Patience = Patience(), playback: (any PlaybackEngine)? = nil,
         vignette: Vignette? = nil, connections: (() -> any ConnectionGate)? = nil) {
        let core = PlayerCore(ownsAudioSession: true)
        let makeGate = connections ?? { ProviderLease(client: client) }
        self.gate = makeGate()
        self.previewGate = makeGate()
        self.vignette = vignette ?? Vignette()
        if self.vignette.gate == nil { self.vignette.gate = makeGate() }
        self.core = core
        self.playback = playback ?? core
        self.client = client
        self.preferences = preferences
        self.failedVariants = failedVariants
        self.reporter = PlaybackReporter(client: client, queue: progressQueue)
        self.capabilities = capabilities
        self.patience = patience
        observeEngine()
        // The vignette stopped while heard: the big video's sound comes back.
        self.vignette.onSilenced = { [weak self] in self?.playback.setVolume(1) }
    }

    /// The profile's playback settings, as the server last said them.
    var settings: ProfileSettings { preferences.profileSettings }

    var chooser: VariantChooser {
        VariantChooser(languageOrder: [], maxQuality: settings.maxQuality, capabilities: capabilities,
                       isFailed: { [failedVariants] in failedVariants.isFailed($0) })
    }

    /// The variants chosen on this device since launch, by the title they are kept under (a series for its episodes),
    /// ahead of what the server served: a choice applies at once, before the lists are fetched again. nil = forgotten.
    private(set) var chosenVariants: [ContentID: RememberedVariant?] = [:]

    /// The variant the profile chose for a title: the one chosen here since launch, else the server's.
    func remembered(_ served: RememberedVariant?, for id: ContentID) -> RememberedVariant? {
        if let local = chosenVariants[id] { return local }
        return served
    }

    /// The variant a title or a channel starts in (`VariantChooser.choose`): « TF1 » switched to FHD reopens,
    /// previews and shows its guide in FHD. `remembered`: what the server served for the title.
    func startChoice(_ id: ContentID, variants: [Variant], remembered: RememberedVariant?) -> VariantChooser.Choice? {
        chooser.choose(from: variants, remembered: self.remembered(remembered, for: id))
    }

    /// Keeps `variant` for the title (the series for an episode), here and on the server; nothing when the setting is off.
    func remember(_ variant: Variant, for id: ContentID) {
        guard settings.rememberVariants else { return }
        chosenVariants[id] = RememberedVariant(variant)
        Task { [client] in try? await client.rememberVariant(id: id, variant.id) }
    }

    /// The title starts on the best variant again, here and on the server.
    func forgetVariant(for id: ContentID) {
        chosenVariants[id] = .some(nil)
        Task { [client] in try? await client.forgetVariant(id: id) }
    }

    // MARK: - Entry points

    /// Chooses the variant with the engine and starts. Called by every "Lecture".
    func play(_ context: PlaybackContext) {
        guard let choice = startChoice(context.rememberID, variants: variantsBesideVignette(context), remembered: context.remembered) else { return }
        start(context, variant: choice.variant, at: context.resumeAt)
    }

    /// Plays what a panel asked for once it is loaded; false when it was not played: nothing came back, or the
    /// player was left or changed title meanwhile (a late answer must not reopen it).
    func playPicked(_ load: () async -> PlaybackContext?) async -> Bool {
        let before = context?.content.id
        let picked = await load()
        guard let picked, before != nil, context?.content.id == before else { return false }
        play(picked)
        return true
    }

    /// Asks for the sheet of the title playing, unless it is already there or on its way; a failure may be retried.
    func loadTitleCard() async {
        guard let c = context, !isLive else { return }
        let id = c.seriesID ?? c.content.id
        guard titleCardID != id else { return }
        titleCardID = id
        titleCard = nil; titleCardFailed = false
        let card = try? await client.detail(id: id)
        guard titleCardID == id else { return }
        if let card { titleCard = card } else { titleCardFailed = true; titleCardID = nil }
    }

    /// Plays an explicit variant (picker, panel). Keeps the position when already playing the same content.
    func play(_ context: PlaybackContext, variant: Variant) {
        // A choice made by hand: its attempts are its own.
        startAttempts = 0
        let samePlayback = self.context?.content.id == context.content.id && phase != .idle
        let at = samePlayback ? time : context.resumeAt
        start(context, variant: variant, at: at)
    }

    /// Live: play a channel out of an ordered list.
    func play(channel: Channel, in list: [Channel]) {
        tune(to: channel, in: list)
        let ctx = PlaybackContext(content: PlaybackContent(id: channel.id, kind: .live, title: channel.name, subtitle: nil, episode: nil, backdrop: nil),
                                  variants: channel.variants, remembered: channel.remembered)
        play(ctx)
    }

    /// Live: the channel about to play and its list, its guide asked for.
    private func tune(to channel: Channel, in list: [Channel]) {
        channels = list
        self.channel = channel
        channelDetail = nil
        epg = .empty
        liveResets = 0
        Task { [weak self] in
            guard let self else { return }
            let full = try? await client.channel(id: channel.id)
            if self.channel?.id == channel.id {
                channelDetail = full
                showGuide()
            }
        }
    }

    func zap(offset: Int) {
        guard isLive, let channel, let idx = channels.firstIndex(of: channel), !channels.isEmpty else { return }
        let next = channels[(idx + offset + channels.count) % channels.count]
        play(channel: next, in: channels)
    }

    func stop() {
        sendProgress(final: true)
        cancelTimers()
        restartTask?.cancel(); restartTask = nil
        awaitingConnection = false
        playback.stop()
        context = nil; variant = nil; channel = nil; channels = []
        phase = .idle; time = 0; duration = 0; isMinimized = false
        failure = nil; toast = nil; nextCountdown = nil; nextContext = nil; nextTriggered = false
        suggestions = nil; suggestionsTask?.cancel(); isChangingTitle = false
        forgetMarkers()
        titleCard = nil; titleCardFailed = false; titleCardID = nil
        audioTracks = []; textTracks = []
        epg = .empty
        channelDetail = nil
        minimizedChannel = nil
        vignette.stop()
        gate.release()
        playback.setVolume(1)
        nowPlaying.clear()
    }

    /// The guide of the variant playing: each quality may have its own (« M6 4K »), else the channel's.
    private func showGuide() {
        guard let channelDetail, channelDetail.id == channel?.id else { return }
        let guide = channelDetail.guide(for: variant)
        epg = guide
        nowPlaying.update()
    }

    // MARK: - Controls

    /// Live never pauses, like a TV: only a stall or an interruption can stop it, and Play resumes it.
    func togglePlayPause() {
        switch phase {
        case .playing: if !isLive { playback.pause() }
        case .paused: playback.play()
        // `.ended` is terminal for the engine: playing again is a new load from the start.
        case .ended:
            guard let context, let variant else { return }
            start(context, variant: variant, at: 0)
        default: break
        }
    }
    func pause() { if phase == .playing, !isLive { playback.pause() } }

    func seek(by delta: TimeInterval) {
        guard !isLive, duration > 0 else { return }
        seek(to: time + delta)
    }
    func seek(to seconds: TimeInterval) {
        guard !isLive, duration > 0 else { return }
        let target = min(max(0, seconds), duration - 1)
        time = target
        lastSeek = .now
        pendingSeeks += 1
        let generation = seekGeneration
        Task { [weak self, playback] in
            await playback.seek(to: target)
            guard let self, seekGeneration == generation else { return }
            pendingSeeks = max(0, pendingSeeks - 1)
        }
        log.info("seek to \(target, format: .fixed(precision: 0))")
        nowPlaying.update()
        onPlaybackChanged?()
    }

    /// Starts sweeping the film while a direction is held; the image keeps playing, one seek on release.
    func startScan(forward: Bool) {
        guard !isLive, duration > 0, scanTask == nil else { return }
        let sign: Double = forward ? 1 : -1
        scanTarget = time
        scanTask = Task { [weak self] in
            let began = ContinuousClock.now
            while !Task.isCancelled {
                guard let self else { return }
                let level = min(Int((ContinuousClock.now - began) / .seconds(2)), Self.scanRates.count - 1)
                scanRate = sign * Self.scanRates[level]
                scanTarget = min(max(0, (scanTarget ?? time) + scanRate / 4), duration - 1)
                onPlaybackChanged?()
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
    }

    /// Release: jump to where the sweep got to.
    func stopScan() {
        guard let target = scanTarget else { return }
        cancelScan()
        seek(to: target)
    }

    private func cancelScan() {
        scanTask?.cancel(); scanTask = nil
        scanTarget = nil; scanRate = 0
    }

    /// The time the chrome shows: the sweep's target while scanning.
    var shownTime: TimeInterval { scanTarget ?? time }

    /// « Passer le récap », « Passer l'intro »: what the server lets skip, offered while it plays.
    var skipOffer: PlaybackMarkers.Skip? {
        guard let skips = markers?.skips, !isLive, phase == .playing || phase == .paused, scanTarget == nil else { return nil }
        return skips.first { time >= $0.start && time < $0.end - 1 }
    }
    func skip() {
        guard let offer = skipOffer else { return }
        seek(to: offer.end)
    }

    var remaining: TimeInterval { max(0, duration - shownTime) }
    var endDate: Date { .now.addingTimeInterval(remaining) }
    var fraction: Double { duration > 0 ? shownTime / duration : 0 }

    /// A short reload with a black picture for about a second: the engine rebuilds the session on the new track.
    func select(audio track: Track) {
        guard let index = Int(track.id) else { return }
        playback.selectAudioTrack(index: index)
    }
    func select(text track: Track?) {
        if let track, let index = Int(track.id) { playback.selectSubtitleTrack(index: index) } else { playback.clearSubtitle() }
    }

    // MARK: - Picture-in-Picture

    var isPictureInPictureAvailable: Bool { pictureInPicture.isAvailable }
    func startPictureInPicture() { pictureInPicture.start() }
    /// Wires Picture-in-Picture to this service once; safe to call at every appearance of the player.
    func attachPictureInPicture() { pictureInPicture.attach(to: self) }

    /// The app activates the session; the engine declares its category and route policy, which a `setCategory` would override.
    private func activateAudioSession() {
        try? AVAudioSession.sharedInstance().setActive(true)
    }

    // MARK: - Variants while playing

    /// Switches variant, same position, and keeps it for the title (the series for an episode) when the profile's
    /// setting says so.
    func switchVariant(_ v: Variant) {
        guard let context else { return }
        remember(v, for: context.rememberID)
        play(context, variant: v)
    }

    /// "Réessayer" from the failure dialog: links asked for again, the same thing at the same position, by a
    /// stream that has not just failed when there is one.
    func retryFromServer() {
        guard let variant else { return }
        failure = nil
        liveResets = 0
        startAttempts = 0
        restartWithFreshLinks(variant: variant)
    }

    /// Every other variant, in the server's order: the failure dialog offers each (tvOS).
    var alternativeVariants: [Variant] {
        guard let context, let variant else { return [] }
        return chooser.alternatives(to: variant, in: context.variants)
    }

    /// From the failure dialog: another variant, without remembering it as the title's choice.
    func playInstead(_ v: Variant) {
        guard let context else { return }
        failure = nil
        play(context, variant: v)
    }

    // MARK: - Vignette (Apple TV)

    /// « Réduire en vignette »: the player hides, what plays goes on in the corner above the app, with its sound.
    var offersMinimize: Bool { Platform.isTV && isPresented && !isMinimized && !vignette.isActive && failure == nil }

    func minimize() {
        guard offersMinimize else { return }
        minimizedChannel = (channel, channels)
        isMinimized = true
    }

    /// The player minimized comes back in full.
    func restore() { isMinimized = false }

    /// The provider the vignette holds, or will hold: the channel minimized once another starts.
    private var vignetteProvider: Provider? {
        if isMinimized, isLive { return variant?.provider }
        return vignette.variant?.provider
    }

    /// The variants a new title or channel starts among while a vignette is kept: those of another provider than
    /// the vignette's, one stream per account; all of them when it has none, the vignette then closing.
    private func variantsBesideVignette(_ ctx: PlaybackContext) -> [Variant] {
        guard Platform.isTV, let held = vignetteProvider, ctx.content.id != context?.content.id else { return ctx.variants }
        let others = ctx.variants.filter { $0.provider.id != held.id }
        return others.contains { $0.streamURL != nil } ? others : ctx.variants
    }

    /// The vignette's channel takes the big video, with the sound, and the big video's goes in the vignette once its
    /// provider is free again. A live in full only: the vignette plays no film.
    var offersSwap: Bool { isLive && vignette.isActive }

    func swapVignette() {
        guard offersSwap, let held = vignette.stream, let current = variant, let ctx = context else { return }
        let mine = VignetteStream(context: ctx, variant: current, channel: channel, channels: channels)
        vignette.stop()
        if let ch = held.channel { tune(to: ch, in: held.channels) }
        start(held.context, variant: held.variant, at: nil)
        vignette.wait(for: mine)
    }

    /// The vignette's sound instead of the big video's, or back.
    func hearVignette(_ on: Bool) {
        vignette.hear(on)
        playback.setVolume(vignette.isHeard ? 0 : 1)
    }

    func closeVignette() {
        vignette.stop()
        playback.setVolume(1)
    }

    // MARK: - Next episode

    func playNextNow() {
        guard let next = nextContext else { return }
        countdownTask?.cancel()
        nextCountdown = nil
        nextContext = nil
        nextTriggered = true
        sendProgress(final: true)
        play(next)
    }

    /// The end of a title (its file's, or the countdown started at its credits) with something to follow and the
    /// automatic play on: a second of black, then the next title, its bar showing. Otherwise back to the sheet, the
    /// title reported as seen to its end.
    private func followUp() {
        // Already changing: the engine's end after the countdown's own fallback.
        guard !isChangingTitle else { return }
        guard settings.autoPlayNext, !nextTriggered, let upNext, let context else {
            time = duration
            stop()
            return
        }
        let prepared = nextContext
        countdownTask?.cancel()
        nextCountdown = nil
        nextContext = nil
        nextTriggered = true
        // From the credits the file still plays: silenced under the black, the next load replaces it.
        if phase != .ended { playback.pause() }
        time = duration
        sendProgress(final: true)
        isChangingTitle = true
        Task { [weak self] in
            try? await Task.sleep(for: Self.nextBlack)
            guard let self, isChangingTitle else { return }
            // Not ready (its prefetch failed): asked now rather than dropping back to the sheet.
            let next = if let prepared { prepared } else { await self.context(for: upNext, after: context) }
            guard isChangingTitle else { return }
            isChangingTitle = false
            if let next { play(next) } else { stop() }
        }
    }
    func cancelNext() {
        countdownTask?.cancel()
        nextCountdown = nil
        nextTriggered = true
    }

    // MARK: - Start pipeline

    private func start(_ ctx: PlaybackContext, variant v: Variant, at position: TimeInterval?) {
        guard v.streamURL != nil else { return }
        if context?.content.id != ctx.content.id {
            sendProgress(final: true)
            startAttempts = 0
            nextTriggered = false
            nextContext = nil
            nextCountdown = nil
            countdownTask?.cancel()
            if titleCardID != (ctx.seriesID ?? ctx.content.id) { titleCard = nil; titleCardFailed = false; titleCardID = nil }
            prefetchNext(ctx)
            fetchSuggestions(ctx)
        }
        // One connection per provider account: the big video takes its provider back from the vignette.
        vignette.yield(to: v.provider)
        if isMinimized, Platform.isTV, context?.content.id != ctx.content.id { handOver(to: ctx, variant: v) }
        cancelTimers(keepCountdown: true)
        restartTask?.cancel(); restartTask = nil
        // Another variant, the same one again: each start opens a file, its markers asked and its picture read anew.
        forgetMarkers()
        measureSent = false
        context = ctx
        let changed = variant?.id != v.id
        variant = v
        if changed, isLive { showGuide() }
        failure = nil
        phase = .opening
        time = position ?? 0
        duration = ctx.duration ?? 0
        isStarted = false
        hasPlayed = false
        lastSeek = nil
        seekGeneration += 1
        pendingSeeks = 0
        audioTracks = []; textTracks = []

        let resume = !isLive && (position ?? 0) > 1 ? position : nil
        activateAudioSession()
        // Nothing opens before the server said which provider is free: a second stream on an account in use elsewhere
        // gets the whole home blocked by the provider.
        awaitingConnection = true
        gate.acquire(ctx.content.id, wanted: v, fallbacks: chooser.fallbacks(for: v, in: ctx.variants)) { [weak self] in
            self?.open($0, wanted: v, at: resume)
        }
        nowPlaying.attach(to: self)
        nowPlaying.update()
    }

    /// What the server answered for the variant `wanted`: the one to open, or every provider busy on another device.
    private func open(_ outcome: ConnectionOutcome, wanted: Variant, at resume: TimeInterval?) {
        guard awaitingConnection, variant?.id == wanted.id else { return }
        awaitingConnection = false
        switch outcome {
        case .busy(let message):
            presentFailure(busy: message)
        case .granted(let granted, let notice):
            if granted.id != wanted.id {
                variant = granted
                if isLive { showGuide() }
            }
            if let notice { showToast("Autre fournisseur", detail: notice) }
            guard let url = granted.streamURL else { return }
            playback.load(url, live: isLive, startPosition: resume)
            armStartDeadline()
            armWatchdog()
            startProgressTicker()
        }
    }

    /// Another title or channel starts while the player is minimized: it comes back in full, and a channel that
    /// played goes in the vignette, unless the new one plays its provider (one stream per account).
    private func handOver(to ctx: PlaybackContext, variant v: Variant) {
        let held = minimizedChannel
        minimizedChannel = nil
        isMinimized = false
        guard isLive, let old = variant, let oldCtx = context else { return }
        if old.provider.id == v.provider.id {
            showToast("Vignette fermée", detail: "\(v.provider.name) ne permet qu'un flux à la fois")
            return
        }
        vignette.wait(for: VignetteStream(context: oldCtx, variant: old, channel: held?.channel, channels: held?.channels ?? []))
    }

    private func markStarted() {
        guard !isStarted else { return }
        isStarted = true
        if isLive, liveWatchedFrom == nil { liveWatchedFrom = .now }
        startDeadline?.cancel()
        if let variant { failedVariants.clear(variant.id) }
        fetchMarkers()
        reportMeasure()
    }

    /// Once started, a variant that keeps rebuffering or stalling while playing is a failed one (the next
    /// equivalent, retry at the same position, then the dialog): the bandwidth at home is not the bottleneck,
    /// the stream is. One that closes the connection for good ends in `.ended` or `.error` instead,
    /// handled in `handle(enginePhase:)`. The failed attempts are forgotten only once the stream has played for
    /// `patience.healthy`: one that shows a picture and dies again each time ends at the dialog like one that never
    /// opens, instead of restarting for ever.
    private func armWatchdog() {
        watchdog?.cancel()
        let timeout = isLive ? Self.freezeTimeout : Self.vodFreezeTimeout
        watchdog = Task { [weak self] in
            var still: TimeInterval = 0
            var played: TimeInterval = 0
            let tick: TimeInterval = 1
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(tick))
                guard let self, !Task.isCancelled else { return }
                guard isStarted, phase == .playing else { still = 0; continue }
                // Just after a seek the engine may take a few seconds to fetch the new position.
                if let lastSeek, Date.now.timeIntervalSince(lastSeek) < Self.vodFreezeTimeout { still = 0; continue }
                switch playback.playbackPhase {
                case .rebuffering, .stalled: still += tick
                case .playing:
                    still = 0
                    played += tick
                    if played >= patience.healthy { startAttempts = 0 }
                default: still = 0
                }
                if still >= timeout {
                    log.info("freeze at \(self.time, format: .fixed(precision: 0))")
                    handleStreamFailure()
                    return
                }
            }
        }
    }

    /// No picture after `patience.start`: the stream does not open. A film whose picture shows without playing yet
    /// is the engine filling its buffer, on a link hardly faster than the file: reloading it throws away what was
    /// fetched and waits the same again (a 4K film resumed at a slow provider reloaded every 10 s and never played),
    /// so it gets `patience.slowStart` in all. A channel in that state is frozen: its wait stays the short one.
    private func armStartDeadline() {
        startDeadline?.cancel()
        startDeadline = Task { [weak self, patience] in
            try? await Task.sleep(for: patience.start)
            guard !Task.isCancelled, let filling = self?.isFillingWithPicture else { return }
            if filling { try? await Task.sleep(for: patience.slowStart - patience.start) }
            guard !Task.isCancelled, let self else { return }
            if !playback.hasFirstFrameReadyForDisplay || playback.playbackPhase != .playing { handleStreamFailure() }
        }
    }

    /// A film or an episode whose first picture is on screen while the engine has not started playing.
    private var isFillingWithPicture: Bool {
        !isLive && playback.hasFirstFrameReadyForDisplay && playback.playbackPhase != .playing
    }

    /// What follows a failed start or a freeze: the next equivalent variant, the same one again, or the dialog.
    nonisolated enum FailureStep: Equatable { case otherVariant(Variant), sameVariant, giveUp }
    nonisolated static func failureStep(attempts: Int, switches: Bool, next: Variant?) -> FailureStep {
        if switches, let next { return .otherVariant(next) }
        return attempts <= 2 ? .sameVariant : .giveUp
    }

    /// Error or no image after 10 s: switch to an equivalent variant, retry twice, then ask. The links held are the provider's own and
    /// do not expire: a restart reopens them, the provider handing out a fresh token of its own.
    private func handleStreamFailure() {
        guard restartTask == nil, let context, let variant else { return }
        startAttempts += 1
        failedVariants.markFailed(variant.id)
        switch Self.failureStep(attempts: startAttempts, switches: settings.switchVariantOnFailure,
                                next: chooser.next(after: variant, in: context.variants)) {
        case .otherVariant(let other):
            showToast("Variante changée automatiquement", detail: "\(variant.provider.name) → \(other.provider.name) · \(variant.label)")
            restart(variant: other)
        case .sameVariant:
            restart(variant: variant)
        case .giveUp:
            presentFailure()
        }
    }

    /// Restarts on the given variant at the same position, on the next turn: a failure is noticed inside the engine's
    /// own callbacks, which must not be torn down from within.
    private func restart(variant: Variant) {
        guard let context else { return }
        let at = time
        restartTask?.cancel()
        restartTask = Task { [weak self] in
            guard let self, !Task.isCancelled, self.context?.content.id == context.content.id else { return }
            restartTask = nil
            start(context, variant: variant, at: at)
        }
    }

    /// « Réessayer »: asks `/playback` (`/channels/{id}` in live) again, in case the catalogue changed since, then
    /// restarts on the same thing (`VariantChooser.retry`) at the same position. Offline, the links
    /// held are tried anyway.
    private func restartWithFreshLinks(variant: Variant) {
        guard let context else { return }
        let at = time
        restartTask?.cancel()
        restartTask = Task { [weak self] in
            guard let self else { return }
            let fresh = await freshLinks(context) ?? context
            guard !Task.isCancelled, self.context?.content.id == context.content.id else { return }
            restartTask = nil
            start(fresh, variant: chooser.retry(of: variant, in: fresh.variants) ?? variant, at: at)
        }
    }

    private func freshLinks(_ ctx: PlaybackContext) async -> PlaybackContext? {
        if ctx.content.kind == .live {
            guard let channel = try? await client.channel(id: ctx.content.id) else { return nil }
            return PlaybackContext(content: ctx.content, variants: channel.variants)
        }
        guard let playback = try? await client.playback(id: ctx.content.id) else { return nil }
        return PlaybackContext(content: ctx.content, playback: playback)
    }

    /// Stops and shows the failure dialog; `busy`: the server's reason, every provider playing on another device.
    private func presentFailure(busy: String? = nil) {
        guard variant != nil else { return }
        sendWatchTime(final: true)
        cancelTimers(keepCountdown: true)
        playback.stop()
        gate.release()
        // The big video lets go of its provider: what the vignette waited for may open.
        vignette.resume()
        // Minimized: the player comes back to say it.
        if Platform.isTV { isMinimized = false }
        phase = .failed
        failure = Failure(attempts: startAttempts, busy: busy)
        nowPlaying.update()
    }

    /// Live: the source restarted from its beginning (the engine parked the session). Same switch as a
    /// failure, guarded: one restart at a time, `liveResetGap` apart, `maxLiveResets` per channel, then the dialog.
    private func handleLiveSourceReset() {
        guard isLive, let variant, phase != .opening, phase != .idle, phase != .failed else { return }
        if liveResets >= Self.maxLiveResets {
            log.info("live source reset: limit reached")
            failedVariants.markFailed(variant.id)
            presentFailure()
            return
        }
        if let lastLiveReset, Date.now.timeIntervalSince(lastLiveReset) < Self.liveResetGap {
            guard deferredReset == nil else { return }
            let wait = Self.liveResetGap - Date.now.timeIntervalSince(lastLiveReset)
            deferredReset = Task { [weak self] in
                try? await Task.sleep(for: .seconds(wait))
                guard let self, !Task.isCancelled else { return }
                deferredReset = nil
                handleLiveSourceReset()
            }
            return
        }
        liveResets += 1
        lastLiveReset = .now
        log.info("live source reset \(self.liveResets)/\(Self.maxLiveResets)")
        handleStreamFailure()
    }


    private func showToast(_ text: String, detail: String?) {
        toast = Toast(text: text, detail: detail)
        toastTask?.cancel()
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { self?.toast = nil }
        }
    }

    private func prefetchNext(_ ctx: PlaybackContext) {
        guard let next = ctx.next else { return }
        Task { [weak self] in
            guard let self, let prepared = await context(for: .episode(next), after: ctx) else { return }
            if context?.content.id == ctx.content.id { nextContext = prepared }
        }
    }

    /// What follows `ctx`, ready to play: its variants asked from `/playback`.
    private func context(for upNext: UpNext, after ctx: PlaybackContext) async -> PlaybackContext? {
        switch upNext {
        case .episode(let next):
            guard let playback = try? await client.playback(id: next.id) else { return nil }
            let content = PlaybackContent(id: next.id, kind: .episode, title: next.title ?? "", subtitle: ctx.content.subtitle,
                                          episode: next.ref, backdrop: ctx.content.backdrop)
            return PlaybackContext(content: content, playback: playback)
        case .title(let suggestion):
            guard let playback = try? await client.playback(id: suggestion.item.id) else { return nil }
            return PlaybackContext(item: suggestion.item, playback: playback)
        }
    }

    /// A moment after the start, so the first seconds of playback keep the connection to themselves.
    private func fetchSuggestions(_ ctx: PlaybackContext) {
        suggestions = nil
        suggestionsTask?.cancel()
        guard ctx.content.kind != .live else { return }
        suggestionsTask = Task { [weak self] in
            try? await Task.sleep(for: Self.suggestionsDelay)
            guard let self, !Task.isCancelled, let s = try? await client.suggestions(id: ctx.content.id) else { return }
            guard context?.content.id == ctx.content.id else { return }
            suggestions = s
            // After a movie or the last episode: what follows is the suggestion, ready before the end.
            guard ctx.next == nil, let next = s.next, let prepared = await context(for: .title(next), after: ctx) else { return }
            if context?.content.id == ctx.content.id { nextContext = prepared }
        }
    }

    /// Once the file is open and playing: what the engine read in it (its length, its chapters) goes to the server,
    /// which answers what can be skipped in it and where its end credits are. A failure leaves the player as without markers.
    /// Tells the server the picture read in the variant playing, once it shows: its real quality, which the
    /// provider's name only announces. Once per opening, as soon as the engine knows it. A measure that changes
    /// the quality makes the variants held out of date: they are asked for again.
    private func reportMeasure() {
        guard isStarted, !measureSent, let ctx = context, let variant, let picture = playback.pictureSize else { return }
        measureSent = true
        Task { [weak self, client] in
            guard let result = try? await client.reportMeasure(id: ctx.content.id, variantID: variant.id, picture: picture), result.changed else { return }
            await self?.refreshVariants(of: ctx)
        }
    }

    /// The variants of what plays as the server now says them (their quality, their texts, their order), the one
    /// playing among them: the lists redraw, the playback goes on untouched. A channel is brought up to date in the
    /// zapping list too: zapping away and back would otherwise play its old variants, which no measure would correct.
    private func refreshVariants(of ctx: PlaybackContext) async {
        let live = ctx.content.kind == .live ? try? await client.channel(id: ctx.content.id) : nil
        let fresh = ctx.content.kind == .live ? live?.variants : (try? await client.playback(id: ctx.content.id))?.variants
        guard let fresh, !fresh.isEmpty, let context, context.content.id == ctx.content.id else { return }
        self.context = context.with(variants: fresh)
        if let playing = variant, let now = fresh.first(where: { $0.id == playing.id }) { variant = now }
        guard let live, channel?.id == live.id else { return }
        if let index = channels.firstIndex(where: { $0.id == live.id }) { channels[index] = live }
        channel = live
        channelDetail = live
        showGuide()
    }

    private func fetchMarkers() {
        guard isStarted, !isLive, !markersAsked, let ctx = context, let facts = playback.fileFacts else { return }
        markersAsked = true
        let opening = seekGeneration
        markersTask = Task { [weak self] in
            guard let self, let answer = try? await client.markers(id: ctx.content.id, file: facts) else { return }
            guard !Task.isCancelled, seekGeneration == opening, context?.content.id == ctx.content.id else { return }
            markers = answer
        }
    }

    private func forgetMarkers() {
        markersTask?.cancel(); markersTask = nil
        markersAsked = false
        markers = nil
    }

    /// From where « À suivre » shows when something follows, and how long it counts: the start of the end credits
    /// and the seconds the server gave with it, else the last fifteen seconds of the file.
    private var nextCardMoment: (from: TimeInterval, seconds: TimeInterval)? {
        guard duration > 0 else { return nil }
        if let credits = markers?.credits, credits.at < duration { return (credits.at, TimeInterval(credits.countdown)) }
        return (duration - TimeInterval(Self.nextCountdownSeconds), TimeInterval(Self.nextCountdownSeconds))
    }

    /// The card counts down on the position, so it holds while paused. At the end of the file it reaches 0 at the
    /// real end, and the engine's end starts what follows (`followUp`); from the credits it starts it itself.
    private func maybeStartCountdown() {
        guard settings.autoPlayNext, !nextTriggered, nextCountdown == nil, upNext != nil, let moment = nextCardMoment,
              shownTime >= moment.from, phase == .playing else { return }
        // Arrived deep in the credits (a seek, a resume): the full count from here, not what is left of it.
        let zero = min(shownTime + moment.seconds, duration)
        let left = { [weak self] in max(0, Int((zero - (self?.time ?? zero)).rounded(.up))) }
        nextCountdown = left()
        countdownTask?.cancel()
        countdownTask = Task { [weak self] in
            while let self, let n = nextCountdown, n > 0, !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                if Task.isCancelled { return }
                // Rewound before its moment: the card goes, and comes back with it.
                if shownTime < moment.from - 1 { nextCountdown = nil; return }
                if phase == .playing { nextCountdown = min(n, left()) }
            }
            guard zero >= self?.duration ?? 0 else {
                guard let self, !Task.isCancelled, nextCountdown == 0 else { return }
                return followUp()
            }
            // A file whose announced length runs past its picture: no end from the engine, follow up anyway.
            try? await Task.sleep(for: Self.endWait)
            guard let self, !Task.isCancelled, nextCountdown == 0, phase != .ended else { return }
            followUp()
        }
    }

    // MARK: - Progress

    private func startProgressTicker() {
        progressTicker?.cancel()
        progressTicker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.progressInterval)
                if Task.isCancelled { return }
                self?.sendProgress(final: false)
            }
        }
    }

    /// Films and episodes: the position. Live: the time watched since the last report (every 30 s, and
    /// when leaving the channel), the restarts of the same channel included.
    private func sendProgress(final: Bool) {
        if isLive { return sendWatchTime(final: final) }
        guard let context, duration > 0, time > 0 else { return }
        // Past the start of its end credits a title is seen, wherever it is left: reported at its end.
        let seen = markers?.credits.map { time >= $0.at } ?? false
        let report = ProgressReport(contentID: context.content.id, position: seen ? duration : time, duration: duration, sentAt: .now)
        Task { [weak self, reporter] in
            await reporter.report(report)
            if final { self?.progressRevision += 1 }
        }
    }

    private func sendWatchTime(final: Bool) {
        guard let context, let from = liveWatchedFrom else { return }
        let seconds = Int(Date.now.timeIntervalSince(from))
        liveWatchedFrom = final ? nil : .now
        guard seconds > 0 else { return }
        // Out of the live player: the home and the Direct reload once the server counted it (« Chaînes les plus
        // regardées »). Not on a zap, which would reload them at every channel.
        Task { [weak self, reporter] in
            await reporter.reportWatchTime(id: context.content.id, seconds: seconds)
            if final, let self, !isLive { progressRevision += 1 }
        }
    }

    private func cancelTimers(keepCountdown: Bool = false) {
        startDeadline?.cancel(); startDeadline = nil
        watchdog?.cancel(); watchdog = nil
        deferredReset?.cancel(); deferredReset = nil
        cancelScan()
        progressTicker?.cancel(); progressTicker = nil
        if !keepCountdown { countdownTask?.cancel(); countdownTask = nil }
    }

    // MARK: - Engine

    /// Mirrors the engine's published state. Each sink hops to the next main-queue turn first: `@Published`
    /// emits before it stores the value, and the handlers read the engine.
    private func observeEngine() {
        playback.phaseChanges
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in self?.handle(enginePhase: $0) }
            .store(in: &cancellables)
        // Half a second, like the sampling the chrome has always had: every tick is a render transaction.
        playback.timeChanges
            .throttle(for: .milliseconds(500), scheduler: DispatchQueue.main, latest: true)
            .sink { [weak self] in self?.handle(time: $0) }
            .store(in: &cancellables)
        playback.durationChanges
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in
                guard $0 > 0, let self, !awaitingConnection else { return }
                duration = $0
                nowPlaying.update()
                fetchMarkers()
            }
            .store(in: &cancellables)
        playback.startupChanges
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in self?.bufferingProgress = Float(($0 ?? 0) * 100) }
            .store(in: &cancellables)
        playback.trackChanges
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in self?.refreshTracks() }
            .store(in: &cancellables)
        playback.liveSourceResets
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in self?.handleLiveSourceReset() }
            .store(in: &cancellables)
    }

    private func handle(enginePhase: PlaybackPhase) {
        log.info("phase \(String(describing: enginePhase)) time \(self.time, format: .fixed(precision: 0)) duration \(self.duration, format: .fixed(precision: 0))")
        // After `stop()` or a failure, or before the new stream opens, the engine's last events are the old session's.
        guard phase != .idle, phase != .failed, !awaitingConnection else { return }
        switch enginePhase {
        case .idle:
            return
        case .loading:
            phase = .opening
        case .playing:
            phase = .playing
            hasPlayed = true
            markStartedIfReady()
            // The previous stream is closed: after a hand-over or a swap, the vignette may open it.
            vignette.resume()
        case .paused:
            phase = .paused
        case .seeking, .rebuffering, .stalled:
            phase = !hasPlayed ? .opening : playback.state == .paused ? .paused : .playing
        case .ended:
            // A live has no end, and a film ending far from its end was cut.
            if isLive || !hasPlayed || (duration > 0 && duration - time > Self.endMargin) {
                log.info("cut at \(self.time, format: .fixed(precision: 0))")
                handleStreamFailure()
                return
            }
            phase = .ended
            // Nothing follows (no suggestion, the countdown off or cancelled): `followUp` goes back to the sheet.
            followUp()
            if phase == .idle { return }
        case .error:
            if let info = playback.errorInfo {
                log.info("error \(String(describing: info.kind)) \(info.underlyingDomain ?? "-") \(info.underlyingCode ?? 0)")
            }
            handleStreamFailure()
            return
        }
        nowPlaying.update()
        onPlaybackChanged?()
    }

    private func handle(time engineTime: TimeInterval) {
        guard phase != .opening, phase != .idle, !playback.isSeeking, pendingSeeks == 0 else { return }
        time = engineTime
        markStartedIfReady()
        // The picture may be read after the first frame shows: asked again until it is known.
        reportMeasure()
        maybeStartCountdown()
        onPlaybackChanged?()
    }

    /// Started: the first picture is on screen and the session is playing.
    private func markStartedIfReady() {
        guard phase == .playing, playback.hasFirstFrameReadyForDisplay, playback.playbackPhase == .playing else { return }
        markStarted()
    }

    private func refreshTracks() {
        let audio = playback.audioTracks.map { info in
            Track(id: String(info.id), name: Self.name(of: info, audio: true), language: info.language,
                  isSelected: info.id == playback.activeAudioTrackIndex)
        }
        let text = playback.subtitleTracks.map { info in
            Track(id: String(info.id), name: Self.name(of: info, audio: false), language: info.language,
                  isSelected: playback.isSubtitleActive && info.id == playback.activeSubtitleTrackIndex)
        }
        if audio != audioTracks { audioTracks = audio }
        if text != textTracks { textTracks = text }
    }

    /// The track's own name, else its language in full, with the codec and channels for audio: "Français (EAC3 5.1)".
    private static func name(of info: TrackInfo, audio: Bool) -> String {
        if !info.name.isEmpty { return info.name }
        let language = info.language.flatMap { Locale(identifier: "fr").localizedString(forLanguageCode: $0)?.localizedCapitalized } ?? "Piste \(info.id)"
        guard audio else { return language }
        let detail = StreamFacts.soundLabel(codec: info.codec, channels: info.channels)
        return detail.isEmpty ? language : "\(language) (\(detail))"
    }
}

#if DEBUG
/// Preview scaffolding: puts the player in a given state without a stream.
extension PlayerService {
    enum PreviewState: String { case vodPaused, failure, nextEpisode, nextTitle, livePlaying, panel, opening, skipIntro }

    func debugPut(_ ctx: PlaybackContext, state: PreviewState, channels list: [Channel] = [], suggestions: Suggestions? = nil) {
        debugFrame = true
        context = ctx
        self.suggestions = suggestions
        variant = ctx.variants.first
        duration = ctx.duration ?? 7620
        time = ctx.resumeAt ?? 4368
        audioTracks = [Track(id: "1", name: "Français (AC3 5.1)", language: "fr", isSelected: true), Track(id: "2", name: "English", language: "en", isSelected: false)]
        textTracks = [Track(id: "3", name: "Français", language: "fr", isSelected: false)]
        switch state {
        case .vodPaused: phase = .paused
        case .failure:
            phase = .failed
            failure = Failure(attempts: 2)
        case .nextEpisode, .nextTitle:
            phase = .playing
            time = duration - 8
            nextCountdown = 7
        case .livePlaying:
            phase = .playing
            channels = list
            channel = list.first
            let start = Date.now.addingTimeInterval(-3200)
            epg = Channel.Guide(now: Programme(title: "Ligue · Lyon – Nantes", start: start, end: start.addingTimeInterval(7200), overview: nil),
                                next: Programme(title: "Le Mag du foot", start: start.addingTimeInterval(7200), end: start.addingTimeInterval(9000), overview: nil),
                                hasEPG: true)
        case .panel: phase = .playing
        case .skipIntro:
            phase = .playing
            // From 0: the idle engine's clock, which the staged player still hears, says 0.
            time = 0
            markers = PlaybackMarkers(skips: [.init(start: 0, end: 90, label: "Passer l'intro")], credits: nil)
        case .opening: phase = .buffering; bufferingProgress = 42
        }
    }
}

#endif
