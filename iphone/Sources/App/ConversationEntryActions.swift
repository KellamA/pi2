import Foundation
import PiModels

/// A transcript message can name a target, never the words to send, a model to use or a version to select.
enum ConversationEntryShortcut: Equatable {
    case undo(Int), fork(Int), retry(Int), edit(Int), versions(Int?), output(String)
}

/// What the native sheet shows. Captured when opened and compared to the latest conversation again before acting.
enum ConversationEntryTarget: Equatable {
    case undo(ProjectChangeLine), fork(Item), retry(Item), edit(Item), versions(VersionPoint), output(String)

    var title: String {
        switch self {
        case .undo: "Undo"
        case .fork: "Fork from here"
        case .retry: "Try Again"
        case .edit: "Edit"
        case .versions: "Chat versions"
        case .output: "Background output"
        }
    }
}

/// The app's conversation, not fields supplied by the page. The engine checks its current state again on receipt.
struct ConversationEntryContext {
    var items: [Item] = []
    var state: ConversationState?

    func target(_ shortcut: ConversationEntryShortcut) -> ConversationEntryTarget? {
        guard let state else { return nil }
        switch shortcut {
        case .undo(let id):
            return state.projectChanges?.first { $0.id == id && $0.canUndo && !$0.undone }.map(ConversationEntryTarget.undo)
        case .fork(let id):
            guard state.sideChat == nil, state.chat != true else { return nil }
            return entry(id, kind: "assistant").map(ConversationEntryTarget.fork)
        case .retry(let id):
            guard state.chat == true else { return nil }
            return entry(id, kind: "assistant").map(ConversationEntryTarget.retry)
        case .edit(let id):
            guard state.chat == true else { return nil }
            return entry(id, kind: "user").map(ConversationEntryTarget.edit)
        case .versions(let after):
            guard state.chat == true, after == nil || items.contains(where: { $0.id == after }) else { return nil }
            return state.versions?.first { $0.after == after && $0.count > 1 && (0..<$0.count).contains($0.index) }
                .map(ConversationEntryTarget.versions)
        case .output(let id):
            // As on the Mac: only a recorded result, not a command id from an agent's arguments or prose.
            return items.contains { Self.command(in: $0) == id } ? .output(id) : nil
        }
    }

    private func entry(_ id: Int, kind: String) -> Item? {
        items.first { $0.id == id && $0.kind == kind }
    }

    private static func command(in item: Item) -> String? {
        switch (item.kind, item.name) {
        case ("tool", "bash"), ("marker", _): item.details?["background"]?["id"]?.stringValue
        case ("tool", "background"): item.details?["id"]?.stringValue
        default: nil
        }
    }

    func refusal(for opened: ConversationEntryTarget, shortcut: ConversationEntryShortcut, reachable: Bool) -> String? {
        guard reachable else { return "Your Mac is out of reach. Try again when it’s connected." }
        guard target(shortcut) == opened else { return "This entry has changed. Close this sheet and open it again." }
        switch opened {
        case .fork, .retry, .edit:
            if state?.archived == true { return "This conversation is archived. Restore it before making changes." }
        case .versions:
            if state?.busy == true { return "Wait until the answer is finished, or stop it, before going to another version." }
        default:
            break
        }
        return nil
    }
}

struct ConversationEntryRefusal: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

struct OpenedConversationEntry: Identifiable {
    let id = UUID()
    let conversation: Int
    let shortcut: ConversationEntryShortcut
    let target: ConversationEntryTarget

    @MainActor func perform(_ choice: ConversationEntryChoice, in context: ConversationEntryContext, reachable: Bool,
                            models: [ModelRef], call: (String, [String: JSONValue]) async throws -> JSONValue) async throws -> Route? {
        if let refusal = context.refusal(for: target, shortcut: shortcut, reachable: reachable) {
            throw ConversationEntryRefusal(message: refusal)
        }
        guard let operation = choice.operation(for: target, conversation: conversation, models: models) else {
            throw ConversationEntryRefusal(message: "That choice is no longer available.")
        }
        switch operation {
        case .showOutput(let id):
            return .backgroundCommands(output: id)
        case .request(let method, let params):
            let result = try await call(method, params)
            guard case .fork = target else { return nil }
            guard let id = result["id"]?.intValue else {
                throw ConversationEntryRefusal(message: "Your Mac did not return a conversation to open.")
            }
            return .conversation(id)
        }
    }
}

/// The native control supplies the choice. Merely opening the sheet constructs no request.
enum ConversationEntryChoice {
    case undo, fork, retry(ModelRef?), edit(String), step(Int), output

    enum Operation: Equatable {
        case request(String, [String: JSONValue])
        case showOutput(String)
    }

    func operation(for target: ConversationEntryTarget, conversation: Int, models: [ModelRef]) -> Operation? {
        switch (self, target) {
        case (.undo, .undo(let change)):
            return .request("changes.undo", ["id": .number(Double(change.id))])
        case (.fork, .fork(let entry)):
            return .request("conversation.fork", entries(conversation, entry))
        case (.retry(let model), .retry(let entry)):
            var params = entries(conversation, entry)
            if let model {
                guard models.contains(model) else { return nil }
                params["model"] = .object(["provider": .string(model.provider), "modelId": .string(model.modelId)])
            }
            return .request("conversation.retry", params)
        case (.edit(let text), .edit(let entry)):
            guard Self.editRefusal(text, item: entry) == nil else { return nil }
            var params = entries(conversation, entry)
            params["text"] = .string(text)
            return .request("conversation.edit", params)
        case (.step(let direction), .versions(let point)):
            guard direction == -1 || direction == 1, (0..<point.count).contains(point.index + direction) else { return nil }
            return .request("conversation.version", [
                "id": .number(Double(conversation)), "after": point.after.map { .number(Double($0)) } ?? .null,
                "index": .number(Double(point.index + direction)),
            ])
        case (.output, .output(let id)):
            return .showOutput(id)
        default:
            return nil
        }
    }

    static func editRefusal(_ text: String, item: Item) -> String? {
        if let refusal = TypedTextLimit.refusal(text) { return refusal }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           (item.images ?? 0) == 0, item.attachments?.isEmpty != false { return "Write a message before sending." }
        return nil
    }

    private func entries(_ conversation: Int, _ entry: Item) -> [String: JSONValue] {
        ["id": .number(Double(conversation)), "entryId": .number(Double(entry.id))]
    }
}
