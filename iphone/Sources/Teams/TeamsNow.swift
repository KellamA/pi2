import PiModels
import SwiftUI

/// 35.6 / 28.3: Now's existing working rows, grouped only by the run's pinned start.
struct TeamsNow<WorkingRow: View>: View {
    let reading: TeamsNowReading
    let row: (ActivityRun) -> WorkingRow

    var body: some View {
        ForEach(reading.groups) { group in
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(verbatim: group.name).font(.headline)
                    if group.status.watcher {
                        Text("watcher").font(.caption).foregroundStyle(.secondary)
                    }
                }
                Text(verbatim: group.state).font(.subheadline).foregroundStyle(.secondary)
                if let nextLook = group.status.nextLook {
                    Text(verbatim: nextLook).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(group.spoken)
            .accessibilityAddTraits(.isHeader)
            ForEach(group.runs, content: row)
        }
    }
}

struct TeamsNowReading {
    struct TeamGroup: Identifiable {
        let id: String
        let name: String
        let status: TeamsStatusReading.Row
        let runs: [ActivityRun]

        var state: String { status.state }
        var spoken: String {
            [name, status.watcher ? "watcher" : nil, state, status.nextLook].compactMap { $0 }.joined(separator: ", ")
        }
    }

    let projectRuns: [ActivityRun]
    let groups: [TeamGroup]

    /// The caller supplies Now's own non-chat runs and needs. No teams heading is needed until a pin resolves.
    @MainActor
    init?(_ projectID: String, session: AppSession, runs: [ActivityRun], needs: [NeedItem],
          development: Bool = TeamsShown.development) {
        guard let tree = TeamsShown.project(projectID, in: session, development: development) else { return nil }
        let status = TeamsStatusReading(projectID, tree: tree, activity: session.engine.activity, needs: needs,
                                        holds: session.engine.wakeHolds)
        let ids = Set(status.leads.map(\.id))
        var byTeam: [String: [ActivityRun]] = [:]
        var atProject: [ActivityRun] = []
        for run in runs {
            if let id = run.teamId, ids.contains(id) {
                byTeam[id, default: []].append(run)
            } else {
                atProject.append(run)
            }
        }
        // Older Macs and kept readings without pins retain the flat Working section, with no guessed attribution.
        guard !byTeam.isEmpty else { return nil }
        projectRuns = atProject
        groups = status.leads.compactMap { team in
            guard let runs = byTeam.removeValue(forKey: team.id) else { return nil }
            return TeamGroup(id: team.id,
                             name: TeamWords.name(of: team, leadName: session.engine.agent(team.lead)?.name),
                             status: status.lead(team), runs: runs)
        }
    }
}
