import EngineKit
import Foundation
import PiModels

/// One answer to a card, as the request the Mac app makes for the same button: the same method and the same parameters,
/// so that it is the engine, never the phone, that decides what an answer does (docs/iphone.md 4.2; docs/projects.md 3.9).
///
/// Where each comes from on the Mac (`app/Sources/pi2`):
/// - `decide`: `InboxCard.decide` (`InboxViews.swift`), `inbox.decide { id, decision }`, for an approval the Inbox holds.
/// - `answerInbox`: `InboxCard.send`, `inbox.answer { id, text }`, for a question an agent waits on (`ask_user`).
/// - every other: `NeedCard.answer` (`ProjectNowTab.swift`) and `RuleProposalCard.answer` (`ProjectRulesTab.swift`),
///   `needs.answer { id, answer }` with the contract's `NeedAnswer`.
enum NeedReply: Equatable, Sendable {
    /// What an approval's buttons send: `once`, `always`, `rule` or `deny`.
    enum Decision: String, Sendable {
        case once, always, rule, deny
    }

    /// An approval the Inbox holds, answered as the Inbox's card answers it.
    case decide(Decision)
    /// An approval a project's switch asked for (projects.md 8.1): Allow once or Deny alone.
    case switchApproval(Decision)
    /// A question an agent is held on (`ask_user`), answered as the Inbox's card answers it.
    case answerInbox(String)
    /// A question put with `needs_you`.
    case question(String)
    /// One of a decision's choices, by its id.
    case choice(String)
    /// A decision answered in the person's own words.
    case decisionWords(String)
    /// More reach: Allow or Refuse.
    case reach(allow: Bool)
    /// A proposed rule refused.
    case refuseRule
    /// A proposed rule accepted, as it is or with its text and whom it binds changed.
    case acceptRule(text: String? = nil, binds: ProjectRule.Binds? = nil)
    /// A start the project's limit held back: Start anyway, or Leave it.
    case limit(start: Bool)

    /// The request the Mac makes for this answer to need `id`: its method and parameters.
    func request(for id: String) -> (method: String, params: [String: Any]) {
        switch self {
        case .decide(let decision):
            return ("inbox.decide", ["id": id, "decision": decision.rawValue])
        case .answerInbox(let text):
            return ("inbox.answer", ["id": id, "text": text])
        default:
            return ("needs.answer", ["id": id, "answer": answer])
        }
    }

    /// The contract's `NeedAnswer` for a `needs.answer`.
    private var answer: [String: Any] {
        switch self {
        case .decide(let decision), .switchApproval(let decision):
            ["kind": "approval", "decision": decision.rawValue]
        case .answerInbox(let text), .question(let text):
            ["kind": "question", "text": text]
        case .choice(let id):
            ["kind": "decision", "choice": id]
        case .decisionWords(let text):
            ["kind": "decision", "text": text]
        case .reach(let allow):
            ["kind": "reach", "allow": allow]
        case .refuseRule:
            ["kind": "rule", "accept": false]
        case .acceptRule(let text, let binds):
            ["kind": "rule", "accept": true].merging(
                [("text", text as Any?), ("binds", binds?.rawValue as Any?)].compactMap { key, value in value.map { (key, $0) } },
                uniquingKeysWith: { first, _ in first }
            )
        case .limit(let start):
            ["kind": "limit", "start": start]
        }
    }
}

/// Sends a card's answer through the session's client, as the Mac's card sends it, and gives back the engine's refusal in
/// the words it was given. This is the one place every answer leaves the phone, so it is where the phone's own handling
/// of an answer attaches as it is built:
///
/// - **The presence signature** (docs/iphone.md 4.3) is not added here on a live channel: the channel was attached, and is
///   resumed, under signatures by the presence key, and the engine holds every request of the session to them. It is
///   added per answer only to a sealed item for the relay's mailbox, which the Outbox (#692) and notification actions
///   (#691) write while the Mac is out of reach; such an item is made from this same `request(for:)`.
/// - While the Mac is out of reach, or before the channel has attached, the client is on the phone's cache
///   (`CachedTransport`), which keeps an answer in the Outbox and says so: the card says it was kept, not answered,
///   since the Mac has not seen it yet and may still refuse it. Nothing here answers in the engine's place.
///
/// The card's buttons and a notification's (`PushActions`) both answer through `deliver`, so both read its outcome alike:
/// a refusal, with whose words it is; no reply, where the answer may have been taken; and nothing sent (#1254).
@MainActor
enum NeedAnswering {
    /// What came of sending an answer.
    enum Sent: Equatable, Sendable {
        /// The engine took it.
        case taken
        /// Kept in the Outbox, to go once the Mac can be reached: the engine has not seen it yet. With the id of the
        /// Outbox's item that keeps it, the one `deliver` matched, so that its caller acts on that item and looks for no
        /// other (#1254, item 120).
        case kept(String)
        /// Start anyway, which the engine took and held again past a limit the card did not cover, keeping the card with
        /// its new reading: it answers `{ held: true, limit }` (#953).
        case held
        /// Refused, in the words of the engine's own error (`EngineError`, never another error's). `fromTheMac` is false
        /// when the call went to the phone's own cache (`CachedTransport`), whose refusals are the Outbox's, in pi²'s
        /// words; true for every other transport, which carries the Mac's (#1254). False too, in pi²'s words
        /// (`unwritable`), for an answer the phone cannot write as a request, which `deliver` refuses before `call`.
        case refused(String, fromTheMac: Bool)
        /// No reply that says what came of it: the call went and the connection dropped or closed before an answer
        /// (`EngineError.unanswered`), or it failed on the phone with an error that is not the engine's. It may have
        /// reached the Mac and been taken, so it is not said to have failed or not to have been sent (#1254).
        case noReply
        /// Nothing left the phone: the client was not connected when the answer was to go, so `call` refused it before
        /// sending (#1254).
        case notSent
    }

