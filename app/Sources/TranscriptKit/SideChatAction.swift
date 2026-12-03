import Foundation

/// What the page posts of a project's side chat (docs/projects.md, 6.7, #1271), checked before it is believed as
/// `TranscriptAction` checks the rest. Apart from `TranscriptAction`, whose every case the phone's page answers: the side
/// chat is the Mac's alone for now, and the phone's page is never told it shows one.
public enum SideChatAction: Equatable {
    /// Send to the Orchestrator on one of a side chat's messages, by its entry: the person's own message, or the answer
    /// that ends a turn. The text sent is the app's to work out from the entries, never the page's.
    case sendToOrchestrator(entry: Int)
    /// A right-click on one of a side chat's messages, by its entry, after the right-click's `fileMenu`: Send to the
    /// Orchestrator goes in the menu WebKit is about to show.
    case messageMenu(entry: Int)

    public init?(message body: Any) {
        guard let body = body as? [String: Any], let type = body["type"] as? String,
              type == "sendToOrchestrator" || type == "messageMenu" else { return nil }
        // JavaScript numbers arrive as NSNumber; a fraction, a Boolean or anything out of range is not an entry.
        guard let number = body["entry"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.rounded() == number.doubleValue, abs(number.doubleValue) < 9_007_199_254_740_992 else { return nil }
        self = type == "messageMenu" ? .messageMenu(entry: number.intValue) : .sendToOrchestrator(entry: number.intValue)
    }
}
