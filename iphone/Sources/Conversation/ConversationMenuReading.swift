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
        /// The orchestrator's current conversation: the project's Start Fresh… (`projects.startFresh`, after asking). The
        /// conversation and the orchestrator it is for are remembered with the question, which is not answered for
        /// another (#1358).
        case project(id: String, orchestrator: String, conversation: Int, orchestratorID: String)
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
    /// Why the model and thinking are not offered here, when the conversation has a state and still is not given them: a
    /// project's conversation whose agent is not known is not given a model of its own. A side chat has no model line in
    /// this menu: its model is chosen in its sheet, above its field, for the project's side chats (#1364).
    var modelUnavailable: String?
    /// The model and thinking as they are, shown without a picker where they are not changed from here (put away).
    var modelShown: String?
    /// The model ticked in the list: the agent's own (nil for the app's default), or the conversation's.
    var selectedModel: ModelRef?
    /// The model's name as the menu says it ("Opus 5.5"), the app default's for an agent with none.
    var modelName = ""
    /// The model in use ran on the Mac and is not set up there now, and nothing takes its place (#1736): the menu says to
    /// choose another.
    var modelHeld = false
    var thinkingLevels: [String] = []
    var thinkingLevel: String?
    /// What an export is named, before its extension.
    var exportName = "Conversation"
    /// The conversation this one followed, and the one that followed it (Start Fresh).
    var links: [Link] = []

    /// Said by every control while the Mac cannot be reached, as the phone's other controls say it.
    static let notLive = "Your Mac can’t be reached right now."
    /// The engine's words for what it refuses in a conversation put away (`refuseIfPutAway`), a side chat
    /// (`SIDE_CHAT_REFUSALS`) and an archived project (`PROJECT_ARCHIVED`).
    static let archivedWords = "This conversation is archived. Restore it to carry on."
    static let sideChatFork = "A side chat cannot be forked."
    static let projectArchived = "This project is archived. Restore it first."
    /// A conversation put away: its model is shown, and changed only once it is restored (#1358).
    static let restoreToChange = "Restore the conversation to change its model."
    /// Start Fresh offered on a conversation the project no longer names as its current one with its orchestrator.
    static let newerConversation = "This project has a newer conversation with its orchestrator. Start afresh from that one."
    /// A project's conversation whose agent this iPhone does not know: its model is its agent's, which cannot be named.
    static let agentUnknown = "This conversation’s agent isn’t among your Mac’s agents now, so its model and thinking can’t be changed here."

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
        let putAway = isPutAway(conversationID, state: state, conversations: conversations, archived: archived)
        let sideChat = archivedRow?.sideChat != nil || state?.sideChat != nil

        if let state {
            reading.meter = meter(state)
        }

        // An earlier conversation with a project's orchestrator takes no messages (docs/projects.md, 3.5).
        let earlier = summary?.orchestrator == "earlier" ? "This is an earlier conversation with the orchestrator. Write in the current one." : nil
        reading.summaryRefusal = live ? earlier
            ?? (state?.compacting == true ? "Earlier messages are being summarised now." : nil)
            ?? (putAway ? archivedWords : nil)
            : notLive

        let agentID = summary?.runsAs ?? summary?.agentId ?? archivedRow?.agentId ?? state?.agent.agentId
        let agent = agents.first(where: { $0.id == agentID }) ?? agents.first(where: { $0.id == summary?.agentId })
        // The project, from the library, the Archive's own row, or the agent's, so that a conversation put away is still
        // known as the project's (#1358).
        let projectID = projectID(of: summary, in: conversations) ?? archivedRow?.projectId
            ?? archivedRow?.parent.flatMap { parent in conversations.first { $0.id == parent }?.projectId } ?? agent?.projectId
        let project = projectID.flatMap { id in projects.first { $0.id == id } }
        if summary?.orchestrator == "current", let project {
            let name = agents.first { $0.id == project.orchestratorId }?.name ?? "the orchestrator"
            // The question is for the conversation shown, and only while it is the project's current one with its
            // orchestrator: the project naming another one (a newer one the library has not caught up with) says so.
            reading.fresh = .project(id: project.id, orchestrator: name, conversation: conversationID, orchestratorID: project.orchestratorId)
            reading.freshRefusal = !live ? notLive
                : project.conversation != conversationID ? newerConversation
                : projectFreshRefusal(project, state: state, conversations: conversations, inbox: inbox, outgoing: outgoing)
        } else {
            reading.fresh = .context
            // The engine refuses a fresh context in a conversation put away, and a fork of one, of a side chat, or in an
            // archived project: said before either is chosen.
            reading.freshRefusal = live ? earlier ?? (putAway ? archivedWords : nil) : notLive
            reading.lastAnswer = items.last { $0.kind == "assistant" && $0.stop == "stop" }?.id
            // A project has one conversation with its orchestrator, which Start Fresh begins again (6.5).
            reading.forkRefusal = !live ? notLive
                : sideChat ? sideChatFork
                : putAway ? archivedWords
                : project?.archivedAt != nil ? projectArchived
                : summary?.orchestrator != nil ? "A project has one conversation with its orchestrator. To begin it again, use Start Fresh…"
                : reading.lastAnswer == nil ? "There is no finished answer to fork from yet." : nil
        }

        // The list knows a sub-chat's parent; for a sub-chat of an archived conversation, its state does.
        reading.parent = summary?.parent.flatMap { parent in conversations.first { $0.id == parent }?.id } ?? state?.agent.parent

        if chat, !sideChat { reading.web = state?.web }

        if sideChat {
            // Its model is the project's for its side chats, chosen above its field in the sheet (docs/projects.md 6.7), never
            // here: the bar's model line for a side chat goes, put away or not.
        } else if putAway {
            // Put away, whose agent it runs as cannot be told for sure: the Archive names the agent it was started with,
            // which can be a template the project keeps a copy of (engine carryover). Shown as it is, and changed only once
            // restored, so that nothing changes a template, or the conversation's own model, from here.
            if let info = state?.agent {
                reading.modelUnavailable = restoreToChange
                let name = (info.model ?? defaultModel).map { ref in models.first { $0.ref == ref }?.name ?? ref.modelId } ?? "Default model"
                reading.modelShown = info.thinkingLevel.map { "Model: \(name) · Thinking: \($0.capitalized)" } ?? "Model: \(name)"
            }
        } else if !chat, projectID != nil, agent == nil {
            // A project's conversation runs on its agent's model. Choosing one for the conversation itself would take it
            // out of following its agent (`ownModel`), so nothing is offered rather than that.
            if state != nil { reading.modelUnavailable = agentUnknown }
        } else if !chat, projectID != nil, let agent {
            reading.owner = .agent(id: agent.id, name: agent.name)
            reading.selectedModel = agent.model
            let current = models.first { $0.ref == (agent.model ?? defaultModel) }
            reading.modelName = current?.name ?? agent.model?.modelId ?? defaultModel?.modelId ?? "None"
            reading.modelHeld = LocalModelGone.isGone(agent.model ?? defaultModel, in: models)
            reading.thinkingLevels = current?.thinkingLevels ?? []
            reading.thinkingLevel = agent.thinkingLevel
        } else if !chat, agent == nil {
            // Whose conversation it is cannot be told: no model is offered rather than one of its own.
            if state != nil { reading.modelUnavailable = agentUnknown }
        } else if let info = state?.agent {
            // A chat, or a conversation outside projects: its own. Left out until the conversation's state has come, as
            // the Mac leaves its menu out (#502).
            reading.owner = .conversation
            reading.selectedModel = info.model
            let current = info.model.flatMap { ref in models.first { $0.ref == ref } }
            reading.modelName = current?.name ?? info.model?.modelId ?? "Model"
            reading.modelHeld = LocalModelGone.isGone(info.model, in: models)
            reading.thinkingLevels = current?.thinkingLevels ?? []
            reading.thinkingLevel = info.thinkingLevel
        }

        let title = ConversationNames.given(summary?.title) ?? ConversationNames.given(archivedRow?.title) ?? ConversationNames.given(state?.title)
        reading.exportName = exportName(title)
        reading.links = links(conversationID, summary: summary, conversations: conversations, archived: archived)
        return reading
    }

    /// The hub's bar: the orchestrator's model and thinking, for all its conversations (the Mac's `HubBar`:
    /// `OrchestratorModelMenu` and `ThinkingChoices`). Nil while the project's orchestrator is not among the agents.
    /// A project's conversation with its orchestrator that is put away (archived by hand) is no way to change the
    /// orchestrator: as in the conversation's own menu, the model is changed only once it is restored (#1358).
    static func orchestrator(
        of project: ProjectRow, live: Bool, agents: [AgentProfile], models: [ModelInfo], defaultModel: ModelRef?,
        conversations: [ConversationSummary] = [], archived: [ArchivedConversation] = [], state: ConversationState? = nil
    ) -> ConversationMenuReading? {
        guard let agent = agents.first(where: { $0.id == project.orchestratorId }) else { return nil }
        var reading = ConversationMenuReading(conversationID: project.conversation ?? 0, live: live)
        if let id = project.conversation, isPutAway(id, state: state, conversations: conversations, archived: archived) {
            reading.modelUnavailable = restoreToChange
            return reading
        }
        reading.owner = .agent(id: agent.id, name: agent.name)
        reading.selectedModel = agent.model
        let current = models.first { $0.ref == (agent.model ?? defaultModel) }
        reading.modelName = current?.name ?? agent.model?.modelId ?? defaultModel?.modelId ?? "None"
        reading.modelHeld = LocalModelGone.isGone(agent.model ?? defaultModel, in: models)
        reading.thinkingLevels = current?.thinkingLevels ?? []
        reading.thinkingLevel = agent.thinkingLevel
        return reading
    }

    /// Whether conversation `id` is put away: in the Archive, or a sub-chat of a conversation that is (its state says so,
    /// or the Archive lists its parent), whether or not the parent is in the library. Asked as the bar is drawn, and again
    /// as a model or thinking change would be sent.
    static func isPutAway(_ id: Int, state: ConversationState?, conversations: [ConversationSummary], archived: [ArchivedConversation]) -> Bool {
        let archivedRow = archived.first { $0.id == id }
        let parentID = conversations.first { $0.id == id }?.parent ?? archivedRow?.parent ?? state?.agent.parent
        return archivedRow != nil || state?.archived == true || parentID.map { parent in archived.contains { $0.id == parent } } == true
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

    /// Whether Start Fresh's question, asked for `conversation` with `orchestrator`, still stands for the project as the
    /// Mac now lists it: the same conversation with its orchestrator, and the same orchestrator (#1358).
    static func freshStands(project: String, conversation: Int, orchestrator: String, in projects: [ProjectRow]) -> Bool {
        guard let row = projects.first(where: { $0.id == project }) else { return false }
        return row.conversation == conversation && row.orchestratorId == orchestrator
    }

    /// The project a conversation belongs to, or its parent's for a sub-chat, as the conversation's screen reads it.
    static func projectID(of summary: ConversationSummary?, in conversations: [ConversationSummary]) -> String? {
        summary?.projectId ?? summary?.parent.flatMap { parent in conversations.first { $0.id == parent }?.projectId }
    }

    /// The most bytes of UTF-8 an export's suggested name has before its extension: well inside the 255 a file's name may
    /// have on the phone's and the Mac's disks, whatever letters the title is in.
    static let exportNameBytes = 120

    /// "Plan for Friday", as the Mac's save panel names the file: the title's first 60 characters, with no slash,
    /// backslash or colon, no control character, no dot or space at its start, and at most `exportNameBytes` bytes, cut
    /// between letters; "Conversation" when nothing is left.
    static func exportName(_ title: String?) -> String {
        var name = String((title ?? "").prefix(60))
        // Control characters (Cc) and line breaks become spaces; the marks that set the text's direction (embeddings,
        // overrides, isolates, and the Arabic letter, left-to-right and right-to-left marks), which could make a name read
        // as another extension, go. Joiners stay: emoji and some scripts need them.
        name = String(String.UnicodeScalarView(name.unicodeScalars.compactMap { scalar -> Unicode.Scalar? in
            if (0x202A...0x202E).contains(scalar.value) || (0x2066...0x2069).contains(scalar.value)
                || [0x061C, 0x200E, 0x200F].contains(scalar.value) { return nil }
            if scalar.properties.generalCategory == .control || CharacterSet.newlines.contains(scalar) { return " " }
            return "/\\:".unicodeScalars.contains(scalar) ? "-" : scalar
        }))
        name = String(name.drop { $0 == "." || $0.isWhitespace })
        var cut = ""
        for character in name {
            guard cut.utf8.count + String(character).utf8.count <= exportNameBytes else { break }
            cut.append(character)
        }
        cut = cut.trimmingCharacters(in: .whitespaces)
        return cut.isEmpty ? "Conversation" : cut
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
        let reading = make(
            conversationID: id, live: HubRequests.isLive(session), state: data?.state, items: data?.items ?? [],
            conversations: engine.conversations, archived: engine.archived, projects: engine.projects, agents: engine.allAgents,
            models: engine.allModels, defaultModel: engine.defaultModel, inbox: engine.inbox, outgoing: engine.outgoing[id] ?? []
        )
        return LeadConversationActions.override(reading, in: session) ?? reading
    }
}
