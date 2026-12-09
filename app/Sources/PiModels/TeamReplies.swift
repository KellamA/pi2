import Foundation

public struct TeamToolServersReply: Decodable, Equatable, Sendable {
    public struct Server: Decodable, Equatable, Sendable {
        public struct Tool: Decodable, Equatable, Sendable {
            public let name, toolName: String
            public let readOnly: Bool
        }
        public let id, name: String
        public let tools: [Tool]

        private enum Keys: String, CodingKey { case id, name, tools }
        public init(from decoder: any Decoder) throws {
            let f = try decoder.container(keyedBy: Keys.self)
            id = try f.decode(String.self, forKey: .id)
            name = try f.decode(String.self, forKey: .name)
            tools = try f.decode([TeamWireRow<Tool>].self, forKey: .tools).compactMap(\.value)
        }
    }
    public let servers: [Server]
    private enum Keys: String, CodingKey { case servers }
    public init(from decoder: any Decoder) throws {
        let f = try decoder.container(keyedBy: Keys.self)
        servers = try f.decode([TeamWireRow<Server>].self, forKey: .servers).compactMap(\.value)
    }
}

public struct ToolCheckDefinition: Decodable, Equatable, Sendable {
    public let description: String
    public let readOnly: Bool
    public let inputSchema: [String: JSONValue]
}

public struct ToolArgumentHelp: Decodable, Equatable, Sendable {
    public struct Argument: Decodable, Equatable, Sendable {
        public let name, type: String
        public let required: Bool
        public let description: String?

        private enum Keys: String, CodingKey { case name, type, required, description }
        public init(from decoder: any Decoder) throws {
            let f = try decoder.container(keyedBy: Keys.self)
            name = try f.decode(String.self, forKey: .name)
            type = try f.decode(String.self, forKey: .type)
            guard ["string", "number", "integer", "boolean", "array", "object", "null", "any"].contains(type) else {
                throw f.teamInvalid(.type)
            }
            required = try f.decode(Bool.self, forKey: .required)
            description = try f.teamOptional(String.self, .description)
        }
    }
    public enum Arguments: Decodable, Equatable, Sendable {
        case properties([Argument]), noHelp
        public init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer()
            if (try? value.decode(String.self)) == "noHelp" { self = .noHelp }
            else { self = .properties(try value.decode([TeamWireRow<Argument>].self).compactMap(\.value)) }
        }
    }
    public let description: String
    public let arguments: Arguments
}

/// A selector reply is not the bound definition that both apps may read on a whole approval card.
public enum ToolDefinitionReply: Equatable, Sendable {
    case mac(ToolCheckDefinition), device(ToolArgumentHelp)

    public static func decode(from data: Data, audience: TeamWireAudience) throws -> Self {
        let decoder = audience.decoder()
        switch audience {
        case .mac: return .mac(try decoder.decode(ToolCheckDefinition.self, from: data))
        case .device: return .device(try decoder.decode(ToolArgumentHelp.self, from: data))
        }
    }
}

public struct WakeVariableNamesReply: Decodable, Equatable, Sendable {
    public let names: [String]
    public let chosen: [String]?

    private enum Keys: String, CodingKey { case names, chosen }
    public init(from decoder: any Decoder) throws {
        let f = try decoder.container(keyedBy: Keys.self)
        names = try f.decode([String].self, forKey: .names)
        chosen = try f.teamOptional([String].self, .chosen)
    }
}

public enum TeamReply {
    public struct StartFresh: Decodable, Equatable, Sendable { public let conversation: Int }
    public struct Make: Decodable, Equatable, Sendable { public let teamId, lead: String; public let conversation: Int }
    public struct Set: Decodable, Equatable, Sendable { public let teamId: String }
    public struct Depth: Decodable, Equatable, Sendable {
        public let depth: Int
        private enum Keys: String, CodingKey { case depth }
        public init(from decoder: any Decoder) throws {
            depth = try decoder.container(keyedBy: Keys.self).teamInteger(.depth, in: 1...10)
        }
    }
    public struct PauseOrResume: Decodable, Equatable, Sendable { public let teams: [String] }
    public struct Remove: Decodable, Equatable, Sendable {
        public let removed: [String]
        public let releases: [TeamReleaseRow]
        private enum Keys: String, CodingKey { case removed, releases }
        public init(from decoder: any Decoder) throws {
            let f = try decoder.container(keyedBy: Keys.self)
            removed = try f.decode([String].self, forKey: .removed)
            releases = try f.decode([TeamWireRow<TeamReleaseRow>].self, forKey: .releases).compactMap(\.value)
        }
    }
    public struct Restore: Decodable, Equatable, Sendable { public let teamId: String; public let conversation: Int }
    public struct Adoption: Decodable, Equatable, Sendable { public let projectId, teamId: String; public let conversation: Int }
    public struct CollectionEdit: Decodable, Equatable, Sendable { public let revision: Int; public let id: String }
    public struct SaveWake: Decodable, Equatable, Sendable {
        public let id: String
        public let asking: String?
        private enum Keys: String, CodingKey { case id, asking }
        public init(from decoder: any Decoder) throws {
            let f = try decoder.container(keyedBy: Keys.self)
            id = try f.decode(String.self, forKey: .id)
            asking = try f.decode(String?.self, forKey: .asking)
        }
    }
    public struct RunWake: Decodable, Equatable, Sendable {
        public var ran: Bool { true }
        public let found: Int
        private enum Keys: String, CodingKey { case ran, found }
        public init(from decoder: any Decoder) throws {
            let f = try decoder.container(keyedBy: Keys.self)
            guard try f.decode(Bool.self, forKey: .ran) else { throw f.teamInvalid(.ran) }
            found = try f.teamRevision(.found)
        }
    }
    public struct RunSchedule: Decodable, Equatable, Sendable { public let conversationId: Int }
}
