import Foundation
import Security

/// One thing the person wrote while the Mac was out of reach, which the Mac has not been seen to take
/// (docs/iphone.md section 1, "Outbox"): a message, a stop, or an answer to what waits for them.
///
/// Its `id` is made once, when it is written, and never again: it is the id of the sealed item that carries it through
/// the relay's mailbox (the request's nonce, 4.3), which the Mac takes only once, and a message's `requestId`, by which
/// the engine finds a submission it already took rather than take it twice. So sending it again, after the app stopped
/// mid-send or an answer was lost, is never a second message or a second answer.
struct OutboxItem: Codable, Identifiable, Equatable, Sendable {
    /// What kind of thing it is, for the list.
    enum Kind: String, Codable, Sendable {
        case message
        case stop
        case answer
    }

    /// Where it stands. Kept in the shape it always had, which a build put back to an older one still reads (below).
    enum State: Equatable, Sendable {
        /// Not sent yet.
        case waiting
        /// Handed to the Mac, with no answer yet. If the app stops here, it is sent again, with the same id.
        case sending
        /// Sealed in the relay's mailbox at this time; the Mac's receipt says whether it took it.
        case inMailbox(Date)
        /// Not sent, with why: the Mac refused it, or it waited too long without leaving the phone. Its text stays, to
        /// send again.
        case notSent(String)
        /// The Mac can no longer take it, and the phone cannot tell whether it did (`unsaid`): it went to the Mac's
        /// mailbox, or over the channel with no answer, and no word came back (#1254, items 123 and 129). Its text stays,
        /// to send again once the person has looked on the Mac. A kind of its own, not told apart by its words (item 130).
        case notKnown
        /// The Mac already took it; the outcome is not known.
        case alreadyTaken

        /// A card that stays for the person to read and remove, not one that is pending or in the mailbox.
        var isSettled: Bool {
            switch self {
            case .notSent, .notKnown, .alreadyTaken: true
            case .waiting, .sending, .inMailbox: false
            }
        }
    }

    let id: String
    let kind: Kind
    /// The engine's request, and its parameters as JSON text, exactly as they will be sent.
    let method: String
    let params: String
    /// A request that widens reach (a `"face"` one, 4.2), which the Mac takes for an hour, not a day. Set after it is
    /// written only to say so, never back (`Outbox.widen`).
    var widens: Bool
    let writtenAt: Date
    /// What the list shows: the message, or the answer in words.
    let summary: String
    /// The conversation it goes to, when it names one.
    let conversation: Int?
    var state: State
    /// How many times it was handed to the Mac with no answer.
    var tries: Int
    /// Handed to the relay's mailbox at least once (#1207), by either courier that puts there (`MailboxCourier`, and
    /// `PushMailbox` for a notification action's round): set before the first `put`, never taken back once a put may
    /// have reached the relay; taken back only when the courier says nothing of it left the phone (`notCarried`, `notReady`). From then on it goes only through the mailbox, never on the channel: the engine takes a
    /// mailbox item once, by its nonce (this id, 4.3), but a request on the channel carries no nonce, so the same item by
    /// both ways could be run twice (a Stop twice would stop a later run). Nil in items kept before it existed.
    var mailbox: Bool? = nil
    /// When it was last handed to the relay's mailbox (#1254, item 128): as it is marked for a put, and again once the
    /// put has ended (`handed(at:)`). Nil in items kept before it existed, and in ones never handed there.
    var handedAt: Date? = nil
    /// The latest the Mac may take it from its mailbox, as its puts left it (`handed(at:)`, #1254, item 128). Nil in items
    /// kept before it existed (`macTakesUntil` then reckons it), and in ones never handed there.
    var mailboxUntil: Date? = nil
    /// When the person last asked for it to go (#1254, item 64): as they wrote it, sent it again, or pressed Send now in
    /// the Outbox. Where each put in the mailbox asks Face ID (4.3's fallback), only an item asked for just now is put
    /// (`Outbox.isAsked`), and the mark is taken off as it is handed to the mailbox, so that no later round asks Face ID
    /// for it again. Nil in items kept before it existed.
    var askedAt: Date? = nil

    /// How long the Mac takes it after it was written (4.3): an hour for one that widens reach, else a day. Past it, no
    /// round hands it over; one already in the mailbox may still be taken for a while (`macTakesUntil`).
    var lifetime: TimeInterval { widens ? 3_600 : 86_400 }

    func isExpired(at date: Date) -> Bool {
        date.timeIntervalSince(writtenAt) > lifetime
    }

