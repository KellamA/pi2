import Foundation

/// One label sent separately from pi²'s sentence. Keep the kind open so a newer engine's label doesn't lose the row.
public struct DeviceLogLabel: Decodable, Equatable, Sendable {
    let kind: String
    let value: String
}

/// An absent or null marker decodes as nil; a present marker must not fall back to legacy wording.
public enum DeviceLogFormat: Decodable, Equatable, Sendable {
    case v1, unknown

    public init(from decoder: Decoder) throws {
        self = (try? decoder.singleValueContainer().decode(Int.self)) == 1 ? .v1 : .unknown
    }
}

/// The Mac's row from `devices.log` (4.4). The phone has its own projection and never needs this row's stored summary.
public struct DeviceLogEntry: Decodable, Equatable, Sendable {
    public let at: Double
    public let path: String
    private let method: String
    private let summary: String
    public let presence: Bool
    public let outcome: String
    public let why: String?
    /// Refusals of the same request for the same reason within a minute: how many, and the last one's time (#776).
    public let count: Int?
    public let lastAt: Double?
    private let logFormat: DeviceLogFormat?
    private let action: String?
    private let labels: [DeviceLogLabel]?

    public var actionLine: String { DeviceLogWords.action(format: logFormat, action: action, method: method) }
    public var labelLines: [String] { DeviceLogWords.markedLines(format: logFormat, labels: labels) }
    public var originalWording: String? { logFormat == nil ? summary : nil }
}

/// The words both apps show for an audit row. Neither uses the legacy summary as pi²'s action.
public enum DeviceLogWords {
    public enum Outcome {
        case done, refused, failed, waiting(String), notKnown(String)

        public var isNeutral: Bool {
            switch self {
            case .done, .waiting: true
            case .refused, .failed, .notKnown: false
            }
        }
    }

    public static func outcome(_ outcome: String, why: String?) -> Outcome {
        switch outcome {
        case "done": return .done
        case "refused": return .refused
        case "failed": return .failed
        case "asked": return .waiting("Waiting for the Mac to finish.")
        case "unknown":
            if let why, ["Not known: the Mac stopped.", "Not known: the Mac could not save the outcome."].contains(why) {
                return .notKnown(why)
            }
            return .notKnown("Not known.")
        default: return .notKnown("Not known.")
        }
    }

    public static func action(format: DeviceLogFormat?, action: String?, method: String) -> String {
        if format == .v1, let action { return action }
        return legacyActions[method] ?? (format == .unknown ? unknownAction : method)
    }

    public static func markedLines(format: DeviceLogFormat?, labels: [DeviceLogLabel]?) -> [String] {
        guard format == .v1, let labels else { return [] }
        return labels.prefix(4).compactMap { label in
            headings[label.kind].map { "\($0): \(label.value)" }
        }
    }

    private static let headings = [
        "projectName": "Project's own name at the time",
        "conversationTitle": "Conversation title at the time",
        "requestedTitle": "Title sent by the phone",
        "model": "Model sent by the phone",
        "thinking": "Thinking level sent by the phone",
        "foldersAdded": "Folders it may read, added",
        "foldersRemoved": "Folders it may read, removed",
        "projectFolder": "Project folder chosen on the phone",
        "filePath": "File path sent by the phone",
        "device": "Device name",
        "replacedDevice": "Replaced device name",
    ]

    private static let unknownAction = "A request your Mac does not know"

    /// The phone's existing words for requests and for lifecycle rows as the engine projects them (4.4).
    private static let legacyActions = [
        "submit": "Sent a message",
        "continue": "Continued",
        "abort": "Stopped a conversation",
        "withdraw": "Took back a message",
        "conversation.create": "Started a conversation",
        "conversation.export": "Exported a conversation",
        "conversation.rename": "Renamed a conversation",
        "conversation.pin": "Pinned a conversation",
        "conversation.archive": "Archived a conversation",
        "conversation.unarchive": "Restored a conversation",
        "conversation.delete": "Deleted a conversation",
        "conversation.configure": "Changed a conversation’s settings",
        "conversation.compact": "Summarised a conversation",
        "conversation.reset": "Started a conversation afresh",
        "conversation.fork": "Forked a conversation",
        "conversation.retry": "Tried an answer again",
        "conversation.edit": "Edited a message",
        "inbox.decide": "Answered an approval",
        "inbox.answer": "Answered a question",
        "needs.answer": "Answered under Needs you",
        "agents.save": "Changed an agent’s settings",
        "agents.allowEverything": "Changed Allow everything",
        "github.merge": "Merged a pull request",
        "github.sendBack": "Sent back a pull request",
        "work.create": "Filed work",
        "work.act": "Acted on work",
        "files.preview": "Showed a file",
        "projects.create": "Made a project",
        "projects.set": "Changed a project’s settings",
        "schedules.save": "Saved a schedule",
        "pushes.set": "Changed its notifications",
        "pushes.follow": "Changed a Live Activity",
        "settings.setAgentDefault": "Chose the default model for new agents",
        "devices.forgetSelf": "Unpaired itself",
        "unknown": unknownAction,
        "pair": "Paired",
        "attach": "Attached",
        "resume": "Resumed",
        "suspend": "Suspended",
        "leave": "Unpaired itself on the phone",
        "presenceKey": "Offered a new Face ID key",
    ]
}
