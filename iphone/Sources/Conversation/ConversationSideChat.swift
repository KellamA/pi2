import EngineKit
import PiModels
import SwiftUI

// A project's side chat in the conversation's view (docs/projects.md 6.7, "On a paired phone"; #1364): its menu, the
// model and Thinking menus above its field, the line for a model no longer offered, its introduction, the line once it is
// put away, a failed summary's Try Again… and Dismiss and a provider's wait's Carry on with…, and Send to the Orchestrator
// on its messages. The sheet (`Hub/SideChatSheet.swift`) draws the bar, Done and Stop, places `SideChatMenu` in it, and
// draws `ConversationView(conversationID:sideChat:)` under it.
//
// Everything the side chat sends goes by `SideChatRequests` alone, on the connection it was made on as the control was
// tapped or the prompt opened: never by `ConversationRequests`, the Outbox or a retry. A refusal is said in the words that
// came back, and what was written stays in the field.

/// What the side chat's sheet tells the conversation's view. With it, the view knows that it shows a side chat before the
/// side chat's first state comes, as the sheet knows the id from `sideChat.open` before then.
struct ConversationSideChat {
    /// The project whose side chat it is: Send to the Orchestrator goes to its conversation with the orchestrator.
    let projectID: String
    /// The session's one reader of what the Mac takes from this iPhone (the hub's): the controls follow its live number.
    let capability: SideChatCapability
    /// New Side Chat, on the line of a side chat put away elsewhere: the sheet asks `sideChat.open` again.
    var newSideChat: @MainActor () -> Void = {}
    /// The Mac took Put Away: the sheet closes.
    var putAway: @MainActor () -> Void = {}
}

/// What a side chat's controls offer now, read from the Mac's live number (`SideChatCapability`), the side chat's state
/// and its readings. The menu's Summarise items and Start Fresh Context…, and the banners' Try Again…, Dismiss and Carry
/// on with…, are shown only while the connection's own number is 2 or more; the field, Stop, the model and Thinking menus
/// and Put Away act only while it is 1 or more. Out of reach the kept copy is read only, and says why.
struct SideChatControls: Equatable {
    enum Action: Equatable {
        case summarise, summariseWithNote, freshContext, putAway
    }

    struct Item: Equatable, Identifiable {
        let action: Action
        /// Why it cannot be chosen now, under its title.
        var refusal: String?
        var enabled = true
        var id: Action { action }
    }

    /// The field, Stop, Continue, take-back, the model and Thinking menus and Put Away act now.
    var available = false
    /// Said while they cannot: the Mac out of reach.
    var line: String?
    var items: [Item] = []
    /// Put away: the field gives way to the put-away line, and nothing is asked.
    var putAway = false
    /// New Side Chat on the put-away line: nil while the project is archived or away from the sheet, else whether it acts.
    var newSideChat: Bool?
    /// A failed summary's Try Again…: nil when not offered, else whether it acts (not while an answer is being written).
    var tryAgain: Bool?
    /// A failed summary's Dismiss, by the failure's id.
    var dismiss: Int?
    /// Carry on with…, for the wait that began then.
    var carryOnSince: Double?

    static let unreachable = SideChatRequests.notOnItsConnection
    static let summarising = "Earlier messages are being summarised now."

    /// For the sheet: what the Mac takes now on this connection, as `capability` reads it.
    static func make(
        availability: SideChatCapability.Availability, reading: SideChatReading, state: ConversationState?, projectArchived: Bool
    ) -> SideChatControls {
        var controls = SideChatControls()
        controls.putAway = reading.putAway
        switch availability {
        case .keptCopyOnly, .unavailable: controls.line = unreachable
        case .live: break
        }
        let live = availability.canOpen
        if reading.putAway {
            controls.newSideChat = projectArchived ? nil : live
            return controls
        }
        controls.available = live
        if availability.hasExtendedMenu {
            let summary = state?.compacting == true ? summarising : nil
            controls.items = [
                Item(action: .summarise, refusal: summary, enabled: summary == nil),
                Item(action: .summariseWithNote, refusal: summary, enabled: summary == nil),
                Item(action: .freshContext),
            ]
            if state?.compactionError != nil, state?.compacting != true {
                controls.tryAgain = state?.busy != true
                controls.dismiss = state?.compactionErrorId
            }
            if let wait = state?.limitWait, !reading.carryOnGroups.isEmpty {
                controls.carryOnSince = wait.since
            }
        }
        controls.items.append(Item(action: .putAway, refusal: controls.line, enabled: live))
        return controls
    }

