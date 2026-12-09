import Foundation

/// A new optional slot must not make an older envelope unreadable. Omission and unreadable data are not a grant.
@propertyWrapper
public struct TeamEventField<Value: Codable & Equatable & Sendable>: Codable, Equatable, Sendable {
    public var wrappedValue: Value?

    public init(wrappedValue: Value?) { self.wrappedValue = wrappedValue }

    public init(from decoder: Decoder) throws {
        wrappedValue = try? Value(from: decoder)
    }

    public func encode(to encoder: Encoder) throws {
        try wrappedValue.encode(to: encoder)
    }
}

extension KeyedDecodingContainer {
    func decode<T>(_ type: TeamEventField<T>.Type, forKey key: Key) throws -> TeamEventField<T> {
        try decodeIfPresent(type, forKey: key) ?? TeamEventField(wrappedValue: nil)
    }
}

extension KeyedEncodingContainer {
    mutating func encode<T>(_ field: TeamEventField<T>, forKey key: Key) throws {
        try encodeIfPresent(field.wrappedValue, forKey: key)
    }
}

public struct TeamLeadRef: Codable, Equatable, Sendable {
    public let teamId: String
    public let current: Bool

    private enum CodingKeys: String, CodingKey { case teamId, current }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        teamId = try fields.decode(String.self, forKey: .teamId)
        guard !teamId.isEmpty else { throw fields.teamInvalid(.teamId) }
        current = try fields.decode(Bool.self, forKey: .current)
    }
}

public struct TeamLookOverRef: Codable, Equatable, Sendable {
    public let watcher: String

    private enum CodingKeys: String, CodingKey { case watcher }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        watcher = try fields.decode(String.self, forKey: .watcher)
        guard !watcher.isEmpty else { throw fields.teamInvalid(.watcher) }
    }
}

/// Standing is an ordered reading of engine fences, not permission to write or fork.
public enum TeamReadOnlyReason: RawRepresentable, Codable, Equatable, Sendable {
    case previewOff, lookOver, frozen, removedLead, earlierLead, outsideText, watcher
    case unknown(String)

    public init(rawValue: String) {
        self = switch rawValue {
        case "previewOff": .previewOff
        case "lookOver": .lookOver
        case "frozen": .frozen
        case "removedLead": .removedLead
        case "earlierLead": .earlierLead
        case "outsideText": .outsideText
        case "watcher": .watcher
        default: .unknown(rawValue)
        }
    }

    public var rawValue: String {
        switch self {
        case .previewOff: "previewOff"
        case .lookOver: "lookOver"
        case .frozen: "frozen"
        case .removedLead: "removedLead"
        case .earlierLead: "earlierLead"
        case .outsideText: "outsideText"
        case .watcher: "watcher"
        case .unknown(let reason): reason
        }
    }
}

public struct TeamHandoffLink: Equatable, Sendable {
    public let handoff, message: String

    init?(_ details: JSONValue?) {
        guard let handoff = details?["handoff"]?.stringValue, !handoff.isEmpty,
              let message = details?["message"]?.stringValue, !message.isEmpty else { return nil }
        self.handoff = handoff
        self.message = message
    }
}

public struct TeamWakeLink: Codable, Equatable, Sendable {
    public enum Kind: RawRepresentable, Codable, Equatable, Sendable {
        case message, report, ask, cancel, unknown(String)

        public init(rawValue: String) {
            self = switch rawValue {
            case "message": .message
            case "report": .report
            case "ask": .ask
            case "cancel": .cancel
            default: .unknown(rawValue)
            }
        }

        public var rawValue: String {
            switch self {
            case .message: "message"
            case .report: "report"
            case .ask: "ask"
            case .cancel: "cancel"
            case .unknown(let kind): kind
            }
        }
    }

    public enum Outcome: RawRepresentable, Codable, Equatable, Sendable {
        case done, failed, blocked, progress, unknown(String)

        public init(rawValue: String) {
            self = switch rawValue {
            case "done": .done
            case "failed": .failed
            case "blocked": .blocked
            case "progress": .progress
            default: .unknown(rawValue)
            }
        }

