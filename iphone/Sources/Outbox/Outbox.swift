import Foundation
import Observation
import UIKit

/// What the phone has written and not yet seen taken by the Mac (docs/iphone.md section 1; docs/design/iphone.md, "The
/// phone when the Mac is asleep or out of reach"): messages, stops and answers written while the Mac was out of reach,
/// kept in the phone's store, sealed with the cache key, until the Mac takes them.
///
/// - **Writing**: `write` takes a request the person made while the Mac is out of reach (`CachedTransport` hands it
///   each), or refuses it with why. It keeps at most 50 items, what the relay's mailbox takes from one device (5.3).
/// - **Sending**: `send(through:)` hands the items to the Mac oldest first, one at a time, through a courier the
///   session gives (`OutboxCourier`). What the Mac takes leaves the Outbox; what it refuses stays, saying why, with its
///   text to send again; what could not reach it stops the round, so nothing written later overtakes it. Rounds go one
///   at a time: a round asked for while another runs waits for it, so that the channel's courier and the mailbox's
///   (#1207) never hold the same item at once. A round for the mailbox waits at most `roundWait` (#1254), then stops
///   with nothing handed over (`busy`): its callers try again or say it is not sent yet, where a channel's round that
///   hangs (`engine.call` has no limit of its own) would hold them as long as it does. The channel's round waits as long
///   as it takes: it is the one that must go, and what it waits for, a mailbox put, ends within the relay client's limit,
///   four seconds more for a notification action's wait for the relay, or, in Face ID's fallback mode, a Face ID prompt
///   of a `MailboxCourier` round, which has no limit of its own.
/// - **The mailbox** (#1207): an item a mailbox courier is handed is marked as one that goes only that way from then
///   on (`OutboxItem.mailbox`), before it goes and after the courier's wait for the relay (`readyToPut`, #1254); its
///   place is then `inMailbox` until the Mac's receipt (`receipt`) says whether it took it.
/// - **Late**: an item the Mac has not taken within its lifetime (a day; an hour for one that widens reach, 4.3) is not
///   sent, and says so (`OutboxItem.lateState`): that it was not sent, for one that never left the phone; or, for one
///   handed to the mailbox or over the channel with no answer, that the Mac did not say whether it took it
///   (`notKnown`), and for the mailbox only once the Mac can no longer take it from there, a lifetime after its last put
///   (`OutboxItem.macTakesUntil`, #1254, item 128).
@MainActor
@Observable
final class Outbox {
    static let limit = 50
    /// How long a round for the mailbox waits for the round ahead of it (#1254).
    static let roundWait: Duration = .seconds(10)
    /// Why a round for the mailbox stopped before it began: another held the Outbox for `roundWait`.
    static let busy = "Something else is on its way to your Mac, so this waits on this iPhone for now."
    static let storeRecovery = "If it still can't after a minute with pi² open and your iPhone unlocked, it starts again empty."
    /// Why nothing is kept while the store is there and cannot be read with the phone unlocked
    /// (`PhoneStore.cannotReadUnlocked`, #1254): the store is read again at each return to the foreground (`sweep()`),
    /// and wiped once it has stayed unreadable for `PhoneStore.unreadableWait` with the phone unlocked unbroken.
    static let storeUnreadable = "pi² can't read what it keeps on this iPhone right now, so this wasn't kept. It tries again each time you come back to it. \(storeRecovery)"

    /// What came of one round of sending.
    struct Report: Equatable, Sendable {
        /// Taken by the Mac, by id.
        var taken: [String] = []
        /// Sealed in the relay's mailbox, by id.
        var inMailbox: [String] = []
        /// Refused by the Mac, or too late, by id.
        var notSent: [String] = []
        /// Why the round stopped before the end, when the Mac could not be reached.
        var stopped: String?
    }

