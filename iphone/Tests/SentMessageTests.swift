
import CryptoKit
import EngineKit
import Foundation
import PiModels
import Testing
@testable import pi2

/// Where a message the person sent from the phone goes, in every ending (#1284): shown in the conversation as sent, shown
/// where it was written as kept in the Outbox, or refused with words; never held out of sight and sent later by itself.
@MainActor
@Suite(.serialized)
struct SentMessageTests {
    // MARK: - A line that waits for a channel

    @Test func aLineWaitingForAChannelGoesWithItsSessionNotIntoALaterOne() async throws {
        // A line the client wrote while the session had no channel waits to be sent on the next channel that carries
        // that session. The Face ID session ends before one does (a minute away, the lock): the line was that session's.
        // Kept, it went at the first attach of the next session, whenever that came, with no call waiting for its answer.
        let paired = try await ConnectionTests.paired(TestMac.Rules(takesMessages: true))
        defer { paired.mac.stop() }
        let (app, transport, connection) = try await ConnectionTests.attached(paired)
        defer { connection.stop() }

        // The Mac out of reach: the channel drops, and no attach after it is answered.
        paired.mac.rules.withLock { $0.unanswered = .max }
        paired.mac.dropChannels()
        #expect(await Wait.until { !ConnectionTests.isConnected(connection) })
        #expect(app.engine.status == .connected, "the session's transport is still attached: what is sent now waits for a channel")
        let stale = "written-in-the-first-session"
        var line = try JSONSerialization.data(withJSONObject: [
            "id": 9_999, "method": "submit",
            "params": ["id": 1, "text": "typed while the channel was down", "mode": "queue", "requestId": stale] as [String: Any],
        ])
        line.append(0x0A)
        transport.send(line)

        // The Face ID session ends; a later one opens and attaches afresh.
        connection.stop()
        #expect(transport.ended != nil)
        paired.mac.rules.withLock { $0.unanswered = 0 }
        let next = connection.transport()
        #expect(next !== transport, "a new session, on a transport of its own")
        app.start(next, as: .connecting)
        connection.start()
        #expect(await Wait.until { ConnectionTests.isConnected(connection) && app.engine.status == .connected })

        // A message of the new session, sent after its attach: once the Mac has answered it, anything sent before it on
        // that channel has come too.
        let outcome = ConnectionTests.submit("typed in the next session", through: app)
        #expect(await Wait.until { outcome() != nil })
        #expect(outcome() == .sent)
        let submits = paired.mac.state.withLock { $0.submits }
        #expect(!submits.contains(stale), "the first session's line never reached the Mac in the next: \(submits)")
        #expect(submits.count == 1, "only the new session's message: \(submits)")
    }

    /// `stop()` forgets the session's waiting lines by itself (#1254, item 122, from #1287's read). In the test above the
    /// client is on the session's transport, so its end at `stop()` closes the client, which lets the transport go
    /// (`EngineSession.retry`), and `cancelled(_:)` empties the lines too: either alone passes it. Here no client was
    /// started on the transport, so its end tells nobody and `cancelled(_:)` is never called: only `stop()` itself can
    /// forget the line.
    @Test func aLineWaitingForAChannelGoesAtStopWithNoClientToLetItGo() async throws {
        let paired = try await ConnectionTests.paired(TestMac.Rules(takesMessages: true))
        defer { paired.mac.stop() }
        let connection = try ConnectionTests.connection(paired)
        defer { connection.stop() }
        let transport = connection.transport()
        connection.start()
        #expect(await Wait.until { ConnectionTests.isConnected(connection) && transport.isAttached })

        paired.mac.rules.withLock { $0.unanswered = .max }
        paired.mac.dropChannels()
        #expect(await Wait.until { !ConnectionTests.isConnected(connection) })
        let stale = "written-with-no-client"
        var line = try JSONSerialization.data(withJSONObject: [
            "id": 9_999, "method": "submit",
            "params": ["id": 1, "text": "waits for a channel", "mode": "queue", "requestId": stale] as [String: Any],
        ])
        line.append(0x0A)
        transport.send(line)

        connection.stop()
        #expect(transport.ended != nil)
        paired.mac.rules.withLock { $0.unanswered = 0 }
        let next = connection.transport()
        #expect(next !== transport)
        let app = AppSession()
        app.start(next, as: .connecting)
        connection.start()
        #expect(await Wait.until { ConnectionTests.isConnected(connection) && app.engine.status == .connected })
        let outcome = ConnectionTests.submit("typed in the next session", through: app)
        #expect(await Wait.until { outcome() != nil })
        #expect(outcome() == .sent)
        let submits = paired.mac.state.withLock { $0.submits }
        #expect(!submits.contains(stale), "the stopped session's line never reached the Mac: \(submits)")
        #expect(submits.count == 1, "\(submits)")
    }

