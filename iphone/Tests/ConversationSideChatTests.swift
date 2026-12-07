import CryptoKit
import EngineKit
import Foundation
import Observation
import PiModels
import Testing
@testable import pi2

/// A project's side chat in the conversation's view (#1364, piece (iii-b)): what its controls offer for the Mac's live
/// number, the words the screen says, its send, Stop, Continue and take-back by its channel alone (never the ordinary
/// sender or the Outbox), Send to the Orchestrator, and a side chat put away on screen kept from the sweep.
@Suite(.serialized)
@MainActor
struct ConversationSideChatTests {
    private let id = 7259
    private let unreachable = "Your Mac can't be reached. Ask again once it can."

    private func eventually(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(30)
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        try #require(condition())
    }

    private func stateJSON(_ fields: [String: Any] = [:]) -> [String: Any] {
        var value = DemoLibrary.newState(title: "Side chat", chat: false, agent: ["access": "read", "model": ["provider": "demo", "modelId": "demo-1"]], project: nil)
        value["sideChat"] = ["projectId": "p-1"]
        value.merge(fields) { _, new in new }
        return value
    }

    private func state(_ fields: [String: Any] = [:]) throws -> ConversationState {
        try JSONDecoder().decode(ConversationState.self, from: JSONSerialization.data(withJSONObject: stateJSON(fields)))
    }

    private func models() throws -> [ModelInfo] {
        try JSONDecoder().decode([ModelInfo].self, from: Data("""
        [{"provider":"anthropic","providerName":"Anthropic","id":"opus","name":"Claude Opus 5.5","thinkingLevels":["low","high"]},
         {"provider":"demo","providerName":"Demo","id":"demo-1","name":"Demo model","thinkingLevels":[]}]
        """.utf8))
    }

    private func controls(_ availability: SideChatCapability.Availability, _ state: ConversationState?, archivedProject: Bool = false) throws -> SideChatControls {
        let reading = SideChatReading(id: id, state: state, archived: [], models: try models())
        return SideChatControls.make(availability: availability, reading: reading, state: state, projectArchived: archivedProject)
    }

    // MARK: What the controls offer, by the Mac's number

    /// The menu's Summarise items and Start Fresh Context…, and the banners' Try Again…, Dismiss and Carry on with…, only
    /// for a Mac whose live number is 2; the field, Stop, the menus and Put Away for 1 or more; out of reach, nothing acts
    /// and the line says why.
    @Test func eachMenuItemIsShownOnlyForTheMacsNumber() throws {
        let wait: [String: Any] = ["kind": "rate_limit", "since": 17, "until": 19, "told": false, "refusals": 1, "provider": "Demo", "model": ["provider": "demo", "modelId": "demo-1"]]
        let failing = try state(["compactionError": "The summary could not be made.", "compactionErrorId": 71, "limitWait": wait, "busy": true])

        let two = try controls(.live(2), failing)
        #expect(two.available && two.line == nil && !two.putAway)
        #expect(two.items.map(\.action) == [.summarise, .summariseWithNote, .freshContext, .putAway])
        #expect(two.items.allSatisfy { $0.enabled && $0.refusal == nil })
        #expect(two.tryAgain == false, "not while an answer is being written, as on the Mac")
        #expect(two.dismiss == 71 && two.carryOnSince == 17)
        #expect(try controls(.live(3), failing).items.count == 4)

        let one = try controls(.live(1), failing)
        #expect(one.available && one.line == nil)
        #expect(one.items.map(\.action) == [.putAway] && one.items[0].enabled)
        #expect(one.tryAgain == nil && one.dismiss == nil && one.carryOnSince == nil)

        for away in [SideChatCapability.Availability.keptCopyOnly, .unavailable] {
            let out = try controls(away, failing)
            #expect(!out.available && out.line == unreachable)
            #expect(out.items == [SideChatControls.Item(action: .putAway, refusal: unreachable, enabled: false)])
            #expect(out.tryAgain == nil && out.dismiss == nil && out.carryOnSince == nil)
        }
        let older = try controls(.live(0), failing)
        #expect(!older.available && older.items.map(\.action) == [.putAway] && !older.items[0].enabled)

        // Summarising now: the two Summarise items say so; idle, Try Again… acts.
        let summarising = try controls(.live(2), state(["compacting": true]))
        #expect(summarising.items.prefix(2).allSatisfy { !$0.enabled && $0.refusal == SideChatControls.summarising })
        #expect(summarising.tryAgain == nil)
        #expect(try controls(.live(2), state(["compactionError": "Failed.", "compactionErrorId": 3])).tryAgain == true)

        // Put away: nothing to ask, the field gives way, New Side Chat only while the project is not archived.
        let putAway = try controls(.live(2), state(["archived": true]))
        #expect(putAway.putAway && !putAway.available && putAway.items.isEmpty && putAway.newSideChat == true)
        #expect(try controls(.keptCopyOnly, state(["archived": true])).newSideChat == false)
        #expect(try controls(.live(2), state(["archived": true]), archivedProject: true).newSideChat == nil)
        #expect(SideChatControls.readOnly.putAway && SideChatControls.readOnly.newSideChat == nil && !SideChatControls.readOnly.available)
    }

