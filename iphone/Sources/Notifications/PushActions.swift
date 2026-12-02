import EngineKit
import Foundation
import PiModels
import RemoteKit
import UIKit
import UserNotifications

/// What a notification's button does (docs/iphone.md section 7, 4.5): iOS has opened pi² on the card
/// (`PhoneSurfaces.pushTapped` routed there), Face ID is asked if no session is open, and once the card's need is in
/// front of the phone — the engine's list, live or the store's last state — the button sends what the card's own
/// button sends (`PushReply`). Nothing is answered from the notification itself: a card whose need is gone, whose kind
/// no longer matches, or whose call the card does not show whole opens and answers nothing.
///
/// **Only a notification the service extension made answers** (#1084): one whose token names a record the extension
/// kept when it opened and verified the push (`PushNoticeRecords`), for the need, kind and wholeness recorded there.
/// A push that skipped the extension can show any words with pi²'s buttons and name any need in its `userInfo`, but
/// it has no record, so its button opens pi² on Needs you and answers nothing. A record is used once.
///
/// **Delivering in the background** (section 7, steps 2 to 5): the send is wrapped in a background task, so the person
/// can leave pi² at once. On the channel the engine's answer ends it. While the Mac is out of reach the Outbox keeps
/// the answer, and `mailbox` — the phone's relay path, where there is one — seals it into the Mac's mailbox, where it
/// waits up to its lifetime; what neither could take tells the person once, and stays in the Outbox to go when a
/// session next reaches the Mac. Nothing here keeps state: the Outbox and the store are #692's.
@MainActor
enum PushActions {
    /// How long the runner waits for Face ID to open the session: the person tapped the button, and Face ID's own
    /// prompt has no time limit, but a phone nobody answers must not leave a task waiting for ever. It is not longer
    /// because the wait runs in iOS's time to finish (`BackgroundTime`), which ends about 30 seconds after the person
    /// leaves pi²; a slower person finds the card open and is told on Needs you that nothing was sent (#1077).
    static let faceIDLimit: Duration = .seconds(30)

    /// Why a button sent nothing, when the person would otherwise take it that it answered: Needs you says it.
    enum NotSent: Equatable, Sendable {
        /// The notification could not be checked: no record of it from the service extension (#1084).
        case notChecked
        /// Face ID did not open pi² within `faceIDLimit` of the press (#1077).
        case faceIDTooLate
        /// Face ID opened pi², but the card's need was not there within `cardLimit` after it (#1254): the Mac out of
        /// reach with none of it kept, slow to list it, or the need already answered elsewhere. Told apart from
        /// `faceIDTooLate`, which would send the person to Face ID for what Face ID did not hold up.
        case cardTooLate
        /// The Face ID session ended (pi² locked) while the button waited for its card, so nothing was sent (#1254): the
        /// run holds this itself, not only through the store, the connection and the engine's locked client below it.
        case lockedAgain
        /// **Reply** with nothing typed (#1254).
        case emptyReply
        /// The button is not one the card, as pi² has it now, offers or takes (another kind of need under that id).
        case doesNotFit
        /// **Allow once** on a call the card does not show whole (4.5): allowing it is the Mac's alone.
        case callNotWhole
        /// **Allow…** on a request for more reach with something hidden from the phone (5.7, #1139).
        case requestNotWhole
        /// Sent to the Mac, and refused there: with the Mac's words when they may be shown (`refusal(_:fromTheMac:)`), framed
        /// as the Mac's, never in pi²'s own voice; nil for a fixed line.
        case notTaken(String?)
        /// Sent, and no reply came: the connection dropped on its way, or the engine's client stopped before an answer
        /// (`EngineError.unanswered`). It may have reached the Mac and been taken, so it is not said to have failed (#1254).
        case noReply
        /// Refused on the phone, while the Mac is out of reach: the Outbox did not keep it, in pi²'s own words.
        case notKept(String?)

        /// The longest refusal shown in its own words, in UTF-8 bytes: longer, and the fixed line says it.
        static let refusalLength = 500

