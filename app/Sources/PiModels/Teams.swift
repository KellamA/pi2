import Foundation

/// The engine's complete `teams` event (docs/projects.md, 15.4), not a patch to the previous reading.
public struct TeamsEvent: Decodable, Equatable, Sendable {
    public let preview: Bool
    public let projects: [String: TeamsRow]

    private enum CodingKeys: String, CodingKey { case preview, projects }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        preview = try fields.decode(Bool.self, forKey: .preview)
        projects = try fields.decode([String: TeamWireRow<TeamsRow>].self, forKey: .projects).compactMapValues(\.value)
    }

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
    public let topPaused: Bool?
    public let removed: [TeamRow]?
    public let releases: [TeamReleaseRow]?
    public let loops: [TeamLoopRow]?
    public let spend: TeamSpendRow?
    public let data: [String: JSONValue]?
    public let adoptions: [TeamAdoptionRow]?

    private enum CodingKeys: String, CodingKey {
        case depth, answerQuestions, teams, members, handoffs, reports, wakeups, proposals, answered, lookOvers
        case topPaused, removed, releases, loops, spend, data, adoptions
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        depth = try fields.decode(Int.self, forKey: .depth)
        answerQuestions = try fields.decode(Bool.self, forKey: .answerQuestions)
        teams = try fields.decode([TeamWireRow<TeamRow>].self, forKey: .teams).compactMap(\.value)
        members = try fields.decode([String: String].self, forKey: .members)
        handoffs = try fields.decodeIfPresent([JSONValue].self, forKey: .handoffs)
        reports = try fields.decodeIfPresent([JSONValue].self, forKey: .reports)
        wakeups = try fields.decodeIfPresent([JSONValue].self, forKey: .wakeups)
        proposals = try fields.decodeIfPresent([JSONValue].self, forKey: .proposals)
        answered = try fields.decodeIfPresent([JSONValue].self, forKey: .answered)
        lookOvers = try fields.decodeIfPresent([JSONValue].self, forKey: .lookOvers)
        topPaused = try? fields.decode(Bool.self, forKey: .topPaused)
        removed = fields.teamRows(TeamRow.self, forKey: .removed)
        releases = fields.teamRows(TeamReleaseRow.self, forKey: .releases)
        loops = fields.teamRows(TeamLoopRow.self, forKey: .loops)
        spend = try? fields.decode(TeamSpendRow.self, forKey: .spend)
        data = try fields.decodeIfPresent([String: JSONValue].self, forKey: .data)
        adoptions = fields.teamRows(TeamAdoptionRow.self, forKey: .adoptions)
    }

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

        private enum CodingKeys: String, CodingKey { case kind, need, agentId, conversationId, project }

        public init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            kind = try fields.decode(String.self, forKey: .kind)
            need = kind == "proposal" ? try fields.decode(String.self, forKey: .need) : nil
            agentId = kind == "proposal" ? try fields.decode(String.self, forKey: .agentId) : nil
            conversationId = kind == "proposal" ? try fields.decode(Int.self, forKey: .conversationId) : nil
            project = kind == "joined" ? try fields.decode(String.self, forKey: .project) : nil
        }
    }
    public struct SharedFile: Decodable, Equatable, Sendable {
        public let ownerTeam: String
        public let path: String
    }
    public struct OwnedSharedFile: Decodable, Equatable, Sendable {
        public let path: String
        public let readers: [String]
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
    public let sharedFiles: [OwnedSharedFile]?
    public let ownedListId: String?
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

    private enum CodingKeys: String, CodingKey {
        case id, projectId, lead, above, conversation, earlier, folder, list, withoutAsking, wakeAbove, lookOver
        case sharedFiles, ownedListId, startsFresh, watcherTools, paused, removedAt, madeBy, createdAt, updatedAt
        case confirmedName, lookOverActive, sharedWithYou, level, listNow, folderNow, effective, watcher
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        projectId = try fields.decode(String.self, forKey: .projectId)
        lead = try fields.decode(String.self, forKey: .lead)
        above = try fields.decode(String.self, forKey: .above)
        conversation = try fields.decode(Int?.self, forKey: .conversation)
        earlier = try fields.decode([Int].self, forKey: .earlier)
        folder = try fields.decodeIfPresent(String.self, forKey: .folder)
        list = try fields.decode(ListChoice.self, forKey: .list)
        withoutAsking = try fields.decode([String: Bool].self, forKey: .withoutAsking)
        wakeAbove = try fields.decodeIfPresent(Bool.self, forKey: .wakeAbove)
        lookOver = try fields.decodeIfPresent(String.self, forKey: .lookOver)
        sharedFiles = fields.teamRows(OwnedSharedFile.self, forKey: .sharedFiles)
        ownedListId = try fields.decodeIfPresent(String.self, forKey: .ownedListId)
        startsFresh = try fields.decodeIfPresent(StartFresh.self, forKey: .startsFresh)
        watcherTools = try fields.decodeIfPresent([String].self, forKey: .watcherTools)
        paused = try fields.decodeIfPresent(Pause.self, forKey: .paused)
        removedAt = try fields.decodeIfPresent(Double.self, forKey: .removedAt)
        madeBy = try fields.decode(Origin.self, forKey: .madeBy)
        createdAt = try fields.decode(Double.self, forKey: .createdAt)
        updatedAt = try fields.decode(Double.self, forKey: .updatedAt)
        confirmedName = try fields.decodeIfPresent(String.self, forKey: .confirmedName)
        lookOverActive = try fields.decodeIfPresent(String.self, forKey: .lookOverActive)
        sharedWithYou = fields.teamRows(SharedFile.self, forKey: .sharedWithYou)
        level = try fields.decode(Int.self, forKey: .level)
        listNow = try fields.decode(String.self, forKey: .listNow)
        folderNow = try fields.decode(String?.self, forKey: .folderNow)
        effective = try fields.decode([String: Bool].self, forKey: .effective)
        watcher = try fields.decode(Watcher?.self, forKey: .watcher)
    }
}

