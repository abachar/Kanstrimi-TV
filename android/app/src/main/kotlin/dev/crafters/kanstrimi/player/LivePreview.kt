package dev.crafters.kanstrimi.player

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.annotation.OptIn
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import dev.crafters.kanstrimi.contract.Variant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val TAG = "kanstrimi.player"

/**
 * The side preview of the Direct screen, like the Apple app's `LivePreview`: a second ExoPlayer of its own, built
 * at the first `show`, muted until its first picture then heard. The account allows one connection, so whoever
 * starts a playback calls `stop()` first; the Direct screen stops it as soon as it is covered or left. A channel
 * shown again within the 400 ms debounce costs nothing. Like the player, it asks the server before it opens a stream
 * (its own session, `connection`), keeps the account while it shows and lets go at the stop; every provider taken by
 * another device: the server's message in place of the picture, nothing tried again. Its state is Compose state
 * for the screen.
 */
@OptIn(UnstableApi::class)
class LivePreview(context: Context, private val connection: ProviderConnection, private val scope: CoroutineScope) {
    private val context = context.applicationContext
    private val handler = Handler(Looper.getMainLooper())

    /** The player while a channel is shown, for the surface. */
    var player: ExoPlayer? by mutableStateOf(null)
        private set
    var channelId: String? by mutableStateOf(null)
        private set
    var hasImage: Boolean by mutableStateOf(false)
        private set
    /** The stream failed: the placeholder says so, nothing retried. */
    var failed: Boolean by mutableStateOf(false)
        private set
    /** With `failed`, the caption: the picture's codec (ExoPlayer only here), or who plays the provider; null for a plain failure. */
    var failedReason: String? by mutableStateOf(null)
        private set

    /** The variant wanted and those the server may grant instead, until the debounce runs out. */
    private var pending: Pair<Variant, List<Variant>>? = null
    private var job: Job? = null

    private val listener = object : Player.Listener {
        override fun onRenderedFirstFrame() {
            // The sound comes with the picture, not while the stream is still connecting.
            hasImage = channelId != null
            player?.volume = 1f
        }
        override fun onPlayerError(error: PlaybackException) {
            Log.w(TAG, "aperçu en échec ${error.errorCodeName}: ${error.message}")
            failed = true
            hasImage = false
            release()
            connection.release()
        }
        override fun onTracksChanged(tracks: Tracks) {
            val codec = ExoPlaybackEngine.unsupportedVideo(tracks) ?: return
            Log.w(TAG, "aperçu sans image possible : $codec")
            // The preview is ExoPlayer only; the player itself falls back to mpv for this picture.
            failedReason = "Aperçu indisponible · image en $codec, lisible en plein écran"
            failed = true
            hasImage = false
            handler.post { if (failed) { release(); connection.release() } }
        }
    }

    /**
     * Shows channel `id` in `wanted` after the debounce, or in one of `fallbacks` (`VariantChooser.fallbacks`) when
     * the server grants it instead; the same channel again only takes fresher variants while it waits.
     */
    fun show(id: String, wanted: Variant, fallbacks: List<Variant>) {
        if (id == channelId) {
            if (pending != null) pending = wanted to fallbacks
            return
        }
        stop()
        channelId = id
        pending = wanted to fallbacks
        job = scope.launch {
            delay(DEBOUNCE_MS)
            val (v, others) = pending ?: return@launch
            pending = null
            // Cancelled by `stop()` or another channel: a late answer opens nothing.
            when (val answer = connection.claim(id, v, others)) {
                is ProviderConnection.Answer.Busy -> {
                    connection.release()
                    failedReason = answer.message
                    failed = true
                }
                is ProviderConnection.Answer.Open -> {
                    val granted = answer.variantId?.let { g -> (listOf(v) + others).firstOrNull { it.id == g } } ?: v
                    val url = granted.streamUrl ?: return@launch
                    start(url)
                    connection.keep(id, granted.id)
                }
            }
        }
    }

    /** Synchronous: nothing of the preview is still connecting or playing when it returns, and the account is let go. */
    fun stop() {
        job?.cancel(); job = null
        pending = null
        release()
        connection.release()
        channelId = null
        hasImage = false
        failed = false
        failedReason = null
    }

    private fun start(url: String) {
        hasImage = false
        failed = false
        failedReason = null
        val p = player ?: build().also { player = it }
        p.volume = 0f
        p.stop()
        p.clearMediaItems()
        p.setMediaItem(MediaItem.fromUri(url))
        p.prepare()
        p.playWhenReady = true
        Log.i(TAG, "aperçu de $channelId")
    }

    private fun release() {
        player?.let {
            it.removeListener(listener)
            it.release()
        }
        player = null
    }

    private fun build(): ExoPlayer {
        val audio = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build()
        val p = ExoPlayer.Builder(context, ExoPlaybackEngine.FfmpegRenderersFactory(context))
            .setMediaSourceFactory(DefaultMediaSourceFactory(context).setDataSourceFactory(ExoPlaybackEngine.httpFactory()))
            // No audio focus: the preview is a window on the channel, not the playback.
            .setAudioAttributes(audio, false)
            .build()
        p.addListener(listener)
        return p
    }

    companion object {
        const val DEBOUNCE_MS = 400L
    }
}
