
import CryptoKit
import Foundation
import RemoteKit
import SwiftUI
import Synchronization
import Testing
@testable import pi2

/// The phone's side of the relay's mailbox (#1207; docs/iphone.md 5.3, section 7 step 4; remotekit.md, "The relay's
/// client"): what the Mac left is taken, opened with the pairing's keys and kept before it is acknowledged; what the
/// person wrote while the Mac was out of reach is sealed and put in the Mac's mailbox, once, and its receipt settles it.
/// Against a relay in memory that keeps both mailboxes (`MailboxRelay`), honest or lying, and a test Mac on the home path
/// (`TestMac`); the same through the local relay is `RelayMailboxTests`.
@MainActor
@Suite(.serialized)
struct MailboxTests {
    /// A clock the test moves.
    @MainActor
    final class Clock {
        var date = Date()
        func advance(_ seconds: TimeInterval) { date = date.addingTimeInterval(seconds) }
    }

    /// A phone paired with a test Mac (over loopback), with a store and Outbox of its own.
    @MainActor
    struct Phone {
        let paired: ConnectionTests.PairedPhone
        let store: PhoneStore
        let outbox: Outbox
        let folder: StoreFolder
        let mac: PairedMac
        let software: SoftwarePhoneKeys
        let clock: Clock
        /// The session's cache key, which a relaunch opens the store with again.
        let key: SymmetricKey

        var pairing: PairingID { mac.pairing }
        var device: DeviceID { mac.device }

        func mailbox(recordKey: (@MainActor () throws -> P256.KeyAgreement.PrivateKey?)? = nil) -> PhoneMailbox {
            let software = software
            let clock = clock
            return PhoneMailbox(store: store, outbox: outbox, recordKey: recordKey ?? { software.record }, now: { clock.date })
        }

        func end() {
            paired.mac.stop()
            store.close()
            try? folder.remove()
        }
    }

