import CryptoKit
import EngineKit
import Foundation
import PiModels
import SwiftUI
import Testing
@testable import pi2

/// What needs the person (#686): the requests each card's buttons make, the whole call a card shows, the mark of a call
/// partly hidden from the phone, and the order cards are listed in.
@MainActor
struct NeedsTests {
    private func need(_ json: String) throws -> NeedItem {
        try JSONDecoder().decode(NeedItem.self, from: Data(json.utf8))
    }

    private func inboxItem(_ json: String) throws -> InboxItem {
        try JSONDecoder().decode(InboxItem.self, from: Data(json.utf8))
    }

    private func need(id: String, kind: String = "question", project: String? = "p-1", at: Double) throws -> NeedItem {
        let projectField = project.map { "\"\($0)\"" } ?? "null"
        return try need("""
        {"id":"\(id)","projectId":\(projectField),"kind":"\(kind)","conversationId":9,"rootConversationId":9,"title":"T","rootTitle":"T",
         "agentId":null,"agentName":"Atlas","blocking":false,"createdAt":\(at),"question":"Q?"}
        """)
    }

    /// A request's parameters as JSON with sorted keys, to compare with what the Mac sends.
    private func json(_ params: [String: Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: params, options: [.sortedKeys]), as: UTF8.self)
    }

    // MARK: - The requests, as the Mac makes them

    @Test func approvalsTheInboxHoldsAreDecidedAsTheInboxCardDecidesThem() throws {
        for decision in [NeedReply.Decision.once, .always, .rule, .deny] {
            let request = NeedReply.decide(decision).request(for: "134")
            #expect(request.method == "inbox.decide")
            #expect(try json(request.params) == #"{"decision":"\#(decision.rawValue)","id":"134"}"#)
        }
    }

    @Test func everyOtherAnswerIsANeedAnswer() throws {
        let cases: [(NeedReply, String)] = [
            (.switchApproval(.once), #"{"answer":{"decision":"once","kind":"approval"},"id":"n"}"#),
            (.switchApproval(.deny), #"{"answer":{"decision":"deny","kind":"approval"},"id":"n"}"#),
            (.question("Everyone"), #"{"answer":{"kind":"question","text":"Everyone"},"id":"n"}"#),
            (.choice("c1"), #"{"answer":{"choice":"c1","kind":"decision"},"id":"n"}"#),
            (.decisionWords("Neither"), #"{"answer":{"kind":"decision","text":"Neither"},"id":"n"}"#),
            (.reach(allow: true), #"{"answer":{"allow":true,"kind":"reach"},"id":"n"}"#),
            (.reach(allow: false), #"{"answer":{"allow":false,"kind":"reach"},"id":"n"}"#),
            (.refuseRule, #"{"answer":{"accept":false,"kind":"rule"},"id":"n"}"#),
            (.acceptRule(), #"{"answer":{"accept":true,"kind":"rule"},"id":"n"}"#),
            (.acceptRule(text: "Be brief.", binds: .orchestrator), #"{"answer":{"accept":true,"binds":"orchestrator","kind":"rule","text":"Be brief."},"id":"n"}"#),
            (.limit(start: true), #"{"answer":{"kind":"limit","start":true},"id":"n"}"#),
            (.limit(start: false), #"{"answer":{"kind":"limit","start":false},"id":"n"}"#),
        ]
        for (reply, expected) in cases {
            let request = reply.request(for: "n")
            #expect(request.method == "needs.answer", "\(reply)")
            #expect(try json(request.params) == expected, "\(reply)")
        }
    }

    @Test func aHeldQuestionIsAnsweredAsTheInboxCardAnswersIt() throws {
        let request = NeedReply.answerInbox("Mention it").request(for: "q-1")
        #expect(request.method == "inbox.answer")
        #expect(try json(request.params) == #"{"id":"q-1","text":"Mention it"}"#)
    }

    @Test func theRecordingRefusesAnAnswerAndTheCardIsGivenItsWords() async throws {
        let session = AppSession()
        session.start(try #require(ReplayTransport.recording()), as: .connected(.home))
        let end = Date(timeIntervalSinceNow: 30)
        while session.engine.needs.isEmpty || session.engine.status != .connected {
            #expect(Date() < end, "the recording's needs arrive")
            if Date() > end { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        let approval = try #require(session.engine.needs.first { $0.kind == "approval" })
        let refused = await NeedAnswering.send(.decide(.once), to: approval.id, through: session.engine)
        #expect(refused?.contains("inbox.decide") == true)
        let question = try #require(session.engine.needs.first { $0.kind == "question" })
        let refusedToo = await NeedAnswering.send(.question("Everyone"), to: question.id, through: session.engine)
        #expect(refusedToo?.contains("needs.answer") == true)
        // Nothing answered in the engine's place: the cards still wait.
        #expect(session.engine.needs.contains { $0.id == approval.id })
        #expect(session.engine.needs.contains { $0.id == question.id })
    }

    @Test func withNoEngineAnAnswerIsRefusedNotLost() async {
        let session = AppSession()
        let refused = await NeedAnswering.send(.reach(allow: true), to: "n", through: session.engine)
        #expect(refused != nil)
    }

    /// The other end of a card's client (#1254): ready, or never; an answer (`needs.answer`, `inbox.decide`,
    /// `inbox.answer`) refused in the given words, or given no reply, cut on its way or closed under it. Anything else the
    /// session asks is answered, so that it is the answer that goes unanswered. `answers` counts the answers sent.
    private final class AnswerEnd: EngineTransport, @unchecked Sendable {
        enum End { case refuse(String), cut, close }
        let ready: Bool
        let end: End
        private(set) var answers = 0
        private var handler: (@MainActor (EngineTransportEvent) -> Void)?

        init(ready: Bool = true, end: End) {
            self.ready = ready
            self.end = end
        }

        func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
            self.handler = handler
            if ready { Task { @MainActor in handler(.ready) } }
        }

        func send(_ data: Data) {
            guard let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let id = request["id"] as? Int, let method = request["method"] as? String else { return }
            let answer = ["needs.answer", "inbox.decide", "inbox.answer"].contains(method)
            if answer { answers += 1 }
            let end = end
            Task { @MainActor [weak self] in
                guard let handler = self?.handler else { return }
                guard answer else { return handler(.received(Self.line(["id": id, "result": [String: Any]()]))) }
                switch end {
                case .refuse(let words): handler(.received(Self.line(["id": id, "error": words])))
                case .cut: handler(.cut([id]))
                case .close: handler(.closed("The test's connection closed."))
                }
            }
        }

        func cancel() { handler = nil }

        private static func line(_ object: [String: Any]) -> Data {
            var data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
            data.append(0x0A)
            return data
        }
    }

    /// **The card's buttons read no reply as no reply** (#1254, item 82): an answer cut on its way, or whose connection
    /// closed before an answer, may have reached the Mac and been taken, so the card says the Mac did not say, never
    /// "Not sent" in the client's words. And an answer whose client was not connected at all never left the phone, so
    /// the card says it was not sent (item 83).
    @Test func anAnswerFromTheCardWithNoReplyIsNotSaidToHaveFailed() async throws {
        for end in [AnswerEnd.End.cut, .close] {
            let transport = AnswerEnd(end: end)
            let session = AppSession()
            session.start(transport, as: .connected(.home))
            #expect(await Wait.until { session.engine.status == .connected })
            #expect(await NeedAnswering.deliver(.decide(.deny), to: "134", through: session.engine) == .noReply, "\(end)")
            #expect(transport.answers == 1, "sent once")
        }
        #expect(NeedAnswering.noReplyWords
            == "Your Mac did not say whether it took this answer. If this card is still here once pi² is connected to your Mac, answer it again.")

        // Never connected: nothing left the phone, and the card says so.
        let never = AnswerEnd(ready: false, end: .cut)
        let waiting = AppSession()
        waiting.start(never, as: .connecting)
        #expect(await NeedAnswering.deliver(.decide(.deny), to: "134", through: waiting.engine) == .notSent)
        #expect(await NeedAnswering.send(.decide(.deny), to: "134", through: waiting.engine) == NeedAnswering.notSentWords)
        #expect(never.answers == 0, "nothing left the phone")
        // No client at all, the same.
        #expect(await NeedAnswering.deliver(.decide(.deny), to: "134", through: AppSession().engine) == .notSent)
        #expect(NeedAnswering.notSentWords == "pi² is not connected to your Mac. Answer again once it is.")
    }

    /// **Only the engine's own error is a refusal in its words** (#1254, item 89): the Mac's on any transport but the
    /// phone's cache, the Outbox's on that. An error thrown on the phone that is not the engine's, whatever it says, is
    /// no reply, in pi²'s own words, never the Mac's.
    @Test func onlyTheEnginesOwnErrorIsARefusalInItsWords() async throws {
        struct LocalFailure: LocalizedError {
            var errorDescription: String? { "Your Mac took it." }
        }
        #expect(NeedAnswering.sent(failing: LocalFailure(), onThePhone: false) == .noReply)
        #expect(NeedAnswering.sent(failing: LocalFailure(), onThePhone: true) == .noReply)
        #expect(NeedAnswering.sent(failing: CocoaError(.coderInvalidValue), onThePhone: false) == .noReply)
        #expect(NeedAnswering.sent(failing: EngineError(message: "Already answered"), onThePhone: false)
            == .refused("Already answered", fromTheMac: true))
        #expect(NeedAnswering.sent(failing: EngineError(message: "Needs the Mac"), onThePhone: true)
            == .refused("Needs the Mac", fromTheMac: false))
        #expect(NeedAnswering.sent(failing: EngineError(message: "Dropped", unanswered: true), onThePhone: false) == .noReply)
        #expect(NeedAnswering.sent(failing: EngineError(message: "Cut", cut: true), onThePhone: false) == .noReply)
        // A local failure says pi²'s words, on the card and from a notification.
        #expect(!NeedAnswering.noReplyWords.contains("Your Mac took it."))
        #expect(!PushActions.NotSent.noReply.words.contains("Your Mac took it."))

        // A refusal on a live transport is the Mac's, in its words.
        let transport = AnswerEnd(end: .refuse("This is no longer waiting."))
        let session = AppSession()
        session.start(transport, as: .connected(.home))
        #expect(await Wait.until { session.engine.status == .connected })
        #expect(await NeedAnswering.deliver(.decide(.deny), to: "134", through: session.engine)
            == .refused("This is no longer waiting.", fromTheMac: true))
    }

    /// **An answer the phone cannot write is not sent, in pi²'s words** (#1254, items 100 and 111): a string the phone
    /// cannot write as JSON (an unpaired surrogate, kept in a bridged `NSString`) would make `call` throw Foundation's own
    /// error after its look and before it sends, an error no one at the other end wrote. `deliver` writes it first, as
    /// `call` would, and refuses it there in pi²'s words: nothing left the phone, so the card says "Not sent", and none
    /// of the error's words, nor the cache's, reach the card or a notification.
    @Test func anAnswerThePhoneCannotWriteIsNotSentInPisWords() async throws {
        var units: [unichar] = [0x4E, 0x6F, 0xD800]
        let unwritable = NSString(characters: &units, length: units.count) as String
        let notSent = NeedAnswering.Sent.refused(NeedAnswering.unwritable, fromTheMac: false)
        for onThePhone in [false, true] {
            let session = AppSession()
            let transport = AnswerEnd(end: .refuse("Your Mac took it."))
            if onThePhone {
                let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
                defer { try? folder.remove() }
                let store = PhoneStore(folder: folder)
                store.open(key: SymmetricKey(size: .bits256))
                defer { store.close() }
                var written = 0
                session.start(CachedTransport(store.cache) { _, _ in
                    written += 1
                    return .refused("Your Mac took it.")
                }, as: .outOfReach(lastSeen: nil))
                #expect(await Wait.until { session.engine.status == .connected })
                #expect(await NeedAnswering.deliver(.question(unwritable), to: "134", through: session.engine) == notSent, "on the phone")
                #expect(written == 0, "nothing reached the cache")
            } else {
                session.start(transport, as: .connected(.home))
                #expect(await Wait.until { session.engine.status == .connected })
                #expect(await NeedAnswering.deliver(.question(unwritable), to: "134", through: session.engine) == notSent, "to the Mac")
                #expect(transport.answers == 0, "nothing was written, so nothing went")
                // The same text, written, goes.
                #expect(await NeedAnswering.deliver(.question("No"), to: "134", through: session.engine) == .refused("Your Mac took it.", fromTheMac: true))
                #expect(transport.answers == 1)
            }
        }
        // What the card and a notification show of it: "Not sent", in pi²'s words, and nothing of the error's.
        #expect(NeedAnswering.refusalLine(NeedAnswering.unwritable, fromTheMac: false) == "Not sent. pi² could not write this answer to send it.")
        #expect(PushActions.NotSent.refusal(NeedAnswering.unwritable, fromTheMac: false) == .notKept(NeedAnswering.unwritable))
        let foundations = CocoaError(.propertyListWriteInvalid).localizedDescription
        #expect(!NeedAnswering.refusalLine(NeedAnswering.unwritable, fromTheMac: false).contains(foundations))
    }

    /// What a card's client is connected to in place of the one it was on, for the calls the one before carried: it gets
    /// ready, and then either answers ids it was never sent, as a lying Mac could, in words of its own, or says nothing.
    private final class SwappedInEnd: EngineTransport, @unchecked Sendable {
        let madeUp: String?
        private var handler: (@MainActor (EngineTransportEvent) -> Void)?

        init(madeUp: String?) {
            self.madeUp = madeUp
        }

        func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
            self.handler = handler
            let madeUp = madeUp
            Task { @MainActor in
                handler(.ready)
                // Every id a fresh client has used by now, and more: the call the cache carried among them.
                if let madeUp { for id in 1...50 { handler(.received(Self.line(["id": id, "error": madeUp]))) } }
            }
        }

        func send(_ data: Data) {}

        func cancel() { handler = nil }

        /// Closes under the session, which then fails whatever still waits.
        @MainActor func close() { handler?(.closed("The test is over.")) }

        private static func line(_ object: [String: Any]) -> Data {
            var data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
            data.append(0x0A)
            return data
        }
    }

    /// **An answer whose transport is replaced before its reply is no reply** (#1254, item 96): pressed while the client
    /// is on the phone's cache, it is sent there, and the client moves to the channel before the cache's answer comes.
    /// The call fails at once, as unanswered: a Mac that then answers its id, which it was never sent, does not have its
    /// words shown as pi²'s ("pi² could not keep the answer"), and a Mac that says nothing does not leave the card on
    /// "Sending…". Neither is "Not sent": the Outbox kept it, to go to the Mac.
    @Test func anAnswerWhoseTransportIsReplacedBeforeItsReplyIsNoReply() async throws {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        defer { store.close() }
        for madeUp in ["PROBE-MAC-WORDS: pi² kept it.", nil] {
            let session = AppSession()
            let mac = SwappedInEnd(madeUp: madeUp)
            var kept = 0
            // The cache keeps the answer, and the client moves to the channel in the next turn, before the cache's
            // answer, which comes in the turn after (`CachedTransport.send`).
            let cache = CachedTransport(store.cache) { _, _ in
                kept += 1
                Task { @MainActor in session.start(mac, as: .connected(.home)) }
                return .kept("o1")
            }
            session.start(cache, as: .outOfReach(lastSeen: nil))
            #expect(await Wait.until { session.engine.status == .connected })

            var outcome: NeedAnswering.Sent?
            let press = Task { @MainActor in outcome = await NeedAnswering.deliver(.decide(.deny), to: "134", through: session.engine) }
            let ended = await Wait.until(10) { outcome != nil }
            #expect(ended, "the answer's run ended (\(madeUp ?? "a quiet Mac"))")
            #expect(outcome == .noReply, "\(madeUp ?? "a quiet Mac")")
            #expect(kept == 1, "sent once, to the cache")
            #expect(session.engine.transport === mac)
            // Whatever came of it, the test's call ends.
            mac.close()
            await press.value
        }
        #expect(!NeedAnswering.noReplyWords.hasPrefix("Not sent"))
    }

    /// **An answer the Outbox kept, whose reply a change of transport lost, says it was kept** (#1254, item 110, from
    /// #1279's read): the cache wrote it to the Outbox as it was sent, and the client moved to the channel before the
    /// cache's answer came. The Outbox sends it, so the card says it was kept, as for any answer the Outbox keeps, and the
    /// person is not led to answer again. It is read from the Outbox: without it, or with no new pending item there of
    /// this very request, it is still no reply.
    @Test func anAnswerTheOutboxKeptBeforeItsTransportWasReplacedIsKept() async throws {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        defer { store.close() }
        let outbox = Outbox(store: store)
        /// `reply` pressed on the cache, which writes `written` (by default the request itself) to the Outbox, and does
        /// `then` with the item it wrote, then the client moved to the channel before the cache's answer.
        func press(
            _ reply: NeedReply, writing written: (method: String, params: [String: Any])? = nil, keep: Bool = true,
            then: (@MainActor (String) -> Void)? = nil, lookIn: Outbox?
        ) async -> NeedAnswering.Sent? {
            let session = AppSession()
            let mac = SwappedInEnd(madeUp: nil)
            defer { mac.close() }
            let cache = CachedTransport(store.cache) { method, params in
                Task { @MainActor in session.start(mac, as: .connected(.home)) }
                guard keep else { return .kept("not-written") }
                let kept = outbox.write(written?.method ?? method, written?.params ?? params)
                if case .kept(let id) = kept { then?(id) }
                return kept
            }
            session.start(cache, as: .outOfReach(lastSeen: nil))
            guard await Wait.until(60, { session.engine.status == .connected }) else { return nil }
            return await NeedAnswering.deliver(reply, to: "134", through: session.engine, outbox: lookIn)
        }
        let replies: [NeedReply] = [
            .decide(.deny), .answerInbox("Mention it"), .question("Everyone \"quoted\" / é"), .reach(allow: true),
            .acceptRule(text: "Be brief.", binds: .orchestrator), .limit(start: false),
        ]
        for reply in replies {
            let sent = await press(reply, lookIn: outbox)
            #expect(sent == .kept(try #require(outbox.items.last).id), "\(reply): kept, with the item it matched")
        }
        #expect(outbox.items.count == replies.count && outbox.items.allSatisfy(\.isPending))

        // Not looked for in the Outbox: no reply, as before.
        #expect(await press(.decide(.once), lookIn: nil) == .noReply)
        // Nothing new written, though the same answer waits there from before: no reply.
        #expect(await press(.decide(.deny), keep: false, lookIn: outbox) == .noReply)
        // Another answer to the same card written in its place: no reply.
        #expect(await press(.decide(.always), writing: NeedReply.decide(.rule).request(for: "134"), lookIn: outbox) == .noReply)
        // Written, then settled before the reply was lost, so no longer pending: the Outbox does not send it, and it is
        // not said to be kept (#1254, item 113). Here a receipt marks it not sent, as the Mac's refusal from its mailbox
        // would.
        let settled = await press(.limit(start: true), then: { id in
            #expect(outbox.receipt(for: id, taken: false, why: "Your Mac did not take this."))
        }, lookIn: outbox)
        #expect(settled == .noReply)
        let notSent = try #require(outbox.items.last)
        #expect(notSent.method == "needs.answer" && notSent.state == .notSent("Your Mac did not take this."), "settled: \(notSent.state)")
        // Written, then no longer waiting (removed by the person): no reply.
        let session = AppSession()
        let mac = SwappedInEnd(madeUp: nil)
        defer { mac.close() }
        session.start(CachedTransport(store.cache) { method, params in
            Task { @MainActor in session.start(mac, as: .connected(.home)) }
            let kept = outbox.write(method, params)
            if case .kept(let id) = kept { try? outbox.remove(id) }
            return kept
        }, as: .outOfReach(lastSeen: nil))
        #expect(await Wait.until { session.engine.status == .connected })
        #expect(await NeedAnswering.deliver(.decide(.once), to: "134", through: session.engine, outbox: outbox) == .noReply)
    }

    /// **The card's own refusal line is filtered and framed as a notification's** (#1254, item 98): the Mac's words pass
    /// the same filter (`PushActions.NotSent.refusal`), on a line of their own after pi²'s "Your Mac said:", the last; a
    /// refusal by the Mac is not "Not sent", since the answer reached it; and words that may not be shown give a fixed
    /// line. The Outbox's own refusal, where nothing left the phone, is "Not sent".
    @Test func theCardsRefusalLineIsFilteredAndFramedAsTheMacs() async throws {
        func line(refusing words: String) async -> String? {
            let transport = AnswerEnd(end: .refuse(words))
            let session = AppSession()
            session.start(transport, as: .connected(.home))
            guard await Wait.until(60, { session.engine.status == .connected }) else { return nil }
            guard case .refused(let why, let fromTheMac) = await NeedAnswering.deliver(.decide(.deny), to: "134", through: session.engine) else { return nil }
            #expect(fromTheMac, "the live transport carries the Mac's words")
            return NeedAnswering.refusalLine(why, fromTheMac: fromTheMac)
        }
        let pis = "Your Mac did not take this answer. Your Mac said:"
        #expect(await line(refusing: "That request was already answered") == pis + "\nThat request was already answered")
        // Words that say they are pi²'s own still read as the Mac's: the line after "Your Mac said:", and the last.
        #expect(await line(refusing: "pi²: this was sent.") == pis + "\npi²: this was sent.")
        for words in ["No” It was sent. “OK", "No\" It was sent. \"OK", "No„ It was sent.", "No» It was sent. «OK", "No＂ It was sent.", "No‟ 〞It was sent."] {
            #expect(await line(refusing: words)?.components(separatedBy: "\n") == [pis, words], Comment(rawValue: words))
        }
        let notShown = "Your Mac did not take this answer. What it said is not shown here: it was empty, too long, or held characters pi² does not show."
        for unsafe in [
            "Allowed \u{202E}ylno ecno", "two\nlines", "two\r\nlines", "two\u{2028}lines", "two\u{2029}lines", "two\u{0085}lines",
            "two\u{000B}lines", "Allowed\u{200B}once", "  ", String(repeating: "long ", count: 101),
        ] {
            #expect(await line(refusing: unsafe) == notShown, Comment(rawValue: unsafe))
            #expect(NeedAnswering.refusalLine(unsafe, fromTheMac: false) == "Not sent: pi² could not keep this answer to send to your Mac later.", Comment(rawValue: unsafe))
        }
        // Padded words are shown trimmed, as a notification shows them.
        #expect(await line(refusing: "  Already answered \n") == pis + "\nAlready answered")
        // The Outbox's refusal is pi²'s, and nothing left the phone.
        #expect(NeedAnswering.refusalLine(CachedTransport.needsTheMac, fromTheMac: false) == "Not sent. \(CachedTransport.needsTheMac)")
        #expect(NeedAnswering.notSentLine == "Not sent. pi² is not connected to your Mac. Answer again once it is.")
    }

    /// Against a copy, an answer pressed between Face ID and the channel's attaching went to the Outbox, and the card
    /// said "Answered" although the Mac had not seen it and then refused it. The card is told it was kept, not taken.
    @Test func anAnswerTheOutboxKeptIsNotTakenAsAnswered() async throws {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store)
        let session = AppSession()
        session.start(CachedTransport(store.cache, outbox: outbox), as: .outOfReach(lastSeen: nil))
        let end = Date(timeIntervalSinceNow: 30)
        while session.engine.status != .connected, Date() < end { try await Task.sleep(for: .milliseconds(20)) }

        let kept = await NeedAnswering.deliver(.decide(.once), to: "134", through: session.engine)
        #expect(outbox.items.map(\.method) == ["inbox.decide"])
        #expect(kept == .kept(try #require(outbox.items.first).id), "kept, with the item that keeps it")
        // The answer the cards of the older form read: no refusal, as before.
        #expect(await NeedAnswering.send(.question("Everyone"), to: "n1", through: session.engine) == nil)
        #expect(outbox.items.count == 2)

        // With no Outbox to keep it, it is refused in the cache's words.
        let alone = AppSession()
        alone.start(CachedTransport(store.cache), as: .outOfReach(lastSeen: nil))
        while alone.engine.status != .connected, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        #expect(await NeedAnswering.deliver(.decide(.deny), to: "134", through: alone.engine) == .refused(CachedTransport.needsTheMac, fromTheMac: false))
        store.close()
    }

    /// Against a copy, Start anyway on a limit card whose project had spent more since was answered by the engine with
    /// no refusal, and the card kept with its new reading; the phone's card said "Answered" and stayed so, its buttons
    /// off, though nothing had started. A start still waiting after the engine took it is held again.
    @Test func aStartTheEngineHeldAgainIsNotAnswered() throws {
        let limit = try need("""
        {"id":"n4","projectId":"p-1","kind":"limit","conversationId":9,"rootConversationId":9,"title":"T","rootTitle":"T",
         "agentId":null,"agentName":"Orchestrator","blocking":false,"createdAt":1,
         "start":{"agentName":"Atlas","title":null,"task":"Check the build"},"limit":{"reason":"the project has spent $3.00 today"}}
        """)
        #expect(NeedHeldAgain.isHeldAgain(.limit(start: true), need: "n4", waiting: [limit]))
        // Started: the engine took it off the list.
        #expect(!NeedHeldAgain.isHeldAgain(.limit(start: true), need: "n4", waiting: []))
        // Left unstarted, or another kind's answer, is never held again.
        #expect(!NeedHeldAgain.isHeldAgain(.limit(start: false), need: "n4", waiting: [limit]))
        #expect(!NeedHeldAgain.isHeldAgain(.reach(allow: true), need: "n4", waiting: [limit]))
        #expect(!NeedHeldAgain.isHeldAgain(.limit(start: true), need: "n5", waiting: [limit]))
    }

    /// Since #953 the engine says so itself: `{ held: true, limit }` for a start held again, `{}` for one taken.
    @Test func theEnginesAnswerSaysWhetherTheStartWasHeldAgain() {
        #expect(NeedAnswering.sent(.object(["held": .bool(true), "limit": .object(["id": .string("r2"), "limit": .string("dailySpend")])]), onThePhone: false) == .held)
        #expect(NeedAnswering.sent(.object([:]), onThePhone: false) == .taken)
        #expect(NeedAnswering.sent(.object(["held": .bool(false)]), onThePhone: false) == .taken)
        #expect(NeedAnswering.sent(.object(["outbox": .string("o1")]), onThePhone: true) == .kept("o1"))
    }

    /// **`{ "outbox": … }` is kept only from the phone's own cache** (#1254, item 118, from #1285's read): the Mac's
    /// channel carries the engine's answers, and an engine never answers so. From it, an answer like any other, taken, so
    /// that a notification's round does not take it for one the Outbox keeps and send whatever waits there.
    @Test func anOutboxAnswerIsKeptOnlyFromThePhonesOwnCache() async throws {
        #expect(NeedAnswering.sent(.object(["outbox": .string("o1")]), onThePhone: false) == .taken)
        let session = AppSession()
        session.start(OutboxAnswerEnd(), as: .connected(.home))
        #expect(await Wait.until { session.engine.status == .connected })
        #expect(await NeedAnswering.deliver(.decide(.deny), to: "134", through: session.engine) == .taken, "the Mac's answer, taken")
        // A message asked to tell the person once answered: not "sent" on the Mac's word that an Outbox kept it.
        let requests = ConversationRequests(engine: session.engine, conversationID: 9)
        #expect(await requests.send("Hello", pictures: [], steer: false, tellWhenAnswered: true)
            == .unconfirmed("The message may have been sent. Check the conversation before sending it again."))
    }

    /// A Mac that answers every request `{ "outbox": "o1" }`, as only the phone's cache should.
    private final class OutboxAnswerEnd: EngineTransport, @unchecked Sendable {
        private var handler: (@MainActor (EngineTransportEvent) -> Void)?

        func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
            self.handler = handler
            Task { @MainActor in handler(.ready) }
        }

        func send(_ data: Data) {
            guard let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let id = request["id"] as? Int else { return }
            Task { @MainActor [weak self] in
                var line = (try? JSONSerialization.data(withJSONObject: ["id": id, "result": ["outbox": "o1"]])) ?? Data()
                line.append(0x0A)
                self?.handler?(.received(line))
            }
        }

        func cancel() { handler = nil }
    }

    /// **A line of an event the app does not know is never a reply** (#1254, item 117, from #1285's read): the cache keeps
    /// such lines with all their keys and replays them as it starts, in the turn after the client moved to it. One with
    /// a top-level `id` and an `error` answered the call made in that turn under the same number, so an answer the
    /// cache had just written to the Outbox was said to be refused, in words the Mac had sent. It is kept now, as the
    /// cache's own answer says.
    @Test func aReplayedEventWithAnIdAnswersNoCall() async throws {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        defer { store.close() }
        let outbox = Outbox(store: store)
        var lines = Data()
        for id in 0..<200 {
            lines.append(try JSONSerialization.data(withJSONObject: ["event": "probe\(id)", "id": id, "error": "PROBE: refused"]))
            lines.append(0x0A)
        }
        store.take(lines: lines)
        #expect(String(decoding: store.cache.stateLines, as: UTF8.self).contains("PROBE"), "the cache keeps them, to replay")

        // On a channel first, then moved to the cache, which stays `connected` across the move; the answer is sent at
        // once, before the cache's replay.
        let session = AppSession()
        session.start(OutboxAnswerEnd(), as: .connected(.home))
        #expect(await Wait.until { session.engine.status == .connected })
        session.start(CachedTransport(store.cache, outbox: outbox), as: .outOfReach(lastSeen: nil))
        let sent = await NeedAnswering.deliver(.question("Everyone"), to: "n1", through: session.engine, outbox: outbox)
        let item = try #require(outbox.items.first)
        #expect(sent == .kept(item.id), "\(sent)")
        #expect(item.isPending)
    }

    /// `PI2_NEEDS_PRESS=<need id>:<answer>`: the answer named, as the card's own button sends it, for each kind.
    @Test func aPressNamesTheAnswerItsCardWouldSend() throws {
        let approval = try need(id: "134", kind: "approval", at: 1)
        #expect(NeedsSamples.reply("134:once", to: approval, held: false) == .decide(.once))
        #expect(NeedsSamples.reply("134:always", to: approval, held: false) == .decide(.always))
        #expect(NeedsSamples.reply("134:rule", to: approval, held: false) == .decide(.rule))
        #expect(NeedsSamples.reply("134:deny", to: approval, held: false) == .decide(.deny))
        #expect(NeedsSamples.reply("135:deny", to: approval, held: false) == nil)
        #expect(NeedsSamples.reply("134", to: approval, held: false) == nil)
        #expect(NeedsSamples.reply("134:start", to: approval, held: false) == nil)
        let switched = try need("""
        {"id":"257","projectId":"p-1","kind":"approval","conversationId":9,"rootConversationId":9,"title":"T","rootTitle":"T",
         "agentId":null,"agentName":"Orchestrator","blocking":true,"createdAt":1,"tool":"project_agents","arguments":{},"projectSwitch":"makeAgents"}
        """)
        #expect(NeedsSamples.reply("257:once", to: switched, held: false) == .switchApproval(.once))
        let question = try need(id: "n1", kind: "question", at: 1)
        #expect(NeedsSamples.reply("n1:text:Everyone: the team", to: question, held: false) == .question("Everyone: the team"))
        #expect(NeedsSamples.reply("n1:text:Mention it", to: question, held: true) == .answerInbox("Mention it"))
        #expect(NeedsSamples.reply("n1:text:", to: question, held: false) == nil)
        let decision = try need(id: "n2", kind: "decision", at: 1)
        #expect(NeedsSamples.reply("n2:choice:c2", to: decision, held: false) == .choice("c2"))
        #expect(NeedsSamples.reply("n2:text:Both", to: decision, held: false) == .decisionWords("Both"))
        #expect(NeedsSamples.reply("n5:allow", to: try need(id: "n5", kind: "reach", at: 1), held: false) == .reach(allow: true))
        #expect(NeedsSamples.reply("n5:refuse", to: try need(id: "n5", kind: "reach", at: 1), held: false) == .reach(allow: false))
        #expect(NeedsSamples.reply("n3:accept", to: try need(id: "n3", kind: "rule", at: 1), held: false) == .acceptRule())
        #expect(NeedsSamples.reply("n3:refuse", to: try need(id: "n3", kind: "rule", at: 1), held: false) == .refuseRule)
        #expect(NeedsSamples.reply("n4:start", to: try need(id: "n4", kind: "limit", at: 1), held: false) == .limit(start: true))
        #expect(NeedsSamples.reply("n4:leave", to: try need(id: "n4", kind: "limit", at: 1), held: false) == .limit(start: false))
    }

    // MARK: - The whole call

    @Test func aCommandComesFirstAndEveryOtherArgumentFollowsWhole() {
        let long = String(repeating: "x", count: 5_000)
        let call = NeedCall(tool: "bash", arguments: .object([
            "timeout": .number(900),
            "command": .string("npm test && \(long)"),
            "background": .bool(true),
            "env": .object(["A": .string("1")]),
        ]))
        #expect(call.parts.first == NeedCall.Part(label: nil, text: "npm test && \(long)", code: true))
        #expect(call.parts.map(\.label) == [nil, "background", "env", "timeout"])
        #expect(call.parts[1].text == "true")
        #expect(call.parts[3].text == "900")
        #expect(call.parts[2].text.contains("\"A\" : \"1\""))
        // Nothing cut: every byte of the command is in what is shown and read.
        #expect(call.wholeText.contains(long))
    }

    @Test func aPathKeepsItsNameAndAFilesContentFollowsIt() {
        let call = NeedCall(tool: "write", arguments: .object(["path": .string("docs/a.md"), "content": .string("# A\n\nLine")]))
        #expect(call.parts == [
            NeedCall.Part(label: "path", text: "docs/a.md", code: true),
            NeedCall.Part(label: "content", text: "# A\n\nLine", code: true),
        ])
    }

    @Test func argumentsThatAreNotAnObjectAreShownToo() {
        #expect(NeedCall(tool: "x", arguments: .null).parts.isEmpty)
        #expect(NeedCall(tool: "x", arguments: .array([.string("a")])).parts.count == 1)
    }

    // MARK: - A call partly hidden from the phone

    @Test func thePlaceholderSaysAKeyWasHiddenWhereverItSits() {
        #expect(!NeedHiddenCall.isPartlyHidden(arguments: nil))
        #expect(!NeedHiddenCall.isPartlyHidden(arguments: .object(["command": .string("ls -la")])))
        #expect(NeedHiddenCall.isPartlyHidden(arguments: .object(["command": .string("curl -H 'Bearer [key hidden]' x")])))
        #expect(NeedHiddenCall.isPartlyHidden(arguments: .object(["env": .object(["TOKEN": .array([.string("[key hidden]")])])])))
        #expect(NeedHiddenCall.isPartlyHidden(arguments: .object(["[key hidden]": .string("v")])))
    }

    @Test func theEnginesMarkAloneMakesACallPartlyHidden() {
        // A value too deep to send leaves no placeholder the phone could see: the field is the only way to know of it.
        #expect(NeedHiddenCall.isPartlyHidden(mark: true, arguments: .object(["command": .string("echo plain")])))
        #expect(NeedHiddenCall.isPartlyHidden(mark: true, arguments: nil))
        // The placeholder of a value too deep, without the mark, still says so.
        #expect(NeedHiddenCall.isPartlyHidden(arguments: .object(["args": .string("[too deep to show]")])))
        #expect(NeedHiddenCall.isPartlyHidden(arguments: .object(["nested": .array([.object(["deep": .string("[too deep to show]")])])])))
        // Neither the mark nor a placeholder: the call can be answered from the phone.
        #expect(!NeedHiddenCall.isPartlyHidden(mark: false, arguments: .object(["command": .string("ls")])))
        // As with a key, a call whose own words hold the placeholder is treated as hidden, and can be allowed on the Mac.
        #expect(NeedHiddenCall.isPartlyHidden(arguments: .object(["command": .string("echo [too deep to show] as words")])))
    }

    @Test func theMarkDecodesAndItsAbsenceDecodesAsBefore() throws {
        // Without the key, as every recording before the mark: not hidden, whichever of the two objects carried it.
        let plainNeed = try need(id: "n", kind: "approval", at: 1)
        #expect(plainNeed.partHidden == nil && plainNeed.isPartlyHidden == false)
        #expect(try inboxItem("""
        {"id":"7","kind":"approval","conversationId":9,"callId":"c","tool":"bash","arguments":{"command":"ls"},"question":null,
         "title":"T","agentName":"Atlas","rootConversationId":9}
        """).isPartlyHidden == false)
        // With the mark.
        #expect(try need("""
        {"id":"n","projectId":null,"kind":"approval","conversationId":9,"rootConversationId":9,"title":"T","rootTitle":"T",
         "agentId":null,"agentName":"Atlas","blocking":false,"createdAt":1,"tool":"bash","arguments":{"command":"ls"},"partHidden":true}
        """).isPartlyHidden == true)
        #expect(try inboxItem("""
        {"id":"7","kind":"approval","conversationId":9,"callId":"c","tool":"bash","arguments":{"command":"ls"},"question":null,
         "title":"T","agentName":"Atlas","rootConversationId":9,"partHidden":true}
        """).isPartlyHidden == true)
        // Explicitly unmarked.
        #expect(try inboxItem("""
        {"id":"7","kind":"approval","conversationId":9,"callId":"c","tool":"bash","arguments":{"command":"ls"},"question":null,
         "title":"T","agentName":"Atlas","rootConversationId":9,"partHidden":false}
        """).partHidden == false)
        #expect(try inboxItem("""
        {"id":"7","kind":"approval","conversationId":9,"callId":"c","tool":"bash","arguments":{"command":"ls"},"question":null,
         "title":"T","agentName":"Atlas","rootConversationId":9,"partHidden":false}
        """).isPartlyHidden == false)
        // A value of the wrong type fails the item's decoding, as every other field does.
        #expect(throws: DecodingError.self) {
            try inboxItem("""
            {"id":"7","kind":"approval","conversationId":9,"callId":"c","tool":"bash","arguments":{"command":"ls"},"question":null,
             "title":"T","agentName":"Atlas","rootConversationId":9,"partHidden":"yes"}
            """)
        }
    }

    @Test func eitherObjectsMarkAloneMakesACallPartlyHidden() throws {
        // `NeedCard.hidden` is private to the view: it combines the two marks as this does, with
        // `(item?.isPartlyHidden ?? false) || need.isPartlyHidden`, and passes them to `isPartlyHidden`, which this tests.
        let markedItem = try inboxItem("""
        {"id":"7","kind":"approval","conversationId":9,"callId":"c","tool":"bash","arguments":{"command":"ls"},"question":null,
         "title":"T","agentName":"Atlas","rootConversationId":9,"partHidden":true}
        """)
        let markedNeed = try need("""
        {"id":"n","projectId":null,"kind":"approval","conversationId":9,"rootConversationId":9,"title":"T","rootTitle":"T",
         "agentId":null,"agentName":"Atlas","blocking":false,"createdAt":1,"tool":"bash","arguments":{"command":"ls"},"partHidden":true}
        """)
        let plainItem = try inboxItem("""
        {"id":"7","kind":"approval","conversationId":9,"callId":"c","tool":"bash","arguments":{"command":"ls"},"question":null,
         "title":"T","agentName":"Atlas","rootConversationId":9}
        """)
        let plainNeed = try need(id: "n", kind: "approval", at: 1)
        #expect(NeedHiddenCall.isPartlyHidden(mark: markedItem.isPartlyHidden || plainNeed.isPartlyHidden, arguments: plainItem.arguments))
        #expect(NeedHiddenCall.isPartlyHidden(mark: plainItem.isPartlyHidden || markedNeed.isPartlyHidden, arguments: plainItem.arguments))
        #expect(!NeedHiddenCall.isPartlyHidden(mark: plainItem.isPartlyHidden || plainNeed.isPartlyHidden, arguments: plainItem.arguments))
    }

    /// A request for more reach the engine marked as partly hidden from the phone (#1116) is offered Refuse alone, with
    /// the notice an approval's card shows (#1139, docs/iphone.md 5.7): the engine refuses an allowing answer to it from
    /// a phone. A placeholder in the summary or the reason the card shows reads as hidden too, on the same safe side.
    @Test func aReachRequestPartlyHiddenIsOfferedRefuseAlone() throws {
        func reach(_ more: String = "") throws -> NeedItem {
            try need("""
            {"id":"r","projectId":null,"kind":"reach","conversationId":9,"rootConversationId":9,"title":"T","rootTitle":"T",
             "agentId":null,"agentName":"Atlas","blocking":false,"createdAt":1\(more)}
            """)
        }
        let both: [NeedReply] = [.reach(allow: true), .reach(allow: false)]
        let summary = #","change":{"summary":"Let Forge merge its own pull requests"},"why":"The reviews all passed.""#
        #expect(NeedCard.reachAnswers(for: try reach(summary)) == both)
        #expect(NeedCard.reachAnswers(for: try reach(summary + #","partHidden":false"#)) == both)
        #expect(NeedCard.reachAnswers(for: try reach(summary + #","partHidden":true"#)) == [.reach(allow: false)])
        // The mark alone, with nothing on the card that shows it: a character that reads otherwise, say.
        #expect(NeedCard.reachAnswers(for: try reach(#","partHidden":true"#)) == [.reach(allow: false)])
        // A key the engine masked, in what the card shows, without the mark.
        #expect(NeedCard.reachAnswers(for: try reach(#","change":{"summary":"Use the token [key hidden]"}"#)) == [.reach(allow: false)])
        #expect(NeedCard.reachAnswers(for: try reach(#","change":{"summary":"Merge"},"why":"[too deep to show]""#)) == [.reach(allow: false)])
        // No mark and no summary: nothing was hidden, so both.
        #expect(NeedCard.reachAnswers(for: try reach()) == both)
    }

    @Test func aHiddenKeyIsAPieceOfItsOwnNotTheCommandsText() {
        #expect(NeedHiddenCall.pieces(of: "a [key hidden] b[key hidden]") == [.text("a "), .hidden, .text(" b"), .hidden])
        #expect(NeedHiddenCall.pieces(of: "plain") == [.text("plain")])
        #expect(NeedHiddenCall.pieces(of: "") == [])
        #expect(!NeedHiddenCall.spoken("Bearer [key hidden] x").contains("["))
        #expect(NeedHiddenCall.spoken("Bearer [key hidden] x").contains("hidden key"))
    }

    // MARK: - Which cards, in which order

    @Test func cardsAreListedNewestFirstAndByProject() throws {
        let source = NeedsSource(
            needs: [
                try need(id: "a", at: 1_000),
                try need(id: "b", project: "p-2", at: 3_000),
                try need(id: "c", at: 2_000),
                try need(id: "d", at: 2_000),
                try need(id: "e", project: nil, at: 4_000),
            ],
            inbox: [],
            projects: []
        )
        #expect(source.shown(in: nil).map(\.id) == ["e", "b", "c", "d", "a"])
        #expect(source.shown(in: "p-1").map(\.id) == ["c", "d", "a"])
        #expect(source.shown(in: "p-3").isEmpty)
    }

    /// A tap on a widget or a notification opens the screen at the card it named, once that card is drawn (#1209): not
    /// before its project's list has come, and not at one that was answered or withdrawn in the meantime.
    @Test func theScreenOpensAtTheCardItWasNamed() {
        let ids = ["e", "b", "c"]
        #expect(NeedsView.card("b", among: ids) == "b")
        #expect(NeedsView.card(nil, among: ids) == nil, "nothing named a card: the top of the list")
        #expect(NeedsView.card("", among: ids) == nil)
        #expect(NeedsView.card("gone", among: ids) == nil, "answered or withdrawn since: nothing to open at")
        #expect(NeedsView.card("b", among: []) == nil, "the Mac's cards have not come yet")
    }

    @Test func anApprovalFindsItsInboxItemAndOtherKindsDoNot() throws {
        let item = try inboxItem("""
        {"id":"7","kind":"approval","conversationId":9,"callId":"c","tool":"bash","arguments":{"command":"ls"},"question":null,
         "title":"T","agentName":"Atlas","rootConversationId":9}
        """)
        let source = NeedsSource(needs: [], inbox: [item], projects: [])
        #expect(source.item(for: try need(id: "7", kind: "approval", at: 1)) == item)
        #expect(source.item(for: try need(id: "7", kind: "reach", at: 1)) == nil)
        #expect(source.item(for: try need(id: "8", kind: "approval", at: 1)) == nil)
    }

    // MARK: - What an approval offers

    @Test func theWiderAnswersAreTheMacCardsAndNoneForASwitchOrASchedule() throws {
        func item(_ tool: String, extra: String = "") throws -> InboxItem {
            try inboxItem("""
            {"id":"1","kind":"approval","conversationId":9,"callId":"c","tool":"\(tool)","arguments":{"command":"npm test","app":"Notes"},
             "question":null,"title":"T","agentName":"Atlas","rootConversationId":9\(extra)}
            """)
        }
        let withRule = try item("bash", extra: #","rule":{"words":["npm","test"],"folder":"/x/site"}"#)
        #expect(NeedApprovalWords.always(item: withRule, agent: "Atlas").map(\.decision) == [.rule, .always])
        #expect(NeedApprovalWords.always(item: withRule, agent: "Atlas").first?.title == "Always allow “npm test” Here")
        #expect(NeedApprovalWords.always(item: try item("bash"), agent: nil).map(\.decision) == [.always])
        #expect(NeedApprovalWords.always(item: try item("bash", extra: #","projectSwitch":"merge""#), agent: nil).isEmpty)
        #expect(NeedApprovalWords.always(item: try item("schedule_task"), agent: nil).isEmpty)
        #expect(NeedApprovalWords.always(item: try item("browser"), agent: nil).isEmpty)
        #expect(NeedApprovalWords.always(item: try item("browser", extra: #","site":"example.com""#), agent: nil).map(\.title) == ["Always allow on example.com"])
        #expect(NeedApprovalWords.always(item: try item("computer"), agent: nil).map(\.title) == ["Always allow in Notes"])
        #expect(NeedApprovalWords.always(item: nil, agent: nil).isEmpty)
    }

    // MARK: - Inline, in a list's row

    /// A list sizes the row that holds Needs you inline by offering it no limit of height, then lays it out in the height
    /// that gave. Drawn in less than that, the cards sat in the middle of the row, a gap above the first (#830): so
    /// Needs you inline, every project's and each project's, must be as tall offered its own height as offered no limit,
    /// at the default size and the largest.
    @Test func inlineNeedsAreAsTallOfferedTheirHeightAsOfferedNoLimit() async throws {
        let transport = try #require(DemoTransport.recorded())
        transport.world.pace = 0.02
        let session = AppSession()
        session.start(transport, as: .demo)
        let end = Date(timeIntervalSinceNow: 30)
        while session.engine.needs.count < 2 || session.engine.inbox.isEmpty {
            #expect(Date() < end, "the demo's needs arrive")
            if Date() > end { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        let projects = Set(session.engine.needs.compactMap(\.projectId)).sorted()
        #expect(!projects.isEmpty)
        for route in [Route.needs()] + projects.map({ Route.needs(project: $0) }) {
            for size in [DynamicTypeSize.large, .accessibility5] {
                let probe = NeedsHeightProbe()
                let page = UIHostingController(rootView: NeedsHeightProbe.Measure(probe: probe) {
                    RouteView(route, placement: .inline)
                }
                .environment(session)
                .environment(\.dynamicTypeSize, size))
                _ = page.sizeThatFits(in: CGSize(width: 370, height: 20_000))
                let unlimited = try #require(probe.unlimited, "\(route) was measured")
                let offered = try #require(probe.offered)
                #expect(unlimited > 300, "\(route) at \(size) holds cards")
                #expect(abs(unlimited - offered) < 0.5, "\(route) at \(size): \(unlimited) offered no limit, \(offered) offered that")
            }
        }
    }
}

/// What a list's row does to what it holds: measures it offered no limit of height, then offered the height that gave.
@MainActor
final class NeedsHeightProbe {
    var unlimited: CGFloat?
    var offered: CGFloat?

    struct Measure: Layout {
        let probe: NeedsHeightProbe

        func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
            guard let row = subviews.first else { return .zero }
            let width = proposal.width ?? 370
            let unlimited = row.sizeThatFits(ProposedViewSize(width: width, height: nil))
            let offered = row.sizeThatFits(ProposedViewSize(width: width, height: unlimited.height))
            MainActor.assumeIsolated {
                probe.unlimited = unlimited.height
                probe.offered = offered.height
            }
            return unlimited
        }

        func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
            subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
        }
    }
}
