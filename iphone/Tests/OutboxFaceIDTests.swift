
import CryptoKit
import EngineKit
import Foundation
import RemoteKit
import Synchronization
import Testing
@testable import pi2

/// Face ID's fallback mode and the mailbox (#1254, item 64): where each presence signature asks Face ID (4.3,
/// `PresenceSession.Mode.checkPerConnection`), only an item the person asked for just now may ask again. A retry may
/// reuse already sealed bytes without a check, and a session that stays outside fallback signs with its open context.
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
        // The relay records a put before the phone marks the item (#1443): wait for the marks, not only for the record.
        #expect(await Wait.until { phone.outbox.items.allSatisfy { if case .inMailbox = $0.state { $0.askedAt == nil } else { false } } }, "each act spent")
        #expect(phone.software.softwarePresence.signed.withLock { $0.count } == signed + 2)
        #expect(throws: StoreError("That is no longer waiting in the Outbox.")) { try phone.outbox.sendNow(earlier.id) }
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

        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false, failChannelSends: true, refusePuts: "mailbox-full"))
        let (connection, _) = try MailboxTests.connection(phone, relay: relay)
        let putTexts = { relay.sent.withLock { $0.map(\.text).filter { $0.hasPrefix(#"{"put""#) } } }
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
        let firstPut = try #require(putTexts().first, "the relay saw the refused put")

        // The relay takes puts again; the connection's retry, nobody's act, puts the same bytes, signing nothing.
        relay.script.withLock { $0.refusePuts = nil }
        #expect(await Wait.until { putIDs(relay) == [written.id] }, "put again by the retry")
        #expect(putTexts().count >= 2 && putTexts().allSatisfy { $0 == firstPut }, "identical bytes on every put")
        #expect(phone.software.softwarePresence.signed.withLock { $0.count } == signed + 1, "no new signature, so no Face ID")
        try await Task.sleep(for: .seconds(1))
        #expect(putIDs(relay) == [written.id], "one with no sealed copy still waits for the person")
        #expect(phone.outbox.items.first { $0.id == earlier.id }.map { $0.state == .waiting && $0.mailbox == nil } == true)
    }

    /// Use the real session in both couriers. Its open context has already signed once; the next noninteractive
    /// signature discovers that this phone needs a fresh check.
    @Test(arguments: [false, true])
    func anUnaskedItemThatDiscoversFallbackDoesNotPrompt(_ notification: Bool) async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let keys = FakePresenceKeys()
        let faceID = FakeFaceID()
        keys.reuseHolds = false
        keys.currentPass = { faceID.passes.last }
        let session = PresenceSession(keys: keys, faceID: faceID, mode: .oneCheckPerSession)
        await session.open()
        _ = try await session.signPresence(Data("the attach".utf8))
        #expect(session.mode == .oneCheckPerSession && faceID.checks == 1 && keys.signatures == 1)

        let item = try phone.outbox.add("abort", ["id": 1])
        phone.clock.advance(Outbox.askedFor + 1)
        var puts: [ItemID] = []
        let mode: @MainActor @Sendable () -> Bool = { session.asksFaceIDEachSignature }
        let courier: any OutboxCourier
        if notification {
            let ends = PushMailbox.Ends(
                pairing: phone.pairing, device: phone.device, macRecordKey: phone.mac.recordKey,
                recordKey: phone.software.record, deviceKey: phone.software.device, presence: session)
            courier = PushMailbox(ends: { ends }, mode: mode, put: { _, id, _ in puts.append(id) })
        } else {
            courier = RemoteConnection.ConnectionMailboxCourier(
                inner: mailboxCourier(phone, presence: session, sealed: MailboxSealed(), recordKey: { phone.software.record },
                    put: { _, id, _ in puts.append(id); return .stored }), asksFaceID: mode)
        }
        #expect(await phone.outbox.send(through: courier).inMailbox.isEmpty)
        #expect(session.mode == .checkPerConnection && session.fellBack)
        #expect(faceID.checks == 1 && keys.signatures == 1 && puts.isEmpty)
        #expect(phone.outbox.items.first.map { $0.id == item.id && $0.state == .waiting && $0.mailbox == nil } == true)

        try phone.outbox.sendNow(item.id)
        #expect(await phone.outbox.send(through: courier).inMailbox == [item.id])
        #expect(faceID.checks == 2 && keys.signatures == 2 && puts.map(\.text) == [item.id])
        #expect(phone.outbox.items.first?.askedAt == nil)
    }

    @Test func theMailboxCourierDoesNotPromptWithoutAnItemsPermission() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let keys = FakePresenceKeys()
        let faceID = FakeFaceID()
        let session = PresenceSession(keys: keys, faceID: faceID, mode: .checkPerConnection)
        await session.open()
        let item = try phone.outbox.add("abort", ["id": 1])
        var puts = 0
        let courier = mailboxCourier(phone, presence: session, sealed: MailboxSealed(),
            recordKey: { phone.software.record }, put: { _, _, _ in puts += 1; return .stored })

        #expect(await courier.deliver(item) == .notCarried(MailboxCourier.cannotSign))
        #expect(faceID.checks == 1 && keys.signatures == 0 && puts == 0)
        #expect(await courier.deliver(item, faceIDUntil: .now + .seconds(60)) == .inMailbox)
        #expect(faceID.checks == 2 && keys.signatures == 1 && puts == 1)
    }

    /// The cached bytes can disappear after Outbox selection. Sealed-only delivery must not try signing instead.
    @Test func aSealThatStopsQualifyingAfterSelectionDoesNotSign() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let keys = FakePresenceKeys()
        let faceID = FakeFaceID()
        let session = PresenceSession(keys: keys, faceID: faceID, mode: .checkPerConnection)
        await session.open()
        let signer = PresenceCalls(session)
        let sealed = MailboxSealed()
        let item = try phone.outbox.add("abort", ["id": 1])
        var puts = 0
        let first = mailboxCourier(phone, presence: signer, sealed: sealed, recordKey: { phone.software.record }, put: { _, _, _ in
            puts += 1
            return .unknown
        })
        #expect(await phone.outbox.send(through: RemoteConnection.ConnectionMailboxCourier(
            inner: first, asksFaceID: { true })).stopped != nil)
        let der = try #require(try session.presencePublicKeyDER())
        #expect(sealed.item(for: item.id, presenceKey: der) != nil)
        #expect(faceID.checks == 2 && keys.signatures == 1 && puts == 1 && signer.count == 1)
        #expect(phone.outbox.items.first?.askedAt == nil)

        var recordReads = 0
        let next = mailboxCourier(phone, presence: signer, sealed: sealed, recordKey: {
            recordReads += 1
            sealed.keepOnly([])
            return phone.software.record
        }, put: { _, _, _ in puts += 1; return .stored })
        let courier = RemoteConnection.ConnectionMailboxCourier(inner: next, asksFaceID: { true })
        #expect(courier.putsWithoutSigning(item))
        #expect(await phone.outbox.send(through: courier).inMailbox.isEmpty)
        #expect(recordReads == 1, "the item was selected before its seal was dropped")
        #expect(signer.count == 1, "the retry must not call even a noninteractive signer")
        #expect(faceID.checks == 2 && keys.signatures == 1 && puts == 1)
        #expect(phone.outbox.items.first.map { $0.id == item.id && $0.state == .waiting && $0.mailbox == true } == true)
    }

    /// Let a nearly spent mark cross the handoff, but hold the path to the session until the deadline is past.
    @Test(arguments: [false, true])
    func theItemsDeadlineStillAppliesAfterHandoff(_ notification: Bool) async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let uptime = HandClock()
        let outbox = Outbox(store: phone.store, now: { phone.clock.date }, continuousNow: { uptime.now })
        let keys = FakePresenceKeys()
        let faceID = FakeFaceID()
        let session = PresenceSession(keys: keys, faceID: faceID, mode: .checkPerConnection, now: { uptime.now })
        await session.open()
        let item = try outbox.add("abort", ["id": 1])
        phone.clock.advance(Outbox.askedFor - 1)
        uptime.advance(.seconds(Outbox.askedFor - 1))
        let gate = MailboxTests.RelayGate()
        var puts: [ItemID] = []
        let courier: any OutboxCourier
        if notification {
            let ends = PushMailbox.Ends(
                pairing: phone.pairing, device: phone.device, macRecordKey: phone.mac.recordKey,
                recordKey: phone.software.record, deviceKey: phone.software.device, presence: session)
            courier = PushMailbox(ends: { await gate.wait() ? ends : nil }, mode: { true }, put: { _, id, _ in puts.append(id) })
        } else {
            let held = PresenceCalls(session, before: { _ = await gate.wait() })
            courier = RemoteConnection.ConnectionMailboxCourier(
                inner: mailboxCourier(phone, presence: held, sealed: MailboxSealed(), recordKey: { phone.software.record },
                    put: { _, id, _ in puts.append(id); return .stored }), asksFaceID: { true })
        }

        let round = Task { await outbox.send(through: courier) }
        defer { gate.answer = true }
        try #require(await Wait.until { gate.waiting })
        #expect(outbox.items.first?.state == .sending && outbox.items.first?.askedAt == nil)
        phone.clock.advance(2)
        uptime.advance(.seconds(2))
        gate.answer = true
        #expect(await round.value.inMailbox.isEmpty)
        #expect(faceID.checks == 1 && keys.signatures == 0 && puts.isEmpty)
        #expect(outbox.items.first.map { $0.id == item.id && $0.state == .waiting && $0.mailbox == nil && $0.askedAt == nil } == true)
    }

    /// Automatic pickup keeps the date of Save for pi²; it must not turn opening the app into a fresh Send.
    @Test func automaticPickupDatesTheMarkFromTheShare() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        phone.paired.mac.stop()
        let shareFolder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? shareFolder.remove() }
        let drop = ShareDrop(folder: shareFolder.url)
        let destination = ShareDestination(conversation: 9, kind: .orchestrator, title: "Demo project", project: "Demo project")
        let date = phone.clock.date
        let old = ShareDraft(writtenAt: date.addingTimeInterval(-Outbox.askedFor - 1), destination: destination, text: "Earlier share", attachments: [])
        let fresh = ShareDraft(writtenAt: date.addingTimeInterval(-5), destination: destination, text: "Recent share", attachments: [])
        let keys = FakePresenceKeys()
        let faceID = FakeFaceID()
        let session = PresenceSession(keys: keys, faceID: faceID, mode: .checkPerConnection)
        await session.open()
        var way = AppShareSender.Way.none
        let surfaces = PhoneSurfaces(session: AppSession(connection: .outOfReach(lastSeen: nil)), share: drop,
            paired: { true }, lastHeard: { nil }, shareWay: { way }, keep: { try phone.outbox.keepShare($0) }, activitiesFile: nil)
        way = .outbox

        var puts: [ItemID] = []
        let courier = RemoteConnection.ConnectionMailboxCourier(
            inner: mailboxCourier(phone, presence: session, sealed: MailboxSealed(), recordKey: { phone.software.record },
                put: { _, id, _ in puts.append(id); return .stored }), asksFaceID: { true })
        try drop.add(old)
        #expect(await surfaces.pickUpShares(now: date)?.kept == [old.id])
        let oldItem = try #require(phone.outbox.items.first)
        #expect(oldItem.askedAt == old.writtenAt && !phone.outbox.isAsked(oldItem))
        #expect(await phone.outbox.send(through: courier).inMailbox.isEmpty)
        #expect(faceID.checks == 1 && keys.signatures == 0 && puts.isEmpty)
        #expect(phone.outbox.items == [oldItem] && oldItem.isPending)

        try drop.add(fresh)
        #expect(await surfaces.pickUpShares(now: date)?.kept == [fresh.id])
        let freshItem = try #require(phone.outbox.items.last)
        #expect(freshItem.askedAt == fresh.writtenAt && phone.outbox.isAsked(freshItem))
        #expect(await phone.outbox.send(through: courier).inMailbox == [freshItem.id])
        #expect(faceID.checks == 2 && keys.signatures == 1 && puts.map(\.text) == [freshItem.id])
        #expect(phone.outbox.items.first == oldItem)
    }

    /// A notification starts the ordinary whole-Outbox round. A fresh older item can stop it before the tapped answer.
    @Test func aNotificationRoundCanStopOnAnEarlierAskedItem() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let stale = try phone.outbox.add("abort", ["id": 1])
        phone.clock.advance(Outbox.askedFor + 1)
        let earlier = try phone.outbox.add("abort", ["id": 2])
        phone.clock.advance(1)
        let tapped = try phone.outbox.add("inbox.decide", ["id": "a-1", "decision": "deny"])
        let faceID = FakeFaceID()
        let session = PresenceSession(keys: FakePresenceKeys(), faceID: faceID, mode: .checkPerConnection)
        await session.open()
        let ends = PushMailbox.Ends(
            pairing: phone.pairing, device: phone.device, macRecordKey: phone.mac.recordKey,
            recordKey: phone.software.record, deviceKey: phone.software.device, presence: session)
        var puts: [ItemID] = []
        let courier = PushMailbox(ends: { ends }, mode: { true }, put: { _, id, _ in
            puts.append(id)
            if id.text == earlier.id { throw RemoteKitError("put", "no answer") }
        })
        let report = await phone.outbox.send(through: courier)
        #expect(report.stopped == PushMailbox.unreachable && report.inMailbox.isEmpty)
        #expect(puts.map(\.text) == [earlier.id] && faceID.checks == 2)
        #expect(phone.outbox.items.first == stale && phone.outbox.items.last == tapped)
    }

    private final class PresenceCalls: PresenceSigning, Sendable {
        let session: PresenceSession
        private let calls = Mutex(0)
        let before: @MainActor @Sendable () async -> Void

        init(_ session: PresenceSession, before: @escaping @MainActor @Sendable () async -> Void = {}) {
            self.session = session
            self.before = before
        }

        var count: Int { calls.withLock { $0 } }
        func presencePublicKeyDER() throws -> Data? { try session.presencePublicKeyDER() }
        func presenceKeyWaits() throws -> Bool { try session.presenceKeyWaits() }
        func presenceKeyWasAccepted() throws { try session.presenceKeyWasAccepted() }
        func signPresence(_ data: Data, prompt: PresencePromptPermission) async throws -> Data {
            calls.withLock { $0 += 1 }
            await before()
            return try await session.signPresence(data, prompt: prompt)
        }
    }

    private func mailboxCourier(
        _ phone: MailboxTests.Phone, presence: any PresenceSigning, sealed: MailboxSealed,
        recordKey: @escaping @MainActor () -> P256.KeyAgreement.PrivateKey?,
        put: @escaping @MainActor (Data, ItemID, Bool) async -> MailboxPut
    ) -> MailboxCourier {
        let keys = phone.software.paired
        return MailboxCourier(mac: phone.mac,
            keys: PairedKeys(device: keys.device, presence: presence, channel: keys.channel, publicKeys: keys.publicKeys),
            recordKey: recordKey, isOpen: { true }, macAway: { true }, put: put, now: { phone.clock.date }, sealed: sealed)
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

    /// A prior round can suppress the same ID when it did not carry it. A new Send now is still a new act.
    @Test func sendNowWakesAnItemSettledByThePriorRound() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        phone.paired.mac.stop()
        let old = try phone.outbox.add("abort", ["id": 1])
        var item = old
        item.mailbox = true
        item.askedAt = nil
        try phone.store.setOutbox([item])

        var fallback = false
        var recordReads = 0
        let mailbox = phone.mailbox(recordKey: {
            // The connection also reads this key for its initial take. Count reads for the item being put only.
            guard phone.outbox.items.first?.state == .sending else { return phone.software.record }
            recordReads += 1
            if recordReads == 1 {
                // The prior round started in normal mode and could not carry. It settles the item's ID, even though a
                // round following it sees fallback, leaving the same pending item available for Send now.
                fallback = true
                return nil
            }
            return phone.software.record
        })
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false))
        let (connection, _) = try MailboxTests.connection(phone, relay: relay, mailbox: mailbox)
        connection.putsAskFaceID = { fallback }
        connection.start()
        defer { connection.stop() }
        try #require(await Wait.until(30) { phone.outbox.putsAskFaceID && recordReads == 1 && !phone.outbox.sending })
        #expect(putIDs(relay).isEmpty)
        #expect(phone.outbox.items.first.map { $0.id == item.id && $0.isPending && $0.askedAt == nil && phone.outbox.offersSendNow($0) } == true)

        try phone.outbox.sendNow(item.id)
        #expect(await Wait.until(5) { putIDs(relay) == [item.id] }, "the same ID goes after a fresh Send now")
        #expect(recordReads == 2)
    }

    @Test func sendNowRetriesOnlyTheTappedSettledItem() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        phone.paired.mac.stop()
        let other = try phone.outbox.add("abort", ["id": 1])
        let tapped = try phone.outbox.add("abort", ["id": 2])
        var recordAvailable = false
        var attempted: [String] = []
        let mailbox = phone.mailbox(recordKey: {
            guard let active = phone.outbox.items.first(where: { $0.state == .sending }) else { return phone.software.record }
            attempted.append(active.id)
            return recordAvailable ? phone.software.record : nil
        })
        let presence = phone.software.paired.presence
        let sealing = mailboxCourier(phone, presence: presence, sealed: mailbox.sealed,
            recordKey: { phone.software.record }, put: { _, _, _ in .notSent })
        #expect(await phone.outbox.send(through: sealing).inMailbox.isEmpty)
        let der = try #require(try presence.presencePublicKeyDER())
        #expect([other, tapped].allSatisfy { mailbox.sealed.item(for: $0.id, presenceKey: der) != nil })

        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false))
        let (connection, _) = try MailboxTests.connection(phone, relay: relay, mailbox: mailbox)
        connection.putsAskFaceID = { true }
        connection.start()
        defer { connection.stop() }
        try #require(await Wait.until { attempted == [other.id, tapped.id] && !phone.outbox.sending })
        #expect(putIDs(relay).isEmpty)
        recordAvailable = true

        try phone.outbox.sendNow(tapped.id)
        try #require(await Wait.until { phone.outbox.items.last?.isPending == false && !phone.outbox.sending })
        #expect(putIDs(relay) == [tapped.id])
        #expect(attempted == [other.id, tapped.id, tapped.id])
        #expect(phone.outbox.items.first?.state == .waiting)
    }

    @Test func aStaleSendNowDoesNotRearmTheActiveItem() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let item = try phone.outbox.add("abort", ["id": 1])
        var interrupted = try phone.outbox.add("abort", ["id": 2])
        interrupted.state = .sending
        try phone.store.setOutbox([item, interrupted])
        let gate = MailboxTests.RelayGate()
        var attempts = 0
        let courier = PushMailbox(ends: {
            attempts += 1
            if attempts == 1 { _ = await gate.wait() }
            return nil
        }, mode: { true }, put: { _, _, _ in Issue.record("nothing can be put") })
        let round = Task { await phone.outbox.send(through: courier) }
        defer { gate.answer = true }
        try #require(await Wait.until { gate.waiting })
        #expect(phone.outbox.items.first?.state == .sending && phone.outbox.items.first?.askedAt == nil)
        #expect(throws: StoreError("That is being sent now.")) { try phone.outbox.sendNow(item.id) }
        #expect(throws: StoreError("That is no longer waiting in the Outbox.")) { try phone.outbox.sendNow(interrupted.id) }
        try phone.outbox.remove(interrupted.id)
        gate.answer = true
        _ = await round.value
        #expect(phone.outbox.items.first?.state == .waiting && phone.outbox.items.first?.askedAt == nil)
        await phone.outbox.send(through: courier)
        #expect(attempts == 1)
    }

    /// The readiness wait may span a switch into fallback, before any item is marked or handed to its courier.
    @Test func aModeSwitchDuringReadinessDoesNotHandOverTheUnaskedItem() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let old = try phone.outbox.add("abort", ["id": 1])
        phone.clock.advance(Outbox.askedFor + 1)
        let asked = try phone.outbox.add("abort", ["id": 2])
        let courier = BecomesFallbackWhileWaiting()
        let round = Task { await phone.outbox.send(through: courier) }
        #expect(await Wait.until { courier.relay.waiting })
        #expect(phone.outbox.items.first?.mailbox == nil)
        courier.fallback = true
        courier.relay.answer = true
        #expect(await round.value.inMailbox == [asked.id])
        #expect(courier.handed == [asked.id])
        #expect(phone.outbox.items.first.map { $0.id == old.id && $0.state == .waiting && $0.mailbox == nil } == true)
    }

    @MainActor
    final class BecomesFallbackWhileWaiting: OutboxCourier {
        let relay = MailboxTests.RelayGate()
        var fallback = false
        private(set) var handed: [String] = []
        var putsInMailbox: Bool { true }
        func putsAskFaceID() async -> Bool { fallback }
        func readyToPut() async -> String? { await relay.wait() ? nil : PushMailbox.unreachable }
        func deliver(_ item: OutboxItem) async -> OutboxDelivery {
            handed.append(item.id)
            return .inMailbox
        }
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

    @Test func onlyAKeptStopSendsTheOutboxIDAndOldMacsStillSettleIt() async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let kept = try phone.outbox.add("abort", ["id": 1])
        let message = try phone.outbox.add("submit", ["id": 1, "text": "Kept message"])
        let answer = try phone.outbox.add("inbox.answer", ["id": "question", "text": "Kept answer"])
        let app = AppSession()
        let mac = StandInMac(answer: nil)
        app.start(mac, as: .connected(.home))
        try #require(await Wait.until { app.engine.status == .connected })
        #expect(await SideChatRequests(session: app, attachedNow: { true }).abort(2) == nil)
        #expect(await ConversationRequests(engine: app.engine, conversationID: 3).stop() == nil)
        #expect(await phone.outbox.send(through: EngineOutboxCourier(app.engine)).taken == [kept.id, message.id])
        #expect(phone.outbox.items.map(\.id) == [answer.id], "the replay does not answer inbox.answer")
        let stops = mac.sent.filter { $0.method == "abort" }.map(\.params)
        try #require(stops.count == 3)
        for (params, id) in zip(stops.prefix(2), [2, 3]) {
            #expect(params.keys.sorted() == ["id"] && params["id"] as? Int == id)
        }
        #expect(stops[2].keys.sorted() == ["id", "outboxId"] && stops[2]["outboxId"] as? String == kept.id)
        #expect(kept.id.count == 22 && ItemID(kept.id) != nil)
        let others = mac.sent.filter { $0.method == "submit" || $0.method == "inbox.answer" }
        #expect(others.map(\.method) == ["submit", "inbox.answer"])
        #expect(others.allSatisfy { $0.params["outboxId"] == nil })
    }

    @Test(arguments: [#"{"alreadyTaken":true}"#, #"{"alreadyTaken":true,"extra":true}"#,
                      #"{"alreadyTaken":"true"}"#, #"{"alreadyTaken":1}"#, #"{"alreadyTaken":null}"#, "wrong-id"])
    func onlyAnExactLiveAcknowledgementSettlesTheCard(_ result: String) async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let stop = try phone.outbox.add("abort", ["id": 1])
        let app = AppSession()
        let valid = result == #"{"alreadyTaken":true}"#
        app.start(StopReplyMac(result), as: .connected(.home))
        try #require(await Wait.until { app.engine.status == .connected })
        #expect(await phone.outbox.send(through: EngineOutboxCourier(app.engine)).taken.isEmpty)
        #expect(phone.outbox.items.map(\.id) == [stop.id])
        #expect(phone.outbox.waitingCount == (valid ? 0 : 1))
        #expect(phone.outbox.shown.first?.state == (valid ? .alreadyTaken : .waiting))
    }

    private final class StopReplyMac: EngineTransport {
        let result: String
        let inner = StandInMac(answer: nil)
        var receive: (@MainActor (EngineTransportEvent) -> Void)?

        init(_ result: String) { self.result = result }
        func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) { receive = handler; inner.start(handler) }
        func cancel() { receive = nil; inner.cancel() }
        func send(_ data: Data) {
            guard let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  request["method"] as? String == "abort", let id = request["id"] as? Int else { inner.send(data); return }
            if result == "wrong-id" {
                receive?(.received(Data("{\"id\":\(id + 10_000),\"result\":{\"alreadyTaken\":true}}\n".utf8)))
                receive?(.cut([id]))
            } else {
                receive?(.received(Data("{\"id\":\(id),\"result\":\(result)}\n".utf8)))
            }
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

        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false, failChannelSends: true))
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
