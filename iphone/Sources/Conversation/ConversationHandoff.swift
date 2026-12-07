import EngineKit
import PiModels
import SwiftUI

@MainActor
enum ConversationHandoff {
    static let unavailable = ConversationMenuReading.notLive
    nonisolated static let uncertain = "The chat may have gone to the agent. Check the project before continuing it again."

    static func menuRefusal(on requests: ConversationMenuRequests) -> String? {
        guard requests.parityChannelIsCurrent else { return unavailable }
        let engine = requests.engine, id = requests.conversationID
        let row = engine.conversations.first { $0.id == id }
        let opened = engine.open[id]
        if row?.busy == true || opened?.state?.busy == true {
            return "The chat is still answering. Wait for it to finish, or stop it, then continue with an agent."
        }
        // The Mac's header offers handoff for a loaded archived chat, but the Archive's row is not a live title fallback.
        let putAway = ConversationMenuReading.isPutAway(id, state: opened?.state, conversations: engine.conversations, archived: engine.archived)
        let hasChat = opened?.state != nil ? opened?.items.isEmpty == false : !putAway && ConversationNames.given(row?.title) != nil
        return hasChat ? nil : "This chat has nothing in it yet to continue from"
    }

    /// Match the Mac's request. Omitting agentId chooses the orchestrator; the engine reads the chat and its attachments.
    static func parameters(chat: Int, project: String, otherAgent: String?, text: String) -> [String: Any] {
        var params: [String: Any] = ["id": chat, "projectId": project]
        if let otherAgent { params["agentId"] = otherAgent }
        let next = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !next.isEmpty { params["text"] = next }
        return params
    }

    enum Outcome: Equatable {
        case opened(Int)
        case refused(String)
        case unconfirmed
    }

    enum Submission: Equatable {
        case ready, sending, unconfirmed
        case refused(String)

        var canSend: Bool { self != .sending && self != .unconfirmed }
        var problem: String? {
            switch self {
            case .refused(let why): why
            case .unconfirmed: ConversationHandoff.uncertain
            case .ready, .sending: nil
            }
        }

        mutating func begin() -> Bool {
            guard canSend else { return false }
            self = .sending
            return true
        }

        mutating func finished(_ result: Outcome) {
            switch result {
            case .opened: self = .ready
            case .refused(let why): self = .refused(why)
            case .unconfirmed: self = .unconfirmed
            }
        }

        mutating func edited() {
            if self == .unconfirmed { self = .ready }
        }
    }

    static func send(on requests: ConversationMenuRequests, project: String, otherAgent: String?, text: String) async -> Outcome {
        do {
            let params = parameters(chat: requests.conversationID, project: project, otherAgent: otherAgent, text: text)
            let reply = try await requests.callOnParityChannel("chat.continueWithAgent", params)
            guard let id = reply["id"]?.intValue else { return .unconfirmed }
            return .opened(id)
        } catch is ConversationMenuRequests.ConnectionChanged {
            return .refused(ConversationMenuRequests.notOnItsConnection)
        } catch let error as EngineError where error.unanswered {
            return .unconfirmed
        } catch {
            return .refused(error.localizedDescription)
        }
    }

    static func links(_ row: ConversationSummary) -> [(id: Int, caption: String)] {
        if row.isChat { return (row.continuedIn ?? []).reversed().map { ($0, "Continued with an agent") } }
        if let source = row.continuedFrom { return [(source, "Continued from a chat")] }
        return []
    }
}

/// A sheet and its eventual navigation belong to one open session. A late response must not reopen or navigate it.
@MainActor
struct ConversationHandoffPresentation {
    struct Opening: Identifiable {
        let id = UUID()
        let requests: ConversationMenuRequests
    }

    var opening: Opening?
    private var paired = false
    private var destination: Int?

    mutating func show(on requests: ConversationMenuRequests, paired: Bool) {
        opening = Opening(requests: requests)
        self.paired = paired
        destination = nil
    }

    mutating func sessionChanged(open: Bool, paired: Bool) {
        if !open || self.paired != paired { clear() }
    }

    mutating func finish(_ id: Opening.ID, destination: Int?, open: Bool, paired: Bool) {
        sessionChanged(open: open, paired: paired)
        guard opening?.id == id else { return }
        self.destination = destination
        opening = nil
    }