        /// A refusal, shown in its own words only when they are text a person may be shown from the Mac: not empty, not
        /// longer than `refusalLength`, and passing RemoteKit's `ShownText`, as a Mac's name and a device's name must,
        /// so that no control, invisible or direction-changing character from the other end reaches Needs you. The
        /// Mac's (`fromTheMac`) are `notTaken`, framed as what the Mac said; the phone's own Outbox's are `notKept`.
        static func refusal(_ words: String, fromTheMac: Bool) -> NotSent {
            let trimmed = words.trimmingCharacters(in: .whitespacesAndNewlines)
            let shown = !trimmed.isEmpty && trimmed.utf8.count <= refusalLength && ShownText.isShowable(trimmed) ? trimmed : nil
            return fromTheMac ? .notTaken(shown) : .notKept(shown)
        }

        var words: String {
            switch self {
            case .notChecked:
                "That notification could not be checked, so nothing was sent from it. Read the card here before answering it."
            case .faceIDTooLate:
                "Face ID did not open pi² in time, so nothing was sent from that notification. Answer on the card here."
            case .cardTooLate:
                "pi² did not get that notification's card in time, so nothing was sent from it. If it still needs you, answer it on its card when it shows here."
            case .lockedAgain:
                "pi² locked before the answer from that notification could be sent, so nothing was sent. Answer on the card here."
            case .emptyReply:
                "Your reply from that notification was empty, so nothing was sent. Answer on the card here."
            case .doesNotFit:
                "That notification's button does not fit its card any more, so nothing was sent from it. Read the card here before answering it."
            case .callNotWhole:
                "Allow once was not sent: part of that call is hidden from your iPhone. Allow it on your Mac, or deny it on the card here."
            case .requestNotWhole:
                "Allow was not sent: part of that request is hidden from your iPhone. Allow it on your Mac, or refuse it on the card here."
            case .notTaken(let why?):
                "Your Mac did not take the answer from that notification. Your Mac said: “\(Self.quoted(why))” Check the card here before answering again."
            case .notTaken(nil):
                "Your Mac did not take the answer from that notification. Check the card here before answering again."
            case .noReply:
                "Your Mac did not say whether it took the answer from that notification. Check on your Mac before answering it again."
            case .notKept(let why?):
                "pi² could not keep the answer from that notification: \(Self.sentence(why)) Check the card here before answering again."
            case .notKept(nil):
                "pi² could not keep the answer from that notification. Check the card here before answering again."
            }
        }

        /// The Mac's words with their double quotation marks made single, so that none of them closes the marks pi² puts
        /// around them and words after it read as pi²'s own (#1254).
        static func quoted(_ text: String) -> String {
            text.replacingOccurrences(of: "\u{201C}", with: "\u{2018}")
                .replacingOccurrences(of: "\u{201D}", with: "\u{2019}")
                .replacingOccurrences(of: "\"", with: "'")
        }

        /// `text` ending as a sentence does, so that the line after it reads apart.
        private static func sentence(_ text: String) -> String {
            guard let last = text.last, !".!?…".contains(last) else { return text }
            return text + "."
        }
    }

    /// How long it waits for the card's need once a session is open: the greeting on an attached channel, or the
    /// store's last state, is there within seconds; a Mac that cannot be reached takes the connection's own backoff
    /// first, which this does not wait past — the card is on screen either way, and Needs you says nothing was sent
    /// (`NotSent.cardTooLate`).
    static let cardLimit: Duration = .seconds(10)
    /// How long the mailbox put waits for the relay to be ready (section 7: the connection is given four seconds).
    static let relayLimit: Duration = .seconds(4)

