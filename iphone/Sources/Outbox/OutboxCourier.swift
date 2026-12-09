
import EngineKit
import Foundation
import PiModels

/// What carries the Outbox's items to the Mac: the session satisfies it, over the channel when it is attached and
/// through the relay's mailbox when only the relay can be reached (docs/iphone.md 5.3, 5.8). The Outbox hands it one
/// item at a time, oldest first, and waits for each.
@MainActor
protocol OutboxCourier {
    /// Hands `item` to the Mac, as the engine's request `item.method` with `item.parameters`, and says what came of it.
    /// An item can be handed over again after the app stopped mid-send: its id and its request id are the same each
    /// time, so the Mac takes it once.
    func deliver(_ item: OutboxItem) async -> OutboxDelivery
    /// Mailbox delivery with the unspent time from the person's mark. The signer may start fresh Face ID only before
    /// this deadline, even when this signature discovers fallback. Nil allows no fresh check.
    func deliver(_ item: OutboxItem, faceIDUntil: ContinuousClock.Instant?) async -> OutboxDelivery
    /// Whether it puts items in the relay's mailbox (#1207): the Outbox then marks each item it hands it as one that goes
    /// only through the mailbox from then on (`OutboxItem.mailbox`), before it is handed over.
    var putsInMailbox: Bool { get }
    /// For a courier that `putsInMailbox`: waits, before the Outbox marks an item for it, until it could put one now, and
    /// says why not if it cannot within its wait (#1254, item 63). Nil: it can, and the item is marked and handed over;
    /// words: the round stops there, nothing marked. Asked once for each item, before the mark. By default, nil at once.
    func readyToPut() async -> String?
    /// Whether it carries `item` now: one the Outbox passes over waits, as it is, for a courier that does, and the round
    /// goes on with the next. By default, every item but one handed to the mailbox before, which goes only that way.
    func carries(_ item: OutboxItem) -> Bool
    /// For a courier that `putsInMailbox`: whether each item it puts asks Face ID, as every presence signature does in
    /// Face ID's fallback mode (4.3, `PresenceSession.Mode.checkPerConnection`). The Outbox then hands it only what the
    /// person asked for just now (`Outbox.isAsked`, #1254, item 64), so that Face ID is never asked for something they did
    /// not just do. Asked before each item, so that a session that falls back to that mode during a round stops at the
    /// next. A courier that cannot tell says yes. By default, no.
    func putsAskFaceID() async -> Bool
    /// For a courier whose puts ask Face ID: whether it would put `item` with no new presence signature, so asking no
    /// Face ID (a sealed copy of it kept for the current presence key, `MailboxSealed`). The Outbox hands it such an item
    /// without the person's act (#1254, item 64): a put again after one that went unanswered. By default, no.
    func putsWithoutSigning(_ item: OutboxItem) -> Bool
}

extension OutboxCourier {
    func deliver(_ item: OutboxItem, faceIDUntil: ContinuousClock.Instant?) async -> OutboxDelivery { await deliver(item) }

    var putsInMailbox: Bool { false }

    func putsAskFaceID() async -> Bool { false }

    func putsWithoutSigning(_ item: OutboxItem) -> Bool { false }

    func readyToPut() async -> String? { nil }

    func carries(_ item: OutboxItem) -> Bool { item.mailbox != true }
}

extension PresenceSigning {
    /// Whether each presence signature asks Face ID: the session is in 4.3's fallback mode, from the start
    /// (`PresenceSession.Mode.chosen`) or since one check proved not to sign again on this phone (`fellBack`).
    @MainActor
    var asksFaceIDEachSignature: Bool {
        (self as? PresenceSession)?.mode == .checkPerConnection
    }
}

/// What came of handing an item to the Mac.
enum OutboxDelivery: Equatable, Sendable {
    /// The Mac answered and took it.
    case taken
    /// The Mac had already taken it, without saying how it ended.
    case alreadyTaken
    /// The Mac answered and refused it, with why in the person's words.
    case refused(String)
    /// Sealed in the relay's mailbox; the Mac's receipt comes later (`Outbox.receipt`).
    case inMailbox
    /// No answer: not reached, or the connection went before the Mac answered. It stays, to go again with the same id.
    case unreachable(String)
    /// This courier did not carry it, and nothing of it left the phone (too long for the mailbox, the relay not ready, a
    /// new Face ID key waiting): it stays waiting, as it was, for another way or a later round, and this round goes on
    /// with the next.
    case notCarried(String)
    /// As `notCarried`, and nothing else would go now either (the relay not ready within its wait): the round stops here,
    /// so that no other item is marked for the mailbox and kept waiting a while of its own (#1254). It stays waiting, as
    /// it was.
    case notReady(String)
}

/// The courier over a connected session: each item is the engine's own request, sent through the client as any other
/// (`EngineSession.call`), on whatever channel the session is on. Once the channel has attached, `AppSession` sends the
/// Outbox through it before anything new: `await outbox.send(through: EngineOutboxCourier(engine))`. An item handed to
/// the mailbox before is not for it (`carries`): its receipt says what became of it.
@MainActor
struct EngineOutboxCourier<Draft: MessageDraft>: OutboxCourier {
    let engine: EngineSession<Draft>

    init(_ engine: EngineSession<Draft>) {
        self.engine = engine
    }

    /// Why nothing went: the client was not on a connection, so `call` would refuse before it sends.
    static var notConnected: String { "pi² is not connected to your Mac right now, so this waits on this iPhone." }

    func deliver(_ item: OutboxItem) async -> OutboxDelivery {
        // `call`'s own check, in the same turn: it refuses as unanswered with nothing sent, which would count the item as
        // handed over with no answer, one the Mac may have taken (`OutboxItem.handedOnTheChannel`, #1254, item 129).
        // Nothing left the phone, and nothing else would go now.
        guard engine.transport != nil, engine.status == .connected else { return .notReady(Self.notConnected) }
        // The client moved to the phone's cache since the round began (the Mac went out of reach between two items): the
        // cache would keep the item again as a new one, with a new id and the person's mark, which the mailbox's next
        // round would put asking Face ID with nobody there, and a Stop that went unanswered would go twice (#1254). It
        // waits as it is, for the mailbox's courier or the channel.
        guard !(engine.transport is CachedTransport) else { return .notReady(Self.notConnected) }
        do {
            var params = item.parameters
            if item.kind == .stop { params["outboxId"] = item.id }
            let result = try await engine.call(item.method, params)
            if item.kind == .stop {
                if result == .object(["alreadyTaken": .bool(true)]) { return .alreadyTaken }
                // An older Mac's ordinary Stop result is the empty object.
                guard result == .object([:]) else { return .unreachable("Invalid abort result") }
            }
            return .taken
        } catch let error as EngineError {
            return error.unanswered ? .unreachable(error.message) : .refused(error.message)
        } catch {
            return .refused(error.localizedDescription)
        }
    }
}
