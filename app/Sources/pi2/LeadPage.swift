import PiModels
import SwiftUI

@MainActor
struct LeadPage: View {
    #if PI2_DEVELOPMENT
    let model: AppModel
    let project: TeamsRow
    let team: TeamRow

    private var engine: EngineClient { model.engine }
    private var route: LeadPageRoute { LeadPageRoute(projectID: team.projectId, teamID: team.id) }

    // Board navigation is window-local and never restored from preferences.
    private static let selections = NSMapTable<AppModel, LeadPageSelection>.weakToStrongObjects()

    private static func selection(_ model: AppModel) -> LeadPageSelection {
        if let state = selections.object(forKey: model) { return state }
        let state = LeadPageSelection()
        selections.setObject(state, forKey: model)
        return state
    }
    #endif

    static func open(model: AppModel, projectID: String, teamID: String) -> Bool {
        #if PI2_DEVELOPMENT
        let route = LeadPageRoute(projectID: projectID, teamID: teamID)
        guard let project = model.engine.visibleTeams(in: projectID),
              case .page = route.destination(preview: true, in: project),
              model.engine.project(projectID) != nil else { return false }
        selection(model).open(route, model: model)
        model.showProject(projectID, tab: .teams)
        return true
        #else
        return false
        #endif
    }

    static func selected(model: AppModel, project: TeamsRow) -> LeadPage? {
        #if PI2_DEVELOPMENT
        guard let id = model.shownProject, model.engine.session.teams?.preview == true else { return nil }
        let state = selection(model)
        state.mountFixture(model: model, projectID: id)
        guard let route = state.route, route.projectID == id,
              case .page(let team) = route.destination(preview: true, in: project) else { return nil }
        return LeadPage(model: model, project: project, team: team)
        #else
        return nil
        #endif
    }

    /// Piece 28 takes this on the board, which also exists when the last team has gone.
    static func takeRemovalNotice(model: AppModel, projectID: String) -> String? {
        #if PI2_DEVELOPMENT
        guard model.engine.session.teams?.preview == true, let state = selections.object(forKey: model),
              state.removal?.projectID == projectID else { return nil }
        defer { state.removal = nil }
        return state.removal?.words
        #else
        return nil
        #endif
    }