    /// The live number of the connection, never the last one kept: once the Mac is out of reach the controls go, and a
    /// connection to an older Mac offers nothing until it answers.
    @Test func theControlsFollowTheLiveConnectionsNumber() async throws {
        let session = AppSession()
        let reach = Reach()
        let capability = SideChatCapability(session: session, attachedNow: { reach.attached })
        let sideChat = ConversationSideChat(projectID: "p-1", capability: capability)
        session.start(SideChatWire(info: ["sideChat": 2]), as: .connected(.home))
        try await eventually { capability.availability == .live(2) }
        #expect(ConversationSideChatScreen.controls(id, sideChat: sideChat, in: session).items.count == 4)
        reach.attached = false
        let away = ConversationSideChatScreen.controls(id, sideChat: sideChat, in: session)
        #expect(!away.available && away.line == unreachable && away.items.map(\.action) == [.putAway])
        reach.attached = true
        session.start(SideChatWire(info: ["sideChat": 1]), as: .connected(.relay))
        #expect(!ConversationSideChatScreen.controls(id, sideChat: sideChat, in: session).available)
        try await eventually { capability.availability == .live(1) }
        let one = ConversationSideChatScreen.controls(id, sideChat: sideChat, in: session)
        #expect(one.available && one.items.map(\.action) == [.putAway])
        // Away from its sheet (the Archive), read only whatever the Mac takes.
        #expect(ConversationSideChatScreen.controls(id, sideChat: nil, in: session) == .readOnly)
    }

    // MARK: The words