    /// A side chat read away from its sheet, in the Archive: put away, read only, nothing to ask from there.
    static let readOnly = SideChatControls(putAway: true)
}

/// The side chat's menu, the Mac's Conversation menu for a side chat (docs/projects.md 6.7): Summarise Earlier Messages,
/// Summarise With a Note…, Start Fresh Context… and Put Away. The sheet places it in its bar.
struct SideChatMenu: View {
    let conversationID: Int
    let sideChat: ConversationSideChat

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @State private var prompt: Prompt?
    @State private var note = ""
    @State private var problem: String?

    /// A prompt, with the requests made as it opened: its answer goes on that connection or not at all.
    struct Prompt {
        let action: SideChatControls.Action
        let requests: SideChatRequests
    }

    static func title(_ action: SideChatControls.Action) -> String {
        switch action {
        case .summarise: "Summarise Earlier Messages"
        case .summariseWithNote: "Summarise With a Note…"
        case .freshContext: "Start Fresh Context…"
        case .putAway: "Put Away"
        }
    }

    private static func symbol(_ action: SideChatControls.Action) -> String {
        switch action {
        case .summarise: "arrow.down.right.and.arrow.up.left"
        case .summariseWithNote: "text.bubble"
        case .freshContext: "eraser"
        case .putAway: "archivebox"
        }
    }

    /// The Mac's help for each, under its title while it can be chosen.
    private static func help(_ action: SideChatControls.Action) -> String? {
        switch action {
        case .summarise: "The model reads a summary of earlier messages. They stay here for you."
        case .summariseWithNote: nil
        case .freshContext: "The model stops seeing earlier messages. They stay in the conversation for you."
        case .putAway: "It is put away in the Archive, where it can be read."
        }
    }

