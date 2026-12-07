import EngineKit
import PiModels
import SwiftUI
import TranscriptKit

/// A conversation on its own screen, an orchestrator's or an agent's: the transcript page and the message field
/// (docs/design/iphone.md, "An agent's conversation"; docs/iphone.md P18). Drawn inline in a project's hub too, as its
/// Chat tab, where the hub draws the header.
///
/// The transcript is TranscriptKit's page (`ConversationPage`), which loads nothing from the network and acts through
/// nothing: everything the person does here that reaches the engine is a control of this screen, outside the page
/// (docs/iphone.md section 8), sent through the session's client as the Mac sends it (`ConversationRequests`). The
/// page may only have the client read more of this conversation for it: older entries, and a picture.
struct ConversationView: View {
    /// The conversation's id, as `ConversationSummary.id`.
    let conversationID: Int

    init(conversationID: Int) {
        self.conversationID = conversationID
    }

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var linkToMac: PhoneLink?
    @Environment(\.placement) private var placement
    @Environment(\.openRoute) private var openRoute
    @Environment(\.openURL) private var openURL
    /// The phone's Outbox while the store is open: what it keeps of this conversation's messages shows above the field.
    @Environment(Outbox.self) private var outbox: Outbox?
    @State private var steer = true
    @State private var tellWhenAnswered = false

    private var canAskForAnswerNotice: Bool {
        ConversationRequests.answerNoticeAvailable(conversationID, in: session)
    }
    @State private var problem: String?
    @State private var link: URL?
    @State private var pageShown = false
    @State private var pictureFullscreen = false
    @State private var pageVisit = 0
    /// What agents presented here, as the Mac lists them (#1213): read while the screen shows the conversation.
    @State private var presentations = ConversationPresentations()
    /// A `present` question whose answer card is open over the conversation.
    @State private var question: OpenedQuestion?

    private var engine: EngineSession<MessageField> { session.engine }
    private var data: OpenConversation<MessageField>? { engine.open[conversationID] }
    private var state: ConversationState? { data?.state }
    private var summary: ConversationSummary? { engine.conversations.first { $0.id == conversationID } }
    private var archivedRow: ArchivedConversation? { engine.archived.first { $0.id == conversationID } }
    private var agent: AgentProfile? { engine.agent(state?.agent.agentId ?? summary?.agentId) }
    /// A chat with pi²'s own assistant: no agent to name, in the header, the empty page or the field.
    private var isChat: Bool { ConversationNames.isChat(summary: summary, archived: archivedRow, state: state) }
    private var requests: ConversationRequests { ConversationRequests(engine: engine, conversationID: conversationID) }
    private var pictures: ConversationPictures { ConversationPictures.of(conversationID) }

    private var status: ConversationStatus {
        let status = ConversationStatus.make(
            conversationID: conversationID, state: state, agentName: agent?.name, outgoing: engine.outgoing[conversationID] ?? [],
            connected: engine.status == .connected, inbox: engine.inbox, needs: engine.conversationNeeds,
            archivedInLibrary: archivedRow != nil, models: engine.allModels, chat: isChat, kept: outbox?.shown ?? []
        )
        #if DEBUG
        if let sample = ConversationSample.current { return sample.status(over: status) }
        #endif
        return status
    }

    /// Whether the Mac can be reached now, for presented pictures (`macReachable`): a picture comes only over a live
    /// connection, never from the store's last state.
    private var macReachable: Bool {
        PresentedReach.macReachable(session.connection, engineConnected: engine.status == .connected)
    }

    /// What waits for the person, as the Mac listed it: a `present` question's card opens only for one of these.
    private var waitingNeeds: [NeedItem] {
        NeedsSource(engine).needs + sampleNeeds
    }

    /// A debug build's sample of a `present` question waiting here (`PI2_CONVERSATION_SAMPLE=presented`); none otherwise.
    private var sampleNeeds: [NeedItem] {
        #if DEBUG
        if case .presented = ConversationSample.current { return ConversationSample.presentedNeeds(conversationID) }
        #endif
        return []
    }