    mutating func takeDestination(open: Bool, paired: Bool) -> Int? {
        sessionChanged(open: open, paired: paired)
        defer { clear() }
        return destination
    }

    mutating func clear() {
        opening = nil
        destination = nil
    }
}

/// The existing header menu, with one chat-only action. A native Menu item cannot itself host a sheet.
struct ConversationHandoffMenu<Items: View, MenuLabel: View>: View {
    let conversationID: Int
    let channel: (any EngineTransport)?
    @ViewBuilder let content: () -> Items
    @ViewBuilder let label: () -> MenuLabel
    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var macLink: PhoneLink?
    @Environment(\.openRoute) private var openRoute
    @State private var presentation = ConversationHandoffPresentation()
    @State private var menuProblem: String?

    private var paired: Bool { macLink?.paired == true }
    private var sessionOpen: Bool { ConversationBarControls.sessionOpen(macLink) }

    private var isChat: Bool {
        let engine = session.engine
        return ConversationNames.isChat(summary: engine.conversations.first { $0.id == conversationID },
                                        archived: engine.archived.first { $0.id == conversationID },
                                        state: engine.open[conversationID]?.state)
    }

    var body: some View {
        let requests = ConversationMenuRequests(session: session, conversationID: conversationID, channel: channel,
                                               attachedNow: ConversationMenuRequests.parityAttachedNow(macLink))
        Menu {
            content()
            if isChat {
                let refusal = ConversationHandoff.menuRefusal(on: requests)
                Button {
                    guard sessionOpen else { return }
                    if let why = ConversationHandoff.menuRefusal(on: requests) { menuProblem = why; return }
                    presentation.show(on: requests, paired: paired)
                } label: {
                    Label("Continue with an Agent…", systemImage: "arrowshape.turn.up.right")
                    if let refusal { Text(refusal) }
                }
                .disabled(refusal != nil)
            }
        } label: { label() }
        .alert("Chat not continued", isPresented: Binding(get: { menuProblem != nil }, set: { if !$0 { menuProblem = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(menuProblem ?? "") }
        .onChange(of: sessionOpen) { _, _ in sessionChanged() }
        .onChange(of: paired) { _, _ in sessionChanged() }
        .onChange(of: conversationID) { presentation.clear(); menuProblem = nil }
        .sheet(item: $presentation.opening, onDismiss: {
            if let id = presentation.takeDestination(open: sessionOpen, paired: paired) { openRoute(.conversation(id)) }
        }) { opening in
            ConversationHandoffSheet(requests: opening.requests, finish: { id in
                presentation.finish(opening.id, destination: id, open: sessionOpen, paired: paired)
            })
            .environment(session)
            .coveredInAppSwitcher()
        }
    }

    private func sessionChanged() {
        var instantly = Transaction()
        instantly.disablesAnimations = true
        withTransaction(instantly) {
            presentation.sessionChanged(open: sessionOpen, paired: paired)
            menuProblem = nil
        }
    }
}

struct ConversationHandoffLinks: View {
    let conversationID: Int
    @Environment(AppSession.self) private var session
    @Environment(\.openRoute) private var openRoute

    var body: some View {
        if let row = session.engine.conversations.first(where: { $0.id == conversationID }) {
            let links = ConversationHandoff.links(row)
            if !links.isEmpty {
                Menu {
                    ForEach(links, id: \.id) { link in
                        let title = session.engine.conversations.first { $0.id == link.id }?.title
                        Button(ConversationNames.given(title) ?? "Conversation \(link.id)") { openRoute(.conversation(link.id)) }
                    }
                } label: {
                    Label(links[0].caption, systemImage: "link")
                }
                .font(.footnote)
                .padding(.horizontal, 16)
            }
        }
    }
}

struct ConversationHandoffSheet: View {
    let requests: ConversationMenuRequests
    let finish: (Int?) -> Void
    #if DEBUG
    var picture: ConversationHandoffPicture? = nil
    #endif

    @Environment(AppSession.self) private var session
    @State private var projectID = ""
    @State private var agentID = ""
    @State private var text = ""
    @State private var submission: ConversationHandoff.Submission = .ready
    private var sending: Bool { submission == .sending }

    private var projects: [ProjectRow] { session.engine.projects.filter { $0.deletedAt == nil && $0.archivedAt == nil } }
    private var project: ProjectRow? { projects.first { $0.id == projectID } }
    private var orchestrator: AgentProfile? { project.flatMap { session.engine.agent($0.orchestratorId) } }
    private var others: [AgentProfile] {
        guard let project else { return [] }
        return session.engine.allAgents.filter { $0.projectId == project.id && $0.id != project.orchestratorId && $0.removedAt == nil }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }
    private var agent: AgentProfile? { agentID.isEmpty ? orchestrator : others.first { $0.id == agentID } }
    private var live: Bool {
        #if DEBUG
        if picture == .unavailable { return false }
        #endif
        return requests.parityChannelIsCurrent
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(summary)
                        .foregroundStyle(.secondary)
                }
                if !live {
                    Section { Label(ConversationHandoff.unavailable, systemImage: "wifi.slash") }
                }
                Section {
                    Picker("Project", selection: $projectID) {
                        if project == nil { Text("Choose a Project").tag(projectID) }
                        ForEach(projects) { Text($0.name).tag($0.id) }
                    }
                    .accessibilityLabel("Project")
                    Picker("Agent", selection: $agentID) {
                        Text(orchestratorName).tag("")
                        ForEach(others) { Text($0.name).tag($0.id) }
                        if !agentID.isEmpty, agent == nil { Text("Choose an Agent").tag(agentID) }
                    }
                    .accessibilityLabel("Agent")
                    .disabled(project == nil)
                } footer: {
                    if projects.isEmpty, live { Text("No existing projects. To make a project for this handoff, use your Mac.") }
                }
                .disabled(sending || !live)
                Section {
                    TextField("What should \(agent?.name ?? "the agent") do now?", text: $text, axis: .vertical)
                        .lineLimit(3...8)
                        .accessibilityLabel("What to do next")
                        .disabled(sending || !live)
                } header: {
                    Text("Next")
                } footer: {
                    Text("Leave it empty to have the agent read the chat and wait.")
                }
                if agent != nil {
                    Section {
                        Label("The agent uses its own tools and tool access. Nothing in the chat counts as an approval, and nothing chat mode remembers is passed on.", systemImage: "lock.shield")
                            .foregroundStyle(.secondary)
                    }
                }
                if let problem = submission.problem {
                    Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red) }
                }
                Section {
                    Button(sending ? "Continuing…" : "Continue", action: send)
                        .disabled(!submission.canSend || !live || project == nil || agent == nil)
                        .frame(maxWidth: .infinity)
                }
            }
            .navigationTitle("Continue with an Agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { finish(nil) }.disabled(sending) }
            }
        }
        .tint(.pi2Accent)
        .interactiveDismissDisabled(sending)
        .onChange(of: projectID) { agentID = ""; submission.edited() }
        .onChange(of: agentID) { submission.edited() }
        .onChange(of: text) { submission.edited() }
        .onAppear {
            if projectID.isEmpty, projects.count == 1 { projectID = projects[0].id }
            #if DEBUG
            if picture == .filled || picture == .unavailable {
                projectID = projects.first?.id ?? ""
                text = "Write a short plan and list the open questions."
            }
            #endif
        }
    }

    private var orchestratorName: String {
        guard let name = orchestrator?.name else { return "Its orchestrator" }
        return name.localizedCaseInsensitiveCompare("orchestrator") == .orderedSame ? name : "\(name) (orchestrator)"
    }

    private var summary: String {
        guard let agent, let project else {
            return "The chat goes to a project’s orchestrator, or another of its agents, with its messages, pictures and files. The chat stays as it is."
        }
        if agentID.isEmpty {
            return "The chat goes to \(project.name)’s orchestrator as a message from you in its conversation. The chat stays as it is and links to that conversation."
        }
        return "The chat goes to \(agent.name) as the first message of a new conversation in \(project.name). The chat stays as it is, and each links to the other."
    }

    private func send() {
        guard let project, let agent, submission.begin() else { return }
        let otherAgent = agentID.isEmpty ? nil : agent.id
        let next = text
        Task {
            let result = await ConversationHandoff.send(on: requests, project: project.id, otherAgent: otherAgent, text: next)
            submission.finished(result)
            if case .opened(let id) = result { finish(id) }
        }
    }

}
