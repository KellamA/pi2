import PiModels

/// Places only rows the project sidebar would already show, without using the agent's current membership.
struct TeamsSidebarPlacement {
    let atProject: [Int]
    let byTeam: [String: [Int]]

    init(project: String, teams: TeamsRow?, runs: [Int], activity: [ActivityRun]) {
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
