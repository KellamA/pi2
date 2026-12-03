import CryptoKit
import EngineKit
import Foundation
import PiModels
import Testing
import TranscriptKit
import UIKit
import WebKit
@testable import pi2

/// What an agent presented, on the phone's conversation screen (#1213, piece 2): the page's two messages for it
/// (`presentedImage`, `openQuestion`) and what the phone checks before it acts on them, the pictures asked for one at a
/// time and checked before the page sees them, the page fed its presentations and its Mac's reach, and nothing else the
/// page posts reaching the Mac. Against a stand-in for the Mac that answers as docs/iphone.md 5.7 says the engine does.
@MainActor
struct PresentedTests {
    private func eventually(_ seconds: Double = 30, _ condition: () -> Bool) async throws -> Bool {
        let end = Date(timeIntervalSinceNow: seconds)
        while !condition() {
            if Date() > end { return false }
            try await Task.sleep(for: .milliseconds(20))
        }
        return true
    }

    /// As `ConversationTests`: a hang guard for WebKit's first start on a new simulator, never a wait.
    private static let patience: Double = 300

    private func ref(_ presentation: String, _ version: Int, _ item: Int) -> PresentedPictureRef {
        PresentedPictureRef(presentation: presentation, version: version, item: item)
    }

    // MARK: The page's messages

