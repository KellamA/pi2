import EngineKit
import PiModels
import SwiftUI
import PaneKit
import WindowKit

// A project's side chat (#1271): a conversation beside the orchestrator's, to ask about the project without telling the
// orchestrator. The engine makes it, briefs it and keeps it apart (docs/projects.md, 6.7); the app opens it as a pane of
// the hub's board side (docs/design/projects.md, "The hub"), from the button beside the orchestrator's message field,
// View › Side Chat (⇧⌘J) and the palette. Opening it asks `sideChat.open`; closing its pane puts it away with
// `conversation.archive`; and Send to the Orchestrator on one of its messages sends it to the project's conversation with
// the orchestrator with `submit`, with `projects.startFresh` first when the project has none. Its pane is kept with the
// hub's panes without its number (`HubLayout.sideChat`, PaneKit), and asks `sideChat.open` again as it comes back.

/// The words the side chat is offered in, in the one place.
enum SideChatWords {
    static let help = "Ask in a Side Chat (⇧⌘J): a pane beside the orchestrator that reads the project and tells the orchestrator nothing"
    static let subtitle = "Reads the project. The orchestrator is not told."
    static let placeholder = "Ask about the project. The orchestrator is not told."
    static let close = "Close the side chat (⌃⌘W). It is put away in the Archive, where it can be read."

    /// The model menu's help beside its message field (#1347): what a choice is for, and where the model in use comes from.
    static func modelHelp(_ source: SideChatModelSource?, models: [ModelInfo]) -> String {
        let now = switch source?.from {
        case "project"?: "It is the one picked for this project’s side chats."
        case "last"?: "None is picked for this project, so it is the one last picked for any side chat."
        // Held, no other tried (#1736): others may well be offered.
        case "none"? where LocalModelGone.heldBySideChat(source, in: models) != nil: LocalModelGone.sideChatOrigin()
        // Held for another reason, a list not sent yet, or nothing offered: the client cannot tell which (#1736).
        case "none"?: LocalModelGone.sideChatNoneOrigin
        default: "None is picked, so it is the orchestrator’s."
        }
        return "The model for this project’s side chats, from the next question. \(now)"
    }

    /// A model chosen for the side chat that is not offered now, and what it answers on instead (#1347). With nothing in
    /// its place, neither a sign-in nor that no other model is offered is said: it may be held (#1736).
    static func gone(_ chosen: String, using: String?) -> String {
        guard let using else { return LocalModelGone.sideChatNotOffered(chosen) }
        return "\(chosen) is not offered now: its provider is signed out or the model was removed. The next question is answered on \(using) instead; choose another model below, or connect it in Settings."
    }
}

/// What a side chat's page is told, and how it sends a message on (#1271): set on the conversation in the side chat's
/// pane alone, so a side chat read in the Archive sends nothing.
struct SideChatPage {
    let project: String
    let conversation: Int
    /// The entries already sent to the orchestrator while the pane is open, which the page marks.
    let sent: Set<Int>
    /// Sends an entry's text on, as `SideChatSend` made it.
    let send: @MainActor (_ entry: Int, _ text: String) -> Void
}

extension EnvironmentValues {
    @Entry var sideChatPage: SideChatPage? = nil
}

extension ProjectHubs {
    /// Puts the side chat in a project's panes: where it is already, else in a new pane beside the focused one, on its
    /// right, else, with no room for another pane side by side, in place of the focused pane with a line saying why, as
    /// a conversation opened with ⌥ is (#657). It is not split off below: a side chat is read beside what it is asked
    /// about, and a pane below the board in a window too narrow for two side by side leaves each too short to use. Its
    /// message field takes the keyboard.
    func placeSideChat(in id: String) {
        orchestratorKeyed[id] = false
        var line: String?
        update(id) { layout in
            if let pane = layout.sideChat {
                layout.focus(pane)
                return
            }
            guard split(&layout, layout.focused, [.row], showing: nil, sideChat: true, in: id) != nil else { return }
            let target = layout.openTarget
            let what = switch layout.content(of: target) {
            case .board?: "the board"
            case .conversation?: "that pane’s conversation"
            default: "the focused pane"
            }
            if !layout.canSplit {
                line = "A hub holds up to \(HubLayout.maxPanes) panes, so the side chat shows in place of \(what). Close a pane to have both."
            } else {
                let width = rooms[id].map { ", and the hub is \(Int($0.width)) points wide" } ?? ""
                line = "There is no room for the side chat beside the panes: each needs \(Int(HubFold.columnWidth)) points across\(width). It shows in place of \(what); widen the window to have both."
            }
            layout.putSideChat(in: target)
        }
        refusals[id] = line
        keyboardRequests[id, default: 0] += 1
    }
}

