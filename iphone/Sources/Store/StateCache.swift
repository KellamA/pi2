import Foundation
import PiModels

/// Nil selection means all projects, including new ones. An explicit selection keeps new projects unwatched.
struct DashboardProjectChoice: Codable, Equatable, Sendable {
    var chosen: Set<String>? = nil
    var order: [String] = []
}

/// The phone's cache (docs/iphone.md 3.6): the last state it saw of its Mac, as the engine's own lines, so that while
/// the Mac is out of reach the same client (EngineKit's `EngineSession`) can be shown it again (`CachedTransport`) and
/// every screen draws it as it was, dated.
///
/// - **The state**: the latest line of each event that replaces what came before it (projects, needs, the library,
///   activity, the board's lists, and every other the engine sends a phone), in the order they first came.
/// - **Conversations**: the newest 300 entries, and the state, of at most 20 conversations, each sent in the last seven
///   days. The engine sends a conversation's lines only while the phone has it open, so these are the ones opened.
///   Entries are kept as the engine sent them, attachments named but not copied ("with no attachments but those shown
///   in them"). Presentation records belong to that same cached conversation, never the picture bytes.
///
/// It keeps no line of what the engine never sends a phone (5.7). Of request answers it keeps only the records from
/// `presented.list`, passed in separately from the engine's events.
struct StateCache: Codable, Equatable, Sendable {
    static let entries = 300
    static let conversationLimit = 20
    static let conversationDays = 7
    /// Events not kept: those the engine never sends a device session (5.7), and `local.progress`, which only changes
    /// `local`.
    static let notKept: Set<String> = ["auth", "computer", "browser", "local", "local.progress", "mcp", "devices", "device"]

    struct Event: Codable, Equatable, Sendable {
        var kind: String
        /// The line as the engine sent it, without its line break.
        var line: String
    }

    struct Conversation: Codable, Equatable, Sendable {
        var id: Int
        /// Each entry as the JSON the engine sent, oldest first: at most the newest 300.
        var items: [String]
        /// The conversation's state as the JSON the engine last sent.
        var state: String
        /// When the Mac last sent a line of it.
        var updatedAt: Date
        /// Optional for caches saved before presentation records were kept with their conversation.
        var presented: [String: PresentationRecord]? = nil
    }

    private(set) var events: [Event] = []
    private(set) var conversations: [Conversation] = []
    /// When the Mac sent the newest line kept here: the date the screens show beside the last state.
    private(set) var heardAt: Date?

    /// Kept inside the cache seal, not among the Mac's lines that the cached transport replays.
    struct SavedDashboard: Codable, Equatable, Sendable {
        let pairing: String
        var choice: DashboardProjectChoice
    }
    var dashboard: SavedDashboard?

    // A choice alone is not a last state for the cached transport to show.
    var isEmpty: Bool { events.isEmpty && conversations.isEmpty }
    var hasContents: Bool { !isEmpty || dashboard != nil }

    /// Takes one line the engine sent, at `date`. True when it changed what is kept.
    @discardableResult
    mutating func take(_ line: Data, at date: Date) -> Bool {
        guard let object = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
              let kind = object["event"] as? String, !Self.notKept.contains(kind) else { return false }
        heardAt = date
        switch kind {
        case "conversation":
            return takeConversation(object, at: date)
        case "conversation.older":
            return takeOlder(object, at: date)
        case "conversation.presented":
            guard let event = try? JSONDecoder().decode(PresentedEvent.self, from: line),
                  let index = conversations.firstIndex(where: { $0.id == event.id }) else { return false }
            var records = conversations[index].presented ?? [:]
            records[event.record.id] = event.record
            return keepPresentations(records, at: index)
        case "library":
            dropUnlistedPresentations(object)
            fallthrough
        default:
            if kind == "projects", dashboard != nil,
               let event = try? JSONDecoder().decode(ProjectsEvent.self, from: line) {
                // Only live channel lines reach take; cached lines replay to the client, not to the store.
                // The Mac sends the full list, so keep places for archived projects but drop deleted or absent ones.
                let existing = Set(event.projects.filter { $0.deletedAt == nil }.map(\.id))
                dashboard?.choice.chosen?.formIntersection(existing)
                dashboard?.choice.order.removeAll { !existing.contains($0) }
            }
            guard let read = String(data: line, encoding: .utf8) else { return false }
            let text = read.trimmingCharacters(in: .newlines)
            if let index = events.firstIndex(where: { $0.kind == kind }) {
                events[index].line = text
            } else {
                events.append(Event(kind: kind, line: text))
            }
            return true
        }
    }

    /// The state's lines, each ending with a line break, in the order they first came.
    var stateLines: Data {
        var data = Data()
        for event in events {
            data.append(Data(event.line.utf8))
            data.append(0x0A)
        }
        return data
    }

