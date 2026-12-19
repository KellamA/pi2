import PiModels
import SwiftUI

/// 35.6 / 28.3: Now's existing working rows, grouped only by the run's pinned start.
struct TeamsNow<WorkingRow: View>: View {
    let reading: TeamsNowReading
    let row: (ActivityRun) -> WorkingRow

    var body: some View {
        ForEach(reading.groups) { group in
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: group.name).font(.headline)
                Text(verbatim: group.state).font(.subheadline).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            ForEach(group.runs, content: row)
        }
    }
}

struct TeamsNowReading {
    struct TeamGroup: Identifiable {
        let id: String
        let name: String
        let state: String
        let runs: [ActivityRun]
    }

    let projectRuns: [ActivityRun]
    let groups: [TeamGroup]

    /// The caller supplies Now's own non-chat runs and needs. No teams heading is needed until a pin resolves.
    @MainActor
    init?(_ projectID: String, session: AppSession, runs: [ActivityRun], needs: [NeedItem],
          development: Bool = TeamsShown.development) {
        guard let tree = TeamsShown.project(projectID, in: session, development: development) else { return nil }
        let teams = tree.activeTeams.filter { $0.projectId == projectID && $0.id != projectID }
        let ids = Set(teams.map(\.id))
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
        let askedIn = Set(needs.compactMap { $0.askedIn?.team })
        let holds = Dictionary(grouping: session.engine.wakeHolds, by: \.conversationId)
        projectRuns = atProject
        groups = teams.compactMap { team in
            guard let runs = byTeam.removeValue(forKey: team.id) else { return nil }
            let working = runs.contains { $0.conversationId == team.conversation && $0.status != "waiting" }
            let held = team.conversation.flatMap { id in
                holds[id]?.lazy.compactMap { hold in
                    TeamWords.hold(hold) { Date(timeIntervalSince1970: $0 / 1000).formatted(.dateTime.hour().minute()) }
                }.first
            }
            return TeamGroup(id: team.id,
                             name: TeamWords.name(of: team, leadName: session.engine.agent(team.lead)?.name),
                             state: TeamWords.state(pausedBy: team.paused?.by, working: working,
                                                    needs: askedIn.contains(team.id), held: held, watcher: team.watcher != nil),
                             runs: runs)
        }
    }
}