        public var rawValue: String {
            switch self {
            case .done: "done"
            case .failed: "failed"
            case .blocked: "blocked"
            case .progress: "progress"
            case .unknown(let outcome): outcome
            }
        }
    }

    public let message: String
    public let kind: Kind
    public let from: String
    public let handoff: String?
    public let outcome: Outcome?
    /// The sending agent's words as delivered, only for an unlinked message or report.
    public let text: String?

    private enum CodingKeys: String, CodingKey { case message, kind, from, handoff, outcome, text }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        message = try fields.decode(String.self, forKey: .message)
        guard !message.isEmpty else { throw fields.teamInvalid(.message) }
        kind = try fields.decode(Kind.self, forKey: .kind)
        guard !kind.rawValue.isEmpty else { throw fields.teamInvalid(.kind) }
        from = try fields.decode(String.self, forKey: .from)
        guard !from.isEmpty else { throw fields.teamInvalid(.from) }
        // Absent is not an unlinked message: the producer must send explicit null.
        handoff = try fields.decode(String?.self, forKey: .handoff)
        guard handoff?.isEmpty != true else { throw fields.teamInvalid(.handoff) }
        let reported = try fields.teamOptional(Outcome.self, .outcome)
        guard reported?.rawValue.isEmpty != true else { throw fields.teamInvalid(.outcome) }
        outcome = kind == .report ? reported : nil
        let delivered = try fields.teamOptional(String.self, .text)
        if let delivered, !(1...20_000).contains(delivered.utf16.count) { throw fields.teamInvalid(.text) }
        text = handoff == nil && (kind == .message || kind == .report) ? delivered : nil
    }

    public func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(message, forKey: .message)
        try fields.encode(kind, forKey: .kind)
        try fields.encode(from, forKey: .from)
        try fields.encode(handoff, forKey: .handoff)
        try fields.encodeIfPresent(outcome, forKey: .outcome)
        try fields.encodeIfPresent(text, forKey: .text)
    }
}

public struct TeamLoopLink: Codable, Equatable, Sendable {
    public enum Kind: RawRepresentable, Codable, Equatable, Sendable {
        case exchange, unknown(String)

        public init(rawValue: String) { self = rawValue == "exchange" ? .exchange : .unknown(rawValue) }

        public var rawValue: String {
            switch self {
            case .exchange: "exchange"
            case .unknown(let kind): kind
            }
        }
    }
    public let kind: Kind
    public let notice: String

    private enum CodingKeys: String, CodingKey { case kind, notice }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        kind = try fields.decode(Kind.self, forKey: .kind)
        // Check streaks are line-only; other future kinds may be read but are not exchange links.
        guard !kind.rawValue.isEmpty, kind.rawValue != "check" else { throw fields.teamInvalid(.kind) }
        notice = try fields.decode(String.self, forKey: .notice)
        guard !notice.isEmpty else { throw fields.teamInvalid(.notice) }
    }
}

struct TeamOutsideText: Codable, Equatable, Sendable {
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        guard try value.decode(Bool.self) else {
            throw DecodingError.dataCorruptedError(in: value, debugDescription: "Not an outside-text marker")
        }
    }

    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        try value.encode(true)
    }
}

/// Only the reserved client metadata, not the original wake input or `details.wake`.
struct TeamEntryData: Codable, Equatable, Sendable {
    struct Slot: Codable, Equatable, Sendable {
        let kind: String
        let team: TeamWakeLink

        private enum CodingKeys: String, CodingKey { case kind, team }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            kind = try fields.decode(String.self, forKey: .kind)
            guard kind == "team" else { throw fields.teamInvalid(.kind) }
            team = try fields.decode(TeamWakeLink.self, forKey: .team)
        }
    }

    let items: [Slot]?
    let loop: TeamLoopLink?
    private enum CodingKeys: String, CodingKey { case items, loop }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        items = fields.teamRows(Slot.self, forKey: .items)
        loop = try? fields.decode(TeamLoopLink.self, forKey: .loop)
    }
}
