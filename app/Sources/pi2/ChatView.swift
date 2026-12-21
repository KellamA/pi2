import ComposeKit
import ComputerKit
import BrowserKit
import MenuKit
import PiModels
import SwiftUI
import TranscriptKit
import WebKit
import WindowKit

struct ChatView: View {
    let engine: EngineClient
    let id: Int
    /// Shown in chat mode (ChatMode.swift): one centred column, no agent, and while it is empty the message field in the
    /// middle with a few ways to begin.
    var chat = false
    /// Whether this is the conversation with the person's attention: the only one, or the focused one of several
    /// panes. Only that one takes the keyboard and ⌘Return.
    var active = true
    /// Goes up when the person moves here with the keyboard, so the message field takes it.
    var focusRequest = 0
    /// Called when the message field takes the keyboard while this is not the active pane.
    var onFocus: () -> Void = {}
    /// The orchestrator's conversation on its hub: a button beside the message field opens the project's side chat
    /// (#1271).
    var askAside: (() -> Void)? = nil
    /// A project's side chat in its pane (#1271): it names no agent, and asks about the project.
    var sideChat = false
    @Environment(\.inSplitPane) private var inSplitPane

    @State private var steer = true
    @State private var dropTargeted = false
    @State private var heightAboveComposer: CGFloat = 0
    @State private var retryingSummary = false
    @State private var summaryNote = ""
    @FocusState private var composerFocused: Bool
    /// Whether the message field is to take the keyboard once the page has shown the conversation.
    @State private var focusOnceShown = false
    /// Whether the message field is too narrow for the agent's name and Stop's word beside its buttons, as in the
    /// narrowest of a hub's panes (#657).
    @State private var narrowComposer = false

    private var data: OpenConversation? { engine.open[id] }
    private var items: [Item] { data?.items ?? [] }
    private var state: ConversationState? { data?.state }
    private var busy: Bool { state?.busy ?? false }
    private var summary: ConversationSummary? { engine.conversations.first { $0.id == id } }
    private var parent: ConversationSummary? { summary?.parent.flatMap { parent in engine.conversations.first { $0.id == parent } } }
    /// The conversation, or the one it is a sub-chat of, is in the Archive: it can be read but not continued.
    private var archived: Bool { state?.archived == true || engine.archived.contains { $0.id == id } }
    /// The room either side, less in a pane.
    private var inset: CGFloat { inSplitPane ? 12 : 28 }
    private var isChat: Bool { chat || engine.isChat(id) }
    /// A project's side chat, on its hub or put away in the Archive (docs/projects.md, 6.7): it is never restored.
    private var isSideChat: Bool { sideChat || state?.sideChat != nil }
    /// Nothing in it yet, and nothing on its way: a message just sent counts, so its page shows it going.
    private var isEmpty: Bool { state != nil && items.isEmpty && !busy && state?.partial == nil && engine.outgoing[id] == nil }

    var body: some View {
        VStack(spacing: 0) {
            AllowEverythingBanner(engine: engine, conversation: summary, inset: inset)
            if isChat, isEmpty, !archived, let draft = data?.draft {
                ChatStart(pick: { start($0, draft: draft) }) { composer(draft) }
            } else {
                conversation
            }
        }
        .background(Theme.window)
        // Files and pictures dropped anywhere on the conversation are attached to the draft.
        .onDrop(of: [.fileURL, .image], isTargeted: $dropTargeted) { providers in
            guard !archived, let draft = data?.draft else { return false }
            draft.attachments.add(dropped: providers)
            composerFocused = true
            return true
        }
        .overlay { if dropTargeted { DropHighlight() } }
        .onAppear {
            engine.openConversation(id)
            // The message field takes the keyboard once the page has shown the conversation, not as the pane is made:
            // making it the first responder costs the main thread some 10 ms, which held up the page's first frame
            // (#502). What shows no page takes it at once.
            if active { focusOnceShown = true }
            if !showsPage { pageShown() }
        }
        .onChange(of: focusRequest) { if active { composerFocused = true } }
        // A conversation found empty shows its introduction, or a chat's beginning, rather than the page; and one that
        // takes long to come (the engine away, say) can be written to meanwhile, as before.
        .onChange(of: isEmpty) { if isEmpty { pageShown() } }
        .task {
            try? await Task.sleep(for: .milliseconds(300))
            if !Task.isCancelled { pageShown() }
        }
        // Moving to another pane takes the keyboard along, so typing never goes to a pane the person has left. A click
        // on the conversation page leaves the keyboard with the page, where it can copy what was selected.
        .onChange(of: active) { _, active in
            if !active {
                composerFocused = false
                focusOnceShown = false
            } else if !Self.pageHasKeyboard {
                composerFocused = true
            }
        }
        .onChange(of: composerFocused) { _, focused in if focused && !active { onFocus() } }
    }

    /// Whether the conversation shows as its page (`ConversationTranscript`), which comes into view once it has drawn it.
    private var showsPage: Bool { TranscriptPage.folder != nil && !isEmpty }

    /// The page has shown the conversation, or it turned out to show none, or it is long in coming: the window's
    /// controls for it can be made, and the message field takes the keyboard if it was waiting to.
    private func pageShown() {
        data?.markShown()
        guard focusOnceShown else { return }
        focusOnceShown = false
        if active { composerFocused = true }
    }

    /// A way to begin an empty chat, put in the message field to finish or send.
    private func start(_ starter: ChatStarter, draft: ConversationDraft) {
        draft.text = starter.text
        if starter.attaches { draft.attachments.chooseFiles() }
        composerFocused = true
    }

    /// The transcript, what is going on, and the message field. A chat keeps them in one column.
    private var conversation: some View {
        let requests = engine.inbox.filter { $0.rootConversationId == id && $0.conversationId != id }
        return VStack(spacing: 0) {
            VStack(spacing: 0) {
                transcript
                if !requests.isEmpty {
                    ConversationRequests(requests, availableHeight: heightAboveComposer) { item in
                        // The Inbox calls a waiting `present` a question; Needs you sends its decision with the same id.
                        let decision = engine.needs.first { $0.id == item.id && $0.blocking && $0.kind == "decision" }
                        InboxCard(engine: engine, item: item, showsSource: true, decision: decision)
                            .padding(.horizontal, inset).padding(.top, 8)
                    }
                    .frame(maxWidth: isChat ? ChatColumn.width : .infinity)
                }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heightAboveComposer = $0 }
            composerArea.layoutPriority(requests.count > 1 ? 1 : 0)
        }
    }

    @ViewBuilder
    private var transcript: some View {
        // Until the conversation has come, the page loads beside the request, hidden, and says it is loading meanwhile
        // (ConversationTranscript), rather than show an empty pane that reads as broken.
        if isSideChat, state != nil, isEmpty {
            SideChatIntro()
                .frame(minHeight: 0)
                .clipped()
        } else if !isChat, let state, isEmpty {
            AgentIntro(engine: engine, agent: state.agent, isSubChat: parent != nil, projectInstructions: state.projectInstructions, projectInstructionFiles: state.projectInstructionFiles)
                // In a short pane the introduction gives way, so the message field stays in view.
                .frame(minHeight: 0)
                .clipped()
        } else {
            ConversationTranscript(
                engine: engine, conversationID: id, items: items, earlier: data?.earlier ?? 0,
                older: TranscriptFeed.Older(more: data?.more ?? false, loading: data?.loadingOlder ?? false), state: state,
                onShown: pageShown
            )
        }
    }

