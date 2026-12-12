import PiModels
import SwiftUI

#if PI2_DEVELOPMENT
@MainActor
struct LeadPageWakeUps: View {
    let model: AppModel
    let project: TeamsRow
    let team: TeamRow

    @State private var prompt: Prompt?
    @State private var pending: UUID?
    @State private var editor: WakeUpEditor.Selection?

    private var engine: EngineClient { model.engine }
    private var picture: LeadWakePicture.Sample? { LeadWakePicture.sample(team.projectId, in: engine.dataFolder) }

    var body: some View {
        if engine.session.teams?.preview == true {
            let source = picture?.project ?? project
            let rows = LeadWakeWords.rows(in: source, team: team)
            VStack(alignment: .leading, spacing: 8) {
                Text("Wake-ups").sectionLabel().accessibilityAddTraits(.isHeader)
                ForEach(rows) { row in
                    Divider()
                    wake(row)
                }
                // The current Mac decoder can drop check rows whose event omitted their spec.
                // Don't say there are no checks when the event cannot establish that.
                if !rows.contains(where: LeadWakeWords.isCheck) {
                    Text("No check details in this reading.").foregroundStyle(Theme.tx2)
                }
                Button("Add Wake-up…") { editor = .add }.disabled(pending != nil || team.paused != nil)
                Text(verbatim: LeadWakeWords.builtIn(above: above))
                Text(verbatim: LeadWakeWords.cost).foregroundStyle(Theme.tx2)
            }
            .font(.callout)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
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

    private func wake(_ row: WakeUpRow) -> some View {
        let kind = LeadWakeWords.kind(row)
        let author = row.createdBy.kind == "proposal" ? "in an agent's words" : nil
        let every = LeadWakeWords.every(row)
        let standing = LeadWakeWords.standing(row)
        let last = LeadWakeWords.lastLook(row)
        let tell = LeadWakeWords.tell(row)
        let detail = LeadWakeWords.detail(row, folder: team.folderNow, name: { id in
            row.kind == "tool" ? engine.mcpServers.first { $0.id == id }?.name : listName(id)
        }) ?? (LeadWakeWords.isCheck(row) ? "Check details are not available here." : nil)
        let hour = LeadWakeWords.hour(row)
        let pending = LeadWakeWords.pending(row, lead: teamName(team))
        let spoken = [author, row.title, kind, tell, detail, "every \(every)", standing, last, hour, pending]
            .compactMap { $0 }.joined(separator: ", ")
        return VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .top, spacing: 8) {
                wakeSwitch(row, label: [author, row.title].compactMap { $0 }.joined(separator: ", "))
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
            wakeButtons(row)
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

    private func wakeButtons(_ row: WakeUpRow) -> some View {
        let disabled = LeadWakeActions.runHelp(row, paused: pausedName)
        return HStack {
            Button("Run Now") { act(.run(confirmLimit: nil), on: row) }
                .disabled(disabled != nil || pending != nil)
                .help(disabled ?? "Runs this wake-up now.")
            Button("Edit…") { if picture != nil || live(row) != nil { editor = .edit(row) } }
                .disabled(pending != nil || team.paused != nil || !LeadWakeDraft.canEdit(row))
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

/// P1's board fixture still lacks an audience. Read the detailed sample for these rows only,
/// only in a throwaway copy. Live rows stay on the existing `teams` event path (no extra request).
@MainActor
private enum LeadWakePicture {
    struct Sample {
        let project: TeamsRow
        let state: String?
        let wakeID: String?
    }

    private struct Setting: Decodable { let state, wakeID: String? }
    private static var read = false
    private static var event: TeamsEvent?
    private static var setting: Setting?

    static func sample(_ id: String, in folder: URL) -> Sample? {
        guard Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-") == true else { return nil }
        if !read {
            read = true
            let data = (try? Data(contentsOf: folder.appendingPathComponent("lead-page-p10.json"))) ??
                (try? Data(contentsOf: folder.appendingPathComponent("lead-page-p9.json")))
            if let data {
                event = try? TeamWireAudience.mac.decoder().decode(TeamsEvent.self, from: data)
                setting = try? JSONDecoder().decode(Setting.self, from: data)
            }
        }
        return event?.visibleProject(id).map { Sample(project: $0, state: setting?.state, wakeID: setting?.wakeID) }
    }
}
#endif
