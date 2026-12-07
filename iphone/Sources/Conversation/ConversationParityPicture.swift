#if DEBUG
import Foundation

/// Draw the actual composer actions and handoff form in a simulator without needing a tap or a Mac.
enum ConversationParityPicture {
    private static var setting: String? { ProcessInfo.processInfo.environment["PI2_CONVERSATION_PARITY"] }
    static var attach: Bool { setting == "attach" }
    static var handoff: ConversationHandoffPicture? { setting.flatMap(ConversationHandoffPicture.init(rawValue:)) }
}

enum ConversationHandoffPicture: String, Identifiable {
    case choosing, filled
    case unavailable = "out-of-reach"
    var id: Self { self }
}
#endif
