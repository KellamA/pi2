import CryptoKit
import EngineKit
import Foundation
import Observation
import PiModels
import Testing
@testable import pi2

@Suite(.serialized)
@MainActor
struct SideChatTests {
    private let id = 7158
    private let model = ModelRef(provider: "demo", modelId: "model/b")
    private let unreachable = "Your Mac can't be reached. Ask again once it can."

    private func eventually(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(30)
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        try #require(condition())
    }

    private func state(_ fields: [String: Any] = [:]) -> [String: Any] {
        var value = DemoLibrary.newState(title: "Side chat", chat: false, agent: ["access": "read", "model": ["provider": "demo", "modelId": "running"]], project: nil)
        value["sideChat"] = ["projectId": "p-1"]
        value.merge(fields) { _, new in new }
        return value
    }

    private func decoded<T: Decodable>(_ type: T.Type, _ value: Any) throws -> T {
        try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: value))
    }

    @Test func modelMenusUseTheNextQuestionAndTheOfferedCatalog() throws {
        let models = try decoded([ModelInfo].self, [
            ["provider": "other", "providerName": "Zed", "id": model.modelId, "name": "Other model", "thinkingLevels": []],
            ["provider": "demo", "providerName": "Demo", "id": model.modelId, "name": "Next model", "thinkingLevels": ["low", "high"]],
            ["provider": "demo", "providerName": "Demo", "id": "gone", "name": "Old model", "thinkingLevels": [], "hidden": true],
        ])
        let next = ["provider": model.provider, "modelId": model.modelId, "thinkingLevel": "low"]
        let gone = ["provider": "demo", "modelId": "gone"]
        let wait: [String: Any] = ["kind": "rate_limit", "since": 17, "until": 19, "told": false, "refusals": 1, "provider": "Zed", "model": ["provider": "other", "modelId": model.modelId]]
        for source in [SideChatReading.Source.project, .last, .orchestrator] {
            let value = try decoded(ConversationState.self, state([
                "busy": true, "limitWait": wait, "sideChatModel": ["from": source.rawValue, "gone": gone, "next": next],
            ]))
            let reading = SideChatReading(id: id, state: value, archived: [], models: models)
            #expect(reading.source == source)
            #expect(reading.modelLabel == "Next model" && reading.selectedModel == model)
            #expect(reading.goneLine?.contains("Old model is not offered now") == true)
            #expect(reading.goneLine?.contains("Next model instead") == true)
            #expect(reading.goneLine?.hasSuffix("Settings on your Mac.") == true)
            #expect(reading.thinkingLabel == "Thinking: Low" && reading.thinkingLevels == ["low", "high"])
            #expect(reading.modelGroups.map(\.name) == ["Demo", "Zed"])
            #expect(reading.modelGroups.flatMap(\.models).map(\.ref) == [model, ModelRef(provider: "other", modelId: model.modelId)])
            #expect(reading.carryOnGroups.flatMap(\.models).map(\.ref) == [model])
        }
        let noModel = try decoded(ConversationState.self, state(["sideChatModel": ["from": "none", "gone": gone, "next": NSNull()] as [String: Any]]))
        let none = SideChatReading(id: id, state: noModel, archived: [], models: models)
        #expect(none.source == SideChatReading.Source.none && none.modelLabel == "No model available")
        #expect(none.thinkingLabel == nil && none.selectedModel == nil && none.modelGroups.count == 2)
        // Nothing in its place, for a reason the phone cannot tell (an added model held, a sign-out): neutral words (#1736).
        let neutral = "Old model is not offered now, and the side chat uses no other model in its place: choose one that is offered in the menu below, then ask again. A model your Mac does not offer yet is connected on the Mac, in Settings › Providers."
        #expect(none.goneLine == neutral)
        // A model that ran on the Mac and is gone is held, no later choice tried (#1736): no sign-in is suggested.
        let local = ["provider": "local", "modelId": "qwen3-8b"]
        let heldState = try decoded(ConversationState.self, state(["sideChatModel": ["from": "none", "gone": local, "next": NSNull()] as [String: Any]]))
        let held = SideChatReading(id: id, state: heldState, archived: [], models: models)
        #expect(held.modelLabel == "No model available" && held.selectedModel == nil)
        // Its menu's help says it was held, not that none is offered, and nothing of signing in or setting it up again.
        // Held only by a Mac whose pi² is up to date: an older one may use another model, which the phone cannot tell.
        #expect(held.modelHelp == "The model for this project’s side chats, from the next question. The one picked was run on your Mac by an earlier pi². With pi² up to date there, no other is used in its place.")
        #expect(SideChatModelMenus.origin(held.modelHelp) == "The one picked was run on your Mac by an earlier pi². With pi² up to date there, no other is used in its place.")
        #expect(none.modelHelp == "The model for this project’s side chats, from the next question. The model it would take is not offered now, and no other is used in its place.")
        // Before the Mac's models are sent, a model of this Mac's is not established as held: the same neutral words.
        let early = SideChatReading(id: id, state: heldState, archived: [], models: [])
        #expect(early.goneLine == "qwen3-8b" + String(neutral.dropFirst("Old model".count)) && early.modelHelp == none.modelHelp)
        for words in [none.modelHelp, none.goneLine ?? "", early.modelHelp, early.goneLine ?? ""] {
            #expect(!words.contains("sign in") && !words.contains("could use is") && !words.contains("earlier pi²"), "\(words)")
        }
        for words in [held.modelHelp, held.goneLine ?? ""] {
            #expect(!words.contains("sign in") && !words.contains("set up"), "\(words)")
        }
        #expect(held.goneLine == "qwen3-8b was run on your Mac by an earlier pi², and pi² runs no models itself now. With pi² up to date on your Mac, the side chat answers nothing, and no other model is used in its place; an older pi² there may use another model. Update pi² on your Mac before relying on this, and choose a model your Mac offers before you send anything: choose it below, then ask again. A model your Mac does not offer yet is connected on the Mac, in Settings › Providers.")
        // An older Mac that passed it by says what it answers on instead, as before.
        let passedState = try decoded(ConversationState.self, state(["sideChatModel": ["from": "last", "gone": local, "next": next] as [String: Any]]))
        #expect(SideChatReading(id: id, state: passedState, archived: [], models: models).goneLine?.contains("Next model instead") == true)
        // Before the Mac's first check of what is offered, after a restart, it still names that model as next: held all
        // the same once asked, so said as held, as the Mac's menu says it; nothing said from a list not sent yet.
        let localNext = ["provider": "local", "modelId": "qwen3-8b", "thinkingLevel": NSNull()] as [String: Any]
        let uncheckedState = try decoded(ConversationState.self, state(["sideChatModel": ["from": "project", "gone": NSNull(), "next": localNext] as [String: Any]]))
        let unchecked = SideChatReading(id: id, state: uncheckedState, archived: [], models: models)
        #expect(unchecked.goneLine == held.goneLine && unchecked.source == SideChatReading.Source.project)
        #expect(unchecked.modelHelp == "The model for this project’s side chats, from the next question. It is the one picked for this project’s side chats.")
        #expect(SideChatReading(id: id, state: uncheckedState, archived: [], models: []).goneLine == nil)
        let otherNext = try decoded(ConversationState.self, state(["sideChatModel": ["from": "project", "gone": NSNull(), "next": ["provider": "anthropic", "modelId": "qwen3-8b"]] as [String: Any]]))
        #expect(SideChatReading(id: id, state: otherNext, archived: [], models: models).goneLine == nil)
        let away = try decoded(ConversationState.self, state(["archived": true]))
        #expect(SideChatReading(id: id, state: away, archived: [], models: models).putAway)
        let row = try decoded(ArchivedConversation.self, ["id": id, "title": "Side chat", "archivedAt": 0, "subChats": 0, "sideChat": ["projectId": "p-1"]])
        let putAway = SideChatReading(id: id, state: noModel, archived: [row], models: models)
        #expect(putAway.putAway && putAway.source == nil && putAway.goneLine == nil)
        #expect(!SideChatReading(id: id, state: nil, archived: [], models: models).putAway)
    }

    @Test func capabilityIsReadAgainNotBorrowedFromThePreviousConnection() async throws {
        let session = AppSession()
        let reach = Reach()
        let capability = SideChatCapability(session: session, attachedNow: { reach.attached })
        #expect(capability.availability == .unavailable)
        let first = Wire(info: ["sideChat": 2])
        session.start(first, as: .connected(.home))
        try await eventually { capability.availability == .live(2) }
        #expect(capability.availability.canOpen && capability.availability.hasExtendedMenu)
        #expect(first.requests("engine.info").count == 1)
        reach.attached = false // the bar has not heard yet
        #expect(capability.availability == .keptCopyOnly)
        #expect(!capability.availability.canOpen && !capability.availability.hasExtendedMenu)

        let oldMac = Wire(info: [:], holdInfo: true)
        session.start(oldMac, as: .connected(.relay))
        reach.attached = true
        #expect(!capability.availability.canOpen)
        try await eventually { oldMac.requests("engine.info").count == 1 }
        #expect(capability.availability == .live(0))
        oldMac.answerInfo()
        #expect(!capability.availability.hasExtendedMenu)
        let base = Wire(info: ["sideChat": 1])
        session.start(base, as: .connected(.home))
        #expect(!capability.availability.canOpen)
        try await eventually { capability.availability == .live(1) }
        #expect(capability.availability.canOpen && !capability.availability.hasExtendedMenu)
        #expect(base.requests("engine.info").count == 1)
        #expect(SideChatCapability.version(in: .object(["sideChat": .number(1.9)])) == 0)
        #expect(SideChatCapability.version(in: .object(["sideChat": .bool(true)])) == 0)
        #expect(SideChatCapability.version(in: .object([:])) == 0)
    }

    @Test func exactChannelRequests() async throws {
        let wire = Wire()
        let session = AppSession()
        session.start(wire, as: .connected(.home))
        let requests = SideChatRequests(session: session, attachedNow: { true })
        let opened = await requests.open(projectId: "p-1")
        #expect(opened.opened == .init(id: 41, made: true) && opened.refusal == nil)
        let attachment = ["kind": "text", "name": "question.txt", "text": "details"]
        #expect(await requests.submit("", attachments: [attachment], to: id, requestId: "q1") == nil)
        #expect(await requests.submit("and this?", to: id, steer: true, requestId: "q2") == nil)
        #expect(await requests.resume(id) == nil)
        #expect(await requests.abort(id) == nil)
        #expect(await requests.withdraw(submissionId: 22) == nil)
        #expect(await requests.configure(id, model: model) == nil)
        #expect(await requests.configure(id, thinking: .level("low")) == nil)
        #expect(await requests.configure(id, model: model, thinking: .automatic) == nil)
        #expect(await requests.archive(id) == nil)
        #expect(await requests.compact(id) == nil)
        #expect(await requests.compact(id, instructions: "keep this") == nil)
        #expect(await requests.reset(id) == nil)
        #expect(await requests.reset(id, note: "new context") == nil)
        #expect(await requests.dismissCompactionError(id, errorId: 7) == nil)
        #expect(await requests.carryOn(id, model: model, since: 15.25) == nil)
        let ref = ["provider": model.provider, "modelId": model.modelId]
        let expected: [(String, [String: Any])] = [
            ("sideChat.open", ["projectId": "p-1"]),
            ("submit", ["id": id, "text": "", "attachments": [attachment], "requestId": "q1"]),
            ("submit", ["id": id, "text": "and this?", "mode": "steer", "requestId": "q2"]),
            ("continue", ["id": id]), ("abort", ["id": id]), ("withdraw", ["submissionId": 22]),
            ("conversation.configure", ["id": id, "model": ref]), ("conversation.configure", ["id": id, "thinkingLevel": "low"]),
            ("conversation.configure", ["id": id, "model": ref, "thinkingLevel": NSNull()]),
            ("conversation.archive", ["id": id]), ("conversation.compact", ["id": id]),
            ("conversation.compact", ["id": id, "instructions": "keep this"]), ("conversation.reset", ["id": id]),
            ("conversation.reset", ["id": id, "note": "new context"]), ("conversation.dismissCompactionError", ["id": id, "errorId": 7]),
            ("conversation.carryOn", ["id": id, "model": ref, "since": 15.25]),
        ]
        let sent = wire.sent.filter { $0.method != "conversations.shown" }
        #expect(sent.map(\.method) == expected.map(\.0))
        for (got, want) in zip(sent, expected) { #expect(NSDictionary(dictionary: got.params).isEqual(to: want.1)) }
        wire.refusal = "This is the Mac's reason."
        #expect(await requests.archive(id) == wire.refusal)
    }

    @Test func disconnectBetweenTapAndSendDoesNotSendOrKeepAnything() async throws {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-side-chat-\(UUID().uuidString)"))
        defer { try? folder.remove() }
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store)
        let session = AppSession()
        let reach = Reach()
        let wire = Wire()
        session.start(wire, as: .connected(.home))
        let draft = MessageField()
        draft.text = "A question still in the field"
        let tapped = SideChatRequests(session: session, attachedNow: { reach.attached })
        reach.attached = false // Same transport, same connection bar, but the connection would hold a send.
        #expect(await tapped.submit(draft.text, to: id) == unreachable)
        #expect(await tapped.abort(id) == unreachable)
        #expect(wire.requests("submit").isEmpty && wire.requests("abort").isEmpty)
        let cache = CachedTransport(store.cache, outbox: outbox)
        session.start(cache, as: .connected(.home)) // Even if the bar says connected, the kept copy is not live.
        reach.attached = true
        let offline = SideChatRequests(session: session, attachedNow: { reach.attached })
        #expect(await offline.submit(draft.text, to: id) == unreachable)
        #expect(await offline.abort(id) == unreachable)
        #expect(outbox.items.isEmpty && session.engine.outgoing.isEmpty)
        #expect(draft.text == "A question still in the field")
        let replacement = Wire()
        session.start(replacement, as: .connected(.relay))
        #expect(await tapped.open(projectId: "p-1").refusal == unreachable)
        #expect(await tapped.configure(id, model: model) == unreachable)
        #expect(await tapped.archive(id) == unreachable)
        #expect(replacement.sent.allSatisfy { $0.method == "conversations.shown" })
    }

    @Test func neverShownAndExemptFromTheSweepUntilDone() async throws {
        let session = AppSession()
        let wire = Wire()
        session.start(wire, as: .connected(.home))
        let engine = session.engine
        let other = id + 1
        let quickAsk = id + 2
        let unused = id + 3
        let early = id + 4
        engine.openConversation(id)
        engine.openConversation(other)
        engine.openConversation(quickAsk)
        engine.openConversation(unused)
        try await eventually { wire.requests("conversation.open").count == 4 }
        wire.event(["event": "conversation", "id": id, "reset": true, "items": [], "state": state(), "earlier": 0, "more": false])
        try #require(engine.open[id]?.state?.sideChat != nil)
        ConversationShown.appeared(id, in: engine)
        ConversationShown.appeared(early, in: engine, sideChat: true)
        ConversationShown.appeared(other, in: engine)
        defer {
            ConversationShown.disappeared(id, in: engine)
            ConversationShown.disappeared(early, in: engine)
            ConversationShown.disappeared(other, in: engine)
        }
        try await eventually { wire.requests("conversations.shown").contains { ($0.params["ids"] as? [Int] ?? []).contains(other) } }
        #expect(wire.requests("conversations.shown").allSatisfy {
            Set($0.params["ids"] as? [Int] ?? []).isDisjoint(with: [id, early])
        })
        engine.keptFromIdleSweep.insert(id)
        engine.quickAskConversation = quickAsk
        engine.closeUnwanted(now: Date().addingTimeInterval(121))
        try await eventually { wire.requests("conversation.close").contains { $0.int("id") == unused } }
        #expect(Set(engine.open.keys) == [id, other, quickAsk])
        engine.open[id]?.draft.text = "Keep this draft after Done"
        SideChatRequests(session: session, attachedNow: { true }).closeSubscription(id)
        #expect(engine.open[id] == nil && !engine.keptFromIdleSweep.contains(id))
        try await eventually { wire.requests("conversation.close").contains { $0.int("id") == id } }
        #expect(wire.requests("conversation.archive").isEmpty)
        let second = Wire()
        session.start(second, as: .connected(.relay))
        try await eventually { second.requests("conversation.open").contains { $0.int("id") == other } &&
            second.requests("conversation.open").contains { $0.int("id") == quickAsk } }
        #expect(Set(second.requests("conversation.open").compactMap { $0.int("id") }) == [other, quickAsk])
        engine.openConversation(id)
        #expect(engine.open[id]?.draft.text == "Keep this draft after Done")
    }

    @Test func doneAfterReadyButBeforeQueuedReopenSendsNoOpen() async throws {
        let session = AppSession()
        session.start(Wire(), as: .connected(.home))
        session.engine.openConversation(id)
        let second = Wire()
        session.start(second, as: .connected(.relay)) // Ready queues an open on the next turn.
        SideChatRequests(session: session, attachedNow: { true }).closeSubscription(id)
        try await eventually { second.requests("conversation.close").count == 1 }
        #expect(second.requests("conversation.open").isEmpty)
        #expect(session.engine.open[id] == nil)
    }

    @Test func demoSideChatAnswersAndRemembersChoicesAcrossPutAway() async throws {
        let transport = try #require(DemoTransport.recorded())
        transport.world.pace = 0
        let session = AppSession()
        let capability = SideChatCapability(session: session, link: nil)
        session.start(transport, as: .demo)
        try await eventually { capability.availability == .live(2) && !session.engine.projects.isEmpty }
        defer { transport.cancel() }
        let project = try #require(session.engine.projects.first { $0.archivedAt == nil && $0.deletedAt == nil })
        let requests = SideChatRequests(session: session, link: nil)
        let opened = try #require(await requests.open(projectId: project.id).opened)
        #expect(opened.made)
        #expect(await requests.open(projectId: project.id).opened == .init(id: opened.id, made: false))
        session.engine.openConversation(opened.id)
        try await eventually { session.engine.open[opened.id]?.state?.sideChat?.projectId == project.id }
        #expect(!session.engine.conversations.contains { $0.id == opened.id })
        let chosen = try #require(session.engine.models.first)
        #expect(await requests.configure(opened.id, model: chosen.ref) == nil)
        #expect(session.engine.open[opened.id]?.state?.sideChatModel?.next?.ref == chosen.ref)
        #expect(session.engine.open[opened.id]?.state?.sideChatModel?.from == "project")
        #expect(await requests.submit("How is the project going?", to: opened.id) == nil)
        try await eventually { session.engine.open[opened.id]?.items.contains { $0.kind == "assistant" && $0.text.contains("How is the project going?") } == true }
        let answer = try #require(session.engine.open[opened.id]?.items.last { $0.kind == "assistant" }?.text)
        #expect(answer.contains("A side chat can read about the project but changes nothing. The orchestrator is not told what you ask here."))
        #expect(!answer.contains("the orchestrator answers here"))
        #expect(!session.engine.activity.contains { $0.conversationId == opened.id })
        #expect(await requests.compact(opened.id, instructions: "Keep the plan") == nil)
        #expect(await requests.reset(opened.id, note: "Fresh start") == nil)
        #expect(session.engine.open[opened.id]?.items.filter { $0.kind == "marker" }.count == 2)
        transport.world.changeState(of: opened.id) { $0["compactionError"] = "Try again"; $0["compactionErrorId"] = 71 }
        #expect(await requests.dismissCompactionError(opened.id, errorId: 72) == nil)
        #expect(transport.world.conversations[opened.id]?.state["compactionErrorId"] as? Int == 71)
        #expect(await requests.dismissCompactionError(opened.id, errorId: 71) == nil)
        #expect(session.engine.open[opened.id]?.state?.compactionError == nil)
        #expect(await requests.carryOn(opened.id, model: chosen.ref, since: 23) != nil)
        transport.world.changeState(of: opened.id) { state in
            state["busy"] = true
            state["limitWait"] = ["kind": "rate_limit", "since": 23, "until": 29, "told": false, "refusals": 1, "provider": "Demo"]
        }
        #expect(await requests.carryOn(opened.id, model: chosen.ref, since: 23) == nil)
        #expect(session.engine.open[opened.id]?.state?.limitWait == nil)
        try await eventually { session.engine.open[opened.id]?.state?.busy == false }

        // Drive the queue in one turn so none of its scripted answer steps can get ahead of the assertions.
        func ask(_ method: String, _ params: [String: Any]) throws -> [String: Any] {
            let reply = DemoScript.reply(to: DemoRequest(id: 1, method: method, params: params), in: transport.world)
            return try #require(reply["result"] as? [String: Any])
        }
        _ = try ask("submit", ["id": opened.id, "text": "A running question"])
        let queued = try ask("submit", ["id": opened.id, "text": "Queued question"])
        let submission = try #require(queued["submissionId"] as? Int)
        #expect((transport.world.conversations[opened.id]?.state["queued"] as? [[String: Any]])?.count == 1)
        _ = try ask("withdraw", ["submissionId": submission])
        #expect((transport.world.conversations[opened.id]?.state["queued"] as? [[String: Any]])?.isEmpty == true)
        _ = try ask("abort", ["id": opened.id])
        #expect(transport.world.conversations[opened.id]?.state["busy"] as? Bool == false)
        _ = try ask("continue", ["id": opened.id])
        #expect(transport.world.conversations[opened.id]?.state["busy"] as? Bool == true)
        #expect(await requests.archive(opened.id) == nil)
        #expect(session.engine.archived.contains { $0.id == opened.id && $0.sideChat?.projectId == project.id })
        #expect(session.engine.open[opened.id]?.state?.archived == true)
        let fresh = try #require(await requests.open(projectId: project.id).opened)
        #expect(fresh.id != opened.id && fresh.made)
        #expect(transport.world.conversations[fresh.id]?.items.isEmpty == true)
        session.engine.openConversation(fresh.id)
        try await eventually { session.engine.open[fresh.id]?.state?.sideChatModel?.next?.ref == chosen.ref }
        #expect(session.engine.open[fresh.id]?.state?.sideChatModel?.from == "project")
        #expect(transport.world.unanswered.isEmpty)
    }

    @Observable final class Reach { var attached = true }
}

@MainActor
private final class Wire: EngineTransport {
    let info: [String: Any]
    let holdInfo: Bool
    var refusal: String?
    private(set) var sent: [DemoRequest] = []
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?

    init(info: [String: Any] = [:], holdInfo: Bool = false) {
        self.info = info
        self.holdInfo = holdInfo
    }

    func requests(_ method: String) -> [DemoRequest] { sent.filter { $0.method == method } }
    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        handler(.ready)
    }
    func cancel() { handler = nil }
    func send(_ data: Data) {
        guard let request = DemoRequest(line: data) else { return }
        sent.append(request)
        if let refusal { event(["id": request.id, "error": refusal]); return }
        switch request.method {
        case "engine.info": if !holdInfo { answerInfo() }
        case "sideChat.open": event(["id": request.id, "result": ["id": 41, "made": true]])
        case "submit": event(["id": request.id, "result": ["submissionId": 22]])
        default: event(["id": request.id, "result": [String: Any]()])
        }
    }
    func answerInfo() {
        if let id = requests("engine.info").last?.id { event(["id": id, "result": info]) }
    }
    func event(_ object: [String: Any]) { handler?(.received(DemoWorld.line(object))) }
}
