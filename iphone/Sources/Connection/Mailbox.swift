
import CryptoKit
import Foundation
import Observation
import os
import RemoteKit

// The phone's side of the relay's mailbox (docs/iphone.md 5.3, section 7 step 4; remotekit.md, "The relay's client";
// #1207): what the Mac left for this phone is taken, opened with the pairing's keys, kept, and only then acknowledged;
// and what the person wrote while the Mac was out of reach is sealed for the Mac and put in its mailbox.
//
// - **Taking** (`PhoneMailbox.keep`, run by `RelayPath` inside RemoteKit's acknowledged `take`): each item must open
//   with this phone's record key and verify against the Mac's identity key, for this pairing, this device and its own id
//   (`SealedItem.openMacItem`). One that does not is dropped and counted, never shown, and acknowledged, since it never
//   will open. A genuine item older than 25 hours, or dated more than an hour ahead, is refused as stale; the state's
//   slot takes a state alone. The item memory covers the full acceptance window; the age limit refuses older items.
//   A receipt settles its Outbox item (`Outbox.receipt`); a state is
//   held to the highest number shown (`PhoneStore.takeState`). Only what was kept, or certainly not genuine, is
//   acknowledged; a failure that could pass later (the store closed, the record key not readable) acknowledges nothing,
//   and the relay hands the items over again.
// - **The item memory** (#1254, item 28): what was opened, verified and kept is remembered in the store
//   (`PhoneStore.itemMemory`, sealed with the cache key), across launches. A repeat within `memoryLifetime`
//   is acknowledged and not acted on again. The memory is written after what the take kept and before `keep` returns,
//   so before anything is acknowledged: a phone that ends between the two writes has kept the item and not remembered
//   it, and takes it once more, harmlessly, where the other order would remember, and acknowledge, an item not kept.
// - **Putting** (`MailboxCourier`, through `Outbox.send`): a request item signed by the device key and the session's
//   presence key, padded (`MailboxPadding`), sealed for the Mac's record key (`RequestItem`, `SealedItem.seal`), put
//   with its Outbox item's id, which is the request's nonce: the engine takes it once, however often it is put. What was
//   sealed is kept for the launch (`MailboxSealed`), so a put again sends the same bytes and asks no new signature.
//
// What the relay sees: `take`, the items it handed over, `took` with their ids, and `put { to: "mac", id, item,
// presence? }`, the item sealed. Nothing of an item's content, kind or project is outside the seal.

/// What a take brought that the phone is done with: the ids to acknowledge (kept, or certainly not genuine), and the
/// items to remember (opened, verified and kept) so that the relay handing one over again is dropped.
struct MailboxKept: Sendable, Equatable {
    var done: Set<ItemID> = []
    var remember: [RelayMailItem] = []
    /// Something genuine changed what the phone holds: a receipt settled an Outbox item, or a state's number rose. Only
    /// that lets the next take come soon (`RelayPath`): a relay handing over old genuine items cannot reset the pause.
    var genuine = false
}

/// What `RelayPath` hands what a take brought to.
protocol MailboxReading: Sendable {
    /// Opens, verifies and keeps what `taken` holds, and says what it is done with. Throws, acknowledging nothing, for a
    /// failure that could pass later.
    func keep(_ taken: RelayTaken) async throws -> MailboxKept
    /// The client's item memory after it remembered what `keep` kept. `PhoneMailbox` has kept its own in the store by
    /// then (#1254, item 28), and hands that to the next relay connection of this pairing.
    func remembered(_ memory: RelayItemMemory) async
}

/// Why a take was not kept now: something that could pass later. Nothing of it is acknowledged.
enum MailboxNotNow: Error, Equatable {
    /// The pairing is ending, or ended: nothing more is kept for it.
    case closed
    /// The store is not open (no session Face ID opened).
    case storeClosed
    /// The record key could not be read.
    case noRecordKey
    /// The Outbox, or the item memory (#1254, item 28), could not be written.
    case notKept
}