    private var composerArea: some View {
        VStack(spacing: 0) {
            if state?.compacting == true {
                banner("Summarising earlier messages to free up context…", systemImage: "arrow.down.right.and.arrow.up.left", color: Theme.acc)
            }
            if let error = state?.compactionError, state?.compacting != true {
                compactionBanner(error, errorID: state?.compactionErrorId)
            }
            // Its sub-chats that wait for a provider's limit, in one line kept up to date (#343).
            let subChats = engine.subChatLimitWaits[id] ?? []
            if let line = LimitWait.subChatsLine(subChats) {
                limitBanner(line, excluding: Set(subChats.compactMap(\.model)), params: ["subChats": true],
                            help: "Continue the waiting sub-chats with a different model")
            }
            if let wait = state?.limitWait {
                let current = wait.model ?? state?.agent.model
                limitBanner(wait.sentence, excluding: Set([current].compactMap { $0 }), params: ["since": wait.since],
                            help: "Continue this run with a different model")
            } else if let retry = state?.retry {
                // A stream the provider closed is not the network going away, and says so (#550).
                let text = retry.closed == true ? "The provider closed the connection. Trying again…"
                    : retry.network == true ? "No network just now. Trying again…"
                    : "The request failed and will be retried: \(retry.error)"
                banner(text, systemImage: "arrow.clockwise", color: Theme.warn)
            }
            if let failure = state?.failure, !busy {
                let stopped = failure.reason == "aborted"
                HStack(spacing: 10) {
                    Image(systemName: stopped ? "stop.circle" : "exclamationmark.triangle.fill")
                        .foregroundStyle(stopped ? Theme.tx2 : Theme.bad)
                    Text(failure.message).foregroundStyle(stopped ? Theme.tx2 : Theme.tx).lineLimit(3)
                    Spacer()
                    // An archived conversation is restored first; there is nothing to continue until then.
                    if failure.reason != "nothing_to_answer", !archived {
                        Button("Continue", systemImage: "play.fill") { engine.perform("continue", ["id": id]) }
                            .buttonStyle(.piSecondary)
                            .help("Resume the run from where it stopped, without typing a new message")
                    }
                }
                .font(.system(size: 12.5))
                .padding(.horizontal, 12).padding(.vertical, 9)
                .panel(fill: stopped ? Theme.panel : Theme.bad.opacity(0.08), border: stopped ? Theme.line : Theme.bad.opacity(0.35))
                .padding(.horizontal, inset).padding(.top, 8)
            }
            ContinuedLinks(engine: engine, id: id, inset: inset)
            BackgroundStrip(engine: engine, id: id, inset: inset)
            WakeStrip(engine: engine, id: id, inset: inset)
            PlanStrip(state: state)
            if archived {
                archivedBar
            } else {
                queue
                if let draft = data?.draft { composer(draft) }
            }
        }
        .frame(maxWidth: isChat ? ChatColumn.width : .infinity)
    }

    /// Whether a conversation page (a web view) has the keyboard in the key window.
    private static var pageHasKeyboard: Bool {
        var view = NSApp.keyWindow?.firstResponder as? NSView
        while let current = view {
            if current is WKWebView { return true }
            view = current.superview
        }
        return false
    }