    /// What `macTakesUntil` adds to a put's lifetime: the moments between the mark, the `at` signed into the item and the
    /// put, should pi² stop before it notes the put's end, and a Mac's clock behind the phone's. Five minutes, as the
    /// engine lets an item's `at` be ahead of its own clock (`ITEM_AHEAD`, engine/src/devices.ts).
    static let mailboxMargin: TimeInterval = 300

    /// Notes that it is handed to the mailbox at `date`: as it is marked for a put, and once the put has ended (#1254,
    /// item 128). The relay keeps an item from its put for an hour when it is put with the presence mark (`widens`), else
    /// a day (relay/src/pairing.ts), and the Mac takes it as long from the `at` signed into it as it was sealed, before
    /// the put (`checkRequestItem`, engine/src/devices.ts): so the Mac can take it no later than that long after its last
    /// put ended, with `mailboxMargin` for an end that was not noted. Each put moves it on, never back: a put again under
    /// the same id may store new bytes, with a new `at`, where the one before was not stored.
    mutating func handed(at date: Date) {
        handedAt = max(handedAt ?? date, date)
        let until = date.addingTimeInterval(lifetime + Self.mailboxMargin)
        mailboxUntil = max(mailboxUntil ?? until, until)
    }

    /// Whether it may lie in the Mac's mailbox at the relay: handed there (`mailbox`), or in it by a build's word from
    /// before that mark.
    var handedToMailbox: Bool {
        if mailbox == true { return true }
        if case .inMailbox = state { return true }
        return false
    }

    /// Whether it went over the channel with no answer (#1254, item 129): handed to the Mac there, and the call came back
    /// unanswered (`tries`, which a mailbox put with no answer counts too, but such an item is the mailbox's), or pi²
    /// stopped while it was on its way (`sending`). The Mac may have taken it.
    var handedOnTheChannel: Bool {
        !handedToMailbox && (tries > 0 || state == .sending)
    }

    /// Until when the Mac may take it, as far as the phone can know (#1254, item 128): the end of its own lifetime, from
    /// when it was written, for one never handed to the mailbox; for one handed there, also the end of the lifetime the
    /// relay and the Mac count from its last put (`mailboxUntil`), which a put late in its own lifetime takes past that.
    /// Until then the phone does not offer to send it again, which could have the Mac take it twice.
    var macTakesUntil: Date {
        let own = writtenAt.addingTimeInterval(lifetime)
        guard handedToMailbox else { return own }
        if let mailboxUntil { return max(own, mailboxUntil) }
        // Kept before `mailboxUntil`: its last put ended by its `inMailbox` date, or, still pending, by the end of its own
        // lifetime, after which no round hands it over; and the relay kept it a day at most from then.
        let lastPut: Date
        if case .inMailbox(let since) = state { lastPut = since } else { lastPut = own }
        return max(own, lastPut.addingTimeInterval(86_400 + Self.mailboxMargin))
    }

    /// What the person reads when it waited too long, never handed to the mailbox.
    var tooLate: String {
        widens
            ? "Not sent: more than an hour passed before your Mac could take it. Send it again if it still matters."
            : "Not sent: more than a day passed before your Mac could take it. Send it again if it still matters."
    }

    /// What the person reads of an item the Mac may have taken, once it can no longer take it (`State.notKnown`). Also
    /// the words such an item was kept with before it was a kind of its own (#1254, item 130), by which those are still
    /// read: changing them needs them kept for that.
    static let unsaid = "Your Mac did not say whether it took this before it was too late. Check on your Mac before sending it again."

    /// Whether the phone cannot tell if the Mac took it (`State.notKnown`). It may well have been taken, so it is not
    /// shown as "Not sent", which would lead the person to send it again (#1254, item 123).
    var takenNotKnown: Bool { state == .notKnown }

    static let alreadyTakenWords = "Your Mac already took this."

    /// What it is marked once the Mac can no longer take it at `date` (`Outbox.expire`), or nil while it can, or once it
    /// is settled already: not sent, for one that never left the phone; `notKnown`, for one in the mailbox or handed to
    /// it, once the last put's lifetime is over too (`macTakesUntil`, #1254, item 128), and for one handed over the
    /// channel with no answer (`handedOnTheChannel`, item 129). One handed to the mailbox and still pending, past its own
    /// lifetime and not the last put's, goes no more and may lie in the mailbox: `inMailbox` since that put.
    func lateState(at date: Date) -> State? {
        switch state {
        case .notSent, .notKnown, .alreadyTaken:
            return nil
        case .inMailbox:
            return date > macTakesUntil ? .notKnown : nil
        case .waiting, .sending:
            guard isExpired(at: date) else { return nil }
            if handedToMailbox {
                return date > macTakesUntil ? .notKnown : .inMailbox(handedAt ?? writtenAt.addingTimeInterval(lifetime))
            }
            return handedOnTheChannel ? .notKnown : .notSent(tooLate)
        }
    }

