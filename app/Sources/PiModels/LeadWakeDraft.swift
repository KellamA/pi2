import Foundation

public struct LeadWakeDraft {
    public enum Kind: String, CaseIterable {
        case command, tool, work

        public var title: String {
            switch self {
            case .command: "Command check"
            case .tool: "Tool check"
            case .work: "Work-list wake-up"
            }
        }
    }

    public let team: TeamRow
    public let original: WakeUpRow?
    public var newKind: Kind = .command
    public var kind: Kind? { original == nil ? newKind : original.flatMap { Kind(rawValue: $0.kind) } }
    public var title = ""
    public var words = ""
    public var minutes = "1"
    public var tell = "fired"
    public var command = ""
    public var when: String?
    public var variables: Set<String> = []
    public private(set) var variableNames: [String]?
    public var tool: ToolDraft?
    public var work: WorkDraft?

    public init(team: TeamRow, original: WakeUpRow? = nil, lead: AgentProfile? = nil,
                servers: [McpServer] = [], toolDefinition: ToolDefinitionRead? = nil, work: WorkDraft? = nil) {
        self.team = team
        self.original = original
        self.work = work
        if case .work(let spec) = original?.spec { self.work?.restore(spec) }
        refreshVariables(lead)
        if let toolDefinition {
            var picker = ToolDraft(fetch: toolDefinition)
            picker.refresh(lead?.id == team.lead ? lead : nil, servers: servers)
            if case .tool(let spec) = original?.spec {
                picker.selectServer(spec.serverId)
                picker.wakeForExisting = spec.wakeForExisting
            }
            tool = picker
        }
        if let original {
            title = original.title
            words = original.words
            minutes = String(original.every)
            tell = original.tell
            if case .command(let spec) = original.spec {
                command = spec.command
                when = spec.when
                variables = Set(spec.variables).intersection(variableNames ?? spec.variables)
            }
        } else {
            when = "nonempty"
        }
    }

    public mutating func refreshVariables(_ lead: AgentProfile?) {
        variableNames = lead?.id == team.lead ? lead?.variables.map { Set($0.map(\.name)).sorted() } : nil
    }

    public static func canEdit(_ row: WakeUpRow, toolEnabled: Bool = false, workEnabled: Bool = false) -> Bool {
        if case .command = row.spec { return row.kind == Kind.command.rawValue }
        if case .tool = row.spec { return toolEnabled && row.kind == Kind.tool.rawValue }
        if case .work = row.spec { return workEnabled && row.kind == Kind.work.rawValue }
        return false
    }

    public func parameters() -> [String: Any]? {
        guard let kind, team.projectId != team.id, team.removedAt == nil, team.paused == nil,
              let every = Int(minutes.trimmingCharacters(in: .whitespaces)), (1...10_080).contains(every),
              Self.fits(title, max: 200), Self.fits(words, max: 20_000),
              kind == .work || ["fired", "found"].contains(tell) else { return nil }
        if let original, (original.projectId != team.projectId || original.team != team.id ||
                          !Self.canEdit(original, toolEnabled: tool != nil, workEnabled: work != nil)) { return nil }
        let spec: [String: Any]
        switch kind {
        case .command:
            guard team.folderNow != nil, Self.fits(command, max: 20_000), let when, ["nonempty", "changed"].contains(when),
                  variables.count <= 32, variables.isSubset(of: Set(variableNames ?? [])) else { return nil }
            spec = ["command": command, "variables": variables.sorted(), "when": when]
        case .tool:
            guard case .tool(let serverId, let tool, let arguments, let wakeForExisting) = tool?.spec,
                  let data = try? JSONEncoder().encode(arguments),
                  let object = try? JSONSerialization.jsonObject(with: data) else { return nil }
            spec = ["serverId": serverId, "tool": tool, "arguments": object, "wakeForExisting": wakeForExisting]
        case .work:
            guard case .work(let list, let events) = work?.spec else { return nil }
            spec = ["list": list, "events": events]
        }
        var wakeup: [String: Any] = [
            "projectId": team.projectId, "team": team.id, "title": title, "words": words,
            "kind": kind.rawValue, "every": every, "tell": kind == .work ? "fired" : tell, "on": true, "spec": spec,
        ]
        if let original { wakeup["id"] = original.id }
        return ["wakeup": wakeup]
    }