    var body: some View {
        let controls = ConversationSideChatScreen.controls(conversationID, sideChat: sideChat, in: session)
        Menu {
            items(controls)
        } label: {
            Label("Side Chat Menu", systemImage: "ellipsis.circle")
                .labelStyle(.iconOnly)
        }
        .accessibilityLabel("Side Chat Menu")
        .accessibilityHint("Summarise, start a fresh context, or put the side chat away")
        .alert("Summarise earlier messages?", isPresented: asked(.summariseWithNote)) {
            TextField("What should the summary keep? (optional)", text: $note)
            Button("Summarise") {
                let note = note, requests = prompt?.requests, id = conversationID
                run { await requests?.compact(id, instructions: note) }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Start a fresh context?", isPresented: asked(.freshContext)) {
            TextField("Note to carry over (optional)", text: $note)
            Button("Start Fresh") {
                let note = note, requests = prompt?.requests, id = conversationID
                run { await requests?.reset(id, note: note) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The model stops seeing earlier messages. They stay in the conversation for you.")
        }
        .alert(ConversationMenuProblem.title(problem), isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(ConversationMenuProblem.message(problem))
        }
        .onChange(of: conversationID) {
            prompt = nil
            note = ""
        }
    }

    /// The menu's items, as `controls` offers them.
    @ViewBuilder
    func items(_ controls: SideChatControls) -> some View {
        if controls.putAway {
            Text(SideChatReading.putAwayWords)
        }
        ForEach(controls.items) { item in
            Button(role: item.action == .putAway ? .destructive : nil) {
                choose(item.action)
            } label: {
                Label(Self.title(item.action), systemImage: Self.symbol(item.action))
                if let line = item.refusal ?? Self.help(item.action) { Text(line) }
            }
            .disabled(!item.enabled)
        }
    }

    private func choose(_ action: SideChatControls.Action) {
        // Made as it is tapped: what it sends goes on this connection, or nowhere.
        let requests = SideChatRequests(session: session, link: link)
        let id = conversationID
        switch action {
        case .summarise:
            run { await requests.compact(id) }
        case .summariseWithNote, .freshContext:
            note = ""
            prompt = Prompt(action: action, requests: requests)
        case .putAway:
            let done = sideChat.putAway
            Task { @MainActor in
                if let why = await requests.archive(id) { problem = why } else { done() }
            }
        }
    }

    private func run(_ request: @escaping @MainActor () async -> String?) {
        Task { @MainActor in
            if let why = await request() { problem = why }
        }
    }

    private func asked(_ action: SideChatControls.Action) -> Binding<Bool> {
        Binding(get: { prompt?.action == action }, set: { if !$0, prompt?.action == action { prompt = nil } })
    }
}

/// What the conversation's view reads for a side chat, from the session.
@MainActor
enum ConversationSideChatScreen {
    static func reading(_ id: Int, in session: AppSession) -> SideChatReading {
        let engine = session.engine
        return SideChatReading(id: id, state: engine.open[id]?.state, archived: engine.archived, models: engine.allModels)
    }

    /// In the sheet, what the Mac takes now; away from it (the Archive), read only.
    static func controls(_ id: Int, sideChat: ConversationSideChat?, in session: AppSession) -> SideChatControls {
        guard let sideChat else { return .readOnly }
        let project = session.engine.projects.first { $0.id == sideChat.projectID }
        return SideChatControls.make(
            availability: sideChat.capability.availability, reading: reading(id, in: session), state: session.engine.open[id]?.state,
            projectArchived: project == nil || project?.archivedAt != nil || project?.deletedAt != nil
        )
    }

    /// What goes in a side chat's question as it is sent, checked here as the engine and the phone's other senders check
    /// it, so that a refusal leaves everything in the field: nil when it can go.
    static func refusal(text: String, attachments: [[String: Any]]) -> String? {
        if let tooLong = TypedTextLimit.refusal(text) { return tooLong }
        if attachments.count > ShareLimits.attachments { return ConversationFileSelection.countRefusal }
        let size = (try? JSONSerialization.data(withJSONObject: ["text": text, "attachments": attachments]))?.count ?? .max
        return size > ShareLimits.messageBytes ? ConversationFileMessage.tooLarge : nil
    }
}

/// Where the screen's send, Stop, Continue and take-back go: a side chat's by its channel alone (`SideChatRequests`),
/// made as the control is tapped; any other conversation's as the Mac sends them (`ConversationRequests`), which may keep
/// a message or a Stop in the Outbox while the Mac is out of reach. A side chat's never may (docs/projects.md 6.7).
@MainActor
enum ConversationSends {
    case ordinary(ConversationRequests)
    case sideChat(SideChatRequests, id: Int)

    static func of(_ id: Int, sideChat: Bool, session: AppSession, link: PhoneLink?) -> ConversationSends {
        sideChat ? .sideChat(SideChatRequests(session: session, link: link), id: id)
            : .ordinary(ConversationRequests(engine: session.engine, conversationID: id))
    }

    /// For a test, or a side chat whose link is not the environment's.
    static func of(_ id: Int, sideChat: Bool, session: AppSession, attachedNow: @escaping @MainActor () -> Bool) -> ConversationSends {
        sideChat ? .sideChat(SideChatRequests(session: session, attachedNow: attachedNow), id: id)
            : .ordinary(ConversationRequests(engine: session.engine, conversationID: id))
    }

    /// A side chat's question: nil once the Mac took it, else the sentence that came back. A follow-up unless `steer`.
    /// An ordinary conversation's message goes by `ConversationRequests.send`, which this does not stand in for.
    func ask(_ text: String, attachments: [[String: Any]], steer: Bool) async -> String? {
        switch self {
        case .ordinary:
            return "Not sent."
        case .sideChat(let requests, let id):
            if let why = ConversationSideChatScreen.refusal(text: text, attachments: attachments) { return why }
            return await requests.submit(text, attachments: attachments, to: id, steer: steer)
        }
    }

    func stop() async -> String? {
        switch self {
        case .ordinary(let requests): await requests.stop()
        case .sideChat(let requests, let id): await requests.abort(id)
        }
    }

    func withdraw(_ submission: Int) async -> String? {
        switch self {
        case .ordinary(let requests): await requests.withdraw(submission)
        case .sideChat(let requests, _): await requests.withdraw(submissionId: submission)
        }
    }

    func resume() async -> String? {
        switch self {
        case .ordinary(let requests): await requests.carryOn()
        case .sideChat(let requests, let id): await requests.resume(id)
        }
    }
}

/// Send to the Orchestrator, on one of the side chat's messages (docs/projects.md 6.7): the message to the project's
/// current conversation with the orchestrator, as the hub's message field would send it (steering while it answers, with
/// Start Fresh first when there is none). It is the orchestrator's message, not the side chat's, so it goes by the
/// ordinary sender and may wait in the Outbox as the hub's messages do.
@MainActor
enum SideChatToOrchestrator {
    /// Nil once sent, else what to say.
    static func send(_ text: String, project projectID: String, in session: AppSession) async -> String? {
        let engine = session.engine
        guard let project = engine.projects.first(where: { $0.id == projectID }) else {
            return "Not sent to the orchestrator: the project is not on your Mac now."
        }
        if project.archivedAt != nil { return "Not sent to the orchestrator: this project is archived. Restore it first." }
        var target = project.conversation
        if target == nil {
            do {
                target = try await engine.call("projects.startFresh", ["id": projectID])["conversation"]?.intValue
            } catch {
                return "Not sent to the orchestrator: \(error.localizedDescription)"
            }
        }
        guard let target else { return "Not sent to the orchestrator: the project has no conversation with it yet." }
        let busy = engine.conversations.first { $0.id == target }?.busy == true || engine.open[target]?.state?.busy == true
        switch await ConversationRequests(engine: engine, conversationID: target).send(text, pictures: [], steer: busy) {
        case .sent: return nil
        case .refused(let why), .unconfirmed(let why): return why
        }
    }
}

// MARK: - What the view draws

/// What an empty side chat shows in place of its transcript, in the Mac's words (`SideChatIntro`).
struct SideChatIntro: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(.title2)
                    .foregroundStyle(Color.pi2Accent)
                    .accessibilityHidden(true)
                Text("Ask about the project")
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
                Text("What an agent is waiting on, why a check failed, what a report said. Before each question the side chat is told how the project stands and what the orchestrator has said and done since.")
                    .foregroundStyle(.secondary)
                Text("It reads the project’s files, work list, sub-chats, reports and transcripts, and changes nothing. The orchestrator is not told what you ask here; to give it something, use Send to the Orchestrator on a message.")
                    .foregroundStyle(.tertiary)
            }
            .font(.subheadline)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 420, alignment: .leading)
            .padding(24)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
    }
}