/// The phone's mailbox at the relay, for one pairing: the store and the Outbox it keeps into, the record key that opens
/// what the Mac sealed for this phone. Made by `App/` once the connection is (`RemoteConnection.mailbox`).
@MainActor
final class PhoneMailbox {
    /// What the takes brought, by what became of it: for the log and the checks. Counts only, never content.
    struct Counts: Equatable, Sendable {
        /// Receipts that settled an Outbox item (or named one the Outbox no longer holds).
        var receipts = 0
        /// States whose number was not older than one shown.
        var states = 0
        /// Items that did not open with the pairing's keys, or did not verify: dropped, never shown.
        var dropped = 0
        /// Genuine items older than 25 hours, and states older than one shown: refused.
        var stale = 0
        /// Genuine items of a kind this build does not act on, or whose body it does not read: dropped.
        var unread = 0
        /// Items kept before, in this launch or an earlier one, handed over again: acknowledged, not acted on again.
        var repeats = 0
    }

    /// A Mac item older than this is refused (remotekit.md: "refuse the Mac's items older than about a day"): the relay
    /// keeps one a day at most, and an hour is left for the clocks.
    static let oldest: TimeInterval = 25 * 3_600
    /// A Mac item dated further ahead of this phone's clock than this is refused, as a push is (docs/iphone.md 7).
    static let ahead: TimeInterval = 3_600
    /// An item dated an hour ahead can still pass the age check this long after the phone first takes it.
    static let memoryLifetime = oldest + ahead

    let store: PhoneStore
    let outbox: Outbox
    private(set) var counts = Counts()
    /// The items kept across launches (#1254, item 28), handed to each relay connection. Its client can drop repeats
    /// early, but `keep` checks the store's full window even if the client was made before it opened. Empty while the
    /// store is closed, when nothing is taken.
    var itemMemory: RelayItemMemory { store.itemMemory }
    /// The pairing is ending or ended (Unpair, or the Mac's revocation): nothing more is kept or put.
    private(set) var isClosed = false
    /// Called when what waits in the Outbox may have changed: what the connection puts in the mailbox follows it.
    var outboxChanged: (@MainActor () -> Void)?
    /// What `MailboxCourier` sealed for the items still pending, for a put again (#1254).
    let sealed: MailboxSealed

    private let recordKey: @MainActor () throws -> P256.KeyAgreement.PrivateKey?
    let now: @MainActor () -> Date
    private let log = Logger(subsystem: "dev.pi2.ios", category: "mailbox")
    private var watching = false

    init(store: PhoneStore, outbox: Outbox, recordKey: @escaping @MainActor () throws -> P256.KeyAgreement.PrivateKey?, now: @escaping @MainActor () -> Date = { Date() }) {
        self.store = store
        self.outbox = outbox
        sealed = MailboxSealed(writtenAt: { id in outbox.items.first { $0.id == id }?.writtenAt })
        self.recordKey = recordKey
        self.now = now
    }

    /// The phone's record key, for sealing what it puts (authenticated mode, 5.3).
    func readRecordKey() throws -> P256.KeyAgreement.PrivateKey? { try recordKey() }

    /// Nothing more is kept or put for this pairing: a take under way acknowledges nothing.
    func close() {
        isClosed = true
        outboxChanged = nil
        sealed.keepOnly([])
    }

    /// The reader `RelayPath` hands takes to, for the pairing `mac` names.
    func reader(for mac: PairedMac) -> any MailboxReading {
        Reader(mailbox: self, mac: mac)
    }

    private struct Reader: MailboxReading {
        let mailbox: PhoneMailbox
        let mac: PairedMac

        func keep(_ taken: RelayTaken) async throws -> MailboxKept {
            try await mailbox.keep(taken, mac: mac)
        }

        /// Nothing to do: `keep` remembered what it kept in the store before it returned.
        func remembered(_ memory: RelayItemMemory) async {}
    }

    /// Follows what waits in the Outbox, calling `outboxChanged` as it changes.
    func watchOutbox() {
        guard !watching else { return }
        watching = true
        follow()
    }

