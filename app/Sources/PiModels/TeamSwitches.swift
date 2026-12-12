/// Read the engine's effective values, and explain them without evaluating authority on the client.
public enum TeamSwitches {
    private static let keys = ["startAgents", "fileWork", "closeWork", "makeAgents", "addRules",
                               "merge", "release", "passLimits", "answerQuestions"]

    public static func blocker(for key: String, team: TeamRow, in project: TeamsRow, top: [String: Bool]) -> String? {
        guard team.watcher == nil, team.withoutAsking[key] == true, team.effective[key] == false else { return nil }
        var above = team.above
        var visited: Set<String> = [team.id]
        while above != team.projectId {
            guard visited.insert(above).inserted, let lead = LeadPageRoute.resolve(above, in: project),
                  lead.projectId == team.projectId, let own = lead.withoutAsking[key] else { return nil }
            if !own { return TeamWords.confirmedName(of: lead) }
            above = lead.above
        }
        // The Orchestrator's question switch is only for its own sub-chats.
        return key != "answerQuestions" && top[key] == false ? "the \(TeamWords.orchestrator)" : nil
    }

    public struct Line: Equatable, Sendable {
        public let text: String
        public let detail: String?
        public let spoken: String

        fileprivate init(_ text: String, detail: String? = nil, spoken: String? = nil) {
            self.text = text
            self.detail = detail
            self.spoken = spoken ?? ([text] + (detail.map { [$0] } ?? [])).joined(separator: ", ")
        }
    }

    public static func lines(team: TeamRow, in project: TeamsRow, top: [String: Bool]) -> [Line] {
        if team.watcher != nil {
            return [Line("Ask you a question: always"), Line("A watcher's reports go to you and wake nobody.")]
        }
        var lines = keys.map { key -> Line in
            let title = TeamWords.switchTitle(key)
            guard let own = team.withoutAsking[key] else { return Line("\(title): not available") }
            let value = own ? "on" : "off"
            let text = "\(title): \(value)"
            let spoken = "\(title), \(value)"
            guard own, team.effective[key] != true else { return Line(text, spoken: spoken) }
            if let name = blocker(for: key, team: team, in: project, top: top) {
                return Line(text, detail: "Does not hold: \(name)'s is off", spoken: "\(spoken), does not hold: \(name)'s is off")
            }
            let detail = team.effective[key] == false ? "Does not hold: the reason is not available." : "What holds is not available."
            return Line(text, detail: detail, spoken: "\(spoken), \(detail)")
        }
        let above = team.above == team.projectId ? TeamWords.orchestrator
            : LeadPageRoute.resolve(team.above, in: project).flatMap {
                $0.projectId == team.projectId ? TeamWords.confirmedName(of: $0) : nil
            }
        let wakeValue = (team.wakeAbove ?? true) ? "on" : "off"
        lines.append(Line("Its reports wake \(above ?? "the lead above") at once: \(wakeValue)"))
        lines.append(Line("A report still waits for the project's limits, as any input to a lead does."))
        lines.append(Line(above.map { "Never more than \($0)'s: a switch off there is off here." }
                          ?? "The name of the lead above is not available."))
        return lines
    }
}
