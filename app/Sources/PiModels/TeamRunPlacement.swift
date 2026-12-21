/// Places working rows under the team each run was pinned to when it started (`ActivityRun.teamId`), never the agent's
/// current membership (docs/projects.md, 28.3). It places only the rows the caller already shows, in their order: the
/// Mac's sidebar (`TeamsSidebarPlacement`), and the phone's Now by team (docs/iphone-app.md, 35.6). Pure: it reads no
/// session, sends nothing, and leaves every row at the project when `teams` is nil, so the caller's preview gate holds.
public struct TeamRunPlacement: Equatable, Sendable {
    /// Rows with no pin, a pin naming no live team of this project, or the project's own top team, in the given order.
    public let atProject: [Int]
    /// By team id, each in the given order. A lead's current conversation is in neither: its own row stands for it.
    public let byTeam: [String: [Int]]

    public init(project: String, teams: TeamsRow?, runs: [Int], activity: [ActivityRun]) {
        guard let teams else {
            atProject = runs
            byTeam = [:]
            return
        }
        let leads = teams.currentConversations
        let visible = Set(teams.activeTeams.lazy.filter { $0.projectId == project && $0.id != project }.map(\.id))
        let pins = Dictionary(activity.lazy.filter { $0.projectId == project && $0.chat != true }
            .map { ($0.conversationId, $0.teamId) }, uniquingKeysWith: { first, _ in first })

        var seen = leads
        var atProject: [Int] = []
        var byTeam: [String: [Int]] = [:]
        for id in runs where seen.insert(id).inserted {
            if let pin = pins[id] ?? nil, visible.contains(pin) {
                byTeam[pin, default: []].append(id)
            } else {
                atProject.append(id)
            }
        }
        self.atProject = atProject
        self.byTeam = byTeam
    }
}