    /// In place of the message field for an archived conversation: what it is, and the way back.
    private var archivedBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "archivebox").foregroundStyle(Theme.tx2)
            if isSideChat {
                // Put away for good: a new one is opened from the project's hub (docs/projects.md, 6.7).
                Text("This side chat was put away. You can read it; to ask again, open a side chat from the project’s hub.").foregroundStyle(Theme.tx2)
                Spacer()
            } else if let root = state?.agent.parent, !engine.archived.contains(where: { $0.id == id }) {
                Text("This sub-chat belongs to an archived conversation. Restore that conversation to carry on.").foregroundStyle(Theme.tx2)
                Spacer()
                Button("Restore") { engine.perform("conversation.unarchive", ["id": root]) }
                    .buttonStyle(.piPrimary)
            } else {
                Text(isChat ? "This chat is archived. You can read it; restore it to carry on." : state?.agent.parent == nil ? "This conversation is archived. You can read it; restore it to carry on." : "This sub-chat is archived. You can read it; restore it to carry on.").foregroundStyle(Theme.tx2)
                Spacer()
                Button("Restore") { engine.perform("conversation.unarchive", ["id": id]) }
                    .buttonStyle(.piPrimary)
            }
        }
        .font(.system(size: 12.5))
        .padding(.horizontal, 12).padding(.vertical, 9)
        .panel()
        .padding(.horizontal, inset).padding(.vertical, 12)
    }

    private func banner(_ text: String, systemImage: String, color: Color) -> some View {
        Label(text, systemImage: systemImage)
            .font(.system(size: 12.5))
            .foregroundStyle(color)
            .lineLimit(3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.vertical, 8)
            .panel(fill: color.opacity(0.08), border: color.opacity(0.3))
            .padding(.horizontal, inset).padding(.top, 8)
    }

    private func compactionBanner(_ error: String, errorID: Int?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(error, systemImage: "exclamationmark.triangle")
                .foregroundStyle(Theme.warn)
                .frame(maxWidth: .infinity, alignment: .leading)
            HStack {
                if !archived {
                    Button("Try Again…") {
                        summaryNote = ""
                        retryingSummary = true
                    }
                    .disabled(busy)
                }
                if let errorID {
                    Button("Dismiss") { engine.perform("conversation.dismissCompactionError", ["id": id, "errorId": errorID]) }
                }
            }
            .buttonStyle(.piSecondary)
        }
        .font(.system(size: 12.5))
        .padding(.horizontal, 12).padding(.vertical, 8)
        .panel(fill: Theme.warn.opacity(0.08), border: Theme.warn.opacity(0.3))
        .padding(.horizontal, inset).padding(.top, 8)
        .alert("Summarise earlier messages?", isPresented: $retryingSummary) {
            TextField("What should the summary keep? (optional)", text: $summaryNote)
            Button("Summarise") { engine.perform("conversation.compact", ["id": id, "instructions": summaryNote]) }
            Button("Cancel", role: .cancel) {}
        }
    }

    private func limitBanner(_ text: String, excluding: Set<ModelRef>, params: [String: Any], help: String) -> some View {
        HStack(spacing: 10) {
            Label(text, systemImage: "hourglass")
                .foregroundStyle(Theme.warn)
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
            if !archived, engine.models.contains(where: { !excluding.contains($0.ref) }) {
                Menu("Carry on with…") {
                    ModelChoices(engine: engine, excluding: excluding) { model in
                        var choice = params
                        choice["id"] = id
                        choice["model"] = ["provider": model.provider, "modelId": model.id]
                        engine.perform("conversation.carryOn", choice)
                    }
                }
                .fixedSize()
                .help(help)
                .accessibilityHint(help)
            }
        }
        .font(.system(size: 12.5))
        .padding(.horizontal, 12).padding(.vertical, 8)
        .panel(fill: Theme.warn.opacity(0.08), border: Theme.warn.opacity(0.3))
        .padding(.horizontal, inset).padding(.top, 8)
    }

    @ViewBuilder
    private var queue: some View {
        let queued = state?.queued ?? []
        let outgoing = engine.outgoing[id] ?? []
        if !queued.isEmpty || !outgoing.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    // Sent, and not shown by the conversation yet: the person sees at once that it was taken.
                    ForEach(outgoing) { message in
                        HStack(spacing: 6) {
                            if message.submission == nil {
                                ProgressView().controlSize(.mini)
                                Text(engine.status == .connected ? "Sending" : "Sending when the engine is back").foregroundStyle(Theme.tx3)
                            } else {
                                Image(systemName: "checkmark").foregroundStyle(Theme.ok)
                                Text("Sent").foregroundStyle(Theme.tx3)
                            }
                            Text(message.summary).lineLimit(1).frame(maxWidth: 260, alignment: .leading)
                        }
                        .help(message.submission == nil ? "pi² is handing this message to its engine. It will not be lost or sent twice." : "The engine has this message.")
                        .font(.system(size: 12))
                        .padding(.horizontal, 9).padding(.vertical, 4)
                        .panel(radius: 8, fill: Theme.card, border: Theme.line2)
                        .accessibilityElement(children: .combine)
                    }
                    ForEach(queued) { item in
                        HStack(spacing: 6) {
                            Text(queuedLabel(item)).foregroundStyle(Theme.tx3).lineLimit(1).frame(maxWidth: 260, alignment: .leading)
                            Text(item.summary).lineLimit(1).frame(maxWidth: 260, alignment: .leading)
                            Button("Remove", systemImage: "xmark") {
                                engine.perform("withdraw", ["submissionId": item.id])
                            }
                            .labelStyle(.iconOnly)
                            .buttonStyle(.borderless)
                            .foregroundStyle(Theme.tx3)
                            .help("Remove this message before it is sent to the model")
                        }
                        .help(queuedHelp(item))
                        .font(.system(size: 12))
                        .padding(.horizontal, 9).padding(.vertical, 4)
                        .panel(radius: 8, fill: Theme.card, border: Theme.line2)
                    }
                }
                .padding(.horizontal, inset)
            }
            .padding(.top, 8)
        }
    }

    /// What a queued message is waiting for, on its chip: a steer waits for the calls that cannot be left (heed.ts).
    private func queuedLabel(_ item: QueuedInput) -> String {
        guard item.mode == "steer" else { return "Queued until the answer" }
        // Waiting for a provider's limit, it goes with the first request after the wait (#324).
        if let limit = state?.limitWait { return "After \(limit.provider)’s \(limit.kind == "overloaded" ? "overload" : "limit"), \(limit.untilText)" }
        return state?.messageWaits?.waitingFor.map { "After \($0)" } ?? "Steering"
    }

    private func queuedHelp(_ item: QueuedInput) -> String {
        if item.mode == "steer", let limit = state?.limitWait {
            return "\(agentName) reads this with its first request after the wait for \(limit.provider), at \(limit.untilText): it cannot be answered before. Remove it to take it back; Stop ends the run now."
        }
        guard item.mode == "steer" else { return "\(agentName) reads this once it has answered. Stop ends the run now." }
        if let waiting = state?.messageWaits?.waitingFor { return "\(agentName) reads this once \(waiting) has finished: it cannot be left half done. Stop ends the run now." }
        return "\(agentName) reads this after its current step."
    }

    private var agentName: String { isSideChat ? "the side chat" : engine.agent(state?.agent.agentId)?.name ?? "the agent" }

    private var placeholder: String {
        if isSideChat {
            if busy { return steer ? "Add to your question while it answers…" : "Ask next, once it has answered…" }
            return SideChatWords.placeholder
        }
        if busy { return steer ? "Steer \(agentName) while it works…" : "Queue a follow-up for \(agentName)…" }
        return parent == nil ? "Message \(agentName)…" : "Message \(agentName) directly…"
    }

    /// A chat's message field: no agent to name, and a message written during an answer waits for it to finish.
    private var chatPlaceholder: String { busy ? "Write your next message…" : "Ask anything" }

    /// The conversation's model, when it is known not to take pictures.
    private var blindModel: String? {
        guard let ref = state?.agent.model, let model = engine.allModels.first(where: { $0.ref == ref }), model.vision == false else { return nil }
        return model.name
    }

    /// While the agent works: what happens to a message sent now, so the person knows before sending (heed.ts).
    @ViewBuilder
    private var arrival: some View {
        // A chat's messages are always queued, and its line would only say so.
        if busy, !isChat, let waits = state?.messageWaits {
            Text(waits.sentence(agent: isSideChat ? "The side chat" : engine.agent(state?.agent.agentId)?.name ?? "The agent", steer: steer, limit: state?.limitWait))
                .font(.system(size: 11.5))
                .foregroundStyle(Theme.tx3)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("message-arrival")
        }
    }

    private func composer(_ draft: ConversationDraft) -> some View {
        @Bindable var draft = draft
        let attachments = draft.attachments
        let canSend = canSend(draft)
        return VStack(alignment: .leading, spacing: 10) {
            AttachmentStrip(attachments: attachments, blindModel: blindModel)
            arrival
            if isChat, state?.web == false { ChatWebOffNote() }
            TextField(isChat ? chatPlaceholder : placeholder, text: $draft.text, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.system(size: 13.5))
                .lineLimit(1...10)
                .focused($composerFocused)
                // Return sends; Shift-Return or Option-Return starts a new line.
                .sendsOnReturn { send(draft) }
                .accessibilityIdentifier("composer")
                .padding(.horizontal, 2).padding(.top, 2)
                // ⌘V with a picture, files or a very long text on the pasteboard attaches them.
                .background(PasteCatcher(active: composerFocused, dragging: dropTargeted) { attachments.paste() })
            HStack(spacing: 8) {
                Button("Attach", systemImage: "paperclip") {
                    attachments.chooseFiles()
                    composerFocused = true
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
                .foregroundStyle(Theme.tx2)
                .help("Attach pictures or files. You can also paste them, or drop them on the conversation.")
                .accessibilityLabel("Attach Files")
                if let askAside {
                    SideChatButton(action: askAside)
                }
                if isChat, let web = state?.web { ChatWebSwitch(engine: engine, id: id, on: web) }
                // A side chat's model, the project's for its side chats from the next question (#1347).
                if isSideChat, let agent = state?.agent {
                    ModelMenu(engine: engine, id: id, agent: agent, help: SideChatWords.modelHelp(state?.sideChatModel, models: engine.allModels), next: state?.sideChatModel?.next, noneOffered: state?.sideChatModel?.from == "none", nextOnly: state?.sideChatModel != nil, held: LocalModelGone.heldBySideChat(state?.sideChatModel, in: engine.allModels))
                        .menuStyle(.button)
                        .buttonStyle(.borderless)
                        .controlSize(.small)
                        .foregroundStyle(Theme.tx2)
                        .disabled(engine.status != .connected)
                        .lineLimit(1)
                }
                if !isChat, !isSideChat, let agent = engine.agent(state?.agent.agentId) {
                    HStack(spacing: 6) {
                        AgentAvatar(agent: agent, size: 16)
                        // In a narrow pane the name gives way, so that Stop and Send keep their room (#657).
                        if !narrowComposer { Text(agent.name).foregroundStyle(Theme.tx2).lineLimit(1) }
                    }
                    .font(.system(size: 12))
                    .padding(.horizontal, 7).padding(.vertical, 3)
                    .background(Theme.card, in: .rect(cornerRadius: 7))
                    .help("You are talking to \(agent.name)")
                }
                Spacer()
                if busy {
                    if !isChat { SteerQueuePicker(steer: $steer) }
                    Button { engine.perform("abort", ["id": id]) } label: {
                        if narrowComposer { Image(systemName: "stop.fill") } else { Label("Stop", systemImage: "stop.fill") }
                    }
                        .buttonStyle(.piDanger)
                        .accessibilityLabel("Stop")
                        .help(isChat ? "Stop the answer (⌘.)" : "Stop the run and everything it started (⌘.)")
                }
                Button { send(draft) } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(Theme.onAcc)
                        .frame(width: 28, height: 28)
                        .background(Theme.acc, in: .circle)
                }
                .buttonStyle(.plain)
                .opacity(canSend ? 1 : 0.35)
                .disabled(!canSend)
                .keyboardShortcut(active ? KeyboardShortcut(.return, modifiers: .command) : nil)
                .help("Send (Return). Shift-Return starts a new line.")
                .accessibilityLabel("Send")
            }
        }
        .padding(12)
        .panel(radius: 14, border: composerFocused ? Theme.acc.opacity(0.55) : Theme.line2)
        .onGeometryChange(for: Bool.self) { $0.size.width < 420 } action: { narrowComposer = $0 }
        .animation(.easeOut(duration: 0.15), value: composerFocused)
        .padding(.horizontal, inset).padding(.top, 10).padding(.bottom, 18)
    }

    private func canSend(_ draft: ConversationDraft) -> Bool {
        // Attachments can be the whole message. One still being read, or one the model cannot take, holds it back.
        let attachments = draft.attachments
        let hasContent = !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.ready.isEmpty
        return !archived && engine.status == .connected && hasContent && !attachments.isReading && attachments.problem(blindModel: blindModel) == nil
    }

    private func send(_ draft: ConversationDraft) {
        guard canSend(draft) else { return }
        // A chat has no work to steer: a message sent during an answer is answered after it.
        draft.send(using: engine, to: id, steer: busy && steer && !isChat)
    }
}

