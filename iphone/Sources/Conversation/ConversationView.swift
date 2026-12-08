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
    /// Set by a project's side chat's sheet (#1364), which knows the side chat's id before its first state comes: the view
    /// is then the side chat's from the start, and everything it sends goes by `SideChatRequests` alone.
    let sideChat: ConversationSideChat?

    init(conversationID: Int, sideChat: ConversationSideChat? = nil) {
        self.conversationID = conversationID
        self.sideChat = sideChat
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
    /// A side chat's entries sent to the orchestrator while its sheet shows it, which the page marks.
    @State private var sentToOrchestrator: Set<Int> = []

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
    /// A project's side chat: in its sheet, or put away and read in the Archive.
    private var isSideChat: Bool { sideChat != nil || state?.sideChat != nil || archivedRow?.sideChat != nil }
    /// Where send, Stop, Continue and take-back go, made as each is tapped: a side chat's by its channel alone.
    private var sends: ConversationSends { .of(conversationID, sideChat: isSideChat, session: session, link: linkToMac) }

    private var status: ConversationStatus {
        let status = ConversationStatus.make(
            conversationID: conversationID, state: state, agentName: agent?.name, outgoing: engine.outgoing[conversationID] ?? [],
            connected: engine.status == .connected, inbox: engine.inbox, needs: engine.conversationNeeds,
            archivedInLibrary: archivedRow != nil, models: engine.allModels, chat: isChat, kept: outbox?.shown ?? [],
            sideChat: isSideChat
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
                if !pictureFullscreen, isSideChat {
                    SideChatFooter(
                        conversationID: conversationID, status: status, draft: data?.draft, pictures: pictures, steer: $steer,
                        problem: $problem, sideChat: sideChat, reading: ConversationSideChatScreen.reading(conversationID, in: session),
                        controls: ConversationSideChatScreen.controls(conversationID, sideChat: sideChat, in: session),
                        ask: ask, stop: stop, withdraw: withdraw, resume: carryOn
                    )
                } else if !pictureFullscreen {
                    ConversationFooter(
                        conversationID: conversationID, status: status, draft: data?.draft, pictures: pictures, steer: $steer,
                        answerNotice: canAskForAnswerNotice || tellWhenAnswered ? $tellWhenAnswered : nil,
                        connected: engine.status == .connected, problem: $problem,
                        send: send, stop: stop, withdraw: withdraw, carryOn: carryOn, restore: restore,
                        openNeeds: { openRoute(.needs(project: projectID)) },
                        openOutbox: { openRoute(.outbox) }
                    )
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if pictureFullscreen {
                    EmptyView()
                } else if isSideChat {
                    // Under the sheet's bar: the model chosen is passed by, rather than the question failing on it.
                    if let gone = ConversationSideChatScreen.reading(conversationID, in: session).goneLine { SideChatGoneLine(text: gone) }
                } else {
                    ConversationFreshLinks(conversationID: conversationID)
                }
            }
            // The side chat's sheet draws its own bar, with `SideChatMenu`; the ordinary bar's controls are not a side chat's.
            .modifier(ConversationChrome(placement: sideChat == nil ? placement : .inline, header: header(status)))
            // SwiftUI carries the visibility up to the enclosing navigation stack and, in a hub, its tab view.
            .toolbarVisibility(pictureFullscreen ? .hidden : .automatic, for: .navigationBar, .tabBar)
            .preferredColorScheme(pictureFullscreen ? .dark : nil)
            .onAppear {
                engine.openConversation(conversationID)
                ConversationShown.appeared(conversationID, in: engine, sideChat: sideChat != nil)
                // Never in the shown list, so kept from the sweep while its sheet shows it; Done closes it.
                if sideChat != nil { engine.keptFromIdleSweep.insert(conversationID) }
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
                sentToOrchestrator = []
                // A new side chat in the same sheet (New Side Chat): opened and kept as the first was.
                if sideChat != nil {
                    engine.openConversation(conversationID)
                    ConversationShown.appeared(conversationID, in: engine, sideChat: true)
                    engine.keptFromIdleSweep.insert(conversationID)
                }
            }
            // Wait for the initial transcript state so the store has a conversation to keep the list with. Read again
            // on reconnect: a change sent while the Mac was out of reach was missed.
            .task(id: PresentedFollow(conversation: conversationID, reachable: macReachable && state != nil)) {
                // A side chat presents nothing, and the engine answers a device's `presented.list` of an open one as of none.
                guard macReachable, state != nil, !isSideChat else { return }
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
            if let state, isEmpty(state), isSideChat {
                SideChatIntro()
            } else if let state, isEmpty(state) {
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
                            names: pageNames,
                            presented: presentedRecords, presentedAsks: presentedAsks, macReachable: macReachable
                        ),
                        onShown: {
                            pageShown = true
                            data?.markShown()
                        },
                        onLink: { link = $0 },
                        onOpenConversation: { if sideChat == nil { openRoute(.conversation($0)) } },
                        // A file of an open side chat is not previewed from a phone (iphone.md 4.2), and a route opened
                        // from its sheet would go behind it.
                        onFile: { if sideChat == nil { openRoute(.filePreview(conversation: conversationID, path: $0)) } },
                        loadOlder: { engine.loadOlder(conversationID) },
                        fetchPicture: { entry, index in await requests.picture(entry: entry, index: index) },
                        fetchPresented: { ref in await fetchPresented(ref) },
                        openQuestion: { need in
                            guard ConversationQuestion.waiting(need, in: conversationID, needs: waitingNeeds) != nil else { return false }
                            question = OpenedQuestion(id: need)
                            return true
                        },
                        onPictureFullscreen: { pictureFullscreen = $0 },
                        onSendToOrchestrator: sendToOrchestrator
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

    /// The engine has sent its list of conversations, and this one is not in it: the client let the request go. An open
    /// side chat is never in the list, and its sheet's Done lets it go.
    private var notOnTheMac: Bool {
        sideChat == nil && engine.hasLoadedLibrary && data == nil && summary == nil && archivedRow == nil
    }

    /// The names the page is given: a side chat's say so, so that its messages offer Send to the Orchestrator in its sheet
    /// (and nothing in the Archive), and a side chat has no Fork.
    private var pageNames: TranscriptFeed.Names {
        var names = ConversationNames.page(conversationID: conversationID, state: state, engine: engine)
        if isSideChat {
            names.sideChat = TranscriptFeed.SideChatMarks(canSend: sideChat != nil, sent: sentToOrchestrator.sorted())
        }
        return names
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
        if isSideChat {
            // A side chat's question, by its channel alone: refused, it goes back in the field.
            let carried = pictures.takeReady()
            let steered = status.busy && (steer ?? self.steer)
            problem = nil
            Task {
                guard await ask(text, carried.map(\.payload), steered) != nil else { return }
                if let draft = data?.draft, !text.isEmpty { draft.text = draft.text.isEmpty ? text : text + "\n\n" + draft.text }
                pictures.restore(carried)
            }
            return
        }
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
        let sends = sends
        Task { if let why = await sends.stop() { problem = why } }
    }

    private func withdraw(_ submission: Int) {
        let sends = sends
        Task { if let why = await sends.withdraw(submission) { problem = why } }
    }

    private func carryOn() {
        let sends = sends
        Task { if let why = await sends.resume() { problem = why } }
    }

    /// A side chat's question (`ConversationSends.ask`), made as Send is tapped: nil once the Mac took it, else the
    /// sentence that came back, which is shown; the field puts back what was written.
    private func ask(_ text: String, _ attachments: [[String: Any]], _ steer: Bool) async -> String? {
        let sends = sends
        problem = nil
        let why = await sends.ask(text, attachments: attachments, steer: steer)
        if let why { problem = why }
        return why
    }

    /// Send to the Orchestrator on one of the side chat's messages, worked out from its own entries, never the page's.
    private func sendToOrchestrator(_ entry: Int) {
        guard let sideChat, let text = SideChatSend.text(for: entry, in: data?.items ?? []) else { return }
        let session = session
        Task {
            if let why = await SideChatToOrchestrator.send(text, project: sideChat.projectID, in: session) {
                problem = why
            } else {
                sentToOrchestrator.insert(entry)
            }
        }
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