    /// Answers `response` when it carries a button that acts, on a notification `records` holds the record of, kept
    /// under the pairing `pairing` says is the one now (`PushNoticePairing`, #1122); a tap and **Open** answer nothing,
    /// and nor does anything without a record (`records` nil included) or a record of another pairing. Gives
    /// `.faceIDTooLate` when the record offered the button but Face ID did not open pi² in time, `.cardTooLate` when
    /// Face ID did but the card's need was not there in time after it (each wait says which ran out, #1254), and once the
    /// record offered the button, every other end with nothing sent or nothing taken says why too (`NotSent`): only a
    /// record that went (taken by another run, forgotten, or of an ended pairing) ends in nil with nothing sent, the
    /// notification being answered or gone then.
    @discardableResult
    static func run(
        _ response: PushResponse, session: AppSession, isOpen: @MainActor () -> Bool,
        outbox: Outbox?, mailbox: (any OutboxCourier)?,
        records: (any PushNoticeRecords)?, pairing: @MainActor () -> String?,
        takeAway: @MainActor (Set<String>) async -> Void,
        tell: (@MainActor (String) async -> Void)? = nil,
        faceIDWithin: Duration? = nil, cardWithin: Duration? = nil, now: Date? = nil
    ) async -> NotSent? {
        guard let action = response.action, action != .open else { return nil }
        // The record the extension kept of this notification, not what its `userInfo` says, names the need, its kind
        // and what its buttons may do: a push that skipped the extension has none.
        guard let records, let token = response.notice,
              let record = PushNoticeCheck.record(for: response, in: records, pairing: pairing(), now: now ?? Date()),
              PushNoticeCheck.offers(action, record),
              let needID = record.need, !needID.isEmpty
        else { return nil }
        let time = BackgroundTime()
        time.begin()
        defer { time.end() }
        // Face ID opens the session (the presence gate asks as pi² comes to the foreground); nothing is answered
        // before it has.
        let open = await wait(faceIDWithin ?? faceIDLimit, isOpen)
        guard open else { return .faceIDTooLate }
        // The card, whole: the need is in the engine's list, live or from the store's last state. The route is
        // already on it; this is the card's own data to answer from. Its own wait, with its own outcome: Face ID is
        // past, and a card that does not come is not said to be Face ID's doing.
        // The session Face ID opened must still be open once the card is there: a lock during the wait ends it, and
        // what is said is the lock, not the card (#1254). The wait stops at the lock rather than run out.
        let card = await wait(cardWithin ?? cardLimit) { !isOpen() || session.engine.needs.contains { $0.id == needID } }
        guard isOpen() else { return .lockedAgain }
        guard card, let need = session.engine.needs.first(where: { $0.id == needID }) else { return .cardTooLate }
        let inbox = session.engine.inbox.first { $0.id == need.id && $0.kind == need.kind }
        // From here to the send there is no wait: the session checked just above is the one the answer goes under.
        guard let reply = PushReply.reply(for: response, of: need, inbox: inbox) else {
            if action == .reply, (response.reply ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .emptyReply }
            return .doesNotFit
        }
        // Allow once acts only after the card has shown the whole call (4.5): the notification offered it only when
        // the Mac said the call is shown whole, and the card agrees here.
        if action == .allowOnce, !PushReply.showsWholeCall(need, inbox: inbox) { return .callNotWhole }
        // And Allow… on a request for more reach only when nothing of it was hidden from the phone (5.7, #1139): the
        // card then offers Refuse alone, and the engine would refuse an allowing answer.
        if action == .allow, !PushReply.showsWholeRequest(need) { return .requestNotWhole }
        // One answer for one notification: the record is taken at the moment of answering, and only the run that took
        // it answers. A record forgotten during the wait (its notification taken away, the pairing ended) answers
        // nothing, and nor does a second press, or a second run, on the same notification. A pairing that ended during
        // the wait (and another made) is not the record's: its record goes, unanswered.
        guard pairing() == record.pairing else {
            records.forget(token)
            return nil
        }
        guard records.take(token) else { return nil }
        let agent = need.agentName
        // No reply at all is not a refusal: the answer may have arrived and been taken (#1254).
        guard let delivered = await Self.deliver(reply, to: need.id, through: session.engine) else { return .noReply }
        switch delivered.sent {
        case .taken, .held:
            await takeAway([need.id])
        case .kept:
            // The Mac is out of reach: the Outbox keeps the answer, and what may wait in the mailbox goes to it
            // now, sealed, rather than wait for a session that may not come (section 7, step 4).
            guard let outbox, let mailbox else { return nil }
            let mine = outbox.items.last(where: { item in
                item.kind == .answer && item.isPending && item.parameters["id"] as? String == need.id
            })
            guard let item = mine else { return nil }
            // Allow once on an approval a project's switch asked for: the engine takes it as one that widens, within
            // the hour, unless the switch is one of the person's ordinary acts (`NARROW_SWITCHES`, answers.ts). The
            // request alone does not say a switch asked, so the Outbox cannot tell; the need here does. The phone keeps
            // no copy of that list, so every such answer goes with the presence mark and an hour's life, never a
            // day's: shorter than it might be for three switches, never longer than the engine allows (#1077).
            if reply == .switchApproval(.once) { try? outbox.widen(item.id) }
            await outbox.send(through: mailbox)
            let line = "Your answer to \(agent ?? "your Mac") is not sent yet. pi² will send it when it can reach your Mac."
            // Where the answer stands now, not what this round did with it: the connection's own round may have put it
            // in the mailbox first, or the channel taken it, and this round then had nothing to hand over (#1254).
            if Self.wentFromThePhone(item.id, in: outbox) {
                await takeAway([need.id])
            } else if let tell {
                // Not even the mailbox: said once (section 7, step 5), and the Outbox entry stays, to go when a
                // session next reaches the Mac.
                await tell(line)
            } else {
                await tellOnce(line, pairing: record.pairing)
            }
        case .refused(let why):
            // Refused: the record is taken, so the notification answers no more, and Needs you says why, in the words that
            // came back when they may be shown, as the Mac's when they are (#1254).
            return .refusal(why, fromTheMac: !delivered.onThePhone)
        }
        return nil
    }

