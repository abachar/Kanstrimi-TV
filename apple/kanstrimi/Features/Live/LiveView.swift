import AVFoundation
import AetherEngine
import Combine
import SwiftUI

/// Direct in three columns on TV and the tablet: categories with their count, the channels of the selected one,
/// and on the right the live preview of the focused channel with its programme. The tablet has no focus: a tap
/// selects the channel (its preview), a second tap, the preview or « Regarder » plays it. On a phone the
/// categories are a menu above the channel list and a tap plays the channel; no preview.
struct LiveView: View {
    private enum CategoryID: Hashable { case recent, mostWatched, favorites, group(String) }

    @Environment(AppEnvironment.self) private var env
    @Environment(\.metrics) private var metrics
    @State private var groups: [ChannelGroup] = []
    @State private var error: CatalogError?
    @State private var isLoading = true
    @State private var selected: CategoryID = .recent
    @State private var focusedChannelID: ContentID?
    @State private var focusedDetail: Channel?
    @State private var preview = LivePreview()
    @State private var isVisible = false
    @FocusState private var focus: Focus?
    private enum Focus: Hashable { case category(CategoryID), channel(ContentID) }

    /// Every channel once, and by id: built at each load, read at every move of the focus.
    @State private var allChannels: [Channel] = []
    @State private var channelByID: [ContentID: Channel] = [:]
    private var recents: [Channel] { env.recentChannels.entries.compactMap { channelByID[$0.channelID] } }
    private var favorites: [Channel] { allChannels.filter { $0.isFavorite == true } }
    /// The server's ranking over the last 30 days; a channel sits in several groups, counted once.
    private var mostWatched: [Channel] {
        var seen = Set<ContentID>()
        return allChannels.filter { $0.watchedRank != nil && seen.insert($0.id).inserted }.sorted { $0.watchedRank! < $1.watchedRank! }
    }

    /// The channels of the selected category, in the order used for zapping.
    private var visible: [Channel] {
        switch selected {
        case .recent: recents
        case .mostWatched: mostWatched
        case .favorites: favorites
        case .group(let id): groups.first { $0.id == id }?.channels ?? []
        }
    }
    private var focusedChannel: Channel? { focusedChannelID.flatMap { channelByID[$0] } }

