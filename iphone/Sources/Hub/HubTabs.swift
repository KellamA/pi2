import EngineKit
import PiModels
import SwiftUI

/// The hub's Now tab: what needs the person, who is working now with the switch for reports waking the orchestrator,
/// and what finished today. While it shows, the engine is told so (`projects.watch`), as the Mac's Now tab does.
struct HubNowTab: View {
    let project: ProjectRow

    @Environment(AppSession.self) private var session

    var body: some View {
        ScrollViewReader { scroller in
            List {
                HubProjectSections(project: project, showsWakeSwitch: true)
            }
            .listStyle(.insetGrouped)
            #if DEBUG
            .task { await HubDebugScroll.scroll(scroller) }
            #endif
        }
        .onAppear { HubTabWatch.shared.shows(project.id, tab: .now, engine: session.engine) }
        .onDisappear { HubTabWatch.shared.hides(project.id, tab: .now, engine: session.engine) }
    }
}

/// The hub's Chat tab: the conversation with the orchestrator, full width, drawn by the conversation's own view through
/// its route. A project with no conversation yet (one carried over whose orchestrator was never opened, or whose
/// conversation was deleted) gets one as the tab opens, as the Mac's hub does.
struct HubChatTab: View {
    let project: ProjectRow

    @Environment(AppSession.self) private var session
    @State private var starting = false
    @State private var problem: String?

    var body: some View {
        if let id = project.conversation {
            RouteView(.conversation(id), placement: .inline)
                .id(id)
        } else if project.archivedAt != nil {
            ContentUnavailableView(
                "No conversation", systemImage: "archivebox",
                description: Text("This project is archived, and has no conversation with its orchestrator.")
            )
        } else {
            let live = HubRequests.isLive(session)
            ContentUnavailableView {
                Label(problem == nil ? "Starting the conversation" : "The conversation did not start", systemImage: "bubble.left.and.bubble.right")
            } description: {
                if let problem {
                    Text(problem)
                } else if live {
                    Text("This project has no conversation with its orchestrator yet. Your Mac is starting one.")
                } else {
                    Text("This project has no conversation with its orchestrator yet. Your Mac starts one once it is reached.")
                }
            } actions: {
                if problem != nil {
                    Button("Try Again") { start() }
                        .buttonStyle(.bordered)
                        .disabled(starting || !live)
                }
            }
            // Asked for once the Mac is reached, and again each time it is: tried against a copy (#688), a hub opened while
            // the phone still showed its store's last state was refused there ("can't be reached") and asked no more.
            .task(id: "\(project.id) \(live)") {
                if Self.startsNow(project, live: live, starting: starting) { start() }
            }
        }
    }

    /// The orchestrator's conversation's own controls (#1358), in the hub's bar while the Chat tab shows: inline, the
    /// conversation draws no bar of its own, and a tab's own toolbar does not reach the hub's.
    @ToolbarContentBuilder
    static func barControls(_ project: ProjectRow, shown: Bool) -> some ToolbarContent {
        if shown, let id = project.conversation {
            ToolbarItem(placement: .topBarTrailing) {
                // Kept as the conversation changes (Start Fresh), so that a question it had open is taken down saying so.
                ConversationBarControls(conversationID: id, inHub: true)
            }
        }
    }

    /// Whether the Chat tab asks the Mac to start the orchestrator's conversation now: the project has none and is not
    /// archived, the phone reaches the Mac, and no start is under way.
    static func startsNow(_ project: ProjectRow, live: Bool, starting: Bool) -> Bool {
        project.conversation == nil && project.archivedAt == nil && live && !starting
    }

    private func start() {
        guard project.conversation == nil, project.archivedAt == nil, !starting else { return }
        starting = true
        problem = nil
        Task {
            problem = await HubRequests.startConversation(session.engine, project: project.id)
            starting = false
        }
    }
}

/// The hub's bar: the project's name, the branch its orchestrator works on and the orchestrator's model, with the plan's
/// week as a thin meter when a subscription reports one (docs/design/iphone.md, "A project's hub"). A tap opens the
/// orchestrator's model and thinking, as the Mac's hub bar changes them (#1358), for all its conversations.
struct HubTitle: View {
    let project: ProjectRow

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @State private var problem: String?

    var body: some View {
        let engine = session.engine
        let reading = ConversationMenuReading.orchestrator(
            of: project, live: HubRequests.isLive(session), agents: engine.allAgents, models: engine.allModels, defaultModel: engine.defaultModel,
            conversations: engine.conversations, archived: engine.archived, state: project.conversation.flatMap { engine.open[$0]?.state }
        )
        // The title is drawn as it is, so the bar gives it the room between its buttons and it is cut short there; the menu
        // lies over it, the size it is, and opens with a tap on it (#1358).
        title(engine)
            .overlay {
                menu(reading)
            }
            .alert(ConversationMenuProblem.title(problem), isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(ConversationMenuProblem.message(problem))
            }
    }

    private func menu(_ reading: ConversationMenuReading?) -> some View {
        Menu {
            if let reading, let owner = reading.owner, case .agent(_, let name) = owner {
                // Bound to the connection the menu is drawn on: sent on it or not at all (#1358).
                let requests = ConversationMenuRequests(session: session, conversationID: reading.conversationID, attachedNow: ConversationMenuRequests.attachedNow(link))
                if !reading.live {
                    Section { Text(ConversationMenuReading.notLive) }
                }
                Section {
                    ConversationModelMenu(reading: reading) { model in
                        change { await requests.setModel(model, for: reading) }
                    } thinking: { level in
                        change { await requests.setThinking(level, for: reading) }
                    }
                } header: {
                    Text("For all of \(name)’s conversations")
                }
            }
            if let why = reading?.modelUnavailable, reading?.owner == nil {
                Section { Text(why) }
            }
        } label: {
            Color.clear
                .contentShape(Rectangle())
        }
        .disabled(reading == nil)
        .accessibilityLabel("\(project.name): the orchestrator’s model and thinking")
    }

    private func change(_ request: @escaping @MainActor () async -> String?) {
        Task { @MainActor in
            if let why = await request() { problem = why }
        }
    }

    private func title(_ engine: EngineSession<MessageField>) -> some View {
        let details = [engine.hubBranch(project), engine.hubModelName(agent: project.orchestratorId)].compactMap { $0 }
        let week = engine.hubPlanWeek()
        return VStack(spacing: 2) {
            HStack(spacing: 4) {
                Text(project.name)
                    .font(.headline)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.secondary)
            }
            .foregroundStyle(.primary)
            if !details.isEmpty {
                Text(details.joined(separator: " · "))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            if let week {
                ProgressView(value: week.usedPercent, total: 100)
                    .progressViewStyle(.linear)
                    .frame(width: 120)
                    .tint(week.usedPercent >= 80 ? .orange : .accentColor)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(([project.name] + details + (week.map { ["\($0.plan) week \(Int($0.usedPercent.rounded())) percent used"] } ?? [])).joined(separator: ", "))
        .accessibilityAddTraits(.isHeader)
        .accessibilityShowsLargeContentViewer {
            Text(project.name)
        }
    }
}