    var body: some View {
        let status = status
        transcript
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background {
                if pictureFullscreen { Color.black.ignoresSafeArea() }
                else { Color(uiColor: .systemBackground) }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if !pictureFullscreen {
                    ConversationFooter(
                        status: status, draft: data?.draft, pictures: pictures, steer: $steer,
                        answerNotice: canAskForAnswerNotice || tellWhenAnswered ? $tellWhenAnswered : nil,
                        connected: engine.status == .connected, problem: $problem,
                        send: send, stop: stop, withdraw: withdraw, carryOn: carryOn, restore: restore,
                        openNeeds: { openRoute(.needs(project: projectID)) },
                        openOutbox: { openRoute(.outbox) }
                    )
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) { if !pictureFullscreen { ConversationFreshLinks(conversationID: conversationID) } }
            .modifier(ConversationChrome(placement: placement, header: header(status)))
            // SwiftUI carries the visibility up to the enclosing navigation stack and, in a hub, its tab view.
            .toolbarVisibility(pictureFullscreen ? .hidden : .automatic, for: .navigationBar, .tabBar)
            .preferredColorScheme(pictureFullscreen ? .dark : nil)
            .onAppear {
                engine.openConversation(conversationID)
                ConversationShown.appeared(conversationID, in: engine)
            }
            .onDisappear {
                ConversationShown.disappeared(conversationID, in: engine)
                // A conversation kept in a navigation stack must not come back with an open lightbox.
                if pictureFullscreen {
                    pictureFullscreen = false
                    pageShown = false
                    pageVisit += 1
                }
            }
            .onChange(of: conversationID) {
                tellWhenAnswered = false
                question = nil
                pictureFullscreen = false
            }
            // Wait for the initial transcript state so the store has a conversation to keep the list with. Read again
            // on reconnect: a change sent while the Mac was out of reach was missed.
            .task(id: PresentedFollow(conversation: conversationID, reachable: macReachable && state != nil)) {
                guard macReachable, state != nil else { return }
                let requests = requests
                let store = session.connection == .demo ? nil : linkToMac?.store
                await presentations.follow(conversationID, list: { try await requests.presentedList() }, events: session.presentedEvents) {
                    store?.keepPresentations($0, in: conversationID)
                }
            }
            .sheet(item: $question) { opened in
                ConversationQuestionCard(needID: opened.id, conversationID: conversationID, samples: sampleNeeds)
                    .environment(session)
                    .environment(outbox)
            }
            .alert("Open this link?", isPresented: Binding(get: { link != nil }, set: { if !$0 { link = nil } }), presenting: link) { url in
                Button("Open") { openURL(url) }
                Button("Cancel", role: .cancel) {}
            } message: { url in
                Text("An agent wrote it: \(url.absoluteString)")
            }
            #if DEBUG
            .task { await ConversationSample.current?.act(sending: { sendText($0) }, pictures: pictures) }
            .task(id: pageShown) { if pageShown { await debugControls.run(ConversationDebugAct.current) } }
            .onAppear { ConversationDebugControls.note("conversation \(conversationID) appeared; acts: \(ConversationDebugAct.current.count)") }
            #endif
    }

    // MARK: The transcript

    @ViewBuilder
    private var transcript: some View {
        if let folder = TranscriptPage.folder {
            if let state, isEmpty(state) {
                let words = ConversationNames.emptyWords(chat: isChat, agentName: agent?.name)
                ContentUnavailableView {
                    Label(words.title, systemImage: "bubble.left.and.bubble.right")
                } description: {
                    Text(words.text)
                }
            } else if notOnTheMac {
                ContentUnavailableView {
                    Label("Not on your Mac", systemImage: "questionmark.bubble")
                } description: {
                    Text("Your Mac has no conversation \(conversationID). It may have been deleted.")
                }
            } else {
                ZStack {
                    if !pageShown {
                        ProgressView("Opening the conversation…")
                            .foregroundStyle(.secondary)
                    }
                    ConversationPage(
                        folder: folder,
                        content: ConversationPageContent(
                            conversationID: conversationID, items: pageItems, earlier: data?.earlier ?? 0,
                            older: TranscriptFeed.Older(more: data?.more ?? false, loading: data?.loadingOlder ?? false), state: state,
                            names: ConversationNames.page(conversationID: conversationID, state: state, engine: engine),
                            presented: presentedRecords, presentedAsks: presentedAsks, macReachable: macReachable
                        ),
                        onShown: {
                            pageShown = true
                            data?.markShown()
                        },
                        onLink: { link = $0 },
                        onOpenConversation: { openRoute(.conversation($0)) },
                        onFile: { openRoute(.filePreview(conversation: conversationID, path: $0)) },
                        loadOlder: { engine.loadOlder(conversationID) },
                        fetchPicture: { entry, index in await requests.picture(entry: entry, index: index) },
                        fetchPresented: { ref in await fetchPresented(ref) },
                        openQuestion: { need in
                            guard ConversationQuestion.waiting(need, in: conversationID, needs: waitingNeeds) != nil else { return false }
                            question = OpenedQuestion(id: need)
                            return true
                        },
                        onPictureFullscreen: { pictureFullscreen = $0 }
                    )
                    .id(pageVisit)
                    .accessibilityLabel("Conversation")
                }
            }
        } else {
            // A build without the page in its bundle: say so, rather than show an empty screen.
            ContentUnavailableView {
                Label("The conversation page is missing", systemImage: "exclamationmark.triangle")
            } description: {
                Text("This build of pi² does not carry the page that shows conversations.")
            }
        }
    }

    /// Nothing in it yet and nothing on its way.
    private func isEmpty(_ state: ConversationState) -> Bool {
        (data?.items.isEmpty ?? true) && !state.busy && state.partial == nil && engine.outgoing[conversationID] == nil
    }

    // MARK: What agents presented (#1213)

    /// The entries the page is sent: the client's, and a debug build's sample of a presentation.
    private var pageItems: [Item] {
        var items = data?.items ?? []
        #if DEBUG
        if case .presented = ConversationSample.current { items += ConversationSample.presentedItems(after: items.last?.id ?? 0) }
        #endif
        return items
    }

    private var presentedRecords: [String: PresentationRecord] {
        #if DEBUG
        if case .presented = ConversationSample.current { return ConversationSample.presentedRecords }
        #endif
        return presentations.forPage(conversationID, reachable: macReachable, store: linkToMac?.store)
    }

    private var presentedAsks: PresentedPictureQueue.Records {
        guard macReachable else { return .unread }
        #if DEBUG
        if case .presented = ConversationSample.current { return .read(ConversationSample.presentedRecords) }
        #endif
        return presentations.forAsks
    }

    /// A presented picture, from the Mac; a debug build's sample draws its own, checked as the Mac's answer is.
    private func fetchPresented(_ ref: PresentedPictureRef) async -> PresentedPicture? {
        #if DEBUG
        if case .presented = ConversationSample.current { return await ConversationSample.presentedPicture(ref) }
        #endif
        return await requests.presentedPicture(ref)
    }

    /// The engine has sent its list of conversations, and this one is not in it: the client let the request go.
    private var notOnTheMac: Bool {
        engine.hasLoadedLibrary && data == nil && summary == nil && archivedRow == nil
    }

    private var projectID: String? {
        summary?.projectId ?? summary?.parent.flatMap { parent in engine.conversations.first { $0.id == parent }?.projectId }
    }

    private func header(_ status: ConversationStatus) -> ConversationHeader {
        let model = ConversationNames.shortModelName(state?.agent.model ?? agent?.model, engine: engine)
        let project = projectID.flatMap { id in engine.projects.first { $0.id == id }?.name }
        return ConversationNames.header(
            conversationID: conversationID, summary: summary, archived: archivedRow, state: state, agent: agent,
            model: model, project: project, busy: status.busy
        )
    }

    // MARK: Requests, from the screen's own controls

    private func send() {
        guard let draft = data?.draft else { return }
        let notify = tellWhenAnswered
        guard !notify || canAskForAnswerNotice else {
            problem = ConversationRequests.answerNoticeUnavailable
            return
        }
        let text = draft.text
        draft.text = ""
        tellWhenAnswered = false
        sendText(text, notify: notify)
    }

    private func sendText(_ text: String, steer: Bool? = nil, notify: Bool = false) {
        let carried = pictures.takeReady()
        // A chat's messages always wait for the answer, as on the Mac: it has no agent to steer.
        let steered = status.busy && !status.isChat && (steer ?? self.steer)
        problem = nil
        Task {
            let outcome: ConversationRequests.SendOutcome
            if notify && !canAskForAnswerNotice {
                outcome = .refused(ConversationRequests.answerNoticeUnavailable)
            } else {
                outcome = await requests.send(text, pictures: carried, steer: steered, tellWhenAnswered: notify)
            }
            switch outcome {
            case .sent:
                break
            case .refused(let why):
                // A definite refusal: what was written goes back in the field, as on the Mac.
                problem = why
                if let draft = data?.draft, !text.isEmpty {
                    draft.text = draft.text.isEmpty ? text : text + "\n\n" + draft.text
                }
                pictures.restore(carried)
            case .unconfirmed(let why):
                problem = why
            }
        }
    }

    private func stop() {
        Task { if let why = await requests.stop() { problem = why } }
    }

    private func withdraw(_ submission: Int) {
        Task { if let why = await requests.withdraw(submission) { problem = why } }
    }

    private func carryOn() {
        Task { if let why = await requests.carryOn() { problem = why } }
    }

    private func restore(_ root: Int?) {
        Task { if let why = await requests.restore(root ?? conversationID) { problem = why } }
    }

    #if DEBUG
    /// The screen's controls, for `PI2_CONVERSATION_ACT`.
    private var debugControls: ConversationDebugControls {
        ConversationDebugControls(
            missing: {
                data?.state == nil ? "the conversation's state" : engine.status != .connected ? "the engine (\(engine.status))" : nil
            },
            status: { status },
            send: { sendText($0, steer: $1) },
            stop: stop, withdraw: withdraw, carryOn: carryOn, restore: restore,
            pictures: pictures,
            page: { ConversationPageBridge.shown },
            latestPresented: {
                if case .presented = ConversationSample.current {} else {
                    if case .connecting = session.connection { return nil }
                    if macReachable && presentations.reading == .notYet { return nil }
                }
                return presentedRecords.values.compactMap { record in
                    record.latest.map { "\(record.id)/\($0.version)" }
                }
            }
        )
    }
    #endif
}

/// What only a whole screen has: the header in the navigation bar. Inline, in a hub's Chat tab, the hub draws its own.
private struct ConversationChrome: ViewModifier {
    let placement: Placement
    let header: ConversationHeader

    func body(content: Content) -> some View {
        if placement == .screen {
            content
                .navigationTitle(header.name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .principal) { header }
                    ToolbarItem(placement: .topBarTrailing) { ConversationBarControls(conversationID: header.conversationID) }
                }
                .tint(Color.pi2Accent)
        } else {
            content
        }
    }
}
