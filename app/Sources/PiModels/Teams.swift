import Foundation

/// The engine's complete `teams` event (docs/projects.md, 15.4), not a patch to the previous reading.
public struct TeamsEvent: Decodable, Equatable, Sendable {
    public let preview: Bool
    public let projects: [String: TeamsRow]

    /// The top team has no wire row. A project with only removed teams can still have an entry, but Teams is not on for it.
    public func visibleProject(_ id: String) -> TeamsRow? {
        guard preview, let row = projects[id], !row.activeTeams.isEmpty else { return nil }
        return row
    }
}

public struct TeamsRow: Decodable, Equatable, Sendable {
    public let depth: Int
    public let answerQuestions: Bool
    public let teams: [TeamRow]
    /// By agent id; a lead belongs to its own team.
    public let members: [String: String]
    /// The pieces that own these parts will interpret their payloads. Absent is different from empty.
    public let handoffs: [JSONValue]?
    public let reports: [JSONValue]?
    public let wakeups: [JSONValue]?
    public let proposals: [JSONValue]?
    public let answered: [JSONValue]?
    public let lookOvers: [JSONValue]?
    public let removed: [TeamRow]?
    public let releases: [JSONValue]?
    public let loops: [JSONValue]?
    public let spend: JSONValue?
    public let data: [String: JSONValue]?
    public let adoptions: [JSONValue]?

    public var activeTeams: [TeamRow] { teams.filter { $0.removedAt == nil } }
    public var currentConversations: Set<Int> { Set(activeTeams.compactMap(\.conversation)) }
}

public struct TeamRow: Decodable, Equatable, Identifiable, Sendable {
    public struct Repository: Decodable, Equatable, Sendable {
        public let owner: String
        public let name: String
    }
    public enum ListChoice: Decodable, Equatable, Sendable {
        /// "above", "own", or a word this version doesn't know yet.
        case named(String)
        case repository(Repository)

        public init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer()
            if let name = try? value.decode(String.self) { self = .named(name) }
            else { self = .repository(try value.decode(Repository.self)) }
        }
    }
    public struct StartFresh: Decodable, Equatable, Sendable {
        public let every: String
    }
    public struct Pause: Decodable, Equatable, Sendable {
        public let at: Double
        public let by: String
    }
    public struct Origin: Decodable, Equatable, Sendable {
        public let kind: String
        public let need: String?
        public let agentId: String?
        public let conversationId: Int?
        public let project: String?
    }
    public struct SharedFile: Decodable, Equatable, Sendable {
        public let ownerTeam: String
        public let path: String
    }
    public struct Watcher: Decodable, Equatable, Sendable {
        public let why: [String]
    }

    public let id: String
    public let projectId: String
    public let lead: String
    public let above: String
    public let conversation: Int?
    public let earlier: [Int]
    public let folder: String?
    public let list: ListChoice
    public let withoutAsking: [String: Bool]
    public let wakeAbove: Bool?
    public let lookOver: String?
    public let startsFresh: StartFresh?
    public let watcherTools: [String]?
    public let paused: Pause?
    public let removedAt: Double?
    public let madeBy: Origin
    public let createdAt: Double
    public let updatedAt: Double
    /// Not sent by the scaffold engine. Until sent, the lead's profile names the row.
    public let confirmedName: String?
    public let lookOverActive: String?
    public let sharedWithYou: [SharedFile]?
    public let level: Int
    public let listNow: String
    public let folderNow: String?
    public let effective: [String: Bool]
    public let watcher: Watcher?
}

/// The common reading of a project for the sidebar and the board. The wire order and levels are already resolved
/// from `above`; do not sort by name, recompute levels, or roll work up from teams further under this one.
public struct TeamOverview: Equatable, Identifiable, Sendable {
    public let team: TeamRow
    public let name: String
    public let leadName: String
    public let agentCount: Int
    public let working: Int
    public let needs: Int

    public var id: String { team.id }
    public var indentLevel: Int { min(max(team.level, 0), 10) }
    public var isWatcher: Bool { team.watcher != nil }
    public var isPaused: Bool { team.paused != nil }

    public static func rows(_ project: TeamsRow, agentName: (String) -> String?, activity: [ActivityRun], needs: [NeedItem]) -> [Self] {
        let members = counts(project.members.values)
        let working = counts(activity.lazy.filter { $0.status != "waiting" && $0.chat != true }.map(\.conversationId))
        let waiting = counts(needs.lazy.map(\.conversationId))
        return project.activeTeams.map { team in
            let lead = agentName(team.lead)
            let name = team.confirmedName ?? lead ?? String(team.id.prefix(8))
            return Self(team: team, name: name, leadName: lead ?? name,
                        agentCount: members[team.id, default: 0],
                        working: team.conversation.map { working[$0, default: 0] } ?? 0,
                        needs: team.conversation.map { waiting[$0, default: 0] } ?? 0)
        }
    }

    private static func counts<Keys: Sequence>(_ keys: Keys) -> [Keys.Element: Int] where Keys.Element: Hashable {
        keys.reduce(into: [:]) { $0[$1, default: 0] += 1 }
    }
}