    private func follow() {
        guard !isClosed else { return }
        _ = withObservationTracking {
            outbox.items
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self, !self.isClosed else { return }
                self.follow()
                self.sealed.keepOnly(Set(self.outbox.items.filter(\.isPending).map(\.id)))
                self.outboxChanged?()
            }
        }
    }

    // MARK: - Taking

    /// Opens, verifies and keeps what one take brought (see the top of this file), and remembers what it kept in the
    /// store before it returns. Throws `MailboxNotNow` for what could pass later, acknowledging nothing.
    func keep(_ taken: RelayTaken, mac: PairedMac) throws -> MailboxKept {
        guard !isClosed else { throw MailboxNotNow.closed }
        guard store.isOpen else { throw MailboxNotNow.storeClosed }
        guard let key = try? recordKey() else { throw MailboxNotNow.noRecordKey }
        let before = counts
        var kept = MailboxKept()
        let date = now()
        let at = Int64((date.timeIntervalSince1970 * 1_000).rounded(.down))
        let earliest = at - Int64(Self.memoryLifetime * 1_000)
        // The store's, read as it opened: what was kept before a relaunch too, which the relay client's own memory, made
        // before the store opened, may not hold.
        var memory = store.itemMemory
        for item in taken.items {
            // Kept before: acknowledged, and not acted on again.
            if memory.contains(item, since: earliest) {
                counts.repeats += 1
                kept.done.insert(item.id)
                continue
            }
            // A phone's mailbox holds what the Mac wrote, and nothing else; the relay's word for the writer is checked by
            // the seal and the signature too.
            guard item.from == .mac, let opened = Self.open(item.item, id: item.id, key: key, mac: mac) else {
                counts.dropped += 1
                kept.done.insert(item.id)
                continue
            }
            kept.done.insert(item.id)
            // The age check already refuses these: acknowledging them must not refresh the memory on disk.
            guard isCurrent(opened, at: date) else { continue }
            if try keepOpened(opened) { kept.genuine = true }
            kept.remember.append(item)
            // A memory full of ids still within the window takes no more (remotekit.md).
            _ = memory.remember(item, at: at, since: earliest)
        }
        if let state = taken.state {
            // The state's slot holds a state and nothing else: another item there was moved by the relay, which could
            // otherwise hand the same genuine receipt in it at every take, past the item memory.
            if let opened = Self.open(state.item, id: state.id, key: key, mac: mac), opened.kind == "state" {
                if isCurrent(opened, at: date), try keepOpened(opened) { kept.genuine = true }
            } else {
                counts.dropped += 1
            }
            // A state is not remembered: its number refuses a repeat.
            kept.done.insert(state.id)
        }
        // Remembered on disk after what was kept, and before anything is acknowledged (#1254, item 28): a memory that
        // cannot be written acknowledges nothing, and the relay hands the items over again, which keeps them again as a
        // repeat changes nothing. Written only when something new was remembered: a take of repeats, or of what does
        // not open, writes nothing.
        if !kept.remember.isEmpty {
            do {
                try store.setItemMemory(memory, at: date)
            } catch {
                log.error("mailbox: the item memory could not be kept, so nothing of this take is acknowledged")
                throw MailboxNotNow.notKept
            }
        }
        if counts != before {
            log.notice("mailbox: \(self.counts.receipts - before.receipts) receipt(s), \(self.counts.states - before.states) state(s), \(self.counts.dropped - before.dropped) dropped, \(self.counts.stale - before.stale) stale, \(self.counts.unread - before.unread) unread, \(self.counts.repeats - before.repeats) repeat(s)")
        }
        return kept
    }

    private func isCurrent(_ item: MacItem, at date: Date) -> Bool {
        let at = Date(timeIntervalSince1970: TimeInterval(item.at) / 1000)
        // Older than a day and an hour, or dated more than an hour ahead of this phone's clock, as the push path refuses
        // a push (docs/iphone.md 7).
        guard date.timeIntervalSince(at) <= Self.oldest, at.timeIntervalSince(date) <= Self.ahead else {
            counts.stale += 1
            return false
        }
        return true
    }

    /// An item opened, verified and checked for age, kept as its kind says. True when it changed something: a receipt
    /// that settled an item the Outbox held, or a state whose number rose. What changed nothing does not count as new
    /// for the take's pause.
    private func keepOpened(_ item: MacItem) throws -> Bool {
        switch item.kind {
        case "receipt":
            guard let receipt = MacReceipt(item.body) else {
                counts.unread += 1
                return false
            }
            let settles = outbox.items.contains { $0.id == receipt.nonce && ($0.state != .alreadyTaken || receipt.taken) }
            // Kept on disk before it is acknowledged: a store that cannot be written acknowledges nothing.
            let saved = receipt.alreadyTaken ? outbox.alreadyTaken(receipt.nonce)
                : outbox.receipt(for: receipt.nonce, taken: receipt.taken, why: receipt.why)
            guard saved else { throw MailboxNotNow.notKept }
            counts.receipts += 1
            return settles
        case "state":
            // Its number, which only a state has and every state has, must not be older than one shown (5.3). The Mac
            // writes none to a phone's mailbox yet, and no form of its body is set: it is not shown.
            let shown = store.manifest.shownState
            guard let number = item.number, store.takeState(number: number) else {
                counts.stale += 1
                return false
            }
            counts.states += 1
            return shown.map { number > $0 } ?? true
        default:
            // A kind this build does not act on (a revocation is acted on only from the channel's signed line, 3.6).
            counts.unread += 1
            return false
        }
    }

    /// The item opened with the record key and verified as the Mac's for this pairing, this device and `id`; nil when it
    /// does not open or verify.
    private static func open(_ sealed: Data, id: ItemID, key: P256.KeyAgreement.PrivateKey, mac: PairedMac) -> MacItem? {
        let address = ItemAddress(pairing: mac.pairing, reader: .device(mac.device), id: id)
        return try? SealedItem.openMacItem(sealed, at: address, readerKey: key, writerRecordKey: mac.recordKey, identityKey: mac.identityKey)
    }
}

