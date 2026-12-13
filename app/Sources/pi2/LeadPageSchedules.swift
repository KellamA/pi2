import PiModels
import SwiftUI

#if PI2_DEVELOPMENT
@MainActor
struct LeadPageSchedules: View {
    let model: AppModel
    let project: TeamsRow
    let team: TeamRow
    let isSelected: () -> Bool

    @State private var editing: Schedule?
    @State private var prompt: Prompt?
    @State private var pending: UUID?

    private var engine: EngineClient { model.engine }
    private var route: LeadPageRoute { LeadPageRoute(projectID: team.projectId, teamID: team.id) }
    private var picture: LeadSchedulePicture? { LeadSchedulePicture.sample(in: engine.dataFolder) }

    var body: some View {
        if engine.session.teams?.preview == true {
            let rows = LeadScheduleRows.forLead(team.lead, schedules: picture?.schedules ?? engine.schedules, runsAs: engine.runsAs)
            if !rows.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(rows) { row in
                        Divider()
                        schedule(row)
                    }
                }
                .font(.callout)
                .frame(maxWidth: .infinity, alignment: .leading)
                .sheet(item: $editing) { original in
                    ScheduleSheet(engine: engine, original: original, agents: engine.agents.filter {
                        $0.projectId == route.projectID && $0.removedAt == nil
                    })
                    .disabled(picture != nil || current(original.id) == nil)
                }
                .alert(prompt?.title ?? "", isPresented: Binding(get: { prompt != nil }, set: { if !$0 { prompt = nil } }),
                       presenting: prompt) { prompt in
                    switch prompt {
                    case .limit(let row, let target, let limit):
                        Button("Start Anyway") { run(row, target: target, confirmLimit: limit.id) }
                            .disabled(picture == nil && request(row, target: target, confirmLimit: limit.id) == nil)
                        Button("Leave It", role: .cancel) {}
                    case .refusal:
                        Button("OK", role: .cancel) {}
                    }
                } message: { prompt in
                    Text(verbatim: prompt.message)
                }
                .onAppear { if let picture { showPicture(picture, rows: rows) } }
                .onChange(of: editing.map { current($0.id) != nil }) { _, live in
                    if live == false, picture == nil { editing = nil }
                }
                .onDisappear { editing = nil; prompt = nil; pending = nil }
            }
        }
    }

    private func schedule(_ row: Schedule) -> some View {
        let author = row.createdBy.flatMap { engine.agent($0.agentId)?.name }
        let agentWords = row.createdBy != nil
        let outside = row.createdBy.map { creator in
            project.activeTeams.contains { $0.lead == creator.agentId && $0.watcher != nil }
        } ?? false
        let attribution = agentWords ? "in \(author ?? "an agent")'s words" : nil
        let disabled = LeadScheduleRows.runHelp(row, paused: pausedName(team))
        return VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(verbatim: row.title).italic(agentWords).fontWeight(.semibold)
                    .accessibilityLabel(Text(verbatim: [outside ? "from outside" : nil, attribution, row.title].compactMap { $0 }.joined(separator: ", ")))
                Tag("schedule", .neutral)
            }
            if outside { Text("outside text").foregroundStyle(Theme.tx2) }
            // Settings' detail replaces the times with the hold and says "off" with no next time.
            if row.holdReason != nil || (row.enabled && row.nextRunAt == nil) {
                Text(verbatim: row.repeat.summary).foregroundStyle(Theme.tx2)
            }
            if row.enabled && row.nextRunAt == nil && row.holdReason == nil {
                Text("Next run is not available.").foregroundStyle(Theme.tx2)
            } else {
                Text(verbatim: ScheduleWords.detail(row, engine)).foregroundStyle(Theme.tx2)
            }
            Text(verbatim: row.prompt).italic(agentWords)
                .accessibilityLabel(Text(verbatim: [outside ? "from outside" : nil, attribution ?? "in your words", row.prompt]
                    .compactMap { $0 }.joined(separator: ", ")))
                .fixedSize(horizontal: false, vertical: true)
                .help(ScheduleWords.origin(row, engine))
            HStack {
                Button("Run Now") { run(row, target: team, confirmLimit: nil) }
                    .disabled(disabled != nil || engine.status != .connected || pending != nil)
                    .help(disabled ?? "Runs this schedule now.")
                Button("Edit…") { editing = current(row.id)?.1 }
                    .help("Opens this schedule in the schedule editor.")
            }
        }
        .accessibilityElement(children: .contain)
    }

    private func pausedName(_ row: TeamRow) -> String? {
        row.paused.map { _ in TeamWords.name(of: row, leadName: engine.agent(row.lead)?.name) }
    }

    private func current(_ id: String) -> (TeamRow, Schedule)? {
        // Neither a picture nor a selection left behind in another tab can act on the engine.
        guard picture == nil, isSelected(), model.shownProject == route.projectID,
              model.hubs.tab(route.projectID) == .teams,
              let event = engine.session.teams,
              case .page(let live) = route.destination(preview: event.preview, in: event.visibleProject(route.projectID)),
              live.lead == team.lead,
              let original = LeadScheduleRows.originalForEdit(id, in: engine.schedules),
              engine.runsAs(original) == live.lead else { return nil }
        return (live, original)
    }

    private func request(_ shown: Schedule, target: TeamRow, confirmLimit: String?) -> (method: String, params: [String: Any])? {
        guard engine.status == .connected, let (live, original) = current(shown.id), original == shown,
              live.id == target.id, live.lead == target.lead, live.conversation == target.conversation else { return nil }
        return LeadScheduleRows.run(original, paused: pausedName(live), confirmLimit: confirmLimit)
    }

    private func run(_ row: Schedule, target: TeamRow, confirmLimit: String?) {
        guard pending == nil else { return }
        let ticket = UUID()
        pending = ticket
        Task {
            defer { if pending == ticket { pending = nil } }
            guard pending == ticket, let request = request(row, target: target, confirmLimit: confirmLimit) else { return }
            do {
                try await engine.call(request.method, request.params)
            } catch {
                guard pending == ticket, self.request(row, target: target, confirmLimit: confirmLimit) != nil else { return }
                if let limit = LeadWakeActions.Intent.run(confirmLimit: confirmLimit).limit(after: error) {
                    prompt = .limit(row, target, limit)
                } else {
                    prompt = .refusal(error.localizedDescription)
                }
            }
        }
    }

    private enum Prompt {
        case limit(Schedule, TeamRow, WorkLimit), refusal(String)

        // P10's limit prompt is private to its view. Use the same words for this run.
        var title: String {
            switch self {
            case .limit(_, _, let limit): "Past the project's \(limit.name)"
            case .refusal: "Could not run the schedule"
            }
        }

        var message: String {
            switch self {
            case .limit(let row, _, let limit):
                "Running “\(row.title)” goes past it: \(limit.reason). Work already running carries on. Start it anyway?"
            case .refusal(let message): message
            }
        }
    }

    private func showPicture(_ sample: LeadSchedulePicture, rows: [Schedule]) {
        guard let id = sample.scheduleID, let row = LeadScheduleRows.originalForEdit(id, in: rows) else { return }
        switch sample.state {
        case "edit": editing = row
        case "limit":
            prompt = WorkLimit(.object(["id": .string("fixture"), "limit": .string("dailySpend"),
                                        "reason": .string("The project has spent $5 today")])).map { .limit(row, team, $0) }
        case "refusal": prompt = .refusal("This schedule is running now.")
        default: break
        }
    }
}

/// A replay for pictures only. Never sent to the engine or used to authorise Run Now or Save.
@MainActor
private struct LeadSchedulePicture: Decodable {
    let schedules: [Schedule]
    let state: String?
    let scheduleID: String?

    private static var read = false
    private static var cached: Self?

    static func sample(in folder: URL) -> Self? {
        guard Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-") == true else { return nil }
        if !read {
            read = true
            if let data = try? Data(contentsOf: folder.appendingPathComponent("lead-page-p11.json")) {
                cached = try? JSONDecoder().decode(Self.self, from: data)
            }
        }
        return cached
    }
}
#endif
