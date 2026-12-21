import PiModels
import SwiftUI

extension EngineClient {
    /// Until both apps carry Teams, even a data folder with the preview on does not show Teams in a release build.
    func visibleTeams(in project: String) -> TeamsRow? {
        #if PI2_DEVELOPMENT
        guard let event = session.teams, event.preview else { return nil }
        return (TeamsPicture.event(in: dataFolder) ?? event).visibleProject(project)
        #else
        return nil
        #endif
    }

    func teamOverviews(_ project: TeamsRow) -> [TeamOverview] {
        TeamOverview.rows(project, agentName: { agent($0)?.name }, activity: activity, needs: needs)
    }

    /// The one placement of a project's live rows (28.3): `TeamsSidebarRows` draws its `byTeam` under each lead, and
    /// the projects sidebar its `atProject`. Both read it here, from the same `ProjectLive.runs` the host is given and
    /// the same `activity`, so a run is drawn once. With no visible tree (preview off, a release build) it is every run
    /// at the project, as before teams.
    func sidebarPlacement(in project: String, teams: TeamsRow?) -> TeamsSidebarPlacement {
        TeamsSidebarPlacement(project: project, teams: teams, runs: projectStore.live(project).runs,
                              activity: teams == nil ? [] : activity)
    }
}

#if PI2_DEVELOPMENT
/// A picture can replay one wire event from a test copy's own data folder, without writing to the engine or replacing
/// what the Settings switch reads. As with the Devices samples, no part of this stand-in is in a release build.
@MainActor
private enum TeamsPicture {
    private static var read = false
    private static var sample: TeamsEvent?

    static func event(in folder: URL) -> TeamsEvent? {
        guard Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-") == true else { return nil }
        if !read {
            read = true
            if let data = try? Data(contentsOf: folder.appendingPathComponent("teams-preview.json")) {
                sample = try? TeamWireAudience.macSummaryDecoder().decode(TeamsEvent.self, from: data)
            }
        }
        return sample
    }

    static var textScale: CGFloat {
        guard sample != nil, UserDefaults.standard.bool(forKey: "teams-preview-large-text") else { return 1 }
        return 1.55
    }
}
#endif

struct TeamsSidebarRows: View {
    let model: AppModel
    let project: String
    let teams: TeamsRow

    var body: some View {
        // The runs pinned to a team, under its lead; the host draws the rest from the same placement.
        let placement = model.engine.sidebarPlacement(in: project, teams: teams)
        ForEach(model.engine.teamOverviews(teams)) { row in
            leadRow(row)
            ProjectWorkingRows(model: model, project: project, ids: placement.byTeam[row.id, default: []],
                               indent: 14 + CGFloat(row.indentLevel) * 12)
        }
    }

    @ViewBuilder
    private func leadRow(_ row: TeamOverview) -> some View {
        #if PI2_DEVELOPMENT
        let textScale = TeamsPicture.textScale
        #else
        let textScale: CGFloat = 1
        #endif
        let color = model.engine.agent(row.team.lead)?.color
        let label = TeamsSidebarLabel(row: row, color: color, textScale: textScale)
        #if PI2_DEVELOPMENT
        let route = LeadPageRoute(projectID: project, teamID: row.id)
        Group {
            if let conversation = row.team.conversation {
                Button { LeadPage.follow(.row, model: model, route: route) } label: { label.contentShape(.rect) }
                    .buttonStyle(.plain)
                    .tag(Selection.projectAgent(project: project, conversation: conversation))
            } else {
                label.selectionDisabled()
            }
        }
        .contextMenu(previewAs: row.name, row.id) {
            Button("Open \(row.name)'s Page") { LeadPage.follow(.menu, model: model, route: route) }
        }
        #else
        if let conversation = row.team.conversation {
            Button { model.openAgent(conversation, in: project) } label: {
                label.contentShape(.rect)
            }
            .buttonStyle(.plain)
            .tag(Selection.projectAgent(project: project, conversation: conversation))
        } else {
            label.selectionDisabled()
        }
        #endif
    }
}

private struct TeamsSidebarLabel: View {
    let row: TeamOverview
    let color: String?
    let textScale: CGFloat
    @ScaledMetric(relativeTo: .body) private var nameSize = 13.0
    @ScaledMetric(relativeTo: .caption) private var markSize = 11.0

    var body: some View {
        HStack(spacing: 7) {
            ProjectMark(name: row.name, color: color, size: 16)
            VStack(alignment: .leading, spacing: 2) {
                Text(row.name).font(.system(size: nameSize * textScale, weight: .semibold)).lineLimit(1)
                if row.isWatcher || row.isPaused {
                    Text(row.markWords)
                        .font(.system(size: markSize * textScale)).foregroundStyle(Theme.tx2)
                }
            }
            .layoutPriority(1)
            Spacer(minLength: 4)
            if row.working > 0 { Spinner() }
            if row.needs > 0 {
                Tag("\(row.needs)", .warn).fixedSize()
            } else if row.working == 0 && !row.isPaused {
                Circle().fill(Theme.tx3).frame(width: 7, height: 7)
            }
        }
        .padding(.leading, CGFloat(row.indentLevel) * 12)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(row.name)
        .accessibilityValue(row.stateWords)
        .help("\(row.name) · \(row.stateWords)")
    }
}

extension TeamOverview {
    var markWords: String {
        [isWatcher ? "watcher" : nil, isPaused ? "paused" : nil].compactMap { $0 }.joined(separator: " · ")
    }

    var stateWords: String {
        ["Level \(team.level)", markWords.isEmpty ? nil : markWords,
         !isPaused && working == 0 && needs == 0 ? "idle" : nil,
         "\(working) working", "\(needs) need you"].compactMap { $0 }.joined(separator: ", ")
    }
}