/// The model chosen for the side chat that is not offered now, and what it answers on instead, under the bar.
struct SideChatGoneLine: View {
    let text: String

    var body: some View {
        Label {
            Text(text)
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
        }
        .font(.footnote)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.10))
    }
}

/// The model the next question runs on, and its thinking level, above the field (the Mac's beside it): "For this
/// project's side chats, from the next question", the Mac's line on where the model comes from, the phone's models by
/// provider with the one in use ticked, and where providers are signed in.
struct SideChatModelMenus: View {
    let reading: SideChatReading
    let enabled: Bool
    let choose: (ModelRef) -> Void
    let thinking: (String) -> Void

    static let header = "For this project’s side chats, from the next question"
    /// The Mac's line, less its first sentence, which the header says.
    static func origin(_ help: String) -> String {
        let first = "The model for this project’s side chats, from the next question."
        guard help.hasPrefix(first) else { return help }
        return help.dropFirst(first.count).trimmingCharacters(in: .whitespaces)
    }

    var body: some View {
        HStack(spacing: 14) {
            Menu {
                modelItems
            } label: {
                Label(reading.modelLabel, systemImage: "cpu")
                    .lineLimit(1)
            }
            .accessibilityHint(reading.modelHelp)
            if let label = reading.thinkingLabel {
                Menu {
                    Picker("Thinking", selection: Binding(get: { reading.thinkingLevel ?? "" }, set: { thinking($0) })) {
                        ForEach(reading.thinkingLevels, id: \.self) { Text($0.capitalized).tag($0) }
                    }
                    .pickerStyle(.inline)
                } label: {
                    Label(label, systemImage: "brain")
                        .lineLimit(1)
                }
                .accessibilityHint("How much the model reasons before answering")
            }
            Spacer(minLength: 0)
        }
        .font(.footnote)
        .tint(.secondary)
        .disabled(!enabled)
        .padding(.horizontal, 18)
    }

