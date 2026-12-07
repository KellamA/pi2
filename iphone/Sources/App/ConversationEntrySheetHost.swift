import PiModels
import SwiftUI
import TranscriptKit

extension EnvironmentValues {
    @Entry var openConversationEntry: @MainActor (ConversationEntryShortcut) -> Void = { _ in }
    @Entry var conversationEntrySample: ((ConversationPageContent) -> ConversationPageContent)? = nil
}

struct ConversationEntrySheetHost: ViewModifier {
    let content: ConversationPageContent
    @Environment(AppSession.self) private var session
    @Environment(\.openRoute) private var openRoute
    @State private var opened: OpenedConversationEntry?
    @State private var destination: Route?

    private var reachable: Bool {
        PresentedReach.macReachable(session.connection, engineConnected: session.engine.status == .connected)
    }

    private var sample: ((ConversationPageContent) -> ConversationPageContent)? {
        #if DEBUG
        ConversationEntrySample.current.map { _ in ConversationEntrySample.content }
        #else
        nil
        #endif
    }

    private var groups: [(name: String, choices: [TranscriptFeed.ModelChoice])] {
        session.engine.modelGroups.map { group in
            (group.name, group.models.map { .init(provider: $0.provider, id: $0.id, name: $0.listName, group: group.name) })
        }
    }

    func body(content view: Content) -> some View {
        view
            .environment(\.openConversationEntry, show)
            .environment(\.conversationEntrySample, sample)
            .sheet(item: $opened, onDismiss: navigateAfterSheet) { opened in
                ConversationEntrySheet(opened: opened, context: { context(for: opened.conversation) }, reachable: { reachable },
                                       groups: groups, currentModel: context(for: opened.conversation).state?.agent.model) {
                    try await act($0, from: opened)
                }
            }
            .onChange(of: content.conversationID) { _, _ in
                destination = nil
                opened = nil
            }
            #if DEBUG
            .task(id: content.state != nil) {
                guard content.state != nil, let shortcut = ConversationEntrySample.current?.shortcut else { return }
                show(shortcut)
            }
            #endif
    }

    private func show(_ shortcut: ConversationEntryShortcut) {
        guard opened == nil, destination == nil,
              let target = context(for: content.conversationID).target(shortcut) else { return }
        opened = OpenedConversationEntry(conversation: content.conversationID, shortcut: shortcut, target: target)
    }

    private func context(for id: Int) -> ConversationEntryContext {
        let data = session.engine.open[id]
        if let sample, id == content.conversationID {
            let shown = sample(content)
            return .init(items: shown.items, state: shown.state)
        }
        return .init(items: data?.items ?? [], state: data?.state)
    }

    private func act(_ choice: ConversationEntryChoice, from opened: OpenedConversationEntry) async throws {
        guard self.opened?.id == opened.id else { throw ConversationEntryRefusal(message: "This entry is no longer open.") }
        guard sample == nil else { throw ConversationEntryRefusal(message: "This is a sample. Nothing was sent.") }
        let engine = session.engine
        let route = try await opened.perform(choice, in: context(for: opened.conversation), reachable: reachable,
                                             models: engine.allModels.map { ModelRef(provider: $0.provider, modelId: $0.id) }) { method, params in
            let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any] ?? [:]
            return try await engine.call(method, object)
        }
        // Push only once the sheet has gone. Closing or cancelling it on its own never navigates.
        guard self.opened?.id == opened.id else { return }
        destination = route
    }

    private func navigateAfterSheet() {
        guard let route = destination else { return }
        destination = nil
        openRoute(route)
    }
}

/// On the Mac Edit opens an inline editor and Undo immediately disables its button until the change is undone.
/// Neither happens on the phone: these buttons only name the row. Cancelling the native sheet leaves the link usable.
enum ConversationEntryLinks {
    static let script = """
    if (!window.pi2PhoneEntryLinks) {
        window.pi2PhoneEntryLinks = true;
        window.addEventListener('click', (event) => {
            if (!(event.target instanceof Element)) return;
            const edit = event.target.closest('.msg.user .actions button[aria-label="Edit"]');
            const undo = event.target.closest('.change-line button.undo-button');
            const row = edit ? edit.closest('.msg.user') : undo?.closest('.change-line');
            if (!row) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            for (const [key, entry] of row.parentElement?.__rows ?? []) {
                if (entry.element !== row) continue;
                const match = key.match(edit ? /^i([0-9]+)$/ : /^x:([0-9]+)$/);
                if (!match) return;
                const id = Number(match[1]);
                const message = edit ? { type: 'edit', entry: id, text: '' } : { type: 'undo', change: id };
                window.webkit.messageHandlers.pi2.postMessage(message);
                return;
            }
        }, true);
    }
    """

    static func install(in view: TranscriptUIKitView) {
        view.evaluateJavaScript(script, completionHandler: nil)
    }
}