    @Test func theFieldAndTheLinesSayTheMacsWords() throws {
        var status = ConversationStatus.make(
            conversationID: id, state: try state(), agentName: "Orchestrator", outgoing: [], connected: true, inbox: [], needs: [],
            archivedInLibrary: false, models: [], sideChat: true
        )
        #expect(status.isSideChat && !status.isChat && status.agentName == "the side chat")
        #expect(status.placeholder(steer: true) == "Ask about the project. The orchestrator is not told.")
        status.busy = true
        #expect(status.placeholder(steer: true) == "Add to your question while it answers…")
        #expect(status.placeholder(steer: false) == "Ask next, once it has answered…")
        // Known from its state too, before the sheet says so.
        let waits: [String: Any] = ["holds": ["the read call"], "ends": []]
        let busy = ConversationStatus.make(
            conversationID: id, state: try state(["busy": true, "messageWaits": waits]), agentName: nil, outgoing: [], connected: true,
            inbox: [], needs: [], archivedInLibrary: false, models: []
        )
        #expect(busy.isSideChat && busy.arrivalSteered?.hasPrefix("The side chat ") == true)
        #expect(ConversationStatus.make(conversationID: id, state: nil, agentName: nil, outgoing: [], connected: true, inbox: [], needs: [],
                                        archivedInLibrary: false, models: []).placeholder(steer: true) == "Message the agent…")

        #expect(SideChatMenu.title(.summarise) == "Summarise Earlier Messages")
        #expect(SideChatMenu.title(.summariseWithNote) == "Summarise With a Note…")
        #expect(SideChatMenu.title(.freshContext) == "Start Fresh Context…")
        #expect(SideChatMenu.title(.putAway) == "Put Away")
        #expect(SideChatModelMenus.header == "For this project’s side chats, from the next question")
        let reading = SideChatReading(id: id, state: try state(["sideChatModel": ["from": "last", "gone": NSNull(), "next": ["provider": "demo", "modelId": "demo-1", "thinkingLevel": NSNull()]] as [String: Any]]), archived: [], models: try models())
        #expect(SideChatModelMenus.origin(reading.modelHelp) == "None is picked for this project, so it is the one last picked for any side chat.")
        #expect(SideChatModelMenus.origin("The model for this project’s side chats, from the next question.").isEmpty)
    }

    // MARK: By its channel alone

    /// Send, Stop, Continue and take-back of a side chat go by `SideChatRequests` alone: on the kept copy they are
    /// refused with the sentence and nothing is kept, where an ordinary conversation's Stop waits in the Outbox.
    @Test func aSideChatsSendAndStopNeverGoThroughTheOrdinarySender() async throws {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-side-chat-view-\(UUID().uuidString)"))
        defer { try? folder.remove() }
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store)
        let session = AppSession()
        session.start(CachedTransport(store.cache, outbox: outbox), as: .connected(.home))
        try await eventually { session.engine.status == .connected }
        let side = ConversationSends.of(id, sideChat: true, session: session, attachedNow: { true })
        #expect(await side.ask("A question", attachments: [], steer: false) == unreachable)
        #expect(await side.stop() == unreachable)
        #expect(await side.resume() == unreachable)
        #expect(await side.withdraw(4) == unreachable)
        #expect(outbox.items.isEmpty && session.engine.outgoing.isEmpty)
        // The same Stop of an ordinary conversation is the Outbox's to keep: what the side chat's must never be.
        let ordinary = ConversationSends.of(id, sideChat: false, session: session, attachedNow: { true })
        let kept = await ordinary.stop()
        #expect(kept == nil)
        #expect(outbox.items.map(\.method) == ["abort"])

        // On the live channel: `submit` with no `mode` (a follow-up) unless steered, never through the client's sender.
        let wire = SideChatWire()
        session.start(wire, as: .connected(.home))
        let live = ConversationSends.of(id, sideChat: true, session: session, attachedNow: { true })
        let picture: [String: Any] = ["kind": "image", "name": "Photo", "mimeType": "image/png", "data": "AA=="]
        #expect(await live.ask("What is left?", attachments: [picture], steer: false) == nil)
        #expect(await live.ask("And this", attachments: [], steer: true) == nil)
        #expect(await live.stop() == nil)
        #expect(await live.resume() == nil)
        #expect(await live.withdraw(22) == nil)
        let sent = wire.sent.filter { $0.method != "conversations.shown" && $0.method != "engine.info" }
        #expect(sent.map(\.method) == ["submit", "submit", "abort", "continue", "withdraw"])
        #expect(sent[0].params["mode"] == nil && sent[0].int("id") == id && (sent[0].params["attachments"] as? [[String: Any]])?.count == 1)
        #expect(sent[1].params["mode"] as? String == "steer")
        #expect(session.engine.outgoing.isEmpty)
        wire.refusal = "The Mac's own reason."
        #expect(await live.stop() == "The Mac's own reason.")
        #expect(await live.ask("Refused", attachments: [], steer: false) == "The Mac's own reason.")
        // Too much to send is refused before anything goes, so that it all stays in the field.
        let count = wire.sent.count
        #expect(await live.ask(String(repeating: "a", count: TypedTextLimit.bytes + 1), attachments: [], steer: false)?.contains("1 MB") == true)
        #expect(await live.ask("", attachments: Array(repeating: picture, count: ShareLimits.attachments + 1), steer: false) == ConversationFileSelection.countRefusal)
        #expect(wire.sent.count == count)
    }

    // MARK: Send to the Orchestrator

    @Test func sendToTheOrchestratorGoesToTheProjectsConversation() async throws {
        let wire = SideChatWire(project: ["conversation": 9])
        let session = AppSession()
        session.start(wire, as: .connected(.home))
        try await eventually { session.engine.status == .connected && !session.engine.projects.isEmpty }
        let items = try JSONDecoder().decode([Item].self, from: Data("""
        [{"id":1,"kind":"user","text":"What is Atlas waiting on?"},{"id":2,"kind":"assistant","text":"The review.","stop":"stop"}]
        """.utf8))
        let text = try #require(SideChatSend.text(for: 2, in: items))
        #expect(await SideChatToOrchestrator.send(text, project: "p-1", in: session) == nil)
        let submit = try #require(wire.requests("submit").last)
        #expect(submit.int("id") == 9 && submit.params["text"] as? String == "From the side chat:\n\nThe review.")
        #expect(wire.requests("projects.startFresh").isEmpty)

        // None yet: Start Fresh first, then the message to the conversation it made.
        wire.event(["event": "projects", "projects": [SideChatWire.projectJSON(["conversation": NSNull()])]])
        try await eventually { session.engine.projects.first?.conversation == nil }
        #expect(await SideChatToOrchestrator.send("What is Atlas waiting on?", project: "p-1", in: session) == nil)
        #expect(wire.requests("projects.startFresh").count == 1)
        #expect(wire.requests("submit").last?.int("id") == 77)

        // An archived project: nothing is sent.
        wire.event(["event": "projects", "projects": [SideChatWire.projectJSON(["archivedAt": 5])]])
        try await eventually { session.engine.projects.first?.archivedAt != nil }
        let before = wire.sent.count
        #expect(await SideChatToOrchestrator.send("Later", project: "p-1", in: session) == "Not sent to the orchestrator: this project is archived. Restore it first.")
        #expect(wire.sent.count == before)
    }

    // MARK: Put away and on screen (#1458's review)

    /// A side chat put away, read in the Archive, is any archived conversation there: counted in what the phone shows,
    /// so the sweep does not close it under the person; an open one stays out of the list.
    @Test func aPutAwaySideChatOnScreenIsNotClosedByTheSweep() async throws {
        let wire = SideChatWire()
        let session = AppSession()
        session.start(wire, as: .connected(.home))
        let engine = session.engine
        try await eventually { engine.status == .connected }
        let putAway = id + 1
        engine.openConversation(putAway)
        engine.openConversation(id)
        try await eventually { wire.requests("conversation.open").count == 2 }
        wire.event(["event": "library", "conversations": [Any](), "autoArchiveDays": NSNull(), "archived": [
            ["id": putAway, "title": "Side chat", "archivedAt": 0, "subChats": 0, "parent": NSNull(), "parentTitle": NSNull(), "sideChat": ["projectId": "p-1"]],
        ]])
        wire.event(["event": "conversation", "id": putAway, "reset": true, "items": [], "state": stateJSON(["archived": true]), "earlier": 0, "more": false])
        wire.event(["event": "conversation", "id": id, "reset": true, "items": [], "state": stateJSON(), "earlier": 0, "more": false])
        try await eventually { engine.open[putAway]?.state?.archived == true && engine.archived.contains { $0.id == putAway } && engine.open[id]?.state != nil }
        ConversationShown.appeared(putAway, in: engine)
        ConversationShown.appeared(id, in: engine)
        defer {
            ConversationShown.disappeared(putAway, in: engine)
            ConversationShown.disappeared(id, in: engine)
        }
        try await eventually { wire.requests("conversations.shown").contains { ($0.params["ids"] as? [Int] ?? []).contains(putAway) } }
        #expect(wire.requests("conversations.shown").allSatisfy { !($0.params["ids"] as? [Int] ?? []).contains(id) })
        engine.closeUnwanted(now: Date().addingTimeInterval(121))
        #expect(engine.open[putAway] != nil)
        #expect(!wire.requests("conversation.close").contains { $0.int("id") == putAway })
    }

    @Observable final class Reach { var attached = true }
}