/// In a pane whose conversation has been asked for and has not come yet, or whose page is still being drawn. It shows
/// after a moment, so a conversation that opens at once does not flash it.
struct ConversationLoading: View {
    var chat = false
    @State private var shown = false

    var body: some View {
        VStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text(chat ? "Loading the chat…" : "Loading the conversation…")
                .font(.system(size: 12.5))
                .foregroundStyle(Theme.tx2)
        }
        .opacity(shown ? 1 : 0)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.window)
        .accessibilityElement(children: .combine)
        .task {
            try? await Task.sleep(for: .milliseconds(150))
            withAnimation(.easeOut(duration: 0.15)) { shown = true }
        }
    }
}

// MARK: - Toolbar menus

/// The project's own Start fresh, for the meter of an orchestrator's current conversation (docs/projects.md, 6.5; #632):
/// why it cannot be done now, if it cannot, and what asks for its confirmation, which the hub shows.
struct ProjectFresh {
    let refusal: String?
    let ask: () -> Void
}

/// How full the context is and what this conversation has cost, with the ways to make room. In the conversation's
/// toolbar, and in the header of a project's hub's conversation panels (#632).
struct ContextMeter: View {
    let engine: EngineClient
    let id: Int
    let state: ConversationState?
    /// For the orchestrator's current conversation in a project: Start Fresh is the project's, not a fresh context of this
    /// conversation, and Fork does not apply, since a project has one conversation with its orchestrator (#632).
    var project: ProjectFresh? = nil
    /// Where a fork goes once made: the hub shows it in place of its board. Nil selects it, as anywhere else.
    var forked: ((Int) -> Void)? = nil
    @State private var resetting = false
    @State private var note = ""
    @State private var summarising = false
    @State private var summaryNote = ""

    private var lastAnswer: Item? { engine.open[id]?.items.last { $0.kind == "assistant" && $0.stop == "stop" } }

    /// Why a summary cannot be asked for now, if it cannot.
    private var summaryRefusal: String? {
        if let earlier = engine.earlierRefusal(id) { return earlier }
        if state?.compacting == true { return "Earlier messages are being summarised now." }
        if state?.archived == true { return "This conversation is archived. Restore it to carry on." }
        return nil
    }

    var body: some View {
        Menu {
            if let context = state?.context {
                Text(context.window.map { "Context: \(Formats.tokens(context.used)) of \(Formats.tokens($0)) tokens" } ?? "Context: \(Formats.tokens(context.used)) tokens")
            }
            if let read = state?.lastRequestInputTokens {
                Text("Last request read \(Formats.tokens(read)) tokens")
            }
            if let usage = state?.usage {
                Text("This conversation: \(Formats.usage(tokens: usage.tokens, cost: usage.cost))")
            }
            Divider()
            Button("Summarise Earlier Messages") { engine.perform("conversation.compact", ["id": id]) }
                .disabled(summaryRefusal != nil)
                .help(summaryRefusal ?? "Replace the earlier part of what the model reads with a summary. The messages stay here for you.")
            // The note the failed-summary banner's Try Again… offers (#538), without waiting for a summary to fail.
            Button("Summarise With a Note…") {
                summaryNote = ""
                summarising = true
            }
            .disabled(summaryRefusal != nil)
            .help(summaryRefusal ?? "Say what the summary must keep, then summarise earlier messages")
            if let project {
                Button("Start Fresh…") { project.ask() }
                    .disabled(project.refusal != nil)
                    .help(project.refusal ?? "Begin a new conversation with the orchestrator, which starts with the project as it stands. This one is kept, to read.")
            } else {
                Button("Start Fresh Context…") { resetting = true }
                    .disabled(engine.earlierRefusal(id) != nil)
                    .help(engine.earlierRefusal(id) ?? "The model stops seeing earlier messages. They stay in the conversation for you.")
                Button("Fork From Last Answer") {
                    if let lastAnswer {
                        if let forked { engine.fork(id, at: lastAnswer.id, then: forked) } else { engine.fork(id, at: lastAnswer.id) }
                    }
                }
                .disabled(lastAnswer == nil || engine.forkRefusal(id) != nil)
                .help(engine.forkRefusal(id) ?? "A new conversation that goes on from the last answer")
            }
        } label: {
            Label(label, systemImage: "gauge.with.dots.needle.33percent")
                .labelStyle(.titleAndIcon)
        }
        .help("How full the model's context is. Earlier messages are summarised when it fills up, or sooner at a size set in Settings › General or the agent's settings.")
        // The window's toolbar keeps this control from one conversation to the next (#502): what was typed for one is
        // not offered for another.
        .onChange(of: id) {
            resetting = false
            note = ""
            summarising = false
            summaryNote = ""
        }
        .alert("Summarise earlier messages?", isPresented: $summarising) {
            TextField("What should the summary keep? (optional)", text: $summaryNote)
            Button("Summarise") { engine.perform("conversation.compact", ["id": id, "instructions": summaryNote]) }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Start a fresh context?", isPresented: $resetting) {
            TextField("Note to carry over (optional)", text: $note)
            Button("Start Fresh") {
                engine.perform("conversation.reset", ["id": id, "note": note])
                note = ""
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The model stops seeing earlier messages. They stay in the conversation for you.")
        }
    }

    private var label: String {
        if let fraction = state?.context.fraction { return "\(Int((fraction * 100).rounded()))%" }
        return Formats.tokens(state?.context.used ?? 0)
    }
}

struct ModelMenu: View {
    let engine: EngineClient
    let id: Int
    let agent: AgentInfo?
    /// What the model choice is for, where it is not this conversation alone (a side chat's, #1347).
    var help: String? = nil
    /// A side chat's next question's model and thinking level, which a choice changes, shown in place of the ones an
    /// answer being written runs on (#1347).
    var next: SideChatNextModel? = nil
    /// A side chat for which no model is offered now: no model is shown as chosen (#1347).
    var noneOffered = false
    /// A side chat's: the menus show `next` alone, and nothing chosen when it is nil, never the running answer's model.
    var nextOnly = false
    /// A side chat's model that an earlier pi² ran on this Mac, held with no other tried (#1736), whether the engine has
    /// said so or still names it as next before its first check: no sign-in brings it back, and a side chat has no Continue.
    var held: ModelRef? = nil