    /// What the card says of an answer that got no reply (`Sent.noReply`), in pi²'s own words.
    static let noReplyWords = "Your Mac did not say whether it took this answer. If this card is still here once pi² is connected to your Mac, answer it again."
    /// What the card says of an answer that never left the phone (`Sent.notSent`), after "Not sent.".
    static let notSentWords = "pi² is not connected to your Mac. Answer again once it is."
    /// The card's whole line for an answer that never left the phone (`Sent.notSent`).
    static let notSentLine = "Not sent. \(notSentWords)"
    /// Why an answer the phone cannot write as a request (text that is not valid Unicode, which no screen of pi²'s
    /// makes) was not sent: pi²'s own refusal (`Sent.refused(_, fromTheMac: false)`), as the card shows it after "Not
    /// sent." (#1254).
    static let unwritable = "pi² could not write this answer to send it."

    /// The card's whole line for a refusal (`Sent.refused`), through the same filter as a notification's
    /// (`PushActions.NotSent.refusal`: trimmed, not empty, at most 500 bytes, and passing `ShownText.words`), so that no
    /// control, invisible or direction-changing character from the other end reaches the card (#1254). The Mac's refusal
    /// is not "Not sent": the answer reached it. Its words are framed as the Mac's, on a line of their own, the last, after
    /// pi²'s "Your Mac said:", with no quotation marks a character in them could pose as the end of; `ShownText.words`
    /// refuses every character that breaks a line, so nothing of theirs can pose as a line of pi²'s. The Outbox's own refusal
    /// (`CachedTransport`), where nothing left the phone, is "Not sent", in pi²'s words.
    static func refusalLine(_ why: String, fromTheMac: Bool) -> String {
        switch PushActions.NotSent.refusal(why, fromTheMac: fromTheMac) {
        case .notTaken(let words?):
            "Your Mac did not take this answer. Your Mac said:\n\(words)"
        case .notTaken(nil):
            "Your Mac did not take this answer. What it said is not shown here: it was empty, too long, or held characters pi² does not show."
        case .notKept(let words?):
            "Not sent. \(words)"
        default:
            // `.notKept(nil)`: `refusal` gives nothing but `notTaken` (the Mac's) and `notKept` (the Outbox's).
            "Not sent: pi² could not keep this answer to send to your Mac later."
        }
    }

    /// Nil when the engine took the answer or the Outbox kept it; otherwise why not: a refusal's words as they came, which
    /// the card shows only through `refusalLine`, or the card's fixed words.
    static func send(_ reply: NeedReply, to id: String, through engine: EngineSession<MessageField>) async -> String? {
        switch await deliver(reply, to: id, through: engine) {
        case .taken, .kept, .held: nil
        case .refused(let why, _): why
        case .noReply: noReplyWords
        case .notSent: notSentWords
        }
    }

