import PiModels
import SwiftUI

#if PI2_DEVELOPMENT
@MainActor
struct LeadPageWakeUps: View {
    let model: AppModel
    let project: TeamsRow
    let team: TeamRow
    let isSelected: () -> Bool

    @State private var prompt: Prompt?
    @State private var pending: UUID?
    @State private var generation = UUID()
    @State private var reading: LeadWakeDetailRead?
    @State private var details: [WakeUpRow] = []
    @State private var editor: WakeUpEditor.Selection?

    private var engine: EngineClient { model.engine }
    private var route: LeadPageRoute { LeadPageRoute(projectID: team.projectId, teamID: team.id) }
    private var picture: LeadWakePicture.Sample? { LeadWakePicture.sample(team.projectId, in: engine.dataFolder) }
    private var currentDetails: [WakeUpRow] { reading?.accepts(input) == true ? details : [] }

    var body: some View {
        if engine.session.teams?.preview == true {
            let source = picture?.project ?? project
            let rows = LeadWakeWords.rows(in: source, team: team)
            let detailed = currentDetails
            // Older Mac decoders drop spec-free checks. A list-only row is for reading, not acting.
            let listOnly = detailed.filter { row in !rows.contains { $0.id == row.id } }
            let displayed = rows + listOnly
            VStack(alignment: .leading, spacing: 8) {
                Text("Wake-ups").sectionLabel().accessibilityAddTraits(.isHeader)
                ForEach(displayed) { row in
                    let detail = matchingDetail(for: row, in: detailed)
                    Divider()
                    wake(row, details: detail, actionable: !listOnly.contains { $0.id == row.id })
                }
                if !displayed.contains(where: LeadWakeWords.isCheck) {
                    Text("No check details in this reading.").foregroundStyle(Theme.tx2)
                }
                LeadPageSchedules(model: model, project: project, team: team, isSelected: isSelected)
                Button("Add Wake-up…") { editor = .add }.disabled(pending != nil || team.paused != nil)
                Text(verbatim: LeadWakeWords.builtIn(above: above))
                Text(verbatim: LeadWakeWords.cost).foregroundStyle(Theme.tx2)
            }
            .font(.callout)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .task(id: generation) { [generation] in await refresh(generation) }
            .onDisappear {
                generation = UUID()
                reading = nil
                details = []
            }
            .alert(prompt?.title ?? "", isPresented: Binding(get: { prompt != nil }, set: { if !$0 { prompt = nil } }),
                   presenting: prompt) { prompt in
                switch prompt {
                case .delete(let row, _):
                    Button("Delete", role: .destructive) { act(.delete(confirmed: true), on: row) }
                    Button("Cancel", role: .cancel) {}
                case .limit(let row, let limit):
                    Button("Start Anyway") { act(.run(confirmLimit: limit.id), on: row) }
                    Button("Leave It", role: .cancel) {}
                case .refusal:
                    Button("OK", role: .cancel) {}
                }
            } message: { prompt in
                Text(verbatim: prompt.message)
            }
            .sheet(item: WakeUpEditor.presentation($editor, model: model, team: team, rows: rows)) { selection in
                WakeUpEditor(model: model, project: project, team: team, original: selection.original)
            }
            .onAppear { if let picture { prompt = picturePrompt(picture, rows: rows) } }
            .onDisappear { prompt = nil; pending = nil }
        }
    }

    private var input: LeadWakeDetailRead.Input? {
        let event = engine.session.teams
        guard event?.preview == true, engine.session.status == .connected,
              let transport = engine.session.transport else { return nil }
        return LeadWakeDetailRead.Input(route: route, event: picture?.event ?? event,
                                       connection: ObjectIdentifier(transport), selected: isSelected() &&
                                       model.shownProject == route.projectID && model.hubs.tab(route.projectID) == .teams)
    }

    private func refresh(_ generation: UUID) async {
        guard generation == self.generation, !Task.isCancelled else { return }
        let reading = LeadWakeDetailRead(watching: { input }) {
            if self.generation == generation { self.generation = UUID() }
        }
        self.reading = reading
        details = []
        guard let target = reading.input else { return }
        let reply: JSONValue?
        if let picture { reply = picture.reply }
        else { reply = try? await engine.call(LeadWakeDetailRead.method, LeadWakeDetailRead.params) }
        guard let reply, !Task.isCancelled, generation == self.generation, reading.accepts(input) else { return }
        details = LeadWakeDetailRead.decode(reply, for: target.route)
    }

