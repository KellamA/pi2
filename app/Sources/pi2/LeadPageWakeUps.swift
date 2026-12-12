import PiModels
import SwiftUI

#if PI2_DEVELOPMENT
@MainActor
struct LeadPageWakeUps: View {
    let model: AppModel
    let project: TeamsRow
    let team: TeamRow

    private var engine: EngineClient { model.engine }

    var body: some View {
        if engine.session.teams?.preview == true {
            let source = LeadWakePicture.project(team.projectId, in: engine.dataFolder) ?? project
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
                Text(verbatim: LeadWakeWords.builtIn(above: above))
                Text(verbatim: LeadWakeWords.cost).foregroundStyle(Theme.tx2)
            }
            .font(.callout)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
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
        let spoken = [row.title, author, kind, "every \(every)", standing, last, tell, detail, hour, pending]
            .compactMap { $0 }.joined(separator: ", ")
        return VStack(alignment: .leading, spacing: 3) {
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
    private static var read = false
    private static var event: TeamsEvent?

    static func project(_ id: String, in folder: URL) -> TeamsRow? {
        guard Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-") == true else { return nil }
        if !read {
            read = true
            if let data = try? Data(contentsOf: folder.appendingPathComponent("lead-page-p9.json")) {
                event = try? TeamWireAudience.mac.decoder().decode(TeamsEvent.self, from: data)
            }
        }
        return event?.visibleProject(id)
    }
}
#endif