    private static func fits(_ text: String, max: Int) -> Bool {
        text.utf16.count <= max && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

public typealias ToolDefinitionRead = @MainActor (_ serverId: String, _ tool: String) async throws -> ToolDefinitionReply

extension LeadWakeDraft {
    public struct ToolDraft {
        public enum Spec: Equatable {
            case tool(serverId: String, tool: String, arguments: [String: JSONValue], wakeForExisting: Bool)
        }

        public struct Choice: Equatable {
            public let id = UUID()
            public let serverId, tool: String
        }

        public private(set) var servers: [McpServer] = []
        public private(set) var serverId: String?
        public private(set) var choice: Choice?
        public private(set) var definition: ToolCheckDefinition?
        public private(set) var refusal: String?
        public var arguments = ""
        public var wakeForExisting = false
        private let fetch: ToolDefinitionRead

        fileprivate init(fetch: @escaping ToolDefinitionRead) { self.fetch = fetch }

        public var tools: [McpServer.Tool] {
            servers.first { $0.id == serverId && $0.status == "connected" }?.tools ?? []
        }

        public mutating func refresh(_ lead: AgentProfile?, servers: [McpServer]) {
            let configured = Set(lead?.mcpServers ?? [])
            self.servers = servers.filter { configured.contains($0.id) }
            if !self.servers.contains(where: { $0.id == serverId }) { selectServer(nil) }
            if let choice, !tools.contains(where: { $0.toolName == choice.tool }) { selectTool(nil) }
        }

        public mutating func selectServer(_ id: String?) {
            let next = servers.first { $0.id == id }?.id
            guard next != serverId else { return }
            serverId = next
            selectTool(nil)
        }

        public mutating func selectTool(_ name: String?) {
            choice = if let serverId, let name, tools.contains(where: { $0.toolName == name }) {
                Choice(serverId: serverId, tool: name)
            } else { nil }
            definition = nil
            refusal = nil
        }

        public func reading(for choice: Choice) -> ToolDefinitionRead? {
            choice == self.choice ? fetch : nil
        }

        public mutating func receive(_ result: Result<ToolDefinitionReply, any Error>, for choice: Choice) {
            guard choice == self.choice else { return }
            switch result {
            case .success(.mac(let definition)): self.definition = definition
            case .success(.device): refusal = "The tool definition is not available."
            case .failure(let error): refusal = error.localizedDescription
            }
        }

        public var argumentRefusal: String? {
            !arguments.isEmpty && argumentObject == nil ? "Enter one JSON object, at most 16 KiB and 8 levels deep." : nil
        }

        public var spec: Spec? {
            guard let choice, definition != nil, let argumentObject else { return nil }
            return .tool(serverId: choice.serverId, tool: choice.tool, arguments: argumentObject, wakeForExisting: wakeForExisting)
        }

        private var argumentObject: [String: JSONValue]? {
            guard let value = try? JSONDecoder().decode(JSONValue.self, from: Data(arguments.utf8)),
                  case .object(let object) = value, Self.fitsDepth(value, levels: 8), !hasTrailingComma else { return nil }
            let encoder = JSONEncoder()
            encoder.outputFormatting = .withoutEscapingSlashes
            guard let data = try? encoder.encode(value), data.count <= 16 * 1024 else { return nil }
            return object
        }

        // Foundation accepts trailing commas even though the argument field takes JSON.
        private var hasTrailingComma: Bool {
            var quoted = false, escaped = false, comma = false
            for byte in arguments.utf8 {
                if quoted {
                    if !escaped && byte == 34 { quoted = false }
                    escaped = !escaped && byte == 92
                } else if byte != 32 && !(9...13).contains(byte) {
                    if comma && (byte == 93 || byte == 125) { return true }
                    quoted = byte == 34
                    comma = byte == 44
                }
            }
            return false
        }

        private static func fitsDepth(_ value: JSONValue, levels: Int) -> Bool {
            switch value {
            case .object(let fields): levels > 0 && fields.values.allSatisfy { fitsDepth($0, levels: levels - 1) }
            case .array(let items): levels > 0 && items.allSatisfy { fitsDepth($0, levels: levels - 1) }
            default: true
            }
        }
    }
}

extension LeadWakeDraft {
    public struct WorkDraft {
        public enum Spec: Equatable { case work(list: String, events: [String]) }

        public enum Event: String, CaseIterable, Decodable {
            case itemOpened, pullOpened, labelAdded

            public var title: String {
                switch self {
                case .itemOpened: "an issue is opened"
                case .pullOpened: "a pull request is opened"
                case .labelAdded: "a label is added"
                }
            }
        }

        public struct List: Identifiable {
            public let id: String
            public let owner: TeamRow
            public let repository: String?
        }

        public let lists: [List]
        public let missingLists: Bool
        public private(set) var list: String?
        public private(set) var events: [String] = []

        public init(team: TeamRow, in project: TeamsRow, local: WorkLists, github: GitHubWorkLists) {
            let rows = project.activeTeams.filter { $0.projectId == team.projectId && $0.id != team.projectId }
            let byID = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            func isUnder(_ row: TeamRow) -> Bool {
                var cursor = row
                var seen: Set<String> = []
                while seen.insert(cursor.id).inserted {
                    if cursor.id == team.id { return true }
                    guard let parent = byID[cursor.above] else { break }
                    cursor = parent
                }
                return false
            }
            var seen: Set<String> = []
            var missing = false
            lists = rows.filter(isUnder).compactMap { owner in
                let id = owner.listNow
                let repository: String?
                let projected: Bool
                switch owner.list {
                case .named("own") where id.hasPrefix("pi2:") && id == (owner.ownedListId ?? "pi2:\(owner.id)"):
                    repository = nil
                    projected = local.lists?[id] != nil
                case .repository(let repo) where id.lowercased() == "gh:\(repo.owner)/\(repo.name)".lowercased():
                    repository = "\(repo.owner)/\(repo.name)"
                    projected = github.lists?[id]?.projectId == team.projectId
                default: return nil  // Inherited lists are not owned here.
                }
                guard projected else { missing = true; return nil }
                guard seen.insert(id).inserted else { return nil }
                return List(id: id, owner: owner, repository: repository)
            }
            missingLists = missing
        }

        public var availableEvents: [Event] {
            guard let selected = lists.first(where: { $0.id == list }) else { return [] }
            return selected.repository == nil ? [.itemOpened] : Event.allCases
        }

        public mutating func selectList(_ id: String?) {
            list = lists.first { $0.id == id }?.id
            let allowed = availableEvents.map(\.rawValue)
            events = events.filter { allowed.contains($0) }
        }

        public mutating func setEvent(_ event: Event, selected: Bool) {
            guard availableEvents.contains(event) else { return }
            events.removeAll { $0 == event.rawValue }
            if selected { events.append(event.rawValue) }
        }

        fileprivate mutating func restore(_ spec: WorkWakeSpec) {
            selectList(spec.list)
            if list != nil { events = spec.events }
        }

        public var spec: Spec? {
            let allowed = availableEvents.map(\.rawValue)
            guard let list, !events.isEmpty, Set(events).count == events.count,
                  events.allSatisfy(allowed.contains) else { return nil }
            return .work(list: list, events: allowed.filter(events.contains))
        }
    }
}

/// The response can end the editor, never change a row; only a committed event can do that.
public enum LeadWakeSave: Equatable {
    case editing, saving, refusal(String), closed

    public mutating func begin(_ draft: LeadWakeDraft, live: Bool) -> (method: String, params: [String: Any])? {
        guard live, self != .saving, self != .closed, let params = draft.parameters() else { return nil }
        self = .saving
        return ("wakeups.save", params)
    }

    public mutating func finish(_ result: Result<JSONValue, any Error>) {
        guard self == .saving else { return }
        switch result {
        case .success: self = .closed
        case .failure(let error): self = .refusal(error.localizedDescription)
        }
    }

    public mutating func cancel() { self = .closed }
}