    /// `openQuestion` names a question by its need's id and nothing else; anything more, or a need that is not short
    /// printable text, is not that message. It leads to the check, never to an answer.
    @Test func openQuestionNamesANeedAndNothingElse() {
        #expect(TranscriptAction(message: ["type": "openQuestion", "need": "need-9"]) == .openQuestion(need: "need-9"))
        let refused: [[String: Any]] = [
            ["type": "openQuestion"],
            ["type": "openQuestion", "need": ""],
            ["type": "openQuestion", "need": 9],
            ["type": "openQuestion", "need": ["need-9"]],
            ["type": "openQuestion", "need": String(repeating: "n", count: 201)],
            ["type": "openQuestion", "need": "need\u{0}9"],
            ["type": "openQuestion", "need": "need\n9"],
            // A choice, or words, with it: the page never answers on the phone.
            ["type": "openQuestion", "need": "need-9", "choice": "c1"],
            ["type": "openQuestion", "need": "need-9", "text": "Use A"],
        ]
        for message in refused { #expect(TranscriptAction(message: message) == nil, "\(message)") }
        #expect(TranscriptAction(message: ["type": "openQuestion", "need": String(repeating: "n", count: 200)]) != nil)

        #expect(ConversationPagePolicy.response(to: .openQuestion(need: "need-9"), subChats: []) == .openQuestion("need-9"))
        #expect(ConversationPagePolicy.response(to: .presentedImage(presentation: "p1", version: 2, item: 0), subChats: []) == .fetchPresented(ref("p1", 2, 0)))
        // The page opens its own full screen; the Mac's window has no meaning here.
        #expect(ConversationPagePolicy.response(to: .expand(presentation: "p1", version: 2, item: 0), subChats: []) == .ignore)
        // What would answer from the page still only says where to answer.
        for action in [TranscriptAction.choose(need: "need-9", choice: "c1"), .answerPresented(need: "need-9", text: "A")] {
            guard case .notice = ConversationPagePolicy.response(to: action, subChats: []) else {
                Issue.record("\(action) is not answered with a notice")
                continue
            }
        }
    }

    // MARK: Pictures: what is asked for

    /// Only an item of the conversation's presentations as the Mac listed them, of a kind a phone is sent, is asked for:
    /// never another conversation's presentation, a version or an item the record lacks, an SVG, or a page not drawn.
    /// Every ask is answered, the refused ones with no picture, which the page shows as failed.
    @Test func aPictureIsAskedForOnlyAsTheMacListedIt() async throws {
        let seen = Seen()
        let picture = PresentedPicture(mimeType: "image/png", data: Fixture.png.base64EncodedString())
        let queue = PresentedPictureQueue(fetch: { ref in
            seen.fetched.append(ref)
            return picture
        }, deliver: { ref, answer in seen.delivered[ref] = answer })
        queue.take(.read(try Fixture.records()))

        let refusedRefs = [
            ref("p2", 1, 0), // conversation 30's presentation
            ref("p1", 3, 0), // no version 3
            ref("p1", 2, 1), // version 2 has one item
            ref("p1", 1, 5), // version 1 has five
            ref("p1", 1, 1), // an SVG
            ref("p1", 1, 3), // a page not drawn
        ]
        for ref in refusedRefs { queue.ask(ref) }
        let allowed = [ref("p1", 1, 0), ref("p1", 1, 2), ref("p1", 1, 4), ref("p1", 2, 0)]
        for ref in allowed { queue.ask(ref) }
        #expect(try await eventually { seen.delivered.count == refusedRefs.count + allowed.count })
        for ref in refusedRefs {
            #expect(seen.delivered[ref] == .some(nil), "\(ref) refused, as a failed picture")
        }
        #expect(Set(seen.fetched) == Set(allowed), "only the allowed are asked for")
        for ref in allowed { #expect(seen.delivered[ref] == .some(picture)) }
    }

    /// One `presented.picture` at a time: the next is asked for only once the one before has been answered, and one asked
    /// for again while it waits or is on its way is asked for once.
    @Test func picturesAreAskedForOneAtATime() async throws {
        let seen = Seen()
        let queue = PresentedPictureQueue(fetch: { ref in
            seen.running += 1
            seen.most = max(seen.most, seen.running)
            seen.fetched.append(ref)
            await withCheckedContinuation { seen.waiters.append($0) }
            seen.running -= 1
            return nil
        }, deliver: { ref, _ in seen.order.append(ref) })
        queue.take(.read(try Fixture.records()))
        let asked = [ref("p1", 1, 0), ref("p1", 1, 2), ref("p1", 2, 0)]
        for ref in asked { queue.ask(ref) }
        queue.ask(ref("p1", 1, 0))
        queue.ask(ref("p1", 2, 0))
        for answered in 0..<asked.count {
            #expect(try await eventually { seen.waiters.count == 1 })
            #expect(seen.fetched.count == answered + 1)
            seen.waiters.removeFirst().resume()
        }
        #expect(try await eventually { seen.order.count == asked.count })
        #expect(seen.most == 1)
        #expect(seen.fetched == asked)
        #expect(seen.order == asked)
    }

    /// Asked before the Mac's list has come, a picture waits for it, and is then checked against it; when the list
    /// could not be read, nothing can be checked, and every ask is refused.
    @Test func anAskWaitsForTheListAndIsRefusedWithoutOne() async throws {
        let seen = Seen()
        let queue = PresentedPictureQueue(fetch: { ref in
            seen.fetched.append(ref)
            return nil
        }, deliver: { ref, answer in seen.delivered[ref] = answer })
        queue.ask(ref("p1", 1, 0))
        queue.ask(ref("p2", 1, 0))
        try await Task.sleep(for: .milliseconds(200))
        #expect(seen.fetched.isEmpty && seen.delivered.isEmpty)
        queue.take(.read(try Fixture.records()))
        #expect(try await eventually { seen.delivered.count == 2 })
        #expect(seen.fetched == [ref("p1", 1, 0)])

        let unread = PresentedPictureQueue(fetch: { ref in
            seen.fetched.append(ref)
            return nil
        }, deliver: { ref, answer in seen.delivered[ref] = answer })
        unread.ask(ref("p1", 2, 0))
        unread.take(.unread)
        unread.ask(ref("p1", 1, 2))
        #expect(seen.delivered[ref("p1", 2, 0)] == .some(nil) && seen.delivered[ref("p1", 1, 2)] == .some(nil))
        #expect(seen.fetched == [ref("p1", 1, 0)], "nothing more asked for")
    }

    // MARK: Pictures: what is taken

    /// The answer reaches the page only as the contract gives it: a PNG or a JPEG, by its type and its first bytes, of
    /// at most 8 MB.
    @Test func theAnswerIsCheckedBeforeThePageSeesIt() {
        let png = Fixture.png.base64EncodedString()
        let jpeg = Fixture.jpeg.base64EncodedString()
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: png) == PresentedPicture(mimeType: "image/png", data: png))
        #expect(PresentedForPhone.picture(mimeType: "image/jpeg", data: jpeg) != nil)
        // Wrong-typed: the bytes of one type named as the other, or of neither.
        #expect(PresentedForPhone.picture(mimeType: "image/jpeg", data: png) == nil)
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: jpeg) == nil)
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: Data("<svg xmlns=\"http://www.w3.org/2000/svg\"/>".utf8).base64EncodedString()) == nil)
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: Data([0x89, 0x50, 0x4E, 0x47]).base64EncodedString()) == nil)
        // Types the contract never answers a phone with: an SVG above all, and the originals' GIF and WebP.
        for type in ["image/svg+xml", "image/gif", "image/webp", "text/html", "IMAGE/PNG", ""] {
            #expect(PresentedForPhone.picture(mimeType: type, data: png) == nil, "\(type)")
        }
        #expect(PresentedForPhone.picture(mimeType: nil, data: png) == nil)
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: nil) == nil)
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: "") == nil)
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: "not base64!") == nil)
        // Over-large: 8 MB passes, a byte more does not.
        var largest = Fixture.png
        largest.append(Data(count: PresentedForPhone.largestCopy - largest.count))
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: largest.base64EncodedString()) != nil)
        largest.append(0)
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: largest.base64EncodedString()) == nil)
        #expect(PresentedForPhone.picture(mimeType: "image/png", data: png + String(repeating: "A", count: PresentedForPhone.largestBase64)) == nil)
    }

    // MARK: Through the session, against a stand-in Mac

    /// The requests as the engine takes them, and the Mac's answers checked: a refusal, an over-large answer and a
    /// wrong-typed one all come to nothing, as the page's failed picture.
    @Test func presentedRequestsAreMadeAsTheContractSays() async throws {
        let mac = PresentingMac()
        let session = AppSession()
        session.start(mac, as: .connected(.home))
        #expect(try await eventually { session.engine.status == .connected })
        let requests = ConversationRequests(engine: session.engine, conversationID: 9)

        let listed = try await requests.presentedList()
        #expect(listed.map(\.id) == ["p1"])
        #expect(mac.params(of: "presented.list")?["id"] as? Int == 9)

        let png = Fixture.png.base64EncodedString()
        mac.picture = .success(["mimeType": "image/png", "data": png])
        #expect(await requests.presentedPicture(ref("p1", 2, 0)) == PresentedPicture(mimeType: "image/png", data: png))
        let params = try #require(mac.params(of: "presented.picture"))
        #expect(params["id"] as? Int == 9 && params["presentation"] as? String == "p1" && params["version"] as? Int == 2 && params["item"] as? Int == 0)
        #expect(Set(params.keys) == ["id", "presentation", "version", "item"])

        mac.picture = .failure("An SVG picture is shown on the Mac only: it is not sent to a phone. Look at it in pi² on the Mac.")
        #expect(await requests.presentedPicture(ref("p1", 1, 1)) == nil)
        mac.picture = .success(["mimeType": "image/jpeg", "data": png])
        #expect(await requests.presentedPicture(ref("p1", 2, 0)) == nil)
        mac.picture = .success(["mimeType": "image/svg+xml", "data": Data("<svg/>".utf8).base64EncodedString()])
        #expect(await requests.presentedPicture(ref("p1", 2, 0)) == nil)
        var large = Fixture.png
        large.append(Data(count: PresentedForPhone.largestCopy))
        mac.picture = .success(["mimeType": "image/png", "data": large.base64EncodedString()])
        #expect(await requests.presentedPicture(ref("p1", 2, 0)) == nil)
        #expect(mac.methods.filter { $0 == "presented.picture" }.count == 5, "each asked once: a refusal is not asked again")
    }

    /// The page's presentations: the Mac's list when the conversation opens, then each record as `conversation.presented`
    /// changes it, and only this conversation's. A list the Mac refuses leaves nothing to check asks against.
    @Test func thePresentationsAreTheListThenItsChanges() async throws {
        let mac = PresentingMac()
        let session = AppSession()
        session.start(mac, as: .connected(.home))
        #expect(try await eventually { session.engine.status == .connected })
        let requests = ConversationRequests(engine: session.engine, conversationID: 9)
        let presentations = ConversationPresentations()
        #expect(presentations.forAsks == .loading)
        let following = Task { await presentations.follow(9, list: { try await requests.presentedList() }, events: session.presentedEvents) }
        defer { following.cancel() }
        #expect(try await eventually { presentations.reading == .read })
        #expect(presentations.records.keys.sorted() == ["p1"])
        #expect(presentations.records["p1"]?.versions.count == 2)

        // A third version of p1, a record of another conversation, and a new p3 of this one.
        var changed = Fixture.p1
        changed["versions"] = (Fixture.p1["versions"] as? [[String: Any]] ?? []) + [Fixture.version(3, items: [Fixture.item("A")])]
        mac.event(["event": "conversation.presented", "id": 30, "record": ["id": "p4", "versions": [Fixture.version(1, items: [Fixture.item("A")])]]])
        mac.event(["event": "conversation.presented", "id": 9, "record": changed])
        mac.event(["event": "conversation.presented", "id": 9, "record": ["id": "p3", "versions": [Fixture.version(1, items: [Fixture.item("A")])]]])
        #expect(try await eventually { presentations.records.count == 2 && presentations.records["p1"]?.versions.count == 3 })
        #expect(presentations.records.keys.sorted() == ["p1", "p3"])
        guard case .read(let records) = presentations.forAsks else {
            Issue.record("the asks are not checked against the list")
            return
        }
        #expect(records == presentations.records)

        mac.refuseList = true
        let refused = ConversationPresentations()
        let other = Task { await refused.follow(9, list: { try await requests.presentedList() }, events: session.presentedEvents) }
        defer { other.cancel() }
        #expect(try await eventually { refused.reading == .refused })
        #expect(refused.forAsks == .unread)

        // Read again once the Mac is reached again: what the page asks meanwhile waits for that answer, rather than being
        // refused for the last one.
        other.cancel()
        let seen = Seen()
        let again = Task {
            await refused.follow(9, list: {
                await withCheckedContinuation { seen.waiters.append($0) }
                return [try Fixture.record(Fixture.p1)]
            }, events: session.presentedEvents)
        }
        defer { again.cancel() }
        #expect(try await eventually { seen.waiters.count == 1 })
        #expect(refused.forAsks == .loading)
        seen.waiters.removeFirst().resume()
        #expect(try await eventually { refused.reading == .read })
        #expect(refused.records.keys.sorted() == ["p1"])
    }

    /// The page is told its Mac can be reached only while it is connected to it, by any path, and the client with it.
    @Test func theMacsReachFollowsTheConnection() {
        #expect(PresentedReach.macReachable(.connected(.home), engineConnected: true))
        #expect(PresentedReach.macReachable(.connected(.relay, relayReachable: false), engineConnected: true))
        #expect(PresentedReach.macReachable(.demo, engineConnected: true))
        #expect(!PresentedReach.macReachable(.connected(.direct), engineConnected: false))
        #expect(!PresentedReach.macReachable(.outOfReach(lastSeen: nil), engineConnected: true), "the store's last state answers no picture")
        #expect(!PresentedReach.macReachable(.connecting, engineConnected: true))
        #expect(!PresentedReach.macReachable(.notPaired, engineConnected: false))
        // The demo answers no `presented.list` yet: it is not asked, and a picture asked for there is refused at once.
        #expect(PresentedReach.asksForTheList(.connected(.home)))
        #expect(!PresentedReach.asksForTheList(.demo))
        let demo = ConversationPresentations()
        demo.unread(9)
        #expect(demo.forAsks == .unread)
    }

    // MARK: The answer card

    private func need(_ id: String, kind: String = "decision", conversation: Int = 9, presentation: Int? = 9) throws -> NeedItem {
        var object: [String: Any] = ["id": id, "projectId": NSNull(), "kind": kind, "conversationId": conversation, "rootConversationId": conversation,
                                     "title": "Sign-in", "rootTitle": "Sign-in", "agentId": NSNull(), "agentName": "Forge", "blocking": false,
                                     "createdAt": 0, "question": "Which one?", "choices": [["id": "c1", "label": "Use A"]], "words": true]
        if let presentation { object["presentation"] = ["conversationId": presentation, "presentation": "p1", "version": 2] }
        return try JSONDecoder().decode(NeedItem.self, from: JSONSerialization.data(withJSONObject: object))
    }

    /// The answer card opens only for a `present` question the Mac's list has waiting in this conversation: not one of
    /// another conversation, one answered (gone from the list), one never there, a `needs_you` decision or an agent's
    /// question that is no presentation's.
    @Test func theAnswerCardOpensOnlyForAQuestionWaitingHere() throws {
        let needs = [
            try need("need-9"),
            try need("need-30", conversation: 30, presentation: 30),
            try need("plain-decision", presentation: nil),
            try need("asked", kind: "question"),
            // A chat's version asks under its own id; the presentation names the chat.
            try need("chat-version", conversation: 412, presentation: 9),
        ]
        #expect(ConversationQuestion.waiting("need-9", in: 9, needs: needs)?.id == "need-9")
        #expect(ConversationQuestion.waiting("chat-version", in: 9, needs: needs)?.id == "chat-version")
        for refused in ["need-30", "plain-decision", "asked", "answered-before", ""] {
            #expect(ConversationQuestion.waiting(refused, in: 9, needs: needs) == nil, "\(refused)")
        }
        #expect(ConversationQuestion.waiting("need-9", in: 30, needs: needs) == nil)
        #expect(ConversationQuestion.waiting("need-9", in: 9, needs: []) == nil, "answered: no longer in the list")
    }

    // MARK: The bridge

    /// Every message the page can post, through the bridge wired as the screen wires it: none reaches the Mac but the
    /// reads the policy allows, a presented picture among them only once it is checked; `openQuestion` asks the screen,
    /// and nothing goes to the Mac for it.
    @Test func noOtherPageMessageReachesTheMac() async throws {
        let folder = try #require(TranscriptPage.folder)
        let mac = PresentingMac()
        mac.picture = .success(["mimeType": "image/png", "data": Fixture.png.base64EncodedString()])
        let session = AppSession()
        session.start(mac, as: .connected(.home))
        #expect(try await eventually { session.engine.status == .connected })
        let requests = ConversationRequests(engine: session.engine, conversationID: 9)
        let seen = Seen()
        let waiting = [try need("need-9")]

        let bridge = ConversationPageBridge()
        bridge.fetchPicture = { entry, index in await requests.picture(entry: entry, index: index) }
        bridge.fetchPresented = { ref in await requests.presentedPicture(ref) }
        bridge.openQuestion = { need in
            seen.questions.append(need)
            return ConversationQuestion.waiting(need, in: 9, needs: waiting) != nil
        }
        let view = bridge.makeView(folder: folder)
        defer { view.close() }
        let items = try JSONDecoder().decode([Item].self, from: Data(#"[{"id":4,"kind":"user","text":"","images":1}]"#.utf8))
        bridge.show(ConversationPageContent(
            conversationID: 9, items: items, earlier: 0, state: nil,
            names: TranscriptFeed.Names(conversationId: 9, agentName: "Forge", mcp: [:], agents: [], apps: [:]),
            presented: try Fixture.records(), presentedAsks: .read(try Fixture.records()), macReachable: true
        ))
        // What the session asks by itself on connecting is not the page's.
        try await Task.sleep(for: .milliseconds(300))
        let before = mac.methods.count

        let messages: [[String: Any]] = [
            ["type": "decide", "inbox": "i1", "decision": "once"], ["type": "answer", "inbox": "i1", "text": "yes"],
            ["type": "answer", "need": "need-9", "text": "Use A"], ["type": "choose", "need": "need-9", "choice": "c1"],
            ["type": "answerNeed", "need": "n1", "answer": ["kind": "reach", "allow": true]], ["type": "undo", "change": 3],
            ["type": "fork", "entry": 4], ["type": "retry", "entry": 4], ["type": "edit", "entry": 4, "text": "x"],
            ["type": "version", "after": NSNull(), "index": 1], ["type": "save", "text": "x", "name": "a.txt"],
            ["type": "savePicture", "entry": 4, "index": 0], ["type": "openDocument", "entry": 4], ["type": "output", "id": "bg-3"],
            ["type": "expand", "presentation": "p1", "version": 2, "item": 0], ["type": "openChat", "id": 12],
            ["type": "copy", "text": "x"], ["type": "fileMenu"],
            ["type": "openQuestion", "need": "need-9"], ["type": "openQuestion", "need": "need-30"],
            ["type": "openQuestion", "need": "need-9", "choice": "c1"],
            // Refused by the checks: another conversation's presentation, an SVG, an item out of range.
            ["type": "presentedImage", "presentation": "p2", "version": 1, "item": 0],
            ["type": "presentedImage", "presentation": "p1", "version": 1, "item": 1],
            ["type": "presentedImage", "presentation": "p1", "version": 2, "item": 3],
            // The two that may be asked for.
            ["type": "image", "entry": 4, "index": 0],
            ["type": "presentedImage", "presentation": "p1", "version": 2, "item": 0],
        ]
        for message in messages { view.onMessage(message) }
        #expect(try await eventually { mac.methods.count >= before + 2 })
        try await Task.sleep(for: .milliseconds(500))
        let asked = mac.methods.dropFirst(before).filter { $0 != "conversations.shown" }
        #expect(asked.sorted() == ["conversation.image", "presented.picture"], "\(asked)")
        #expect(mac.params(of: "presented.picture")?["presentation"] as? String == "p1")
        #expect(seen.questions == ["need-9", "need-30"], "the screen is asked; the one with a choice never comes")
    }

    /// The page itself, as the phone's view draws it: told its Mac is out of reach, it asks for no picture and says when
    /// they come; told it is reached, it asks, and shows the picture the bridge answered; its question's button asks the
    /// screen to open its answer card, and a question no longer waiting is said to be so.
    @Test func thePageIsFedItsPresentationsAndItsMacsReach() async throws {
        let folder = try #require(TranscriptPage.folder)
        let seen = Seen()
        let bridge = ConversationPageBridge()
        bridge.fetchPresented = { ref in
            seen.fetched.append(ref)
            return PresentedForPhone.picture(mimeType: "image/png", data: Self.onePixel)
        }
        bridge.openQuestion = { need in
            seen.questions.append(need)
            return false
        }
        bridge.onShown = { seen.shown = true }
        let view = bridge.makeView(folder: folder)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        if let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene { window.windowScene = scene }
        view.frame = window.bounds
        window.addSubview(view)
        window.isHidden = false
        defer {
            view.close()
            window.isHidden = true
        }

        let (folderOnDisk, key, beforeRelaunch) = makeStore()
        defer { try? folderOnDisk.remove() }
        cacheConversation(in: beforeRelaunch)
        let records = try Fixture.records()
        beforeRelaunch.keepPresentations(records, in: 9)
        beforeRelaunch.close()
        let relaunched = PhoneStore(folder: folderOnDisk)
        relaunched.open(key: key)
        let offlineRecords = ConversationPresentations().forPage(9, reachable: false, store: relaunched)
        #expect(offlineRecords == records)
        let entries: [[String: Any]] = [
            ["id": 1, "kind": "user", "text": "Show me the sign-in screen."],
            // Still waiting: there is no completed result from which the page could rebuild this card.
            ["id": 2, "kind": "assistant", "text": "", "toolCalls": [["callId": "call-2", "name": "present", "arguments": ["title": "Sign-in screen"]]]],
        ]
        let items = try JSONDecoder().decode([Item].self, from: JSONSerialization.data(withJSONObject: entries))
        var content = ConversationPageContent(
            conversationID: 9, items: items, earlier: 0, state: try Self.state(),
            names: TranscriptFeed.Names(conversationId: 9, agentName: "Forge", mcp: [:], agents: [], apps: [:]),
            presented: offlineRecords, presentedAsks: .unread, macReachable: false
        )
        bridge.show(content)
        try #require(try await eventually(Self.patience) { view.isReady }, "the page never said it was ready")
        try #require(try await eventually(Self.patience) { seen.shown }, "the page never showed the conversation")

        func run(_ script: String) async throws -> Any? {
            try await view.callAsyncJavaScript(script, contentWorld: .page)
        }
        let frame = "document.querySelector('.card.present .pa-frame')"
        var words = ""
        for _ in 0..<100 where !words.contains("Pictures come when your Mac can be reached") {
            words = try await run("const f = \(frame); return f ? f.textContent : ''") as? String ?? ""
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(words.contains("Pictures come when your Mac can be reached"), "\(words)")
        try await Task.sleep(for: .milliseconds(500))
        #expect(seen.fetched.isEmpty, "nothing asked for while the Mac is out of reach")

        content.macReachable = true
        content.presentedAsks = .read(records)
        bridge.show(content)
        #expect(try await eventually { seen.fetched == [ref("p1", 2, 0)] })
        var state = ""
        for _ in 0..<100 where !state.contains("ready") {
            state = try await run("return \(frame).getAttribute('class')") as? String ?? ""
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(state.contains("ready"), "\(state)")
        #expect(try await run("return \(frame).querySelector('img').getAttribute('src').startsWith('blob:')") as? Bool == true)

        _ = try await run("document.querySelector('.card.present .present-ask button').click(); return true")
        #expect(try await eventually { seen.questions == ["need-9"] })
        var notice = ""
        for _ in 0..<100 where notice != ConversationQuestion.notWaiting {
            notice = try await run("const n = document.getElementById('notice'); return n && !n.hidden ? n.textContent : ''") as? String ?? ""
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(notice == ConversationQuestion.notWaiting)
    }

    @Test func aFinishedPresentResultDrawsWithoutRequestingPicturesOutOfReach() async throws {
        let bridge = ConversationPageBridge()
        var opened = false
        bridge.onPictureFullscreen = { opened = $0 }
        let view = bridge.makeView(folder: try #require(TranscriptPage.folder))
        view.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        defer { view.close() }
        var asked = false
        let receive = view.onMessage
        view.onMessage = { body in
            if (body as? [String: Any])?["type"] as? String == "presentedImage" { asked = true }
            receive(body)
        }
        let details = Fixture.version(1, items: [Fixture.item("A")]).merging(["presentation": "p1"]) { $1 }
        let entries: [[String: Any]] = [
            ["id": 1, "kind": "assistant", "text": "", "toolCalls": [["callId": "call-1", "name": "present", "arguments": [:]]]],
            ["id": 2, "kind": "tool", "callId": "call-1", "name": "present", "text": "Presented.", "isError": false, "details": details],
        ]
        bridge.show(ConversationPageContent(
            conversationID: 9, items: try JSONDecoder().decode([Item].self, from: JSONSerialization.data(withJSONObject: entries)),
            earlier: 0, state: try Self.state(), names: TranscriptFeed.Names(conversationId: 9, agentName: "Forge", mcp: [:], agents: [], apps: [:]),
            presentedAsks: .read(try Fixture.records()), macReachable: false
        ))
        try #require(try await eventually(Self.patience) { view.isReady })
        var cardWords: String?
        for _ in 0..<100 {
            cardWords = try await view.callAsyncJavaScript("return document.querySelector('.card.present')?.textContent", contentWorld: .page) as? String
            if cardWords != nil { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        let words = try #require(cardWords)
        #expect(words.contains("Sign-in screen"))
        #expect(words.contains("Pictures come when your Mac can be reached"))
        // Even opening the frame must not ask. If it did, its message would come before the lightbox's open message.
        _ = try await view.callAsyncJavaScript("document.querySelector('.card.present .pa-frame').click()", contentWorld: .page)
        try #require(try await eventually { opened })
        #expect(!asked)
    }

    @Test func liveRecordsStayWithTheirConversationWhenReachIsLost() async throws {
        let (folder, _, store) = makeStore()
        defer { try? folder.remove() }
        cacheConversation(in: store)
        let before = ConversationPresentations()
        let records = try Fixture.records()
        let events = ConversationPresentedEvents()
        let read = Task {
            await before.follow(9, list: { Array(records.values) }, events: events) {
                store.keepPresentations($0, in: 9)
            }
        }
        defer { read.cancel() }
        try #require(try await eventually { before.reading == .read })
        #expect(before.forPage(9, reachable: true, store: store) == records)
        let line = try JSONSerialization.data(withJSONObject: ["event": "conversation.presented", "id": 9, "record": Fixture.p2])
        store.take(lines: line)
        read.cancel()
        #expect(before.forPage(9, reachable: false, store: store) == ["p1": try Fixture.record(Fixture.p1), "p2": try Fixture.record(Fixture.p2)])
        #expect(before.forPage(30, reachable: false, store: store).isEmpty)
        #expect(!String(decoding: store.cache.stateLines, as: UTF8.self).contains("conversation.presented"), "a conversation's records are not global replay events")
    }

    @Test(arguments: [PhoneStore.Wipe.unpaired, .revoked]) func unlinkForgetsPresentations(reason: PhoneStore.Wipe) throws {
        let (folder, key, store) = makeStore()
        defer { try? folder.remove() }
        cacheConversation(in: store)
        let records = try Fixture.records()
        store.keepPresentations(records, in: 9)
        store.saveNow()
        let sealed = try Data(contentsOf: folder.url.appending(path: PhoneStore.cacheFile))
        #expect(sealed.range(of: Data("Sign-in screen".utf8)) == nil)
        #expect(store.presentations(in: 9) == records)
        store.wipe(reason)
        store.keepPresentations(records, in: 9)
        #expect(store.presentations(in: 9).isEmpty)
        let relaunched = PhoneStore(folder: folder)
        relaunched.open(key: key)
        #expect(relaunched.presentations(in: 9).isEmpty)
        #expect(!folder.has(PhoneStore.cacheFile))
    }

    @Test func archivedRecordsStayButUnlistedRecordsGo() throws {
        let (folder, _, store) = makeStore()
        defer { try? folder.remove() }
        cacheConversation(in: store)
        let records = try Fixture.records()
        store.keepPresentations(records, in: 9)
        store.take(lines: Data(#"{"event":"library","conversations":[],"archived":[{"id":9}]}"#.utf8))
        #expect(store.presentations(in: 9) == records)
        store.take(lines: Data(#"{"event":"library","conversations":[],"archived":[]}"#.utf8))
        store.keepPresentations(records, in: 9) // An in-flight list must not bring a deleted conversation back.
        #expect(store.presentations(in: 9).isEmpty)
    }

    private func makeStore() -> (StoreFolder, SymmetricKey, PhoneStore) {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
        let key = SymmetricKey(size: .bits256)
        let store = PhoneStore(folder: folder)
        store.open(key: key)
        return (folder, key, store)
    }

    private func cacheConversation(in store: PhoneStore) {
        store.take(lines: Data(#"{"event":"conversation","id":9,"reset":true,"items":[],"state":{}}"#.utf8))
    }

    #if DEBUG
    @Test func debugOpenWaitsForTheRequestedVersionInsteadOfTheFirstCardDrawn() async throws {
        let bridge = ConversationPageBridge()
        let view = bridge.makeView(folder: try #require(TranscriptPage.folder))
        view.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        defer { view.close() }
        let records = try Fixture.records()
        let versions = try #require(Fixture.p1["versions"] as? [[String: Any]])
        let first: [[String: Any]] = [
            ["id": 1, "kind": "assistant", "text": "", "toolCalls": [["callId": "call-1", "name": "present", "arguments": [:]]]],
            ["id": 2, "kind": "tool", "callId": "call-1", "name": "present", "text": "Presented.", "details": versions[0].merging(["presentation": "p1"]) { $1 }],
        ]
        let second: [[String: Any]] = [
            ["id": 3, "kind": "assistant", "text": "", "toolCalls": [["callId": "call-2", "name": "present", "arguments": [:]]]],
        ]
        var content = ConversationPageContent(
            conversationID: 9, items: try JSONDecoder().decode([Item].self, from: JSONSerialization.data(withJSONObject: first)),
            earlier: 0, state: try Self.state(), names: TranscriptFeed.Names(conversationId: 9, agentName: "Forge", mcp: [:], agents: [], apps: [:]),
            macReachable: false
        )
        bridge.show(content)
        try #require(try await eventually(Self.patience) { view.isReady })
        for _ in 0..<100 {
            if try await view.callAsyncJavaScript("return document.querySelectorAll('.card.present').length", contentWorld: .page) as? Int == 1 { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        // Run the real act and add the waiting, result-less card only after it has looked at the old one.
        let started = "window.actStarted = true;\n" + ConversationDebugControls.openPresented
        let opening = Task { try await view.callAsyncJavaScript(started, arguments: ["versions": ["p1/2"]], contentWorld: .page) as? String }
        defer { opening.cancel() }
        for _ in 0..<100 {
            if try await view.callAsyncJavaScript("return window.actStarted === true", contentWorld: .page) as? Bool == true { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        content.items += try JSONDecoder().decode([Item].self, from: JSONSerialization.data(withJSONObject: second))
        content.presented = records
        bridge.show(content)
        #expect(try await opening.value?.hasPrefix("opened p1/2") == true)
        #expect(try await view.callAsyncJavaScript("return document.querySelector('.pa-version-place')?.textContent", contentWorld: .page) as? String == "Version 2 of 2")
    }
    #endif

    /// A PNG of one pixel.
    private static let onePixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

    private static func state() throws -> ConversationState {
        let json = """
        {"busy":false,"partial":null,"retry":null,"tools":[],"failure":null,"queued":[],
         "agent":{"model":{"provider":"demo","modelId":"demo-1"},"thinkingLevel":null,"cwd":"/p","access":"ask","agentId":"a1","parent":null},
         "usage":{"cost":0,"tokens":0},"context":{"used":0,"window":null},
         "compacting":false,"compactionError":null,"plan":null,"projectInstructions":null,"projectInstructionFiles":null,
         "title":null,"archived":null,"setup":null,"local":null}
        """
        return try JSONDecoder().decode(ConversationState.self, from: Data(json.utf8))
    }
}

/// What the stand-ins saw, kept in one place the tests' closures share.
@MainActor
private final class Seen {
    var fetched: [PresentedPictureRef] = []
    var delivered: [PresentedPictureRef: PresentedPicture?] = [:]
    var order: [PresentedPictureRef] = []
    var waiters: [CheckedContinuation<Void, Never>] = []
    var running = 0
    var most = 0
    var questions: [String] = []
    var shown = false
}

/// The presentations the tests are about, as the engine records them (docs/design/presenting.md, "What is stored").
@MainActor
private enum Fixture {
    static func item(_ label: String, kind: String = "picture", mimeType: String = "image/png", snapshot: Any = NSNull()) -> [String: Any] {
        ["label": label, "caption": "Layout \(label)", "kind": kind, "name": "mockups/\(label).png", "mimeType": mimeType,
         "sha256": String(repeating: "a", count: 64), "bytes": 1000, "files": 1, "width": 1440, "height": 900, "snapshot": snapshot, "drawn": NSNull()]
    }

    static func version(_ number: Int, items: [[String: Any]], question: Any = NSNull()) -> [String: Any] {
        ["version": number, "callId": "call-\(number)", "createdAt": 0, "title": "Sign-in screen", "items": items, "question": question,
         "network": ["allowed": false, "changes": []]]
    }

    /// p1 of conversation 9: version 1 with a PNG, an SVG, a page drawn, a page not drawn and a GIF; version 2 with one PNG
    /// and a question waiting.
    static let p1: [String: Any] = ["id": "p1", "versions": [
        version(1, items: [
            item("A"), item("B", mimeType: "image/svg+xml"), item("C", kind: "page", mimeType: "text/html", snapshot: ["state": "drawn", "sha256": String(repeating: "b", count: 64)]),
            item("D", kind: "page", mimeType: "text/html", snapshot: ["state": "pending"]), item("E", mimeType: "image/gif"),
        ]),
        version(2, items: [item("A")], question: ["text": "Which one?", "need": "need-9", "answer": NSNull(), "choices": [["id": "c1", "label": "Use A"]]]),
    ]]
    /// p2, conversation 30's.
    static let p2: [String: Any] = ["id": "p2", "versions": [version(1, items: [item("A")])]]

    static func record(_ object: [String: Any]) throws -> PresentationRecord {
        try JSONDecoder().decode(PresentationRecord.self, from: JSONSerialization.data(withJSONObject: object))
    }

    static func records() throws -> [String: PresentationRecord] {
        let p1 = try record(Fixture.p1)
        return [p1.id: p1]
    }

    static let png = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
    static let jpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46])
}

/// A stand-in for the Mac's engine, as docs/iphone.md 5.7 says it answers a phone: `presented.list` with conversation
/// 9's p1 (p2 is conversation 30's), `presented.picture` with what the test sets, anything else refused; and the events
/// the test sends.
@MainActor
private final class PresentingMac: EngineTransport {
    enum Answer {
        case success([String: Any])
        case failure(String)
    }

    var sent: [Data] = []
    var picture = Answer.failure("No picture here.")
    var refuseList = false
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        Task { @MainActor [weak self] in self?.handler?(.ready) }
    }

    func send(_ data: Data) {
        sent.append(data)
        guard let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let id = request["id"] as? Int else { return }
        let params = request["params"] as? [String: Any] ?? [:]
        var reply: [String: Any] = ["id": id]
        switch request["method"] as? String {
        case "presented.list" where !refuseList:
            switch params["id"] as? Int {
            case 9: reply["result"] = ["items": [Fixture.p1]]
            case 30: reply["result"] = ["items": [Fixture.p2]]
            default: reply["error"] = "Unknown conversation: \(params["id"] ?? "")"
            }
        case "presented.picture":
            switch picture {
            case .success(let answer): reply["result"] = answer
            case .failure(let why): reply["error"] = why
            }
        default:
            reply["error"] = "Not answered here."
        }
        answer(reply)
    }

    func event(_ object: [String: Any]) {
        answer(object)
    }

    private func answer(_ object: [String: Any]) {
        guard var line = try? JSONSerialization.data(withJSONObject: object) else { return }
        line.append(0x0A)
        Task { @MainActor [weak self] in self?.handler?(.received(line)) }
    }

    func cancel() {
        handler = nil
    }

    var methods: [String] {
        sent.compactMap { (try? JSONSerialization.jsonObject(with: $0) as? [String: Any])?["method"] as? String }
    }

    /// The parameters of the last request sent with `method`.
    func params(of method: String) -> [String: Any]? {
        for data in sent.reversed() {
            guard let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any], request["method"] as? String == method else { continue }
            return request["params"] as? [String: Any] ?? [:]
        }
        return nil
    }
}