    /// What came of the answer: what the card, or a notification's button, says after it.
    ///
    /// Whose words a refusal is follows the transport the call goes through, read in the same turn as `call` sends on it
    /// (nothing suspends between), never the connection's state: while a channel resumes, the state says `connecting` and
    /// the call still goes to the Mac on the live channel (#1254). Only `CachedTransport` makes up refusals of its own;
    /// every other transport carries the Mac's words: the channel (`RecordingTransport` around `ChannelTransport`), the
    /// demo's engine, which stands in for the Mac, and a debug build's recorded session. `LockedTransport` never gets
    /// ready, but the client keeps the state of the transport before it until it closes, a moment later: an answer in
    /// that moment passes `call`'s look, goes nowhere (`LockedTransport` sends nothing) and is `noReply`, the careful
    /// side; once it has closed, an answer is `notSent`. A call on a new channel before it is ready passes that look the
    /// same way, and goes as that transport sends it.
    ///
    /// A call still waiting when the client's transport is replaced (from the cache to the channel, say) fails at once,
    /// as unanswered (`EngineSession.connect`), so it is `noReply`: never an answer the next transport gives under its
    /// id, which it was never sent, and never a wait for it (#1254). Unless `outbox` holds it: the cache writes an answer
    /// to the Outbox as it is sent, so one the cache was given has a new pending item in `outbox` with this very request,
    /// which the Outbox sends; that is `kept`, with that item's id, as when the cache's answer comes (#1254, items 110
    /// and 120). Without `outbox`, or with no such item there, it stays `noReply`.
    ///
    /// An answer `{ "outbox": <id> }` is `kept` only from the cache: the Mac's channel carries the engine's answers, and an
    /// engine never answers so, so from it that is an answer like any other, taken (#1254, item 118).
    ///
    /// An answer the phone cannot write as a request (`JSONSerialization` refuses it, as `call` would before it sends
    /// anything) is refused here in pi²'s words (`unwritable`): nothing left the phone (#1254, item 111).
    static func deliver(
        _ reply: NeedReply, to id: String, through engine: EngineSession<MessageField>, outbox: Outbox? = nil
    ) async -> Sent {
        let request = reply.request(for: id)
        // `call` refuses before it sends unless it has a transport and is connected: then, and only then, is it known
        // that nothing left the phone. Nothing suspends between this look and `call`'s own.
        guard engine.transport != nil, engine.status == .connected else { return .notSent }
        // `call` writes the request as this does, before it hands it to the transport; the id it gives is a number,
        // which always writes. So what fails here would fail there, with nothing sent.
        guard (try? JSONSerialization.data(withJSONObject: ["id": 0, "method": request.method, "params": request.params])) != nil
        else { return .refused(unwritable, fromTheMac: false) }
        let onThePhone = engine.transport is CachedTransport
        let before = onThePhone ? Set(outbox?.items.map(\.id) ?? []) : []
        do {
            return sent(try await engine.call(request.method, request.params), onThePhone: onThePhone)
        } catch {
            let outcome = sent(failing: error, onThePhone: onThePhone)
            guard outcome == .noReply, onThePhone, let outbox, let item = outbox.holding(request, besides: before) else { return outcome }
            return .kept(item)
        }
    }

    /// What a call that threw `error` says came of the answer. Only the engine's own error (`EngineError`) that came
    /// back as an answer is a refusal, in its words; one with no answer (`unanswered`) is no reply. Any other error was
    /// thrown on the phone, before or after the request went: its words are not the Mac's, and whether the answer left
    /// is not known, so it is no reply too, in pi²'s words (#1254).
    nonisolated static func sent(failing error: any Error, onThePhone: Bool) -> Sent {
        guard let error = error as? EngineError, !error.unanswered else { return .noReply }
        return .refused(error.message, fromTheMac: !onThePhone)
    }

    /// What an answer the request was given says came of it. `onThePhone`: the call went to the phone's own cache
    /// (`CachedTransport`), read as `deliver` reads it, in the turn the call was sent.
    nonisolated static func sent(_ result: JSONValue, onThePhone: Bool) -> Sent {
        // `CachedTransport` answers with the Outbox's item, `{ "outbox": id }`; the engine never does, so the same answer
        // from any other transport, the Mac's channel among them, is not taken as kept (#1254, item 118): the Outbox does
        // not hold it, and a notification's round would send whatever else waits there.
        if onThePhone, let item = result["outbox"]?.stringValue { return .kept(item) }
        return result["held"] == .bool(true) ? .held : .taken
    }
}

extension Outbox {
    /// The id of an item not among `besides` that waits to be sent with exactly `request`: its method, and its parameters
    /// as the Outbox writes them (`OutboxItem.params`, JSON with sorted keys), which an answer's are as they were given.
    /// The newest, should there be more than one.
    @MainActor
    fileprivate func holding(_ request: (method: String, params: [String: Any]), besides: Set<String>) -> String? {
        guard let json = try? JSONSerialization.data(withJSONObject: request.params, options: [.sortedKeys]),
              let params = String(data: json, encoding: .utf8) else { return nil }
        return items.last { item in
            !besides.contains(item.id) && item.isPending && item.method == request.method && item.params == params
        }?.id
    }
}

/// A start allowed past the project's limit that the engine held again: it takes Start anyway, finds the limit has moved
/// on since the card was drawn (more spent, a tighter window), and keeps the card with the new reading for the person to
/// read again, answering the request as done (`onAnswer("limit")` in engine/src/projectlimitstarts.ts). The card is then
/// to be answered again, not shown as answered. Since #953 the engine says so itself (`Sent.held`); this is for a Mac
/// whose engine is older.
enum NeedHeldAgain {
    static func isHeldAgain(_ reply: NeedReply, need id: String, waiting: [NeedItem]) -> Bool {
        guard case .limit(start: true) = reply else { return false }
        return waiting.contains { $0.id == id && $0.kind == "limit" }
    }
}
