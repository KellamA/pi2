import Foundation

/// One label sent separately from pi²'s sentence. Keep the kind open so a newer engine's label doesn't lose the row.
public struct DeviceLogLabel: Decodable, Equatable, Sendable {
    let kind: String
    let value: String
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
    private let logFormat: Int?
    private let action: String?
    private let labels: [DeviceLogLabel]?

    public var actionLine: String { DeviceLogWords.action(format: logFormat, action: action, method: method) }
    public var labelLines: [String] { DeviceLogWords.markedLines(format: logFormat, labels: labels) }
    public var originalWording: String? { logFormat == 1 ? nil : summary }
}

/// The words both apps show for an audit row. Neither uses the legacy summary as pi²'s action.
public enum DeviceLogWords {
    public static func action(format: Int?, action: String?, method: String) -> String {
        if format == 1, let action { return action }
        return legacyActions[method] ?? method
    }

    public static func markedLines(format: Int?, labels: [DeviceLogLabel]?) -> [String] {
        guard format == 1, let labels else { return [] }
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
        "unknown": "A request your Mac does not know",
        "pair": "Paired",
        "attach": "Attached",
        "resume": "Resumed",
        "suspend": "Suspended",
        "leave": "Unpaired itself on the phone",
        "presenceKey": "Offered a new Face ID key",
    ]
}
