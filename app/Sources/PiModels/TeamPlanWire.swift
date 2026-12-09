import Foundation

/// An omitted comparison or setting does not mean the engine sent null.
public enum TeamWireValue<Value: Equatable & Sendable>: Equatable, Sendable {
    case omitted, null, value(Value)
}

extension KeyedDecodingContainer {
    func teamOptional<T: Decodable>(_ type: T.Type, _ key: Key) throws -> T? {
        contains(key) ? try decode(type, forKey: key) : nil
    }

    func teamValue<T: Decodable & Equatable & Sendable>(_ type: T.Type, _ key: Key) throws -> TeamWireValue<T> {
        guard contains(key) else { return .omitted }
        return try decodeNil(forKey: key) ? .null : .value(decode(type, forKey: key))
    }

    func teamRevision(_ key: Key) throws -> Int {
        try teamInteger(key, in: 0...9_007_199_254_740_991)
    }

    func teamInteger(_ key: Key, in bounds: ClosedRange<Int>) throws -> Int {
        let number = try decode(Int.self, forKey: key)
        guard bounds.contains(number) else { throw teamInvalid(key) }
        return number
    }

    func teamInvalid(_ key: Key) -> DecodingError {
        .dataCorruptedError(forKey: key, in: self, debugDescription: "Invalid team wire field")
    }
}

public struct TeamFields: Decodable, Equatable, Sendable {
    public struct Member: Decodable, Equatable, Sendable {
        public let agentId, teamId: String
    }

    public let name, above, lead: String?
    public let folder: TeamWireValue<String>
    public let list: TeamRow.ListChoice?
    public let withoutAsking: [String: Bool]?
    public let wakeAbove, answerQuestions: Bool?
    public let lookOver: String?
    public let startsFresh: TeamWireValue<TeamRow.StartFresh>
    public let watcherTools, mcpServers: [String]?
    public let members: [Member]?
    public let sharedFiles: [TeamRow.OwnedSharedFile]?

    private enum CodingKeys: String, CodingKey {
        case name, above, lead, folder, list, withoutAsking, wakeAbove, answerQuestions, lookOver, startsFresh
        case watcherTools, mcpServers, members, sharedFiles
    }

    public init(from decoder: any Decoder) throws {
        let f = try decoder.container(keyedBy: CodingKeys.self)
        name = try f.teamOptional(String.self, .name)
        above = try f.teamOptional(String.self, .above)
        lead = try f.teamOptional(String.self, .lead)
        folder = try f.teamValue(String.self, .folder)
        list = try f.teamOptional(TeamRow.ListChoice.self, .list)
        withoutAsking = try f.teamOptional([String: Bool].self, .withoutAsking)
        wakeAbove = try f.teamOptional(Bool.self, .wakeAbove)
        answerQuestions = try f.teamOptional(Bool.self, .answerQuestions)
        lookOver = try f.teamOptional(String.self, .lookOver)
        startsFresh = try f.teamValue(TeamRow.StartFresh.self, .startsFresh)
        watcherTools = try f.teamOptional([String].self, .watcherTools)
        mcpServers = try f.teamOptional([String].self, .mcpServers)
        members = try f.teamOptional([Member].self, .members)
        sharedFiles = try f.teamOptional([TeamRow.OwnedSharedFile].self, .sharedFiles)
    }
}

public struct MakeProposalDraft: Decodable, Equatable, Sendable {
    public struct Model: Decodable, Equatable, Sendable { public let provider, modelId: String }
    public enum Lead: Decodable, Equatable, Sendable {
        case existing(agentId: String)
        case new(name: String, job: String, model: Model?)