    /// Conversation `id` as one line sent from the start (`reset`), with nothing older to ask for, ending with a line
    /// break; nil when it is not kept.
    func conversationLine(_ id: Int) -> Data? {
        guard let conversation = conversations.first(where: { $0.id == id }) else { return nil }
        let text = "{\"event\":\"conversation\",\"id\":\(id),\"reset\":true,\"earlier\":0,\"more\":false,\"items\":["
            + conversation.items.joined(separator: ",") + "],\"state\":" + conversation.state + "}\n"
        return Data(text.utf8)
    }

    func presentations(in id: Int) -> [String: PresentationRecord] {
        conversations.first(where: { $0.id == id })?.presented ?? [:]
    }

    /// Takes a successful list, or an update to that list, for a conversation the phone already keeps.
    @discardableResult
    mutating func keepPresentations(_ records: [String: PresentationRecord], in id: Int) -> Bool {
        guard let index = conversations.firstIndex(where: { $0.id == id }) else { return false }
        return keepPresentations(records, at: index)
    }

    private mutating func keepPresentations(_ records: [String: PresentationRecord], at index: Int) -> Bool {
        if !records.isEmpty, let line = events.first(where: { $0.kind == "library" })?.line,
           let library = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any],
           let listed = Self.libraryIDs(library), !listed.contains(conversations[index].id) { return false }
        let value = records.isEmpty ? nil : records
        guard conversations[index].presented != value else { return false }
        conversations[index].presented = value
        return true
    }

    /// The Mac sends the whole Library and Archive. A deleted conversation is in neither. Also err on the side of
    /// forgetting records of a sub-chat the Mac no longer lists, e.g. when its parent is archived.
    private mutating func dropUnlistedPresentations(_ library: [String: Any]) {
        guard let ids = Self.libraryIDs(library) else { return }
        for index in conversations.indices where !ids.contains(conversations[index].id) {
            conversations[index].presented = nil
        }
    }

    private static func libraryIDs(_ library: [String: Any]) -> Set<Int>? {
        guard let active = library["conversations"] as? [[String: Any]],
              let archived = library["archived"] as? [[String: Any]] else { return nil }
        return Set((active + archived).compactMap { $0["id"] as? Int })
    }

    private struct PresentedEvent: Decodable {
        let id: Int
        let record: PresentationRecord
    }

    /// Leaves out the conversations not sent for seven days, and all but the 20 sent most recently.
    mutating func prune(at date: Date) {
        // Older builds kept one of these by event name, unrelated to the lifetime of its conversation.
        events.removeAll { $0.kind == "conversation.presented" }
        let oldest = date.addingTimeInterval(-Double(Self.conversationDays) * 86_400)
        conversations.removeAll { $0.updatedAt < oldest }
        if conversations.count > Self.conversationLimit {
            conversations.sort { $0.updatedAt > $1.updatedAt }
            conversations.removeLast(conversations.count - Self.conversationLimit)
        }
    }

    // MARK: - Conversations

    private mutating func takeConversation(_ object: [String: Any], at date: Date) -> Bool {
        guard let id = object["id"] as? Int, let state = object["state"], let stateText = Self.text(state) else { return false }
        let items = ((object["items"] as? [Any]) ?? []).compactMap(Self.text)
        let reset = object["reset"] as? Bool ?? false
        if let index = conversations.firstIndex(where: { $0.id == id }) {
            if reset { conversations[index].items = [] }
            conversations[index].items.append(contentsOf: items)
            conversations[index].items = Array(conversations[index].items.suffix(Self.entries))
            conversations[index].state = stateText
            conversations[index].updatedAt = date
        } else {
            // An update with no list sent from the start before it has nothing to go on.
            guard reset else { return false }
            conversations.append(Conversation(id: id, items: Array(items.suffix(Self.entries)), state: stateText, updatedAt: date))
        }
        prune(at: date)
        return true
    }

    /// Entries older than those kept, which the engine sends a long conversation after its newest: only while fewer
    /// than 300 are kept.
    private mutating func takeOlder(_ object: [String: Any], at date: Date) -> Bool {
        guard let id = object["id"] as? Int, let index = conversations.firstIndex(where: { $0.id == id }) else { return false }
        let first = conversations[index].items.first.flatMap(Self.entryID) ?? Int.max
        let older = ((object["items"] as? [Any]) ?? []).filter { (($0 as? [String: Any])?["id"] as? Int ?? Int.max) < first }.compactMap(Self.text)
        let room = Self.entries - conversations[index].items.count
        guard room > 0, !older.isEmpty else { return false }
        conversations[index].items.insert(contentsOf: older.suffix(room), at: 0)
        conversations[index].updatedAt = date
        return true
    }

    private static func text(_ value: Any) -> String? {
        guard JSONSerialization.isValidJSONObject([value]),
              let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .withoutEscapingSlashes]) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private static func entryID(_ text: String) -> Int? {
        ((try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any])?["id"] as? Int
    }
}
