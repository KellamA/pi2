import Observation
import SwiftUI

/// Home only finds targets and presents the controls. The features that own the buttons own their actions.
enum HomeActingCommand: Equatable {
    case stopAll
    case dashboardProjects
    case fresh(ConversationStartFresh)
    case board(BoardAgentAction)

    enum Status {
        case ready(String = "")
        case refused(String)
        case hidden

        var enabled: Bool { if case .ready = self { true } else { false } }
        var detail: String {
            switch self {
            case .ready(let text), .refused(let text): text
            case .hidden: ""
            }
        }

        static let needsMac = Self.refused(String(localized: "Needs your Mac"))
    }
}

@MainActor @Observable
final class HomeActingCommands {
    let watched: DashboardWatched
    let stop = DashboardStopAll()
    var choosingProjects = false
    var freshPrompt: ConversationStartFresh.Request?
    var problem: String?
    private var makingAgent = false

    init(watched: DashboardWatched = .shared) { self.watched = watched }

    func matching(_ query: String, in session: AppSession, storage: DashboardWatched.Storage? = nil) -> [HomeSearchCommand] {
        let needle = HomeSearch.needle(query)
        let projects = HomeSearch.activeProjects(session.engine.projects)
        let data = BoardData(session.engine)
        var acting: [HomeSearchCommand] = []
        func add(_ id: String, _ title: String, _ icon: String, _ command: HomeActingCommand) {
            guard needle.isEmpty || HomeSearch.hasWords(needle, in: title) else { return }
            acting.append(HomeSearchCommand(id: id, title: title, icon: icon, action: .act(command)))
        }
        add("stop-all", String(localized: "Stop All Runs…"), "stop.fill", .stopAll)
        add("dashboard-projects", String(localized: "Choose Dashboard Projects"), "square.grid.2x2", .dashboardProjects)
        // Like the Mac, keep named destinations out of the empty palette. Each title says what it acts on.
        if !needle.isEmpty {
            for project in projects {
                let title = String(localized: "\(project.name) › Start Fresh…")
                let name = data.agent(project.orchestratorId)?.name ?? ""
                if HomeSearch.hasWords(needle, in: "\(title) \(name)"), let id = project.conversation,
                   let fresh = ConversationStartFresh(ConversationMenuReading.of(id, in: session)), fresh.project == project.id {
                    acting.append(HomeSearchCommand(id: "fresh-\(project.id)", title: title, icon: "plus.bubble", action: .act(.fresh(fresh))))
                }
                add("new-agent-\(project.id)", String(localized: "\(project.name) › New Agent…"), "person.badge.plus", .board(.newAgent(project: project.id)))
            }
            for agent in data.allAgents {
                let project = agent.projectId.flatMap(data.project)
                guard agent.projectId == nil || project != nil else { continue }
                let name = project.map { "\($0.name) › \(agent.name)" } ?? agent.name
                add("duplicate-\(agent.id)", String(localized: "Duplicate agent: \(name)"), "doc.on.doc", .board(.duplicate(agent.id)))
                add("start-with-\(agent.id)", String(localized: "New conversation with \(name)"), "plus.bubble", .board(.newConversation(agent.id)))
            }
        }
        return HomeSearchCommand.matching(
            query, projects: projects, inDemo: session.connection == .demo, acting: acting,
            teams: TeamsShown.event(in: session), agents: data.allAgents
        ).compactMap { command in
            guard case .act(let action) = command.action else { return command }
            let status = status(of: action, in: session, data: data, storage: storage)
            if case .hidden = status { return nil }
            var row = command
            row.status = status
            return row
        }
    }

    private func status(of command: HomeActingCommand, in session: AppSession, data: BoardData,
                        storage: DashboardWatched.Storage?) -> HomeActingCommand.Status {
        switch command {
        case .stopAll:
            let offer = stop.offer(in: session, watched: watched, storage: storage)
            guard offer.shown else { return .hidden }
            if !offer.live { return .needsMac }
            if !offer.enabled { return .refused(String(localized: "Stopping runs…")) }
            return .ready(String(localized: "\(offer.count) running"))
        case .dashboardProjects:
            return DashboardProjects.isOffered(in: session) ? .ready() : .hidden
        case .fresh(let fresh):
            guard let current = ConversationStartFresh(ConversationMenuReading.of(fresh.conversation, in: session)),
                  current.project == fresh.project, current.orchestrator == fresh.orchestrator else { return .hidden }
            if !current.live { return .needsMac }
            if let refusal = current.refusal { return .refused(refusal) }
            return .ready(current.name)
        case .board(let action):
            guard action.isOffered(in: data) else { return .hidden }
            if !BoardAgentAction.live(in: session) { return .needsMac }
            let adding: Bool = if case .newAgent = action { makingAgent } else { false }
            if let refusal = action.refusal(in: data, adding: adding) { return .refused(refusal) }
            return .ready()
        }
    }

    func run(_ command: HomeActingCommand, in session: AppSession, storage: DashboardWatched.Storage? = nil,
             attachedNow: (@MainActor () -> Bool)? = nil, open: OpenRoute) async {
        guard status(of: command, in: session, data: BoardData(session.engine), storage: storage).enabled else { return }
        switch command {
        case .stopAll:
            stop.ask(in: session, watched: watched, storage: storage)
        case .dashboardProjects:
            DashboardProjects.choose(in: session, showing: Binding(get: { self.choosingProjects }, set: { self.choosingProjects = $0 }))
        case .fresh(let fresh):
            freshPrompt = fresh.ask(in: session, on: ConversationMenuRequests.channel(in: session))
        case .board(let action):
            let adds: Bool = if case .newAgent = action { true } else { false }
            if adds { makingAgent = true }
            defer { if adds { makingAgent = false } }
            switch await action.run(in: session, attachedNow: attachedNow) {
            case .success(let route): open(route)
            case .failure(let failure): problem = failure.message
            }
        }
    }
}

struct HomeCommandPresentations: ViewModifier {
    @Bindable var acting: HomeActingCommands

    func body(content: Content) -> some View {
        let problem = acting.problem ?? acting.stop.problem
        content
            .dashboardProjects(isPresented: $acting.choosingProjects, watched: acting.watched)
            .modifier(DashboardStopConfirmation(stop: acting.stop, watched: acting.watched))
            .modifier(ConversationStartFreshConfirmation(request: $acting.freshPrompt, problem: $acting.problem, openResult: true))
            .alert(ConversationMenuProblem.title(problem), isPresented: Binding(
                get: { acting.problem != nil || acting.stop.problem != nil },
                set: { if !$0 { acting.problem = nil; acting.stop.problem = nil } }
            )) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(ConversationMenuProblem.message(problem))
            }
    }
}
