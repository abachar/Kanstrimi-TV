import Foundation

/// What a player may open, as the server decided: the variant (the one wanted, or one listed after it on a free
/// provider, `notice` saying why), or nothing, every provider being in use on another device (`busy`, who plays).
nonisolated enum ConnectionOutcome: Equatable, Sendable {
    case granted(Variant, notice: String?)
    case busy(String)
}

/// One stream at a time per provider account, across the devices of the home: a second one gets everyone blocked by
/// the provider for a while. Each player (the big video, the vignette, the Direct preview) asks before it opens a
/// stream. `ProviderLease` in the app; the tests answer at once.
protocol ConnectionGate: AnyObject {
    /// Asks for `wanted`, else one of `fallbacks` in that order, then calls `done` with what to open. `done` is never
    /// called once a later `acquire` or a `release` was made: a late answer never opens a stream.
    func acquire(_ id: ContentID, wanted: Variant, fallbacks: [Variant], done: @escaping (ConnectionOutcome) -> Void)
    /// The player stopped: its provider is free.
    func release()
}

/// A player's hold on a provider account, kept by the server (`PUT /connections/{session}`): asked before each
/// stream, asked again every 30 s while it is open (the server lets go after 90 s of silence), let go at the stop.
/// The server unreachable, or silent for `patience`: the stream opens anyway, it cannot arbitrate. Its calls go out
/// one after the other, so a release never lands after the next ask.
final class ProviderLease: ConnectionGate {
    static let heartbeat: Duration = .seconds(30)
    /// A server this slow says nothing in time: the stream opens rather than waiting for the network's own timeout.
    static let patience: Duration = .seconds(5)

    private let client: CatalogClient
    /// This player's own, for the app's lifetime.
    let session = UUID().uuidString.lowercased()
    private var generation = 0
    /// The last `acquire` answered (by the server or by `patience`): the other one is dropped.
    private var answered = 0
    private var held: (id: ContentID, variant: String)?
    /// Something was asked since the last release, answered or not: the server may hold an account for it.
    private var engaged = false
    private var ticker: Task<Void, Never>?
    private var tail: Task<Void, Never>?

    init(client: CatalogClient) {
        self.client = client
    }

    func acquire(_ id: ContentID, wanted: Variant, fallbacks: [Variant], done: @escaping (ConnectionOutcome) -> Void) {
        generation += 1
        let mine = generation
        ticker?.cancel(); ticker = nil
        engaged = true
        let listed = [wanted] + fallbacks
        let finish: (ConnectionOutcome) -> Void = { [weak self] outcome in
            guard let self, mine == generation, answered != mine else { return }
            answered = mine
            if case .granted(let v, _) = outcome { hold(id, variant: v.id) } else { held = nil }
            done(outcome)
        }
        let late = Task {
            try? await Task.sleep(for: Self.patience)
            if !Task.isCancelled { finish(.granted(wanted, notice: nil)) }
        }
        serial { [client, session] in
            let outcome: ConnectionOutcome
            do {
                let answer = try await client.connect(session: session, id: id, variants: listed.map(\.id))
                outcome = .granted(listed.first { $0.id == answer.variant } ?? wanted, notice: answer.notice)
            } catch CatalogError.busy(let message) {
                outcome = .busy(message)
            } catch {
                outcome = .granted(wanted, notice: nil)
            }
            late.cancel()
            finish(outcome)
        }
    }

    func release() {
        generation += 1
        ticker?.cancel(); ticker = nil
        held = nil
        guard engaged else { return }
        engaged = false
        serial { [client, session] in try? await client.disconnect(session: session) }
    }

    private func hold(_ id: ContentID, variant: String) {
        held = (id, variant)
        let mine = generation
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.heartbeat)
                guard let self, !Task.isCancelled, mine == generation, let held else { return }
                // The answer changes nothing: the stream open stays as it is.
                serial { [client, session] in _ = try? await client.connect(session: session, id: held.id, variants: [held.variant]) }
            }
        }
    }

    /// Runs `op` once the calls before it have been answered.
    private func serial(_ op: @escaping () async -> Void) {
        let previous = tail
        tail = Task {
            await previous?.value
            await op()
        }
    }
}