/// Failure belongs to one row, not its array or dictionary. A missing part remains nil; an empty one stays empty.
struct TeamWireRow<Value: Decodable>: Decodable {
    let value: Value?

    init(from decoder: any Decoder) throws { value = try? Value(from: decoder) }
}

extension KeyedDecodingContainer {
    func teamRows<Value: Decodable>(_ type: Value.Type, forKey key: Key) -> [Value]? {
        (try? decode([TeamWireRow<Value>].self, forKey: key))?.compactMap(\.value)
    }

    func teamRowsByID<Value: Decodable>(_ type: Value.Type, forKey key: Key) -> [String: Value]? {
        (try? decode([String: TeamWireRow<Value>].self, forKey: key))?.compactMapValues(\.value)
    }
}

public struct TeamWorkRef: Decodable, Equatable, Sendable {
    public let list: String
    public let number: Int
}

public struct TeamReleaseRow: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let teamId: String
    public let ref: TeamWorkRef
    /// Unknown states are retained as text, not treated as success or failure.
    public let state: String
}

public struct TeamLoopRow: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    /// "exchange", "check", or a later kind. Only the expected kind can name an action.
    public let kind: String
    public let teams: [String]
    public let wakeup: String?
    public let since: Double
    public let count: Int
}

public struct TeamAdoptionRow: Decodable, Equatable, Identifiable, Sendable {
    public let teamId: String
    public let formerProject: String
    public let canReverse: Bool
    public var id: String { teamId }
}

/// The same measured amounts in the Teams and Usage readings, not totals reconstructed from visible agents.
public struct TeamSpendRow: Codable, Equatable, Sendable {
    public struct Totals: Codable, Equatable, Sendable {
        public let own: Spend
        public let total: Spend
    }

    public let day: String
    public let agents: [String: Spend]
    public let leads: [String: Spend]
    public let teams: [String: Totals]
    public let unattributed: Spend

    private enum CodingKeys: String, CodingKey { case day, agents, leads, teams, unattributed }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        day = try fields.decode(String.self, forKey: .day)
        agents = try fields.decode([String: TeamWireRow<Spend>].self, forKey: .agents).compactMapValues(\.value)
        leads = try fields.decode([String: TeamWireRow<Spend>].self, forKey: .leads).compactMapValues(\.value)
        teams = try fields.decode([String: TeamWireRow<Totals>].self, forKey: .teams).compactMapValues(\.value)
        unattributed = try fields.decode(Spend.self, forKey: .unattributed)
    }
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
            let name = TeamWords.name(of: team, leadName: lead)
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
