
import CryptoKit
import Foundation
import RemoteKit
import Testing
@testable import pi2

/// Face ID's fallback mode and the mailbox (#1254, item 64): where each presence signature asks Face ID (4.3,
/// `PresenceSession.Mode.checkPerConnection`), each item put in the Mac's mailbox asks it too. A round the person did not
/// start (the relay coming ready, the Mac's word changing, a retry) then puts nothing; only what the person asked for
/// just now goes (writing it, sending it again, Send now, a notification's button), once. Outside the mode, rounds put
/// what waits as before.
@MainActor
@Suite(.serialized)
struct OutboxFaceIDTests {
    private func putIDs(_ relay: MailboxRelay) -> [String] {
        relay.puts.withLock { $0.map(\.id) }
    }

    /// **In the fallback mode an automatic round puts nothing and asks nothing; the person's act puts what it asked for.**
    @Test func inTheFallbackModeOnlyThePersonsActPutsInTheMailbox() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        // The Mac out of reach, and an item written a while ago: no act of the person's is under way.
        phone.paired.mac.stop()
        let earlier = try phone.outbox.add("abort", ["id": 1])
        phone.clock.advance(Outbox.askedFor + 1)

        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false))
        let (connection, _) = try MailboxTests.connection(phone, relay: relay)
        connection.putsAskFaceID = { true }
        connection.start()
        defer { connection.stop() }

        // The relay ready and the Mac away: the rounds that follow put nothing, nor hand the item to the courier, whose
        // seal is the presence signature that asks Face ID. The Outbox's screen offers Send now.
        #expect(await Wait.until(90) { phone.outbox.putsWaitForThePerson }, "\(connection.connection)")
        try await Task.sleep(for: .seconds(1))
        #expect(putIDs(relay).isEmpty, "an automatic round puts nothing")
        #expect(phone.outbox.items.map(\.state) == [.waiting] && phone.outbox.items.first?.mailbox == nil)
        let signed = phone.software.softwarePresence.signed.withLock { $0.count }

        // The person writes: what they wrote goes, signed once, and the earlier item still waits.
        let written = try phone.outbox.add("abort", ["id": 2])
        #expect(await Wait.until { putIDs(relay) == [written.id] })
        try await Task.sleep(for: .milliseconds(500))
        #expect(putIDs(relay) == [written.id], "only what the person asked for")
        #expect(phone.software.softwarePresence.signed.withLock { $0.count } == signed + 1)
        #expect(phone.outbox.items.first { $0.id == earlier.id }?.state == .waiting)

        // Send now on the earlier one: it goes, signed once.
        try phone.outbox.sendNow(earlier.id)
        #expect(await Wait.until { putIDs(relay) == [written.id, earlier.id] })
        #expect(phone.software.softwarePresence.signed.withLock { $0.count } == signed + 2)
        #expect(phone.outbox.items.allSatisfy { if case .inMailbox = $0.state { $0.askedAt == nil } else { false } }, "each act spent")
        #expect(throws: StoreError.self) { try phone.outbox.sendNow(earlier.id) }
    }

    /// **A put that went unanswered goes again with no Face ID** (#1254, item 64, S1 of #1330's security read): its mark
    /// is spent as it is handed over, but the bytes sealed for it are kept for the launch (`MailboxSealed`), and a put
    /// again sends them with no new signature, so a round the person did not start puts it again, signing nothing. One
    /// with no sealed copy kept still waits for the person. Puts ask Face ID whether or not the Mac is away, which the
    /// Outbox is told, so that its screen offers Send now on what is marked for the relay.
    @Test func inTheFallbackModeAPutAgainOfWhatWasSealedSignsNothing() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        phone.paired.mac.stop()
        let earlier = try phone.outbox.add("abort", ["id": 1])
        phone.clock.advance(Outbox.askedFor + 1)

        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false, refusePuts: "mailbox-full"))
        let (connection, _) = try MailboxTests.connection(phone, relay: relay)
        connection.putsAskFaceID = { true }
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(90) { phone.outbox.putsWaitForThePerson }, "\(connection.connection)")
        #expect(phone.outbox.putsAskFaceID)
        let signed = phone.software.softwarePresence.signed.withLock { $0.count }

        // The person writes; the relay refuses the put, which may have stored it (#1254, item 31): marked, the mark spent.
        let written = try phone.outbox.add("abort", ["id": 2])
        #expect(await Wait.until { phone.outbox.items.first { $0.id == written.id }.map { $0.mailbox == true && $0.tries >= 1 } == true })
        #expect(phone.outbox.items.first { $0.id == written.id }?.askedAt == nil)
        #expect(phone.software.softwarePresence.signed.withLock { $0.count } == signed + 1)

        // The relay takes puts again; the connection's retry, nobody's act, puts the same bytes, signing nothing.
        relay.script.withLock { $0.refusePuts = nil }
        #expect(await Wait.until { putIDs(relay) == [written.id] }, "put again by the retry")
        #expect(phone.software.softwarePresence.signed.withLock { $0.count } == signed + 1, "no new signature, so no Face ID")
        try await Task.sleep(for: .seconds(1))
        #expect(putIDs(relay) == [written.id], "one with no sealed copy still waits for the person")
        #expect(phone.outbox.items.first { $0.id == earlier.id }.map { $0.state == .waiting && $0.mailbox == nil } == true)
    }

    /// **Send now is offered wherever an item marked for the relay is stuck** (#1254, item 64, S1): while puts ask Face
    /// ID, on every pending item marked for the mailbox, whether the Mac is away or not, one left `sending` by a restart
    /// among them; on one not marked only while the Mac is away, since the channel carries it once the Mac can be
    /// reached, as its line says. Not while puts ask nothing, and not on one a round is handing over.
    @Test func sendNowIsOfferedOnWhatOnlyThePersonCanSend() throws {
        let clock = StoreOutboxTests.Clock()
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let now: @MainActor @Sendable () -> Date = { clock.date }
        let store = PhoneStore(folder: folder, now: now)
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store, now: now)
        _ = try outbox.add("abort", ["id": 1])
        _ = try outbox.add("abort", ["id": 2])
        _ = try outbox.add("abort", ["id": 3])
        var all = store.outbox
        all[0].mailbox = true
        all[1].mailbox = true
        all[1].state = .sending
        try store.setOutbox(all)
        let (marked, restarted, unmarked) = (outbox.items[0], outbox.items[1], outbox.items[2])

        // Puts ask Face ID and the Mac can be reached: the two marked for the relay, which goes no other way.
        outbox.putsAskFaceID = true
        outbox.putsWaitForThePerson = false
        #expect([marked, restarted, unmarked].map(outbox.offersSendNow) == [true, true, false])
        // The Mac away: all three.
        outbox.putsWaitForThePerson = true
        #expect([marked, restarted, unmarked].map(outbox.offersSendNow) == [true, true, true])
        // Puts ask nothing: none.
        outbox.putsAskFaceID = false
        outbox.putsWaitForThePerson = false
        #expect([marked, restarted, unmarked].map(outbox.offersSendNow) == [false, false, false])

        // What its line says of one not marked: the channel's courier carries it, and not one marked for the relay.
        let channel = MailboxTests.ChannelCourier()
        #expect(channel.carries(unmarked) && !channel.carries(marked) && !channel.carries(restarted))
    }

    /// **The mode is read before each item** (#1254, item 64, S4): a session that falls back to asking Face ID for each
    /// signature during an automatic round (its first signature finds one check does not sign again) stops at the next
    /// item, rather than asking Face ID for each that is left.
    @Test func aSessionThatFallsBackDuringARoundStopsAtTheNextItem() async throws {
        let clock = StoreOutboxTests.Clock()
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let now: @MainActor @Sendable () -> Date = { clock.date }
        let store = PhoneStore(folder: folder, now: now)
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store, now: now)
        let first = try outbox.add("abort", ["id": 1])
        _ = try outbox.add("abort", ["id": 2])
        _ = try outbox.add("abort", ["id": 3])
        clock.advance(Outbox.askedFor + 1)

        let courier = FallsBack()
        let report = await outbox.send(through: courier)
        #expect(courier.put == [first.id], "the first signature fell back; nothing more is put")
        #expect(report.inMailbox == [first.id])
        #expect(outbox.items.dropFirst().allSatisfy { $0.state == .waiting && $0.mailbox == nil })
    }

    /// A mailbox courier whose puts begin to ask Face ID at its first signature, as a session that falls back does.
    @MainActor
    final class FallsBack: OutboxCourier {
        private(set) var put: [String] = []
        private var fellBack = false
        var putsInMailbox: Bool { true }
        func carries(_ item: OutboxItem) -> Bool { true }
        func putsAskFaceID() async -> Bool { fellBack }
        func deliver(_ item: OutboxItem) async -> OutboxDelivery {
            fellBack = true
            put.append(item.id)
            return .inMailbox
        }
    }

    /// **The channel's round does not hand an item to the phone's cache** (#1254, S2 of #1330's security read): the Mac
    /// went out of reach between two items and the client moved to the cache, which would keep the item again as a new
    /// one, with a new id and the person's mark (for the mailbox to put, asking Face ID with nobody there), and the
    /// original would leave the Outbox as taken. It waits as it is.
    @Test func theChannelsRoundDoesNotHandAnItemToTheCache() async throws {
        let clock = StoreOutboxTests.Clock()
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let now: @MainActor @Sendable () -> Date = { clock.date }
        let store = PhoneStore(folder: folder, now: now)
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store, now: now)
        let first = try outbox.add("abort", ["id": 1])
        let second = try outbox.add("abort", ["id": 2])
        clock.advance(Outbox.askedFor + 1)

        let app = AppSession()
        app.start(StandInMac(answer: nil), as: .connected(.home))
        #expect(await Wait.until { app.engine.status == .connected })
        // Between the two items, the client moves to the cache, as `PhoneLink` moves it once the Mac is out of reach.
        let courier = Switching(EngineOutboxCourier(app.engine)) {
            app.start(CachedTransport(store.cache, outbox: outbox), as: .outOfReach(lastSeen: nil))
            _ = await Wait.until { app.engine.status == .connected && app.engine.transport is CachedTransport }
        }
        let report = await outbox.send(through: courier)
        #expect(report.taken == [first.id])
        #expect(report.stopped == EngineOutboxCourier<MessageField>.notConnected)
        #expect(outbox.items.map(\.id) == [second.id], "the same item, not a copy the cache kept")
        #expect(outbox.items.first.map { $0.state == .waiting && $0.tries == 0 && !outbox.isAsked($0) } == true)
    }

    /// The channel's courier, running `between` before it hands over its second item.
    @MainActor
    final class Switching: OutboxCourier {
        private let inner: EngineOutboxCourier<MessageField>
        private let between: @MainActor () async -> Void
        private var count = 0

        init(_ inner: EngineOutboxCourier<MessageField>, between: @escaping @MainActor () async -> Void) {
            self.inner = inner
            self.between = between
        }

        func deliver(_ item: OutboxItem) async -> OutboxDelivery {
            count += 1
            if count == 2 { await between() }
            // Handed to the cache, each item would come back as a new one, without end: the third stops the round.
            if count > 2 { return .unreachable("handed over again") }
            return await inner.deliver(item)
        }
    }

    /// Outside the fallback mode nothing changes: an automatic round puts what waits, whenever it was written.
    @Test func outsideTheFallbackModeAnAutomaticRoundPutsAsBefore() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        phone.paired.mac.stop()
        let earlier = try phone.outbox.add("abort", ["id": 1])
        phone.clock.advance(Outbox.askedFor + 1)

        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false))
        let (connection, _) = try MailboxTests.connection(phone, relay: relay)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(90) { putIDs(relay) == [earlier.id] }, "\(connection.connection)")
        #expect(!phone.outbox.putsWaitForThePerson)
    }

    /// A notification's button in the fallback mode puts the answer it was pressed for, not the rest of the Outbox, and
    /// asks Face ID once for it; outside the mode the round puts all that waits, asking nothing more (#1254, item 64).
    /// With a real `PresenceSession`, whose mode says whether each signature asks Face ID.
    @Test(arguments: [PresenceSession.Mode.checkPerConnection, .oneCheckPerSession])
    func aNotificationsRoundPutsOnlyTheTappedAnswerInTheFallbackMode(_ mode: PresenceSession.Mode) async throws {
        let clock = StoreOutboxTests.Clock()
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let now: @MainActor @Sendable () -> Date = { clock.date }
        let store = PhoneStore(folder: folder, now: now)
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store, now: now)

        let faceID = FakeFaceID()
        let session = PresenceSession(keys: FakePresenceKeys(), faceID: faceID, mode: mode)
        await session.open()
        #expect(session.state == .open && faceID.checks == 1)
        #expect(session.asksFaceIDEachSignature == (mode == .checkPerConnection))
        let ends = PushMailbox.Ends(
            pairing: .random(), device: .random(), macRecordKey: P256.KeyAgreement.PrivateKey().publicKey,
            recordKey: P256.KeyAgreement.PrivateKey(), deviceKey: SoftwareDeviceKey(), presence: session)
        var put: [ItemID] = []
        let courier = PushMailbox(ends: { ends }, put: { _, id, _ in put.append(id) })

        let earlier = try outbox.add("abort", ["id": 1])
        clock.advance(Outbox.askedFor + 1)
        let tapped = try outbox.add("inbox.decide", ["id": "a-1", "decision": "deny"])
        let report = await outbox.send(through: courier)
        if mode == .checkPerConnection {
            #expect(report.inMailbox == [tapped.id])
            #expect(faceID.checks == 2, "once for the answer pressed for")
            #expect(outbox.items.first { $0.id == earlier.id }.map { $0.state == .waiting && $0.mailbox == nil } == true)
            // Another round, nobody's act: nothing put, nothing asked.
            #expect(await outbox.send(through: courier).inMailbox.isEmpty)
            #expect(faceID.checks == 2 && put.count == 1)
        } else {
            #expect(report.inMailbox == [earlier.id, tapped.id])
            #expect(faceID.checks == 1, "the session's one Face ID signs both")
        }
    }

    /// **A notification's round reads the mode from the session, not through the keys** (#1254, item 64, S3): a key read
    /// that fails as the round begins no longer counts as "puts ask no Face ID", and a mode that cannot be read at all
    /// counts as asking. Either way only the answer pressed for goes.
    @Test func aNotificationsRoundReadsTheModeFromTheSession() async throws {
        let clock = StoreOutboxTests.Clock()
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let now: @MainActor @Sendable () -> Date = { clock.date }
        let store = PhoneStore(folder: folder, now: now)
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store, now: now)

        let faceID = FakeFaceID()
        let session = PresenceSession(keys: FakePresenceKeys(), faceID: faceID, mode: .checkPerConnection)
        await session.open()
        let ends = PushMailbox.Ends(
            pairing: .random(), device: .random(), macRecordKey: P256.KeyAgreement.PrivateKey().publicKey,
            recordKey: P256.KeyAgreement.PrivateKey(), deviceKey: SoftwareDeviceKey(), presence: session)
        // The keys cannot be read the first time they are asked for, and can be after.
        var reads = 0
        let flaky: @MainActor () async -> PushMailbox.Ends? = {
            reads += 1
            return reads == 1 ? nil : ends
        }
        var put: [ItemID] = []

        let earlier = try outbox.add("abort", ["id": 1])
        clock.advance(Outbox.askedFor + 1)
        let tapped = try outbox.add("inbox.decide", ["id": "a-1", "decision": "deny"])
        let fromTheSession = PushMailbox(ends: flaky, mode: { session.asksFaceIDEachSignature }, put: { _, id, _ in put.append(id) })
        // The failed read meets the answer pressed for, which is not put; the earlier item is never handed over or signed.
        #expect(await outbox.send(through: fromTheSession).inMailbox.isEmpty)
        #expect(faceID.checks == 1 && put.isEmpty, "no Face ID for what was not asked for")
        #expect(outbox.items.first { $0.id == earlier.id }.map { $0.state == .waiting && $0.mailbox == nil } == true)
        #expect(outbox.items.first { $0.id == tapped.id }?.isPending == true)

        // No session to read: counted as asking, and only what was asked for goes.
        let asked = try outbox.add("inbox.decide", ["id": "a-2", "decision": "deny"])
        let unread = PushMailbox(ends: { ends }, mode: { nil }, put: { _, id, _ in put.append(id) })
        #expect(await outbox.send(through: unread).inMailbox == [asked.id])
        #expect(faceID.checks == 2 && put.count == 1)
    }
}