    let store: PhoneStore
    /// Whether a round of sending is under way.
    private(set) var sending = false
    /// The row actually being delivered, distinct from a stored `.sending` left by a restart.
    @ObservationIgnored private var sendingItemID: String?
    /// Rounds asked for while one ran, in order: each resumed with true when its turn comes, false when it gave up.
    @ObservationIgnored private var queued: [(number: Int, turn: CheckedContinuation<Bool, Never>)] = []
    @ObservationIgnored private var waiters = 0
    @ObservationIgnored private let now: @MainActor () -> Date
    @ObservationIgnored private let continuousNow: @MainActor () -> ContinuousClock.Instant
    @ObservationIgnored private let roundWait: Duration
    /// When `shown` was last asked to be read again (`lookAgain`): read by `shown`, so that what draws it is drawn again.
    private var lookedAt: Date
    @ObservationIgnored private let center: NotificationCenter
    @ObservationIgnored nonisolated(unsafe) private var foreground: (any NSObjectProtocol)?

    /// `center` posts the app's return to the foreground (`UIApplication.willEnterForegroundNotification`), at which
    /// what is shown is read again (`lookAgain`, #1254, item 127).
    init(
        store: PhoneStore, now: @escaping @MainActor () -> Date = { Date() }, roundWait: Duration = Outbox.roundWait,
        center: NotificationCenter = .default, continuousNow: @escaping @MainActor () -> ContinuousClock.Instant = { .now }
    ) {
        self.store = store
        self.now = now
        self.continuousNow = continuousNow
        self.roundWait = roundWait
        self.center = center
        lookedAt = now()
        foreground = center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.lookAgain() }
        }
    }

    deinit {
        if let foreground { center.removeObserver(foreground) }
    }

    /// The items, oldest first.
    var items: [OutboxItem] { store.outbox }

    /// The items as the person is shown them now, oldest first (#1254, item 124): one whose lifetime has ended is shown
    /// as the next round will mark it (`OutboxItem.lateState`), read on the Outbox's clock each time this is read, so
    /// that a receipt the relay holds back, or one that is lost, cannot keep "Left in pi²'s relay for your Mac" up past
    /// the time the Mac would take it, nor "Waiting for your Mac" past the time it can still go. It changes nothing kept:
    /// when and whether an item is sent stays the rounds' (`send(through:)`). One being handed over by a round under
    /// way is shown as it is; the round settles it. What draws it is drawn again as pi² returns to the foreground
    /// (`lookAgain`), so that a screen left open past an item's time says what is true when it is seen again.
    var shown: [OutboxItem] {
        _ = lookedAt
        let date = now()
        return items.map { item in
            var shown = item
            shown.state = effectiveState(of: item, at: date)
            return shown
        }
    }

    private func effectiveState(of item: OutboxItem, at date: Date) -> OutboxItem.State {
        if sending && item.state == .sending { return item.state }
        return item.lateState(at: date) ?? item.state
    }

    /// How many wait to be sent: what a badge or the connection bar counts. As shown (`shown`): not one whose lifetime
    /// has ended (#1254, item 124).
    var waitingCount: Int { shown.filter(\.isPending).count }

    /// How many lie in the Mac's mailbox at the relay with no receipt yet: not pending (nothing more is sent of them),
    /// but not known to be taken either, so the line counts them too (#1284). As shown: not one whose lifetime has ended,
    /// which the Mac can no longer take (#1254, item 124).
    var inRelayCount: Int { shown.filter { if case .inMailbox = $0.state { true } else { false } }.count }

    /// How many were not sent: refused, or past their lifetime without leaving the phone. As shown.
    var notSentCount: Int { shown.filter { if case .notSent = $0.state { true } else { false } }.count }

    /// How many the phone cannot tell whether the Mac took (`OutboxItem.takenNotKnown`, #1254, item 123). As shown.
    var notKnownCount: Int { shown.filter(\.takenNotKnown).count }

    // MARK: - The person's own act (#1254, item 64)

    /// How long after the person asked for an item to go (`OutboxItem.askedAt`) a round may still put it in the mailbox
    /// where each put asks Face ID: the act's round starts a second after it, and may wait for the round ahead of it
    /// (`roundWait`), for the relay, or for the relay's hold after a put it did not take (30 seconds).
    static let askedFor: TimeInterval = 60

    /// Whether the person asked for `item` to go just now (`askedFor`): only such an item may ask for fresh Face ID
    /// when it goes into the mailbox.
    func isAsked(_ item: OutboxItem) -> Bool { timeLeftToAsk(for: item) != nil }

    private func timeLeftToAsk(for item: OutboxItem) -> Duration? {
        guard let asked = item.askedAt else { return nil }
        let since = now().timeIntervalSince(asked)
        guard since >= 0, since <= Self.askedFor else { return nil }
        return .seconds(Self.askedFor - since)
    }

    /// Anchor the unspent time on the clock the signer checks, so a clock adjustment during delivery cannot renew it.
    private func faceIDDeadline(for item: OutboxItem) -> ContinuousClock.Instant? {
        let start = continuousNow()
        return timeLeftToAsk(for: item).map { start + $0 }
    }

    /// Set by the connection: each put in the Mac's mailbox asks Face ID (4.3's fallback), so what is marked for the
    /// mailbox (`OutboxItem.mailbox`), which goes no other way, goes there again only when the person asks (`sendNow`),
    /// unless a sealed copy of it is kept that asks no signature (#1254, item 64).
    var putsAskFaceID = false

    /// Set by the connection: as `putsAskFaceID`, and the Mac is out of reach, so that what waits unmarked goes to the
    /// mailbox only when the person asks, or on the channel once the Mac can be reached.
    var putsWaitForThePerson = false

    /// Whether the Outbox's screen offers Send now on `item` (#1254, item 64): while puts ask Face ID, every pending item
    /// marked for the mailbox, wherever the Mac is, one left `sending` by a restart among them; and one not marked while
    /// the Mac is out of reach. Not one a round is handing over now.
    func offersSendNow(_ item: OutboxItem) -> Bool {
        guard putsAskFaceID, item.isPending, !(sending && item.state == .sending) else { return false }
        return item.mailbox == true || putsWaitForThePerson
    }

    /// The person asks for an item that waits to go now (the Outbox's Send now): where each put asks Face ID, it is put
    /// in the mailbox by the next round, and asks Face ID once for it (#1254, item 64).
    func sendNow(_ id: String) throws {
        guard let item = items.first(where: { $0.id == id }), item.isPending else {
            throw StoreError("That is no longer waiting in the Outbox.")
        }
        if sending && item.state == .sending {
            throw StoreError(sendingItemID == id ? "That is being sent now." : "That is no longer waiting in the Outbox.")
        }
        let date = now()
        guard update(id, { $0.askedAt = date }) else { throw StoreError("The Outbox could not be saved.") }
    }

    /// Has what reads `shown` read it again, on the Outbox's clock now (#1254, item 127): `shown` is read as a screen is
    /// drawn, and nothing draws a screen again when an item's time passes, so one left open, under the lock or in the
    /// background, would keep its old words when seen again. Called as pi² returns to the foreground. Changes nothing
    /// kept.
    func lookAgain() {
        lookedAt = now()
    }

    // MARK: - Writing

    /// Adds a request made just now (a send through the phone's cache, for example).
    @discardableResult
    func add(_ method: String, _ params: [String: Any]) throws -> OutboxItem {
        try add(method, params, askedAt: nil)
    }

    /// Takes the person's request into the Outbox, or says why not, for `CachedTransport`.
    func write(_ method: String, _ params: [String: Any]) -> CachedTransport.Write {
        do {
            return .kept(try add(method, params).id)
        } catch let error as StoreError {
            return .refused(error.message)
        } catch {
            return .refused(error.localizedDescription)
        }
    }

    /// Keeps a text share without dating the person's act from its automatic pickup.
    func keepShare(_ draft: ShareDraft) throws {
        try add("submit", draft.submitParameters, askedAt: draft.writtenAt)
    }

    /// Adds the request to the Outbox and keeps it on disk at once.
    @discardableResult
    private func add(_ method: String, _ params: [String: Any], askedAt: Date?) throws -> OutboxItem {
        guard store.isOpen else {
            throw StoreError(store.cannotReadUnlocked ? Self.storeUnreadable : "Open pi² with Face ID first.")
        }
        guard items.count < Self.limit else {
            throw StoreError("The Outbox is full: \(Self.limit) things wait for your Mac. Remove one, or wait until your Mac can be reached.")
        }
        switch OutboxItem.make(method, params, at: now()) {
        case .success(var item):
            if let askedAt { item.askedAt = askedAt }
            try store.setOutbox(items + [item])
            return item
        case .failure(.because(let why)):
            throw StoreError(why)
        case .failure(.notKept):
            throw StoreError(CachedTransport.needsTheMac)
        }
    }

    /// Marks an item as one that widens reach, which the Mac takes for an hour, not a day (4.3), when its sender knows
    /// what the request alone does not say: Allow once on an approval a project's switch asked for (#1077).
    func widen(_ id: String) throws {
        guard update(id, { $0.widens = true }) else { throw StoreError("The Outbox could not be saved.") }
    }

    /// Takes an item out of the Outbox, as the person asked. One already handed to the Mac may have reached it.
    func remove(_ id: String) throws {
        try store.setOutbox(items.filter { $0.id != id })
    }

    /// Writes the request again at the end, with a new date; an uncertain Stop remains the same item.
    @discardableResult
    func sendAgain(_ shown: OutboxItem) throws -> OutboxItem {
        let id = shown.id
        guard let old = items.first(where: { $0.id == id }), old.state != .alreadyTaken else {
            throw StoreError("That is no longer in the Outbox.")
        }
        let date = now()
        let current = effectiveState(of: old, at: date)
        var retryStop = false
        if old.kind == .stop {
            guard old.writtenAt == shown.writtenAt, sendingItemID != id, current.isSettled else {
                throw StoreError("That is no longer waiting in the Outbox.")
            }
            // A stored first refusal can settle a mailbox hand-off. A merely drawn Not sent card cannot.
            let firstRefusal: Bool = if case .notSent = old.state { old.tries == 0 } else { false }
            retryStop = current == .notKnown || old.handedOnTheChannel || old.tries > 0
                || (old.handedToMailbox && !firstRefusal)
        }
        var params = old.parameters
        // A message the Mac refused, or that never left the phone, is a new message to the engine, so it needs a request
        // id of its own. One the Mac may have taken (`notKnown`) keeps its own: the engine finds a submission by it and
        // does not take it twice, whichever way the first one came. Trust uncertainty shown by the card even if the
        // phone's clock moved back since it was drawn; also keep the id if the item became uncertain after the draw.
        let uncertain = shown.state == .notKnown || current == .notKnown
        if old.method == "submit", !uncertain { params["requestId"] = UUID().uuidString }
        let rest = items.filter { $0.id != id }
        switch OutboxItem.make(old.method, params, at: date, id: retryStop ? id : nil) {
        case .success(var item):
            if retryStop {
                item.mailbox = old.handedToMailbox ? true : old.mailbox
                item.handedAt = old.handedAt
                item.mailboxUntil = old.mailboxUntil
                item.tries = max(1, old.tries)
            }
            try store.setOutbox(rest + [item])
            return item
        case .failure(.because(let why)):
            throw StoreError(why)
        case .failure(.notKept):
            throw StoreError(CachedTransport.needsTheMac)
        }
    }

    // MARK: - Sending

    /// Sends what waits, oldest first, one at a time, through `courier`: what it carries (`OutboxCourier.carries`), the
    /// rest left as it is. A round asked for while another is under way waits for it to end, then sends what is still
    /// pending, so that nothing is handed over twice at once; a round for the mailbox waits `roundWait` at most, then
    /// stops with nothing handed over (`busy`).
    @discardableResult
    func send(through courier: some OutboxCourier) async -> Report {
        var report = Report()
        guard store.isOpen else { return report }
        guard await turn(within: courier.putsInMailbox ? roundWait : nil) else {
            report.stopped = Self.busy
            return report
        }
        guard store.isOpen else {
            passTurn()
            return report
        }
        sending = true
        defer {
            sending = false
            passTurn()
        }
        expire(into: &report)
        var handed: Set<String> = []
        let mailbox = courier.putsInMailbox
        // Where each put asks Face ID, only what the person asked for just now goes, or what the courier would put again
        // with no new signature (#1254, item 64): the rest waits, as it is, for their next act or for the channel. Read
        // before each item, so that a session that falls back to that mode during the round stops at the next.
        var onlyAsked = false
        let goes = { [unowned self] (item: OutboxItem) in
            item.isPending && courier.carries(item)
                && (!onlyAsked || self.isAsked(item) || courier.putsWithoutSigning(item))
        }
        // Read afresh each time: the person may add or remove items while one is on its way.
        while true {
            onlyAsked = mailbox ? await courier.putsAskFaceID() : false
            guard let found = items.first(where: { !handed.contains($0.id) && goes($0) }) else { break }
            handed.insert(found.id)
            // Past its own lifetime nothing more is handed over: marked as `expire` marks it.
            if found.isExpired(at: now()) {
                let late = found.lateState(at: now()) ?? .notSent(found.tooLate)
                guard update(found.id, { $0.state = late }) else { break }
                if late.isSettled { report.notSent.append(found.id) }
                continue
            }
            // For the mailbox, its wait for the relay comes before the mark, so that an item iOS cuts pi² off from during
            // that wait is not left the mailbox's with nothing of it gone (#1254, item 63). Not ready: nothing is marked,
            // and nothing else would go now either.
            if mailbox {
                if let why = await courier.readyToPut() {
                    report.stopped = why
                    return report
                }
                // Another use of the presence key may have moved the session into fallback while we waited.
                onlyAsked = await courier.putsAskFaceID()
            }
            // Read again after that wait: the person may have removed it, a receipt settled it, or the store closed.
            guard let next = items.first(where: { $0.id == found.id && goes($0) }) else { continue }
            let faceIDUntil = mailbox ? faceIDDeadline(for: next) : nil
            let was = (mailbox: next.mailbox, handedAt: next.handedAt, until: next.mailboxUntil)
            // Kept as handed over before it goes, so that if the app stops now it is sent again with the same id, and,
            // for the mailbox, only through the mailbox, and is not offered to be sent again while the Mac may still take
            // it from there (`handed(at:)`, #1254, item 128).
            guard update(next.id, {
                // Keep evidence of a Stop interrupted by a restart distinct from this attempt.
                if next.kind == .stop && next.state == .sending { $0.tries = max(1, $0.tries) }
                $0.state = .sending
                if mailbox {
                    $0.mailbox = true
                    $0.handed(at: now())
                    // The person's act is spent on this put: no later round asks Face ID for it again (#1254, item 64).
                    $0.askedAt = nil
                }
            }) else { break }
            sendingItemID = next.id
            let outcome = await courier.deliver(next, faceIDUntil: faceIDUntil)
            sendingItemID = nil
            // What happened meanwhile stands: a receipt that came while it was on its way (#1207), or the person's remove.
            let stillSending = { (item: OutboxItem) in item.state == .sending }
            // A put that went, or may have, ended now: the Mac may take it until a lifetime from here (#1254, item 128).
            let putEnded = { (item: inout OutboxItem) in if mailbox { item.handed(at: self.now()) } }
            switch outcome {
            case .taken:
                guard (try? store.setOutbox(items.filter { $0.id != next.id })) != nil else { return report }
                report.taken.append(next.id)
            case .alreadyTaken:
                guard alreadyTaken(next.id) else { return report }
            case .refused(let why):
                if items.contains(where: { $0.id == next.id && $0.state == .alreadyTaken }) { continue }
                // A refusal can come before the Mac looks up the request ID, so it only settles this attempt.
                let unanswered = (next.kind == .message || next.kind == .stop) && (next.tries > 0 || next.state == .sending)
                guard update(next.id, {
                    putEnded(&$0)
                    if stillSending($0) { $0.state = unanswered ? .notKnown : .notSent(why) }
                }) else { return report }
                if !unanswered { report.notSent.append(next.id) }
            case .inMailbox:
                if items.contains(where: { $0.id == next.id && $0.state == .alreadyTaken }) { continue }
                let date = now()
                guard update(next.id, {
                    $0.handed(at: date)
                    if stillSending($0) { $0.state = .inMailbox(date) }
                }) else { return report }
                report.inMailbox.append(next.id)
            case .unreachable(let why):
                _ = update(next.id) {
                    putEnded(&$0)
                    guard stillSending($0) else { return }
                    $0.state = .waiting
                    $0.tries += 1
                }
                report.stopped = why
                return report
            case .notCarried, .notReady:
                // Nothing of it left the phone: as it was before this round.
                guard update(next.id, {
                    guard stillSending($0) else { return }
                    $0.state = .waiting
                    $0.mailbox = was.mailbox
                    $0.handedAt = was.handedAt
                    $0.mailboxUntil = was.until
                }) else { return report }
                // And nothing else would go now: the next is not marked for a wait of its own (#1254).
                if case .notReady(let why) = outcome {
                    report.stopped = why
                    return report
                }
            }
        }
        return report
    }

    /// Waits until no round is under way, `limit` at most (nil: for as long as it takes). True when it is this round's
    /// turn; false when it gave up, having taken no turn.
    private func turn(within limit: Duration?) async -> Bool {
        let deadline = limit.map { ContinuousClock.now + $0 }
        while sending {
            waiters += 1
            let number = waiters
            let mine = await withCheckedContinuation { continuation in
                queued.append((number, continuation))
                guard let deadline else { return }
                Task { [weak self] in
                    try? await Task.sleep(until: deadline, clock: .continuous)
                    self?.giveUp(number)
                }
            }
            guard mine else { return false }
        }
        return true
    }

    /// The round that waited as `number` gives up, if it is still waiting.
    private func giveUp(_ number: Int) {
        guard let index = queued.firstIndex(where: { $0.number == number }) else { return }
        queued.remove(at: index).turn.resume(returning: false)
    }

    /// The next round waiting goes.
    private func passTurn() {
        if !queued.isEmpty { queued.removeFirst().turn.resume(returning: true) }
    }

    /// The Mac's receipt for an item it found in its mailbox (5.3): taken, or refused with why ("This is no longer
    /// waiting…", "Not sent: more than a day passed…"). Whatever state the item is in, the receipt is the Mac's word and
    /// settles it: one marked too late that the Mac did take leaves the Outbox. Answers whether the Outbox is as the
    /// receipt says, on disk (true for an id it does not hold); false when it could not be kept (the store closed).
    @discardableResult
    func receipt(for id: String, taken: Bool, why: String? = nil) -> Bool {
        guard let item = items.first(where: { $0.id == id }) else { return true }
        if taken {
            return (try? store.setOutbox(items.filter { $0.id != id })) != nil
        }
        guard item.state != .alreadyTaken else { return true }
        // The receipt identifies the Stop, not which attempt was refused. Expiry alone does not make a first put a
        // retry, and an active first delivery is not a prior attempt. Send again from Can't tell records the prior one.
        let uncertainStop = item.kind == .stop && (item.tries > 0 || (item.state == .sending && sendingItemID != id))
        return update(id) { $0.state = uncertainStop ? .notKnown : .notSent(why ?? "Your Mac did not take this.") }
    }

    /// Records a duplicate acknowledgement, not a delivery outcome, before the channel or mailbox moves on.
    func alreadyTaken(_ id: String) -> Bool {
        guard items.contains(where: { $0.id == id && $0.state != .alreadyTaken }) else { return true }
        return update(id) { $0.state = .alreadyTaken }
    }

    /// Marks as not sent what waited past its lifetime: what was never sent, and what lies in the mailbox with no
    /// receipt once the Mac could no longer take it.
    func expire() {
        var report = Report()
        expire(into: &report)
    }

    private func expire(into report: inout Report) {
        let date = now()
        for item in items {
            // The same reading as `shown`, so that what is drawn before a round is what the round marks.
            guard let late = item.lateState(at: date) else { continue }
            if update(item.id, { $0.state = late }), late.isSettled { report.notSent.append(item.id) }
        }
    }

    /// Changes one item and keeps the Outbox on disk; false when it could not be kept (the store closed).
    private func update(_ id: String, _ change: (inout OutboxItem) -> Void) -> Bool {
        var all = items
        guard let index = all.firstIndex(where: { $0.id == id }) else { return true }
        // A legacy Stop may carry the mailbox mark only in its state. Preserve it when that state changes.
        if all[index].kind == .stop, case .inMailbox = all[index].state { all[index].mailbox = true }
        change(&all[index])
        return (try? store.setOutbox(all)) != nil
    }
}