        private enum Keys: String, CodingKey { case agentId, name, job, model }
        public init(from decoder: any Decoder) throws {
            let f = try decoder.container(keyedBy: Keys.self)
            if f.contains(.agentId) {
                guard !f.contains(.name), !f.contains(.job), !f.contains(.model) else { throw f.teamInvalid(.agentId) }
                self = .existing(agentId: try f.decode(String.self, forKey: .agentId))
            } else {
                self = .new(name: try f.decode(String.self, forKey: .name), job: try f.decode(String.self, forKey: .job),
                            model: try f.teamOptional(Model.self, .model))
            }
        }
    }
    public struct Worker: Decodable, Equatable, Sendable { public let role, name, job: String }
    public struct WakeDraft: Decodable, Equatable, Sendable {
        public let title, words, kind, tell: String
        public let every: Int
        public let on: Bool
        public let spec: WorkWakeSpec?

        private enum Keys: String, CodingKey { case title, words, kind, tell, every, on, spec }
        public init(from decoder: any Decoder) throws {
            let f = try decoder.container(keyedBy: Keys.self)
            title = try f.decode(String.self, forKey: .title)
            words = try f.decode(String.self, forKey: .words)
            kind = try f.decode(String.self, forKey: .kind)
            tell = try f.decode(String.self, forKey: .tell)
            every = try f.teamInteger(.every, in: 1...10_080)
            on = try f.decode(Bool.self, forKey: .on)
            // Only work specs ever travel on a proposal. Even a future slot must not echo a check spec.
            if (kind == "command" || kind == "tool") && f.contains(.spec) { throw f.teamInvalid(.spec) }
            spec = kind == "work" ? try f.decode(WorkWakeSpec.self, forKey: .spec) : nil
        }
    }

    public let projectId, above, template: String
    public let lead: Lead
    public let fields: TeamFields?
    public let workers: [Worker]?
    /// Unreadable slots are nil in place: later checks are addressed by original position, not by a compacted array.
    public let wakeups: [WakeDraft?]?

    private enum Keys: String, CodingKey { case projectId, above, template, lead, fields, workers, wakeups }
    public init(from decoder: any Decoder) throws {
        let f = try decoder.container(keyedBy: Keys.self)
        projectId = try f.decode(String.self, forKey: .projectId)
        above = try f.decode(String.self, forKey: .above)
        template = try f.decode(String.self, forKey: .template)
        lead = try f.decode(Lead.self, forKey: .lead)
        fields = try f.teamOptional(TeamFields.self, .fields)
        workers = try f.teamOptional([Worker].self, .workers)
        wakeups = try f.teamOptional([TeamWireRow<WakeDraft>].self, .wakeups)?.map(\.value)
    }
}

public struct TeamPlanItem: Decodable, Equatable, Sendable {
    public let key, need, state: String
}

public struct TeamPlanChange: Decodable, Equatable, Sendable {
    public struct Move: Decodable, Equatable, Sendable {
        public let switches: [String: Bool]
        public let list: String
        public let read, file, note, ownerActions: [String]
        public let folder: String?
        private enum Keys: String, CodingKey { case switches, list, read, file, note, ownerActions, folder }

        public init(from decoder: any Decoder) throws {
            let f = try decoder.container(keyedBy: Keys.self)
            switches = try f.decode([String: Bool].self, forKey: .switches)
            list = try f.decode(String.self, forKey: .list)
            folder = try f.decode(String?.self, forKey: .folder)
            read = try f.decode([String].self, forKey: .read)
            file = try f.decode([String].self, forKey: .file)
            note = try f.decode([String].self, forKey: .note)
            ownerActions = try f.decode([String].self, forKey: .ownerActions)
        }
    }
    public struct Adoption: Decodable, Equatable, Sendable {
        public let sourceProject, destinationProject, kind, id, from, to: String
        public let held: Bool?
    }
    public enum Value: Equatable, Sendable {
        case text(String), flag(Bool), strings([String]), depth(Int), timestamp(Double)
        case list(TeamRow.ListChoice), startsFresh(TeamRow.StartFresh)
        case members([TeamFields.Member]), sharedFiles([TeamRow.OwnedSharedFile])
        case move(Move), release(TeamReleaseRow), adoption(Adoption)
        case unrecognized
    }
    public let target, field: String
    public let before, after: TeamWireValue<Value>
    public let widens: Bool?

