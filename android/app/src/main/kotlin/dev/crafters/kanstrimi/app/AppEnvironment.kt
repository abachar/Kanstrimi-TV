package dev.crafters.kanstrimi.app

import android.content.Context
import dev.crafters.kanstrimi.client.CatalogClient
import dev.crafters.kanstrimi.client.CatalogException
import dev.crafters.kanstrimi.client.HttpCatalogClient
import dev.crafters.kanstrimi.client.MockCatalogClient
import dev.crafters.kanstrimi.contract.Channel
import dev.crafters.kanstrimi.contract.Profile
import dev.crafters.kanstrimi.contract.ProfileSettings
import dev.crafters.kanstrimi.contract.ProfileSettingsPatch
import dev.crafters.kanstrimi.contract.Programme
import dev.crafters.kanstrimi.contract.ServerInfo
import dev.crafters.kanstrimi.contract.Variant
import dev.crafters.kanstrimi.player.ExoPlaybackEngine
import dev.crafters.kanstrimi.player.FallbackPlaybackEngine
import dev.crafters.kanstrimi.player.MpvPlaybackEngine
import dev.crafters.kanstrimi.player.LivePreview
import dev.crafters.kanstrimi.player.PlayerService
import dev.crafters.kanstrimi.player.PreferencesQueueStore
import dev.crafters.kanstrimi.player.ProviderConnection
import dev.crafters.kanstrimi.player.ProgressQueue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex

/** The services every screen shares: preferences, the device, the client (the server or the demo), the server's info. */
class AppEnvironment(context: Context) {
    val preferences = Preferences(context)
    val device = DeviceStore(context)
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val mock = MockCatalogClient(context.assets)
    private var http: HttpCatalogClient = makeHttp(preferences.serverUrl.value)

    /** The server, or the demo client when the preference says so. */
    val client: CatalogClient get() = if (preferences.useMock.value) mock else http

    /** Bumped once the final report of a playback reached the server (or the offline queue): the home reloads on it. */
    private val _progressRevision = MutableStateFlow(0)
    val progressRevision: StateFlow<Int> = _progressRevision.asStateFlow()

    /** Bumped when the app comes back after more than ten minutes away: the home and the Direct reload on it. */
    private val _resumeRevision = MutableStateFlow(0)
    val resumeRevision: StateFlow<Int> = _resumeRevision.asStateFlow()
    private val absence = AbsenceClock()

    fun sceneBecame(active: Boolean) {
        if (absence.became(active)) _resumeRevision.value += 1
    }

    /** A `kanstrimi://` link, once the device is paired: a sheet above the tab, or a title played where it was left. */
    fun handle(link: DeepLink) {
        if (!device.isPaired) return
        when (link) {
            is DeepLink.Open -> { if (player.isPresented) player.stop(); open(link.id) }
            is DeepLink.Play -> if (link.id.startsWith("live:")) scope.launch { watchChannel(link.id) } else player.play(link.id)
        }
    }

    /**
     * One stream per provider account in the home: the player and the Direct's preview each hold theirs through the
     * server (`/player/connections`), a session each, their requests in order.
     */
    private val connectionLock = Mutex()

    /** The engines (ExoPlayer, mpv behind it for what ExoPlayer cannot decode) and the player service, the one entry point of every « Lecture ». */
    val playerEngine = FallbackPlaybackEngine(ExoPlaybackEngine(context), MpvPlaybackEngine(context))
    val player = PlayerService(
        client = { client }, preferences = preferences, engine = playerEngine, scope = scope,
        progressQueue = ProgressQueue(PreferencesQueueStore(context)),
        notify = { notify(it) }, onProgressReported = { _progressRevision.value += 1 },
        connection = ProviderConnection({ client }, scope, connectionLock),
    )

    /** The Direct: the channel details asked at selection, the channels watched lately, the side preview of the Direct screen. */
    val channelCache = ChannelCache(client = { client }, scope = scope)
    val recentChannels = RecentChannels()
    val livePreview = LivePreview(context, ProviderConnection({ client }, scope, connectionLock), scope)

    /** The tab selected and what each tab pushed above itself. */
    val navigator = Navigator()

    /** `debug.search` (MainActivity): the query the search screen starts with, read once. */
    var debugSearch: String? = null

    /** `debug.variants` (MainActivity): the sheet pushed by `debug.open` shows its variants at once, read once. */
    var debugVariants: Boolean = false

    private val _info = MutableStateFlow<ServerInfo?>(null)
    val info: StateFlow<ServerInfo?> = _info.asStateFlow()

    /** A message shown a few seconds over everything (an action that failed outside its screen). */
    private val _notice = MutableStateFlow<String?>(null)
    val notice: StateFlow<String?> = _notice.asStateFlow()

    init {
        scope.launch { preferences.serverUrl.collect { http = makeHttp(it) } }
    }

    private fun makeHttp(url: String) = HttpCatalogClient(
        url, token = { device.token.value }, profileId = { device.profileId.value },
        onUnauthorized = {
            scope.launch {
                device.forget("Le serveur a refusé le jeton de cet appareil : il a été retiré depuis l'admin. Vos favoris et vos reprises sont conservés côté serveur ; il suffit de l'ajouter à nouveau.")
                _info.value = null
            }
        },
        onUnknownProfile = { scope.launch { handleUnknownProfile() } },
    )

    // MARK: - Profiles