    private func matchingDetail(for row: WakeUpRow, in detailed: [WakeUpRow]) -> WakeUpRow? {
        detailed.first { $0.id == row.id && $0.kind == row.kind && $0.revision == row.revision &&
            $0.updatedAt == row.updatedAt && $0.on == row.on }
    }

    private func wake(_ row: WakeUpRow, details: WakeUpRow?, actionable: Bool) -> some View {
        let kind = LeadWakeWords.kind(row)
        let author = row.createdBy.kind == "proposal" ? "in an agent's words" : nil
        let every = LeadWakeWords.every(row)
        let standing = LeadWakeWords.standing(row, details: details)
        let last = LeadWakeWords.lastLook(row, details: details)
        let tell = LeadWakeWords.tell(row)
        let detail = LeadWakeWords.detail(details ?? row, folder: team.folderNow, name: { id in
            row.kind == "tool" ? engine.mcpServers.first { $0.id == id }?.name : listName(id)
        }) ?? (LeadWakeWords.isCheck(row) ? "Check details are not available here." : nil)
        let hour = LeadWakeWords.hour(row)
        let pending = LeadWakeWords.pending(row, lead: teamName(team))
        let spoken = [author, row.title, kind, tell, detail, "every \(every)", standing, last, hour, pending]
            .compactMap { $0 }.joined(separator: ", ")
        return VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .top, spacing: 8) {
                wakeSwitch(row, label: [author, row.title].compactMap { $0 }.joined(separator: ", "))
                    .disabled(!actionable)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(verbatim: row.title).italic(author != nil).fontWeight(.semibold)
                        Tag(kind, .neutral)
                    }
                    if let author { Text(verbatim: author).foregroundStyle(Theme.tx2) }
                    if let tell { Text(verbatim: tell) }
                    if let detail { Text(verbatim: detail).foregroundStyle(Theme.tx2) }
                    Text("Every \(every)")
                    Text(verbatim: standing)
                    if let last { Text(verbatim: last) }
                    Text(verbatim: hour).foregroundStyle(Theme.tx2)
                    if let pending { Text(verbatim: pending).foregroundStyle(Theme.tx2) }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: spoken))
            }
            wakeButtons(row, detail: details).disabled(!actionable)
        }
        .accessibilityElement(children: .contain)
    }

    private var pausedName: String? { team.paused == nil ? nil : teamName(team) }
    private var shortSave: Bool { picture?.state != "old" }

    private func wakeSwitch(_ row: WakeUpRow, label: String) -> some View {
        let needsEditor = LeadWakeActions.needsToolEditor(row, shortSave: shortSave)
        let canTurnOn = LeadWakeActions.Intent.toggle(true).request(for: row, paused: pausedName, shortSave: shortSave) != nil
        return Toggle(isOn: Binding(get: { row.on }, set: { act(.toggle($0), on: row) })) { Text(verbatim: label) }
            .labelsHidden().toggleStyle(.switch).controlSize(.small)
            .accessibilityLabel(Text(verbatim: label))
            .disabled(pending != nil || (!row.on && !canTurnOn))
            .help(needsEditor ? "Enter the arguments again: pi² shows a check's arguments only on its card." :
                    row.on ? "Turn off" : pausedName.map { "\($0) is paused: resume it first." } ?? "Turn on")
    }

    private func wakeButtons(_ row: WakeUpRow, detail: WakeUpRow?) -> some View {
        let disabled = LeadWakeActions.runHelp(row, paused: pausedName)
        return HStack {
            Button("Run Now") { act(.run(confirmLimit: nil), on: row) }
                .disabled(disabled != nil || pending != nil)
                .help(disabled ?? "Runs this wake-up now.")
            Button("Edit…") {
                guard let current = picture != nil ? row : live(row)?.1 else { return }
                let original = matchingDetail(for: current, in: currentDetails) ?? current
                if LeadWakeDraft.canEdit(original) { editor = .edit(original) }
            }
            .disabled(pending != nil || team.paused != nil || !LeadWakeDraft.canEdit(detail ?? row))
            Button("Delete…") {
                guard picture != nil || live(row) != nil else { return }
                prompt = .delete(row, teamName(team))
            }
            .help("Deletes this wake-up.")
            .disabled(pending != nil)
        }
    }

    private func live(_ row: WakeUpRow) -> (TeamRow, WakeUpRow)? {
        let route = LeadPageRoute(projectID: team.projectId, teamID: team.id)
        let event = engine.session.teams
        guard model.shownProject == route.projectID, model.hubs.tab(route.projectID) == .teams,
              let project = event?.visibleProject(route.projectID),
              case .page(let lead) = route.destination(preview: event?.preview == true, in: project),
              let current = LeadWakeWords.rows(in: project, team: lead).first(where: { $0.id == row.id }),
              current.revision == row.revision else { return nil }
        return (lead, current)
    }

    private func act(_ intent: LeadWakeActions.Intent, on row: WakeUpRow) {
        guard picture == nil, pending == nil else { return }
        let ticket = UUID()
        pending = ticket
        Task {
            defer { if pending == ticket { pending = nil } }
            guard pending == ticket, let (lead, current) = live(row),
                  let request = intent.request(for: current, paused: lead.paused.map { _ in teamName(lead) }) else { return }
            do {
                // The reply does not change the switch or allowance; the committed teams event does.
                try await engine.call(request.method, request.params)
            } catch {
                guard pending == ticket, live(row) != nil else { return }
                if let limit = intent.limit(after: error) { prompt = .limit(row, limit) }
                else { prompt = .refusal(intent.refusal, error.localizedDescription) }
            }
        }
    }

    private enum Prompt {
        case delete(WakeUpRow, String), limit(WakeUpRow, WorkLimit), refusal(String, String)

        var title: String {
            switch self {
            case .delete(let row, _): "Delete “\(row.title)”?"
            case .limit(_, let limit): "Past the project's \(limit.name)"
            case .refusal(let title, _): title
            }
        }

        var message: String {
            switch self {
            case .delete(_, let name): "It stops, and what it found and has not given to \(name) is let go."
            case .limit(let row, let limit):
                "Running “\(row.title)” goes past it: \(limit.reason). Work already running carries on. Start it anyway?"
            case .refusal(_, let message): message
            }
        }
    }

    private func picturePrompt(_ sample: LeadWakePicture.Sample, rows: [WakeUpRow]) -> Prompt? {
        guard let row = rows.first(where: { $0.id == sample.wakeID }) else { return nil }
        switch sample.state {
        case "delete": return .delete(row, teamName(team))
        case "limit":
            return WorkLimit(.object(["id": .string("fixture"), "limit": .string("dailySpend"),
                                      "reason": .string("The project has spent $5 today")])).map { .limit(row, $0) }
        case "refusal": return .refusal(LeadWakeActions.Intent.run(confirmLimit: nil).refusal, "This wake-up is running now.")
        default: return nil
        }
    }

    private var above: String? {
        if team.above == team.projectId { return TeamWords.orchestrator }
        return LeadPageRoute.resolve(team.above, in: project).map(teamName)
    }

    private func teamName(_ row: TeamRow) -> String {
        TeamWords.name(of: row, leadName: engine.agent(row.lead)?.name)
    }

    private func listName(_ id: String) -> String? {
        if id.hasPrefix("gh:") { return String(id.dropFirst(3)) }
        if id == "pi2:\(team.projectId)" { return "Project list" }
        guard let owner = project.activeTeams.first(where: { $0.ownedListId == id || "pi2:\($0.id)" == id }) else { return nil }
        return owner.id == team.id ? "Kept by pi²" : "\(teamName(owner)) · kept by pi²"
    }
}

