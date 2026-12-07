import EngineKit
import PiModels
import SwiftUI

/// The Dashboard on a phone: a page for each watched project, swiped sideways (docs/design/iphone.md, "The Dashboard on
/// a phone"). A strip along the top names the pages, with a mark on any that needs the person or has agents working;
/// each page shows what needs the person, who is working, what finished today and the orchestrator's last words; the
/// field at the foot messages the orchestrator of the page shown. The Mac's columns, one per page.
struct DashboardView: View {
    /// The project whose page it opens on, as `ProjectRow.id`; nil for the first.
    let projectID: String?

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @State private var watched = DashboardWatched.shared
    /// The page shown, by project id.
    @State private var page: String?
    @State private var choosingProjects = false
    @State private var watchingWork: String?
    @State private var stopRequest: StopRequest?
    @State private var stopping = false
    @State private var stopProblem: String?

    private struct StopRequest {
        let projects: Set<String>
        let channel: any EngineTransport
    }

    init(projectID: String? = nil) {
        self.projectID = projectID
    }

    private var storage: DashboardWatched.Storage? {
        .paired(link, connection: session.connection)
    }

    var body: some View {
        let engine = session.engine
        let listed = engine.hubListedProjects
        let pages = watched.watched(listed, in: storage)
        let confirmation = stopRequest
        let repositoryPage = pages.first { $0.id == page && $0.repository != nil }?.id
        let overview = DashboardOverview(pages: pages, askToStop: { askToStop(pages) }, stopping: stopping, problem: stopProblem)
        return Group {
            if pages.isEmpty {
                if listed.isEmpty && (engine.status != .connected || !engine.hasLoadedLibrary) {
                    ProgressView("Waiting for your Mac…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    List {
                        overview
                        Section { DashboardEmpty(anyListed: !listed.isEmpty) }
                    }
                    .listStyle(.insetGrouped)
                }
            } else {
                TabView(selection: $page) {
                    ForEach(pages) { project in
                        DashboardPage(project: project, overview: overview)
                            .tag(Optional(project.id))
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
                .safeAreaInset(edge: .top, spacing: 0) {
                    DashboardStrip(pages: pages, page: $page)
                }
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if let project = pages.first(where: { $0.id == page }) {
                        DashboardField(project: project)
                            .id(project.id)
                    }
                }
            }
        }
        .navigationTitle("Dashboard")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !listed.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Projects", systemImage: "square.grid.2x2") { choosingProjects = true }
                        .accessibilityHint("Choose and reorder the projects shown on the Dashboard.")
                }
            }
        }
        .sheet(isPresented: $choosingProjects) { DashboardProjects(watched: watched) }
        .modifier(DashboardStopConfirmation(requested: confirmation != nil, count: stopIDs(confirmation, in: pages).count,
                                            available: canConfirm(confirmation), cancel: { stopRequest = nil },
                                            confirm: { if let confirmation { confirmStop(confirmation) } }))
        .onAppear { watchWork(repositoryPage) }
        .onChange(of: repositoryPage) { _, id in watchWork(id) }
        .onDisappear { watchWork(nil) }
        #if DEBUG
        .task(id: pages.map(\.id)) {
            guard !pages.isEmpty else { return }
            if DashboardSample.act == "projects" { choosingProjects = true }
            if DashboardSample.act == "stop-all" {
                await HubDebugAct.whenLive(session)
                if !Task.isCancelled { askToStop(pages) }
            }
        }
        #endif
        // Opened at the project asked for once it is known; a page that goes (unticked, archived) gives way to the first.
        .onChange(of: pages.map(\.id), initial: true) { _, ids in
            if page == nil || !ids.contains(page ?? "") {
                page = DashboardWatched.opening(page == nil ? projectID : nil, in: pages)
            }
        }
    }

    /// `projects.watch` can follow only one project’s tabs per connection. Follow the page the person is looking at.
    private func watchWork(_ id: String?) {
        guard id != watchingWork else { return }
        if let old = watchingWork { WorkWatch.hides(old, engine: session.engine) }
        if let id { WorkWatch.shows(id, engine: session.engine) }
        watchingWork = id
    }

    private func askToStop(_ pages: [ProjectRow]) {
        guard !stopping, let channel = DashboardActions.channel(in: session) else { return }
        let request = StopRequest(projects: Set(pages.map(\.id)), channel: channel)
        guard !stopIDs(request, in: pages).isEmpty else { return }
        stopProblem = nil
        stopRequest = request
    }

    private func canConfirm(_ request: StopRequest?) -> Bool {
        guard let request else { return false }
        return DashboardActions.channel(in: session) === request.channel
    }

    private func stopIDs(_ request: StopRequest?, in pages: [ProjectRow]) -> [Int] {
        guard let request else { return [] }
        return DashboardReading.stoppingIDs(session.engine.activity, in: request.projects.intersection(pages.map(\.id)))
    }

    private func confirmStop(_ request: StopRequest) {
        guard canConfirm(request), !stopping else { return }
        let ids = stopIDs(request, in: watched.watched(session.engine.hubListedProjects, in: storage))
        stopRequest = nil
        guard !ids.isEmpty else { return }
        stopProblem = nil
        stopping = true
        Task {
            stopProblem = await DashboardActions.stop(ids, in: session, on: request.channel,
                                                      attachedNow: ConversationMenuRequests.attachedNow(link))
            stopping = false
        }
    }
}

private struct DashboardStopConfirmation: ViewModifier {
    let requested: Bool
    let count: Int
    let available: Bool
    let cancel: () -> Void
    let confirm: () -> Void

    func body(content: Content) -> some View {
        content.alert(
            count == 0 ? "Nothing is running now" : count == 1 ? "Stop 1 run?" : "Stop \(count) runs?",
            isPresented: Binding(get: { requested }, set: { if !$0 { cancel() } })
        ) {
            if count > 0 {
                Button(count == 1 ? "Stop 1 Run" : "Stop \(count) Runs", role: .destructive, action: confirm)
                    .disabled(!available)
            }
            Button("Cancel", role: .cancel, action: cancel)
        } message: {
            if !available {
                Text("The connection changed. Reopen Stop All once your Mac is connected.")
            } else if count > 0 {
                Text("Every agent at work in the projects on the Dashboard stops where it is, sub-chats included, and so do the commands they are running. Each conversation stays as it is and can be continued.")
            }
        }
    }
}

/// With no project, how one is made; with every project unticked, how to tick one.
private struct DashboardEmpty: View {
    let anyListed: Bool

    var body: some View {
        if anyListed {
            ContentUnavailableView(
                "Nothing watched", systemImage: "square.grid.2x2",
                description: Text("Choose the projects to show here with Projects, above.")
            )
        } else {
            ContentUnavailableView(
                "No projects yet", systemImage: "square.grid.2x2",
                description: Text("A project made on your Mac, from a folder, shows here with a page of its own.")
            )
        }
    }
}