    var body: some View {
        Group {
            if let error, groups.isEmpty {
                StatePanel(icon: "tv.slash", title: "Chaînes indisponibles", message: error.localizedDescription) { Task { await load() } }
            } else if isLoading && groups.isEmpty {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if metrics.liveColumns {
                // Columns in proportion of the width left inside the margins: the channel list and
                // the preview both grow with the screen instead of leaving the preview to absorb it all.
                GeometryReader { geo in
                    let width = geo.size.width - 2 * metrics.inset - 60
                    HStack(alignment: .top, spacing: 30) {
                        categories.frame(width: width * 0.28)
                        channelList.frame(width: width * 0.38)
                        side.frame(maxWidth: .infinity)
                    }
                    .padding(.horizontal, metrics.inset).padding(.top, 30)
                }
                .ignoresSafeArea(edges: .horizontal)
            } else {
                // iPhone: the title is the navigation bar's; one menu picks the category above the list.
                VStack(alignment: .leading, spacing: 8) {
                    categoryMenu.padding(.horizontal, metrics.inset)
                    channelList.padding(.horizontal, metrics.inset)
                }
            }
        }
        .background(Theme.background)
        .screenTitle("Direct")
        .task { if groups.isEmpty { await load() } }
        // A channel left: its watch time may change « Les plus regardées ».
        .onChange(of: env.player.progressRevision) { Task { await load() } }
        .onChange(of: env.resumeRevision) { Task { await load() } }
        .onChange(of: focus) { _, f in
            switch f {
            case .category(let id): selected = id
            case .channel(let id): focusChannel(id)
            default: break
            }
        }
        .onChange(of: env.player.isPresented) { _, presented in
            if presented {
                preview.stop()
            } else if isVisible {
                // Back from the player: on the channel that was playing, not on the first column.
                if let id = focusedChannelID { focus = .channel(id) }
                if let c = focusedChannel { showPreview(c) }
            }
        }
        .onAppear {
            isVisible = true
            if !env.player.isPresented, let c = focusedChannel { showPreview(c) }
        }
        .onDisappear {
            isVisible = false
            preview.stop()
        }
    }

    private func load() async {
        isLoading = true
        defer { isLoading = false }
        do {
            groups = try await env.client.channels()
            allChannels = groups.flatMap(\.channels)
            env.recentChannels.seed(from: allChannels)
            // A channel sits in several groups: the first one wins, as `first(where:)` did.
            channelByID = Dictionary(allChannels.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            error = nil
            if recents.isEmpty {
                selected = !mostWatched.isEmpty ? .mostWatched : !favorites.isEmpty ? .favorites : .group(groups.first?.id ?? "")
            }
            if focusedChannelID == nil, let first = visible.first { focusChannel(first.id) }
        } catch is CancellationError {
            // The screen went away first: nothing to show.
        } catch {
            self.error = (error as? CatalogError) ?? .server(error.localizedDescription)
        }
    }

    private func focusChannel(_ id: ContentID) {
        focusedChannelID = id
        focusedDetail = env.channelCache.cached(id)
        Task {
            let c = await env.channelCache.channel(id)
            guard focusedChannelID == id else { return }
            focusedDetail = c
            // The detail is the latest word on the channel; the list's copy may be outdated while the screen stayed open.
            if isVisible, !env.player.isPresented, let channel = focusedChannel { showPreview(channel) }
        }
        if isVisible, !env.player.isPresented, let c = focusedChannel { showPreview(c) }
    }

    /// The quality and language the channel is shown in (`liveVariant`: remembered, else the best); the
    /// channel's best and languages when it has no variant.
    @ViewBuilder private func versionBadges(_ c: Channel, small: Bool) -> some View {
        if let v = env.liveVariant(of: c) {
            Badge(v.quality.rawValue, small: small)
            Badge(v.language.short, small: small)
        } else {
            if let q = c.maxQuality { Badge(q.rawValue, small: small) }
            ForEach(c.variants.languages.prefix(2), id: \.self) { Badge($0.short, small: small) }
        }
    }

    /// The side preview exists only in the three-column layout: a phone streams nothing until a tap. It
    /// shows the variant the channel would start in: « TF1 » switched to FHD previews in FHD.
    private func showPreview(_ c: Channel) {
        let variants = focusedDetail?.id == c.id ? focusedDetail?.variants ?? c.variants : c.variants
        guard metrics.liveColumns, let v = env.player.startChoice(c.id, variants: variants, remembered: c.remembered)?.variant,
              v.streamURL != nil else { return }
        preview.show(c.id, variant: v, fallbacks: env.player.chooser.fallbacks(for: v, in: variants), gate: env.player.previewGate)
    }

    /// Phone: the selected category as a button whose menu lists them all, Récentes, Les plus regardées and Favoris first,
    /// then the groups by market ("France · Sport" under France). Too many groups for a row of chips.
    private var categoryMenu: some View {
        Menu {
            if !recents.isEmpty || !mostWatched.isEmpty || !favorites.isEmpty {
                Section {
                    if !recents.isEmpty { menuItem(.recent, name: "Récentes", count: recents.count, icon: "clock") }
                    if !mostWatched.isEmpty { menuItem(.mostWatched, name: "Les plus regardées", count: mostWatched.count, icon: "flame") }
                    if !favorites.isEmpty { menuItem(.favorites, name: "Favoris", count: favorites.count, icon: "heart") }
                }
            }
            ForEach(markets, id: \.name) { market in
                Section(market.name) {
                    ForEach(market.groups) { g in menuItem(.group(g.id), name: g.theme, count: g.channels.count, icon: nil) }
                }
            }
        } label: {
            HStack(spacing: 8) {
                Text(selectedName).font(.headline).lineLimit(1)
                Text("\(visible.count)").font(.subheadline).foregroundStyle(Theme.secondary)
                Image(systemName: "chevron.up.chevron.down").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
            }
            .padding(.horizontal, 14).frame(height: 38)
            .background(Capsule().fill(Theme.surfaceButton))
        }
        .sensoryFeedback(.selection, trigger: selected)
    }

    private func menuItem(_ id: CategoryID, name: String, count: Int, icon: String?) -> some View {
        Button { selected = id } label: {
            if selected == id {
                Label("\(name) · \(count)", systemImage: "checkmark")
            } else if let icon {
                Label("\(name) · \(count)", systemImage: icon)
            } else {
                Text("\(name) · \(count)")
            }
        }
    }

    /// The groups by country, in the server's order: "France · Sport" goes under "France".
    private var markets: [(name: String, groups: [ChannelGroup])] {
        var result: [(name: String, groups: [ChannelGroup])] = []
        for g in groups {
            let market = g.section
            if let i = result.firstIndex(where: { $0.name == market }) { result[i].groups.append(g) } else { result.append((market, [g])) }
        }
        return result
    }

    private var selectedName: String {
        switch selected {
        case .recent: "Récentes"
        case .mostWatched: "Les plus regardées"
        case .favorites: "Favoris"
        case .group(let id): groups.first { $0.id == id }?.name ?? "Catégorie"
        }
    }

    // MARK: - Column 1: categories

    private var categories: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 6) {
                Text("Direct").font(.largeTitle.weight(.bold)).padding(.bottom, 16)
                if !recents.isEmpty { categoryRow(.recent, name: "Récentes", count: recents.count, icon: "clock") }
                if !mostWatched.isEmpty { categoryRow(.mostWatched, name: "Les plus regardées", count: mostWatched.count, icon: "flame") }
                if !favorites.isEmpty { categoryRow(.favorites, name: "Favoris", count: favorites.count, icon: "heart") }
                // A grey heading per country, its themes under it.
                ForEach(markets, id: \.name) { market in
                    Text(market.name.uppercased())
                        .font(.caption.weight(.semibold)).foregroundStyle(Theme.secondary)
                        .padding(.horizontal, 16).padding(.top, 22).padding(.bottom, 2)
                    ForEach(market.groups) { g in categoryRow(.group(g.id), name: g.theme, count: g.channels.count, icon: nil) }
                }
            }
            .padding(.trailing, 10)
        }
        .scrollClipDisabled()
    }

    private func categoryRow(_ id: CategoryID, name: String, count: Int, icon: String?) -> some View {
        let on = selected == id
        return Button {
            selected = id
            if let first = visible.first {
                focus = .channel(first.id)
                // No focus on the tablet: the first channel of the category is selected by hand.
                if !Platform.isTV { focusChannel(first.id) }
            }
        } label: {
            // Every name starts at the same edge: the groups keep an empty slot where the others have their icon,
            // which faces the name rather than the two lines.
            HStack(alignment: .firstTextBaseline, spacing: 14) {
                Image(systemName: icon ?? "circle").frame(width: 30).opacity(icon == nil ? 0 : 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(on ? .callout.weight(.semibold) : .callout)
                    Text("\(count) chaîne\(count > 1 ? "s" : "")").font(.caption).foregroundStyle(Theme.secondary)
                }
                Spacer()
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
        }
        .buttonStyle(.plain)
        .opacity(on ? 1 : 0.7)
        .focused($focus, equals: .category(id))
    }

    // MARK: - Column 2: channels

    private var channelList: some View {
        ScrollView {
            LazyVStack(spacing: metrics.compact ? 2 : 10) {
                ForEach(visible) { c in channelRow(c) }
                if visible.isEmpty {
                    Text("Aucune chaîne dans cette catégorie.").foregroundStyle(Theme.secondary).padding(30)
                }
            }
            .padding(.vertical, 10)
        }
        // tvOS lets the focus growth spill over; on a phone the list must stay under the category menu.
        .scrollClipDisabled(!metrics.compact)
    }

    /// iPhone: the programme's hours, a long press to watch. tvOS: nothing asked from the row, the side column shows the
    /// focused channel's programme. Tablet: the same column, a tap selects the channel for it, a second one watches.
    @ViewBuilder private func channelRow(_ c: Channel) -> some View {
        if metrics.compact {
            LoadedChannelCard(channel: c, hours: true) { watch(c) }
                .touchContextMenu {
                    Button { watch(c) } label: { Label("Regarder", systemImage: "play.fill") }
                }
        } else {
            let selected = !Platform.isTV && focusedChannelID == c.id
            LoadedChannelCard(channel: c, loads: false, selected: selected) {
                if Platform.isTV || selected { watch(c) } else { focusChannel(c.id) }
            }
            .focused($focus, equals: .channel(c.id))
            .touchContextMenu {
                Button { watch(c) } label: { Label("Regarder", systemImage: "play.fill") }
            }
        }
    }

    // MARK: - Column 3: preview and programme

    private var side: some View {
        VStack(alignment: .leading, spacing: 20) {
            // TV: a fixed height in the column; tablet: 16:9 in the width left, a tap plays the channel full screen.
            if Platform.isTV {
                previewBox.frame(height: 360)
            } else {
                previewBox.aspectRatio(16 / 9, contentMode: .fit)
                    .contentShape(RoundedRectangle(cornerRadius: 22))
                    .onTapGesture { if let c = focusedChannel { watch(c) } }
            }
            if let c = focusedChannel {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 10) {
                        LiveTag("EN DIRECT")
                        Text(c.name).font(.headline).lineLimit(1).minimumScaleFactor(0.8)
                        versionBadges(c, small: false)
                    }
                    if let guide = focusedDetail.map(env.guide(of:)), let now = guide.now {
                        // The column's width, as tall as its text.
                        ProgrammeCard(programme: now).fixedSize(horizontal: false, vertical: true)
                    } else if focusedDetail == nil {
                        ProgressView().padding(.vertical, 10)
                    } else {
                        Text("Programme inconnu").foregroundStyle(Theme.secondary)
                    }
                    HStack(spacing: 8) {
                        // The server's chips, as the badges beside the name; the variant the channel starts in is filled.
                        let start = env.liveVariant(of: c)
                        ForEach(c.chips, id: \.self) { chip in
                            Badge(chip, filled: chip == (start?.chip ?? start?.quality.rawValue))
                        }
                    }
                    if !Platform.isTV {
                        Button { watch(c) } label: { Label("Regarder", systemImage: "play.fill").font(.headline).frame(maxWidth: .infinity).frame(height: 40) }
                            .prominentButtonStyle()
                            .padding(.top, 6)
                    }
                }
            }
        }
    }

    private var previewBox: some View {
        ZStack {
            VideoSurface(view: preview.videoView)
            if preview.channelID == nil || !preview.hasImage {
                VStack(spacing: 10) {
                    Image(systemName: preview.busy == nil ? "tv" : "person.2.fill").font(.system(size: 50)).foregroundStyle(Theme.secondary)
                    Text(preview.busy ?? (preview.channelID == nil ? (Platform.isTV ? "Aperçu de la chaîne focalisée" : "Aperçu de la chaîne choisie")
                                                                    : "Ouverture du flux… ≈ 2 s"))
                        .font(.callout).foregroundStyle(Theme.secondary).multilineTextAlignment(.center).padding(.horizontal, 24)
                }
            }
        }
        .background(.black)
        .clipShape(RoundedRectangle(cornerRadius: 22))
    }

    private func watch(_ c: Channel) {
        preview.stop()
        let order = visible.isEmpty ? [c] : visible
        env.player.play(channel: c, in: order.contains(c) ? order : [c] + order)
        env.recentChannels.record(c.id)
    }
}

