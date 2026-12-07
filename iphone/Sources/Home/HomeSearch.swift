
import EngineKit
import Foundation
import Observation
import PiModels
import SwiftUI

/// Search the lists the engine has sent and the words of messages, as the Mac's palette does (`PaletteView`).
enum HomeSearch {
    /// One thing found, and the screen it opens.
    struct Found: Identifiable, Equatable {
        enum Kind: Equatable { case project, agent, template, chat, conversation, archived, message }
        let id: String
        let kind: Kind
        let title: String
        let detail: String
        let route: Route
    }

    static func needle(_ query: String) -> String {
        query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static func showsResults(_ query: String, isSearching: Bool) -> Bool {
        isSearching || !needle(query).isEmpty
    }

    static func activeProjects(_ projects: [ProjectRow]) -> [ProjectRow] {
        projects.filter { $0.deletedAt == nil && $0.archivedAt == nil }
    }

    /// The client can also talk to the phone's cached copy. That is enough for name matches, not live requests.
    @MainActor
    static func canReachMac(in session: AppSession) -> Bool {
        guard session.engine.status == .connected else { return false }
        switch session.connection {
        case .connected, .demo: return true
        case .notPaired, .connecting, .outOfReach: return false
        }
    }

    /// Projects, agent and template pages, chats and conversations from the lists the engine already sent.
    @MainActor
    static func names(_ query: String, in engine: EngineSession<MessageField>) -> [Found] {
        let needle = needle(query)
        guard !needle.isEmpty else { return [] }
        let matches = { (text: String) in text.lowercased().contains(needle) }
        let projects = activeProjects(engine.projects)
        var found: [Found] = []
        for project in projects where matches(project.name) {
            found.append(Found(id: "p-\(project.id)", kind: .project, title: project.name, detail: String(localized: "Project"), route: .project(project.id)))
        }
        let agents = engine.allAgents.filter { $0.removedAt == nil }
        let byProject = Dictionary(grouping: agents, by: \.projectId)
        for project in projects {
            for agent in byProject[project.id] ?? [] {
                let title = "\(project.name) › \(agent.name)"
                guard hasWords(needle, in: title) else { continue }
                let detail = agent.id == project.orchestratorId ? String(localized: "Orchestrator") : String(localized: "Agent")
                found.append(Found(id: "agent-\(agent.id)", kind: .agent, title: title, detail: detail,
                                   route: .agent(agent.id, project: project.id)))
            }
        }
        for template in byProject[nil] ?? [] where matches(template.name) || matches("\(String(localized: "Edit agent")) \(template.name)") {
            found.append(Found(id: "template-\(template.id)", kind: .template, title: template.name,
                               detail: String(localized: "Template"), route: .agent(template.id)))
        }
        for chat in HomeLists.chats(engine.conversations) where matches(chat.title) {
            found.append(Found(id: "c-\(chat.id)", kind: .chat, title: chat.title, detail: chat.busy ? String(localized: "Chat · answering") : String(localized: "Chat"), route: .conversation(chat.id)))
        }
        for conversation in engine.conversations where !conversation.isChat {
            let project = conversation.projectId.flatMap { id in projects.first { $0.id == id } }
            let title = conversation.title.isEmpty ? String(localized: "New conversation") : conversation.title
            let shown = project.map { "\($0.name) › \(title)" } ?? title
            guard project == nil ? matches(conversation.title) : (matches(conversation.title) || hasWords(needle, in: shown)) else { continue }
            var detail = engine.agent(conversation.runsAs ?? conversation.agentId)?.name ?? ""
            if conversation.parent != nil { detail += String(localized: " · sub-chat") }
            if project?.conversation == conversation.id, detail.lowercased() != "orchestrator" { detail += String(localized: " · orchestrator") }
            if conversation.busy { detail += String(localized: " · working") }
            found.append(Found(id: "c-\(conversation.id)", kind: .conversation, title: shown, detail: detail, route: .conversation(conversation.id)))
        }
        for conversation in engine.archived where matches(conversation.title) {
            let agent = conversation.isChat ? String(localized: "Chat") : engine.agent(conversation.agentId)?.name ?? ""
            found.append(Found(id: "a-\(conversation.id)", kind: .archived,
                               title: conversation.title.isEmpty ? String(localized: "New conversation") : conversation.title,
                               detail: agent.isEmpty ? String(localized: "Archived") : String(localized: "\(agent) · archived"),
                               route: .conversation(conversation.id)))
        }
        return found
    }

    /// The engine's message search, as results to list.
    static func messages(_ results: [SearchResult]) -> [Found] {
        results.map { result in
            let title = result.title.isEmpty ? (result.chat == true ? String(localized: "New chat") : String(localized: "New conversation")) : result.title
            var detail = String(localized: "In “\(title)”")
            if result.chat == true { detail += String(localized: " · chat") }
            if result.archived == true { detail += String(localized: " · archived") }
            return Found(id: "m-\(result.entryId)", kind: .message, title: result.snippet, detail: detail, route: .conversation(result.conversationId))
        }
    }

    /// Whether every word typed is in `text`, in any order: "demo walk" finds "Demo project › Put together a walkthrough".
    static func hasWords(_ needle: String, in text: String) -> Bool {
        let words = needle.split(whereSeparator: \.isWhitespace)
        let text = text.lowercased()
        return !words.isEmpty && words.allSatisfy { text.contains($0) }
    }
}

/// The words of messages, found by the engine's `search` request a moment after the person stops typing, as the Mac's
/// palette asks for them. A refusal is kept and shown, rather than taken for nothing found.
@MainActor
@Observable
final class HomeMessageSearch {
    enum State: Equatable {
        /// Fewer than two letters typed: nothing asked.
        case idle
        case searching
        case needsMac
        case found([HomeSearch.Found])
        case failed(String)
    }