/// P1's board fixture still lacks an audience. Read this sample for these rows only,
/// only in a throwaway copy. A sample never sends a list request or changes a wake-up.
@MainActor
private enum LeadWakePicture {
    struct Sample {
        let project: TeamsRow
        let event: TeamsEvent
        let state: String?
        let wakeID: String?
        let reply: JSONValue?
    }

    private struct Setting: Decodable { let state, wakeID: String? }
    private struct DetailFixture: Decodable { let summary: TeamsEvent; let reply: JSONValue? }
    private static var read = false
    private static var event: TeamsEvent?
    private static var setting: Setting?
    private static var reply: JSONValue?

    static func sample(_ id: String, in folder: URL) -> Sample? {
        guard Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-") == true else { return nil }
        if !read {
            read = true
            if let data = try? Data(contentsOf: folder.appendingPathComponent("lead-page-p12.json")),
               let fixture = try? TeamWireAudience.mac.decoder().decode(DetailFixture.self, from: data) {
                event = fixture.summary
                reply = fixture.reply
            } else if let data = (try? Data(contentsOf: folder.appendingPathComponent("lead-page-p10.json"))) ??
                (try? Data(contentsOf: folder.appendingPathComponent("lead-page-p9.json"))) {
                event = try? TeamWireAudience.mac.decoder().decode(TeamsEvent.self, from: data)
                setting = try? JSONDecoder().decode(Setting.self, from: data)
            }
        }
        guard let event, let project = event.visibleProject(id) else { return nil }
        return Sample(project: project, event: event, state: setting?.state, wakeID: setting?.wakeID, reply: reply)
    }
}
#endif