/// Side preview of the focused channel: a `PlayerCore` of its own, heard once its picture shows, created at the first
/// `show` (a phone has no preview column and never creates it). The account allows one connection, so `LiveView` stops
/// it before any playback starts. It leaves the audio session and the television's display mode to the player.
@Observable
final class LivePreview {
    private(set) var channelID: ContentID?
    private(set) var hasImage = false
    /// Its provider plays on another device (the server's words): nothing opened.
    private(set) var busy: String?
    @ObservationIgnored private var core: PlayerCore?
    /// The player's hold for the preview (`PlayerService.previewGate`): asked before opening, let go at the stop.
    @ObservationIgnored private var gate: (any ConnectionGate)?
    @ObservationIgnored private var pending: (variant: Variant, fallbacks: [Variant])?
    @ObservationIgnored private var cancellables = Set<AnyCancellable>()
    @ObservationIgnored private var debounce: Task<Void, Never>?
    @ObservationIgnored private var streamURL: URL?
    /// Reloads of the current channel after a source reset: one at most, then the placeholder stays.
    @ObservationIgnored private var resets = 0

    /// The surface of the preview, created with it.
    var videoView: AetherPlayerView { makeCore().videoView }

    /// Opens `variant` of channel `id` once the focus rests on it, on the provider the server says is free (`fallbacks`
    /// in its place when another device plays the first), else says who plays.
    func show(_ id: ContentID, variant: Variant, fallbacks: [Variant], gate: any ConnectionGate) {
        if id == channelID {
            // Not started yet: a fresher link (the channel's detail, asked at focus) replaces the list's.
            if debounce != nil { pending = (variant, fallbacks) }
            return
        }
        stop()
        self.gate = gate
        channelID = id
        resets = 0
        pending = (variant, fallbacks)
        debounce = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            guard let self, !Task.isCancelled, let pending else { return }
            debounce = nil
            gate.acquire(id, wanted: pending.variant, fallbacks: pending.fallbacks) { [weak self] outcome in
                guard let self, channelID == id else { return }
                switch outcome {
                case .granted(let v, _):
                    guard let url = v.streamURL else { return }
                    streamURL = url
                    start(url)
                case .busy(let message):
                    busy = message
                }
            }
        }
    }

    /// Synchronous: nothing of the preview is still connecting or playing when it returns.
    func stop() {
        debounce?.cancel(); debounce = nil
        core?.engine.volume = 0
        core?.stop()
        gate?.release()
        streamURL = nil
        pending = nil
        busy = nil
        channelID = nil
        hasImage = false
    }

    private func start(_ url: URL) {
        let core = makeCore()
        hasImage = false
        core.stop()
        // Its sound needs the session active; the player screen activates it the same way.
        try? AVAudioSession.sharedInstance().setActive(true)
        core.load(url, live: true, preview: true)
    }

    private func makeCore() -> PlayerCore {
        if let core { return core }
        let core = PlayerCore(ownsAudioSession: false)
        core.engine.volume = 0
        // Each sink hops to the next main-queue turn: `@Published` emits before it stores the value.
        core.engine.$hasFirstFrameReadyForDisplay
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in
                guard let self else { return }
                hasImage = $0 && channelID != nil
                // The sound comes with the picture, not while the stream is still connecting.
                self.core?.engine.volume = hasImage ? 1 : 0
            }
            .store(in: &cancellables)
        core.engine.liveSourceReset
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in
                guard let self, let streamURL, resets < 1 else { return }
                resets += 1
                start(streamURL)
            }
            .store(in: &cancellables)
        self.core = core
        return core
    }
}