    /** `GET /profiles`: the household; empty until it answered. */
    private val _profiles = MutableStateFlow<List<Profile>>(emptyList())
    val profiles: StateFlow<List<Profile>> = _profiles.asStateFlow()
    private val _profilesLoaded = MutableStateFlow(false)
    val profilesLoaded: StateFlow<Boolean> = _profilesLoaded.asStateFlow()
    /** Moves when the profile changes: the tabs start again, every screen reloads through the new eyes. */
    private val _profileRevision = MutableStateFlow(0)
    val profileRevision: StateFlow<Int> = _profileRevision.asStateFlow()

    /** The profile this device is on, among those the server knows. */
    fun profile(): Profile? = _profiles.value.firstOrNull { it.id == device.profileId.value }

    /** Asked at launch, at each opening of the Profil screen and after a long absence: a profile created meanwhile appears. */
    suspend fun loadProfiles() {
        if (!device.isPaired) return
        val list = runCatching { client.profiles() }.getOrNull()?.takeIf { it.isNotEmpty() } ?: return
        _profiles.value = list
        _profilesLoaded.value = true
        if (device.profileId.value != null && profile() == null) device.choose(null) // deleted since: ask again
        if (device.profileId.value == null && list.size == 1) device.choose(list[0].id) // nothing to ask
        mock.profileId = device.profileId.value
    }

    /** The profile this device is on from now on; the player stops, the tabs start again for it. */
    fun select(profile: Profile) {
        if (profile.id == device.profileId.value) return
        if (player.isPresented) player.stop()
        livePreview.stop()
        device.choose(profile.id)
        mock.profileId = profile.id
        navigator.reset()
        _profileRevision.value += 1
        scope.launch { loadInfo() }
    }

    /** `unknown_profile` anywhere: the profile was deleted in the admin; the household is asked again. */
    private suspend fun handleUnknownProfile() {
        if (device.profileId.value == null) return
        device.choose(null)
        mock.profileId = null
        loadProfiles()
    }

    suspend fun loadInfo() {
        if (!device.isPaired) return
        runCatching { _info.value = client.info() }
        _info.value?.profile?.settings?.let(preferences::setSettings)
    }

    /** Réglages › Lecture: the profile's settings, applied here at once and sent to the server; put back when it refuses them. */
    suspend fun updateSettings(change: (ProfileSettings) -> ProfileSettings) {
        val before = preferences.settings
        val next = change(before)
        if (next == before) return
        preferences.setSettings(next)
        val profile = attempt("Réglage") { client.updateSettings(ProfileSettingsPatch(next)) }
        if (profile != null) {
            preferences.setSettings(profile.settings)
            _info.value = _info.value?.copy(profile = profile)
        } else {
            preferences.setSettings(before)
        }
    }

    /** Runs an action that may fail outside its screen: the failure is said in a notice, nothing thrown. */
    suspend fun <T> attempt(action: String, block: suspend () -> T): T? = try {
        block()
    } catch (e: CatalogException.Unauthorized) {
        null
    } catch (e: CatalogException) {
        notify("$action impossible · ${e.message}")
        null
    }

    /** Opens a title's sheet, or a saga's screen, above the selected tab. A channel plays. */
    fun open(id: String) {
        when {
            id.startsWith("saga:") -> navigate(Route.Saga(id))
            id.startsWith("live:") -> scope.launch { watchChannel(id) }
            else -> navigate(Route.Detail(id))
        }
    }

    // MARK: - Direct

    /**
     * The variant a channel is shown in: the one playing, else the one it would start in (remembered for it, else
     * the best). Its quality and language are the channel's badges, its guide the one shown.
     */
    fun liveVariant(channel: Channel): Variant? =
        if (player.channel?.id == channel.id) player.variant else player.startChoice(channel.id, channel.variants, channel.remembered)

    /** A channel's guide as the app shows it, `liveVariant`'s: a variant may have its own (« M6 4K »). */
    fun guide(channel: Channel): Channel.Guide = LiveGuide.guide(channel, liveVariant(channel))

    /** What a channel shows now, wherever it is drawn: the detail received while its programme airs, else its list's guide. */
    fun nowPlaying(channel: Channel): Programme? = LiveGuide.nowPlaying(channel, channelCache.latest(channel.id), liveVariant(channel))

    /** Asks the channel's detail when nothing on air is known, unless the server says it has no guide. */
    suspend fun loadNowPlaying(channel: Channel) {
        if (nowPlaying(channel) != null || guide(channel).hasEpg == false) return
        channelCache.channel(channel.id)
    }

    /**
     * Plays a channel from a card (the search, the home, a link): its detail gives its variants, the zapping order is
     * the channel alone. The side preview of the Direct is cut first: the account allows one connection.
     */
    suspend fun watchChannel(id: String) {
        livePreview.stop()
        val channel = attempt("Lecture") { client.channel(id) } ?: return
        player.playChannel(channel, order = listOf(channel))
        recentChannels.record(channel)
    }

    fun navigate(route: Route) = navigator.push(route)

    fun notify(message: String) {
        _notice.value = message
        scope.launch {
            kotlinx.coroutines.delay(4000)
            if (_notice.value == message) _notice.value = null
        }
    }

    suspend fun unpair() {
        device.code.value?.let { code -> runCatching { client.deleteDevice(code) } }
        device.forget(null)
        _info.value = null
    }
}
