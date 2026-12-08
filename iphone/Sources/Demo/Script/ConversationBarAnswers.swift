import Foundation

/// What a conversation's bar asks of the demo (#1358), answered as the engine answers it (`conversationevents.ts`
/// `conversation.export`, `main.ts` `conversation.configure`): the transcript as Markdown or JSON, and a chat's web switch,
/// model and thinking. `ConversationBannerAnswers` answers Summarise; a fresh context and a fork are still refused.
extension DemoScript {
    static let conversationBar: [String: DemoAnswer] = [
        "conversation.export": { request, world in
            let id = try request.requireInt("id")
            guard let conversation = world.conversations[id] else { throw DemoRefusal("Unknown conversation: \(id)") }
            let row = DemoLibrary.rows(world).first { ($0["id"] as? NSNumber)?.intValue == id }
            let title = row?["title"] as? String ?? ""
            let agent = DemoSettings.agents(world).first { $0["id"] as? String == row?["agentId"] as? String }?["name"] as? String
            let shown = conversation.items.filter { ["user", "assistant", "marker"].contains($0["kind"] as? String) }
            if request.string("format") == "json" {
                let object: [String: Any] = ["title": title, "agent": agent ?? NSNull(), "chat": row?["chat"] as? Bool ?? false,
                                             "exportedAt": ISO8601DateFormatter().string(from: Date()), "items": shown]
                let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
                return ["text": String(decoding: data, as: UTF8.self)]
            }
            // The engine's Markdown, without the tool calls the demo's recording keeps.
            var lines = ["# \(title.isEmpty ? "Conversation" : title)", ""]
            for item in shown {
                let text = item["text"] as? String ?? ""
                switch item["kind"] as? String {
                case "user": lines += ["## You", "", text, ""]
                case "marker": lines += ["*\(text)*", ""]
                default: if !text.isEmpty { lines += ["## \(agent ?? "Assistant")", "", text, ""] }
                }
            }
            return ["text": lines.joined(separator: "\n")]
        },
        "conversation.configure": { request, world in
            let id = try request.requireInt("id")
            guard let state = world.conversations[id]?.state else { throw DemoRefusal("Unknown conversation: \(id)") }
            if let web = request.params["web"] {
                guard DemoSettings.isBool(web), let on = web as? Bool else { throw DemoRefusal("web must be true or false") }
                guard state["chat"] as? Bool == true else { throw DemoRefusal("Only a chat has a web switch") }
                world.changeState(of: id) { $0["web"] = on }
            }
            if let model = request.params["model"] as? [String: Any] {
                guard DemoSettings.knownModel(model, in: world) else { throw DemoRefusal("Unknown model: \(model["provider"] ?? "")/\(model["modelId"] ?? "")") }
                world.changeState(of: id) { state in
                    var agent = state["agent"] as? [String: Any] ?? [:]
                    agent["model"] = ["provider": model["provider"] ?? "", "modelId": model["modelId"] ?? ""]
                    state["agent"] = agent
                }
            }
            if let level = request.params["thinkingLevel"] as? String {
                world.changeState(of: id) { state in
                    var agent = state["agent"] as? [String: Any] ?? [:]
                    agent["thinkingLevel"] = level
                    state["agent"] = agent
                }
            }
            return [:]
        },
    ]
}
