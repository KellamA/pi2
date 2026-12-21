import EngineKit
import PiModels
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import LinkPresentation

/// The controls in a conversation's bar (#1358), as the Mac's hub panels have them: the context meter, whose menu
/// summarises the conversation or starts it afresh (`ContextMeter`), and the Conversation menu (`AgentPanelMenu`), with
/// a sub-chat's Parent, a chat's Web switch, the model and thinking, and Export. On the conversation's own screen, and in
/// a project's hub over the Chat tab. Only these controls, drawn by pi², act: the transcript page never does.
///
/// Every action is bound to the connection its menu was drawn on, and a prompt to the one it was opened on
/// (`ConversationMenuRequests.channel`): sent only while that connection is still the live one, never kept to go later.
struct ConversationBarControls: View {
    let conversationID: Int
    /// In a project's hub, which shows the orchestrator's new conversation by itself after Start Fresh; on its own screen,
    /// the new conversation is opened.
    var inHub = false

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @Environment(\.openRoute) private var openRoute
    @Environment(\.scenePhase) private var scenePhase
    @State private var prompt: Prompt?
    @State private var freshPrompt: ConversationStartFresh.Request?
    @State private var note = ""
    @State private var problem: String?
    /// The transcript exported and shown in the share sheet; the export waited for, which only this screen, still showing
    /// in the same open session, shows (#1358).
    @State private var shared: ConversationExportFile?
    @State private var exporting = ConversationExportHold()
    #if DEBUG
    /// The menus' items drawn in a sheet, for a picture: a menu cannot be opened without a tap (`PI2_CONVERSATION_BAR`).
    @State private var picturingMenus: MenusPicture?

    /// Which of the menus a picture draws: both, or the Conversation menu alone.
    enum MenusPicture: String, Identifiable {
        case both, menu
        var id: String { rawValue }
    }
    #endif

    /// A prompt the bar shows before it acts, as the Mac asks.
    enum Asking: Equatable {
        case summariseWithNote
        case freshContext
    }

    /// A prompt, with the connection it was opened on: its answer is sent on that one or not at all.
    struct Prompt {
        let asking: Asking
        let channel: (any EngineTransport)?
    }

    private func requests(on channel: (any EngineTransport)?) -> ConversationMenuRequests {
        ConversationMenuRequests(session: session, conversationID: conversationID, channel: channel, attachedNow: ConversationMenuRequests.attachedNow(link))
    }

    /// Whether what acts now would reach the Mac, looked at as it acts: for Parent, which opens a conversation and reads
    /// it from the Mac, with no request of its own.
    private var liveNow: Bool {
        ConversationMenuRequests.liveNow(in: session, attachedNow: ConversationMenuRequests.attachedNow(link))
    }

    /// Opens Parent, if the Mac can be reached as it is tapped; says so otherwise.
    private func openParent(_ parent: Int) {
        guard liveNow else {
            problem = ConversationRequests.sentence("Not opened.", ConversationMenuReading.notLive)
            return
        }
        openRoute(.conversation(parent))
    }

    /// Drops the export awaited and takes the share sheet down at once: the session or the pairing ended.
    private func endShare() {
        exporting.drop()
        var instantly = Transaction()
        instantly.disablesAnimations = true
        withTransaction(instantly) { shared = nil }
    }

    /// Whether the session Face ID opened is open: the gate's own question (`presenceGate`), true with no Mac paired.
    private var sessionOpen: Bool { Self.sessionOpen(link) }

    static func sessionOpen(_ link: PhoneLink?) -> Bool {
        guard let link, link.paired else { return true }
        return link.keyring.session.state == .open
    }