    @Test func aLineWaitingForAChannelGoesWithTheCallsTheClientLetGo() async throws {
        // The channel drops; a message is sent and waits for a channel; the Mac is out of reach, and the client moves to
        // the store's last state, which fails the call and sends the message again into the Outbox (#1254). The person
        // takes it out of the Outbox. The same session then resumes: what waited for a channel was the failed call's, and
        // must not reach the Mac there.
        let (store, outbox, folder) = openStore()
        defer { try? folder.remove() }
        let paired = try await ConnectionTests.paired(TestMac.Rules(takesMessages: true))
        defer { paired.mac.stop() }
        let (app, transport, connection) = try await ConnectionTests.attached(paired)
        defer { connection.stop() }

        paired.mac.rules.withLock { $0.unanswered = .max }
        paired.mac.dropChannels()
        #expect(await Wait.until { !ConnectionTests.isConnected(connection) })
        let outcome = ConnectionTests.submit("typed as the channel dropped", through: app)
        try await Task.sleep(for: .milliseconds(200))
        #expect(outcome() == nil, "it waits for a channel")

        app.start(CachedTransport(store.cache, outbox: outbox), as: .outOfReach(lastSeen: nil))
        #expect(await Wait.until { outcome() != nil })
        #expect(outcome() == .sent, "sent again, into the Outbox")
        let item = try #require(outbox.items.first)
        let request = try #require(item.parameters["requestId"] as? String)
        try outbox.remove(item.id)

        // The Mac back: the session resumes on the same transport, and the client goes back to it.
        paired.mac.rules.withLock { $0.unanswered = 0 }
        #expect(await Wait.until { ConnectionTests.isConnected(connection) })
        #expect(connection.transport() === transport, "the same session")
        app.start(transport, as: .connected(.direct, relayReachable: false))
        #expect(await Wait.until { app.engine.status == .connected })
        let later = ConnectionTests.submit("typed once it was back", through: app)
        #expect(await Wait.until { later() != nil })
        #expect(later() == .sent)
        let submits = paired.mac.state.withLock { $0.submits }
        #expect(!submits.contains(request), "the message taken out of the Outbox never reached the Mac: \(submits)")
        #expect(submits.count == 1, "\(submits)")
    }

    // MARK: - A message the Outbox keeps

    private func openStore() -> (PhoneStore, Outbox, StoreFolder) {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        return (store, Outbox(store: store), folder)
    }

    private func status(_ app: AppSession, _ outbox: Outbox, conversation: Int = 9) -> ConversationStatus {
        ConversationStatus.make(
            conversationID: conversation, state: nil, agentName: "Orchestrator", outgoing: app.engine.outgoing[conversation] ?? [],
            connected: app.engine.status == .connected, inbox: [], needs: [], archivedInLibrary: false, models: [], kept: outbox.items
        )
    }