extension AppModel {
    /// Why the side chat cannot be opened for a project now, or nil when it can.
    func sideChatRefusal(_ id: String?) -> String? {
        guard let id, let project = engine.project(id) else { return "Open a project first: a side chat asks about the project its hub shows." }
        if project.archivedAt != nil { return "This project is archived. Restore it first." }
        if engine.status != .connected { return "pi² is not connected to its engine." }
        return nil
    }

    /// Opens a project's side chat in its hub, beside the focused pane, or puts the keyboard in its field when it shows
    /// already; it never closes it. `known` is the side chat's number when the caller has it (a link to it, or a test
    /// copy's stand-in); otherwise the engine is asked for the project's open side chat, which it makes if there is none.
    func openSideChat(_ id: String, known: Int? = nil) {
        guard engine.project(id) != nil else { return }
        if mode != .agents { mode = .agents }
        if selection != .project(id) { selection = .project(id) }
        // With the board folded, the side chat unfolds the board's side, as a conversation opened there does.
        if hubs.fold(id) == .boardFolded { hubs.setFold(.both, for: id) }
        if let known, hubs.sideChats[id] != known {
            hubs.sideChats[id] = known
            hubs.sideChatProblems[id] = nil
        }
        hubs.placeSideChat(in: id)
        if let conversation = hubs.sideChats[id] {
            engine.openConversation(conversation)
        } else {
            askSideChat(id)
        }
    }

    /// Asks the engine for the project's open side chat, which it makes, empty, when there is none (`sideChat.open`).
    func askSideChat(_ id: String) {
        guard !hubs.sideChatAsking.contains(id) else { return }
        hubs.sideChatAsking.insert(id)
        hubs.sideChatProblems[id] = nil
        Task {
            defer { hubs.sideChatAsking.remove(id) }
            do {
                let answer = try await engine.call("sideChat.open", ["projectId": id])
                guard let conversation = answer["id"]?.intValue else { throw EngineError(message: "The engine did not name the side chat.") }
                // Closed while it was asked for: it stays open in the engine, and comes back with the next opening.
                guard hubs.layout(id).sideChat != nil else { return }
                hubs.sideChats[id] = conversation
                engine.openConversation(conversation)
            } catch {
                // Named meanwhile (a link to it, a test copy's stand-in): nothing is wrong with the pane.
                if hubs.sideChats[id] == nil { hubs.sideChatProblems[id] = error.localizedDescription }
            }
        }
    }

    /// Closes the side chat's pane and puts the side chat away (docs/projects.md, 6.7): to the Archive, to read; a run
    /// going is stopped, as archiving does any conversation.
    func closeSideChat(_ id: String) {
        let conversation = hubs.sideChats[id]
        hubs.update(id) { layout in
            if let pane = layout.sideChat { layout.close(pane) }
        }
        forgetSideChat(id)
        hubs.refusals[id] = nil
        guard let conversation else { return }
        Task {
            do {
                _ = try await engine.call("conversation.archive", ["id": conversation])
            } catch {
                hubs.refusals[id] = "The side chat could not be put away: \(error.localizedDescription)"
            }
        }
    }

    /// The side chat was put away other than by its pane (auto-archive, the Conversation menu): its pane goes.
    func sideChatPutAway(_ id: String) {
        hubs.update(id) { layout in
            if let pane = layout.sideChat { layout.close(pane) }
        }
        forgetSideChat(id)
    }

    private func forgetSideChat(_ id: String) {
        if let conversation = hubs.sideChats[id] { hubs.sideChatSent[conversation] = nil }
        hubs.sideChats[id] = nil
        hubs.sideChatProblems[id] = nil
    }