/// The Mac's receipt for an item the phone left in its mailbox (5.3; `receipt` in engine/src/remote.ts): `{ nonce,
/// method, outcome, why? }`, the nonce being the Outbox item's id. `alreadyTaken` has a null method and no `why`.
struct MacReceipt: Equatable, Sendable {
    let nonce: String
    /// The Mac ran it (`done`).
    let taken: Bool
    let alreadyTaken: Bool
    /// Why not, in the Mac's words.
    let why: String?

    init?(_ body: JSONValue) {
        guard let keys = body.keys, Set(keys).isSubset(of: ["nonce", "method", "outcome", "why"]),
              let nonce = body["nonce"]?.stringValue, ItemID(nonce) != nil,
              let outcome = body["outcome"]?.stringValue, ["done", "failed", "refused", "alreadyTaken"].contains(outcome)
        else { return nil }
        alreadyTaken = outcome == "alreadyTaken"
        if alreadyTaken, !(Set(keys) == ["nonce", "method", "outcome"] && body["method"]?.isNull == true) { return nil }
        if let method = body["method"], method.stringValue == nil, !method.isNull { return nil }
        var why: String?
        if let given = body["why"] {
            guard let text = given.stringValue else { return nil }
            why = text.isEmpty ? nil : String(text.prefix(500))
        }
        self.nonce = nonce
        taken = outcome == "done"
        self.why = taken ? nil : why
    }
}

// MARK: - Putting

/// The sizes of what the phone puts in the Mac's mailbox, sealed (#1254; docs/iphone.md 5.3): 1, 2, 4, 8 or 16 KB, the
/// smallest that holds the item, as a sealed push is padded to one of three sizes (section 7). The relay then learns
/// which of five sizes an item is, not its length to the byte: a stop, an answer and a short message are all 1 KB.
enum MailboxPadding {
    static let sizes = [1_024, 2_048, 4_096, 8_192, SealedItem.maxLength]

    /// `plaintext`, a request item as `RequestItem.plaintext` writes it (one JSON object, no white space), with spaces
    /// before its closing brace, so that once sealed (`RelayLimits.minItem` more: HPKE's encapsulated key and tag) it is
    /// one of `sizes`. The spaces are JSON's own white space, inside the seal: every reader of the item passes over them
    /// (RemoteKit's `JSON.parse`, in `SealedItem.openRequest`, which pi² Remote opens it with and writes again compact
    /// for the engine), and they are covered by the seal's tag, so no one without the keys can change them. As it was when
    /// it is not an object, or too long for the largest size.
    static func padded(_ plaintext: Data) -> Data {
        let sealed = plaintext.count + RelayLimits.minItem
        guard plaintext.last == UInt8(ascii: "}"), let size = sizes.first(where: { $0 >= sealed }) else { return plaintext }
        var out = Data(plaintext.dropLast())
        out.append(Data(repeating: UInt8(ascii: " "), count: size - sealed))
        out.append(UInt8(ascii: "}"))
        return out
    }
}