    @Test func aMessageTheOutboxKeepsShowsWhereItWasWrittenUntilTheMacTakesIt() async throws {
        let (store, outbox, folder) = openStore()
        defer { try? folder.remove() }
        // The Mac out of reach: the client is on the store's last state, and what is written goes to the Outbox.
        let app = AppSession()
        app.start(CachedTransport(store.cache, outbox: outbox), as: .outOfReach(lastSeen: nil))
        #expect(await Wait.until { app.engine.status == .connected })

        let requests = ConversationRequests(engine: app.engine, conversationID: 9)
        let sent = await requests.send("Hello while you sleep", pictures: [], steer: false)
        #expect(sent == .sent, "kept: nothing goes back to the field")
        let item = try #require(outbox.items.first)
        #expect(item.kind == .message && item.conversation == 9 && item.isPending)

        // Above the field, where it was written: kept, not "Sent". The client's own chip for it, which it lets go a few
        // seconds after the Outbox's answer, is not shown beside it.
        let kept = ConversationStatus.Chip(id: "kept-\(item.id)", kind: .kept(.waiting), label: "Waiting for your Mac", summary: "Hello while you sleep")
        #expect(status(app, outbox).chips == [kept])
        #expect(await Wait.until { app.engine.outgoing[9] == nil }, "the client lets its own chip go")
        #expect(status(app, outbox).chips == [kept], "and the Outbox's stays")
        #expect(status(app, outbox, conversation: 10).chips.isEmpty, "only in the conversation it was written to")

        // Asked to tell the person when it is answered, it is kept the same way, and said so, not "may have been sent".
        #expect(await requests.send("And tell me", pictures: [], steer: false, tellWhenAnswered: true) == .sent)
        #expect(status(app, outbox).chips.map(\.label) == ["Waiting for your Mac", "Waiting for your Mac"])
        try outbox.remove(try #require(outbox.items.last).id)

        // In the relay's mailbox, then refused by the Mac's receipt: each says so where it was written.
        let mac = StoreOutboxTests.StandInMac()
        mac.otherwise = .mailbox
        _ = await outbox.send(through: mac)
        #expect(status(app, outbox).chips.map(\.kind) == [.kept(.inRelay)])
        #expect(status(app, outbox).chips.map(\.label) == ["Left in pi²’s relay for your Mac"])
        outbox.receipt(for: item.id, taken: false, why: "No longer waiting.")
        #expect(status(app, outbox).chips.map(\.kind) == [.kept(.notSent)])
        #expect(status(app, outbox).chips.map(\.label) == ["Not sent"])

        // Refused, it is counted as not sent; the line's own count of what lies in the relay is the next test's.
        #expect(RootView.outboxShows(outbox.items))

        // Sent again and taken: it leaves the Outbox, and its chip goes; the conversation shows it from then on.
        try outbox.sendAgain(item.id)
        mac.otherwise = .takes
        _ = await outbox.send(through: mac)
        #expect(outbox.items.isEmpty)
        #expect(status(app, outbox).chips.isEmpty)
    }

    @Test func aMessageLeftInTheMacsMailboxIsCountedByTheOutboxsLine() async throws {
        // As the owner saw it on a phone (#1284): the Mac out of reach, the relay ready, a message kept and put in the
        // Mac's mailbox. Until the Mac's receipt, the Outbox's line under the projects list shows and counts it, in words
        // that say only what the phone knows: it left it there.
        let (store, outbox, folder) = openStore()
        defer { try? folder.remove() }
        let app = AppSession()
        app.start(CachedTransport(store.cache, outbox: outbox), as: .outOfReach(lastSeen: nil))
        #expect(await Wait.until { app.engine.status == .connected })
        #expect(await ConversationRequests(engine: app.engine, conversationID: 9).send("Outbox test", pictures: [], steer: false) == .sent)
        #expect(RootView.outboxShows(outbox.items))
        #expect(OutboxLine.words(waiting: outbox.waitingCount, notSent: 0, inRelay: outbox.inRelayCount) == "Outbox: 1 waits for your Mac")

        let mac = StoreOutboxTests.StandInMac()
        mac.otherwise = .mailbox
        _ = await outbox.send(through: mac)
        let item = try #require(outbox.items.first)
        #expect(item.state != .waiting && !item.isPending, "in the mailbox: nothing more is sent of it")
        #expect(RootView.outboxShows(outbox.items), "the line still shows")
        #expect(outbox.waitingCount == 0 && outbox.inRelayCount == 1)
        #expect(OutboxLine.words(waiting: outbox.waitingCount, notSent: 0, inRelay: outbox.inRelayCount) == "Outbox: 1 left in pi²’s relay for your Mac")
        #expect(OutboxLine.words(waiting: 1, notSent: 1, inRelay: 2) == "Outbox: 1 waits for your Mac, 2 left in pi²’s relay for your Mac, 1 not sent")

        // The Mac's receipt says it took it: gone from the Outbox, and the line with it.
        outbox.receipt(for: item.id, taken: true)
        #expect(outbox.items.isEmpty)
        #expect(!RootView.outboxShows(outbox.items))
    }
}