    var body: some View {
        #if PI2_DEVELOPMENT
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                let watcher = team.watcher != nil
                header
                jobSection
                if !watcher { teamSection }
                LeadPageWakeUps(model: model, project: project, team: team, isSelected: { Self.selection(model).route == route })
                LeadPageSchedules(model: model, project: project, team: team, isSelected: { Self.selection(model).route == route })
                LeadPageConversation(model: model, team: team, isSelected: { Self.selection(model).route == route })
                if watcher { LeadPageOutside(model: model, project: project, team: team, section: .outside) }
                LeadPageWithoutAsking(model: model, project: project, team: team)
                if !watcher { TeamRulesNotes.summary(model: model, project: project, team: team) }
                LeadPageOutside(model: model, project: project, team: team, section: .today)
                if watcher {
                    TeamRulesNotes.summary(model: model, project: project, team: team)
                    teamSection
                }
                TeamLoops.notices(model: model, project: project, team: team)
                TeamsReportsToYou.section(engine: engine, project: project, team: team)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Theme.window)
        .id(route.teamID)
        #else
        EmptyView()
        #endif
    }

    #if PI2_DEVELOPMENT
    private var header: some View {
        let lead = engine.agent(team.lead)
        let facts = LeadPageHeader(team: team, in: project, lead: lead,
                                  modelName: { ref in engine.models.first { $0.ref == ref }?.name },
                                  agentName: { engine.agent($0)?.name }, projectName: { engine.project($0)?.name })
        let canOpen = route.conversation(preview: true, in: project) != nil
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("\(engine.project(route.projectID)?.name ?? route.projectID) › Teams ›")
                Spacer()
                Button("‹ Teams") { Self.selection(model).back(route) }
                    .help("Back to Teams")
            }
            .font(.callout)
            .foregroundStyle(Theme.tx2)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    ProjectMark(name: facts.name, color: lead?.color, size: 26).accessibilityHidden(true)
                    Text(facts.name).font(.title2.bold())
                }
                Text(facts.level)
                if let above = facts.reportsTo { Text("Reports to \(above)") }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(facts.spoken)
            .accessibilityAddTraits(.isHeader)
            if let name = lead?.name, name != facts.name { Text("Lead: \(name)").font(.callout) }
            if !facts.marks.isEmpty {
                HStack { ForEach(facts.marks, id: \.self) { Tag($0, .neutral) } }
            }
            if let name = facts.model { Text(name).foregroundStyle(Theme.tx2) }
            if let origin = facts.origin {
                let author = origin.agentWords ? Text(verbatim: origin.name).italic() : Text(verbatim: origin.name)
                let date = origin.date.formatted(date: .abbreviated, time: .omitted)
                Text("\(origin.prefix) \(author) on \(date)").font(.callout).foregroundStyle(Theme.tx2)
            }
            HStack {
                Button("Open Conversation") {
                    guard Self.selection(model).route == route, model.shownProject == route.projectID,
                          let live = engine.visibleTeams(in: route.projectID),
                          let conversation = route.conversation(preview: true, in: live) else { return }
                    model.openAgent(conversation, in: route.projectID)
                }
                .disabled(!canOpen)
                TeamLifecycle.leadControls(model: model, project: project, team: team)
                Group(subviews: menuItems) { items in
                    if !items.isEmpty {
                        Menu { items } label: { Text("⋯") }
                            .accessibilityLabel("More Actions")
                    }
                }
            }
        }
    }

    private var jobSection: some View {
        let lead = engine.agent(team.lead)
        let job = LeadTeamFacts.job(team: team, lead: lead)
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Its job").font(.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                if let lead, job != nil {
                    Button("Edit…") {
                        guard Self.selection(model).route == route, model.shownProject == route.projectID,
                              model.hubs.tab(route.projectID) == .teams else { return }
                        LeadTeamFacts.edit(preview: engine.session.teams?.preview == true, route: route,
                                           in: engine.visibleTeams(in: route.projectID), agent: { engine.agent($0) },
                                           open: model.showAgentPage(_:in:))
                    }
                    .help("The instructions of the agent \(lead.name)")
                }
            }
            Text(verbatim: job.map { $0.isEmpty ? "No instructions yet." : $0 } ?? "The lead’s instructions are not available.")
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var teamSection: some View {
        let lines = LeadTeamFacts.lines(team: team, project: project, name: { engine.agent($0)?.name },
                                        folderName: engine.folderName)
        return VStack(alignment: .leading, spacing: 6) {
            Text("Its team").font(.headline).accessibilityAddTraits(.isHeader)
            ForEach(lines.indices, id: \.self) { i in
                let line = lines[i]
                line.parts.reduce(Text(verbatim: "")) { text, part in
                    let words = Text(verbatim: part.text)
                    switch part {
                    case .plain: return Text("\(text)\(words)")
                    case .agentName: return Text("\(text)\(words.italic())")
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel(line.spoken)
            }
            LeadPageEditing.controls(model: model, project: project, team: team)
        }
    }

    @ViewBuilder private var menuItems: some View {
        TeamRemoval.controls(model: model, project: project, team: team)
        if route.canReverse(in: project) { TeamJoin.makeProjectAgain(model: model, project: project, team: team) }
    }
    #endif
}

#if PI2_DEVELOPMENT
@MainActor @Observable
private final class LeadPageSelection {
    private(set) var route: LeadPageRoute?
    var removal: (projectID: String, words: String)?
    @ObservationIgnored private var revision = 0
    @ObservationIgnored private var fixtureRead = false

    func open(_ route: LeadPageRoute, model: AppModel) {
        self.route = route
        removal = nil
        revision += 1
        watch(route, model: model, revision: revision)
    }

    func back(_ route: LeadPageRoute) {
        self.route = route.back(from: self.route)
    }

    // Keep watching an open selection even if its board was folded or another tab was shown.
    private func watch(_ route: LeadPageRoute, model: AppModel, revision: Int) {
        let engine = model.engine
        let landing = withObservationTracking {
            let event = engine.session.teams
            let visible = engine.visibleTeams(in: route.projectID)
            // visibleTeams hides the last tombstone. Read it only to give the board its removal notice.
            let last = event?.projects[route.projectID].flatMap { $0.activeTeams.isEmpty ? $0 : nil }
            return route.destination(preview: event?.preview == true, in: visible ?? last)
        } onChange: { [weak self, weak model] in
            Task { @MainActor in
                guard let self, let model, self.revision == revision, self.route == route else { return }
                self.watch(route, model: model, revision: revision)
            }
        }
        switch landing {
        case .page: break
        case .now:
            back(route)
            removal = nil
            if model.hubs.tab(route.projectID) == .teams { model.hubs.setTab(.now, for: route.projectID) }
        case .teams(let words):
            back(route)
            removal = words.map { (route.projectID, $0) }
        }
    }

    private struct Fixture: Decodable {
        let teamID: String
        let back: Bool?
    }

    func mountFixture(model: AppModel, projectID: String) {
        guard !fixtureRead, Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-") == true else { return }
        fixtureRead = true
        let url = model.engine.dataFolder.appendingPathComponent("lead-page-p1.json")
        guard let data = try? Data(contentsOf: url), let fixture = try? JSONDecoder().decode(Fixture.self, from: data) else { return }
        Task { @MainActor [weak model] in
            guard let model, self.route == nil, model.shownProject == projectID, model.hubs.tab(projectID) == .teams,
                  LeadPage.open(model: model, projectID: projectID, teamID: fixture.teamID) else { return }
            if fixture.back == true { self.back(LeadPageRoute(projectID: projectID, teamID: fixture.teamID)) }
        }
    }
}
#endif