/// What `MailboxCourier` sealed for each Outbox item still pending, kept for the launch (#1254): a put again (after the
/// relay did not answer, refused, or was not ready) sends the same bytes, made at the same `at`, and asks no new presence
/// signature. In Face ID's fallback mode (4.3, `PresenceSession.Mode.checkPerConnection`) each presence signature asks
/// Face ID, and a retry the person did nothing for must not ask again. Kept only while the presence key is the one that
/// signed it; forgotten once the item is no longer pending, and when the mailbox closes. The item's own lifetime, from
/// before `at`, ends before the Mac would refuse it as old.
@MainActor
final class MailboxSealed {
    private var kept: [String: (item: Data, presenceKey: Data, writtenAt: Date?)] = [:]
    private let writtenAt: (String) -> Date?
    init(writtenAt: @escaping (String) -> Date? = { _ in nil }) { self.writtenAt = writtenAt }

    /// The item sealed before for `id` and `presenceKey`, unless Send again renewed its lifetime.
    func item(for id: String, presenceKey: Data) -> Data? {
        guard let found = kept[id], found.presenceKey == presenceKey, found.writtenAt == writtenAt(id) else { return nil }
        return found.item
    }

    func keep(_ item: Data, for id: String, presenceKey: Data) {
        kept[id] = (item, presenceKey, writtenAt(id))
    }

    /// Forgets what was sealed for any other item than `ids`.
    func keepOnly(_ ids: Set<String>) {
        kept = kept.filter { ids.contains($0.key) }
    }
}

/// What became of a `put` at the relay.
enum MailboxPut: Equatable, Sendable {
    /// In the Mac's mailbox (stored now, or before under the same id).
    case stored
    /// Nothing went to the relay (not ready, the pairing ending): nothing of the item left the phone.
    case notSent
    /// Sent, and not known to be stored: refused, or the socket went before the answer.
    case unknown
}

/// The Outbox's courier through the relay's mailbox (docs/iphone.md 5.3, section 7 step 4; #1207): each item is the
/// engine's request, signed by the device key and the session's presence key and sealed for the Mac's record key with
/// the phone's, put under the Outbox item's id, which is its nonce. It carries an item handed to the mailbox before, and
/// a new one only while the Mac is out of reach (`macAway`); nothing while it is closed (`isOpen`) or while a new Face
/// ID key waits to be accepted on the Mac, which signs nothing the Mac takes (#891). An item is padded before it is
/// sealed (`MailboxPadding`), and what was sealed is put again as it was (`sealed`, #1254).
@MainActor
struct MailboxCourier: OutboxCourier {
    let mac: PairedMac
    let keys: PairedKeys
    let recordKey: @MainActor () throws -> P256.KeyAgreement.PrivateKey?
    /// The relay is ready and the pairing is not ending.
    let isOpen: @MainActor () -> Bool
    /// The Mac is out of reach: an item not yet in the mailbox may go there.
    let macAway: @MainActor () -> Bool
    let put: @MainActor (_ item: Data, _ id: ItemID, _ presence: Bool) async -> MailboxPut
    var now: @MainActor () -> Date = { Date() }
    /// What was sealed for an item before, put again as it was (the mailbox's, `PhoneMailbox.sealed`); nil keeps none.
    var sealed: MailboxSealed? = nil

    static let relayDidNotTake = "pi²'s relay did not take it, so it waits on this iPhone and goes when pi² can reach the relay or your Mac."
    static let tooLong = "Too long to wait in the relay's mailbox: it goes once your Mac can be reached."
    static let cannotSign = "pi² could not sign this for your Mac now: it goes when pi² is open with Face ID."

    var putsInMailbox: Bool { true }

