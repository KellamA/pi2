import Foundation

/// Read-only presentation of the fields that have arrived; no fallback to project totals or wake-up rows.
public enum LeadPageToday {
    private static let outcomes = ["filed", "dropped", "left"]

    public static func proposalCounts(_ rows: [ProposalRow], watcher: String, day: DateInterval) -> [String: Int] {
        counts(rows, watcher: watcher, day: day, decisionsBy: nil)
    }

    private static func counts(_ rows: [ProposalRow], watcher: String, day: DateInterval,
                               decisionsBy: String?) -> [String: Int] {
        var counts = ["proposed": 0, "filed": 0, "dropped": 0, "left": 0]
        var seen: Set<String> = []
        for row in rows where row.watcher == watcher && seen.insert(row.id).inserted {
            if isToday(row.at, day) { counts["proposed", default: 0] += 1 }
            if let decision = row.decision, decisionsBy == nil || decision.by == decisionsBy,
               isToday(decision.at, day), outcomes.contains(row.state) {
                counts[row.state, default: 0] += 1
            }
        }
        return counts
    }

    private static func isToday(_ milliseconds: Double, _ day: DateInterval) -> Bool {
        let date = Date(timeIntervalSince1970: milliseconds / 1000)
        return date >= day.start && date < day.end
    }

    public static func proposalLines(project: TeamsRow, team: TeamRow, day: DateInterval) -> [String] {
        guard team.watcher != nil else { return [] }
        guard let rows = project.proposals else { return ["Proposals are not available."] }
        let counts = proposalCounts(rows, watcher: team.id, day: day)
        let proposed = "Proposed \(counts["proposed", default: 0])"
        // Before piece 20 the event can carry proposals but has no reading of their decisions.
        guard project.lookOvers != nil || rows.contains(where: { $0.watcher == team.id && $0.decision != nil }) else {
            return [proposed, "Proposal decisions are not available."]
        }
        return ["\(proposed) · filed \(counts["filed", default: 0]) · dropped \(counts["dropped", default: 0]) · left for you \(counts["left", default: 0])"]
    }

    public static func lookOverLine(project: TeamsRow, team: TeamRow, day: DateInterval) -> String? {
        guard team.watcher != nil else { return nil }
        guard let turns = project.lookOvers else { return "Look-over turns are not available." }
        let n = Set(turns.lazy.filter { $0.watcher == team.id && isToday($0.at, day) }.map(\.conversation)).count
        if n == 0 { return nil }
        let prefix = "Look-over turns today: \(n)"
        guard let rows = project.proposals else { return prefix + " · decisions are not available." }
        let decisions = counts(rows, watcher: team.id, day: day, decisionsBy: "turn")
        return "\(prefix) · filed \(decisions["filed", default: 0]), dropped \(decisions["dropped", default: 0]), left \(decisions["left", default: 0])"
    }

    public struct Outside: Equatable, Sendable {
        public let name: String
        public let reasons: [String]
        public let tools: String
        public let above: String?
        public let listOwner: String?
        public let lookOver: [String]

        public func spokenReason(_ reason: String) -> String { "from outside, in \(name)'s words: \(reason)" }
    }

    public static func outside(team: TeamRow, project: TeamsRow) -> Outside? {
        guard let watcher = team.watcher else { return nil }
        func row(_ id: String) -> TeamRow? {
            LeadPageRoute.resolve(id, in: project).flatMap { $0.projectId == team.projectId ? $0 : nil }
        }
        func name(_ id: String) -> String? {
            id == team.projectId ? TeamWords.orchestrator : row(id).map(TeamWords.confirmedName(of:))
        }
        let above = name(team.above)
        var route: [String]
        switch (team.lookOverActive, above) {
        case ("person", _): route = ["Look-over: you"]
        case ("turn", let above?): route = ["Look-over: a turn of \(above)"]
        default: route = ["Look-over is not available."]
        }
        if team.lookOver == "turn", team.lookOverActive == "person", let above {
            route.append("A turn of \(above) was chosen, but it is not in force: change the look-over on Edit Team to allow it.")
        }
        let tools = team.watcherTools.map { $0.isEmpty ? "none" : $0.joined(separator: ", ") } ?? "tools not available"
        return Outside(name: TeamWords.confirmedName(of: team), reasons: watcher.why, tools: tools, above: above,
                       listOwner: owner(of: team, row: row).flatMap(name), lookOver: route)
    }

    private static func owner(of team: TeamRow, row: (String) -> TeamRow?) -> String? {
        // A carried list may belong to a grandparent or have a different id from the team that owns it.
        let list = team.listNow
        var seen: Set<String> = []
        var current = team
        while current.listNow == list, seen.insert(current.id).inserted {
            if current.ownedListId == list { return current.id }
            switch current.list {
            case .named("own"): return current.ownedListId == nil && list == "pi2:\(current.id)" ? current.id : nil
            case .repository(let repo): return list.lowercased() == "gh:\(repo.owner)/\(repo.name)".lowercased() ? current.id : nil
            case .named("above"):
                if current.above == team.projectId {
                    return list == "pi2:\(team.projectId)" || list.hasPrefix("gh:") ? team.projectId : nil
                }
                guard let next = row(current.above) else { return nil }
                current = next
            default: return nil
            }
        }
        return nil
    }

    public struct Spending: Sendable {
        public let lead: Spend?
        public let team: Spend?
        public let agents: [String: Spend]
    }

    public static func spending(project: TeamsRow, team: TeamRow, localDay: String) -> Spending? {
        guard let spend = project.spend, spend.day == localDay else { return nil }
        let agents = spend.agents.filter { team.watcher == nil && $0.key != team.lead && project.members[$0.key] == team.id }
        return Spending(lead: spend.leads[team.lead], team: spend.teams[team.id]?.total, agents: agents)
    }

    public static func wakeLine(team: TeamRow, counts: [String: LeadWakeCounts]?) -> String? {
        guard let id = team.conversation, let count = counts?[String(id)] else { return nil }
        return "\(count.thisHour) wakes this hour · \(count.today) today"
    }
}