    private enum Keys: String, CodingKey { case target, field, before, after, widens }
    private static let switchFields = Set(["startAgents", "fileWork", "closeWork", "makeAgents", "addRules", "merge",
                                            "release", "passLimits", "answerQuestions"].map { "withoutAsking.\($0)" })

    public init(from decoder: any Decoder) throws {
        let f = try decoder.container(keyedBy: Keys.self)
        target = try f.decode(String.self, forKey: .target)
        field = try f.decode(String.self, forKey: .field)
        before = try Self.read(field, f, .before)
        after = try Self.read(field, f, .after)
        // A widening mark cannot describe a comparison the client wasn't sent.
        widens = before == .omitted || after == .omitted ? nil : try f.teamOptional(Bool.self, .widens)
    }

    private static func read(_ field: String, _ f: KeyedDecodingContainer<Keys>, _ key: Keys) throws -> TeamWireValue<Value> {
        guard f.contains(key) else { return .omitted }
        if try f.decodeNil(forKey: key) { return .null }
        let value: Value = switch field {
        case "name", "folder", "lookOver", "above", "lead", "endedHandoff": .text(try f.decode(String.self, forKey: key))
        case "wakeAbove", "answerQuestions", "paused": .flag(try f.decode(Bool.self, forKey: key))
        case _ where switchFields.contains(field): .flag(try f.decode(Bool.self, forKey: key))
        case "watcherTools", "mcpServers": .strings(try f.decode([String].self, forKey: key))
        case "depth": .depth(try f.teamInteger(key, in: 1...10))
        case "removedAt": .timestamp(try f.decode(Double.self, forKey: key))
        case "list": .list(try f.decode(TeamRow.ListChoice.self, forKey: key))
        case "startsFresh": .startsFresh(try f.decode(TeamRow.StartFresh.self, forKey: key))
        case "members": .members(try f.decode([TeamFields.Member].self, forKey: key))
        case "sharedFiles": .sharedFiles(try f.decode([TeamRow.OwnedSharedFile].self, forKey: key))
        case "move": .move(try f.decode(Move.self, forKey: key))
        case "release": .release(try f.decode(TeamReleaseRow.self, forKey: key))
        case "adoption": .adoption(try f.decode(Adoption.self, forKey: key))
        default: .unrecognized
        }
        return .value(value)
    }
}

public struct TeamPlanRow: Decodable, Equatable, Sendable {
    public enum Action: String, Sendable { case make, set, remove, removeTeam, restore, join, makeProjectAgain }
    public let plan, action, projectId, target: String
    public let revision: Int
    public let expiresAt: Double
    public let ready: Bool
    public let changes: [TeamPlanChange]
    public let items: [TeamPlanItem]
    public let partHidden: Bool?
    public var knownAction: Action? { Action(rawValue: action) }

    private enum Keys: String, CodingKey { case plan, action, projectId, target, revision, expiresAt, ready, changes, items, partHidden }
    public init(from decoder: any Decoder) throws {
        let f = try decoder.container(keyedBy: Keys.self)
        plan = try f.decode(String.self, forKey: .plan)
        action = try f.decode(String.self, forKey: .action)
        projectId = try f.decode(String.self, forKey: .projectId)
        target = try f.decode(String.self, forKey: .target)
        revision = try f.teamRevision(.revision)
        expiresAt = try f.decode(Double.self, forKey: .expiresAt)
        partHidden = try f.teamOptional(Bool.self, .partHidden)
        let changeRows = try f.decode([TeamWireRow<TeamPlanChange>].self, forKey: .changes)
        let itemRows = try f.decode([TeamWireRow<TeamPlanItem>].self, forKey: .items)
        changes = changeRows.compactMap(\.value)
        items = itemRows.compactMap(\.value)
        let engineReady = try f.decode(Bool.self, forKey: .ready)
        ready = engineReady && partHidden != true && Action(rawValue: action) != nil && changes.count == changeRows.count
            && changes.allSatisfy { $0.before != .omitted && $0.after != .omitted && $0.before != .value(.unrecognized) && $0.after != .value(.unrecognized) }
            && items.count == itemRows.count && items.allSatisfy { $0.state == "allowed" }
    }
}
