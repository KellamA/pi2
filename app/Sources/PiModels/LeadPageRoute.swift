import Foundation

/// A board selection, not a conversation id or a name. Always read the current row before acting on it.
public struct LeadPageRoute: Equatable, Sendable {
    public let projectID: String
    public let teamID: String

    public init(projectID: String, teamID: String) {
        self.projectID = projectID
        self.teamID = teamID
    }

    public static func resolve(_ id: String, in project: TeamsRow) -> TeamRow? {
        project.activeTeams.first { $0.id == id }
    }

    public enum Destination: Equatable, Sendable {
        case now
        case teams(removal: String?)
        case page(TeamRow)
    }

    public func destination(preview: Bool, in project: TeamsRow?) -> Destination {
        guard preview else { return .now }
        if let project, let team = Self.resolve(teamID, in: project), team.projectId == projectID {
            return .page(team)
        }
        let removed = project?.removed?.first { $0.id == teamID && $0.projectId == projectID }
        return .teams(removal: removed.map { "\(TeamWords.confirmedName(of: $0)) was removed. Restore it from the Archive." })
    }

    public func back(from selection: Self?) -> Self? { selection == self ? nil : selection }

    public func canReverse(in project: TeamsRow) -> Bool {
        project.adoptions?.contains { $0.teamId == teamID && $0.canReverse } == true
    }

    public func conversation(preview: Bool, in project: TeamsRow?) -> Int? {
        guard case .page(let team) = destination(preview: preview, in: project) else { return nil }
        return team.conversation
    }
}

/// The header uses facts from the current event and profile; absence does not imply a default model or origin.
public struct LeadPageHeader: Equatable, Sendable {
    public let name: String
    public let level: String
    public let reportsTo: String?
    public let model: String?
    public let marks: [String]
    public let origin: Origin?

    public struct Origin: Equatable, Sendable {
        public let prefix: String
        public let name: String
        public let agentWords: Bool
        public let date: Date
    }

    public init(team: TeamRow, in project: TeamsRow, lead: AgentProfile?,
                modelName: (ModelRef) -> String?, agentName: (String) -> String?, projectName: (String) -> String?) {
        let lead = lead?.id == team.lead ? lead : nil
        name = TeamWords.name(of: team, leadName: lead?.name)
        level = "Level \(team.level)"
        if team.above == team.projectId { reportsTo = TeamWords.orchestrator }
        else {
            reportsTo = LeadPageRoute.resolve(team.above, in: project).flatMap {
                $0.projectId == team.projectId ? TeamWords.confirmedName(of: $0) : nil
            }
        }
        model = lead?.model.map { modelName($0) ?? $0.modelId }
        marks = [team.watcher == nil ? nil : "watcher", team.paused == nil ? nil : "paused"].compactMap { $0 }
        let date = Date(timeIntervalSince1970: team.createdAt / 1000)
        switch team.madeBy.kind {
        case "person": origin = Origin(prefix: "made by", name: "you", agentWords: false, date: date)
        case "proposal":
            origin = team.madeBy.agentId.flatMap(agentName).map {
                Origin(prefix: "made by a proposal of", name: $0, agentWords: true, date: date)
            }
        case "joined":
            origin = team.madeBy.project.flatMap(projectName).map {
                Origin(prefix: "made by joining", name: $0, agentWords: false, date: date)
            }
        default: origin = nil
        }
    }

    public var spoken: String {
        [name, level, reportsTo.map { "reports to \($0)" }].compactMap { $0 }.joined(separator: ", ")
    }
}