    /// The model and thinking level the menus show and change.
    private var model: ModelRef? { nextOnly ? next?.ref : next?.ref ?? agent?.model }
    private var thinkingLevel: String? { nextOnly || next != nil ? next?.thinkingLevel : agent?.thinkingLevel }

    private var current: ModelInfo? {
        guard let ref = model else { return nil }
        return engine.allModels.first { $0.ref == ref }
    }

    private var menuHelp: String {
        if let held { return LocalModelGone.words(held, .sideChat) }
        // Held for another reason, a list not sent yet, or nothing offered: said neutrally, as the phone does (#1736).
        if noneOffered { return help ?? LocalModelGone.sideChatNoneOrigin }
        // A model that ran on this Mac is held, not passed by (#1736): connecting a provider brings it back no more.
        if let held = model, LocalModelGone.isGone(held, in: engine.allModels) { return LocalModelGone.words(held, .conversation) }
        if current == nil && model != nil { return "This model's provider is not connected. Pick another model or connect it in Settings." }
        return help ?? "Model for this conversation"
    }

    var body: some View {
        Menu {
            ModelChoices(engine: engine, selected: model) { model in
                engine.configure(id, ["model": ["provider": model.provider, "modelId": model.id]])
            }
            Divider()
            SettingsLink { Text("Connect More Providers…") }
        } label: {
            Label(noneOffered ? "No model available" : current?.name ?? model?.modelId ?? "Model", systemImage: "cpu")
                .labelStyle(.titleAndIcon)
        }
        .help(menuHelp)

        if let current, !current.thinkingLevels.isEmpty {
            Menu {
                Picker("Thinking", selection: Binding(
                    get: { thinkingLevel ?? "" },
                    set: { engine.configure(id, ["thinkingLevel": $0]) }
                )) {
                    ForEach(current.thinkingLevels, id: \.self) { level in
                        Text(level.capitalized).tag(level)
                    }
                }
                .pickerStyle(.inline)
            } label: {
                Label(thinkingLevel.map { "Thinking: \($0.capitalized)" } ?? "Thinking", systemImage: "brain")
                    .labelStyle(.titleAndIcon)
            }
            .help("How much the model reasons before answering")
        }
    }

}

/// The toolbar, limit-wait and project hub's menus offer the same models, grouped by provider.
struct ModelChoices: View {
    let engine: EngineClient
    var selected: ModelRef? = nil
    var excluding: Set<ModelRef> = []
    let choose: (ModelInfo) -> Void

    var body: some View {
        // Rows made by MenuKit, which pi2-window-check reads as a native menu draws them (#597).
        let groups = engine.modelGroups.map { group in
            MenuChoiceGroup(id: group.provider, title: group.name, choices: group.models.filter { !excluding.contains($0.ref) }.map { model in
                MenuChoice(id: Self.id(of: model.ref), title: model.listName, ticked: model.ref == selected)
            })
        }
        GroupedMenuChoices(groups) { choice in
            if let model = engine.models.first(where: { Self.id(of: $0.ref) == choice.id }) { choose(model) }
        }
    }

    private static func id(of ref: ModelRef) -> String { "\(ref.provider)/\(ref.modelId)" }
}

extension EngineClient {
    static func pickFolder(_ panel: String = "conversation-folder") -> String? { chooseFolder(panel) }

    /// Files and folders for an agent to keep at hand.
    static func pickReferenceFiles() -> [String] {
        FilePanels.open("reference-files", selecting: .filesAndFolders, multiple: true) { panel in
            panel.prompt = "Add"
            panel.message = "Choose files or folders this agent can always read."
        }?.map(\.path) ?? []
    }

    private static func chooseFolder(_ name: String = "conversation-folder") -> String? {
        FilePanels.open(name, selecting: .folders) { panel in
            panel.prompt = "Use Folder"
            panel.message = "Choose the folder this conversation's tools work in."
        }?.first?.path
    }
}

// MARK: - Transcript

struct TranscriptView: View {
    let engine: EngineClient
    let conversationID: Int
    let items: [Item]
    let state: ConversationState?

    private var results: [String: Item] {
        Dictionary(items.filter { $0.kind == "tool" }.compactMap { item in item.callId.map { ($0, item) } }, uniquingKeysWith: { _, last in last })
    }
    private var live: [String: LiveTool] {
        Dictionary((state?.tools ?? []).map { ($0.callId, $0) }, uniquingKeysWith: { _, last in last })
    }

    @State private var pinnedToBottom = true

    /// Changes whenever the transcript grows: a new entry, more streamed text, or more tool output.
    private var growth: Int {
        var hasher = Hasher()
        hasher.combine(items.count)
        hasher.combine(state?.partial?.text.count)
        hasher.combine(state?.partial?.thinking.count)
        for tool in state?.tools ?? [] { hasher.combine(tool.output.count) }
        hasher.combine(state?.busy)
        return hasher.finalize()
    }