    /// Send to the Orchestrator (docs/projects.md, 6.7): sends a side chat's message to the project's current
    /// conversation with the orchestrator as the hub's message field would send it now (steering a run that is going),
    /// with `projects.startFresh` first when the project has none. It is an ordinary message of the person's from then on.
    func sendToOrchestrator(_ text: String, entry: Int, from sideChat: Int, in projectID: String) {
        guard let project = engine.project(projectID) else { return }
        if project.archivedAt != nil {
            hubs.refusals[projectID] = "Not sent to the orchestrator: this project is archived. Restore it first."
            return
        }
        Task {
            var target = engine.project(projectID)?.conversation
            if target == nil, hubs.starting.contains(projectID) {
                // Its hub is making the conversation already: wait for the projects event to name it.
                for _ in 0..<100 where engine.project(projectID)?.conversation == nil { try? await Task.sleep(for: .milliseconds(100)) }
                target = engine.project(projectID)?.conversation
            }
            if target == nil {
                do {
                    target = try await engine.call("projects.startFresh", ["id": projectID])["conversation"]?.intValue
                } catch {
                    hubs.refusals[projectID] = "Not sent to the orchestrator: \(error.localizedDescription)"
                    return
                }
            }
            guard let target else {
                hubs.refusals[projectID] = "Not sent to the orchestrator: the project has no conversation with it yet."
                return
            }
            let busy = engine.conversations.first { $0.id == target }?.busy == true || engine.open[target]?.state?.busy == true
            if case .sent = await engine.submit(text, to: target, steer: busy) {
                hubs.sideChatSent[sideChat, default: []].insert(entry)
            }
        }
    }
}

// MARK: - The pane

/// The side chat in its pane of the hub: its header, which says what it is, with Stop while it answers and the close
/// button that puts it away; its conversation, where each question's brief is a folded line; and its message field.
struct SideChatPane: View {
    let model: AppModel
    let project: ProjectRow
    let shown: HubFold
    /// Whether its message field takes the keyboard and ⌘Return.
    let active: Bool
    let pane: HubPaneHeader
    var focusRequest = 0
    /// Called when the person clicks in its message field while another conversation has the keyboard.
    let onFocus: () -> Void
    private var hubs: ProjectHubs { model.hubs }
    private var engine: EngineClient { model.engine }

    var body: some View {
        let id = project.id
        let conversation = hubs.sideChats[id]
        let state = conversation.flatMap { engine.open[$0]?.state }
        VStack(spacing: 0) {
            header(conversation, busy: state?.busy == true)
            if let gone = state?.sideChatModel?.gone {
                // The model the next question runs on, not the one an answer being written runs on.
                goneLine(gone, using: state?.sideChatModel?.next?.ref)
            } else if let held = LocalModelGone.heldBySideChat(state?.sideChatModel, in: engine.allModels) {
                // Still named as next before the engine's first check of what is offered, as the phone says it (#1736).
                goneLine(held, using: nil)
            }
            Group {
                if let conversation {
                    ChatView(engine: engine, id: conversation, active: active, focusRequest: focusRequest, onFocus: onFocus, sideChat: true)
                        .id(conversation)
                        .environment(\.inSplitPane, true)
                        .environment(\.showInHub, model.showInHub(project))
                        .environment(\.sideChatPage, SideChatPage(project: id, conversation: conversation, sent: hubs.sideChatSent[conversation] ?? []) { entry, text in
                            model.sendToOrchestrator(text, entry: entry, from: conversation, in: id)
                        })
                } else if let problem = hubs.sideChatProblems[id] {
                    problemView(problem)
                } else {
                    VStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Opening the side chat…").font(.system(size: 12.5)).foregroundStyle(Theme.tx2)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .top)
        }
        // A pane brought back with the hub's panes, which keep it without its number, asks the engine again.
        .task(id: conversation == nil) {
            if conversation == nil, hubs.sideChatProblems[id] == nil, engine.status == .connected { model.askSideChat(id) }
        }
        .onChange(of: engine.status == .connected) { _, connected in
            if connected, hubs.sideChats[id] == nil, hubs.sideChatProblems[id] == nil { model.askSideChat(id) }
        }
        // Put away by something else (auto-archive, the Conversation menu, the project archived): the pane goes.
        .onChange(of: state?.archived == true) { _, archived in
            if archived { model.sideChatPutAway(id) }
        }
    }

    private func header(_ conversation: Int?, busy: Bool) -> some View {
        HStack(spacing: 8) {
            Group {
                if busy { Spinner(size: 11) } else { Image(systemName: "bubble.left.and.bubble.right").foregroundStyle(Theme.acc) }
            }
            .font(.system(size: 12))
            .frame(width: 16)
            VStack(alignment: .leading, spacing: 1) {
                Text("Side chat")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.tx)
                Text(SideChatWords.subtitle)
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.tx3)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .help(SideChatWords.subtitle)
            }
            .layoutPriority(1)
            Spacer(minLength: 6)
            if busy, let conversation {
                Button { engine.perform("abort", ["id": conversation]) } label: {
                    Label("Stop", systemImage: "stop.fill")
                }
                .buttonStyle(.piDanger)
                .controlSize(.small)
                .fixedSize()
                .help("Stop the side chat’s answer (⌘.)")
            }
            if let close = pane.close { HubPaneClose(close: close, help: SideChatWords.close) }
        }
        .padding(.horizontal, 10)
        .frame(height: 42)
        .background(pane.focused ? Theme.acc.opacity(0.10) : Theme.panel)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Side chat")
    }

