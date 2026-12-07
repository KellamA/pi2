import EngineKit
import Foundation
import PiModels

/// What a conversation's bar offers (#1358), read from the engine as the Mac's hub panels read it: the context meter
/// (`ContextMeter`, with Summarise and Start Fresh), the Conversation menu (`AgentPanelMenu`: Export, the agent's model
/// and thinking), a sub-chat's Parent (`ParentButton`), a chat's Web switch (`ChatWebSwitch`) and its model
/// (`ModelMenu`), and the links between a conversation begun with Start Fresh and the one it followed (`ChatContinue`).
/// Each control that cannot act now carries why, in the Mac's words, and while the Mac cannot be reached every one says
/// so: nothing here goes to the Outbox.
struct ConversationMenuReading: Equatable {
    /// Whose model and thinking the menu changes.
    enum ModelOwner: Equatable {
        /// In a project the conversation runs on its agent's model, which the engine reads at each message: the agent is
        /// changed, for all its conversations (`agents.save`, as the Mac's hub does, #642).
        case agent(id: String, name: String)
        /// A chat, or a conversation outside projects: the conversation's own (`conversation.configure`, `ModelMenu`).
        case conversation
    }

    /// Start Fresh, as the meter offers it.
    enum Fresh: Equatable {
        /// The orchestrator's current conversation: the project's Start Fresh… (`projects.startFresh`, after asking).
        case project(id: String, orchestrator: String)
        /// Any other: a fresh context of this conversation (`conversation.reset`), and Fork From Last Answer.
        case context
    }

    struct Meter: Equatable {
        /// How full the context is, 0 to 1; nil when the model's size is not known.
        let fraction: Double?
        /// What the meter shows: "45%", or the tokens used when the size is not known.
        let label: String
        /// The lines at the top of its menu, as the Mac's.
        let lines: [String]
    }

    struct Link: Equatable, Identifiable {
        let id: Int
        let symbol: String
        let text: String
        let hint: String
    }

    let conversationID: Int
    /// The Mac can be reached, so a request sent now goes to it.
    var live = true
    var meter: Meter?
    var summaryRefusal: String?
    var fresh: Fresh = .context
    var freshRefusal: String?
    /// The entry Fork From Last Answer forks at.
    var lastAnswer: Int?
    var forkRefusal: String?
    var parent: Int?
    /// A chat's web switch; nil for any other conversation.
    var web: Bool?
    var owner: ModelOwner?
    /// The model ticked in the list: the agent's own (nil for the app's default), or the conversation's.
    var selectedModel: ModelRef?
    /// The model's name as the menu says it ("Opus 5.5"), the app default's for an agent with none.
    var modelName = ""
    var thinkingLevels: [String] = []
    var thinkingLevel: String?
    /// What an export is named, before its extension.
    var exportName = "Conversation"
    /// The conversation this one followed, and the one that followed it (Start Fresh).
    var links: [Link] = []

    /// Said by every control while the Mac cannot be reached, as the phone's other controls say it.
    static let notLive = "Your Mac can’t be reached right now."

    /// The Mac's words for Start Fresh's confirmation (`ProjectHubView.freshWords`).
    static let freshWords = "The new conversation begins with the project as it stands: who is working, what waits for you, the reports not yet read and the work. It has the project’s rules and notes, as every conversation in the project does, but not this conversation’s messages. Work handed out and not yet reported goes on, and reports to the new one.\n\nThis conversation is kept and can be read, linked from the new one, but takes no more messages."