    var body: some View {
        let results = results
        let live = live
        ScrollViewReader { proxy in
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                ForEach(items.filter { $0.kind != "tool" }) { item in
                    switch item.kind {
                    case "user":
                        HStack {
                            Spacer(minLength: 120)
                            VStack(alignment: .trailing, spacing: 6) {
                                SentAttachments(engine: engine, conversationID: conversationID, item: item)
                                // A message can be attachments alone.
                                if !item.text.isEmpty {
                                    Text(item.text)
                                        .textSelection(.enabled)
                                        .lineSpacing(2)
                                        .padding(.horizontal, 13).padding(.vertical, 9)
                                        .background(Theme.card2, in: UnevenRoundedRectangle(topLeadingRadius: 14, bottomLeadingRadius: 14, bottomTrailingRadius: 4, topTrailingRadius: 14, style: .continuous))
                                }
                            }
                        }
                    case "assistant":
                        AssistantRow(engine: engine, conversationID: conversationID, item: item, results: results, live: live, running: state?.busy ?? false)
                            .contextMenu(previewAs: "message \(item.id)") {
                                Button("Fork From Here") { engine.fork(conversationID, at: item.id) }
                                Button("Copy") {
                                    AppCopy.write(item.text, kind: .message, engine: engine, conversation: conversationID)
                                }
                            }
                    default:
                        HStack(spacing: 10) {
                            Rectangle().fill(Theme.line).frame(height: 1)
                            Text(item.text).font(.system(size: 11)).foregroundStyle(Theme.tx3).fixedSize()
                            Rectangle().fill(Theme.line).frame(height: 1)
                        }
                    }
                }
                if let partial = state?.partial {
                    VStack(alignment: .leading, spacing: 8) {
                        if !partial.thinking.isEmpty { ThinkingView(text: partial.thinking, streaming: partial.text.isEmpty) }
                        if !partial.text.isEmpty { MessageText(text: partial.text, streaming: true) }
                        ForEach(partial.toolCalls) { call in
                            HStack(spacing: 8) {
                                Spinner()
                                Text("Preparing \(call.name)…").foregroundStyle(Theme.tx2)
                            }
                            .font(.system(size: 12.5))
                        }
                        if partial.text.isEmpty && partial.thinking.isEmpty && partial.toolCalls.isEmpty { ThinkingDots() }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else if state?.busy == true, state?.tools.isEmpty ?? true, state?.retry == nil {
                    ThinkingDots()
                }
            }
            .padding(.horizontal, 28).padding(.vertical, 22)
            .frame(maxWidth: 880)
            .frame(maxWidth: .infinity)
            Color.clear.frame(height: 1).id("bottom")
        }
        .defaultScrollAnchor(.bottom)
        // Follow new content only while the reader is at the bottom; scrolling up to read stays put.
        .onScrollGeometryChange(for: ScrollSnapshot.self) { geometry in
            ScrollSnapshot(
                atBottom: geometry.contentOffset.y + geometry.containerSize.height >= geometry.contentSize.height - 60,
                contentHeight: geometry.contentSize.height,
                viewHeight: geometry.containerSize.height
            )
        } action: { old, new in
            // Only the reader's own scrolling changes the pin; content growing or the view resizing does not.
            if old.contentHeight == new.contentHeight && old.viewHeight == new.viewHeight {
                pinnedToBottom = new.atBottom
            } else if pinnedToBottom && old.viewHeight != new.viewHeight {
                proxy.scrollTo("bottom", anchor: .bottom)
            }
        }
        .onChange(of: growth) {
            if pinnedToBottom { proxy.scrollTo("bottom", anchor: .bottom) }
        }
        // Sending a message always brings the reader back to it.
        .onChange(of: items.last { $0.kind == "user" }?.id) {
            pinnedToBottom = true
            proxy.scrollTo("bottom", anchor: .bottom)
            // Once more after layout: a transcript that has just loaded has not measured its rows yet.
            Task {
                try? await Task.sleep(for: .milliseconds(80))
                proxy.scrollTo("bottom", anchor: .bottom)
            }
        }
        }
    }
}

private struct ScrollSnapshot: Equatable {
    let atBottom: Bool
    let contentHeight: CGFloat
    let viewHeight: CGFloat
}

struct AssistantRow: View {
    let engine: EngineClient
    let conversationID: Int
    let item: Item
    let results: [String: Item]
    let live: [String: LiveTool]
    let running: Bool

    private var interrupted: Bool { item.stop == "aborted" || item.stop == "error" }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if interrupted {
                Label(item.stop == "error" ? "This attempt failed" : "Interrupted — kept in the transcript", systemImage: "bolt.slash")
                    .font(.system(size: 11.5)).foregroundStyle(Theme.warn)
            }
            if let thinking = item.thinking, !thinking.isEmpty { ThinkingView(text: thinking, streaming: false) }
            if !item.text.isEmpty {
                MessageText(text: item.text)
                    .foregroundStyle(interrupted ? Theme.tx2 : Theme.tx)
            }
            if let error = item.error, !error.isEmpty {
                Text(error).font(.system(size: 12.5)).foregroundStyle(Theme.bad).textSelection(.enabled)
            }
            ForEach(item.toolCalls ?? []) { call in
                ToolCard(engine: engine, conversationID: conversationID, call: call, result: results[call.callId], live: live[call.callId], running: running)
            }
            if item.stop == "length" {
                Text("The answer was cut off at the model's output limit.").font(.system(size: 11.5)).foregroundStyle(Theme.tx3)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct ThinkingView: View {
    let text: String
    let streaming: Bool
    @State private var expanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            Text(text)
                .font(.system(size: 12.5)).foregroundStyle(Theme.tx2)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, 10)
                .overlay(alignment: .leading) { Rectangle().fill(Theme.acc.opacity(0.4)).frame(width: 2) }
                .padding(.top, 4)
        } label: {
            HStack(spacing: 6) {
                if streaming { Spinner() } else { Image(systemName: "sparkle").foregroundStyle(Theme.acc) }
                Text(streaming ? "Thinking…" : "Thought").foregroundStyle(Theme.tx2)
            }
            .font(.system(size: 12.5))
            .pressableDisclosure($expanded)
        }
    }
}

struct ToolCard: View {
    let engine: EngineClient
    let conversationID: Int
    let call: ToolCall
    let result: Item?
    let live: LiveTool?
    /// Whether the conversation has a run going; a call without a result is only "running" while it does.
    let running: Bool
    @State private var expandedChoice: Bool?

    /// The approval or question this call is waiting on, if any.
    private var pending: InboxItem? {
        engine.inbox.first { $0.conversationId == conversationID && $0.callId == call.callId }
    }
    /// For a delegation: the subagent's conversation and name, once the call has created it.
    private var subagent: (id: Int, name: String)? {
        guard let details = result?.details ?? live?.details, let id = details["conversationId"]?.intValue else { return nil }
        return (id, details["agentName"]?.stringValue ?? "Subagent")
    }

    private var isRunning: Bool { result == nil && running }
    private var isError: Bool { result?.isError ?? false }
    private var output: String { Self.readable(result?.text ?? live?.output ?? "") }
    private var allowedByEverything: Bool { result?.details?["allowedByEverything"] == .bool(true) }
    /// The person's rules that let this command run without asking, as its result records them.
    private var allowedBy: [String] {
        (result?.details?["allowedBy"]?.arrayValue ?? []).compactMap { $0.stringValue }
    }
    /// The arguments the model sent as JSON strings, read as the values they encode (#572), as its result records them.
    private var stringArguments: [String] {
        (result?.details?["stringArguments"]?.arrayValue ?? []).compactMap { $0.stringValue }
    }

