import Foundation

/// What **Send to the Orchestrator** on one of a side chat's messages sends to the project's conversation with its
/// orchestrator (docs/projects.md, 6.7, #1271): the person's own message as it is; an answer as "From the side chat:", a
/// blank line, then the text of the whole turn it ends, as the turn's Copy copies it (the answers between the person's
/// message and the next, tool results passed by). Worked out here from the conversation's entries, not taken from the
/// page, which shows text it does not trust.
public enum SideChatSend {
    /// The line an answer goes under.
    public static let answerHeading = "From the side chat:"

    /// The text to send for `entry`, or nil when it is not a message of the person's or an answer with words, or is not
    /// among `items`.
    public static func text(for entry: Int, in items: [Item]) -> String? {
        let visible = items.filter { $0.kind != "tool" }
        guard let index = visible.firstIndex(where: { $0.id == entry }) else { return nil }
        let item = visible[index]
        switch item.kind {
        case "user":
            return item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : item.text
        case "assistant":
            // From the answer asked for to the end of its turn, and back to the turn's start.
            var end = index
            while end + 1 < visible.count, visible[end + 1].kind == "assistant" { end += 1 }
            var start = index
            while start > 0, visible[start - 1].kind == "assistant" { start -= 1 }
            let words = visible[start...end].map(\.text).filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            guard !words.isEmpty else { return nil }
            return "\(answerHeading)\n\n\(words.joined(separator: "\n\n"))"
        default:
            return nil
        }
    }
}
