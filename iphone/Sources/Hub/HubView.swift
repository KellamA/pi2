import EngineKit
import PiModels
import SwiftUI

/// A project's hub: the orchestrator's conversation, with the tab bar Chat · Now · Work · More, which is the Mac's board
/// on a phone (docs/design/iphone.md, "A project's hub"). The Chat tab draws the orchestrator's conversation through its
/// route; Now is the Mac's Now tab; Work draws the project's work list through its route, inline; More lists the board's
/// pages, the project's settings and its other conversations, each opened by its route. A badge on Now counts what needs
/// the person in the project.
struct HubView: View {
    /// The project's id, as `ProjectRow.id`.
    let projectID: String
    /// The tab it opens on.
    let tab: HubTab

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @State private var sideChats: SideChatPresentation?
    @State private var selection: HubTab
    @State private var sideChat = HubSideChat()
    @State private var sideChatHeight: PresentationDetent = .medium
    #if DEBUG
    @State private var debugReopen = false
    @State private var debugDidReopen = false
    #endif

    init(projectID: String, tab: HubTab = .chat) {
        self.projectID = projectID
        self.tab = tab
        _selection = State(initialValue: tab)
    }

    var body: some View {
        let engine = session.engine
        Group {
            if let project = engine.hubProject(projectID) {
                tabs(project, needs: engine.hubNeeds(projectID).count)
                    .toolbar {
                        ToolbarItem(placement: .principal) {
                            HubTitle(project: project)
                        }
                        HubChatTab.barControls(project, shown: selection == .chat)
                        if Self.offersSideChat(sideChats, project: project) {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button("Side Chat", systemImage: SideChatPresentation.icon) {
                                    if sideChat.id == nil { openSideChat() }
                                }
                                .labelStyle(.iconOnly)
                                .disabled(sideChat.opening)
                            }
                        }
                    }
                    #if DEBUG
                    .task {
                        // Another tab, a moment after the Mac is reached, as a tap on the tab bar would choose it.
                        guard HubDebugAct.act?.hasPrefix("tab:") == true else { return }
                        await HubDebugAct.whenLive(session)
                        try? await Task.sleep(for: .seconds(2))
                        if HubDebugAct.take("tab"), let tab = HubDebugAct.argument("tab").flatMap(HubTab.init(rawValue:)) {
                            selection = tab
                        }
                    }
                    #endif
            } else {
                HubMissing(waiting: engine.status != .connected || !engine.hasLoadedLibrary)
            }
        }
        .navigationTitle(engine.hubProject(projectID)?.name ?? "Project")
        .navigationBarTitleDisplayMode(.inline)
        // The route opened on another tab of this same hub (`openRoute(.project(id, tab:))`) changes the tab in place.
        .onChange(of: tab) { _, tab in selection = tab }
        .task(id: ObjectIdentifier(session)) {
            sideChats = SideChatPresentation.shared(in: session, link: link)
        }
        .onChange(of: sideChats?.searchTarget, initial: true) { _, _ in
            if let opening = sideChats?.takeSearchOpening(for: projectID) { openSideChat(opening) }
        }
        .onDisappear(perform: hideSideChat)
        .onChange(of: ConversationBarControls.sessionOpen(link)) { _, open in
            if !open {
                // This sheet is presented above the hub, not covered by the hub's lock screen.
                var transaction = Transaction()
                transaction.disablesAnimations = true
                withTransaction(transaction) { hideSideChat() }
            }
        }
        .sheet(isPresented: Binding(
            get: { sideChat.id != nil }, set: { if !$0 { hideSideChat() } }
        ), onDismiss: sideChatDismissed) {
            if let id = sideChat.id, let sideChats {
                SideChatSheet(id: id, projectID: projectID, capability: sideChats.capability, height: $sideChatHeight,
                              done: hideSideChat, newSideChat: openSideChat)
                    .id(id)
                    #if DEBUG
                    .task { debugUseSheet() }
                    #endif
            }
        }
        #if DEBUG
        .onChange(of: sideChats?.canOffer, initial: true) { _, canOffer in
            guard canOffer == true, debugSideChat != nil, sideChat.id == nil, sideChats?.searchTarget == nil else { return }
            openSideChat()
        }
        #endif
        .alert("Couldn't open the side chat", isPresented: Binding(
            get: { sideChat.refusal != nil }, set: { if !$0 { sideChat.refusal = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(sideChat.refusal ?? "")
        }
    }

    static func offersSideChat(_ sideChats: SideChatPresentation?, project: ProjectRow) -> Bool {
        sideChats?.canOffer == true && project.archivedAt == nil && project.deletedAt == nil
    }

    private func openSideChat() {
        guard let opening = sideChats?.opening(for: projectID, in: session, link: link) else { return }
        openSideChat(opening)
    }

    private func openSideChat(_ opening: SideChatPresentation.Opening) {
        if sideChat.id == nil { sideChatHeight = .medium }
        sideChat.open(opening, in: session, link: link)
    }

    private func hideSideChat() { sideChat.hide(in: session, link: link) }

    private func sideChatDismissed() {
        #if DEBUG
        if debugReopen {
            debugReopen = false
            openSideChat()
        }
        #endif
    }

    #if DEBUG
    /// Simulator pictures use the demo and the same actions as the real buttons, not another route into the sheet.
    private var debugSideChat: String? {
        guard session.connection == .demo else { return nil }
        return ProcessInfo.processInfo.environment["PI2_SIDE_CHAT"]
    }

    private func debugUseSheet() {
        switch debugSideChat {
        case "large": sideChatHeight = .large
        case "done": hideSideChat()
        case "reopen" where !debugDidReopen:
            debugDidReopen = true
            debugReopen = true
            hideSideChat()
        case "now": selection = .now
        default: break
        }
    }
    #endif

    private func tabs(_ project: ProjectRow, needs: Int) -> some View {
        TabView(selection: $selection) {
            Tab("Chat", systemImage: "bubble.left.and.bubble.right", value: HubTab.chat) {
                HubChatTab(project: project)
            }
            Tab("Now", systemImage: "bolt", value: HubTab.now) {
                HubNowTab(project: project)
            }
            .badge(needs)
            Tab("Work", systemImage: "checklist", value: HubTab.work) {
                RouteView(.work(project: project.id, item: nil), placement: .inline)
                    .frame(maxHeight: .infinity)
            }
            Tab("More", systemImage: "ellipsis", value: HubTab.more) {
                HubMoreTab(project: project)
            }
        }
    }
}

/// What the hub shows when the project is not among the Mac's: while the engine's lists are still coming, a wait;
/// once they have come, that the Mac has no such project.
private struct HubMissing: View {
    let waiting: Bool

    var body: some View {
        if waiting {
            ProgressView("Waiting for your Mac…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ContentUnavailableView(
                "No such project", systemImage: "questionmark.folder",
                description: Text("Your Mac has no project by this name now. It may have been deleted.")
            )
        }
    }
}