    var body: some View {
        let reading = ConversationMenuReading.of(conversationID, in: session)
        // The connection the menus are drawn on: what their items are sent on.
        let channel = ConversationMenuRequests.channel(in: session)
        HStack(spacing: 2) {
            if let meter = reading.meter {
                meterMenu(reading, meter, channel: channel)
            }
            conversationMenu(reading, channel: channel)
        }
        .alert("Summarise earlier messages?", isPresented: asked(.summariseWithNote)) {
            TextField("What should the summary keep? (optional)", text: $note)
            Button("Summarise") {
                let note = note, requests = requests(on: prompt?.channel)
                run { await requests.summarise(note: note) }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Start a fresh context?", isPresented: asked(.freshContext)) {
            TextField("Note to carry over (optional)", text: $note)
            Button("Start Fresh") {
                let note = note, requests = requests(on: prompt?.channel)
                run { await requests.freshContext(note: note) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The model stops seeing earlier messages. They stay in the conversation for you.")
        }
        .modifier(ConversationStartFreshConfirmation(request: $freshPrompt, problem: $problem, openResult: !inHub))
        .alert(ConversationMenuProblem.title(problem), isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(ConversationMenuProblem.message(problem))
        }
        .sheet(item: $shared) { file in
            ConversationShareSheet(file: file) { shared = nil }
                .ignoresSafeArea()
                // Covered whenever pi² is not active, as the root is, so the app switcher's picture shows nothing of the
                // transcript; not taken down for it, since the share sheet's own steps can make pi² inactive (#1358).
                .coveredInAppSwitcher()
                .presentationDetents([.medium, .large])
        }
        .onChange(of: conversationID) {
            prompt = nil
            if freshPrompt != nil {
                freshPrompt = nil
                problem = ConversationStartFresh.changed
            }
            note = ""
            exporting.drop()
            shared = nil
        }
        // The share sheet is the session's: taken down at once as the session ends, and an export still awaited is
        // dropped (#1358).
        .onChange(of: sessionOpen) { _, open in
            if !open { endShare() }
        }
        // And as the pairing ends (revoked, or unpaired): the phone not paired counts as open, which the session ending
        // just before must not turn back into showing a transcript (#1358).
        .onChange(of: link?.paired == true) { wasPaired, paired in
            if wasPaired, !paired { endShare() }
        }
        // An export still awaited is dropped as soon as pi² is not active: what comes after is shown nowhere (#1358).
        .onChange(of: scenePhase) { _, phase in
            exporting.phaseChanged(active: phase == .active)
        }
        .onAppear { exporting.showing = true }
        .onDisappear {
            exporting.showing = false
            exporting.drop()
        }
        #if DEBUG
        .sheet(item: $picturingMenus) { picture in
            ConversationBarMenusPicture(meter: picture == .menu ? nil : reading.meter.map { meterItems(reading, $0, channel: channel) }, menu: conversationItems(reading, channel: channel))
                .environment(session)
        }
        // Once the conversation's state has come: out of reach too, so that the menus can be pictured saying so.
        .task(id: reading.meter != nil) {
            guard reading.meter != nil else { return }
            await ConversationBarDebug.run(debugControls)
        }
        #endif
    }

    // MARK: The context meter

    private func meterMenu(_ reading: ConversationMenuReading, _ meter: ConversationMenuReading.Meter, channel: (any EngineTransport)?) -> some View {
        Menu {
            meterItems(reading, meter, channel: channel)
        } label: {
            ConversationMeterLabel(meter: meter)
        }
        .accessibilityLabel("Context")
        .accessibilityValue(meter.fraction.map { "\(Int(($0 * 100).rounded())) percent full" } ?? "\(meter.label) tokens used")
        .accessibilityHint("Summarise the conversation, or start afresh")
    }

    @ViewBuilder
    private func meterItems(_ reading: ConversationMenuReading, _ meter: ConversationMenuReading.Meter, channel: (any EngineTransport)?) -> some View {
        Section {
            ForEach(meter.lines, id: \.self) { Text($0) }
        }
        Section {
            item("Summarise Earlier Messages", symbol: "arrow.down.right.and.arrow.up.left", refusal: reading.summaryRefusal,
                 otherwise: "The model reads a summary of earlier messages. They stay here for you.") {
                let requests = requests(on: channel)
                run { await requests.summarise() }
            }
            item("Summarise With a Note…", symbol: "text.bubble", refusal: reading.summaryRefusal) {
                ask(.summariseWithNote, on: channel)
            }
            switch reading.fresh {
            case .project:
                if let fresh = ConversationStartFresh(reading) {
                    item("Start Fresh…", symbol: "plus.bubble", refusal: fresh.refusal,
                         otherwise: "A new conversation with the orchestrator. This one is kept, to read.") {
                        freshPrompt = fresh.ask(in: session, on: channel)
                    }
                }
            case .context:
                item("Start Fresh Context…", symbol: "eraser", refusal: reading.freshRefusal) {
                    ask(.freshContext, on: channel)
                }
                item("Fork From Last Answer", symbol: "arrow.triangle.branch", refusal: reading.forkRefusal) {
                    if let entry = reading.lastAnswer { fork(at: entry, on: channel) }
                }
            }
        }
    }

    // MARK: The Conversation menu

    private func conversationMenu(_ reading: ConversationMenuReading, channel: (any EngineTransport)?) -> some View {
        ConversationHandoffMenu(conversationID: conversationID, channel: channel) { conversationItems(reading, channel: channel) } label: {
            Label("Conversation Menu", systemImage: "ellipsis.circle")
                .labelStyle(.iconOnly)
        }
        .accessibilityLabel("Conversation Menu")
        .accessibilityHint(reading.parent != nil ? "Parent, model, thinking and export" : "Model, thinking and export")
    }

    @ViewBuilder
    private func conversationItems(_ reading: ConversationMenuReading, channel: (any EngineTransport)?) -> some View {
        if !reading.live {
            Section { Text(ConversationMenuReading.notLive) }
        }
        if let parent = reading.parent {
            // Opening a conversation reads it from the Mac: out of reach, it waits for the Mac.
            item("Parent", symbol: "arrow.turn.left.up", refusal: reading.live ? nil : ConversationMenuReading.notLive,
                 otherwise: "The conversation that handed this sub-chat its work") {
                openParent(parent)
            }
            .accessibilityLabel("Parent conversation")
        }
        if let web = reading.web {
            Toggle(isOn: Binding(get: { web }, set: { on in
                let requests = requests(on: channel)
                run { await requests.setWeb(on) }
            })) {
                Label("Web", systemImage: web ? "globe" : "network.slash")
                Text(web ? "The assistant can search the web and read pages, from your next message." : "Answers come from what the model already knows.")
            }
            .disabled(!reading.live)
        }
        if let owner = reading.owner {
            modelSection(reading, owner: owner, channel: channel)
        } else if let why = reading.modelUnavailable {
            // The model as it is, where it is not changed from here: a line, not a picker.
            Section {
                Label {
                    Text(reading.modelShown ?? "Model and thinking")
                    Text(why)
                } icon: {
                    Image(systemName: "cpu")
                }
            }
        }
        Menu {
            ForEach(ConversationMenuRequests.ExportFormat.allCases) { format in
                Button(format.menuTitle) { export(format, name: reading.exportName, on: channel) }
            }
        } label: {
            Label("Export", systemImage: "square.and.arrow.up")
            if !reading.live { Text(ConversationMenuReading.notLive) }
        }
        .disabled(!reading.live)
    }

    @ViewBuilder
    private func modelSection(_ reading: ConversationMenuReading, owner: ConversationMenuReading.ModelOwner, channel: (any EngineTransport)?) -> some View {
        let header: String? = if case .agent(_, let name) = owner { "For all of \(name)’s conversations" } else { nil }
        let requests = requests(on: channel)
        Section {
            ConversationModelMenu(reading: reading) { model in
                run { await requests.setModel(model, for: reading) }
            } thinking: { level in
                run { await requests.setThinking(level, for: reading) }
            }
        } header: {
            if let header { Text(header) }
        }
    }

    // MARK: Acting

    /// A menu item that says why it cannot be chosen when it cannot, under its title.
    private func item(_ title: String, symbol: String, refusal: String?, otherwise: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
            if let line = refusal ?? otherwise { Text(line) }
        }
        .disabled(refusal != nil)
    }

    private func ask(_ asking: Asking, on channel: (any EngineTransport)?) {
        note = ""
        prompt = Prompt(asking: asking, channel: channel)
    }

    private func run(_ request: @escaping @MainActor () async -> String?) {
        Task { @MainActor in
            if let why = await request() { problem = why }
        }
    }

    private func export(_ format: ConversationMenuRequests.ExportFormat, name: String, on channel: (any EngineTransport)?) {
        let requests = requests(on: channel)
        let exporting = exporting
        let link = link
        // Told apart by the pairing as the export is asked: the demo and the recording are never paired.
        let ticket = exporting.begin(paired: link?.paired == true)
        Task { @MainActor in
            let answer = await requests.export(format)
            // Shown only by this screen, still showing, in the session that asked, with pi² active: each read as the answer
            // comes, from where it is kept (the session, the app), not as this view was when the export was asked (#1358).
            let shown = exporting.take(ticket, paired: { link?.paired == true }, sessionOpen: { Self.sessionOpen(link) }, active: { UIApplication.shared.applicationState == .active }, showing: exporting.showing)
            guard shown else { return }
            switch answer {
            case .text(let text): shared = ConversationExportFile(text: text, name: name, format: format)
            case .refused(let why): problem = why
            }
        }
    }

    private func fork(at entry: Int, on channel: (any EngineTransport)?) {
        let requests = requests(on: channel)
        Task { @MainActor in
            let forked = await requests.fork(at: entry)
            if let id = forked.conversation {
                openRoute(.conversation(id))
            } else if let why = forked.refusal {
                problem = why
            }
        }
    }

    #if DEBUG
    /// The bar's controls, for `PI2_CONVERSATION_BAR`: each does what its item does, on the connection live as it is done.
    private var debugControls: ConversationBarDebug.Controls {
        let id = conversationID
        let session = session
        let reading = { ConversationMenuReading.of(id, in: session) }
        let attached = ConversationMenuRequests.attachedNow(link)
        let now = { ConversationMenuRequests(session: session, conversationID: id, attachedNow: attached) }
        let channel = { ConversationMenuRequests.channel(in: session) }
        return ConversationBarDebug.Controls(
            menus: { menuOnly in picturingMenus = menuOnly ? .menu : .both },
            summarise: { note in let requests = now(); run { await requests.summarise(note: note) } },
            askSummary: { ask(.summariseWithNote, on: channel()) },
            freshContext: { note in
                if let note { let requests = now(); run { await requests.freshContext(note: note) } } else { ask(.freshContext, on: channel()) }
            },
            fresh: { go, open in
                guard let fresh = ConversationStartFresh(reading()), let request = fresh.ask(in: session, on: channel()) else {
                    return "Start Fresh is unavailable"
                }
                if go {
                    Task {
                        problem = await request.confirm(in: session, attachedNow: attached, openResult: !inHub && open, open: openRoute)
                    }
                } else { freshPrompt = request }
                return nil
            },
            fork: {
                guard let entry = reading().lastAnswer else { return "no finished answer" }
                fork(at: entry, on: channel())
                return nil
            },
            web: { on in
                guard reading().web != nil else { return "not a chat" }
                let requests = now()
                run { await requests.setWeb(on) }
                return nil
            },
            model: { modelID in
                guard let model = session.engine.allModels.first(where: { $0.id == modelID }) else { return "no such model" }
                let requests = now(), current = reading()
                run { await requests.setModel(model.ref, for: current) }
                return nil
            },
            thinking: { level in
                let requests = now(), current = reading()
                run { await requests.setThinking(level, for: current) }
                return nil
            },
            export: { format in export(format, name: reading().exportName, on: channel()) },
            parent: {
                guard let parent = reading().parent else { return "not a sub-chat" }
                openParent(parent)
                return nil
            },
            archive: { let requests = now(); run { await requests.archiveForPicture() } }
        )
    }
    #endif

    private func asked(_ asking: Asking) -> Binding<Bool> {
        Binding(get: { prompt?.asking == asking }, set: { if !$0, prompt?.asking == asking { prompt = nil } })
    }

}

/// The bar's project Start Fresh, also offered by Home without opening a transcript just to ask.
struct ConversationStartFresh: Equatable {
    let project: String
    let conversation: Int
    let orchestrator: String
    let name: String
    let refusal: String?
    let live: Bool

    init?(_ reading: ConversationMenuReading) {
        guard case .project(let project, let name, let conversation, let orchestrator) = reading.fresh else { return nil }
        self.project = project
        self.conversation = conversation
        self.orchestrator = orchestrator
        self.name = name
        refusal = reading.freshRefusal
        live = reading.live
    }

    @MainActor func ask(in session: AppSession, on channel: (any EngineTransport)?) -> Request? {
        guard refusal == nil, let channel, ConversationMenuRequests.channel(in: session) === channel,
              let current = Self(ConversationMenuReading.of(conversation, in: session)), current.refusal == nil,
              current.project == project, current.orchestrator == orchestrator else { return nil }
        return Request(offer: current, channel: channel)
    }

    @MainActor static let changed = ConversationRequests.sentence("Not started afresh.", ConversationMenuRequests.freshChanged)

    struct Request {
        let offer: ConversationStartFresh
        let channel: any EngineTransport

        @MainActor func stands(in session: AppSession) -> Bool {
            ConversationMenuReading.freshStands(project: offer.project, conversation: offer.conversation,
                                                orchestrator: offer.orchestrator, in: session.engine.projects)
        }

        @MainActor func confirm(in session: AppSession, attachedNow: (@MainActor () -> Bool)?, openResult: Bool, open: OpenRoute) async -> String? {
            let requests = ConversationMenuRequests(session: session, conversationID: offer.conversation, channel: channel, attachedNow: attachedNow)
            let fresh = await requests.startFresh(project: offer.project, conversation: offer.conversation, orchestrator: offer.orchestrator)
            // A hub shows the new conversation by itself; Home and the conversation screen open it.
            if openResult, let id = fresh.conversation { open(.conversation(id)) }
            return fresh.refusal
        }
    }
}

struct ConversationStartFreshConfirmation: ViewModifier {
    @Binding var request: ConversationStartFresh.Request?
    @Binding var problem: String?
    let openResult: Bool
    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @Environment(\.openRoute) private var openRoute

    func body(content: Content) -> some View {
        content.alert(request.map { "Start a fresh conversation with \($0.offer.name)?" } ?? "", isPresented: Binding(
            get: { request != nil }, set: { if !$0 { request = nil } }
        ), presenting: request) { request in
            Button("Start Fresh") {
                let attached = ConversationMenuRequests.attachedNow(link)
                Task { problem = await request.confirm(in: session, attachedNow: attached, openResult: openResult, open: openRoute) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text(ConversationMenuReading.freshWords)
        }
        .onChange(of: request?.stands(in: session)) { _, stands in
            if stands == false {
                request = nil
                problem = ConversationStartFresh.changed
            }
        }
    }
}

/// An export waited for (#1358): its answer is shown only if it is still the one waited for, the session that asked is
/// still open, pi² is still active, and the screen that asked still shows, each looked at as the answer comes. Dropped as
/// the session ends, the pairing ends, the screen goes, or pi² stops being active (inactive too), so a transcript that
/// comes after is shown nowhere. An export begun with a Mac paired is shown only while it still is: a phone that is not
/// paired counts as open (the demo, the recording), and the pairing ending must not make it so.
///
/// A reference, kept by the bar, so that what the answer reads is what the bar's handlers last wrote, not a copy of the
/// view as it was when the export was asked.
@MainActor
final class ConversationExportHold {
    private(set) var waiting: UUID?
    /// Whether a Mac was paired as the export awaited was asked.
    private var pairedAtStart = false
    /// The bar that asked is on screen.
    var showing = false

    /// `paired`: a Mac is paired as the export is asked; false in the demo and the recording, which are never paired.
    func begin(paired: Bool) -> UUID {
        let ticket = UUID()
        waiting = ticket
        pairedAtStart = paired
        return ticket
    }

    func drop() {
        waiting = nil
    }

    /// pi²'s scene changed: not active (inactive or in the background), the export waited for is dropped.
    func phaseChanged(active: Bool) {
        if !active { waiting = nil }
    }

    /// Whether the answer to `ticket` may be shown now; it is taken either way. `sessionOpen` and `active` are asked as
    /// the answer comes, not before.
    /// `paired` is asked too, for an export begun paired: the pairing it was asked in must still be there.
    func take(_ ticket: UUID, paired: () -> Bool = { false }, sessionOpen: () -> Bool, active: () -> Bool, showing: Bool) -> Bool {
        defer { if waiting == ticket { waiting = nil } }
        guard waiting == ticket, showing else { return false }
        if pairedAtStart, !paired() { return false }
        return sessionOpen() && active()
    }
}

/// The model and thinking, as items of a menu (the Mac's `AgentModelItems` and `ModelMenu`): the models the Mac offers,
/// by provider, the one in use ticked; and the thinking levels the model has.
struct ConversationModelMenu: View {
    let reading: ConversationMenuReading
    let choose: (ModelRef) -> Void
    let thinking: (String) -> Void

    @Environment(AppSession.self) private var session

    var body: some View {
        Menu {
            ForEach(session.engine.modelGroups, id: \.provider) { group in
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
        } label: {
            Label("Model: \(reading.modelName)", systemImage: "cpu")
            if !reading.live {
                Text(ConversationMenuReading.notLive)
            } else if reading.modelHeld {
                Text(LocalModelGone.phoneMenuNote)
            }
        }
        .disabled(!reading.live)
        if !reading.thinkingLevels.isEmpty {
            Menu {
                Picker("Thinking", selection: Binding(get: { reading.thinkingLevel ?? "" }, set: { thinking($0) })) {
                    ForEach(reading.thinkingLevels, id: \.self) { Text($0.capitalized).tag($0) }
                }
                .pickerStyle(.inline)
            } label: {
                Label(ConversationModelMenu.thinkingTitle(reading), systemImage: "brain")
                if !reading.live { Text(ConversationMenuReading.notLive) }
            }
            .disabled(!reading.live)
        }
    }

    /// "Thinking: High"; with none chosen, an agent's is its default (the Mac's `ThinkingChoices`).
    static func thinkingTitle(_ reading: ConversationMenuReading) -> String {
        if let level = reading.thinkingLevel { return "Thinking: \(level.capitalized)" }
        if case .agent = reading.owner { return "Thinking: Default" }
        return "Thinking"
    }
}

/// The meter in the bar: how full the model's context is, as a gauge and its percent (the Mac's toolbar label).
struct ConversationMeterLabel: View {
    let meter: ConversationMenuReading.Meter

    var body: some View {
        Label(meter.label, systemImage: Self.symbol(meter.fraction))
            .labelStyle(.titleAndIcon)
            .font(.footnote.monospacedDigit())
    }

    /// The gauge's needle nearest how full it is.
    static func symbol(_ fraction: Double?) -> String {
        guard let fraction else { return "gauge.with.dots.needle.bottom.50percent" }
        switch fraction {
        case ..<0.17: return "gauge.with.dots.needle.0percent"
        case ..<0.42: return "gauge.with.dots.needle.33percent"
        case ..<0.59: return "gauge.with.dots.needle.50percent"
        case ..<0.84: return "gauge.with.dots.needle.67percent"
        default: return "gauge.with.dots.needle.100percent"
        }
    }
}

/// A refusal as the bar's alert says it: its first sentence as the title ("Not summarised."), the engine's words under.
enum ConversationMenuProblem {
    static func title(_ problem: String?) -> String {
        guard let problem else { return "" }
        guard let end = problem.range(of: ". ") else { return problem }
        return String(problem[..<end.lowerBound]) + "."
    }

    static func message(_ problem: String?) -> String {
        guard let problem, let end = problem.range(of: ". ") else { return "" }
        return String(problem[end.upperBound...])
    }
}

/// A transcript exported for the share sheet: what the Mac's Export writes to a file, held in memory only. Where it goes
/// is the person's choice in the share sheet; pi² writes nothing of it on the phone.
struct ConversationExportFile: Equatable, Identifiable {
    let id = UUID()
    let text: String
    /// Before its extension.
    let name: String
    let format: ConversationMenuRequests.ExportFormat

    var fileName: String { "\(name).\(format.fileExtension)" }

    var type: UTType { format == .json ? .json : (UTType(filenameExtension: "md", conformingTo: .plainText) ?? .plainText) }

    /// What the share sheet is given: the text, under its file's name and type, made when an app asks for it.
    func itemProvider() -> NSItemProvider {
        let provider = NSItemProvider()
        let data = Data(text.utf8)
        provider.registerDataRepresentation(for: type, visibility: .all) { done in
            done(data, nil)
            return nil
        }
        provider.suggestedName = fileName
        return provider
    }
}

/// The system's share sheet, in a sheet of the bar's own: SwiftUI presents it from the screen that asked, and takes it
/// down when the bar sets its file to nil, as it does when the session ends (#1358).
struct ConversationShareSheet: UIViewControllerRepresentable {
    let file: ConversationExportFile
    let done: () -> Void

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let configuration = UIActivityItemsConfiguration(itemProviders: [file.itemProvider()])
        // The sheet's header names the file, with a document's icon, as it does for a file shared from Files.
        let header = LPLinkMetadata()
        header.title = file.fileName
        let icon = UIImage(systemName: "doc.text", withConfiguration: UIImage.SymbolConfiguration(pointSize: 60))?
            .withTintColor(.systemGray, renderingMode: .alwaysOriginal)
        header.iconProvider = icon.map { NSItemProvider(object: $0) }
        let name = file.fileName
        configuration.metadataProvider = { key in
            switch key {
            case .title: name
            case .linkPresentationMetadata: header
            default: nil
            }
        }
        let sheet = UIActivityViewController(activityItemsConfiguration: configuration)
        sheet.completionWithItemsHandler = { _, _, _, _ in done() }
        return sheet
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

/// Above a conversation begun with Start Fresh, and above the one it followed: the link to the other (docs/projects.md,
/// 6.5), as the Mac draws them above the conversation (`ChatContinue`). Drawn by pi², outside the page.
struct ConversationFreshLinks: View {
    let conversationID: Int

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @Environment(\.openRoute) private var openRoute
    @State private var problem: String?

    var body: some View {
        let engine = session.engine
        let summary = engine.conversations.first { $0.id == conversationID }
        let links = ConversationMenuReading.links(conversationID, summary: summary, conversations: engine.conversations, archived: engine.archived)
        // Opening a conversation reads it from the Mac: out of reach, Open waits for the Mac, and says so.
        let live = ConversationMenuRequests.liveNow(in: session, attachedNow: ConversationMenuRequests.attachedNow(self.link))
        if !links.isEmpty {
            VStack(spacing: 6) {
                ForEach(links) { link in
                    ConversationNote(text: live ? link.text : "\(link.text). \(ConversationMenuReading.notLive)", symbol: link.symbol, tint: Color.secondary) {
                        Button("Open") { open(link.id) }
                            .buttonStyle(.bordered)
                            .disabled(!live)
                            .accessibilityLabel("Open: \(link.text)")
                            .accessibilityHint(live ? link.hint : ConversationMenuReading.notLive)
                    }
                }
            }
            .padding(.vertical, 6)
            .background(.bar)
            .alert("Not opened.", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(problem ?? "")
            }
        }
    }

    /// Opens the other conversation, if the Mac can be reached as Open is tapped, not only as it was drawn (#1358).
    private func open(_ id: Int) {
        guard ConversationMenuRequests.liveNow(in: session, attachedNow: ConversationMenuRequests.attachedNow(self.link)) else {
            problem = ConversationMenuReading.notLive
            return
        }
        openRoute(.conversation(id))
    }
}