    /// The model menu's items.
    @ViewBuilder
    var modelItems: some View {
        Section {
            let origin = Self.origin(reading.modelHelp)
            if !origin.isEmpty { Text(origin) }
        } header: {
            Text(Self.header)
        }
        ForEach(reading.modelGroups, id: \.provider) { group in
            Section(group.name) {
                ForEach(group.models, id: \.ref) { model in
                    Button {
                        choose(model.ref)
                    } label: {
                        if model.ref == reading.selectedModel {
                            Label(model.listName, systemImage: "checkmark")
                        } else {
                            Text(model.listName)
                        }
                    }
                }
            }
        }
        Section {
            Text(SideChatReading.providersHelp)
        }
    }
}

/// Everything under a side chat's transcript: what went wrong with the last request, its banners with their actions,
/// how the last run ended, its queued questions, then the model menus and the field, or the line once it is put away.
struct SideChatFooter: View {
    let conversationID: Int
    let status: ConversationStatus
    let draft: MessageField?
    let pictures: ConversationPictures
    @Binding var steer: Bool
    @Binding var problem: String?
    /// The sheet's; nil for a side chat read in the Archive.
    let sideChat: ConversationSideChat?
    let reading: SideChatReading
    let controls: SideChatControls
    /// A question, by `ConversationSends.ask`: nil once the Mac took it.
    let ask: @MainActor (_ text: String, _ attachments: [[String: Any]], _ steer: Bool) async -> String?
    let stop: () -> Void
    let withdraw: (Int) -> Void
    let resume: () -> Void

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @State private var summaryPrompt: SideChatRequests?
    @State private var summaryNote = ""
    @State private var notesHeight: CGFloat = 0
    @ScaledMetric(relativeTo: .body) private var notesLimit: CGFloat = 200

    /// Made as a control is tapped: what it sends goes on this connection, or nowhere.
    private var requests: SideChatRequests { SideChatRequests(session: session, link: link) }

    private var arrival: String? {
        guard status.busy, !controls.putAway else { return nil }
        return steer ? status.arrivalSteered : status.arrivalQueued
    }

