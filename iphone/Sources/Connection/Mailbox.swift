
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
//   slot takes a state alone (the relay keeps an item a day; the item memory
//   closes a replay for 25 hours, the age limit after). A receipt settles its Outbox item (`Outbox.receipt`); a state is
//   held to the highest number shown (`PhoneStore.takeState`). Only what was kept, or certainly not genuine, is
//   acknowledged; a failure that could pass later (the store closed, the record key not readable) acknowledges nothing,
//   and the relay hands the items over again.
// - **Putting** (`MailboxCourier`, through `Outbox.send`): a request item signed by the device key and the session's
//   presence key, sealed for the Mac's record key (`RequestItem`, `SealedItem.seal`), put with its Outbox item's id,
//   which is the request's nonce: the engine takes it once, however often it is put.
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
    /// The client's item memory after it remembered what `keep` kept: handed to the next relay connection of this pairing.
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
    /// The Outbox could not be written.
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
    }

    /// A Mac item older than this is refused (remotekit.md: "refuse the Mac's items older than about a day"): the relay
    /// keeps one a day at most, and an hour is left for the clocks.
    static let oldest: TimeInterval = 25 * 3_600
    /// A Mac item dated further ahead of this phone's clock than this is refused, as a push is (docs/iphone.md 7).
    static let ahead: TimeInterval = 3_600

    let store: PhoneStore
    let outbox: Outbox
    private(set) var counts = Counts()
    /// The items taken, opened, verified and kept in the last 25 hours (RemoteKit's `RelayItemMemory`), carried from
    /// one relay connection to the next for as long as this launch lasts. Not kept across launches: every kind the phone
    /// acts on is applied so that a repeat changes nothing (a receipt by its Outbox item's id, a state by its number),
    /// and a Mac item older than 25 hours is refused.
    private(set) var itemMemory = RelayItemMemory()
    /// The pairing is ending or ended (Unpair, or the Mac's revocation): nothing more is kept or put.
    private(set) var isClosed = false
    /// Called when what waits in the Outbox may have changed: what the connection puts in the mailbox follows it.
    var outboxChanged: (@MainActor () -> Void)?

    private let recordKey: @MainActor () throws -> P256.KeyAgreement.PrivateKey?
    let now: @MainActor () -> Date
    private let log = Logger(subsystem: "dev.pi2.ios", category: "mailbox")
    private var watching = false

    init(store: PhoneStore, outbox: Outbox, recordKey: @escaping @MainActor () throws -> P256.KeyAgreement.PrivateKey?, now: @escaping @MainActor () -> Date = { Date() }) {
        self.store = store
        self.outbox = outbox
        self.recordKey = recordKey
        self.now = now
    }

    /// The phone's record key, for sealing what it puts (authenticated mode, 5.3).
    func readRecordKey() throws -> P256.KeyAgreement.PrivateKey? { try recordKey() }

    /// Nothing more is kept or put for this pairing: a take under way acknowledges nothing.
    func close() {
        isClosed = true
        outboxChanged = nil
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

        func remembered(_ memory: RelayItemMemory) async {
            await mailbox.remember(memory)
        }
    }

    private func remember(_ memory: RelayItemMemory) {
        guard !isClosed else { return }
        itemMemory = memory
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
                self.outboxChanged?()
            }
        }
    }

    // MARK: - Taking

    /// Opens, verifies and keeps what one take brought (see the top of this file). Throws `MailboxNotNow` for what could
    /// pass later, acknowledging nothing.
    func keep(_ taken: RelayTaken, mac: PairedMac) throws -> MailboxKept {
        guard !isClosed else { throw MailboxNotNow.closed }
        guard store.isOpen else { throw MailboxNotNow.storeClosed }
        guard let key = try? recordKey() else { throw MailboxNotNow.noRecordKey }
        let before = counts
        var kept = MailboxKept()
        let date = now()
        for item in taken.items {
            // A phone's mailbox holds what the Mac wrote, and nothing else; the relay's word for the writer is checked by
            // the seal and the signature too.
            guard item.from == .mac, let opened = Self.open(item.item, id: item.id, key: key, mac: mac) else {
                counts.dropped += 1
                kept.done.insert(item.id)
                continue
            }
            if try keepOpened(opened, at: date) { kept.genuine = true }
            kept.done.insert(item.id)
            kept.remember.append(item)
        }
        if let state = taken.state {
            // The state's slot holds a state and nothing else: another item there was moved by the relay, which could
            // otherwise hand the same genuine receipt in it at every take, past the item memory.
            if let opened = Self.open(state.item, id: state.id, key: key, mac: mac), opened.kind == "state" {
                if try keepOpened(opened, at: date) { kept.genuine = true }
            } else {
                counts.dropped += 1
            }
            // A state is not remembered: its number refuses a repeat.
            kept.done.insert(state.id)
        }
        if counts != before {
            log.notice("mailbox: \(self.counts.receipts - before.receipts) receipt(s), \(self.counts.states - before.states) state(s), \(self.counts.dropped - before.dropped) dropped, \(self.counts.stale - before.stale) stale, \(self.counts.unread - before.unread) unread")
        }
        return kept
    }

    /// An item opened and verified, kept as its kind says. True when it changed something: a receipt that settled an
    /// item the Outbox held, a state whose number rose. What changed nothing (a receipt for an item gone, the same state
    /// again, a kind not acted on) is acknowledged all the same, but does not count as new for the take's pause.
    private func keepOpened(_ item: MacItem, at date: Date) throws -> Bool {
        let at = Date(timeIntervalSince1970: TimeInterval(item.at) / 1000)
        // Older than a day and an hour, or dated more than an hour ahead of this phone's clock, as the push path refuses
        // a push (docs/iphone.md 7): the 25 hours the item memory covers then mean what they say.
        guard date.timeIntervalSince(at) <= Self.oldest, at.timeIntervalSince(date) <= Self.ahead else {
            counts.stale += 1
            return false
        }
        switch item.kind {
        case "receipt":
            guard let receipt = MacReceipt(item.body) else {
                counts.unread += 1
                return false
            }
            let settles = outbox.items.contains { $0.id == receipt.nonce }
            // Kept on disk before it is acknowledged: a store that cannot be written acknowledges nothing.
            guard outbox.receipt(for: receipt.nonce, taken: receipt.taken, why: receipt.why) else { throw MailboxNotNow.notKept }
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
/// method, outcome, why? }`, the nonce being the Outbox item's id, the outcome `done`, `failed` or `refused`.
struct MacReceipt: Equatable, Sendable {
    let nonce: String
    /// The Mac ran it (`done`); anything else, it did not take it.
    let taken: Bool
    /// Why not, in the Mac's words.
    let why: String?

    init?(_ body: JSONValue) {
        guard let keys = body.keys, Set(keys).isSubset(of: ["nonce", "method", "outcome", "why"]),
              let nonce = body["nonce"]?.stringValue, ItemID(nonce) != nil,
              let outcome = body["outcome"]?.stringValue, ["done", "failed", "refused"].contains(outcome)
        else { return nil }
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
/// ID key waits to be accepted on the Mac, which signs nothing the Mac takes (#891).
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

    static let relayDidNotTake = "pi²'s relay did not take it, so it waits on this iPhone and goes when pi² can reach the relay or your Mac."
    static let tooLong = "Too long to wait in the relay's mailbox: it goes once your Mac can be reached."
    static let cannotSign = "pi² could not sign this for your Mac now: it goes when pi² is open with Face ID."

    var putsInMailbox: Bool { true }

    func carries(_ item: OutboxItem) -> Bool {
        guard isOpen(), (try? keys.presence.presenceKeyWaits()) == false else { return false }
        return item.mailbox == true || macAway()
    }

    func deliver(_ item: OutboxItem) async -> OutboxDelivery {
        guard isOpen() else { return .notCarried(Self.relayDidNotTake) }
        guard let id = ItemID(item.id), let params = try? JSON.parse(Data(item.params.utf8)),
              let writerKey = try? recordKey() else { return .notCarried(Self.cannotSign) }
        let sealed: Data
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
            guard draft.plaintext.count + RelayLimits.minItem <= SealedItem.maxLength else { return .notCarried(Self.tooLong) }
            let text = Data(draft.statement.text.utf8)
            let signature = try await keys.presence.signPresence(text)
            guard let der = try keys.presence.presencePublicKeyDER(),
                  let presenceKey = PublicKeys.signingKey(fromBase64URL: Base64URL.encode(der)) else { return .notCarried(Self.cannotSign) }
            let signed = try RequestItem.make(
                method: item.method, params: params, pairing: mac.pairing, device: mac.device, id: id, at: at,
                deviceKey: DeviceStatementSigner(keys.device),
                presenceKey: Presigned(text: text, signature: signature, publicKey: presenceKey))
            sealed = try SealedItem.seal(
                signed.plaintext, to: ItemAddress(pairing: mac.pairing, reader: .mac, id: id),
                readerKey: mac.recordKey, writerKey: writerKey)
        } catch {
            return .notCarried(Self.cannotSign)
        }
        // Checked again after the signature, which may have waited: a pairing that began ending meanwhile puts nothing.
        guard isOpen() else { return .notCarried(Self.relayDidNotTake) }
        switch await put(sealed, id, item.widens) {
        case .stored: return .inMailbox
        case .notSent: return .notCarried(Self.relayDidNotTake)
        case .unknown: return .unreachable(Self.relayDidNotTake)
        }
    }
}