    /// Its parameters, to send.
    var parameters: [String: Any] {
        ((try? JSONSerialization.jsonObject(with: Data(params.utf8))) as? [String: Any]) ?? [:]
    }

    var isPending: Bool {
        switch state {
        case .waiting, .sending: true
        case .inMailbox, .notSent, .notKnown, .alreadyTaken: false
        }
    }

    /// An id for a sealed item: 16 random bytes as base64url, as RemoteKit's `ItemID` reads it.
    static func newID() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) != errSecSuccess {
            bytes = (0..<16).map { _ in UInt8.random(in: 0...255) }
        }
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

// MARK: - What the Outbox takes

extension OutboxItem {
    /// The longest message the Outbox takes: what the relay's mailbox carries (4.2).
    static let longestMessage = 4_000

    /// The item for `method` with `params`, written at `date`, or why the Outbox does not take it. It takes what may wait
    /// in the relay's mailbox while the Mac is away (4.2): a message in words alone, of at most 4,000 characters; a
    /// stop; an answer to an approval, a question, or anything under Needs you. Everything else needs the Mac.
    static func make(_ method: String, _ params: [String: Any], at date: Date, id: String? = nil) -> Result<OutboxItem, Refusal> {
        var params = params
        let kind: Kind
        let summary: String
        var conversation: Int?
        var widens = params["confirmLimit"] as? Bool == true
        switch method {
        case "submit":
            guard let id = params["id"] as? Int else { return .failure(.notKept) }
            if let attachments = params["attachments"] as? [Any], !attachments.isEmpty {
                return .failure(.because("Photos and files go only once your Mac can be reached. Send the words alone to keep them in the Outbox."))
            }
            let text = (params["text"] as? String) ?? ""
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .failure(.notKept) }
            guard text.count <= longestMessage else {
                return .failure(.because("While your Mac can't be reached, a message can be at most \(longestMessage.formatted()) characters. Shorten it, or send it once your Mac is back."))
            }
            // Characters as Swift counts them can each be many bytes: the engine's own limit, in bytes (#924).
            if let tooLong = TypedTextLimit.refusal(text) { return .failure(.because(tooLong)) }
            // The engine knows a message by its request id: one is given now if the client gave none.
            if (params["requestId"] as? String)?.isEmpty != false { params["requestId"] = UUID().uuidString }
            kind = .message
            summary = text
            conversation = id
        case "abort":
            guard let id = params["id"] as? Int else { return .failure(.notKept) }
            kind = .stop
            summary = "Stop what it is doing"
            conversation = id
        case "inbox.decide":
            guard params["id"] is String, let decision = params["decision"] as? String else { return .failure(.notKept) }
            kind = .answer
            summary = Self.words(approval: decision)
            if decision == "always" || decision == "rule" { widens = true }
        case "inbox.answer":
            guard params["id"] is String, let text = params["text"] as? String, !text.isEmpty else { return .failure(.notKept) }
            if let tooLong = TypedTextLimit.refusal(text, answer: true) { return .failure(.because(tooLong)) }
            kind = .answer
            summary = text
        case "needs.answer":
            guard params["id"] is String, let answer = params["answer"] as? [String: Any] else { return .failure(.notKept) }
            if let text = answer["text"] as? String, let tooLong = TypedTextLimit.refusal(text, answer: true) { return .failure(.because(tooLong)) }
            kind = .answer
            (summary, widens) = Self.words(answer: answer, widens: widens)
        default:
            return .failure(.notKept)
        }
        guard JSONSerialization.isValidJSONObject(params),
              let json = try? JSONSerialization.data(withJSONObject: params, options: [.sortedKeys]),
              let text = String(data: json, encoding: .utf8) else { return .failure(.notKept) }
        var item = OutboxItem(
            id: id ?? newID(), kind: kind, method: method, params: text, widens: widens, writtenAt: date, summary: summary,
            conversation: conversation, state: .waiting, tries: 0
        )
        // Written by the person, or sent again: their own act.
        item.askedAt = date
        return .success(item)
    }

    /// Why the Outbox did not take a request.
    enum Refusal: Error, Equatable {
        /// Not something that can wait for the Mac.
        case notKept
        /// Something that could, but not as it is: why, in the person's words.
        case because(String)
    }

    private static func words(approval decision: String) -> String {
        switch decision {
        case "once": "Allow once"
        case "always": "Always allow"
        case "rule": "Allow, with a rule"
        case "deny": "Deny"
        default: decision
        }
    }

    /// The answer in words, and whether it widens reach: allowing always or with a rule, allowing a reach request, or
    /// starting past a limit (4.2's rows that widen). An approval allowed once whose project switch widens is known only
    /// to the Mac, which takes it as one that widens, within the hour.
    private static func words(answer: [String: Any], widens: Bool) -> (String, Bool) {
        switch answer["kind"] as? String {
        case "approval":
            let decision = answer["decision"] as? String ?? ""
            return (words(approval: decision), widens || decision == "always" || decision == "rule")
        case "question":
            return (answer["text"] as? String ?? "", widens)
        case "decision":
            return (answer["choice"] as? String ?? answer["text"] as? String ?? "", widens)
        case "reach":
            let allow = answer["allow"] as? Bool == true
            return (allow ? "Allow" : "Deny", widens || allow)
        case "rule":
            return (answer["accept"] as? Bool == true ? "Add the rule" : "Don't add it", widens)
        case "limit":
            let start = answer["start"] as? Bool == true
            return (start ? "Start anyway" : "Wait", widens || start)
        default:
            return ("Answer", true)
        }
    }
}