    static func phone(_ rules: TestMac.Rules = TestMac.Rules(), clock: Clock = Clock()) async throws -> Phone {
        let paired = try await ConnectionTests.paired(rules)
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        let store = PhoneStore(folder: folder, now: { clock.date })
        let key = SymmetricKey(size: .bits256)
        store.open(key: key)
        let outbox = Outbox(store: store, now: { clock.date })
        return Phone(
            paired: paired, store: store, outbox: outbox, folder: folder, mac: try paired.record.mac(),
            software: try #require(paired.keys.software), clock: clock, key: key)
    }

    /// The same phone after a relaunch: a new store on the same folder, opened with the same cache key, its Outbox, and a
    /// new mailbox.
    static func relaunched(_ phone: Phone) -> (store: PhoneStore, outbox: Outbox, mailbox: PhoneMailbox) {
        let clock = phone.clock
        let software = phone.software
        let store = PhoneStore(folder: phone.folder, now: { clock.date })
        store.open(key: phone.key)
        let outbox = Outbox(store: store, now: { clock.date })
        let mailbox = PhoneMailbox(store: store, outbox: outbox, recordKey: { software.record }, now: { clock.date })
        return (store, outbox, mailbox)
    }

    /// Puts a folder where a store's file goes, so that writing the file fails as a full or broken disk's would.
    static func blockWrites(to name: String, in folder: StoreFolder) throws {
        try folder.remove(name)
        try FileManager.default.createDirectory(at: folder.url.appending(path: "\(name)/held", directoryHint: .isDirectory), withIntermediateDirectories: true)
    }

    /// A Mac item for the phone, signed and sealed as pi² Remote leaves one (`RelayEnd.leave`), or as a relay or someone
    /// else might make one: signed by `identity`, sealed by `sealer`, for `device`, under `sealedAs`, handed as `id`.
    static func item(
        _ phone: Phone, kind: String = "receipt", number: Int64? = nil, body: JSONValue, id: ItemID = .random(), at: Date? = nil,
        identity: P256.Signing.PrivateKey? = nil, sealer: P256.KeyAgreement.PrivateKey? = nil, for device: DeviceID? = nil,
        sealedAs: ItemID? = nil, from: RelayAddress = .mac
    ) throws -> RelayMailItem {
        let device = device ?? phone.device
        let sealedID = sealedAs ?? id
        let item = try MacItem.make(
            kind: kind, number: number, body: body, pairing: phone.pairing, device: device, id: sealedID, at: at ?? phone.clock.date,
            identity: identity ?? phone.paired.mac.identity)
        let sealed = try SealedItem.seal(
            item.plaintext, to: ItemAddress(pairing: phone.pairing, reader: .device(device), id: sealedID),
            readerKey: phone.software.record.publicKey, writerKey: sealer ?? phone.paired.mac.recordKey)
        return RelayMailItem(from: from, id: id, item: sealed, presence: false)
    }

    static func state(_ phone: Phone, number: Int64) throws -> RelayStateItem {
        let made = try item(phone, kind: "state", number: number, body: .object([("projects", .array([]))]))
        return RelayStateItem(id: made.id, item: made.item)
    }

    /// The engine's receipt (`receipt` in engine/src/remote.ts).
    static func receipt(_ nonce: String, _ outcome: String = "done", why: String? = nil, method: String = "submit") -> JSONValue {
        var members: [(String, JSONValue)] = [("nonce", .string(nonce)), ("method", .string(method)), ("outcome", .string(outcome))]
        if let why { members.append(("why", .string(why))) }
        return .object(members)
    }

    /// A courier that answers as it is told: a stand-in for the mailbox's or the channel's.
    @MainActor
    final class Courier: OutboxCourier {
        var outcome: OutboxDelivery
        let putsInMailbox: Bool
        var during: ((OutboxItem) -> Void)?
        private(set) var handed: [String] = []

        init(_ outcome: OutboxDelivery, mailbox: Bool) {
            self.outcome = outcome
            putsInMailbox = mailbox
        }

        func carries(_ item: OutboxItem) -> Bool { true }

        func deliver(_ item: OutboxItem) async -> OutboxDelivery {
            handed.append(item.id)
            during?(item)
            return outcome
        }
    }

    /// A stand-in for the channel's courier: what it carries is the protocol's own choice, as `EngineOutboxCourier`'s.
    @MainActor
    final class ChannelCourier: OutboxCourier {
        private(set) var handed: [String] = []

        func deliver(_ item: OutboxItem) async -> OutboxDelivery {
            handed.append(item.id)
            return .taken
        }
    }

    static let noLongerWaiting = "This is no longer waiting: it was answered or withdrawn."

    // MARK: - Keeping what a take brought

    @Test func aReceiptSettlesItsOutboxItemOnceItIsKept() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("submit", ["id": 1, "text": "one"])
        let b = try phone.outbox.add("abort", ["id": 1])
        let c = try phone.outbox.add("inbox.answer", ["id": "q-1", "text": "three"])
        let d = try phone.outbox.add("abort", ["id": 2])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id, b.id, c.id, d.id])

        // Four days' worth of nothing for `d`: once the lifetime of its put is past, it says so.
        phone.clock.advance(86_400 + OutboxItem.mailboxMargin + 1)
        phone.outbox.expire()
        #expect(phone.outbox.items.last?.state == .notKnown)

        let mailbox = phone.mailbox()
        let items = [
            try Self.item(phone, body: Self.receipt(a.id)),
            try Self.item(phone, body: Self.receipt(b.id, "refused", why: Self.noLongerWaiting, method: "abort")),
            try Self.item(phone, body: Self.receipt(c.id, "failed", method: "inbox.answer")),
            // The Mac did take it: "did not say" was true only until its receipt came.
            try Self.item(phone, body: Self.receipt(d.id, method: "abort")),
        ]
        let kept = try mailbox.keep(RelayTaken(items: items, state: nil, repeats: 0), mac: phone.mac)
        #expect(kept.done == Set(items.map(\.id)))
        #expect(kept.remember == items && kept.genuine)
        #expect(phone.outbox.items.map(\.id) == [b.id, c.id])
        #expect(phone.outbox.items.first?.state == .notSent(Self.noLongerWaiting))
        #expect(phone.outbox.items.last?.state == .notSent("Your Mac did not take this."))
        #expect(mailbox.counts == PhoneMailbox.Counts(receipts: 4))
        // A receipt for an item the Outbox no longer holds changes nothing: kept and acknowledged, but nothing new.
        let gone = try Self.item(phone, body: Self.receipt(a.id))
        let again = try mailbox.keep(RelayTaken(items: [gone], state: nil, repeats: 0), mac: phone.mac)
        #expect(again.done == [gone.id] && !again.genuine)

        // On disk before it was acknowledged: what the store wrote is what the Outbox shows.
        #expect(phone.store.outbox == phone.outbox.items)
    }

    @Test(arguments: [false, true])
    func alreadyTakenSettlesAMailboxStopEvenAfterItsLifetime(_ expired: Bool) async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let stop = try phone.outbox.add("abort", ["id": 1])
        let courier = Courier(.inMailbox, mailbox: true)
        #expect(await phone.outbox.send(through: courier).inMailbox == [stop.id])
        if expired {
            phone.clock.advance(86_400 + OutboxItem.mailboxMargin + 1)
            phone.outbox.expire()
            #expect(phone.outbox.items.first?.state == .notKnown)
        }

        let mailbox = phone.mailbox()
        let body: [(String, JSONValue)] = [("nonce", .string(stop.id)), ("method", .null), ("outcome", .string("alreadyTaken"))]
        func keep(_ items: [RelayMailItem]) throws -> MailboxKept {
            try mailbox.keep(RelayTaken(items: items, state: nil, repeats: 0), mac: phone.mac)
        }
        let before = phone.outbox.items
        let invalid = [
            try Self.item(phone, body: .object(body + [("why", .string("extra"))])),
            try Self.item(phone, body: .object(body.filter { $0.0 != "method" })),
            try Self.item(phone, body: Self.receipt(stop.id, "alreadyTaken", method: "abort")),
            try Self.item(phone, body: .object(body), identity: .init()),
            try Self.item(phone, body: .object(body), for: .random()),
            try Self.item(phone, body: .object(body), at: phone.clock.date.addingTimeInterval(-PhoneMailbox.oldest - 1)),
        ]
        #expect(try !keep(invalid).genuine && phone.outbox.items == before)
        let receipt = try Self.item(phone, body: .object(body))
        let kept = try keep([receipt])
        #expect(kept.genuine && kept.done == [receipt.id])
        let card = try #require(phone.outbox.shown.first)
        #expect(card.id == stop.id && card.mailbox == true && card.state == .alreadyTaken)
        #expect(OutboxItem.alreadyTakenWords == "Your Mac already took this.")
        #expect(phone.outbox.waitingCount == 0 && phone.outbox.inRelayCount == 0)
        #expect(phone.outbox.notKnownCount == 0 && phone.outbox.notSentCount == 0)
        #expect(throws: StoreError.self) { try phone.outbox.sendAgain(card) }
        await phone.outbox.send(through: courier)
        #expect(courier.handed == [stop.id])

        _ = try keep([Self.item(phone, body: Self.receipt(stop.id, "refused", method: "abort"))])
        let later = Self.relaunched(phone)
        defer { later.store.close() }
        #expect(later.outbox.shown == [card])
        let state = try JSONEncoder().encode(card.state)
        #expect(try JSONDecoder().decode(OutboxLateTests.StateBefore.self, from: state) == .notSent(OutboxItem.unsaid))
    }

    @Test func onlyTheSignedNonceSettlesAndOnlyAfterTheOutboxWrite() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let target = try phone.outbox.add("submit", ["id": 1, "text": "One"])
        let other = try phone.outbox.add("submit", ["id": 1, "text": "Two"])
        let before = phone.outbox.items
        let mailbox = phone.mailbox()
        let body: JSONValue = .object([("nonce", .string(target.id)), ("method", .null), ("outcome", .string("alreadyTaken"))])
        let receipt = try Self.item(phone, body: body, id: #require(ItemID(other.id)))
        let moved = RelayMailItem(from: .mac, id: .random(), item: receipt.item, presence: false)
        let wrongSlot = RelayStateItem(id: receipt.id, item: receipt.item)
        let invalid = try mailbox.keep(RelayTaken(items: [moved], state: wrongSlot, repeats: 0), mac: phone.mac)
        #expect(invalid.done == Set([moved.id, receipt.id]) && invalid.remember.isEmpty && !invalid.genuine)
        #expect(phone.outbox.items == before && phone.store.itemMemory.count == 0)

        let take = RelayTaken(items: [receipt], state: nil, repeats: 0)
        try Self.blockWrites(to: PhoneStore.outboxFile, in: phone.folder)
        #expect(throws: MailboxNotNow.notKept) { try mailbox.keep(take, mac: phone.mac) }
        #expect(phone.outbox.items == before && phone.store.itemMemory.count == 0)
        try phone.folder.remove(PhoneStore.outboxFile)
        func chips() -> [String] {
            ConversationStatus.make(conversationID: 1, state: nil, agentName: nil, outgoing: [], connected: true,
                inbox: [], needs: [], archivedInLibrary: false, models: [], kept: phone.outbox.shown).chips.map(\.id)
        }
        #expect(chips() == ["kept-\(target.id)", "kept-\(other.id)"])
        let kept = try mailbox.keep(take, mac: phone.mac)
        #expect(kept.done == [receipt.id] && kept.genuine && kept.remember == [receipt])
        let card = try #require(phone.outbox.shown.first)
        #expect(card.id == target.id && card.state == .alreadyTaken && phone.outbox.items.last == other)
        #expect(chips() == ["kept-\(other.id)"])
        #expect(OutboxCard(item: card, problem: .constant(nil), outbox: phone.outbox).actions == [.remove])
        let replay = try mailbox.keep(take, mac: phone.mac)
        #expect(replay.done == [receipt.id] && replay.remember.isEmpty && !replay.genuine)
        #expect(mailbox.counts.repeats == 1 && phone.outbox.items == [card, other])
    }

    @Test(arguments: ["refused", "failed"])
    func aMailboxRefusalDoesNotSettleAnEarlierUnansweredStop(_ outcome: String) async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let uncertain = try phone.outbox.add("abort", ["id": 1])
        await phone.outbox.send(through: Courier(.unreachable("No reply."), mailbox: false))
        let first = try phone.outbox.add("abort", ["id": 2])
        await phone.outbox.send(through: Courier(.inMailbox, mailbox: true))
        let receipts = try [uncertain, first].map { try Self.item(phone, body: Self.receipt($0.id, outcome, why: Self.noLongerWaiting, method: "abort")) }
        _ = try phone.mailbox().keep(RelayTaken(items: receipts, state: nil, repeats: 0), mac: phone.mac)
        #expect(phone.outbox.shown.map(\.state) == [.notKnown, .notSent(Self.noLongerWaiting)])
        let retry = try phone.outbox.sendAgain(#require(phone.outbox.shown.first))
        #expect(retry.id == uncertain.id && retry.mailbox == true)
        #expect(try phone.outbox.sendAgain(#require(phone.outbox.shown.first)).id != first.id)
    }

    @Test func whatDoesNotOpenWithThePairingsKeysIsDroppedNeverShown() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id])
        let done = Self.receipt(a.id, method: "abort")
        let forged = [
            // Signed by another key than the Mac's identity key: a relay, or anyone with the phone's record key.
            try Self.item(phone, body: done, identity: P256.Signing.PrivateKey()),
            // Sealed by another record key than the Mac's.
            try Self.item(phone, body: done, sealer: P256.KeyAgreement.PrivateKey()),
            // For another device of the pairing.
            try Self.item(phone, body: done, for: .random()),
            // Moved: sealed under one id, handed under another.
            try Self.item(phone, body: done, sealedAs: .random()),
            // Bytes that begin as a sealed item does and open as nothing.
            MailboxSocket.garbage(),
            // Said to come from a device: a phone's mailbox holds the Mac's alone.
            try Self.item(phone, body: done, from: .device(.random())),
        ]
        let mailbox = phone.mailbox()
        let kept = try mailbox.keep(RelayTaken(items: forged, state: nil, repeats: 0), mac: phone.mac)
        #expect(kept.done == Set(forged.map(\.id)), "acknowledged, since none will ever open")
        #expect(kept.remember.isEmpty && !kept.genuine, "and nothing of them remembered")
        #expect(mailbox.counts == PhoneMailbox.Counts(dropped: forged.count))
        #expect(phone.outbox.items.map(\.id) == [a.id], "never shown: the Outbox is as it was")
        if case .inMailbox = phone.outbox.items.first?.state {} else { Issue.record("the item's state changed") }

        // A push's kind is never a mailbox item, even sealed as one.
        let push = try Self.item(phone, kind: "push", body: done)
        #expect(try mailbox.keep(RelayTaken(items: [push], state: nil, repeats: 0), mac: phone.mac).done == [push.id])
        #expect(mailbox.counts.dropped == forged.count + 1 && phone.outbox.items.count == 1)
    }

    @Test func nothingIsAcknowledgedThatCouldStillBeKept() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        let taken = RelayTaken(items: [try Self.item(phone, body: Self.receipt(a.id, method: "abort"))], state: nil, repeats: 0)

        // The record key cannot be read now (before the first unlock, a Keychain that refuses): nothing acknowledged.
        #expect(throws: MailboxNotNow.noRecordKey) { try phone.mailbox(recordKey: { nil }).keep(taken, mac: phone.mac) }
        #expect(throws: MailboxNotNow.noRecordKey) {
            try phone.mailbox(recordKey: { throw KeysError.keychain(-25308, "read the record key") }).keep(taken, mac: phone.mac)
        }
        // The pairing ending: nothing more is kept.
        let closed = phone.mailbox()
        closed.close()
        #expect(throws: MailboxNotNow.closed) { try closed.keep(taken, mac: phone.mac) }
        // The store closed (the session ended): nothing can be written, so nothing is acknowledged.
        phone.store.close()
        #expect(throws: MailboxNotNow.storeClosed) { try phone.mailbox().keep(taken, mac: phone.mac) }
    }

    @Test func aMacItemOverADayOldIsRefusedAndAStateNeverGoesBack() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id])
        let mailbox = phone.mailbox()

        // A genuine receipt kept back by the relay past the day it keeps one: refused, and the item as it was.
        let old = try Self.item(phone, body: Self.receipt(a.id, method: "abort"), at: phone.clock.date.addingTimeInterval(-PhoneMailbox.oldest - 60))
        #expect(try mailbox.keep(RelayTaken(items: [old], state: nil, repeats: 0), mac: phone.mac).done == [old.id])
        #expect(phone.outbox.items.map(\.id) == [a.id] && mailbox.counts.stale == 1)

        // States: a newer one is taken, an older one refused, the same one again is nothing new.
        let seven = try Self.state(phone, number: 7)
        #expect(try mailbox.keep(RelayTaken(items: [], state: seven, repeats: 0), mac: phone.mac).done == [seven.id])
        #expect(phone.store.manifest.shownState == 7)
        let three = try Self.state(phone, number: 3)
        let refused = try mailbox.keep(RelayTaken(items: [], state: three, repeats: 0), mac: phone.mac)
        #expect(refused.done == [three.id] && !refused.genuine)
        #expect(phone.store.manifest.shownState == 7, "a relay cannot hand back an older state")
        let again = try mailbox.keep(RelayTaken(items: [], state: try Self.state(phone, number: 7), repeats: 0), mac: phone.mac)
        #expect(!again.genuine, "the same state again is nothing new: it does not hasten the next take")
        #expect(mailbox.counts.states == 2 && mailbox.counts.stale == 2)
        // A state not signed by the Mac is dropped and moves nothing.
        let forged = try Self.item(phone, kind: "state", number: 99, body: .object([]), identity: P256.Signing.PrivateKey())
        _ = try mailbox.keep(RelayTaken(items: [], state: RelayStateItem(id: forged.id, item: forged.item), repeats: 0), mac: phone.mac)
        #expect(phone.store.manifest.shownState == 7 && mailbox.counts.dropped == 1)
    }

    @Test func aMacItemDatedMoreThanAnHourAheadIsRefused() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id])
        let mailbox = phone.mailbox()
        let receipt = Self.receipt(a.id, method: "abort")
        // Two hours ahead of the phone's clock: refused, as a push dated so is (docs/iphone.md 7).
        let ahead = try Self.item(phone, body: receipt, at: phone.clock.date.addingTimeInterval(PhoneMailbox.ahead + 3_600))
        #expect(try mailbox.keep(RelayTaken(items: [ahead], state: nil, repeats: 0), mac: phone.mac).done == [ahead.id])
        #expect(phone.outbox.items.map(\.id) == [a.id] && mailbox.counts.stale == 1)
        // Half an hour ahead, a Mac's clock a little fast: taken.
        let soon = try Self.item(phone, body: receipt, at: phone.clock.date.addingTimeInterval(1_800))
        #expect(try mailbox.keep(RelayTaken(items: [soon], state: nil, repeats: 0), mac: phone.mac).genuine)
        #expect(phone.outbox.items.isEmpty)
    }

    @Test func theStatesSlotTakesAStateAlone() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id])
        let mailbox = phone.mailbox()
        // A genuine receipt the relay moved into the state's slot: dropped as moved, and the item as it was.
        let moved = try Self.item(phone, body: Self.receipt(a.id, method: "abort"))
        let kept = try mailbox.keep(RelayTaken(items: [], state: RelayStateItem(id: moved.id, item: moved.item), repeats: 0), mac: phone.mac)
        #expect(kept.done == [moved.id] && !kept.genuine)
        #expect(phone.outbox.items.map(\.id) == [a.id] && mailbox.counts.dropped == 1 && mailbox.counts.receipts == 0)
    }

    // MARK: - The item memory across launches (#1254, item 28)

    @Test func itemsRefusedForAgeDoNotWriteTheMemory() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let mailbox = phone.mailbox()
        let pending = try phone.outbox.add("abort", ["id": 1])
        let receipt = Self.receipt(pending.id, method: "abort")
        let current = try Self.item(phone, body: Self.receipt(ItemID.random().text))

        // Each take writes this file at most once, atomically, replacing its inode if it does.
        let path = phone.folder.url.appending(path: PhoneStore.memoryFile).path
        func fileNumber() throws -> NSNumber? {
            guard phone.folder.has(PhoneStore.memoryFile) else { return nil }
            let attributes = try FileManager.default.attributesOfItem(atPath: path)
            return try #require(attributes[.systemFileNumber] as? NSNumber)
        }
        var previous = try fileNumber()
        var writes = 0
        func take(_ items: [RelayMailItem]) throws -> MailboxKept {
            let result = try mailbox.keep(RelayTaken(items: items, state: nil, repeats: 0), mac: phone.mac)
            let next = try fileNumber()
            if next != previous { writes += 1 }
            previous = next
            return result
        }

        #expect(try take([current]).remember == [current])
        #expect(writes == 1)
        let original = phone.store.itemMemory
        let date = phone.store.manifest.itemMemoryAt
        phone.clock.advance(1)
        for _ in 0..<3 {
            let old = try Self.item(phone, body: receipt, at: phone.clock.date.addingTimeInterval(-PhoneMailbox.oldest - 1))
            let ahead = try Self.item(phone, body: receipt, at: phone.clock.date.addingTimeInterval(PhoneMailbox.ahead + 60))
            let refused = try take([old, ahead])
            #expect(refused.done == [old.id, ahead.id] && refused.remember.isEmpty && !refused.genuine)
        }
        #expect(writes == 1, "only the current item wrote memory")
        #expect(mailbox.counts.stale == 6)
        #expect(phone.store.itemMemory == original && phone.store.manifest.itemMemoryAt == date)
        #expect(phone.outbox.items == [pending])
    }

    @Test func aNewTakeAfterTheClockGoesBackDoesNotLowerTheMemoryDate() async throws {
        let clock = Clock()
        clock.date = Date(timeIntervalSince1970: 1_790_000_000)
        let phone = try await Self.phone(clock: clock)
        defer { phone.end() }
        let mailbox = phone.mailbox()
        let first = try Self.item(phone, body: Self.receipt(ItemID.random().text))
        #expect(try mailbox.keep(RelayTaken(items: [first], state: nil, repeats: 0), mac: phone.mac).remember == [first])
        let writtenAt = clock.date

        clock.advance(-3_600)
        let next = try Self.item(phone, body: Self.receipt(ItemID.random().text))
        #expect(try mailbox.keep(RelayTaken(items: [next], state: nil, repeats: 0), mac: phone.mac).remember == [next])
        #expect(phone.store.itemMemory.count == 2)
        #expect(phone.store.manifest.itemMemoryAt == writtenAt)
        #expect(StoreManifest.read(phone.folder)?.itemMemoryAt == writtenAt)
    }

    @Test func anItemDatedAheadIsRememberedForTheFullAcceptanceWindow() async throws {
        let clock = Clock()
        clock.date = Date(timeIntervalSince1970: 1_790_000_000)
        let phone = try await Self.phone(clock: clock)
        defer { phone.end() }
        let ahead = try Self.item(phone, body: Self.receipt(ItemID.random().text), at: clock.date.addingTimeInterval(3_600))
        let taken = RelayTaken(items: [ahead], state: nil, repeats: 0)
        let first = phone.mailbox()
        #expect(try first.keep(taken, mac: phone.mac).remember == [ahead])
        #expect(first.counts == PhoneMailbox.Counts(receipts: 1))
        phone.store.close()

        clock.advance(25 * 3_600 + 30 * 60)
        let later = Self.relaunched(phone)
        defer { later.store.close() }
        #expect(phone.folder.has(PhoneStore.memoryFile))
        let repeated = try later.mailbox.keep(taken, mac: phone.mac)
        #expect(repeated.done == [ahead.id] && repeated.remember.isEmpty)
        #expect(later.mailbox.counts == PhoneMailbox.Counts(repeats: 1))

        // Another take must not prune the first entry. The age limit still accepts it at the exact boundary.
        let next = try Self.item(phone, body: Self.receipt(ItemID.random().text))
        #expect(try later.mailbox.keep(RelayTaken(items: [next], state: nil, repeats: 0), mac: phone.mac).remember == [next])
        clock.advance(30 * 60)
        let atTheBoundary = try later.mailbox.keep(taken, mac: phone.mac)
        #expect(atTheBoundary.done == [ahead.id] && atTheBoundary.remember.isEmpty)
        #expect(later.mailbox.counts == PhoneMailbox.Counts(receipts: 1, repeats: 2))
    }

    /// What a take kept is remembered in the store before `keep` returns, so before anything is acknowledged, and a
    /// relaunch remembers it: the relay handing it over again is acknowledged, and nothing is acted on again.
    @Test func whatWasKeptIsRememberedAcrossALaunch() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id])
        let receipt = try Self.item(phone, body: Self.receipt(a.id, "refused", why: Self.noLongerWaiting, method: "abort"))
        let forged = try Self.item(phone, body: Self.receipt(a.id, method: "abort"), identity: P256.Signing.PrivateKey())

        let mailbox = phone.mailbox()
        #expect(!phone.folder.has(PhoneStore.memoryFile))
        let kept = try mailbox.keep(RelayTaken(items: [receipt, forged], state: nil, repeats: 0), mac: phone.mac)
        #expect(kept.done == [receipt.id, forged.id] && kept.remember == [receipt])
        // Written by the time `keep` returns, which is before the take's `took`.
        #expect(phone.folder.has(PhoneStore.memoryFile))
        #expect(phone.store.itemMemory.contains(receipt, at: Self.ms(phone.clock.date)))
        #expect(!phone.store.itemMemory.contains(forged, at: Self.ms(phone.clock.date)), "what did not verify is never remembered")
        #expect(mailbox.itemMemory == phone.store.itemMemory, "handed to the next relay connection")
        phone.store.close()
        #expect(mailbox.itemMemory.count == 0, "nothing while the store is closed")

        // Relaunched, an hour later: the same receipt again changes nothing, and is acknowledged.
        phone.clock.advance(3_600)
        let later = Self.relaunched(phone)
        defer { later.store.close() }
        #expect(later.mailbox.itemMemory.contains(receipt, at: Self.ms(phone.clock.date)), "read as the store opened")
        let again = try later.mailbox.keep(RelayTaken(items: [receipt], state: nil, repeats: 0), mac: phone.mac)
        #expect(again.done == [receipt.id] && again.remember.isEmpty && !again.genuine)
        #expect(later.mailbox.counts == PhoneMailbox.Counts(repeats: 1), "not opened or kept again")
        #expect(later.outbox.items.map(\.id) == [a.id])

        // Past the full acceptance window, the memory has let it go and the age limit refuses it instead.
        phone.clock.advance(PhoneMailbox.memoryLifetime - 3_600 + 1)
        let old = try later.mailbox.keep(RelayTaken(items: [receipt], state: nil, repeats: 0), mac: phone.mac)
        #expect(old.done == [receipt.id] && later.mailbox.counts.stale == 1)
    }

    /// The memory and what was kept are two writes: what was kept first, then the memory. A memory that cannot be written
    /// acknowledges nothing; what was kept stays kept, and the next take keeps it again, harmlessly, and remembers it.
    @Test func aMemoryThatCannotBeWrittenAcknowledgesNothing() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        let b = try phone.outbox.add("abort", ["id": 2])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id, b.id])
        let receipt = try Self.item(phone, body: Self.receipt(a.id, method: "abort"))
        let mailbox = phone.mailbox()

        try Self.blockWrites(to: PhoneStore.memoryFile, in: phone.folder)
        #expect(throws: MailboxNotNow.notKept) { try mailbox.keep(RelayTaken(items: [receipt], state: nil, repeats: 0), mac: phone.mac) }
        #expect(phone.outbox.items.map(\.id) == [b.id], "what was kept stays kept")
        #expect(phone.store.itemMemory.count == 0)

        // As a phone that ended between the two writes finds it: kept, not remembered. Taken again, it changes nothing,
        // and is remembered and acknowledged this time.
        try phone.folder.remove(PhoneStore.memoryFile)
        let again = try mailbox.keep(RelayTaken(items: [receipt], state: nil, repeats: 0), mac: phone.mac)
        #expect(again.done == [receipt.id] && again.remember == [receipt] && !again.genuine)
        #expect(phone.outbox.items.map(\.id) == [b.id])
        #expect(phone.store.itemMemory.contains(receipt, at: Self.ms(phone.clock.date)))
    }

    /// The other order is never taken: an item whose keeping failed is not remembered, so a later take is not dropped as a
    /// repeat and acknowledged without it having been kept.
    @Test func whatWasNotKeptIsNeverRemembered() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        let b = try phone.outbox.add("abort", ["id": 2])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id, b.id])
        let receipt = try Self.item(phone, body: Self.receipt(a.id, method: "abort"))
        let mailbox = phone.mailbox()

        // The Outbox cannot be written: the receipt is not kept, and neither is the memory.
        try Self.blockWrites(to: PhoneStore.outboxFile, in: phone.folder)
        #expect(throws: MailboxNotNow.notKept) { try mailbox.keep(RelayTaken(items: [receipt], state: nil, repeats: 0), mac: phone.mac) }
        #expect(phone.store.itemMemory.count == 0 && !phone.folder.has(PhoneStore.memoryFile))

        // Once it can be, the receipt is kept, then remembered.
        try phone.folder.remove(PhoneStore.outboxFile)
        let kept = try mailbox.keep(RelayTaken(items: [receipt], state: nil, repeats: 0), mac: phone.mac)
        #expect(kept.genuine && phone.outbox.items.map(\.id) == [b.id])
        #expect(phone.store.itemMemory.contains(receipt, at: Self.ms(phone.clock.date)))
    }

    /// Through the connection after a relaunch: the relay handing over again what was kept before it (its `took` lost,
    /// say) is acknowledged and not kept again, whether the relay client drops it (given the store's memory) or the
    /// mailbox does.
    @Test func theRelayRemembersAcrossALaunchThroughTheConnection() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id])
        let receipt = try Self.item(phone, body: Self.receipt(a.id, "refused", why: Self.noLongerWaiting, method: "abort"))
        #expect(try phone.mailbox().keep(RelayTaken(items: [receipt], state: nil, repeats: 0), mac: phone.mac).genuine)
        phone.store.close()

        // Relaunched: a relay that hands the same receipt over again, as if its `took` had been lost.
        let later = Self.relaunched(phone)
        defer { later.store.close() }
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: true))
        relay.forPhone.withLock { $0.items = [receipt] }
        let (connection, mailbox) = try Self.connection(phone, relay: relay, mailbox: later.mailbox)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { relay.tooks.withLock { $0 } == [[receipt.id.text]] }, "acknowledged")
        #expect(mailbox.counts.receipts == 0 && mailbox.counts.dropped == 0, "and not kept again")
        #expect(later.outbox.items.first?.state == .notSent(Self.noLongerWaiting))
    }

    /// What `RelayItemMemory` counts time in.
    static func ms(_ date: Date) -> Int64 { Int64((date.timeIntervalSince1970 * 1_000).rounded(.down)) }

    @Test func aReceiptIsReadStrictly() {
        let nonce = ItemID.random().text
        #expect(MacReceipt(Self.receipt(nonce)) == MacReceipt(Self.receipt(nonce)))
        #expect(MacReceipt(Self.receipt(nonce))?.taken == true)
        #expect(MacReceipt(Self.receipt(nonce, "refused", why: "No."))?.why == "No.")
        #expect(MacReceipt(.object([("nonce", .string(nonce)), ("method", .null), ("outcome", .string("refused"))]))?.taken == false)
        #expect(MacReceipt(Self.receipt("not an id")) == nil)
        #expect(MacReceipt(Self.receipt(nonce, "maybe")) == nil)
        #expect(MacReceipt(.object([("nonce", .string(nonce)), ("outcome", .string("done")), ("more", .string("?"))])) == nil)
        #expect(MacReceipt(.object([("nonce", .string(nonce)), ("outcome", .string("refused")), ("why", .integer(1))])) == nil)
        #expect(MacReceipt(.string(nonce)) == nil)
    }

    // MARK: - The Outbox's items and the mailbox

    @Test func anItemHandedToTheMailboxGoesOnlyThroughIt() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])

        // Handed to the mailbox, with no answer from the relay: it may be there, so it never goes on the channel.
        let mailbox = Courier(.unreachable("pi²'s relay did not answer."), mailbox: true)
        #expect(await phone.outbox.send(through: mailbox).stopped != nil)
        #expect(phone.outbox.items.first?.mailbox == true && phone.outbox.items.first?.state == .waiting)
        let channel = ChannelCourier()
        #expect(await phone.outbox.send(through: channel).taken.isEmpty)
        #expect(channel.handed.isEmpty, "the channel's courier is not handed what the mailbox may hold")
        let flagged = try #require(phone.outbox.items.first)
        #expect(!EngineOutboxCourier(AppSession().engine).carries(flagged) && !EngineOutboxCourier(AppSession().engine).putsInMailbox)
        mailbox.outcome = .inMailbox
        #expect(await phone.outbox.send(through: mailbox).inMailbox == [a.id])
        #expect(mailbox.handed == [a.id, a.id], "the same item, with the same id, the second time")

        // One the mailbox's courier did not carry, nothing of it having left the phone, is as it was.
        let b = try phone.outbox.add("abort", ["id": 2])
        mailbox.outcome = .notCarried(MailboxCourier.tooLong)
        let report = await phone.outbox.send(through: mailbox)
        #expect(report.stopped == nil && report.inMailbox.isEmpty)
        #expect(phone.outbox.items.last?.mailbox == nil && phone.outbox.items.last?.state == .waiting && phone.outbox.items.last?.tries == 0)
        #expect(await phone.outbox.send(through: channel).taken == [b.id], "and goes on the channel")
    }

    /// A notification action's courier (`PushMailbox`, #691) marks what it puts as the mailbox's alone, as `MailboxCourier`
    /// does: a put whose answer was lost may be stored at the relay, and the item must not go on the channel too.
    @Test func aNotificationActionsPutIsMarkedAndNeverGoesOnTheChannel() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let software = phone.software
        let ends = PushMailbox.Ends(
            pairing: phone.pairing, device: phone.device, macRecordKey: phone.paired.mac.recordKey.publicKey, recordKey: software.record,
            deviceKey: software.device, presence: software.softwarePresence)
        let channel = ChannelCourier()
        let engine = EngineOutboxCourier(AppSession().engine)

        // The relay stored it and its answer was lost: the item waits, marked, and the channel's courier does not take it.
        let stop = try phone.outbox.add("abort", ["id": 1])
        let lost = PushMailbox(ends: { ends }, put: { _, _, _ in throw RemoteKitError("mailbox", PushMailbox.unreachable) })
        #expect(await phone.outbox.send(through: lost).stopped != nil)
        let waiting = try #require(phone.outbox.items.first)
        #expect(waiting.id == stop.id && waiting.state == .waiting && waiting.tries == 1)
        #expect(waiting.mailbox == true, "marked for the mailbox alone")
        #expect(!engine.carries(waiting))
        #expect(await phone.outbox.send(through: channel).taken.isEmpty && channel.handed.isEmpty)
        // It goes again through the mailbox, under the same id.
        var put: [ItemID] = []
        let stores = PushMailbox(ends: { ends }, put: { _, id, _ in put.append(id) })
        #expect(await phone.outbox.send(through: stores).inMailbox == [stop.id])
        #expect(put.map(\.text) == [stop.id])

        // Nothing left the phone (the relay not ready, no keys, a new Face ID key waiting): no mark, and the channel takes it.
        // The relay not ready stops the round (#1254); the rest go on to the next.
        for (courier, stops) in [
            (PushMailbox(ends: { ends }, put: { _, _, _ in throw PushMailbox.NotSent() }), true),
            (PushMailbox(ends: { nil }, put: { _, _, _ in Issue.record("put with no keys") }), false),
        ] {
            let message = try phone.outbox.add("submit", ["id": 2, "text": "not yet"])
            let report = await phone.outbox.send(through: courier)
            #expect(report.stopped == (stops ? PushMailbox.unreachable : nil) && report.inMailbox.isEmpty)
            let item = try #require(phone.outbox.items.first { $0.id == message.id })
            #expect(item.mailbox == nil && item.state == .waiting && item.tries == 0)
            #expect(engine.carries(item))
            #expect(await phone.outbox.send(through: channel).taken == [message.id])
        }
        software.softwarePresence.waiting.withLock { $0 = true }
        defer { software.softwarePresence.waiting.withLock { $0 = false } }
        let answer = try phone.outbox.add("abort", ["id": 3])
        #expect(await phone.outbox.send(through: stores).inMailbox.isEmpty)
        #expect(phone.outbox.items.first { $0.id == answer.id }?.mailbox == nil)
    }

    @Test func aReceiptThatCameWhileItsItemWasOnItsWayStands() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        let courier = Courier(.unreachable("pi²'s relay did not answer."), mailbox: true)
        let outbox = phone.outbox
        courier.during = { item in outbox.receipt(for: item.id, taken: false, why: Self.noLongerWaiting) }
        _ = await outbox.send(through: courier)
        #expect(outbox.items.map(\.id) == [a.id])
        #expect(outbox.items.first?.state == .notSent(Self.noLongerWaiting), "the Mac's word is not undone by the round")
    }

    // MARK: - What the phone puts, and when (#1254)

    /// `MailboxCourier` for `phone`'s pairing and software keys, as the connection makes it, with the Mac away.
    static func courier(
        _ phone: Phone, sealed: MailboxSealed? = nil, put: @escaping @MainActor (Data, ItemID, Bool) async -> MailboxPut
    ) -> MailboxCourier {
        let software = phone.software
        let clock = phone.clock
        return MailboxCourier(
            mac: phone.mac, keys: software.paired, recordKey: { software.record }, isOpen: { true }, macAway: { true }, put: put,
            now: { clock.date }, sealed: sealed)
    }

    /// The request item `put` holds, opened as pi² Remote opens it.
    static func opened(_ phone: Phone, _ item: Data, id: ItemID, presenceKey: P256.Signing.PublicKey? = nil) throws -> RequestItem {
        let software = phone.software
        return try SealedItem.openRequest(
            item, at: ItemAddress(pairing: phone.pairing, reader: .mac, id: id), readerKey: phone.paired.mac.recordKey, writer: phone.device,
            writerRecordKey: software.record.publicKey, deviceKey: software.device.publicKey,
            presenceKey: presenceKey ?? software.softwarePresence.key.publicKey)
    }

    @Test func sendingAnExpiredStopAgainKeepsItsNonceButNotTheExpiredSeal() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let faceID = FakeFaceID()
        let keys = FakePresenceKeys()
        let presence = PresenceSession(keys: keys, faceID: faceID, mode: .checkPerConnection)
        await presence.open()
        let sealed = phone.mailbox().sealed
        let paired = phone.software.paired
        var puts: [(Data, ItemID)] = []
        let inner = MailboxCourier(mac: phone.mac,
            keys: PairedKeys(device: paired.device, presence: presence, channel: paired.channel, publicKeys: paired.publicKeys),
            recordKey: { phone.software.record }, isOpen: { true }, macAway: { true }, put: { data, id, _ in
                puts.append((data, id))
                return .unknown
            }, now: { phone.clock.date }, sealed: sealed)
        let courier = RemoteConnection.ConnectionMailboxCourier(inner: inner, asksFaceID: { presence.asksFaceIDEachSignature })
        let stop = try phone.outbox.add("abort", ["id": 1])
        let firstAt = Self.ms(phone.clock.date)
        await phone.outbox.send(through: courier)
        #expect(faceID.checks == 2 && keys.signatures == 1 && puts.count == 1)
        phone.clock.advance(86_400 + OutboxItem.mailboxMargin + 1)
        await phone.outbox.send(through: courier)
        #expect(faceID.checks == 2 && keys.signatures == 1 && puts.count == 1)

        _ = try phone.outbox.sendAgain(#require(phone.outbox.shown.first))
        let renewedAt = Self.ms(phone.clock.date)
        await phone.outbox.send(through: courier)
        #expect(faceID.checks == 3 && keys.signatures == 2)
        try #require(puts.map { $0.1.text } == [stop.id, stop.id])
        let opened = try puts.map { try Self.opened(phone, $0.0, id: $0.1, presenceKey: keys.key.publicKey) }
        #expect(opened.map(\.at) == [firstAt, renewedAt] && renewedAt > firstAt)
        #expect(opened.allSatisfy { $0.nonce.text == stop.id && $0.method == "abort" && $0.params["outboxId"] == nil })

        await phone.outbox.send(through: courier)
        #expect(puts.count == 3 && puts.last?.0 == puts[1].0)
        sealed.keepOnly([])
        await phone.outbox.send(through: courier)
        #expect(faceID.checks == 3 && keys.signatures == 2 && puts.count == 3)
    }

    /// What goes into the Mac's mailbox is padded inside the seal to 1, 2, 4, 8 or 16 KB (item 23 of #1254), by both
    /// couriers that put there: a stop, an answer and a short message are the same size to the relay, and every one
    /// still opens and verifies as the engine's request.
    @Test func whatThePhonePutsIsPaddedToOneOfFiveSizes() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        var puts: [(item: Data, id: ItemID)] = []
        let courier = Self.courier(phone) { item, id, _ in
            puts.append((item, id))
            return .stored
        }
        let written = [
            try phone.outbox.add("abort", ["id": 1]),
            try phone.outbox.add("inbox.decide", ["id": "a-1", "decision": "once"]),
            try phone.outbox.add("submit", ["id": 1, "text": "Yes"]),
            try phone.outbox.add("submit", ["id": 1, "text": String(repeating: "a", count: 1_500)]),
            try phone.outbox.add("submit", ["id": 1, "text": String(repeating: "a", count: 4_000)]),
        ]
        #expect(await phone.outbox.send(through: courier).inMailbox == written.map(\.id))
        #expect(puts.map(\.item.count) == [1_024, 1_024, 1_024, 4_096, 16_384])
        for (put, item) in zip(puts, written) {
            let request = try Self.opened(phone, put.item, id: put.id)
            #expect(request.method == item.method)
            #expect(JSON.text(request.params) == JSON.text(try JSON.parse(Data(item.params.utf8))))
        }

        // A notification action's courier pads the same way.
        let software = phone.software
        let ends = PushMailbox.Ends(
            pairing: phone.pairing, device: phone.device, macRecordKey: phone.paired.mac.recordKey.publicKey, recordKey: software.record,
            deviceKey: software.device, presence: software.softwarePresence)
        var pushed: [(item: Data, id: ItemID)] = []
        let answer = try phone.outbox.add("inbox.decide", ["id": "a-2", "decision": "deny"])
        #expect(await phone.outbox.send(through: PushMailbox(ends: { ends }, put: { item, id, _ in pushed.append((item, id)) })).inMailbox == [answer.id])
        let handed = try #require(pushed.first)
        #expect(handed.item.count == 1_024)
        #expect(try Self.opened(phone, handed.item, id: handed.id).method == "inbox.decide")

        // At the edges: what fills a size exactly stays as it is; a byte more goes to the next.
        let fits = Data("{\"a\":\"\(String(repeating: "x", count: 1_024 - RelayLimits.minItem - 8))\"}".utf8)
        #expect(fits.count + RelayLimits.minItem == 1_024 && MailboxPadding.padded(fits) == fits)
        let over = Data("{\"a\":\"\(String(repeating: "x", count: 1_024 - RelayLimits.minItem - 7))\"}".utf8)
        #expect(MailboxPadding.padded(over).count + RelayLimits.minItem == 2_048)
        #expect(try JSON.parse(MailboxPadding.padded(over)) == JSON.parse(over))
    }

    /// A put again, after the relay did not answer or was not ready, sends the bytes sealed the first time and asks no
    /// new presence signature (item 25 of #1254): in Face ID's fallback mode each signature is a Face ID prompt, and a
    /// retry the person did nothing for must not raise one. Through the connection, whose relay refuses every put and
    /// whose rounds try again every half second.
    @Test func aPutAgainSendsWhatWasSealedAndAsksNoNewSignature() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        phone.paired.mac.stop()
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false, failChannelSends: true, refusePuts: "mailbox-full"))
        let (connection, mailbox) = try Self.connection(phone, relay: relay)
        let stop = try phone.outbox.add("abort", ["id": 1])
        connection.start()
        defer { connection.stop() }
        let putTexts = { relay.sent.withLock { $0.map(\.text).filter { $0.hasPrefix(#"{"put""#) } } }
        #expect(await Wait.until(90) { putTexts().count >= 3 }, "\(connection.connection)")
        let presence = phone.software.softwarePresence
        let requests = presence.signed.withLock { $0 }.filter { String(decoding: $0, as: UTF8.self).contains(#""kind":"request""#) }
        #expect(requests.count == 1, "one presence signature for \(putTexts().count) puts")
        #expect(Set(putTexts()).count == 1, "the same put each time")
        #expect(phone.outbox.items.first?.mailbox == true && phone.outbox.items.first?.isPending == true)

        // Kept only while the presence key is the one that signed it, and only while the item is pending.
        let der = try #require(try presence.presencePublicKeyDER())
        #expect(mailbox.sealed.item(for: stop.id, presenceKey: der) != nil)
        #expect(mailbox.sealed.item(for: stop.id, presenceKey: Data(der.reversed())) == nil)
        _ = phone.outbox.receipt(for: stop.id, taken: true)
        #expect(await Wait.until { mailbox.sealed.item(for: stop.id, presenceKey: der) == nil })
    }

    /// A round for the mailbox waits for the round ahead of it a while at most, then stops having handed nothing over
    /// (item 26 of #1254): a channel's round that hangs no longer holds the mailbox's rounds and a notification action's.
    /// The channel's round itself waits as long as it takes.
    @Test func aRoundForTheMailboxWaitsForTheRoundAheadAWhileAtMost() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let outbox = Outbox(store: phone.store, now: { phone.clock.date }, roundWait: .milliseconds(300))
        let a = try outbox.add("abort", ["id": 1])
        let b = try outbox.add("abort", ["id": 2])
        let hanging = HeldCourier(mailbox: false)
        let channelRound = Task { await outbox.send(through: hanging) }
        #expect(await Wait.until { hanging.handed == [a.id] })

        // The mailbox's round gives up after its wait, having handed nothing over, and says why.
        let mailbox = Courier(.inMailbox, mailbox: true)
        let ended = Ended()
        let mailboxRound = Task {
            let report = await outbox.send(through: mailbox)
            ended.yes = true
            return report
        }
        let waited = await Wait.until(3) { ended.yes }
        hanging.held = false
        #expect(waited, "the mailbox's round still waits for the channel's")
        let report = await mailboxRound.value
        #expect(report.stopped == Outbox.busy && report.inMailbox.isEmpty && mailbox.handed.isEmpty)
        _ = await channelRound.value
        #expect(hanging.handed == [a.id, b.id] && outbox.items.isEmpty, "the channel's round went on once let go")

        // A channel's round waits for one that holds the Outbox past that wait, and goes after it.
        let c = try outbox.add("abort", ["id": 3])
        let slow = HeldCourier(mailbox: true)
        let held = Task { await outbox.send(through: slow) }
        #expect(await Wait.until { !slow.handed.isEmpty })
        let channel = ChannelCourier()
        let after = Task { await outbox.send(through: channel) }
        try await Task.sleep(for: .milliseconds(800))
        #expect(channel.handed.isEmpty)
        slow.outcome = .notCarried(MailboxCourier.tooLong)
        slow.held = false
        _ = await held.value
        #expect(await after.value.taken == [c.id])
        #expect(outbox.items.isEmpty)
    }

    @MainActor
    final class Ended {
        var yes = false
    }

    /// A courier that holds each item until the test lets it go.
    @MainActor
    final class HeldCourier: OutboxCourier {
        let putsInMailbox: Bool
        var held = true
        var outcome = OutboxDelivery.taken
        private(set) var handed: [String] = []

        init(mailbox: Bool) { putsInMailbox = mailbox }

        func carries(_ item: OutboxItem) -> Bool { true }

        func deliver(_ item: OutboxItem) async -> OutboxDelivery {
            handed.append(item.id)
            while held { try? await Task.sleep(for: .milliseconds(20)) }
            return outcome
        }
    }

    /// A notification action's round stops at the first put the relay was not ready for (item 29 of #1254): no other item
    /// is marked for the mailbox and kept waiting a while of its own, which iOS may cut short, leaving it marked though
    /// nothing of it left the phone.
    @Test func aNotificationActionsRoundStopsAtTheFirstPutTheRelayWasNotReadyFor() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let software = phone.software
        let ends = PushMailbox.Ends(
            pairing: phone.pairing, device: phone.device, macRecordKey: phone.paired.mac.recordKey.publicKey, recordKey: software.record,
            deviceKey: software.device, presence: software.softwarePresence)
        let items = try (1...3).map { try phone.outbox.add("abort", ["id": $0]) }
        var tried: [ItemID] = []
        let notReady = PushMailbox(ends: { ends }, put: { _, id, _ in
            tried.append(id)
            throw PushMailbox.NotSent()
        })
        let report = await phone.outbox.send(through: notReady)
        #expect(report.stopped == PushMailbox.unreachable && report.inMailbox.isEmpty)
        #expect(tried.map(\.text) == [items[0].id], "one wait for the relay, not one for each item")
        #expect(phone.outbox.items.allSatisfy { $0.mailbox == nil && $0.state == .waiting && $0.tries == 0 })
    }

    /// A notification action's round waits for the relay before it marks an item for the mailbox (item 63 of #1254): with
    /// the relay not ready, an item iOS cuts pi² off from during that wait is not the mailbox's on disk, and goes on the
    /// channel after the next launch. The wait running out stops the round with nothing marked or put; an item removed
    /// during the wait is not put; once the relay is ready, the item is marked, then put, once.
    @Test func aNotificationActionsItemIsMarkedOnlyOnceTheRelayIsReady() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let software = phone.software
        let ends = PushMailbox.Ends(
            pairing: phone.pairing, device: phone.device, macRecordKey: phone.paired.mac.recordKey.publicKey, recordKey: software.record,
            deviceKey: software.device, presence: software.softwarePresence)
        // A store of the test's own, whose key it keeps, to read it again as the next launch does.
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let key = SymmetricKey(size: .bits256)
        let store = PhoneStore(folder: folder)
        store.open(key: key)
        defer { store.close() }
        let outbox = Outbox(store: store)
        let answer = try outbox.add("inbox.decide", ["id": "a-1", "decision": "deny"])
        let relay = RelayGate()
        var put: [ItemID] = []
        let courier = PushMailbox(ends: { ends }, ready: { await relay.wait() }, put: { _, id, _ in put.append(id) })

        let round = Task { await outbox.send(through: courier) }
        #expect(await Wait.until { relay.waiting }, "the round waits for the relay")
        // iOS ends pi² here: what is on disk is what the next launch finds.
        let relaunched = PhoneStore(folder: folder)
        relaunched.open(key: key)
        let kept = try #require(relaunched.outbox.first { $0.id == answer.id })
        #expect(kept.mailbox == nil && kept.state == .waiting, "not the mailbox's: nothing of it left the phone")
        #expect(EngineOutboxCourier(AppSession().engine).carries(kept))
        let channel = ChannelCourier()
        #expect(await Outbox(store: relaunched).send(through: channel).taken == [answer.id], "and it goes on the channel")
        relaunched.close()

        // Had pi² not been cut off: the relay not ready within the wait stops the round, nothing marked or put.
        relay.answer = false
        let report = await round.value
        #expect(report.stopped == PushMailbox.unreachable && report.inMailbox.isEmpty && put.isEmpty)
        #expect(outbox.items.map(\.id) == [answer.id])
        #expect(outbox.items.allSatisfy { $0.mailbox == nil && $0.state == .waiting && $0.tries == 0 })

        // Removed during the wait: not put.
        relay.answer = nil
        let removed = Task { await outbox.send(through: courier) }
        #expect(await Wait.until { relay.waiting })
        try outbox.remove(answer.id)
        relay.answer = true
        #expect(await removed.value.inMailbox.isEmpty && put.isEmpty)

        // The relay ready: marked, then put, once.
        let again = try outbox.add("inbox.decide", ["id": "a-2", "decision": "deny"])
        #expect(await outbox.send(through: courier).inMailbox == [again.id])
        #expect(put.map(\.text) == [again.id])
        #expect(outbox.items.first?.mailbox == true)
    }

    /// A relay the test makes ready, or not, while a round waits for it.
    @MainActor
    final class RelayGate {
        /// The answer to give; nil: the wait goes on.
        var answer: Bool?
        private(set) var waiting = false

        func wait() async -> Bool {
            waiting = true
            defer { waiting = false }
            while true {
                if let answer { return answer }
                try? await Task.sleep(for: .milliseconds(20))
            }
        }
    }

    /// Whether the connection's relay is ready to put in the Mac's mailbox (item 63 of #1254): no once its wait runs out with
    /// the relay not ready, yes once it is, and no at once once Unpair has started, and after.
    @Test func theRelayIsReadyToPutOnlyWhileTheConnectionMayPut() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let unreachable = try ConnectionTests.relayed(phone.paired, relay: UnreachableRelay())
        unreachable.start()
        let started = ContinuousClock.now
        #expect(await unreachable.relayReady(within: .milliseconds(500)) == false)
        #expect(ContinuousClock.now - started >= .milliseconds(500), "it waited")
        unreachable.stop()

        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false, holdLeave: true))
        let (connection, _) = try Self.connection(phone, relay: relay, leaveWithin: .seconds(2))
        connection.start()
        defer { connection.stop() }
        #expect(await connection.relayReady(within: .seconds(10)))
        let leaving = Task { await connection.unpairHere() }
        try await Task.sleep(for: .milliseconds(200))
        let asked = ContinuousClock.now
        #expect(await connection.relayReady(within: .seconds(10)) == false, "Unpair has started")
        #expect(ContinuousClock.now - asked < .seconds(1), "at once")
        _ = await leaving.value
        #expect(await connection.relayReady(within: .seconds(10)) == false, "unpaired")
    }

    /// A cancelled task's wait for the relay ends at once (#1254, item 106): its 50 ms sleep no longer sleeps once the
    /// task is cancelled, so the wait would look again and again on the main actor until its deadline. `relayReady` then
    /// answers not ready, and a put's own wait (`putInMailbox`) nil, nothing having gone to the relay.
    @Test func aCancelledWaitForTheRelayEndsAtOnce() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let unreachable = try ConnectionTests.relayed(phone.paired, relay: UnreachableRelay())
        unreachable.start()
        defer { unreachable.stop() }
        // There is a relay path to wait for: a wait that is not cancelled runs to its end.
        let started = ContinuousClock.now
        #expect(await unreachable.relayReady(within: .milliseconds(200)) == false)
        #expect(ContinuousClock.now - started >= .milliseconds(200), "it waited")

        let asked = ContinuousClock.now
        let ready = Task { @MainActor in await unreachable.relayReady(within: .seconds(20)) }
        ready.cancel()
        #expect(await ready.value == false)
        #expect(ContinuousClock.now - asked < .seconds(10), "relayReady did not wait for its deadline")

        let putAsked = ContinuousClock.now
        let put = Task { @MainActor in
            await unreachable.putInMailbox(Data("item".utf8), id: ItemID.random(), presence: false, within: .seconds(20))
        }
        put.cancel()
        #expect(await put.value == nil)
        #expect(ContinuousClock.now - putAsked < .seconds(10), "putInMailbox did not wait for its deadline")
    }

    /// An item handed to the mailbox that waited past its lifetime with no word from the Mac (its put unanswered, or
    /// refused by a relay that may lie) may have been stored and taken: it says so, not that it was not sent (item 30 of
    /// #1254). One never handed to the mailbox says it was not sent.
    @Test func aMailboxItemThatExpiresWaitingSaysTheMacDidNotSay() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let marked = try phone.outbox.add("abort", ["id": 1])
        #expect(await phone.outbox.send(through: Courier(.unreachable(MailboxCourier.relayDidNotTake), mailbox: true)).stopped != nil)
        let never = try phone.outbox.add("abort", ["id": 2])
        #expect(phone.outbox.items.map(\.mailbox) == [true, nil])
        phone.clock.advance(86_400 + OutboxItem.mailboxMargin + 1)
        phone.outbox.expire()
        #expect(phone.outbox.items.first { $0.id == marked.id }?.state == .notKnown)
        #expect(phone.outbox.items.first { $0.id == never.id }?.state == .notSent(never.tooLate))

        // The same when a round finds it expired.
        let later = try phone.outbox.add("abort", ["id": 3])
        #expect(await phone.outbox.send(through: Courier(.unreachable(MailboxCourier.relayDidNotTake), mailbox: true)).stopped != nil)
        phone.clock.advance(86_400 + OutboxItem.mailboxMargin + 1)
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).notSent == [later.id])
        #expect(phone.outbox.items.first { $0.id == later.id }?.state == .notKnown)
    }

    // MARK: - Through a relay

    /// A connection to `phone`'s Mac whose relay is `relay`, with the phone's mailbox joined and the waits short.
    static func connection(
        _ phone: Phone, relay: MailboxRelay, mailbox: PhoneMailbox? = nil, leaveWithin: Duration = .seconds(10), pushTokens: PushTokenSource? = nil,
        activityTokens: ActivityTokenSource? = nil, relayOptions: RelayOptions? = nil
    ) throws -> (RemoteConnection, PhoneMailbox) {
        let connection = try ConnectionTests.relayed(
            phone.paired, relay: relay, leaveWithin: leaveWithin, pushTokens: pushTokens, relayOptions: relayOptions, activityTokens: activityTokens)
        connection.backoff = RelayBackoff(first: 100, longest: 400)
        connection.mailboxSettle = .milliseconds(100)
        connection.mailboxRetry = .milliseconds(500)
        let mailbox = mailbox ?? phone.mailbox()
        connection.mailbox = mailbox
        return (connection, mailbox)
    }

    @Test func theMailboxIsTakenAtReadyAndOnMailAndAcknowledgedOnceKept() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("submit", ["id": 1, "text": "one"])
        let b = try phone.outbox.add("abort", ["id": 1])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id, b.id])

        let relay = MailboxRelay(MailboxRelay.Script(macOnline: true))
        let first = try Self.item(phone, body: Self.receipt(a.id))
        relay.forPhone.withLock { $0.items = [first] }
        let (connection, mailbox) = try Self.connection(phone, relay: relay)
        connection.start()
        defer { connection.stop() }

        // At `ready`: taken, kept, then acknowledged, and only what was kept.
        #expect(await Wait.until { phone.outbox.items.map(\.id) == [b.id] })
        #expect(await Wait.until { relay.tooks.withLock { $0 } == [[first.id.text]] })
        #expect(relay.forPhone.withLock { $0.items.isEmpty })

        // On `mail`: the next.
        let second = try Self.item(phone, body: Self.receipt(b.id, "refused", why: Self.noLongerWaiting, method: "abort"))
        relay.leave([second])
        #expect(await Wait.until { phone.outbox.items.first?.state == .notSent(Self.noLongerWaiting) })
        #expect(await Wait.until { relay.tooks.withLock { $0.last } == [second.id.text] })
        #expect(mailbox.counts == PhoneMailbox.Counts(receipts: 2))

        // The Mac reached on the home path: what is written then goes on the channel, never to the mailbox.
        #expect(await Wait.until { ConnectionTests.isConnected(connection) })
        _ = try phone.outbox.add("abort", ["id": 3])
        try await Task.sleep(for: .seconds(1))
        #expect(relay.puts.withLock { $0.isEmpty }, "nothing put in the mailbox while the Mac is reached")
        // Nor while it is being reached: the session started again, before it attaches.
        connection.stop()
        connection.start()
        try await Task.sleep(for: .milliseconds(500))
        #expect(relay.puts.withLock { $0.isEmpty })
    }

    @Test func theOutboxGoesToTheMailboxWhileTheMacIsAwaySealed() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        // The Mac out of reach: nothing on the home path, and the relay says it is not connected.
        phone.paired.mac.stop()
        let marker = "pi2-marker-Q7v2"
        let message = try phone.outbox.add("submit", ["id": 9, "text": "Ship it \(marker)"])
        let widening = try phone.outbox.add("needs.answer", ["id": "n-\(marker)", "answer": ["kind": "reach", "allow": true]])
        #expect(!message.widens && widening.widens)

        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false, failChannelSends: true))
        let (connection, _) = try Self.connection(phone, relay: relay)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(90) { relay.puts.withLock { $0.count } == 2 }, "\(connection.connection)")
        #expect(await Wait.until { phone.outbox.items.allSatisfy { if case .inMailbox = $0.state { $0.mailbox == true } else { false } } })

        // Each put is the contract's envelope alone, the item sealed for the Mac under the Outbox item's id, marked
        // `presence` only for what widens reach (an hour at the relay, 4.3).
        let puts = relay.puts.withLock { $0 }
        #expect(puts.map(\.id) == [message.id, widening.id])
        #expect(puts.map(\.to) == ["mac", "mac"])
        #expect(puts.map(\.presence) == [false, true])
        #expect(puts.map(\.fields) == [["to", "id", "item"], ["to", "id", "item", "presence"]])
        let software = phone.software
        for (put, written) in zip(puts, [message, widening]) {
            // It opens for the Mac, with the device key's and the session's presence signatures: what the engine checks.
            let opened = try SealedItem.openRequest(
                put.item, at: ItemAddress(pairing: phone.pairing, reader: .mac, id: try #require(ItemID(put.id))),
                readerKey: phone.paired.mac.recordKey, writer: phone.device, writerRecordKey: software.record.publicKey,
                deviceKey: software.device.publicKey, presenceKey: software.softwarePresence.key.publicKey)
            #expect(opened.method == written.method)
            #expect(JSON.text(opened.params) == JSON.text(try JSON.parse(Data(written.params.utf8))))
        }
        // The relay sees only sealed bytes: the marker is in nothing it was sent, in clear or in any encoding tried.
        let texts = relay.sent.withLock { $0.map(\.text) }
        for encoding in Self.encodings(of: marker) {
            #expect(!texts.contains { $0.contains(encoding) }, "the relay saw \(encoding)")
        }
        #expect(!texts.contains { $0.contains("needs.answer") || $0.contains("submit") })

        // The Mac's receipts, when they come, settle them: one taken, one not, with its words.
        relay.leave([
            try Self.item(phone, body: Self.receipt(message.id)),
            try Self.item(phone, body: Self.receipt(widening.id, "refused", why: Self.noLongerWaiting, method: "needs.answer")),
        ])
        #expect(await Wait.until { phone.outbox.items.map(\.id) == [widening.id] })
        #expect(phone.outbox.items.first?.state == .notSent(Self.noLongerWaiting))
        #expect(relay.puts.withLock { $0.count } == 2, "each put once")
    }

    /// The marker as the relay might see it: in clear, UTF-16, hex, and base64 and base64url at each alignment.
    static func encodings(of marker: String) -> [String] {
        let bytes = Data(marker.utf8)
        var found = [marker, bytes.map { String(format: "%02x", $0) }.joined()]
        found.append(String(decoding: marker.utf16.flatMap { [UInt8($0 & 0xff), UInt8($0 >> 8)] }, as: UTF8.self))
        for shift in 0..<3 {
            let shifted = Data(repeating: 0, count: shift) + bytes
            let base64 = shifted.base64EncodedString()
            // The characters that depend on the marker's bytes alone.
            let start = base64.index(base64.startIndex, offsetBy: (shift == 0 ? 0 : 4))
            let end = base64.index(base64.endIndex, offsetBy: -4)
            let core = String(base64[start..<end])
            found.append(core)
            found.append(core.replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_"))
        }
        return found
    }

    @Test func aRelaySayingMailWithoutEndCannotMakeThePhoneSpin() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        // Every take brings three items that open as nothing, and is followed by another `mail`.
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: true, mailAfterEveryTake: true, everyTake: (0..<3).map { _ in MailboxSocket.garbage() }))
        let (connection, mailbox) = try Self.connection(phone, relay: relay)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { relay.takes.withLock { $0 } >= 1 })
        try await Task.sleep(for: .seconds(6))
        let takes = relay.takes.withLock { $0 }
        // Pauses of 2, 4, 8 seconds after takes that kept nothing: three or four takes in six seconds, not hundreds.
        #expect((2...5).contains(takes), "\(takes) takes")
        #expect(mailbox.counts.dropped >= (takes - 1) * 3 && mailbox.counts.receipts == 0)
        #expect(relay.connections.withLock { $0 } == 1)
    }

    /// An old genuine receipt handed in the state's slot at every take, with `mail` after each: it changes nothing, so it
    /// does not bring the pause back to a second.
    @Test func anOldReceiptInTheStatesSlotCannotHastenTheTakes() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let old = try Self.item(phone, body: Self.receipt(ItemID.random().text, method: "abort"))
        let relay = MailboxRelay(MailboxRelay.Script(
            macOnline: true, mailAfterEveryTake: true, everyTakeState: RelayStateItem(id: old.id, item: old.item)))
        let (connection, mailbox) = try Self.connection(phone, relay: relay)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { relay.takes.withLock { $0 } >= 1 })
        try await Task.sleep(for: .seconds(6))
        let takes = relay.takes.withLock { $0 }
        #expect((2...5).contains(takes), "\(takes) takes")
        #expect(mailbox.counts.dropped >= takes - 1 && mailbox.counts.receipts == 0)
    }

    /// A put on its way when the phone stops its own relay connection comes back `stopped`, which says nothing of whether
    /// it was stored: the item keeps its mark.
    @Test func aPutCutOffByTheConnectionsStopKeepsItsMark() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        phone.paired.mac.stop()
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false, failChannelSends: true, holdPuts: true))
        let (connection, _) = try Self.connection(phone, relay: relay)
        let item = try phone.outbox.add("abort", ["id": 1])
        connection.start()
        #expect(await Wait.until(90) { relay.puts.withLock { $0.count } == 1 }, "\(connection.connection)")
        #expect(phone.outbox.items.first?.state == .sending && phone.outbox.items.first?.mailbox == true)
        // The session ends with the put unanswered; the store stays open here, so a wrong revert would be written.
        connection.stop()
        #expect(await Wait.until { phone.outbox.items.first?.state != .sending })
        let after = try #require(phone.outbox.items.first)
        #expect(after.id == item.id && after.state == .waiting)
        #expect(after.mailbox == true, "it may be stored: it goes only through the mailbox")
    }

    /// The session's end stops the mailbox being read, also on a relay connection kept open for an attach's answer.
    @Test func theMailboxIsNotReadOnceTheSessionEnded() async throws {
        let phone = try await Self.phone(TestMac.Rules(attachAnswerAfter: .seconds(4)))
        defer { phone.end() }
        // The Mac answers only over the relay, and slowly: the stop comes while its attach waits for the answer.
        phone.paired.mac.stop()
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: true), mac: phone.paired.mac)
        let (connection, _) = try Self.connection(phone, relay: relay)
        connection.start()
        #expect(await Wait.until { relay.takes.withLock { $0 } >= 1 })
        #expect(await Wait.until(30) { phone.paired.mac.state.withLock { $0.attaches.count } >= 1 })
        connection.stop()
        let takes = relay.takes.withLock { $0 }
        relay.leave([MailboxSocket.garbage()])
        try await Task.sleep(for: .seconds(1))
        #expect(relay.closed.withLock { $0 } == 0, "the relay connection is still open, for the attach's answer")
        #expect(relay.takes.withLock { $0 } == takes, "and takes nothing more")
    }

    @Test func aRelayThatLiesCannotLoseAnItemNorShowAnOlderState() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        let b = try phone.outbox.add("abort", ["id": 2])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id, b.id])
        #expect(phone.store.takeState(number: 5))

        // A forged receipt for `a`, a genuine one for `b` handed twice and in another order, an older state.
        let forged = try Self.item(phone, body: Self.receipt(a.id, method: "abort"), identity: P256.Signing.PrivateKey())
        let genuine = try Self.item(phone, body: Self.receipt(b.id, method: "abort"))
        let older = try Self.state(phone, number: 3)
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: true, repeatEachItem: true, reverse: true))
        relay.forPhone.withLock { $0 = ([forged, genuine], older) }
        let (connection, mailbox) = try Self.connection(phone, relay: relay)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { phone.outbox.items.map(\.id) == [a.id] })
        #expect(await Wait.until { relay.tooks.withLock { $0.count } == 1 })
        #expect(Set(relay.tooks.withLock { $0[0] }) == Set([forged.id.text, genuine.id.text, older.id.text]))
        if case .inMailbox = phone.outbox.items.first?.state {} else { Issue.record("a forged receipt moved the item") }
        #expect(phone.store.manifest.shownState == 5)
        #expect(mailbox.counts == PhoneMailbox.Counts(receipts: 1, dropped: 1, stale: 1))

        // The genuine one handed over again after its acknowledgement: dropped as kept before, and acknowledged again.
        relay.script.withLock { $0.repeatEachItem = false }
        relay.leave([genuine])
        #expect(await Wait.until { relay.tooks.withLock { $0.count } == 2 })
        #expect(relay.tooks.withLock { $0[1] } == [genuine.id.text])
        #expect(mailbox.counts.receipts == 1, "remembered, so not kept twice")

        // More than a phone's mailbox holds: the client takes the relay for one that lies and connects again; nothing is
        // lost meanwhile.
        relay.script.withLock { $0.tooMany = true }
        relay.leave([genuine])
        #expect(await Wait.until { relay.connections.withLock { $0 } >= 2 })
        #expect(phone.outbox.items.map(\.id) == [a.id] && phone.store.manifest.shownState == 5)
    }

    @Test func nothingIsTakenOrPutOnceUnpairingHasStarted() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        phone.paired.mac.stop()
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: false, failChannelSends: true, holdLeave: true))
        let (connection, mailbox) = try Self.connection(phone, relay: relay, leaveWithin: .seconds(3))
        connection.start()
        #expect(await Wait.until { relay.takes.withLock { $0 } >= 1 })
        #expect(await Wait.until(90) { if case .outOfReach = connection.connection { true } else { false } })

        // Unpair tapped: the leave goes, and the relay holds its answer.
        let unpairing = Task { await connection.unpairHere() }
        #expect(await Wait.until { relay.leaves.withLock { $0 } == 1 })
        let before = relay.sent.withLock { $0.count }
        #expect(mailbox.isClosed)
        // Mail for the phone, and something written for the Mac while the relay is still ready: neither is touched.
        relay.leave([try Self.item(phone, body: Self.receipt(ItemID.random().text))])
        _ = try phone.outbox.add("abort", ["id": 1])
        try await Task.sleep(for: .seconds(1))
        let after = relay.sent(after: before).filter { !$0.hasPrefix(#"{"ping""#) }
        #expect(after.isEmpty, "sent after the leave: \(after)")
        #expect(relay.puts.withLock { $0.isEmpty })
        _ = await unpairing.value
    }

    // MARK: - The mailbox beside the push tokens (#1203, #1204)

    /// The requests the phone sent the relay on each connection, by name, but pings and the hello and proof.
    static func requests(_ relay: MailboxRelay) -> [Int: [String]] {
        var byConnection: [Int: [String]] = [:]
        for (text, connection) in relay.sent.withLock({ $0 }) {
            guard let name = (try? JSON.parse(text))?.keys?.first, !["ping", "hello", "proof"].contains(name) else { continue }
            byConnection[connection, default: []].append(name)
        }
        return byConnection
    }

    /// A phone with a device token, two running Live Activities and one ended, through `relay`.
    static func tokens() -> (PushTokenSource, ActivityTokenSource) {
        let activities = LiveActivityTokens()
        let ended = ItemID.random().text
        activities.give(String(repeating: "ab", count: 32), for: ended)
        activities.end(ended)
        activities.give(String(repeating: "cd", count: 32), for: ItemID.random().text)
        activities.give(String(repeating: "ef", count: 32), for: ItemID.random().text)
        return (
            PushTokenSource(deviceToken: { Data(repeating: 0x5a, count: 32) }, environment: .development),
            ActivityTokenSource(tokens: activities, environment: .development))
    }

    @Test func aReadyTakesTheMailboxFirstThenGivesTheTokensInTheirOrder() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id])
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: true))
        relay.forPhone.withLock { $0.items = [try! Self.item(phone, body: Self.receipt(a.id, method: "abort"))] }
        let (push, activities) = Self.tokens()
        let (connection, _) = try Self.connection(phone, relay: relay, pushTokens: push, activityTokens: activities)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { Self.requests(relay)[1]?.count == 6 }, "\(Self.requests(relay))")
        // The mailbox first (its take and its `took`), then #1204's order: the device token, the drop, the two tokens.
        #expect(Self.requests(relay)[1] == ["take", "took", "token", "dropActivity", "activityToken", "activityToken"])
        #expect(phone.outbox.items.isEmpty)

        // A new socket: the same order again (the drop was taken, so it is not asked again).
        relay.dropAll()
        #expect(await Wait.until { Self.requests(relay)[2]?.count == 4 }, "\(Self.requests(relay))")
        #expect(Self.requests(relay)[2] == ["take", "token", "activityToken", "activityToken"], "nothing to acknowledge, so no took")
    }

    /// A relay that never answers the token requests, while mail waits (#1241's reader): the take never waits behind them
    /// at a ready, and a take asked for by `mail` waits behind one unanswered request at most, until the client takes the
    /// socket for dead; the next socket takes first again. However many activities there are, the wait does not grow.
    @Test func aRelayThatNeverAnswersTheTokensHoldsTheMailboxOneLimitAtMost() async throws {
        let phone = try await Self.phone()
        defer { phone.end() }
        let a = try phone.outbox.add("abort", ["id": 1])
        let b = try phone.outbox.add("abort", ["id": 2])
        #expect(await phone.outbox.send(through: Courier(.inMailbox, mailbox: true)).inMailbox == [a.id, b.id])
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: true, holdTokens: true))
        relay.forPhone.withLock { $0.items = [try! Self.item(phone, body: Self.receipt(a.id, method: "abort"))] }
        var options = RelayOptions()
        options.pingEvery = 200
        options.answerWithin = 1_500
        options.backoff = RelayBackoff(first: 100, longest: 200)
        let (push, activities) = Self.tokens()
        let (connection, _) = try Self.connection(phone, relay: relay, pushTokens: push, activityTokens: activities, relayOptions: options)
        connection.start()
        defer { connection.stop() }

        // At the ready the mailbox goes first: the receipt is kept, then the token goes and is never answered.
        #expect(await Wait.until { phone.outbox.items.map(\.id) == [b.id] })
        #expect(await Wait.until { Self.requests(relay)[1] == ["take", "took", "token"] }, "\(Self.requests(relay))")

        // Mail while the token waits for its answer: the take waits behind that one request, until the socket is taken for
        // dead, and is the first request on the next socket.
        relay.leave([try Self.item(phone, body: Self.receipt(b.id, method: "abort"))])
        #expect(await Wait.until { phone.outbox.items.isEmpty }, "\(Self.requests(relay))")
        let sockets = Self.requests(relay)
        #expect(sockets.count >= 2)
        for (number, names) in sockets.sorted(by: { $0.key < $1.key }) {
            // Every socket begins with the take, and carries at most one of the giver's requests, the one never answered:
            // the activities' requests behind it never pile up on a socket.
            #expect(names.first == "take", "socket \(number): \(names)")
            #expect(names.filter { ["token", "activityToken", "dropActivity"].contains($0) }.count <= 1, "socket \(number): \(names)")
        }
    }

    @Test func nothingIsTakenOnceTheMacRevokedThePhoneNorWithNoMailboxJoined() async throws {
        // The Mac's signed revocation: the mailbox closes, and no take follows a `mail`.
        let revoked = try await Self.phone(TestMac.Rules(revokeWithLine: true))
        defer { revoked.end() }
        let relay = MailboxRelay(MailboxRelay.Script(macOnline: true))
        let (connection, mailbox) = try Self.connection(revoked, relay: relay)
        connection.start()
        #expect(await Wait.until { connection.connection == .notPaired })
        #expect(mailbox.isClosed)
        let takes = relay.takes.withLock { $0 }
        relay.leave([MailboxSocket.garbage()])
        try await Task.sleep(for: .seconds(1))
        #expect(relay.takes.withLock { $0 } == takes)

        // A connection with no mailbox joined (the one opened for a leave alone; the demo makes none) takes nothing.
        let phone = try await Self.phone()
        defer { phone.end() }
        let quiet = MailboxRelay(MailboxRelay.Script(macOnline: true))
        quiet.forPhone.withLock { $0.items = [MailboxSocket.garbage()] }
        let bare = try ConnectionTests.relayed(phone.paired, relay: quiet)
        bare.start()
        defer { bare.stop() }
        #expect(await Wait.until { quiet.sent.withLock { $0.contains { $0.text.hasPrefix(#"{"proof""#) } } })
        try await Task.sleep(for: .seconds(1))
        #expect(quiet.takes.withLock { $0 } == 0)
    }
}