    /// What the bar offers for `conversationID`, from the engine's lists and the conversation's state.
    @MainActor
    static func make(
        conversationID: Int, live: Bool, state: ConversationState?, items: [Item], conversations: [ConversationSummary],
        archived: [ArchivedConversation], projects: [ProjectRow], agents: [AgentProfile], models: [ModelInfo],
        defaultModel: ModelRef?, inbox: [InboxItem], outgoing: [OutgoingMessage]
    ) -> ConversationMenuReading {
        var reading = ConversationMenuReading(conversationID: conversationID, live: live)
        let summary = conversations.first { $0.id == conversationID }
        let archivedRow = archived.first { $0.id == conversationID }
        let chat = summary?.isChat == true || archivedRow?.isChat == true || state?.chat == true

        if let state {
            reading.meter = meter(state)
        }

        // An earlier conversation with a project's orchestrator takes no messages (docs/projects.md, 3.5).
        let earlier = summary?.orchestrator == "earlier" ? "This is an earlier conversation with the orchestrator. Write in the current one." : nil
        reading.summaryRefusal = live ? earlier
            ?? (state?.compacting == true ? "Earlier messages are being summarised now." : nil)
            ?? (state?.archived == true || archivedRow != nil ? "This conversation is archived. Restore it to carry on." : nil)
            : notLive

        let project = projectID(of: summary, in: conversations).flatMap { id in projects.first { $0.id == id } }
        if summary?.orchestrator == "current", let project {
            let name = agents.first { $0.id == project.orchestratorId }?.name ?? "the orchestrator"
            reading.fresh = .project(id: project.id, orchestrator: name)
            reading.freshRefusal = live ? projectFreshRefusal(project, state: state, conversations: conversations, inbox: inbox, outgoing: outgoing) : notLive
        } else {
            reading.fresh = .context
            reading.freshRefusal = live ? earlier : notLive
            reading.lastAnswer = items.last { $0.kind == "assistant" && $0.stop == "stop" }?.id
            // A project has one conversation with its orchestrator, which Start Fresh begins again (6.5).
            reading.forkRefusal = !live ? notLive
                : summary?.orchestrator != nil ? "A project has one conversation with its orchestrator. To begin it again, use Start Fresh…"
                : reading.lastAnswer == nil ? "There is no finished answer to fork from yet." : nil
        }

        // The list knows a sub-chat's parent; for a sub-chat of an archived conversation, its state does.
        reading.parent = summary?.parent.flatMap { parent in conversations.first { $0.id == parent }?.id } ?? state?.agent.parent

        if chat { reading.web = state?.web }

        let agentID = summary?.runsAs ?? summary?.agentId ?? archivedRow?.agentId ?? state?.agent.agentId
        if project != nil, !chat, let agent = agents.first(where: { $0.id == agentID }) ?? agents.first(where: { $0.id == summary?.agentId }) {
            reading.owner = .agent(id: agent.id, name: agent.name)
            reading.selectedModel = agent.model
            let current = models.first { $0.ref == (agent.model ?? defaultModel) }
            reading.modelName = current?.name ?? agent.model?.modelId ?? defaultModel?.modelId ?? "None"
            reading.thinkingLevels = current?.thinkingLevels ?? []
            reading.thinkingLevel = agent.thinkingLevel
        } else if let agent = state?.agent {
            // Left out until the conversation's state has come, as the Mac leaves its menu out (#502).
            reading.owner = .conversation
            reading.selectedModel = agent.model
            let current = agent.model.flatMap { ref in models.first { $0.ref == ref } }
            reading.modelName = current?.name ?? agent.model?.modelId ?? "Model"
            reading.thinkingLevels = current?.thinkingLevels ?? []
            reading.thinkingLevel = agent.thinkingLevel
        }

        let title = ConversationNames.given(summary?.title) ?? ConversationNames.given(archivedRow?.title) ?? ConversationNames.given(state?.title)
        reading.exportName = exportName(title)
        reading.links = links(conversationID, summary: summary, conversations: conversations, archived: archived)
        return reading
    }

    /// The hub's bar: the orchestrator's model and thinking, for all its conversations (the Mac's `HubBar`:
    /// `OrchestratorModelMenu` and `ThinkingChoices`). Nil while the project's orchestrator is not among the agents.
    static func orchestrator(
        of project: ProjectRow, live: Bool, agents: [AgentProfile], models: [ModelInfo], defaultModel: ModelRef?
    ) -> ConversationMenuReading? {
        guard let agent = agents.first(where: { $0.id == project.orchestratorId }) else { return nil }
        var reading = ConversationMenuReading(conversationID: project.conversation ?? 0, live: live)
        reading.owner = .agent(id: agent.id, name: agent.name)
        reading.selectedModel = agent.model
        let current = models.first { $0.ref == (agent.model ?? defaultModel) }
        reading.modelName = current?.name ?? agent.model?.modelId ?? defaultModel?.modelId ?? "None"
        reading.thinkingLevels = current?.thinkingLevels ?? []
        reading.thinkingLevel = agent.thinkingLevel
        return reading
    }