    /// pi durable wraps the results it writes itself (refused, blocked, interrupted) in a tag meant for the model.
    private static func readable(_ text: String) -> String {
        // The tag can be the whole result (a refusal) or follow the tool's own output (a command that exited non-zero).
        var result = text
        while let open = result.range(of: "<harness>"), let close = result.range(of: "</harness>", range: open.upperBound..<result.endIndex) {
            let note = result[open.upperBound..<close.lowerBound]
                .split(separator: "\n")
                .map { $0.replacingOccurrences(of: #"^\[(error|warning|info)\] "#, with: "", options: .regularExpression) }
                .joined(separator: "\n")
            result.replaceSubrange(open.lowerBound..<close.upperBound, with: note)
        }
        return result.trimmingCharacters(in: .newlines)
    }
    private var expanded: Bool { expandedChoice ?? (isRunning || isError) }

    private var title: String {
        switch call.name {
        case "delegate":
            // A call that continues a sub-chat may name only its number, so fall back to that chat's agent.
            let named = call.arguments["agent"]?.stringValue ?? ""
            let name = named.isEmpty ? (subagent?.name ?? "agent") : named
            return call.arguments["chat"]?.intValue == nil ? "Delegate to \(name)" : "Continue with \(name)"
        case "ask_user": return "Question"
        case "read_reference": return "Read reference file"
        case "write_document": return "Write document"
        case "codemode": return "Script"
        case "browser": return "Browser"
        default:
            // An MCP tool reads as "Server: tool" rather than its long internal name.
            if let server = engine.mcpServers.first(where: { $0.tools.contains { $0.toolName == call.name } }),
               let tool = server.tools.first(where: { $0.toolName == call.name }) {
                return "\(server.name): \(tool.name)"
            }
            return call.name
        }
    }

    /// The short name on the card's tag.
    private var tagText: String {
        switch call.name {
        case "ask_user": "question"
        case "read_reference": "reference"
        case "write_document": "document"
        case "codemode": "script"
        default:
            if let server = engine.mcpServers.first(where: { $0.tools.contains { $0.toolName == call.name } }) {
                server.name
            } else {
                call.name
            }
        }
    }

    private var tone: Tag.Tone {
        if pending != nil { return .warn }
        if isRunning { return .acc }
        if result == nil { return .neutral }
        return isError ? .bad : .ok
    }

    /// The detail shown after the tag; for an MCP tool, which of the server's tools it was.
    private var detail: String {
        if call.name == "computer" {
            // The app says what it did ("Clicked “Send” in Mail"); until then, what was asked.
            if let summary = (result?.details ?? live?.details)?["summary"]?.stringValue { return summary }
            let action = (call.arguments["action"]?.stringValue ?? "").replacingOccurrences(of: "_", with: " ")
            return call.arguments["app"]?.stringValue.map { "\(action) · \(ComputerController.name(of: $0))" } ?? action
        }
        if call.name == "browser" { return BrowserSession.line(for: call, details: result?.details ?? live?.details) }
        if call.name.hasPrefix("mcp__"), title.contains(": ") {
            let tool = title.components(separatedBy: ": ").last ?? ""
            return call.summary.isEmpty ? tool : "\(tool) \(call.summary)"
        }
        return call.summary
    }

    var body: some View {
        if let pending {
            // Waiting on the person: the approval or question is the whole card.
            InboxCard(engine: engine, item: pending, showsSource: false)
        } else if call.name == "delegate" {
            SubagentCard(engine: engine, call: call, subagent: subagent, title: title, output: output, isRunning: isRunning, isError: isError, finished: result != nil, allowedByEverything: allowedByEverything)
        } else {
            card
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { expandedChoice = !expanded }
            } label: {
                HStack(spacing: 8) {
                    Tag(tagText, tone)
                    Text(detail)
                        .font(call.name == "computer" || call.name == "browser" ? .system(size: 12.5) : Theme.mono)
                        .foregroundStyle(Theme.tx)
                        .lineLimit(1).truncationMode(.middle)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if allowedByEverything {
                        Text("allowed by Allow everything").font(.system(size: 11)).foregroundStyle(Theme.tx3)
                    } else if !allowedBy.isEmpty {
                        // So a command that was not asked about does not look as if nothing checked it.
                        Text(allowedBy.count == 1 ? "matched an allowed command" : "matched allowed commands")
                            .font(.system(size: 11)).foregroundStyle(Theme.tx3)
                            .help("Ran without asking: matched “\(allowedBy.joined(separator: "”, “"))”")
                    }
                    if !stringArguments.isEmpty {
                        // So a call that ran anyway does not look as if the model had sent what it was asked for.
                        Text(stringArguments.count == 1 ? "\(stringArguments[0]) sent as a string" : "arguments sent as strings")
                            .font(.system(size: 11)).foregroundStyle(Theme.tx3)
                            .help("The model sent \(stringArguments.joined(separator: ", ")) as a JSON string; it was read as the value it encodes and the model was told to send the value itself next time.")
                    }
                    if isRunning {
                        Spinner()
                    } else if result == nil {
                        Text("no result").font(.system(size: 11)).foregroundStyle(Theme.tx3)
                    } else if isError {
                        Text("failed").font(.system(size: 11)).foregroundStyle(Theme.bad)
                    }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(Theme.tx3)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .padding(.horizontal, 11).padding(.vertical, 7)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .help(title)
            .accessibilityLabel("\(title) \(call.summary)\(allowedByEverything ? ", allowed by Allow everything" : "")")

            if expanded {
                Rectangle().fill(Theme.line).frame(height: 1)
                if let result, (result.images ?? 0) > 0 {
                    ScreenshotView(engine: engine, conversationID: conversationID, entryID: result.id)
                        .padding(.horizontal, 11).padding(.top, 9)
                }
                ScrollView {
                    Text(output.isEmpty ? (isRunning ? "Running…" : "(no output)") : output)
                        .font(Theme.mono)
                        .foregroundStyle(isError ? Theme.bad : Theme.tx2)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 11).padding(.vertical, 8)
                }
                .frame(maxHeight: 260)
                .defaultScrollAnchor(.bottom)
            }
        }
        .panel()
    }
}

/// A delegation: the subagent as a character in the conversation, with its model, what it was asked, and a way in.
struct SubagentCard: View {
    let engine: EngineClient
    let call: ToolCall
    let subagent: (id: Int, name: String)?
    let title: String
    let output: String
    let isRunning: Bool
    let isError: Bool
    let finished: Bool
    let allowedByEverything: Bool
    @State private var expanded = false

    private var profile: AgentProfile? {
        let name = subagent?.name ?? call.arguments["agent"]?.stringValue ?? ""
        return engine.allAgents.first { $0.name.caseInsensitiveCompare(name) == .orderedSame || $0.id == name }
    }
    private var task: String { call.arguments["task"]?.stringValue ?? "" }
    /// The answer without the footer the engine adds for the model.
    private var answer: String {
        output.components(separatedBy: "\n\n(Sub-chat ").first ?? output
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                AgentAvatar(agent: profile, size: 20)
                Text(profile?.name ?? subagent?.name ?? "Subagent").font(.system(size: 13, weight: .semibold))
                Tag(call.arguments["chat"]?.intValue == nil ? "subagent · \(engine.shortModelName(profile?.model))" : "continued · \(engine.shortModelName(profile?.model))")
                Spacer(minLength: 6)
                if allowedByEverything {
                    Text("allowed by Allow everything").font(.system(size: 11)).foregroundStyle(Theme.tx3)
                }
                if isRunning {
                    Spinner()
                    Text("working").font(.system(size: 11.5)).foregroundStyle(Theme.tx2)
                } else if isError {
                    Text("did not finish").font(.system(size: 11.5)).foregroundStyle(Theme.bad)
                } else if finished {
                    Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.ok)
                        .accessibilityLabel("Finished")
                }
                if let subagent {
                    Button {
                        engine.openConversation(subagent.id)
                        engine.onNavigate(subagent.id, nil)
                    } label: {
                        Label("Open", systemImage: "arrow.up.right").labelStyle(.titleAndIcon)
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Theme.acc)
                    .help("Open \(subagent.name)’s sub-chat")
                    .accessibilityLabel("Open \(subagent.name)’s Sub-chat")
                }
            }
            if !task.isEmpty {
                Text(inlineMarkdown(task)).foregroundStyle(Theme.tx2).lineLimit(expanded ? nil : 2)
            }
            if finished, !answer.isEmpty {
                Button {
                    withAnimation(.snappy(duration: 0.2)) { expanded.toggle() }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "arrow.turn.down.right").font(.system(size: 10)).foregroundStyle(Theme.tx3)
                        // Folded, the answer reads as one run of text; opened, it keeps its own lines.
                        Text(inlineMarkdown(expanded ? answer : answer.replacingOccurrences(of: #"\s*\n+\s*"#, with: " ", options: .regularExpression)))
                            .foregroundStyle(isError ? Theme.bad : Theme.tx)
                            .lineLimit(expanded ? nil : 2)
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .help(expanded ? "Show less" : "Show the whole answer")
                .textSelection(.enabled)
            }
        }
        .font(.system(size: 12.5))
        .padding(.horizontal, 12).padding(.vertical, 9)
        .background(Theme.panel)
        .overlay(alignment: .leading) { Rectangle().fill(AgentColor.color(profile?.color)).frame(width: 3) }
        .clipShape(.rect(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.line))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }
}

/// Assistant text: inline Markdown, with fenced code blocks set apart.
struct MessageText: View {
    let text: String
    /// Whether more text is still arriving; shows the caret at the end.
    var streaming = false

    private var segments: [(code: Bool, text: String)] {
        var result: [(Bool, String)] = []
        for (index, part) in text.components(separatedBy: "```").enumerated() {
            if index.isMultiple(of: 2) {
                let trimmed = part.trimmingCharacters(in: .newlines)
                if !trimmed.isEmpty { result.append((false, trimmed)) }
            } else {
                // Drop the language tag on the fence line.
                let body = part.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
                let code = body.count == 2 ? String(body[1]) : part
                result.append((true, code.trimmingCharacters(in: .newlines)))
            }
        }
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(segments.enumerated()), id: \.offset) { index, segment in
                if segment.code {
                    Text(segment.text)
                        .font(Theme.mono)
                        .foregroundStyle(Theme.tx)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12).padding(.vertical, 10)
                        .panel(radius: 8)
                } else if streaming, index == segments.count - 1 {
                    // The caret sits at the end of the words still arriving, as part of the line.
                    TimelineView(.periodic(from: .now, by: 0.5)) { context in
                        let on = Int(context.date.timeIntervalSinceReferenceDate * 2) % 2 == 0
                        (Text(markdown(segment.text)) + Text(" ▍").foregroundColor(on ? Theme.acc : .clear))
                            .lineSpacing(3.5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                } else {
                    Text(markdown(segment.text))
                        .textSelection(.enabled)
                        .lineSpacing(3.5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            // Nothing to attach it to yet (or a code block is still arriving): the caret stands alone.
            if streaming, segments.last?.code ?? true { Caret() }
        }
    }

    private func markdown(_ source: String) -> AttributedString { inlineMarkdown(source) }
}

/// Bold, italics, code and links, with line breaks kept; block Markdown is left as typed.
func inlineMarkdown(_ source: String) -> AttributedString {
    (try? AttributedString(markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(source)
}

/// Steer or queue, as two segments in the accent style.
struct SteerQueuePicker: View {
    @Binding var steer: Bool

    var body: some View {
        HStack(spacing: 0) {
            segment("Steer", on: steer) { steer = true }
            Rectangle().fill(Theme.line2).frame(width: 1)
            segment("Queue", on: !steer) { steer = false }
        }
        .fixedSize()
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Theme.line2))
        .clipShape(.rect(cornerRadius: 7))
        .help("Steer: the agent reads the message as soon as the calls it is making allow. A wait on a sub-chat, a background command or a question ends at once, and that work carries on. Queue: it starts a new run when this one answers.")
    }

    private func segment(_ title: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: on ? .semibold : .regular))
                .foregroundStyle(on ? Theme.acc : Theme.tx2)
                .padding(.horizontal, 10).padding(.vertical, 4)
                .background(on ? Theme.acc.opacity(0.14) : .clear)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// An empty conversation: who you are talking to and what they can do, before the first message.
struct AgentIntro: View {
    let engine: EngineClient
    let agent: AgentInfo
    let isSubChat: Bool
    var projectInstructions: String?
    var projectInstructionFiles: [ProjectInstructionsFile]?

    private var profile: AgentProfile? { engine.agent(agent.agentId) }
    private var folder: String? { agent.cwd.map { URL(fileURLWithPath: $0).lastPathComponent } }

    private var facts: [(icon: String, text: String)] {
        var facts: [(String, String)] = []
        facts.append(("cpu", engine.allModels.first { $0.ref == agent.model }?.name ?? agent.model?.modelId ?? "App default model"))
        switch agent.access {
        case "read": facts.append(("doc.text.magnifyingglass", "Can read files in \(folder ?? "its scratch folder")"))
        case "ask": facts.append(("hand.raised", "Asks before changing anything in \(folder ?? "its scratch folder")"))
        case "full": facts.append(("bolt", "Full access to \(folder ?? "its scratch folder")"))
        default: facts.append(("bubble.left", "Tools off: it can talk, not act"))
        }
        let delegates = (profile?.delegates ?? []).compactMap { engine.agent($0)?.name }
        if !delegates.isEmpty, !isSubChat { facts.append(("person.2", "Can hand work to \(ListFormatter.localizedString(byJoining: delegates))")) }
        if let projectInstructionFiles {
            if !projectInstructionFiles.isEmpty {
                let files = projectInstructionFiles.map { "the \($0.file) in \(URL(fileURLWithPath: $0.folder).lastPathComponent)" }
                facts.append(("text.badge.checkmark", "Follows \(ListFormatter.localizedString(byJoining: files))"))
            }
        } else if let projectInstructions {
            // An engine older than the list: it only looks in the conversation's own folder.
            facts.append(("text.badge.checkmark", "Follows the \(projectInstructions) in \(folder ?? "its folder")"))
        }
        if let files = profile?.files, !files.isEmpty { facts.append(("books.vertical", "\(files.count) reference file\(files.count == 1 ? "" : "s") at hand")) }
        if let computer = profile?.computer, computer.enabled {
            var apps = computer.apps.map(ComputerController.name(of:))
            if computer.testCopies == true { apps.append("test copies of pi²") }
            facts.append(("macwindow.on.rectangle", apps.isEmpty ? "Computer use is on, with no apps chosen yet" : "Can use \(ListFormatter.localizedString(byJoining: apps)) on this Mac"))
        }
        if profile?.browser?.enabled == true { facts.append(("globe", "Can browse the web in pi²’s own browser")) }
        return facts
    }

    var body: some View {
        VStack(spacing: 14) {
            Spacer(minLength: 0)
            AgentAvatar(agent: profile, size: 52)
                .shadow(color: AgentColor.color(profile?.color).opacity(0.45), radius: 18, y: 4)
            VStack(spacing: 4) {
                Text(profile?.name ?? "New conversation").font(.system(size: 20, weight: .semibold)).tracking(-0.2)
                if let description = profile?.description, !description.isEmpty {
                    Text(description).foregroundStyle(Theme.tx2).multilineTextAlignment(.center)
                }
            }
            VStack(alignment: .leading, spacing: 7) {
                ForEach(facts, id: \.text) { fact in
                    HStack(spacing: 9) {
                        Image(systemName: fact.icon).foregroundStyle(Theme.acc).frame(width: 16)
                        Text(fact.text).foregroundStyle(Theme.tx2)
                    }
                }
            }
            .font(.system(size: 12.5))
            .padding(.horizontal, 16).padding(.vertical, 12)
            .panel(radius: 12)
            Text("The model and tools are the agent’s: change them on its page, in the project’s Agents tab.")
                .font(.system(size: 11.5)).foregroundStyle(Theme.tx3)
            Spacer(minLength: 0)
        }
        .padding(30)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
