import Foundation
import Testing
@testable import kanstrimi

/// `ProviderLease` over the demo client: what it asks the server, and what it lets the player open.
@MainActor
struct ProviderLeaseTests {
    let client: MockCatalogClient
    let lease: ProviderLease

    init() {
        let scenario = MockScenario()
        scenario.latency = 0
        client = MockCatalogClient(scenario: scenario)
        lease = ProviderLease(client: client)
    }

    private static func variant(_ id: String, provider: Int) -> Variant {
        Variant(id: id, language: .vf, quality: .hd, provider: Provider(id: "xtream-\(provider)", name: "Fournisseur \(provider)", kind: "xtream", rank: provider),
                name: id, streamURL: URL(string: "http://provider.test/live/u/p/\(id).ts")!)
    }

    /// The outcome `acquire` calls back with, or nil when it never does within a second.
    private func acquire(_ wanted: Variant, _ fallbacks: [Variant] = []) async -> ConnectionOutcome? {
        var outcome: ConnectionOutcome?
        lease.acquire(ContentID("live:fr-tf1"), wanted: wanted, fallbacks: fallbacks) { outcome = $0 }
        for _ in 0..<100 where outcome == nil { try? await Task.sleep(for: .milliseconds(10)) }
        return outcome
    }

    @Test("Demande la variante voulue puis ses replis, sous la session du lecteur, et ouvre celle que le serveur rend")
    func grantsWhatTheServerSays() async {
        let a = Self.variant("a", provider: 1), b = Self.variant("b", provider: 2)
        client.connectAnswer = { _ in Connection(variant: "b", notice: "Fournisseur 1 est pris.") }
        #expect(await acquire(a, [b]) == .granted(b, notice: "Fournisseur 1 est pris."))
        #expect(client.connects.map(\.variants) == [["a", "b"]])
        #expect(client.connects.first?.session == lease.session)
        #expect(client.connects.first?.id == ContentID("live:fr-tf1"))
    }

    @Test("Tous pris : le message du serveur")
    func busy() async {
        client.connectAnswer = { _ in throw CatalogError.busy("Fournisseur 1 est déjà pris.") }
        #expect(await acquire(Self.variant("a", provider: 1)) == .busy("Fournisseur 1 est déjà pris."))
    }

    @Test("Serveur injoignable : la variante voulue s'ouvre quand même")
    func offlineOpensAnyway() async {
        client.scenario.offline = true
        let a = Self.variant("a", provider: 1)
        #expect(await acquire(a) == .granted(a, notice: nil))
    }

    @Test("Relâché avant la réponse : rien ne s'ouvre, et le serveur l'apprend après la demande")
    func releaseBeforeTheAnswer() async throws {
        let a = Self.variant("a", provider: 1)
        var late: ConnectionOutcome?
        lease.acquire(ContentID("live:fr-m6"), wanted: a, fallbacks: []) { late = $0 }
        lease.release()
        for _ in 0..<100 where client.disconnects.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(late == nil)
        #expect(client.connects.count == 1)
        #expect(client.disconnects == [lease.session])
    }

    @Test("Relâché sans rien avoir demandé : rien ne part")
    func releaseAloneSendsNothing() async throws {
        lease.release()
        try await Task.sleep(for: .milliseconds(50))
        #expect(client.disconnects.isEmpty)
    }
}
