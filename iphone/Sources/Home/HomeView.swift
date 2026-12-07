
import PiModels
import SwiftUI

/// The projects list, the app's root once a Mac is paired or the demo is on (docs/design/iphone.md, "The projects list,
/// with what needs the person at the top"): the connection bar, Needs you, the Dashboard, the projects with the badges
/// of the Mac's sidebar, chats, and More; search over all of it. Everything in it is read from the session's client;
/// what it changes it asks the Mac's engine for (`HomeActions`), and shows the engine's refusal when there is one.
struct HomeView: View {
    init() {}

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @Environment(\.openRoute) private var openRoute
    @State private var sideChats: SideChatPresentation?
    @State private var actions = HomeActions()
    @State private var acting = HomeActingCommands()
    @State private var messages = HomeMessageSearch()
    @State private var query = ""
    @State private var searchPresented = false
    @State private var renaming: HomeProject?
    @State private var newName = ""
    @State private var allChats = false

    var body: some View {
        ScrollViewReader { proxy in
            List {
                Section {
                    HomeConnectionBar()
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }
                if HomeSearch.showsResults(query, isSearching: searchPresented) {
                    HomeSearchResults(query: query, messages: messages, actions: actions, acting: acting,
                                      newChat: newChat, act: act, openSideChat: openSideChat)
                        .environment(sideChats)
                } else {
                    lists
                }
            }
            #if DEBUG
            .task { await debugLaunch(proxy) }
            #endif
        }
        .task(id: ObjectIdentifier(session)) {
            sideChats = SideChatPresentation.shared(in: session, link: link)
        }
        .modifier(HomeCommandPresentations(acting: acting))
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .navigationTitle("pi²")
        .searchable(text: $query, isPresented: $searchPresented, prompt: Text("Search or run a command"))
        .onChange(of: query) { _, text in
            messages.update(text, in: session)
        }
        .onChange(of: HomeSearch.canReachMac(in: session)) { _, _ in
            messages.update(query, in: session)
        }
        .alert(actions.failure?.title ?? "", isPresented: Binding(
            get: { actions.failure != nil },
            set: { if !$0 { actions.failure = nil } }
        ), presenting: actions.failure) { _ in
            Button("OK", role: .cancel) {}
        } message: { failure in
            Text(failure.message)
        }
        .alert("Rename Project", isPresented: Binding(
            get: { renaming != nil },
            set: { if !$0 { renaming = nil } }
        ), presenting: renaming) { project in
            TextField("Name", text: $newName)
            Button("Rename") {
                let name = newName
                Task { await actions.rename(project, to: name, in: session.engine) }
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    private func openSideChat(_ projectID: String) -> Bool {
        guard let sideChats, let opening = sideChats.opening(for: projectID, in: session, link: link) else { return false }
        searchPresented = false
        query = ""
        sideChats.selectFromSearch(opening, open: openRoute)
        return true
    }

    private func act(_ command: HomeActingCommand) async {
        await acting.run(command, in: session, storage: .paired(link, connection: session.connection),
                         attachedNow: ConversationMenuRequests.attachedNow(link), open: openRoute)
    }

    #if DEBUG
    /// `PI2_HOME` in a debug build's environment (`HomeDebugLaunch`), once the projects are in.
    private func debugLaunch(_ proxy: ScrollViewProxy) async {
        guard HomeDebugLaunch.value != nil else { return }
        if let words = HomeDebugLaunch.search {
            // Search can draw from cached lists before any contact with the Mac, or as the lists come in.
            query = words
            if let id = HomeDebugLaunch.searchSelection {
                // This switch can open a question or picker, but never answer or run a Board write.
                let end = ContinuousClock.now + .seconds(30)
                while !Task.isCancelled, ContinuousClock.now < end {
                    if session.connection == .demo,
                       let row = HomeSearchCommand.sideChats(words, projects: session.engine.projects, presentation: sideChats).first(where: { $0.id == id }),
                       openSideChat(row.projectID) { break }
                    if let row = acting.matching(words, in: session, storage: .paired(link, connection: session.connection)).first(where: { $0.id == id && $0.status?.enabled == true }),
                       case .act(let action) = row.action {
                        switch action {
                        case .stopAll, .dashboardProjects, .fresh:
                            await row.action.run(in: session, using: actions, open: openRoute, newChat: newChat, act: act)
                        case .board: break
                        }
                        break
                    }
                    try? await Task.sleep(for: .milliseconds(100))
                }
            }
            return
        }
        // Once the Mac's own lists are in: the phone draws its store's copy first, while Face ID and the channel are
        // still on their way, and a request sent then would be the store's refusal, not the Mac's answer.
        let end = Date(timeIntervalSinceNow: 30)
        while !HomeDebugLaunch.acts(session.connection) || session.engine.projects.isEmpty || !session.engine.hasLoadedLibrary, Date() < end {
            try? await Task.sleep(for: .milliseconds(100))
        }
        try? await Task.sleep(for: .milliseconds(500))
        if let section = HomeDebugLaunch.scroll {
            // Twice: a lazy list places a section far down by an estimate at first, which the second scroll corrects.
            for _ in 0..<2 {
                try? await Task.sleep(for: .milliseconds(400))
                proxy.scrollTo(section, anchor: .top)
            }
        }
        let projects = HomeLists.projects(session.engine)
        if let name = HomeDebugLaunch.archive, let project = projects.first(where: { $0.name == name }) {
            archive(project)
        }
        if let name = HomeDebugLaunch.stop, let project = projects.first(where: { $0.name == name }) {
            await actions.stopOrchestrator(of: project, in: session.engine)
        }
        if let rename = HomeDebugLaunch.rename, let project = projects.first(where: { $0.name == rename.project }) {
            if let name = rename.name {
                await actions.rename(project, to: name, in: session.engine)
            } else {
                newName = project.name
                renaming = project
            }
        }
        let chats = HomeLists.chats(session.engine.conversations)
        if let title = HomeDebugLaunch.pin, let chat = chats.first(where: { $0.title == title }) {
            await actions.pin(chat, true, in: session.engine)
        }
        if let title = HomeDebugLaunch.unpin, let chat = chats.first(where: { $0.title == title }) {
            await actions.pin(chat, false, in: session.engine)
        }
        if let title = HomeDebugLaunch.archiveChat, let chat = chats.first(where: { $0.title == title }) {
            await actions.archive(chat, in: session.engine)
        }
        if HomeDebugLaunch.newChat {
            await newChat()
        }
    }
    #endif

    // MARK: - The lists

    @ViewBuilder private var lists: some View {
        let engine = session.engine
        let projects = HomeLists.projects(engine)
        let asOf = asOf
        let loaded = loaded
        if !engine.needs.isEmpty {
            Section {
                RouteView(.needs(), placement: .inline)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            } header: {
                header(String(localized: "Needs you · \(engine.needs.count)"), asOf: asOf)
            }
        }
        Section {
            Button { openRoute(.dashboard()) } label: {
                HomeMoreRow(title: "Dashboard", icon: "square.grid.2x2") {
                    if !engine.needs.isEmpty {
                        Text(engine.needs.count == 1 ? "1 needs you" : "\(engine.needs.count) need you").foregroundStyle(.orange)
                    } else if loaded {
                        Text(HomeLists.projectCount(projects.count))
                    }
                }
            }
            .tint(.primary)
        }
        Section {
            if projects.isEmpty {
                waiting(loaded: loaded)
            }
            ForEach(projects) { project in
                Button { openRoute(.project(project.id)) } label: {
                    HomeProjectRow(project: project)
                }
                .tint(.primary)
                .opacity(asOf == nil ? 1 : 0.6)
                .swipeActions(edge: .trailing) {
                    Button { archive(project) } label: { Label("Archive", systemImage: "archivebox") }
                        .tint(.indigo)
                }
                .contextMenu { projectMenu(project) }
                .accessibilityHint("Opens the project's conversation with its orchestrator")
            }
        } header: {
            header(String(localized: "Projects"), asOf: asOf)
        }
        .id("projects")
        chats(asOf: asOf)
        more
    }

    /// Whether the engine has sent its lists yet: until then a count of nothing would be wrong.
    private var loaded: Bool {
        session.engine.hasLoadedLibrary || !session.engine.projects.isEmpty
    }

    /// When what is shown was last heard from the Mac, while it cannot be reached: everything shows as it was then.
    private var asOf: Date? {
        if case .outOfReach(let seen) = session.connection, loaded { return seen ?? .distantPast }
        return nil
    }

    private func header(_ title: String, asOf: Date?) -> some View {
        let seen = asOf.flatMap { $0 == .distantPast ? nil : HomeTime.lastSeen($0) }
        return Text(seen.map { String(localized: "\(title) · as of \($0)") } ?? title)
    }

    /// What the projects' section says while it has none to list.
    @ViewBuilder private func waiting(loaded: Bool) -> some View {
        let mac = session.macName ?? String(localized: "your Mac")
        switch (session.connection, loaded) {
        case (_, true) where HomeLists.archivedProjects(session.engine.projects) > 0:
            Button { openRoute(.archive) } label: {
                Text(HomeLists.noProjects(session.engine.projects)).foregroundStyle(.secondary)
            }
            .accessibilityHint("Opens the Archive")
        case (_, true):
            Text(HomeLists.noProjects(session.engine.projects))
                .foregroundStyle(.secondary)
        case (.notPaired, _):
            Text("No Mac paired.").foregroundStyle(.secondary)
        case (.outOfReach, _):
            Text("Nothing from \(mac) yet. Its projects show here once it can be reached.")
                .foregroundStyle(.secondary)
        default:
            HStack(spacing: 10) {
                ProgressView()
                Text("Loading the projects…").foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
        }
    }

    @ViewBuilder private func projectMenu(_ project: HomeProject) -> some View {
        if project.orchestratorWorking {
            Button("Stop the Orchestrator", systemImage: "stop.circle") {
                Task { await actions.stopOrchestrator(of: project, in: session.engine) }
            }
            Divider()
        }
        Button("Rename…", systemImage: "pencil") {
            newName = project.name
            renaming = project
        }
        Button("Archive", systemImage: "archivebox") { archive(project) }
    }

    private func archive(_ project: HomeProject) {
        Task { await actions.archive(project, in: session.engine) }
    }

    // MARK: Chats

    @ViewBuilder private func chats(asOf: Date?) -> some View {
        let chats = HomeLists.chats(session.engine.conversations)
        let pinned = chats.count(where: \.isPinned)
        let limit = max(HomeLists.chatsShown, pinned)
        let shown = allChats ? chats : Array(chats.prefix(limit))
        Section {
            ForEach(shown) { chat in
                Button { openRoute(.conversation(chat.id)) } label: {
                    HomeChatRow(chat: chat)
                }
                .tint(.primary)
                .opacity(asOf == nil ? 1 : 0.6)
                .swipeActions(edge: .leading) {
                    Button { pin(chat, !chat.isPinned) } label: {
                        Label(chat.isPinned ? "Unpin" : "Pin", systemImage: chat.isPinned ? "pin.slash" : "pin")
                    }
                    .tint(.orange)
                }
                .swipeActions(edge: .trailing) {
                    Button { archive(chat) } label: { Label("Archive", systemImage: "archivebox") }
                        .tint(.indigo)
                }
                .contextMenu {
                    Button(chat.isPinned ? "Unpin" : "Pin", systemImage: chat.isPinned ? "pin.slash" : "pin") { pin(chat, !chat.isPinned) }
                    Button("Archive", systemImage: "archivebox") { archive(chat) }
                }
            }
            if chats.count > limit {
                Button(allChats ? "Show Fewer" : "Show All \(chats.count) Chats") {
                    withAnimation { allChats.toggle() }
                }
            }
            Button {
                Task { await newChat() }
            } label: {
                Label("New Chat", systemImage: "square.and.pencil")
            }
            .disabled(actions.makingChat || session.engine.status != .connected)
        } header: {
            header(String(localized: "Chats"), asOf: asOf)
        }
        .id("chats")
    }

    private func newChat() async {
        if let id = await actions.newChat(in: session.engine) { openRoute(.conversation(id)) }
    }

    private func pin(_ chat: ConversationSummary, _ pinned: Bool) {
        Task { await actions.pin(chat, pinned, in: session.engine) }
    }

    private func archive(_ chat: ConversationSummary) {
        Task { await actions.archive(chat, in: session.engine) }
    }

    // MARK: More

    /// The Mac's places beside the projects (docs/design/iphone.md's drawing, "Further down"), each with what the engine
    /// says of it now. Each opens its screen by its route, pushed onto the navigation stack.
    private var more: some View {
        let engine = session.engine
        let running = engine.backgroundCommands.count
        let archived = HomeLists.archivedCount(engine)
        return Section("More") {
            NavigationLink(value: Route.templates) {
                HomeMoreRow(title: "Templates", icon: "person.2") {
                    if loaded { Text("\(engine.agents.count)").monospacedDigit() }
                }
            }
            NavigationLink(value: Route.schedules) {
                HomeMoreRow(title: "Schedules", icon: "calendar.badge.clock") {
                    if !engine.schedules.isEmpty { Text("\(engine.schedules.count)").monospacedDigit() }
                }
            }
            NavigationLink(value: Route.backgroundCommands()) {
                HomeMoreRow(title: "Background Commands", icon: "terminal") {
                    if running > 0 { Text("\(running) running").foregroundStyle(.tint) }
                }
            }
            NavigationLink(value: Route.usage) {
                HomeMoreRow(title: "Usage and Limits", icon: "chart.bar") {
                    if engine.usage?.overBudget == true { Text("over budget").foregroundStyle(.red) }
                }
            }
            NavigationLink(value: Route.archive) {
                HomeMoreRow(title: "Archive", icon: "archivebox") {
                    if archived > 0 { Text("\(archived)").monospacedDigit() }
                }
            }
            NavigationLink(value: Route.settings) {
                HomeMoreRow(title: "Settings", icon: "gearshape") { EmptyView() }
            }
        }
        .id("more")
    }
}

#Preview("Projects") {
    NavigationStack { HomeView() }
        .environment(AppSession(connection: .connected(.relay)))
}