    private(set) var state = State.idle
    @ObservationIgnored private var task: Task<Void, Never>?

    /// Asks again for `query`, after a pause in typing.
    func update(_ query: String, in session: AppSession, pause: Duration = .milliseconds(250)) {
        task?.cancel()
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard needle.count >= 2 else {
            state = .idle
            return
        }
        guard HomeSearch.canReachMac(in: session) else {
            state = .needsMac
            return
        }
        state = .searching
        task = Task {
            try? await Task.sleep(for: pause)
            guard !Task.isCancelled else { return }
            guard HomeSearch.canReachMac(in: session) else { state = .needsMac; return }
            let result = await Self.search(needle, in: session.engine)
            guard !Task.isCancelled else { return }
            state = HomeSearch.canReachMac(in: session) ? result : .needsMac
        }
    }

    /// The engine's `search`: `{ query }`, answered `{ results: [SearchResult] }` (`EngineSession.search`, which the Mac
    /// uses, takes a refusal for nothing found; this keeps it).
    static func search(_ needle: String, in engine: EngineSession<MessageField>) async -> State {
        do {
            let result = try await engine.call("search", ["query": needle])
            let data = try JSONEncoder().encode(result["results"] ?? .array([]))
            return .found(HomeSearch.messages(try JSONDecoder().decode([SearchResult].self, from: data)))
        } catch {
            return .failed(error.localizedDescription)
        }
    }
}

/// Search's commands, followed by the existing By Name and Messages groups when there is a query.
struct HomeSearchResults: View {
    let query: String
    let messages: HomeMessageSearch
    let actions: HomeActions
    let acting: HomeActingCommands
    let newChat: () async -> Void
    let act: (HomeActingCommand) async -> Void
    let openSideChat: (String) -> Bool
    @Environment(SideChatPresentation.self) private var sideChats: SideChatPresentation?
    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @Environment(\.openRoute) private var openRoute

    var body: some View {
        let commands = acting.matching(query, in: session, storage: .paired(link, connection: session.connection))
        let reachesMac = HomeSearch.canReachMac(in: session)
        let sideChatCommands = HomeSearchCommand.sideChats(query, projects: session.engine.projects, presentation: sideChats)
        if !commands.isEmpty || !sideChatCommands.isEmpty {
            Section("Commands") {
                ForEach(commands) { command in
                    HomeSearchRow(title: command.title, detail: command.detail(reachesMac: reachesMac, makingChat: actions.makingChat),
                                  icon: command.icon) {
                        Task { await command.action.run(in: session, using: actions, open: openRoute, newChat: newChat, act: act) }
                    }
                    .disabled(!command.enabled(reachesMac: reachesMac, makingChat: actions.makingChat))
                }
                ForEach(sideChatCommands) { command in
                    HomeSearchRow(title: command.title, detail: "", icon: SideChatPresentation.icon) {
                        _ = openSideChat(command.projectID)
                    }
                }
            }
        }
        if !HomeSearch.needle(query).isEmpty {
            let names = HomeSearch.names(query, in: session.engine)
            if !names.isEmpty {
                Section("By Name") {
                    ForEach(names) { found in row(found) }
                }
            }
            messageSection
        }
    }

    private var messageSection: some View {
        Section("Messages") {
            switch messages.state {
            case .idle:
                Text("Type two letters or more to search the words of messages.")
                    .foregroundStyle(.secondary)
            case .searching:
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Searching messages…").foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            case .needsMac:
                Text("Your Mac needs to be reached to search messages.").foregroundStyle(.secondary)
            case .found(let found) where found.isEmpty:
                Text("No message has these words.").foregroundStyle(.secondary)
            case .found(let found):
                ForEach(found) { found in row(found) }
            case .failed(let message):
                Label {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Messages could not be searched.")
                        Text(message).font(.footnote).foregroundStyle(.secondary)
                    }
                } icon: {
                    Image(systemName: "exclamationmark.triangle").foregroundStyle(.orange)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private func row(_ found: HomeSearch.Found) -> some View {
        HomeSearchRow(title: found.title, detail: found.detail, icon: icon(found.kind), titleLines: found.kind == .message ? 3 : 2) {
            openRoute(found.route)
        }
    }

    private func icon(_ kind: HomeSearch.Found.Kind) -> String {
        switch kind {
        case .project: "folder"
        case .agent: "person.crop.circle"
        case .template: "person.2"
        case .chat: "bubble.left.and.bubble.right"
        case .conversation: "bubble.left"
        case .archived: "archivebox"
        case .message: "text.magnifyingglass"
        }
    }
}

private struct HomeSearchRow: View {
    let title: String
    let detail: String
    let icon: String
    var titleLines = 2
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        let words = VStack(alignment: .leading, spacing: 2) {
            Text(title).lineLimit(typeSize.isAccessibilitySize ? nil : titleLines)
            if !detail.isEmpty {
                Text(detail).font(.footnote).foregroundStyle(.secondary).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            }
        }
        return Button(action: action) {
            // Give the words the icon's room at accessibility sizes, as More's rows do.
            if typeSize.isAccessibilitySize {
                words.frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Label {
                    words
                } icon: {
                    Image(systemName: icon).foregroundStyle(.secondary).accessibilityHidden(true)
                }
            }
        }
        .tint(isEnabled ? .primary : .secondary)
        .accessibilityLabel(Text(title))
        .accessibilityValue(Text(detail))
    }
}
