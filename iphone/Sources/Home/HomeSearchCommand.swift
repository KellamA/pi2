import Foundation
import PiModels

/// The phone's command palette, in the Mac palette's order where both have the same command. A route opens a screen;
/// it does not press a button there or skip the screen's confirmation.
struct HomeSearchCommand: Identifiable {
    enum Action: Equatable {
        case open(Route)
        case newChat
        case act(HomeActingCommand)

        @MainActor func run(in session: AppSession, using actions: HomeActions, open: OpenRoute, newChat: () async -> Void,
                            act: (HomeActingCommand) async -> Void = { _ in }) async {
            switch self {
            case .open(let route):
                if case .teams(let id) = route, !TeamsSearchEntries.canOpen(id, in: session) { return }
                open(route)
            case .newChat:
                guard HomeSearch.canReachMac(in: session), !actions.makingChat else { return }
                await newChat()
            case .act(let command):
                await act(command)
            }
        }
    }

    let id: String
    let title: String
    let icon: String
    let action: Action
    var status: HomeActingCommand.Status? = nil

    func detail(reachesMac: Bool, makingChat: Bool) -> String {
        switch action {
        case .newChat where makingChat: String(localized: "Making a chat…")
        case .newChat, .open(.newProject): reachesMac ? "" : String(localized: "Needs your Mac")
        case .act: status?.detail ?? (reachesMac ? "" : String(localized: "Needs your Mac"))
        default: ""
        }
    }

    func enabled(reachesMac: Bool, makingChat: Bool) -> Bool {
        switch action {
        case .newChat: reachesMac && !makingChat
        case .act: status?.enabled ?? reachesMac
        default: true
        }
    }

    static func matching(
        _ query: String, projects: [ProjectRow], inDemo: Bool, acting: [Self] = [],
        teams: TeamsEvent? = nil, agents: [AgentProfile] = []
    ) -> [Self] {
        let needle = HomeSearch.needle(query)
        var commands: [Self] = []
        func add(_ id: String, _ title: String, _ icon: String, _ action: Action) {
            if needle.isEmpty || title.lowercased().contains(needle) {
                commands.append(Self(id: id, title: title, icon: icon, action: action))
            }
        }
        add("new-project", String(localized: "New Project…"), "folder.badge.plus", .open(.newProject))
        add("dashboard", String(localized: "Go to Dashboard"), "square.grid.2x2", .open(.dashboard()))
        commands += acting
        commands += TeamsSearchEntries.matching(needle, projects: projects, teams: teams)
        commands += LeadSearchEntries.matching(needle, projects: projects, teams: teams, agents: agents)
        // Like the Mac, only bring in project-specific commands once there are words to match.
        if !needle.isEmpty {
            for project in HomeSearch.activeProjects(projects) {
                commands += projectCommands(project).filter { HomeSearch.hasWords(needle, in: $0.title) }
            }
        }
        add("usage", String(localized: "Go to Usage"), "chart.bar", .open(.usage))
        add("archive", String(localized: "Go to Archive"), "archivebox", .open(.archive))
        add("new-chat", String(localized: "New Chat"), "square.and.pencil", .newChat)
        add("new-agent", String(localized: "New Agent…"), "person.badge.plus", .act(.board(.newAgent(project: nil))))
        add("settings", String(localized: "Settings"), "gearshape", .open(.settings))
        add("background-commands", String(localized: "Background Commands"), "terminal", .open(.backgroundCommands()))
        // The demo has no paired phone's store or Outbox.
        if !inDemo { add("outbox", String(localized: "Outbox"), "tray.and.arrow.up", .open(.outbox)) }
        add("templates", String(localized: "Templates"), "person.2", .open(.templates))
        add("schedules", String(localized: "Schedules"), "calendar.badge.clock", .open(.schedules))
        return commands
    }

    /// Unlike a page command, this hands a live opening to a hub, not a route to a side chat of its own.
    struct SideChat: Identifiable {
        let id: String
        let title: String
        let projectID: String
    }

    @MainActor static func sideChats(_ query: String, projects: [ProjectRow], presentation: SideChatPresentation?) -> [SideChat] {
        let needle = HomeSearch.needle(query)
        guard !needle.isEmpty, presentation?.canOffer == true else { return [] }
        return HomeSearch.activeProjects(projects).compactMap { project in
            let title = String(localized: "\(project.name) › Side Chat")
            guard HomeSearch.hasWords(needle, in: title) else { return nil }
            return SideChat(id: "side-chat-\(project.id)", title: title, projectID: project.id)
        }
    }

    private static func projectCommands(_ project: ProjectRow) -> [Self] {
        let id = project.id
        let pages: [(String, String, String, Route)] = [
            ("now", String(localized: "Now"), "bolt", .project(id, tab: .now)),
            ("work", String(localized: "Work"), "checklist", .project(id, tab: .work)),
            ("agents", String(localized: "Agents"), "person.2", .board(project: id, page: .agents)),
            ("rules", String(localized: "Rules"), "list.bullet.rectangle", .board(project: id, page: .rules)),
            ("notes", String(localized: "Notes"), "note.text", .board(project: id, page: .notes)),
            ("branches", String(localized: "Branches"), "arrow.triangle.branch", .board(project: id, page: .branches)),
            ("settings", String(localized: "Settings"), "gearshape", .projectSettings(id)),
            ("chat", String(localized: "Chat"), "bubble.left.and.bubble.right", .project(id, tab: .chat)),
            ("more", String(localized: "More"), "ellipsis", .project(id, tab: .more)),
            ("conversations", String(localized: "Conversations"), "bubble.left.and.bubble.right", .conversations(project: id)),
        ]
        return pages.map { key, name, icon, route in
            Self(id: "project-\(id)-\(key)", title: "\(project.name) › \(name)", icon: icon, action: .open(route))
        }
    }
}
