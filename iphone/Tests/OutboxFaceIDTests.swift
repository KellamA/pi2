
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
}