/// A stand-in for a Mac that keeps what it is sent and answers each request as the engine does, or with `refusal`.
@MainActor
private final class SideChatWire: EngineTransport {
    let info: [String: Any]
    let project: [String: Any]
    var refusal: String?
    private(set) var sent: [DemoRequest] = []
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?

    init(info: [String: Any] = ["sideChat": 2], project: [String: Any] = [:]) {
        self.info = info
        self.project = project
    }

    static func projectJSON(_ fields: [String: Any]) -> [String: Any] {
        var json = HubRecordingTransport.projectJSON(conversation: 9)
        json.merge(fields) { $1 }
        return json
    }

    func requests(_ method: String) -> [DemoRequest] { sent.filter { $0.method == method } }

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        handler(.ready)
        event(["event": "projects", "projects": [Self.projectJSON(project)]])
    }

    func cancel() { handler = nil }

    func send(_ data: Data) {
        guard let request = DemoRequest(line: data) else { return }
        sent.append(request)
        if let refusal, request.method != "conversations.shown", request.method != "engine.info" {
            event(["id": request.id, "error": refusal])
            return
        }
        switch request.method {
        case "engine.info": event(["id": request.id, "result": info])
        case "submit": event(["id": request.id, "result": ["submissionId": 22]])
        case "projects.startFresh": event(["id": request.id, "result": ["conversation": 77]])
        default: event(["id": request.id, "result": [String: Any]()])
        }
    }

    func event(_ object: [String: Any]) { handler?(.received(DemoWorld.line(object))) }
}