// MARK: - How a state is kept

/// A state is kept in the shape Swift's own coding gave it before `notKnown` was a kind of its own (#1254, item 130):
/// `{"waiting":{}}`, `{"sending":{}}`, `{"inMailbox":{"_0":date}}`, `{"notSent":{"_0":why}}`. So a build put back to an
/// older one still reads the Outbox, which it would otherwise wipe as one it cannot read (`PhoneStore`). `notKnown` is
/// kept as `notSent` with its words, `unsaid`, and `"notKnown": true` beside them, which an older build passes over,
/// reading the item by those words as it did; `notSent` with `"notKnown": false`. Read back, that mark says which it is,
/// whatever the words; an item with no mark, kept before it, is `notKnown` by those words alone, as it was told apart.
/// `alreadyTaken` adds a mark to that same uncertain form: a build without it still does not claim success.
extension OutboxItem.State: Codable {
    private enum CaseKey: String, CodingKey {
        case waiting, sending, inMailbox, notSent
    }

    private enum Value: String, CodingKey {
        case _0, notKnown, alreadyTaken
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CaseKey.self)
        guard container.allKeys.count == 1, let kind = container.allKeys.first else {
            throw DecodingError.dataCorrupted(.init(codingPath: container.codingPath, debugDescription: "A state is one of its kinds."))
        }
        let value = try container.nestedContainer(keyedBy: Value.self, forKey: kind)
        switch kind {
        case .waiting:
            self = .waiting
        case .sending:
            self = .sending
        case .inMailbox:
            self = .inMailbox(try value.decode(Date.self, forKey: ._0))
        case .notSent:
            let why = try value.decode(String.self, forKey: ._0)
            let notKnown = try value.decodeIfPresent(Bool.self, forKey: .notKnown) ?? (why == OutboxItem.unsaid)
            let alreadyTaken = try value.decodeIfPresent(Bool.self, forKey: .alreadyTaken) ?? false
            self = alreadyTaken ? .alreadyTaken : notKnown ? .notKnown : .notSent(why)
        }
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CaseKey.self)
        switch self {
        case .waiting:
            _ = container.nestedContainer(keyedBy: Value.self, forKey: .waiting)
        case .sending:
            _ = container.nestedContainer(keyedBy: Value.self, forKey: .sending)
        case .inMailbox(let since):
            var value = container.nestedContainer(keyedBy: Value.self, forKey: .inMailbox)
            try value.encode(since, forKey: ._0)
        case .notSent(let why):
            var value = container.nestedContainer(keyedBy: Value.self, forKey: .notSent)
            try value.encode(why, forKey: ._0)
            try value.encode(false, forKey: .notKnown)
        case .notKnown, .alreadyTaken:
            var value = container.nestedContainer(keyedBy: Value.self, forKey: .notSent)
            try value.encode(OutboxItem.unsaid, forKey: ._0)
            try value.encode(true, forKey: .notKnown)
            if self == .alreadyTaken { try value.encode(true, forKey: .alreadyTaken) }
        }
    }
}
