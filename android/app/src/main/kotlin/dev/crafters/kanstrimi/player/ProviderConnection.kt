package dev.crafters.kanstrimi.player

import android.util.Log
import dev.crafters.kanstrimi.client.CatalogClient
import dev.crafters.kanstrimi.client.CatalogException
import dev.crafters.kanstrimi.contract.Variant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID

private const val TAG = "kanstrimi.player"

/**
 * One player's hold on a provider account, `PUT` / `DELETE /player/connections/{session}`. An account allows one
 * stream at a time: a second one, from another device of the home, gets everyone blocked by the provider for a while.
 * So a player asks before it opens a stream (`claim`), asks again every 30 s while it has one open (`keep`: the
 * server forgets a session silent for 90 s), and lets go when it stops (`release`). The player and the Direct's
 * preview have a session each; they share `lock`, so their requests leave in the order they were made (the preview
 * let go before the player asks).
 */
class ProviderConnection(
    private val client: () -> CatalogClient,
    private val scope: CoroutineScope,
    private val lock: Mutex = Mutex(),
    /** Chosen here, stable for the life of the app, `[A-Za-z0-9-]{8,64}`. */
    val session: String = UUID.randomUUID().toString(),
) {
    sealed interface Answer {
        /** Open `variantId`, one of those asked (null: the one wanted, the server could not decide); `notice`: why another one. */
        data class Open(val variantId: String?, val notice: String?) : Answer
        /** Every provider asked for plays on another device: nothing opens, `message` says who plays. */
        data class Busy(val message: String) : Answer
    }

    private var held = false
    private var renewal: Job? = null

    /**
     * Asks for `wanted`, then `fallbacks` in that order. The server unreachable, slow or failing: `Open(null)`, the
     * wanted one plays anyway (nobody can arbitrate). Cancelled with the caller: a late answer opens nothing.
     */
    suspend fun claim(contentId: String, wanted: Variant, fallbacks: List<Variant>): Answer {
        renewal?.cancel(); renewal = null
        held = true
        val ids = listOf(wanted.id) + fallbacks.map { it.id }
        return try {
            val granted = withTimeoutOrNull(CLAIM_TIMEOUT_MS) { lock.withLock { client().claimConnection(session, contentId, ids) } }
            if (granted == null) Log.i(TAG, "connexion : pas de réponse du serveur, lecture de la variante voulue")
            Answer.Open(granted?.variant, granted?.notice)
        } catch (e: CatalogException.Busy) {
            Answer.Busy(e.message ?: "Ce fournisseur est déjà pris sur un autre appareil.")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.i(TAG, "connexion non accordée (${e.message}), lecture de la variante voulue")
            Answer.Open(null, null)
        }
    }

    /** The stream of `variantId` is open: asked again every 30 s, the answer ignored (what plays never changes on it). */
    fun keep(contentId: String, variantId: String) {
        renewal?.cancel()
        renewal = scope.launch {
            while (true) {
                delay(RENEW_INTERVAL_MS)
                try {
                    lock.withLock { client().claimConnection(session, contentId, listOf(variantId)) }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Busy or unreachable: the stream keeps playing, the next ask may hold the account again.
                }
            }
        }
    }

    /** The player stopped: no more asks, and the server told, once, in order with the other requests. */
    fun release() {
        renewal?.cancel(); renewal = null
        if (!held) return
        held = false
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                lock.withLock { client().releaseConnection(session) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // The server forgets a silent session after 90 s anyway.
            }
        }
    }

    companion object {
        const val RENEW_INTERVAL_MS = 30_000L
        /** Past this the server is taken as unreachable: the wanted variant plays rather than a long wait. */
        const val CLAIM_TIMEOUT_MS = 5_000L
    }
}
