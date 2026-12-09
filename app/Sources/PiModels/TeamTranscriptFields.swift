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