    private var hasNotes: Bool {
        problem != nil || !status.banners.isEmpty || status.failure != nil || arrival != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if hasNotes {
                ScrollView {
                    notes
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { notesHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(notesHeight, min(notesLimit, 260)))
            }
            if !status.chips.isEmpty, !controls.putAway {
                ConversationChips(chips: status.chips, withdraw: withdraw)
                    .disabled(!controls.available)
            }
            if controls.putAway {
                putAwayLine
            } else if let draft {
                SideChatModelMenus(reading: reading, enabled: controls.available, choose: { model in
                    let requests = requests, id = conversationID
                    run { await requests.configure(id, model: model) }
                }, thinking: { level in
                    let requests = requests, id = conversationID
                    run { await requests.configure(id, thinking: .level(level)) }
                })
                ConversationComposer(
                    draft: draft, pictures: pictures, status: status, steer: $steer, answerNotice: nil,
                    connected: controls.available, send: {}, stop: stop,
                    sideChat: ConversationComposer.SideChat(available: controls.available, line: controls.line, ask: ask)
                )
            }
        }
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(.bar)
        .alert("Summarise earlier messages?", isPresented: Binding(get: { summaryPrompt != nil }, set: { if !$0 { summaryPrompt = nil } })) {
            TextField("What should the summary keep? (optional)", text: $summaryNote)
            Button("Summarise") {
                let note = summaryNote, requests = summaryPrompt, id = conversationID
                run { await requests?.compact(id, instructions: note) }
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    private var notes: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let problem {
                ConversationNote(text: problem, symbol: "exclamationmark.circle.fill", tint: .red, besideOnly: true) {
                    Button("Dismiss", systemImage: "xmark") { self.problem = nil }
                        .labelStyle(.iconOnly)
                        .frame(minWidth: 30, minHeight: 30)
                        .contentShape(.rect)
                }
            }
            ForEach(status.banners) { banner in
                ConversationNote(text: banner.text, symbol: banner.symbol, tint: banner.tone == .accent ? Color.pi2Accent : .orange) {
                    bannerActions(banner)
                }
            }
            if let failure = status.failure {
                ConversationNote(text: failure.message, symbol: failure.stopped ? "stop.circle" : "exclamationmark.triangle.fill", tint: failure.stopped ? .secondary : .red) {
                    if failure.canContinue, !controls.putAway {
                        Button("Continue", systemImage: "play.fill", action: resume)
                            .buttonStyle(.bordered)
                            .disabled(!controls.available)
                            .accessibilityHint("Resumes the run from where it stopped, without a new message.")
                    }
                }
            }
            if let arrival {
                Text(arrival)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 16)
            }
        }
    }

    /// A failed summary's Try Again… and Dismiss, and a provider's wait's Carry on with…, as the Mac's banners have them.
    @ViewBuilder
    private func bannerActions(_ banner: ConversationStatus.Banner) -> some View {
        if banner.id == "compaction-error", controls.tryAgain != nil || controls.dismiss != nil {
            HStack(spacing: 8) {
                if let enabled = controls.tryAgain {
                    Button("Try Again…") {
                        summaryNote = ""
                        summaryPrompt = requests
                    }
                    .disabled(!enabled || !controls.available)
                }
                if let errorID = controls.dismiss {
                    Button("Dismiss") {
                        let requests = requests, id = conversationID
                        run { await requests.dismissCompactionError(id, errorId: errorID) }
                    }
                    .disabled(!controls.available)
                }
            }
            .buttonStyle(.bordered)
        } else if banner.id == "limit", let since = controls.carryOnSince {
            Menu("Carry on with…") {
                ForEach(reading.carryOnGroups, id: \.provider) { group in
                    Section(group.name) {
                        ForEach(group.models, id: \.ref) { model in
                            Button(model.listName) {
                                let requests = requests, id = conversationID
                                run { await requests.carryOn(id, model: model.ref, since: since) }
                            }
                        }
                    }
                }
            }
            .buttonStyle(.bordered)
            .disabled(!controls.available)
            .accessibilityHint("Continue this run with a different model")
        }
    }

    /// Put away: in the sheet, the line with New Side Chat (none while the project is archived); in the Archive, the
    /// Mac's line for reading one there.
    private var putAwayLine: some View {
        let text = sideChat == nil
            ? "This side chat was put away. You can read it; to ask again, open a side chat from the project’s hub."
            : SideChatReading.putAwayWords
        return ConversationNote(text: text, symbol: "archivebox", tint: .secondary) {
            if let sideChat, let enabled = controls.newSideChat {
                Button("New Side Chat") { sideChat.newSideChat() }
                    .buttonStyle(.borderedProminent)
                    .tint(Color.pi2Accent)
                    .disabled(!enabled)
            }
        }
    }

    private func run(_ request: @escaping @MainActor () async -> String?) {
        Task { @MainActor in
            if let why = await request() { problem = why }
        }
    }
}
