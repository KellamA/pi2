import EngineKit
import Observation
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
    @State private var stop = DashboardStopAll()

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
        let repositoryPage = pages.first { $0.id == page && $0.repository != nil }?.id
        let overview = DashboardOverview(pages: pages, stop: stop, watched: watched)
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
            if DashboardProjects.isOffered(in: session) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Projects", systemImage: "square.grid.2x2") { DashboardProjects.choose(in: session, showing: $choosingProjects) }
                        .accessibilityHint("Choose and reorder the projects shown on the Dashboard.")
                }
            }
        }
        .dashboardProjects(isPresented: $choosingProjects, watched: watched)
        .modifier(DashboardStopConfirmation(stop: stop, watched: watched))
        .onAppear { watchWork(repositoryPage) }
        .onChange(of: repositoryPage) { _, id in watchWork(id) }
        .onDisappear { watchWork(nil) }
        #if DEBUG
        .task(id: pages.map(\.id)) {
            guard !pages.isEmpty else { return }
            if DashboardSample.act == "projects" { DashboardProjects.choose(in: session, showing: $choosingProjects) }
            if DashboardSample.act == "stop-all" {
                await HubDebugAct.whenLive(session)
                if !Task.isCancelled { stop.ask(in: session, watched: watched, storage: storage) }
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

}

/// The Dashboard's Stop All, from its button or Home search. Opening the question sends nothing.
@MainActor @Observable
final class DashboardStopAll {
    struct Request {
        let projects: Set<String>
        let channel: any EngineTransport
    }

    private(set) var request: Request?
    private(set) var stopping = false
    var problem: String?

    struct Offer {
        let count: Int
        let live: Bool
        let stopping: Bool
        var shown: Bool { count > 0 || stopping || !live }
        var enabled: Bool { live && !stopping && count > 0 }
    }

    func offer(in session: AppSession, watched: DashboardWatched, storage: DashboardWatched.Storage? = nil) -> Offer {
        let projects = watchedProjects(in: session, watched: watched, storage: storage)
        return Offer(count: DashboardReading.stoppingIDs(session.engine.activity, in: projects).count,
                     live: DashboardActions.channel(in: session) != nil, stopping: stopping)
    }

    func ask(in session: AppSession, watched: DashboardWatched, storage: DashboardWatched.Storage? = nil) {
        guard offer(in: session, watched: watched, storage: storage).enabled, let channel = DashboardActions.channel(in: session) else { return }
        problem = nil
        request = Request(projects: watchedProjects(in: session, watched: watched, storage: storage), channel: channel)
    }

    func cancel() { request = nil }

    func canConfirm(_ request: Request?, in session: AppSession) -> Bool {
        guard let request else { return false }
        return DashboardActions.channel(in: session) === request.channel
    }

    func ids(_ request: Request?, in session: AppSession, watched: DashboardWatched, storage: DashboardWatched.Storage? = nil) -> [Int] {
        guard let request else { return [] }
        let current = watchedProjects(in: session, watched: watched, storage: storage)
        return DashboardReading.stoppingIDs(session.engine.activity, in: request.projects.intersection(current))
    }

    func confirm(_ request: Request, in session: AppSession, watched: DashboardWatched, storage: DashboardWatched.Storage? = nil,
                 attachedNow: (@MainActor () -> Bool)? = nil) async {
        guard canConfirm(request, in: session), !stopping else { return }
        self.request = nil
        let ids = ids(request, in: session, watched: watched, storage: storage)
        guard !ids.isEmpty else { return }
        problem = nil
        stopping = true
        problem = await DashboardActions.stop(ids, in: session, on: request.channel, attachedNow: attachedNow)
        stopping = false
    }

    private func watchedProjects(in session: AppSession, watched: DashboardWatched, storage: DashboardWatched.Storage?) -> Set<String> {
        Set(watched.watched(session.engine.hubListedProjects, in: storage).map(\.id))
    }
}

struct DashboardStopConfirmation: ViewModifier {
    let stop: DashboardStopAll
    let watched: DashboardWatched
    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?

    private var storage: DashboardWatched.Storage? { .paired(link, connection: session.connection) }

    func body(content: Content) -> some View {
        let request = stop.request
        let count = stop.ids(request, in: session, watched: watched, storage: storage).count
        let available = stop.canConfirm(request, in: session)
        content.alert(
            count == 0 ? "Nothing is running now" : count == 1 ? "Stop 1 run?" : "Stop \(count) runs?",
            isPresented: Binding(get: { stop.request != nil }, set: { if !$0 { stop.cancel() } })
        ) {
            if count > 0, let request {
                Button(count == 1 ? "Stop 1 Run" : "Stop \(count) Runs", role: .destructive) {
                    let attachedNow = ConversationMenuRequests.attachedNow(link)
                    Task { await stop.confirm(request, in: session, watched: watched, storage: storage, attachedNow: attachedNow) }
                }
                .disabled(!available)
            }
            Button("Cancel", role: .cancel) { stop.cancel() }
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
