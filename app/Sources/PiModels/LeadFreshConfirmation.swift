#if DEBUG || PI2_DEVELOPMENT
/// The ids the person was asked with (29.6). Only the engine can check them in the same commit as Start Fresh.
public struct LeadFreshConfirmation: Equatable, Sendable {
    public let teamId: String
    public let conversation: Int
    public let lead: String

    public init?(team: TeamRow) {
        guard team.paused == nil, team.removedAt == nil, let conversation = team.conversation, conversation > 0,
              !team.id.isEmpty, !team.lead.isEmpty else { return nil }
        teamId = team.id
        self.conversation = conversation
        lead = team.lead
    }

    public var parameters: [String: Any] {
        ["teamId": teamId, "conversation": conversation, "lead": lead]
    }

    public static func request(_ confirmed: Self?, in live: TeamRow?) -> (method: String, parameters: [String: Any])? {
        guard let confirmed, let live, live.id == confirmed.teamId, Self(team: live) != nil else { return nil }
        // Never update the captured conversation or lead. A stale confirmation must get the engine's refusal.
        return ("teams.startFresh", confirmed.parameters)
    }

    public func refusal(_ engineWords: String, in live: TeamRow?) -> String? {
        live?.id == teamId ? engineWords : nil
    }
}

/// Presentation for 29.6; no subscription is opened for tokens the app hasn't already received.
public enum LeadConversationFacts {
    public static func tokens(team: TeamRow, context: (Int) -> ContextSize?) -> String? {
        team.conversation.flatMap(context).map { "\($0.used.formatted()) tokens" }
    }

    public static func timing(_ team: TeamRow) -> String {
        switch team.startsFresh?.every {
        case nil: "Start fresh by itself: off"
        case "day": "Start fresh by itself: each day at 04:00"
        case "week": "Start fresh by itself: each Monday at 04:00"
        default: "Start fresh by itself: timing unavailable"
        }
    }

    public static func earlierLabel(_ team: TeamRow) -> String {
        switch team.earlier.count {
        case 0: "No earlier conversations"
        case 1: "1 earlier conversation ›"
        case let count: "\(count) earlier conversations ›"
        }
    }

    /// Open a conversation the engine keeps read-only, not a draft or today's conversation.
    public static func openEarlier(_ id: Int, in live: TeamRow?, open: (Int, String) -> Void) {
        guard let live, live.removedAt == nil, id != live.conversation, live.earlier.contains(id) else { return }
        open(id, live.projectId)
    }
}
#endif
