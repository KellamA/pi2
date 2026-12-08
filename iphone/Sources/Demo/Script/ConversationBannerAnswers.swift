import Foundation

extension DemoScript {
    static let conversationBanners: [String: DemoAnswer] = [
        "conversation.compact": { request, world in
            let id = try DemoRuns.carryingOn(request, world: world)
            let details: [String: Any] = ["compaction": ["trigger": "person", "note": request.string("instructions") ?? NSNull()] as [String: Any]]
            DemoConversationBanners.marker("Earlier messages were summarized", details: details, id: id, world: world)
            return [:]
        },
        "conversation.dismissCompactionError": { request, world in
            let id = try request.requireInt("id")
            guard let state = world.conversations[id]?.state else { throw DemoRefusal("Unknown conversation: \(id)") }
            if let failure = request.int("errorId"), failure == state["compactionErrorId"] as? Int {
                world.changeState(of: id) { $0["compactionError"] = NSNull(); $0["compactionErrorId"] = NSNull() }
            }
            return [:]
        },
        "conversation.carryOn": { request, world in
            let id = try DemoRuns.carryingOn(request, world: world)
            let ref = try DemoConversationBanners.model(in: request, world: world)
            let state = world.conversations[id]?.state
            let wait = state?["limitWait"] as? [String: Any]
            let since = request.params["since"] as? NSNumber
            guard let waitingSince = wait?["since"] as? NSNumber,
                  since?.doubleValue == waitingSince.doubleValue || (request.params["since"] == nil && !(state?["sideChat"] is [String: Any])) else {
                throw DemoRefusal("No run is still waiting for a limit that can carry on with that model")
            }
            world.changeState(of: id) { state in
                state["limitWait"] = NSNull()
                state["busy"] = false
                DemoConversationBanners.setAgent(of: &state, model: ref, thinking: nil)
            }
            DemoReplies.carryOn(id, world: world)
            return ["switched": [id]]
        },
    ]
}

/// The demo's banner answers apply to ordinary conversations and side chats alike, in memory only.
@MainActor
enum DemoConversationBanners {
    static func model(in request: DemoRequest, world: DemoWorld) throws -> [String: String] {
        guard let ref = request.params["model"] as? [String: String], offered(ref, world: world) != nil else {
            throw DemoRefusal("That model is not one your Mac offers now. Choose one it offers, or choose it on the Mac.")
        }
        return ref
    }

    static func offered(_ ref: [String: String], world: DemoWorld) -> [String: Any]? {
        (world.event("providers")?["models"] as? [[String: Any]] ?? []).first {
            $0["hidden"] as? Bool != true && $0["provider"] as? String == ref["provider"] && $0["id"] as? String == ref["modelId"]
        }
    }

    static func setAgent(of state: inout [String: Any], model: [String: String]?, thinking: String?) {
        var agent = state["agent"] as? [String: Any] ?? [:]
        agent["model"] = model ?? NSNull()
        agent["thinkingLevel"] = thinking ?? NSNull()
        state["agent"] = agent
    }

    static func marker(_ text: String, details: [String: Any], id: Int, world: DemoWorld) {
        world.append([["id": world.newItemID(), "kind": "marker", "text": text, "details": details]], to: id) { state in
            if var context = state["context"] as? [String: Any] {
                context["used"] = 0
                state["context"] = context
            }
            state["compactionError"] = NSNull()
            state["compactionErrorId"] = NSNull()
        }
    }
}
