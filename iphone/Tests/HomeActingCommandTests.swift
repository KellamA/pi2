import CryptoKit
import Foundation
import PiModels
import Testing
@testable import pi2

@MainActor
struct HomeActingCommandTests {
    @Test func findsNewAgentByTheMacsCommandName() {
        #expect(HomeSearchCommand.matching("new agent", projects: [], inDemo: true).map(\.id) == ["new-agent"])
    }

    @Test func dashboardPickerUsesTheSameSelectionWithoutAConnectionOrRequest() async throws {
        let (session, transport) = try await connected()
        let watched = DashboardWatched(chosen: [])
        let search = HomeActingCommands(watched: watched)
        session.connection = .outOfReach(lastSeen: nil)
        let command = try row("dashboard-projects", in: search, session: session, query: "choose dashboard projects")
        #expect(command.enabled(reachesMac: false, makingChat: false))
        try await choose(command, search: search, session: session)
        #expect(search.choosingProjects)
        #expect(search.watched === watched)
        #expect(watched.watched(session.engine.hubListedProjects).isEmpty)
        #expect(transport.sent.isEmpty)

        transport.emit(#"{"event":"projects","projects":[]}"#)
        #expect(search.matching("choose dashboard projects", in: session).isEmpty)
        search.choosingProjects = false
        try await choose(command, search: search, session: session)
        #expect(!search.choosingProjects)
    }

    @Test func stopAllOpensTheDashboardsQuestionAndOnlyConfirmationStopsWatchedRuns() async throws {
        let (session, transport) = try await connected()
        let watched = DashboardWatched(chosen: ["p"])
        let search = HomeActingCommands(watched: watched)
        #expect(search.matching("stop all", in: session).isEmpty)
        transport.emit(Self.runs)
        let command = try row("stop-all", in: search, session: session, query: "stop all")
        #expect(command.detail(reachesMac: true, makingChat: false) == "2 running")
        #expect(command.enabled(reachesMac: true, makingChat: false))
        try await choose(command, search: search, session: session)
        try #require(search.stop.request != nil)
        #expect(transport.sent.isEmpty)
        search.stop.cancel()
        #expect(search.stop.request == nil)
        #expect(transport.sent.isEmpty)

        try await choose(command, search: search, session: session)
        let request = try #require(search.stop.request)
        #expect(search.stop.ids(request, in: session, watched: watched) == [2, 3])
        await search.stop.confirm(request, in: session, watched: watched)
        #expect(transport.sent.map(\.method) == ["abort", "abort"])
        #expect(transport.sent.map { $0.params["id"] } == [.number(2), .number(3)])

        try await choose(command, search: search, session: session)
        let stale = try #require(search.stop.request)
        transport.emit(#"{"event":"activity","runs":[]}"#)
        #expect(search.stop.ids(stale, in: session, watched: watched).isEmpty)
        await search.stop.confirm(stale, in: session, watched: watched)
        #expect(transport.sent.count == 2)

        transport.emit(Self.runs)
        try await choose(command, search: search, session: session)
        let beforeDisconnect = try #require(search.stop.request)
        session.connection = .outOfReach(lastSeen: nil)
        let offline = try row("stop-all", in: search, session: session, query: "stop all")
        expectNeedsMac(offline)
        #expect(!search.stop.canConfirm(beforeDisconnect, in: session))
        await search.stop.confirm(beforeDisconnect, in: session, watched: watched)
        search.stop.cancel()
        try await choose(command, search: search, session: session)
        #expect(search.stop.request == nil)
        #expect(transport.sent.count == 2)

        // The session can still look connected a turn after the channel stopped taking requests.
        session.connection = .connected(.relay)
        try await choose(command, search: search, session: session)
        let detached = try #require(search.stop.request)
        await search.stop.confirm(detached, in: session, watched: watched, attachedNow: { false })
        #expect(transport.sent.count == 2)
        #expect(search.stop.problem == "2 stops were not sent. The connection changed.")
    }

    @Test func stopAllMatchesAndConfirmsUsingThePairingsSavedDashboardSelection() async throws {
        let (session, transport) = try await connected()
        let root = FileManager.default.temporaryDirectory.appending(path: "home-dashboard-\(UUID())", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = PhoneStore(folder: StoreFolder(root))
        store.open(key: SymmetricKey(size: .bits256), noticePairing: "test-pairing")
        store.take(lines: Data("{\"id\":1,\"result\":{}}\n".utf8))
        let storage = DashboardWatched.Storage(store: store, pairing: "test-pairing")
        let watched = DashboardWatched(chosen: ["other"])
        let listed = session.engine.hubListedProjects
        watched.setWatching("other", to: false, listed: listed, in: storage)
        let search = HomeActingCommands(watched: watched)
        transport.emit(Self.runs)

        let command = try #require(search.matching("stop all", in: session, storage: storage).first)
        #expect(command.detail(reachesMac: true, makingChat: false) == "2 running")
        try await choose(command, search: search, session: session, storage: storage)
        let request = try #require(search.stop.request)
        #expect(request.projects == ["p"])
        #expect(search.stop.ids(request, in: session, watched: watched, storage: storage) == [2, 3])
        #expect(transport.sent.isEmpty)
        watched.setWatching("p", to: false, listed: listed, in: storage)
        await search.stop.confirm(request, in: session, watched: watched, storage: storage)
        #expect(transport.sent.isEmpty)
        #expect(search.matching("stop all", in: session, storage: storage).isEmpty)
    }

    @Test func startFreshUsesTheBarsQuestionAndRechecksTheNamedOrchestratorAndConnection() async throws {
        let (session, transport) = try await connected()
        let search = HomeActingCommands(watched: DashboardWatched())
        let command = try row("fresh-p", in: search, session: session, query: "demo start fresh")
        #expect(command.enabled(reachesMac: true, makingChat: false))
        #expect(command.detail(reachesMac: true, makingChat: false) == "Orchestrator")
        #expect(!search.matching("", in: session).contains { $0.id == "fresh-p" })
        try await choose(command, search: search, session: session)
        let request = try #require(search.freshPrompt)
        #expect(request.offer == ConversationStartFresh(ConversationMenuReading.of(9, in: session)))
        #expect(transport.sent.isEmpty)

        var opened: [Route] = []
        let open = OpenRoute { opened.append($0) }
        #expect(await request.confirm(in: session, attachedNow: { false }, openResult: true, open: open)?.contains(ConversationMenuRequests.notOnItsConnection) == true)
        #expect(transport.sent.isEmpty)
        #expect(await request.confirm(in: session, attachedNow: nil, openResult: true, open: open) == nil)
        #expect(opened == [.conversation(12)])
        #expect(transport.sent.map(\.method) == ["projects.startFresh"])
        #expect(transport.sent.first?.params == ["id": .string("p"), "conversation": .number(9), "orchestratorId": .string("o")])

        let renamed = HomeTestLines.project("p", "Demo").replacingOccurrences(of: #""orchestratorId":"o""#, with: #""orchestratorId":"different""#)
        transport.emit(#"{"event":"projects","projects":[\#(renamed)]}"#)
        #expect(!request.stands(in: session))
        #expect(await request.confirm(in: session, attachedNow: nil, openResult: true, open: open) == ConversationStartFresh.changed)
        search.freshPrompt = nil
        try await choose(command, search: search, session: session)
        #expect(search.freshPrompt == nil)
        #expect(transport.sent.count == 1)
    }

    @Test func startFreshCarriesTheBarsRefusalsAndIsWithheldWithoutTheCurrentConversation() async throws {
        let (session, transport) = try await connected()
        let search = HomeActingCommands(watched: DashboardWatched())
        let command = try row("fresh-p", in: search, session: session, query: "start fresh")
        transport.emit(HomeTestLines.library(conversations: [Self.current.replacingOccurrences(of: "false", with: "true")], archived: []))
        var busy = try row("fresh-p", in: search, session: session, query: "start fresh")
        #expect(!busy.enabled(reachesMac: true, makingChat: false))
        #expect(busy.detail(reachesMac: true, makingChat: false) == "The orchestrator is answering. Let it finish, or stop it, first.")
        try await choose(command, search: search, session: session)
        #expect(search.freshPrompt == nil)

        transport.emit(HomeTestLines.library(conversations: [Self.current], archived: []))
        transport.emit(#"{"event":"inbox","items":[{"id":"i1","kind":"approval","conversationId":9,"callId":"c","tool":"write","arguments":{},"title":"Write note","agentName":"Orchestrator","rootConversationId":9,"createdAt":0}]}"#)
        busy = try row("fresh-p", in: search, session: session, query: "start fresh")
        #expect(busy.detail(reachesMac: true, makingChat: false) == "Answer what the orchestrator is waiting for first.")
        session.connection = .outOfReach(lastSeen: nil)
        expectNeedsMac(try row("fresh-p", in: search, session: session, query: "start fresh"))
        transport.emit(HomeTestLines.library(conversations: [], archived: []))
        #expect(search.matching("start fresh", in: session).isEmpty)
        #expect(transport.sent.isEmpty)
    }

    @Test func boardCommandsUseSavedAgentActionsAndTheExistingRequests() async throws {
        let (session, transport) = try await connected()
        let search = HomeActingCommands(watched: DashboardWatched())
        let cases: [(String, String, BoardAgentAction, Route)] = [
            ("new-agent", "new agent", .newAgent(project: nil), .agent("new-template")),
            ("new-agent-p", "demo new agent", .newAgent(project: "p"), .agent("new-agent", project: "p")),
            ("duplicate-helper", "duplicate helper", .duplicate("helper"), .agent("copy", project: "p")),
            ("start-with-helper", "new conversation helper", .newConversation("helper"), .conversation(27)),
            ("start-with-template", "new conversation template", .newConversation("template"), .conversation(27)),
        ]
        var opened: [Route] = []
        for (id, query, action, route) in cases {
            let command = try row(id, in: search, session: session, query: query)
            #expect(command.action == .act(.board(action)))
            #expect(command.enabled(reachesMac: true, makingChat: false))
            try await choose(command, search: search, session: session, open: OpenRoute { opened.append($0) })
            #expect(opened.last == route)
            session.connection = .outOfReach(lastSeen: nil)
            expectNeedsMac(try row(id, in: search, session: session, query: query))
            try await choose(command, search: search, session: session, open: OpenRoute { opened.append($0) })
            session.connection = .connected(.relay)
        }
        #expect(opened == cases.map { $0.3 })
        #expect(transport.sent.map(\.method) == ["agents.save", "projects.addAgent", "agents.duplicate", "conversation.create", "conversation.create"])
        #expect(transport.sent.first?.params["agent"]?["access"] == .string("none"))
        #expect(transport.sent.dropFirst().first?.params["projectId"] == .string("p"))
        #expect(transport.sent.map(\.params).suffix(3) == [["id": .string("helper")], ["agentId": .string("helper")], ["agentId": .string("template")]])
        #expect(search.problem == nil)
    }

    @Test func boardCommandsDoNotStartWithAnOrchestratorOrRemovedAgentAndKeepTheBoardsRefusal() async throws {
        let (session, transport) = try await connected()
        let search = HomeActingCommands(watched: DashboardWatched())
        #expect(search.matching("new conversation orchestrator", in: session).isEmpty)
        let removed = try row("start-with-removed", in: search, session: session, query: "new conversation removed")
        #expect(!removed.enabled(reachesMac: true, makingChat: false))
        try await choose(removed, search: search, session: session)
        #expect(transport.sent.isEmpty)

        let command = try row("start-with-helper", in: search, session: session, query: "new conversation helper")
        transport.emit(#"{"event":"projects","projects":[\#(HomeTestLines.project("p", "Demo", archivedAt: 5))]}"#)
        #expect(search.matching("demo new agent", in: session).isEmpty)
        let archived = try row(command.id, in: search, session: session, query: "new conversation helper")
        #expect(archived.detail(reachesMac: true, makingChat: false) == "This project is archived. Restore it first.")
        try await choose(command, search: search, session: session)
        #expect(transport.sent.isEmpty)

        let duplicate = try row("duplicate-helper", in: search, session: session, query: "duplicate helper")
        try await choose(duplicate, search: search, session: session, attachedNow: { false })
        #expect(transport.sent.isEmpty)
        #expect(search.problem == "Your Mac is out of reach. Try again when it’s connected.")
        transport.emit(#"{"event":"agents","agents":[]}"#)
        #expect(search.matching("duplicate helper", in: session).isEmpty)
        try await choose(duplicate, search: search, session: session)
        #expect(transport.sent.isEmpty)
    }

    private func row(_ id: String, in search: HomeActingCommands, session: AppSession, query: String) throws -> HomeSearchCommand {
        try #require(search.matching(query, in: session).first { $0.id == id })
    }

    private func expectNeedsMac(_ command: HomeSearchCommand) {
        #expect(!command.enabled(reachesMac: false, makingChat: false))
        #expect(command.detail(reachesMac: false, makingChat: false) == "Needs your Mac")
    }

    private func choose(_ command: HomeSearchCommand, search: HomeActingCommands, session: AppSession, storage: DashboardWatched.Storage? = nil,
                        attachedNow: (@MainActor () -> Bool)? = nil, open: OpenRoute = OpenRoute { _ in }) async throws {
        try #require(command.status != nil)
        await command.action.run(in: session, using: HomeActions(), open: open, newChat: {}, act: { action in
            await search.run(action, in: session, storage: storage, attachedNow: attachedNow, open: open)
        })
    }

    private static let current = #"{"id":9,"title":"Plan","updatedAt":1,"busy":false,"agentId":"o","projectId":"p","orchestrator":"current"}"#
    private static let runs = """
        {"event":"activity","runs":[
        {"conversationId":3,"parent":2,"rootConversationId":2,"title":"Child","status":"working","since":1,"projectId":"p"},
        {"conversationId":2,"rootConversationId":2,"title":"Parent","status":"working","since":1,"projectId":"p"},
        {"conversationId":4,"rootConversationId":4,"title":"Chat","status":"working","since":1,"projectId":"p","chat":true},
        {"conversationId":5,"rootConversationId":5,"title":"Unwatched","status":"working","since":1,"projectId":"other"}]}
        """.replacingOccurrences(of: "\n", with: "")

    private func connected() async throws -> (AppSession, Scripted) {
        let profiles = [HomeTestLines.agent("o", "Orchestrator", project: "p"), HomeTestLines.agent("helper", "Helper", project: "p"),
                        HomeTestLines.agent("removed", "Removed", project: "p", removed: true), HomeTestLines.agent("template", "Template")]
        let transport = Scripted(lines: [
            #"{"event":"projects","projects":[\#(HomeTestLines.project("p", "Demo")),\#(HomeTestLines.project("other", "Other"))]}"#,
            HomeTestLines.library(conversations: [Self.current], archived: []),
            #"{"event":"agents","agents":[\#(profiles.joined(separator: ","))]}"#,
        ], answers: ["abort": "{}", "projects.startFresh": #"{"conversation":12}"#,
                     "agents.save": #"{"id":"new-template"}"#, "projects.addAgent": #"{"id":"new-agent"}"#,
                     "agents.duplicate": #"{"id":"copy"}"#, "conversation.create": #"{"id":27}"#])
        let session = AppSession()
        session.start(transport, as: .connected(.relay))
        let end = ContinuousClock.now + .seconds(30)
        while !session.engine.hasLoadedLibrary || session.engine.allAgents.isEmpty, ContinuousClock.now < end {
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(session.engine.hasLoadedLibrary && session.engine.allAgents.count == 4)
        return (session, transport)
    }
}
