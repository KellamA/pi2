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

    public init(team: TeamRow, original: WakeUpRow? = nil, lead: AgentProfile? = nil) {
        self.team = team
        self.original = original
        refreshVariables(lead)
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

    public static func canEdit(_ row: WakeUpRow) -> Bool {
        if case .command = row.spec { return row.kind == Kind.command.rawValue }
        return false
    }

    public func parameters() -> [String: Any]? {
        guard let kind, team.folderNow != nil, team.projectId != team.id, team.removedAt == nil, team.paused == nil,
              let every = Int(minutes.trimmingCharacters(in: .whitespaces)), (1...10_080).contains(every),
              Self.fits(title, max: 200), Self.fits(words, max: 20_000), ["fired", "found"].contains(tell) else { return nil }
        if let original, (original.projectId != team.projectId || original.team != team.id || !Self.canEdit(original)) { return nil }
        // P14 and P15 add their own spec builders. Until then only a command check can be sent.
        guard kind == .command, Self.fits(command, max: 20_000), let when, ["nonempty", "changed"].contains(when),
              variables.count <= 32, variables.isSubset(of: Set(variableNames ?? [])) else { return nil }
        var wakeup: [String: Any] = [
            "projectId": team.projectId, "team": team.id, "title": title, "words": words,
            "kind": kind.rawValue, "every": every, "tell": tell, "on": true,
            "spec": ["command": command, "variables": variables.sorted(), "when": when],
        ]
        if let original { wakeup["id"] = original.id }
        return ["wakeup": wakeup]
    }

    private static func fits(_ text: String, max: Int) -> Bool {
        text.utf16.count <= max && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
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