    /// What came of the answer, as `NeedAnswering.deliver` says it, from the same request (`NeedReply.request(for:)`) on
    /// the same client; nil when no reply came (`EngineError.unanswered`: the connection dropped while it was on its way,
    /// or the client stopped before an answer), which `deliver` gives as a refusal in the client's own words.
    ///
    /// With it, whether the call went to the phone's own cache (`CachedTransport`, the Mac out of reach), whose refusals
    /// are the Outbox's, in pi²'s words, rather than the Mac's. It is the transport the call goes through, read in the
    /// same turn as `call` sends on it (nothing suspends between), not the connection's state: while a channel resumes,
    /// the state says `connecting` and the call still goes to the Mac on the live channel (#1254). Every other transport
    /// carries the Mac's words: the channel (`RecordingTransport` around `ChannelTransport`), the demo's engine, which
    /// stands in for the Mac, and a debug build's recorded session; `LockedTransport` answers nothing.
    private static func deliver(
        _ reply: NeedReply, to id: String, through engine: EngineSession<MessageField>
    ) async -> (sent: NeedAnswering.Sent, onThePhone: Bool)? {
        let request = reply.request(for: id)
        let onThePhone = engine.transport is CachedTransport
        do {
            return (NeedAnswering.sent(try await engine.call(request.method, request.params)), onThePhone)
        } catch let error as EngineError where error.unanswered {
            return nil
        } catch {
            return (.refused(error.localizedDescription), onThePhone)
        }
    }

    /// Whether the Outbox's item `id` left the phone for the Mac: waiting in the mailbox, or no longer in the Outbox
    /// (taken: by the channel, or by the Mac's receipt). One the Outbox still sends, or that was not sent, did not; nor
    /// is anything known while the store is closed (the phone locked during the round), which empties it in memory.
    static func wentFromThePhone(_ id: String, in outbox: Outbox) -> Bool {
        guard outbox.store.isOpen else { return false }
        guard let item = outbox.items.first(where: { $0.id == id }) else { return true }
        if case .inMailbox = item.state { return true }
        return false
    }

    /// Polls `condition` every fiftieth of a second until it holds or `limit` is past.
    private static func wait(_ limit: Duration, _ condition: @MainActor () -> Bool) async -> Bool {
        let deadline = ContinuousClock.now + limit
        while !condition() {
            guard ContinuousClock.now < deadline else { return false }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return true
    }

    /// The one line the person is told when nothing took the answer (section 7, step 5): a local notification, shown
    /// once, whatever iOS's settings for pi² allow, named by its pairing as a notice is, so that it goes with it (#1128).
    private static func tellOnce(_ words: String, pairing: String?) async {
        let content = UNMutableNotificationContent()
        content.title = "pi²"
        content.body = words
        content.sound = .default
        if let pairing { content.userInfo = [PushUserInfo.pairing: pairing] }
        try? await UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: "pi2.not-sent." + UUID().uuidString, content: content, trigger: nil))
    }
}

/// iOS's time to finish in the background (section 7, step 2): begun while the answer is delivered, ended after, so
/// that the person can leave pi² at once and the answer still goes. iOS's own limit holds; nothing here asks for more.
@MainActor
private final class BackgroundTime {
    private var id: UIBackgroundTaskIdentifier = .invalid

    func begin() {
        id = UIApplication.shared.beginBackgroundTask(withName: "pi2 notification action")
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}
