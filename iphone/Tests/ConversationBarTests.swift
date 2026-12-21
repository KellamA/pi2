import EngineKit
import Foundation
import PiModels
import Testing
@testable import pi2

/// A conversation's bar (#1358): what its context meter and Conversation menu offer, read as the Mac's hub panels read
/// it, with each refusal in the Mac's words, and the requests each item sends, as the Mac app sends them.
@MainActor
struct ConversationBarTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    private static let agentInfo = #""agent":{"model":{"provider":"demo","modelId":"demo-1"},"thinkingLevel":"low","cwd":"/p","access":"ask","agentId":"orch","parent":null}"#

    /// A conversation's state as the engine sends it, idle, with `fields` in place of its own.
    private func state(_ fields: String = "") throws -> ConversationState {
        let base = """
        {"busy":false,"partial":null,"retry":null,"tools":[],"failure":null,"queued":[],\(Self.agentInfo),
         "usage":{"cost":3.4,"tokens":1200000},"context":{"used":90000,"window":200000},"lastRequestInputTokens":12000,
         "compacting":false,"compactionError":null,"plan":null,"projectInstructions":null,"projectInstructionFiles":null,
         "title":null,"archived":null,"setup":null,"local":null}
        """
        var object = try #require(try JSONSerialization.jsonObject(with: Data(base.utf8)) as? [String: Any])
        let changes = try #require(try JSONSerialization.jsonObject(with: Data("{\(fields)}".utf8)) as? [String: Any])
        object.merge(changes) { $1 }
        return try JSONDecoder().decode(ConversationState.self, from: JSONSerialization.data(withJSONObject: object))
    }

    /// A row of the library, the orchestrator's unless `fields` (`,"agentId":"forge"`) say otherwise.
    private func summary(_ id: Int, _ fields: String = "") throws -> ConversationSummary {
        var object: [String: Any] = ["id": id, "title": "Plan the launch", "updatedAt": 0, "busy": false, "agentId": "orch", "parent": NSNull()]
        let changes = try #require(try JSONSerialization.jsonObject(with: Data("{\(fields.drop(while: { $0 == "," }))}".utf8)) as? [String: Any])
        object.merge(changes) { $1 }
        return try JSONDecoder().decode(ConversationSummary.self, from: JSONSerialization.data(withJSONObject: object))
    }

    private func agents() throws -> [AgentProfile] {
        try decode([AgentProfile].self, """
        [{"id":"orch","name":"Orchestrator","description":"","color":"violet","instructions":"","access":"ask","delegates":[],"createdAt":0,
          "model":{"provider":"anthropic","modelId":"opus"},"thinkingLevel":"high"},
         {"id":"forge","name":"Forge","description":"","color":"green","instructions":"","access":"ask","delegates":[],"createdAt":0}]
        """)
    }

    private func models() throws -> [ModelInfo] {
        try decode([ModelInfo].self, """
        [{"provider":"anthropic","providerName":"Anthropic","id":"opus","name":"Claude Opus 5.5","thinkingLevels":["low","medium","high"]},
         {"provider":"demo","providerName":"Demo","id":"demo-1","name":"Demo model","thinkingLevels":[]}]
        """)
    }

    private func project(conversation: Int? = 9, archived: Bool = false, orchestrator: String = "orch") throws -> ProjectRow {
        var json = HubRecordingTransport.projectJSON(conversation: conversation, archived: archived)
        json["orchestratorId"] = orchestrator
        return try JSONDecoder().decode(ProjectRow.self, from: JSONSerialization.data(withJSONObject: json))
    }

    private func reading(
        _ id: Int = 9, live: Bool = true, state: ConversationState?, items: [Item] = [], conversations: [ConversationSummary],
        archived: [ArchivedConversation] = [], projects: [ProjectRow]? = nil, inbox: [InboxItem] = [], outgoing: [OutgoingMessage] = []
    ) throws -> ConversationMenuReading {
        ConversationMenuReading.make(
            conversationID: id, live: live, state: state, items: items, conversations: conversations, archived: archived,
            projects: try projects ?? [project()], agents: try agents(), models: try models(),
            defaultModel: ModelRef(provider: "demo", modelId: "demo-1"), inbox: inbox, outgoing: outgoing
        )
    }

    /// A reading whose model belongs to `owner`, for a request.
    private func owned(_ owner: ConversationMenuReading.ModelOwner) -> ConversationMenuReading {
        var reading = ConversationMenuReading(conversationID: 9)
        reading.owner = owner
        return reading
    }

    /// A session on `transport`, once the client is connected and the projects event has come.
    private func connected(_ transport: any EngineTransport, as connection: AppSession.Connection = .connected(.home)) async throws -> AppSession {
        let session = AppSession()
        session.start(transport, as: connection)
        let end = Date(timeIntervalSinceNow: 30)
        while session.engine.status != .connected || session.engine.projects.isEmpty, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        try #require(session.engine.status == .connected)
        return session
    }

    // MARK: The context meter

    @Test func theMeterSaysWhatTheMacsSays() throws {
        let meter = ConversationMenuReading.meter(try state())
        #expect(meter.label == "45%")
        #expect(meter.fraction == 0.45)
        #expect(meter.lines == ["Context: 90k of 200k tokens", "Last request read 12k tokens", "This conversation: 1.2M · $3.40"])
        // With no window known, the tokens used; with no price, tokens alone.
        let unknown = ConversationMenuReading.meter(try state(#""context":{"used":3000,"window":null},"usage":{"cost":0,"tokens":3000},"lastRequestInputTokens":null"#))
        #expect(unknown.label == "3k")
        #expect(unknown.fraction == nil)
        #expect(unknown.lines == ["Context: 3k tokens", "This conversation: 3k tokens"])
        #expect(ConversationMeterLabel.symbol(0.45) == "gauge.with.dots.needle.50percent")
        #expect(ConversationMeterLabel.symbol(0.95) == "gauge.with.dots.needle.100percent")
        // No meter before the conversation's state has come.
        #expect(try reading(state: nil, conversations: [summary(9, #","projectId":"p-1","orchestrator":"current""#)]).meter == nil)
    }

    /// The orchestrator's current conversation is started afresh by its project, after asking, and is not forked; any
    /// other has a fresh context of its own and Fork From Last Answer.
    @Test func startFreshIsTheProjectsForItsCurrentConversation() throws {
        let current = try summary(9, #","projectId":"p-1","orchestrator":"current""#)
        var bar = try reading(state: state(), conversations: [current])
        #expect(bar.fresh == .project(id: "p-1", orchestrator: "Orchestrator", conversation: 9, orchestratorID: "orch"))
        #expect(bar.freshRefusal == nil)
        #expect(bar.summaryRefusal == nil)

        // Each refusal the engine would give, said before it is chosen (docs/projects.md, 6.5).
        let inbox = try decode([InboxItem].self, """
        [{"id":"i1","kind":"approval","conversationId":9,"callId":"c","tool":"bash","arguments":{},"question":null,
          "title":"Run npm test","agentName":"Orchestrator","rootConversationId":9,"createdAt":0}]
        """)
        #expect(try reading(state: state(), conversations: [current], inbox: inbox).freshRefusal == "Answer what the orchestrator is waiting for first.")
        #expect(try reading(state: state(#""queued":[{"id":4,"mode":"steer","text":"And this"}]"#), conversations: [current]).freshRefusal
                == "Send or take back your queued message first.")
        #expect(try reading(state: state(), conversations: [current], outgoing: [OutgoingMessage(id: "r1", summary: "Hi")]).freshRefusal
                == "Send or take back your queued message first.")
        #expect(try reading(state: state(#""busy":true"#), conversations: [current]).freshRefusal == "The orchestrator is answering. Let it finish, or stop it, first.")
        #expect(try reading(state: state(), conversations: [current], projects: [project(archived: true)]).freshRefusal == "This project is archived. Restore it first.")

        // Out of reach, nothing is offered, and each says why: nothing goes to the Outbox.
        bar = try reading(live: false, state: state(), conversations: [current])
        #expect(bar.freshRefusal == ConversationMenuReading.notLive)
        #expect(bar.summaryRefusal == ConversationMenuReading.notLive)
    }

    @Test func anEarlierConversationIsNotSummarisedStartedAfreshOrForked() throws {
        let earlier = try summary(5, #","projectId":"p-1","orchestrator":"earlier""#)
        let answer = try decode(Item.self, #"{"id":71,"kind":"assistant","text":"Done.","stop":"stop"}"#)
        let bar = try reading(5, state: state(), items: [answer], conversations: [earlier])
        #expect(bar.fresh == .context)
        #expect(bar.summaryRefusal == "This is an earlier conversation with the orchestrator. Write in the current one.")
        #expect(bar.freshRefusal == bar.summaryRefusal)
        #expect(bar.forkRefusal == "A project has one conversation with its orchestrator. To begin it again, use Start Fresh…")
    }

    @Test func anAgentsConversationForksFromItsLastFinishedAnswer() throws {
        let forge = try summary(30, #","agentId":"forge","projectId":"p-1""#)
        let items = try decode([Item].self, """
        [{"id":70,"kind":"assistant","text":"First.","stop":"stop"},{"id":71,"kind":"user","text":"More"},
         {"id":72,"kind":"assistant","text":"Second.","stop":"stop"},{"id":73,"kind":"assistant","text":"Cut","stop":"aborted"}]
        """)
        var bar = try reading(30, state: state(), items: items, conversations: [forge])
        #expect(bar.lastAnswer == 72)
        #expect(bar.forkRefusal == nil)
        #expect(bar.freshRefusal == nil)
        bar = try reading(30, state: state(), conversations: [forge])
        #expect(bar.forkRefusal == "There is no finished answer to fork from yet.")
        // Summarising waits while a summary is being made, and an archived conversation is restored first.
        #expect(try reading(30, state: state(#""compacting":true"#), conversations: [forge]).summaryRefusal == "Earlier messages are being summarised now.")
        #expect(try reading(30, state: state(#""archived":true"#), conversations: [forge]).summaryRefusal == "This conversation is archived. Restore it to carry on.")
    }

    // MARK: The Conversation menu

    @Test func aSubChatHasItsParent() throws {
        let parent = try summary(9, #","projectId":"p-1","orchestrator":"current""#)
        let sub = try summary(338, #","agentId":"forge","parent":9,"projectId":"p-1""#)
        #expect(try reading(338, state: state(), conversations: [parent, sub]).parent == 9)
        // A sub-chat of an archived conversation is in no list: its state names the parent.
        let subState = try state(#""agent":{"model":null,"thinkingLevel":null,"cwd":"/p","access":"ask","agentId":"forge","parent":12}"#)
        #expect(try reading(338, state: subState, conversations: []).parent == 12)
        #expect(try reading(9, state: state(), conversations: [parent, sub]).parent == nil)
    }

    /// In a project the model and thinking are the agent's, for all its conversations, as the Mac's hub changes them; in
    /// a chat the conversation's own, with its web switch.
    @Test func theModelIsTheAgentsInAProjectAndTheChatsOwnInAChat() throws {
        let forge = try summary(30, #","agentId":"forge","projectId":"p-1""#)
        var bar = try reading(30, state: state(), conversations: [forge])
        #expect(bar.owner == .agent(id: "forge", name: "Forge"))
        // Forge has no model of its own: the default for agents, ticked nowhere.
        #expect(bar.selectedModel == nil)
        #expect(bar.modelName == "Demo model")
        #expect(bar.thinkingLevels.isEmpty)
        #expect(bar.web == nil)
        let orchestrator = try reading(state: state(), conversations: [summary(9, #","projectId":"p-1","orchestrator":"current""#)])
        #expect(orchestrator.owner == .agent(id: "orch", name: "Orchestrator"))
        #expect(orchestrator.modelName == "Claude Opus 5.5")
        #expect(orchestrator.thinkingLevels == ["low", "medium", "high"])
        #expect(orchestrator.thinkingLevel == "high")
        #expect(ConversationModelMenu.thinkingTitle(orchestrator) == "Thinking: High")

        let chatState = try state(#""chat":true,"web":false,"agent":{"model":{"provider":"anthropic","modelId":"opus"},"thinkingLevel":null,"cwd":"/c","access":"ask","agentId":null,"parent":null}"#)
        let chat = try decode(ConversationSummary.self, #"{"id":223,"title":"Trip ideas","updatedAt":0,"busy":false,"agentId":null,"parent":null,"chat":true}"#)
        bar = try reading(223, state: chatState, conversations: [chat])
        #expect(bar.owner == .conversation)
        #expect(bar.selectedModel == ModelRef(provider: "anthropic", modelId: "opus"))
        #expect(bar.thinkingLevel == nil)
        #expect(ConversationModelMenu.thinkingTitle(bar) == "Thinking")
        #expect(bar.web == false)
        #expect(bar.fresh == .context)
        // Nothing to choose before the chat's state has come.
        #expect(try reading(223, state: nil, conversations: [chat]).owner == nil)
    }

    /// The hub's title changes the orchestrator's model and thinking, as the Mac's hub bar does.
    @Test func theHubsTitleChangesTheOrchestrator() throws {
        let hub = try #require(ConversationMenuReading.orchestrator(of: project(), live: true, agents: agents(), models: models(), defaultModel: nil))
        #expect(hub.owner == .agent(id: "orch", name: "Orchestrator"))
        #expect(hub.selectedModel == ModelRef(provider: "anthropic", modelId: "opus"))
        #expect(hub.thinkingLevels == ["low", "medium", "high"])
        #expect(try ConversationMenuReading.orchestrator(of: project(orchestrator: "nobody"), live: true, agents: agents(), models: models(), defaultModel: nil) == nil)
        #expect(try ConversationMenuReading.orchestrator(of: project(), live: false, agents: agents(), models: models(), defaultModel: nil)?.live == false)
    }

    /// A model that ran on the Mac and is not set up there now is held, not passed by (#1736): the menu still names it,
    /// as it always has, ticks nothing in its place, and says to choose another.
    @Test func aModelThatRanOnTheMacAndIsGoneSaysToChooseAnother() throws {
        let held = ModelRef(provider: "local", modelId: "qwen3-8b")
        let chatState = try state(#""chat":true,"web":false,"agent":{"model":{"provider":"local","modelId":"qwen3-8b"},"thinkingLevel":null,"cwd":"/c","access":"ask","agentId":null,"parent":null}"#)
        let chat = try decode(ConversationSummary.self, #"{"id":223,"title":"Trip ideas","updatedAt":0,"busy":false,"agentId":null,"parent":null,"chat":true}"#)
        let bar = try reading(223, state: chatState, conversations: [chat])
        #expect(bar.selectedModel == held && bar.modelName == "qwen3-8b" && bar.modelHeld)
        #expect(LocalModelGone.phoneMenuNote == "Not set up on your Mac now. Choose another model.")
        // The default for agents held on it: an agent with none of its own says so too.
        let hub = try #require(ConversationMenuReading.orchestrator(of: project(), live: true, agents: agents().map { agent in
            var agent = agent
            agent.model = nil
            return agent
        }, models: models(), defaultModel: held))
        #expect(hub.selectedModel == nil && hub.modelName == "qwen3-8b" && hub.modelHeld)
        // Any other model not offered keeps its own words, and one the Mac lists says nothing.
        let other = try state(#""chat":true,"web":false,"agent":{"model":{"provider":"gone","modelId":"qwen3-8b"},"thinkingLevel":null,"cwd":"/c","access":"ask","agentId":null,"parent":null}"#)
        #expect(try !reading(223, state: other, conversations: [chat]).modelHeld)
        let listed = try #require(ConversationMenuReading.orchestrator(of: project(), live: true, agents: agents(), models: models(), defaultModel: held))
        #expect(!listed.modelHeld, "the orchestrator's own model is one the Mac lists")
    }

    @Test func freshConversationsLinkEachOther() throws {
        let old = try summary(5, #","projectId":"p-1","orchestrator":"earlier""#)
        let new = try summary(9, #","projectId":"p-1","orchestrator":"current","freshFrom":5"#)
        let fromNew = ConversationMenuReading.links(9, summary: new, conversations: [old, new], archived: [])
        #expect(fromNew.map(\.id) == [5])
        #expect(fromNew.first?.text == "Started fresh from an earlier conversation with the orchestrator")
        let fromOld = ConversationMenuReading.links(5, summary: old, conversations: [old, new], archived: [])
        #expect(fromOld.map(\.id) == [9])
        #expect(fromOld.first?.text == "Continued in a fresh conversation")
        // A link to a conversation that is gone is not drawn; one in the Archive is.
        #expect(ConversationMenuReading.links(9, summary: new, conversations: [new], archived: []).isEmpty)
        let archived = try decode(ArchivedConversation.self, #"{"id":5,"title":"Old","archivedAt":0,"agentId":"orch","subChats":0,"parent":null,"parentTitle":null}"#)
        #expect(ConversationMenuReading.links(9, summary: new, conversations: [new], archived: [archived]).map(\.id) == [5])
    }

    @Test func anExportIsNamedAsTheMacNamesIt() throws {
        #expect(ConversationMenuReading.exportName("Plan the launch") == "Plan the launch")
        #expect(ConversationMenuReading.exportName(nil) == "Conversation")
        #expect(ConversationMenuReading.exportName("a/b: c") == "a-b- c")
        #expect(ConversationMenuReading.exportName(String(repeating: "x", count: 80)).count == 60)
        let file = ConversationExportFile(text: "# Plan", name: "Plan the launch", format: .markdown)
        #expect(file.fileName == "Plan the launch.md")
        #expect(file.type.conforms(to: .plainText))
        #expect(file.itemProvider().suggestedName == "Plan the launch.md")
        let json = ConversationExportFile(text: "{}", name: "Plan", format: .json)
        #expect(json.fileName == "Plan.json")
        #expect(json.type == .json)
        #expect(json.itemProvider().hasItemConformingToTypeIdentifier("public.json"))
    }

    @Test func aChatWithTheWebOffSaysSoAboveItsField() throws {
        let off = ConversationStatus.make(
            conversationID: 223, state: try state(#""chat":true,"web":false"#), agentName: nil, outgoing: [], connected: true,
            inbox: [], needs: [], archivedInLibrary: false, models: []
        )
        #expect(off.banners.map(\.id) == ["web-off"])
        #expect(off.banners.first?.text == "The web is off for this chat. Answers come from what the model already knows.")
        let on = ConversationStatus.make(
            conversationID: 223, state: try state(#""chat":true,"web":true"#), agentName: nil, outgoing: [], connected: true,
            inbox: [], needs: [], archivedInLibrary: false, models: []
        )
        #expect(on.banners.isEmpty)
    }

    @Test func aRefusalIsSaidWithItsFirstSentenceAsTheTitle() {
        #expect(ConversationMenuProblem.title("Not summarised. The demo does not do it.") == "Not summarised.")
        #expect(ConversationMenuProblem.message("Not summarised. The demo does not do it.") == "The demo does not do it.")
        #expect(ConversationMenuProblem.title("Not summarised.") == "Not summarised.")
        #expect(ConversationMenuProblem.message("Not summarised.") == "")
    }

    // MARK: Put away (#1358's review, point 1)

    /// An archived conversation's model is not changed from the phone, whosever it is; what the engine refuses in the
    /// Archive is said, not offered. Export stays.
    @Test func anArchivedConversationIsNotGivenAModelStartedAfreshOrForked() throws {
        let answer = try decode(Item.self, #"{"id":71,"kind":"assistant","text":"Done.","stop":"stop"}"#)
        let forgeState = try state(#""agent":{"model":null,"thinkingLevel":null,"cwd":"/p","access":"ask","agentId":"forge","parent":null},"archived":true"#)
        let archived = try decode(ArchivedConversation.self, #"{"id":30,"title":"Old work","archivedAt":0,"agentId":"forge","subChats":0,"parent":null,"parentTitle":null,"projectId":"p-1"}"#)
        var bar = try reading(30, state: forgeState, items: [answer], conversations: [], archived: [archived])
        #expect(bar.owner == nil)
        #expect(bar.modelUnavailable == ConversationMenuReading.restoreToChange)
        #expect(bar.modelShown == "Model: Demo model")
        #expect(bar.freshRefusal == ConversationMenuReading.archivedWords)
        #expect(bar.forkRefusal == ConversationMenuReading.archivedWords)
        #expect(bar.summaryRefusal == ConversationMenuReading.archivedWords)
        #expect(bar.exportName == "Old work")

        // Its agent gone: the same.
        let gone = try decode(ArchivedConversation.self, #"{"id":30,"title":"Old work","archivedAt":0,"agentId":"gone","subChats":0,"parent":null,"parentTitle":null,"projectId":"p-1"}"#)
        let goneState = try state(#""agent":{"model":null,"thinkingLevel":null,"cwd":"/p","access":"ask","agentId":"gone","parent":null},"archived":true"#)
        bar = try reading(30, state: goneState, conversations: [], archived: [gone])
        #expect(bar.owner == nil)
        #expect(bar.modelUnavailable == ConversationMenuReading.restoreToChange)

        // In the library, a project's conversation whose agent is not known: no model of its own is offered either.
        let unknown = try summary(32, #","agentId":"gone","projectId":"p-1""#)
        bar = try reading(32, state: state(#""agent":{"model":null,"thinkingLevel":null,"cwd":"/p","access":"ask","agentId":"gone","parent":null}"#), conversations: [unknown])
        #expect(bar.owner == nil)
        #expect(bar.modelUnavailable == ConversationMenuReading.agentUnknown)

        // A sub-chat of an archived conversation is in no list; its state says it is put away.
        bar = try reading(338, state: forgeState, items: [answer], conversations: [])
        #expect(bar.freshRefusal == ConversationMenuReading.archivedWords)
        #expect(bar.forkRefusal == ConversationMenuReading.archivedWords)

        // A side chat put away: not forked, no model line (its model is chosen in its sheet, #1364), no web switch.
        let side = try decode(ArchivedConversation.self, #"{"id":40,"title":"Aside","archivedAt":0,"agentId":"orch","subChats":0,"parent":null,"parentTitle":null,"sideChat":{"projectId":"p-1"}}"#)
        bar = try reading(40, state: state(#""archived":true,"web":true"#), items: [answer], conversations: [], archived: [side])
        #expect(bar.forkRefusal == ConversationMenuReading.sideChatFork)
        #expect(bar.owner == nil)
        #expect(bar.modelUnavailable == nil && bar.modelShown == nil)
        #expect(bar.web == nil)

        // A conversation of an archived project is not forked either, as the engine refuses it.
        let forge = try summary(31, #","agentId":"forge","projectId":"p-1""#)
        bar = try reading(31, state: state(), items: [answer], conversations: [forge], projects: [project(archived: true)])
        #expect(bar.forkRefusal == ConversationMenuReading.projectArchived)
    }

    // MARK: The connection an action was asked on (point 2)

    /// A request goes only on the connection its menu or prompt was opened on, while that is the live one: not on a
    /// connection that came after it, not while the Mac is out of reach, not to the phone's kept copy, and nothing is kept.
    @Test func anActionIsSentOnlyOnTheConnectionItWasAskedOn() async throws {
        let first = BarRecordingTransport()
        let session = try await connected(first)
        let channel = try #require(ConversationMenuRequests.channel(in: session))
        #expect(channel === first)
        let asked = ConversationMenuRequests(session: session, conversationID: 9, channel: channel)
        #expect(await asked.summarise() == nil)
        #expect(first.sent.map(\.method) == ["conversation.compact"])

        // The Mac out of reach, on the same transport: refused, nothing sent.
        session.connection = .outOfReach(lastSeen: nil)
        #expect(ConversationMenuRequests.channel(in: session) == nil)
        #expect(await asked.summarise() == "Not summarised. \(ConversationMenuRequests.notOnItsConnection)")
        #expect(await asked.freshContext(note: "n") == "Not started afresh. \(ConversationMenuRequests.notOnItsConnection)")
        #expect(await asked.export(.markdown) == .refused("Not exported. \(ConversationMenuRequests.notOnItsConnection)"))
        #expect(first.sent.count == 1)

        // Another connection now: what was asked on the first is not sent on it.
        let second = BarRecordingTransport()
        session.start(second, as: .connected(.relay))
        let end = Date(timeIntervalSinceNow: 30)
        while session.engine.status != .connected || session.engine.transport !== second, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        #expect(ConversationMenuRequests.channel(in: session) === second)
        #expect(await asked.setWeb(false) == "The web was not turned off. \(ConversationMenuRequests.notOnItsConnection)")
        #expect(await asked.startFresh(project: "p-1", conversation: 9, orchestrator: "orchestrator-1").refusal
                == "Not started afresh. \(ConversationMenuRequests.notOnItsConnection)")
        #expect(await asked.fork(at: 72).refusal == "Not forked. \(ConversationMenuRequests.notOnItsConnection)")
        #expect(second.sent.isEmpty && first.sent.count == 1)
        // Asked with no live connection at all: refused.
        #expect(await ConversationMenuRequests(session: session, conversationID: 9, channel: nil).summarise() != nil)
        #expect(second.sent.isEmpty)

        // The phone's kept copy is never a connection to send on, whatever the bar says: nothing reaches it to be kept.
        var writes = 0
        let cached = CachedTransport(StateCache()) { _, _ in
            writes += 1
            return .refused("kept")
        }
        let away = AppSession()
        away.start(cached, as: .connected(.home))
        // Once the kept copy is ready, the client is connected on it as on any transport: only the bar's own exclusion of
        // it keeps a request from reaching it.
        let ready = Date(timeIntervalSinceNow: 30)
        while away.engine.status != .connected, Date() < ready { try await Task.sleep(for: .milliseconds(20)) }
        try #require(away.engine.status == .connected)
        #expect(ConversationMenuRequests.channel(in: away) == nil)
        let fromCache = ConversationMenuRequests(session: away, conversationID: 9, channel: cached)
        #expect(await fromCache.summarise() != nil)
        #expect(await fromCache.setModel(ModelRef(provider: "demo", modelId: "demo-1"), for: owned(.conversation)) != nil)
        #expect(writes == 0)
    }

    // MARK: Start Fresh's question (point 3)

    /// Start Fresh is asked for one conversation with one orchestrator: confirmed once either has changed, nothing is sent.
    @Test func startFreshIsSentOnlyForTheConversationItAskedAbout() async throws {
        let transport = BarRecordingTransport()
        let session = try await connected(transport)
        let requests = ConversationMenuRequests(session: session, conversationID: 9)
        #expect(ConversationMenuReading.freshStands(project: "p-1", conversation: 9, orchestrator: "orchestrator-1", in: session.engine.projects))
        #expect(!ConversationMenuReading.freshStands(project: "p-1", conversation: 9, orchestrator: "someone-else", in: session.engine.projects))
        #expect(!ConversationMenuReading.freshStands(project: "p-2", conversation: 9, orchestrator: "orchestrator-1", in: session.engine.projects))

        // Another orchestrator than the one asked about: refused here.
        let other = await requests.startFresh(project: "p-1", conversation: 9, orchestrator: "someone-else")
        #expect(other.refusal == "Not started afresh. \(ConversationMenuRequests.freshChanged)")
        // The Mac started afresh meanwhile: the question was for conversation 9, which is no longer the current one.
        transport.startedFresh(12)
        let end = Date(timeIntervalSinceNow: 30)
        while session.engine.projects.first?.conversation != 12, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        #expect(!ConversationMenuReading.freshStands(project: "p-1", conversation: 9, orchestrator: "orchestrator-1", in: session.engine.projects))
        let stale = await requests.startFresh(project: "p-1", conversation: 9, orchestrator: "orchestrator-1")
        #expect(stale.refusal == "Not started afresh. \(ConversationMenuRequests.freshChanged)")
        #expect(transport.sent.isEmpty)
        // Asked about the conversation that is current now, it goes.
        #expect(await requests.startFresh(project: "p-1", conversation: 12, orchestrator: "orchestrator-1").refusal == nil)
        #expect(transport.sent.map(\.method) == ["projects.startFresh"])
    }

    // MARK: The export's share sheet (point 4)

    /// An exported transcript is shown only for the export still awaited, in the session that asked, on the screen that
    /// asked: one that comes after the session ended, the screen went or another export was asked for is shown nowhere.
    @Test func anExportIsShownOnlyInTheSessionAndOnTheScreenThatAskedForIt() {
        let hold = ConversationExportHold()
        var ticket = hold.begin(paired: false)
        var shown = hold.take(ticket, sessionOpen: { true }, active: { true }, showing: true)
        #expect(shown)
        shown = hold.take(ticket, sessionOpen: { true }, active: { true }, showing: true)
        #expect(!shown, "an answer is shown once")

        ticket = hold.begin(paired: false)
        hold.drop() // the session ended, the screen went, or pi² went to the background
        shown = hold.take(ticket, sessionOpen: { true }, active: { true }, showing: true)
        #expect(!shown)

        ticket = hold.begin(paired: false)
        shown = hold.take(ticket, sessionOpen: { false }, active: { true }, showing: true)
        #expect(!shown, "the session that asked has ended")
        ticket = hold.begin(paired: false)
        shown = hold.take(ticket, sessionOpen: { true }, active: { true }, showing: false)
        #expect(!shown, "the screen that asked no longer shows")

        let older = hold.begin(paired: false)
        let newer = hold.begin(paired: false)
        shown = hold.take(older, sessionOpen: { true }, active: { true }, showing: true)
        #expect(!shown, "a later export was asked for")
        shown = hold.take(newer, sessionOpen: { true }, active: { true }, showing: true)
        #expect(shown)
    }

    // MARK: The export's name (point 5)

    @Test func anExportsNameIsOneFileNameOfBoundedBytes() {
        let pathLike = ConversationMenuReading.exportName("../../etc/passwd")
        #expect(!pathLike.contains("/") && !pathLike.hasPrefix("."))
        #expect(pathLike == "-..-etc-passwd")
        #expect(ConversationMenuReading.exportName(#"C:\Users\x"#) == "C--Users-x")

        let title = String(repeating: "会話の記録", count: 30)
        let long = ConversationMenuReading.exportName(title)
        #expect(long.utf8.count <= ConversationMenuReading.exportNameBytes)
        #expect(long.utf8.count > ConversationMenuReading.exportNameBytes - 4, "cut at the last whole letter that fits")
        #expect(title.hasPrefix(long))
        let emoji = ConversationMenuReading.exportName(String(repeating: "👩‍👩‍👧‍👦", count: 20))
        #expect(emoji.utf8.count <= ConversationMenuReading.exportNameBytes && !emoji.isEmpty)
        #expect(emoji.allSatisfy { $0 == "👩‍👩‍👧‍👦" }, "no family is cut in half")

        #expect(ConversationMenuReading.exportName(".....") == "Conversation")
        #expect(ConversationMenuReading.exportName(" . .hidden") == "hidden")
        #expect(ConversationMenuReading.exportName("Plan\u{0}\u{7}\nnext") == "Plan   next")
        #expect(ConversationMenuReading.exportName("\u{1B}[31mred").unicodeScalars.allSatisfy { !CharacterSet.controlCharacters.contains($0) })
        #expect(ConversationMenuReading.exportName("invoice\u{202E}fdp.exe") == "invoicefdp.exe", "no mark turns the name right to left")
        #expect(ConversationMenuReading.exportName("a\u{061C}b\u{200E}c\u{200F}d") == "abcd", "nor the Arabic letter, left-to-right or right-to-left mark")
    }

    // MARK: The last round (#1358's second review)

    /// Put away, a conversation's model is shown as it is, not offered: the Archive names the agent it was started with,
    /// which can be a template whose project copy is kept apart. Nothing about the model can be sent from there.
    @Test func aConversationPutAwayShowsItsModelAndSendsNothingForIt() async throws {
        let agents = try decode([AgentProfile].self, """
        [{"id":"scout-template","name":"Scout","description":"","color":"green","instructions":"","access":"ask","delegates":[],"createdAt":0},
         {"id":"scout-p1","name":"Scout","description":"","color":"green","instructions":"","access":"ask","delegates":[],"createdAt":0,"projectId":"p-1"}]
        """)
        func bar(_ id: Int, state: ConversationState, archived: [ArchivedConversation]) throws -> ConversationMenuReading {
            ConversationMenuReading.make(
                conversationID: id, live: true, state: state, items: [], conversations: [], archived: archived, projects: [try project()],
                agents: agents, models: try models(), defaultModel: nil, inbox: [], outgoing: []
            )
        }
        // An archived conversation carried over: its row names the template.
        let row = try decode(ArchivedConversation.self, #"{"id":30,"title":"Old work","archivedAt":0,"agentId":"scout-template","subChats":0,"parent":null,"parentTitle":null,"projectId":"p-1"}"#)
        let archivedState = try state(#""agent":{"model":{"provider":"anthropic","modelId":"opus"},"thinkingLevel":"high","cwd":"/p","access":"ask","agentId":"scout-template","parent":null},"archived":true"#)
        let carried = try bar(30, state: archivedState, archived: [row])
        #expect(carried.owner == nil)
        #expect(carried.modelUnavailable == ConversationMenuReading.restoreToChange)
        #expect(carried.modelShown == "Model: Claude Opus 5.5 · Thinking: High")
        // A sub-chat whose parent is in the Archive and not in the library, its own state not saying it is put away.
        let parent = try decode(ArchivedConversation.self, #"{"id":12,"title":"Parent","archivedAt":0,"agentId":"orch","subChats":1,"parent":null,"parentTitle":null,"projectId":"p-1"}"#)
        let subState = try state(#""agent":{"model":null,"thinkingLevel":null,"cwd":"/p","access":"ask","agentId":"scout-p1","parent":12}"#)
        let sub = try bar(338, state: subState, archived: [parent])
        #expect(sub.owner == nil)
        #expect(sub.modelUnavailable == ConversationMenuReading.restoreToChange)
        #expect(sub.freshRefusal == ConversationMenuReading.archivedWords)

        // Asked anyway, neither sends anything.
        let transport = BarRecordingTransport()
        let session = try await connected(transport)
        for reading in [carried, sub] {
            let requests = ConversationMenuRequests(session: session, conversationID: reading.conversationID)
            #expect(await requests.setModel(ModelRef(provider: "anthropic", modelId: "opus"), for: reading) == "The model was not changed. \(ConversationMenuReading.restoreToChange)")
            #expect(await requests.setThinking("low", for: reading) == "The thinking level was not changed. \(ConversationMenuReading.restoreToChange)")
        }
        #expect(transport.sent.isEmpty)
    }

    /// The connection's own word is read as each request goes: the session's mirror still saying connected on the same
    /// transport does not let a request through once the connection says it is not attached.
    @Test func aRequestAsksTheConnectionItselfAsItGoes() async throws {
        let transport = BarRecordingTransport()
        let session = try await connected(transport)
        var attached = true
        let requests = ConversationMenuRequests(session: session, conversationID: 9, attachedNow: { attached })
        #expect(await requests.summarise() == nil)
        attached = false
        #expect(ConversationMenuRequests.channel(in: session) === transport, "the mirror still says connected")
        #expect(await requests.summarise() == "Not summarised. \(ConversationMenuRequests.notOnItsConnection)")
        #expect(await requests.export(.json) == .refused("Not exported. \(ConversationMenuRequests.notOnItsConnection)"))
        let goneNow = ConversationMenuRequests.liveNow(in: session, attachedNow: { attached })
        #expect(!goneNow, "Parent and Open look at it as they act")
        #expect(transport.sent.map(\.method) == ["conversation.compact"])
        attached = true
        let backNow = ConversationMenuRequests.liveNow(in: session, attachedNow: { attached })
        #expect(backNow)
    }

    /// Start Fresh is offered for the conversation shown only while the project names it as its current one.
    @Test func startFreshIsOfferedOnlyOnTheProjectsCurrentConversation() throws {
        let shown = try summary(9, #","projectId":"p-1","orchestrator":"current""#)
        let newer = try reading(state: state(), conversations: [shown], projects: [project(conversation: 12)])
        #expect(newer.fresh == .project(id: "p-1", orchestrator: "Orchestrator", conversation: 9, orchestratorID: "orch"))
        #expect(newer.freshRefusal == ConversationMenuReading.newerConversation)
        #expect(try reading(state: state(), conversations: [shown]).freshRefusal == nil)
    }

    /// pi² stops being active: the export waited for is dropped, an answer after it shows nothing, and whether pi² is
    /// active and the session open are asked as the answer comes.
    @Test func anExportWaitedForIsDroppedWhenPiIsNotActive() {
        let hold = ConversationExportHold()
        var ticket = hold.begin(paired: false)
        hold.phaseChanged(active: false)
        var shown = hold.take(ticket, sessionOpen: { true }, active: { true }, showing: true)
        #expect(!shown, "inactive drops it, and an answer coming after shows nothing")

        ticket = hold.begin(paired: false)
        hold.phaseChanged(active: true)
        var active = true
        var asked = 0
        active = false // pi² went inactive while the answer was on its way, with no change seen yet
        shown = hold.take(ticket, sessionOpen: { true }, active: { asked += 1; return active }, showing: true)
        #expect(!shown && asked == 1, "the phase is read as the answer comes")

        ticket = hold.begin(paired: false)
        var open = true
        open = false
        shown = hold.take(ticket, sessionOpen: { open }, active: { true }, showing: true)
        #expect(!shown, "the session is read as the answer comes")
    }

    // MARK: The third read (#1358)

    /// A model or thinking chosen from a menu drawn before the conversation was put away is not sent: the setters look at
    /// the conversation as it is now, and refuse rather than choose another owner. The hub's title is held to the same.
    @Test func aPickerDrawnBeforeTheConversationWasPutAwaySendsNothing() async throws {
        let transport = BarRecordingTransport()
        let session = try await connected(transport)
        let drawn = owned(.agent(id: "forge", name: "Forge"))
        let requests = ConversationMenuRequests(session: session, conversationID: 9)
        transport.archive(9)
        let end = Date(timeIntervalSinceNow: 30)
        while !session.engine.archived.contains(where: { $0.id == 9 }), Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        #expect(await requests.setModel(ModelRef(provider: "anthropic", modelId: "opus"), for: drawn) == "The model was not changed. \(ConversationMenuReading.restoreToChange)")
        #expect(await requests.setThinking("high", for: drawn) == "The thinking level was not changed. \(ConversationMenuReading.restoreToChange)")
        #expect(transport.sent.isEmpty)

        let hub = try #require(ConversationMenuReading.orchestrator(
            of: project(), live: true, agents: agents(), models: models(), defaultModel: nil, archived: session.engine.archived
        ))
        #expect(hub.owner == nil)
        #expect(hub.modelUnavailable == ConversationMenuReading.restoreToChange)
    }

    /// An export begun with a Mac paired is shown only while it still is: the pairing gone before the answer, nothing
    /// shows, though a phone not paired counts as open. The demo, never paired, still shows its export.
    @Test func anExportBegunPairedIsNotShownOnceThePairingIsGone() {
        let hold = ConversationExportHold()
        var ticket = hold.begin(paired: true)
        var shown = hold.take(ticket, paired: { false }, sessionOpen: { true }, active: { true }, showing: true)
        #expect(!shown, "the pairing ended before the answer")
        ticket = hold.begin(paired: true)
        shown = hold.take(ticket, paired: { true }, sessionOpen: { true }, active: { true }, showing: true)
        #expect(shown, "still paired, the session open")
        ticket = hold.begin(paired: false)
        shown = hold.take(ticket, paired: { false }, sessionOpen: { true }, active: { true }, showing: true)
        #expect(shown, "the demo's export, never paired, shows")
    }

    // MARK: The demo

    /// The demo answers the bar's export and a chat's web switch as the engine does, and says what it does not do.
    @Test func theDemoExportsAndSwitchesAChatsWeb() async throws {
        let transport = try #require(DemoTransport.recorded())
        transport.world.pace = 0.02
        let session = AppSession()
        session.start(transport, as: .demo)
        let engine = session.engine
        func eventually(_ condition: () -> Bool) async throws -> Bool {
            let end = Date(timeIntervalSinceNow: 30)
            while !condition() {
                if Date() > end { return false }
                try await Task.sleep(for: .milliseconds(20))
            }
            return true
        }
        #expect(try await eventually { !engine.projects.isEmpty })

        // A new chat's web switch starts on, as the chat settings say, and the bar turns it off.
        let chat = try #require(try await engine.call("conversation.create", ["chat": true])["id"]?.intValue)
        engine.openConversation(chat)
        #expect(try await eventually { engine.open[chat]?.state?.web == true })
        let chatBar = ConversationMenuRequests(session: session, conversationID: chat)
        #expect(await chatBar.setWeb(false) == nil)
        #expect(try await eventually { engine.open[chat]?.state?.web == false })
        #expect(await ConversationMenuRequests(session: session, conversationID: 338).setWeb(false) == "The web was not turned off. Only a chat has a web switch")

        // The transcript, with its title, the person's words and the agent's.
        let bar = ConversationMenuRequests(session: session, conversationID: 338)
        guard case .text(let markdown) = await bar.export(.markdown) else { Issue.record("not exported"); return }
        #expect(markdown.hasPrefix("# Time the walkthrough\n"))
        #expect(markdown.contains("## You"))
        guard case .text(let json) = await bar.export(.json) else { Issue.record("not exported as JSON"); return }
        let object = try #require(try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        #expect(object["title"] as? String == "Time the walkthrough")
        #expect((object["items"] as? [Any])?.isEmpty == false)

        // What the demo does not do is said, not done.
        #expect(await bar.freshContext(note: "")?.hasPrefix("Not started afresh. The demo does not do conversation.reset") == true)
    }

    // MARK: The banners, as the Mac sends them

    private func bannerRequest(
        _ method: String, params: [String: Any],
        send: (ConversationChannelRequests) async -> String?,
        seed: (DemoWorld) -> Void, check: (DemoWorld) throws -> Void
    ) async throws {
        let wire = BarRecordingTransport()
        let session = try await connected(wire)
        var attached = true
        let asked = ConversationChannelRequests(session: session, attachedNow: { attached })
        #expect(await send(asked) == nil)
        attached = false // The session mirror still says connected, but the channel would hold the request.
        #expect(await send(asked) == ConversationChannelRequests.notOnItsConnection)
        let request = try #require(wire.sent.first)
        #expect(wire.sent.map(\.method) == [method])
        #expect(NSDictionary(dictionary: request.params).isEqual(to: ["id": 338].merging(params) { _, value in value }))

        let demo = try #require(DemoTransport.recorded())
        let demoSession = try await connected(demo, as: .demo)
        defer { demo.cancel() }
        seed(demo.world)
        let refusal = await send(ConversationChannelRequests(session: demoSession, link: nil))
        try #require(refusal == nil)
        try check(demo.world)
    }

    @Test func tryAgainSendsTheSummaryNote() async throws {
        try await bannerRequest("conversation.compact", params: ["instructions": "Keep the dates"], send: {
            await $0.compact(338, instructions: "Keep the dates")
        }, seed: { world in
            world.changeState(of: 338) { $0["busy"] = false; $0["compactionError"] = "Summary failed"; $0["compactionErrorId"] = 71 }
        }, check: { world in
            #expect(world.conversations[338]?.state["compactionError"] is NSNull)
            #expect(world.conversations[338]?.items.last?["text"] as? String == "Earlier messages were summarized")
        })
    }

    @Test func dismissSendsTheSummaryErrorID() async throws {
        try await bannerRequest("conversation.dismissCompactionError", params: ["errorId": 71], send: {
            await $0.dismissCompactionError(338, errorId: 71)
        }, seed: { world in
            world.changeState(of: 338) { $0["compactionError"] = "Summary failed"; $0["compactionErrorId"] = 71 }
        }, check: { world in
            #expect(world.conversations[338]?.state["compactionError"] is NSNull)
            #expect(world.conversations[338]?.state["compactionErrorId"] is NSNull)
        })
    }

    @Test func carryOnSendsTheModelAndWait() async throws {
        let model = ModelRef(provider: "demo", modelId: "demo-1")
        try await bannerRequest("conversation.carryOn", params: ["model": ["provider": "demo", "modelId": "demo-1"], "since": 23.5], send: {
            await $0.carryOn(338, model: model, since: 23.5)
        }, seed: { world in
            world.changeState(of: 338) {
                $0["busy"] = true
                $0["limitWait"] = ["kind": "rate_limit", "since": 23.5, "until": 29, "told": false, "refusals": 1, "provider": "Other"]
            }
        }, check: { world in
            #expect(world.conversations[338]?.state["limitWait"] is NSNull)
            let agent = world.conversations[338]?.state["agent"] as? [String: Any]
            #expect(agent?["model"] as? [String: String] == ["provider": "demo", "modelId": "demo-1"])
            #expect(world.conversations[338]?.state["busy"] as? Bool == true)
        })
    }

    // MARK: The requests, as the Mac sends them

    @Test func eachItemSendsWhatTheMacSends() async throws {
        let transport = BarRecordingTransport()
        let session = try await connected(transport)
        let requests = ConversationMenuRequests(session: session, conversationID: 9)

        transport.results["conversation.export"] = ["text": "# Plan the launch"]
        #expect(await requests.export(.markdown) == .text("# Plan the launch"))
        #expect(await requests.summarise() == nil)
        #expect(await requests.summarise(note: "Keep the dates") == nil)
        #expect(await requests.freshContext(note: "Carry the plan") == nil)
        transport.results["projects.startFresh"] = ["conversation": 12]
        let fresh = await requests.startFresh(project: "p-1", conversation: 9, orchestrator: "orchestrator-1")
        #expect(fresh.conversation == 12 && fresh.refusal == nil)
        transport.results["conversation.fork"] = ["id": 40]
        #expect(await requests.fork(at: 72).conversation == 40)
        #expect(await requests.setWeb(false) == nil)
        let opus = ModelRef(provider: "anthropic", modelId: "opus")
        #expect(await requests.setModel(opus, for: owned(.agent(id: "forge", name: "Forge"))) == nil)
        #expect(await requests.setThinking("high", for: owned(.agent(id: "forge", name: "Forge"))) == nil)
        #expect(await requests.setModel(opus, for: owned(.conversation)) == nil)
        #expect(await requests.setThinking("low", for: owned(.conversation)) == nil)

        let sent = transport.sent
        try #require(sent.count == 11)
        #expect(sent.map(\.method) == [
            "conversation.export", "conversation.compact", "conversation.compact", "conversation.reset", "projects.startFresh",
            "conversation.fork", "conversation.configure", "agents.save", "agents.save", "conversation.configure", "conversation.configure",
        ])
        #expect(sent[0].params["id"] as? Int == 9 && sent[0].params["format"] as? String == "markdown")
        #expect(sent[1].params["id"] as? Int == 9 && sent[1].params["instructions"] == nil)
        #expect(sent[2].params["instructions"] as? String == "Keep the dates")
        #expect(sent[3].params["note"] as? String == "Carry the plan")
        #expect(sent[4].params["id"] as? String == "p-1")
        #expect(sent[4].params["conversation"] as? Int == 9)
        #expect(sent[4].params["orchestratorId"] as? String == "orchestrator-1")
        #expect(sent[5].params["id"] as? Int == 9 && sent[5].params["entryId"] as? Int == 72)
        #expect(sent[6].params["id"] as? Int == 9 && sent[6].params["web"] as? Bool == false)
        // The agent is saved with its id and name and the one setting changed: the engine keeps the rest.
        let agent = try #require(sent[7].params["agent"] as? [String: Any])
        #expect(agent["id"] as? String == "forge" && agent["name"] as? String == "Forge")
        #expect((agent["model"] as? [String: Any])?["modelId"] as? String == "opus")
        #expect(agent.count == 3)
        let thinking = try #require(sent[8].params["agent"] as? [String: Any])
        #expect(thinking["thinkingLevel"] as? String == "high" && thinking.count == 3)
        #expect((sent[9].params["model"] as? [String: Any])?["provider"] as? String == "anthropic")
        #expect(sent[10].params["thinkingLevel"] as? String == "low")

        // A refusal is said in the engine's words, after what was not done.
        transport.refusal = "Refused for the test."
        #expect(await requests.export(.json) == .refused("Not exported. Refused for the test."))
        #expect(await requests.summarise() == "Not summarised. Refused for the test.")
        #expect(await requests.freshContext(note: "") == "Not started afresh. Refused for the test.")
        // The phone has not heard of a change yet. The engine's refusal goes to the bar instead of a conversation to open.
        for words in [ConversationMenuReading.newerConversation,
                      "This project's orchestrator has changed. Look at the project again before starting afresh."] {
            transport.refusal = words
            let refused = await requests.startFresh(project: "p-1", conversation: 9, orchestrator: "orchestrator-1")
            #expect(refused.conversation == nil && refused.refusal == "Not started afresh. \(words)")
        }
        transport.refusal = "Refused for the test."
        #expect(await requests.fork(at: 72).refusal == "Not forked. Refused for the test.")
        #expect(await requests.setWeb(true) == "The web was not turned on. Refused for the test.")
        #expect(await requests.setModel(opus, for: owned(.conversation)) == "The model was not changed. Refused for the test.")
    }
}

/// A stand-in for a Mac that keeps every request a screen sends it and answers each with `results[method]`, or an empty
/// result, or with `refusal` as the engine's error.
@MainActor
private final class BarRecordingTransport: EngineTransport {
    struct Request {
        let method: String
        let params: [String: Any]
    }

    var refusal: String?
    var results: [String: [String: Any]] = [:]
    private(set) var sent: [Request] = []
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?

    /// Sends the projects event as the engine does: project p-1, its conversation 9 with orchestrator-1.
    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        var line = (try? JSONSerialization.data(withJSONObject: ["event": "projects", "projects": [HubRecordingTransport.projectJSON(conversation: 9)]])) ?? Data()
        line.append(0x0A)
        Task { @MainActor [weak self] in
            self?.handler?(.ready)
            self?.handler?(.received(line))
        }
    }

    /// Sends the library event again with conversation `id` in the Archive, as after it is archived on the Mac.
    func archive(_ id: Int) {
        let row: [String: Any] = ["id": id, "title": "Plan the launch", "archivedAt": 0, "agentId": "forge", "subChats": 0, "parent": NSNull(), "parentTitle": NSNull(), "projectId": "p-1"]
        var line = (try? JSONSerialization.data(withJSONObject: ["event": "library", "conversations": [Any](), "archived": [row], "autoArchiveDays": NSNull()])) ?? Data()
        line.append(0x0A)
        handler?(.received(line))
    }

    /// Sends the projects event again, with project p-1's conversation now `conversation`, as after Start Fresh.
    func startedFresh(_ conversation: Int) {
        var line = (try? JSONSerialization.data(withJSONObject: ["event": "projects", "projects": [HubRecordingTransport.projectJSON(conversation: conversation)]])) ?? Data()
        line.append(0x0A)
        handler?(.received(line))
    }

    func send(_ data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? Int, let method = object["method"] as? String else { return }
        // What the session says by itself on connecting, which no screen sends, is answered and not kept.
        if method != "conversations.shown" {
            sent.append(Request(method: method, params: object["params"] as? [String: Any] ?? [:]))
        }
        let answer: [String: Any] = refusal.map { ["id": id, "error": $0] } ?? ["id": id, "result": results[method] ?? [String: Any]()]
        var line = (try? JSONSerialization.data(withJSONObject: answer)) ?? Data()
        line.append(0x0A)
        Task { @MainActor [weak self] in self?.handler?(.received(line)) }
    }

    func cancel() {
        handler = nil
    }
}