    /// Says that the model chosen is passed by, rather than the question failing on it (docs/projects.md, 6.7).
    private func goneLine(_ gone: ModelRef, using: ModelRef?) -> some View {
        let name = { (ref: ModelRef) in engine.allModels.first { $0.ref == ref }?.name ?? ref.modelId }
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.warn)
            // A model that ran on this Mac is held, no later choice tried in its place (#1736): no sign-in brings it back.
            Text(using == nil && LocalModelGone.isGone(gone, in: engine.allModels)
                ? LocalModelGone.words(gone, .sideChat)
                : SideChatWords.gone(name(gone), using: using.map(name)))
                .foregroundStyle(Theme.tx2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 11.5))
        .padding(.horizontal, 12).padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.warn.opacity(0.08))
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }

    private func problemView(_ problem: String) -> some View {
        VStack(spacing: 10) {
            Text("The side chat could not be opened.")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Theme.tx)
            Text(problem)
                .font(.system(size: 12))
                .foregroundStyle(Theme.tx2)
                .multilineTextAlignment(.center)
                .textSelection(.enabled)
            HStack {
                Button("Try Again") { model.askSideChat(project.id) }
                    .buttonStyle(.piSecondary)
                    .disabled(engine.status != .connected)
                if let close = pane.close {
                    Button("Close", action: close).buttonStyle(.piGhost)
                }
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Beside the orchestrator's message field: opens the project's side chat (docs/design/projects.md, "The hub").
struct SideChatButton: View {
    let action: () -> Void

    var body: some View {
        Button("Ask in a Side Chat", systemImage: "bubble.left.and.bubble.right", action: action)
            .labelStyle(.iconOnly)
            .buttonStyle(.borderless)
            .foregroundStyle(Theme.tx2)
            .help(SideChatWords.help)
    }
}

/// What an empty side chat shows above its field: what it is for, what it can and cannot do.
struct SideChatIntro: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Image(systemName: "bubble.left.and.bubble.right")
                .font(.system(size: 22))
                .foregroundStyle(Theme.acc)
            Text("Ask about the project")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Theme.tx)
            Text("What an agent is waiting on, why a check failed, what a report said. Before each question the side chat is told how the project stands and what the orchestrator has said and done since.")
                .foregroundStyle(Theme.tx2)
            Text("It reads the project’s files, work list, sub-chats, reports and transcripts, and changes nothing. The orchestrator is not told what you ask here; to give it something, use Send to the Orchestrator on a message.")
                .foregroundStyle(Theme.tx3)
        }
        .font(.system(size: 12.5))
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: 420, alignment: .leading)
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