    /// The meter's label and lines, as the Mac's `ContextMeter` says them.
    static func meter(_ state: ConversationState) -> Meter {
        var lines: [String] = []
        let context = state.context
        lines.append(context.window.map { "Context: \(Formats.tokens(context.used)) of \(Formats.tokens($0)) tokens" } ?? "Context: \(Formats.tokens(context.used)) tokens")
        if let read = state.lastRequestInputTokens {
            lines.append("Last request read \(Formats.tokens(read)) tokens")
        }
        lines.append("This conversation: \(Formats.usage(tokens: state.usage.tokens, cost: state.usage.cost))")
        let label = context.fraction.map { "\(Int(($0 * 100).rounded()))%" } ?? Formats.tokens(context.used)
        return Meter(fraction: context.fraction, label: label, lines: lines)
    }

    /// Why Start Fresh cannot be done for a project now, in the words the engine refuses it with (docs/projects.md, 6.5),
    /// as the Mac's `freshRefusal` says them before it is chosen; nil when it can.
    static func projectFreshRefusal(
        _ project: ProjectRow, state: ConversationState?, conversations: [ConversationSummary], inbox: [InboxItem], outgoing: [OutgoingMessage]
    ) -> String? {
        if project.archivedAt != nil { return "This project is archived. Restore it first." }
        guard let id = project.conversation else { return "The conversation with the orchestrator is still being started." }
        if inbox.contains(where: { $0.conversationId == id }) { return "Answer what the orchestrator is waiting for first." }
        if state?.queued.contains(where: { $0.mode != "write" }) == true || !outgoing.isEmpty {
            return "Send or take back your queued message first."
        }
        if state?.busy == true || conversations.first(where: { $0.id == id })?.busy == true {
            return "The orchestrator is answering. Let it finish, or stop it, first."
        }
        return nil
    }

    /// The project a conversation belongs to, or its parent's for a sub-chat, as the conversation's screen reads it.
    static func projectID(of summary: ConversationSummary?, in conversations: [ConversationSummary]) -> String? {
        summary?.projectId ?? summary?.parent.flatMap { parent in conversations.first { $0.id == parent }?.projectId }
    }

    /// "Plan for Friday", as the Mac's save panel names the file: the title's first 60 characters, no slash.
    static func exportName(_ title: String?) -> String {
        let name = title ?? "Conversation"
        return String(name.prefix(60)).replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
    }

    /// A conversation with a project's orchestrator begun with Start Fresh, and the one it followed, each linking to the
    /// other (docs/projects.md, 6.5), in the Mac's words (`ChatContinue.freshLinks`).
    static func links(_ id: Int, summary: ConversationSummary?, conversations: [ConversationSummary], archived: [ArchivedConversation]) -> [Link] {
        var links: [Link] = []
        if let from = summary?.freshFrom, conversations.contains(where: { $0.id == from }) || archived.contains(where: { $0.id == from }) {
            links.append(Link(id: from, symbol: "arrow.uturn.backward", text: "Started fresh from an earlier conversation with the orchestrator",
                              hint: "Opens the conversation this one followed. It is kept, but takes no more messages."))
        }
        if let next = conversations.first(where: { $0.freshFrom == id }) {
            links.append(Link(id: next.id, symbol: "arrow.forward", text: "Continued in a fresh conversation",
                              hint: "Opens the conversation with the orchestrator that followed this one."))
        }
        return links
    }
}

extension ConversationMenuReading {
    /// What the bar offers for a conversation now, read from the session.
    @MainActor
    static func of(_ id: Int, in session: AppSession) -> ConversationMenuReading {
        let engine = session.engine
        let data = engine.open[id]
        return make(
            conversationID: id, live: HubRequests.isLive(session), state: data?.state, items: data?.items ?? [],
            conversations: engine.conversations, archived: engine.archived, projects: engine.projects, agents: engine.allAgents,
            models: engine.allModels, defaultModel: engine.defaultModel, inbox: engine.inbox, outgoing: engine.outgoing[id] ?? []
        )
    }
}
