import Foundation
import Observation
import SwiftUI

/// The hub and Home search use one capability reader. The search opens an ordinary hub route and hands off a tap,
/// not a conversation id: only that hub subscribes and presents its sheet.
@MainActor @Observable
final class SideChatPresentation {
    struct Opening {
        let projectID: String
        let requests: SideChatRequests
    }

    static let icon = "bubble.left.and.bubble.right"
    // Home and pushed hubs are siblings. Keep one reader while any of them is on the navigation stack, without
    // retaining the session after its screens are gone or making App/ responsible for presenting the sheet.
    private static let readers = NSMapTable<AppSession, SideChatPresentation>.weakToWeakObjects()

    static func shared(in session: AppSession, link: PhoneLink?) -> SideChatPresentation {
        if let current = readers.object(forKey: session) { return current }
        let presentation = SideChatPresentation(capability: SideChatCapability(session: session, link: link))
        readers.setObject(presentation, forKey: session)
        return presentation
    }

    let capability: SideChatCapability
    private(set) var searchTarget: String?
    private var searchOpening: Opening?

    init(capability: SideChatCapability) { self.capability = capability }

    var canOffer: Bool { capability.availability.canOpen }

    func opening(for projectID: String, in session: AppSession, link: PhoneLink?) -> Opening? {
        guard canOffer else { return nil }
        return Opening(projectID: projectID, requests: SideChatRequests(session: session, link: link))
    }

    func selectFromSearch(_ opening: Opening, open: OpenRoute) {
        searchOpening = opening
        searchTarget = opening.projectID
        open(.project(opening.projectID))
    }

    func takeSearchOpening(for projectID: String) -> Opening? {
        guard searchTarget == projectID else { return nil }
        defer { searchTarget = nil; searchOpening = nil }
        return searchOpening
    }
}

/// One hub's sheet and the subscription it owns. Leaving the hub invalidates any open still waiting for a reply.
@MainActor @Observable
final class HubSideChat {
    private(set) var id: Int?
    private(set) var opening = false
    var refusal: String?
    @ObservationIgnored private var attempt: Task<Void, Never>?

    @discardableResult
    func open(_ request: SideChatPresentation.Opening, in session: AppSession, link: PhoneLink?) -> Task<Void, Never>? {
        guard !opening else { return nil }
        opening = true
        refusal = nil
        let task = Task { [weak self] in
            guard !Task.isCancelled else { return }
            let reply = await request.requests.open(projectId: request.projectID)
            guard let self, !Task.isCancelled else { return }
            self.opening = false
            self.attempt = nil
            guard let opened = reply.opened else { self.refusal = reply.refusal; return }
            if let id = self.id, id != opened.id {
                SideChatRequests(session: session, link: link).closeSubscription(id)
            }
            session.engine.keptFromIdleSweep.insert(opened.id)
            session.engine.openConversation(opened.id)
            self.id = opened.id
        }
        attempt = task
        return task
    }

    func sheet(for projectID: String, presentation: SideChatPresentation, height: Binding<PresentationDetent>,
               in session: AppSession, link: PhoneLink?) -> SideChatSheet? {
        guard let id else { return nil }
        return SideChatSheet(
            id: id, projectID: projectID, capability: presentation.capability, height: height,
            openingRefusal: Binding(get: { self.refusal }, set: { self.refusal = $0 }),
            done: {
                guard self.id == id else { return }
                self.hide(in: session, link: link)
            },
            newSideChat: {
                guard self.id == id, let opening = presentation.opening(for: projectID, in: session, link: link) else { return }
                self.open(opening, in: session, link: link)
            }
        )
    }

    func hide(in session: AppSession, link: PhoneLink?) {
        attempt?.cancel()
        attempt = nil
        opening = false
        refusal = nil
        guard let id else { return }
        self.id = nil
        // After a reconnect the subscription may be on the new live channel. While offline, only drop it locally.
        SideChatRequests(session: session, link: link).closeSubscription(id)
    }
}

struct SideChatSheet: View {
    let id: Int
    let projectID: String
    let capability: SideChatCapability
    @Binding var height: PresentationDetent
    @Binding var openingRefusal: String?
    let done: @MainActor () -> Void
    let newSideChat: @MainActor () -> Void
    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @State private var refusal: String?
    #if DEBUG
    @State private var picturingMenu = false
    #endif

    var body: some View {
        VStack(spacing: 0) {
            bar
            Divider()
            conversation.id(id)
        }
        .background(Color(uiColor: .systemBackground))
        .presentationDetents([.medium, .large], selection: $height)
        .presentationDragIndicator(.visible)
        .presentationBackgroundInteraction(.enabled(upThrough: .medium))
        .alert(openingRefusal != nil ? "Couldn't open the side chat" : "Couldn't stop the side chat", isPresented: Binding(
            get: { openingRefusal != nil || refusal != nil }, set: { if !$0 { openingRefusal = nil; refusal = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(openingRefusal ?? refusal ?? "")
        }
    }

    private var bar: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Side chat").font(.headline)
                Text("Reads the project. The orchestrator is not told.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            if session.engine.open[id]?.state?.busy == true || session.engine.open[id]?.state?.limitWait != nil {
                Button("Stop", systemImage: "stop.fill") {
                    let requests = SideChatRequests(session: session, link: link)
                    Task { refusal = await requests.abort(id) }
                }
                .labelStyle(.iconOnly)
                .disabled(!capability.availability.canOpen)
                .frame(minWidth: 44, minHeight: 44)
            }
            let menu = SideChatMenu(conversationID: id, sideChat: sideChat)
            menu
                .disabled(!capability.availability.canOpen)
                .frame(minWidth: 44, minHeight: 44)
                #if DEBUG
                .task {
                    picturingMenu = session.connection == .demo && ProcessInfo.processInfo.environment["PI2_SIDE_CHAT"] == "menu"
                }
                .popover(isPresented: $picturingMenu, arrowEdge: .top) {
                    // The simulator launch control draws the real menu rows without tapping a native menu.
                    List {
                        menu.items(ConversationSideChatScreen.controls(id, sideChat: sideChat, in: session))
                    }
                    .listStyle(.plain)
                    .font(.footnote)
                    .frame(width: 330, height: 310)
                    .presentationCompactAdaptation(.popover)
                }
                #endif
            Button("Done", action: done)
                .fontWeight(.semibold)
                .frame(minHeight: 44)
        }
        .padding(.horizontal, 16)
        .padding(.top, 16)
        .padding(.bottom, 4)
        // Like the navigation bar, leave room for the sheet's content even at accessibility sizes.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    private var sideChat: ConversationSideChat {
        ConversationSideChat(projectID: projectID, capability: capability, newSideChat: newSideChat, putAway: done)
    }

    /// The id comes from sideChat.open. Don't wait for the transcript's state to tell the view what kind it is.
    var conversation: ConversationView { ConversationView(conversationID: id, sideChat: sideChat) }
}