    func carries(_ item: OutboxItem) -> Bool {
        guard isOpen(), (try? keys.presence.presenceKeyWaits()) == false else { return false }
        return item.mailbox == true || macAway()
    }

    func deliver(_ item: OutboxItem) async -> OutboxDelivery {
        await deliver(item, faceIDUntil: nil)
    }

    func deliver(_ item: OutboxItem, faceIDUntil: ContinuousClock.Instant?) async -> OutboxDelivery {
        guard isOpen() else { return .notCarried(Self.relayDidNotTake) }
        guard let id = ItemID(item.id), let params = try? JSON.parse(Data(item.params.utf8)),
              let writerKey = try? recordKey() else { return .notCarried(Self.cannotSign) }
        guard let presenceDER = try? keys.presence.presencePublicKeyDER() else { return .notCarried(Self.cannotSign) }
        let sealed: Data
        if let before = self.sealed?.item(for: item.id, presenceKey: presenceDER) {
            // Sealed before, by the same presence key: the same bytes again, with no new signature (#1254).
            sealed = before
        } else {
            let prompt = faceIDUntil.map { PresencePromptPermission.mailbox(until: $0) } ?? .none
            switch await seal(item, id: id, params: params, writerKey: writerKey, presenceDER: presenceDER, prompt: prompt) {
            case .success(let made):
                sealed = made
                self.sealed?.keep(made, for: item.id, presenceKey: presenceDER)
            case .failure(let why):
                return .notCarried(why.words)
            }
        }
        // Checked again after the signature, which may have waited: a pairing that began ending meanwhile puts nothing.
        guard isOpen() else { return .notCarried(Self.relayDidNotTake) }
        switch await put(sealed, id, item.widens) {
        case .stored: return .inMailbox
        case .notSent: return .notCarried(Self.relayDidNotTake)
        case .unknown: return .unreachable(Self.relayDidNotTake)
        }
    }

    /// Why an item was not sealed, in the words the Outbox keeps.
    private struct NotSealed: Error {
        let words: String
    }

    /// The request item for `item`, signed by the device key and the session's presence key, padded and sealed for the
    /// Mac.
    private func seal(
        _ item: OutboxItem, id: ItemID, params: JSONValue, writerKey: P256.KeyAgreement.PrivateKey, presenceDER: Data,
        prompt: PresencePromptPermission
    ) async -> Result<Data, NotSealed> {
        do {
            // The presence signature is the session's, made asynchronously (4.3): the item is made first with throwaway
            // keys for the exact text, then with the device key's signature and the session's, at the same `at`, so that
            // the two statements are one text (as `PushMailbox` makes it).
            let at = now()
            let throwaway = P256.Signing.PrivateKey()
            let draft = try RequestItem.make(
                method: item.method, params: params, pairing: mac.pairing, device: mac.device, id: id, at: at,
                deviceKey: throwaway, presenceKey: throwaway)
            // HPKE's encapsulated key and tag around it: what the mailbox takes, at most (5.3). The signatures are of
            // one length, so the draft's size is the item's.
            guard draft.plaintext.count + RelayLimits.minItem <= SealedItem.maxLength else { return .failure(NotSealed(words: Self.tooLong)) }
            let text = Data(draft.statement.text.utf8)
            let signature = try await keys.presence.signPresence(text, prompt: prompt)
            guard let presenceKey = PublicKeys.signingKey(fromBase64URL: Base64URL.encode(presenceDER)) else {
                return .failure(NotSealed(words: Self.cannotSign))
            }
            let signed = try RequestItem.make(
                method: item.method, params: params, pairing: mac.pairing, device: mac.device, id: id, at: at,
                deviceKey: DeviceStatementSigner(keys.device),
                presenceKey: Presigned(text: text, signature: signature, publicKey: presenceKey))
            // Padded inside the seal, so that the relay learns one of five sizes, not the length (#1254).
            return .success(try SealedItem.seal(
                MailboxPadding.padded(signed.plaintext), to: ItemAddress(pairing: mac.pairing, reader: .mac, id: id),
                readerKey: mac.recordKey, writerKey: writerKey))
        } catch {
            return .failure(NotSealed(words: Self.cannotSign))
        }
    }
}
