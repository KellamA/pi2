import Foundation

extension DemoScript {
    static let sideChat: [String: DemoAnswer] = [
        "engine.info": { _, _ in ["sideChat": 2] },
        "sideChat.open": { request, world in
            guard let project = request.string("projectId") else { throw DemoRefusal("projectId must be a project's id") }
            return try DemoSideChats.open(project, world: world)
        },
    ]
}

/// The demo keeps choices by project, apart from its conversations, so a new side chat finds them after Put Away.
@MainActor
enum DemoSideChats {
    private struct Choice {
        var model: [String: String]?
        var thinking: String?
    }

    private static let choicesKey = "DemoSideChats.choices"
    private static let lastKey = "DemoSideChats.last"

    static func replyEnding(for id: Int, in world: DemoWorld) -> String? {
        guard project(of: id, world: world) != nil else { return nil }
        return "In the demo nothing reaches a Mac. A side chat can read about the project but changes nothing. The orchestrator is not told what you ask here."
    }

    /// These answers are only for side chats. An ordinary conversation still uses its own demo script.
    static func answer(for request: DemoRequest, in world: DemoWorld) -> DemoAnswer? {
        guard let id = request.int("id"), let project = project(of: id, world: world) else { return nil }
        switch request.method {
        case "conversation.archive": return { _, world in putAway(id, project: project, world: world); return [:] }
        case "conversation.configure": return { request, world in try configure(request, id: id, project: project, world: world); return [:] }
        case "conversation.compact": return { request, world in
            _ = try DemoRuns.carryingOn(request, world: world)
            let details: [String: Any] = ["compaction": ["trigger": "person", "note": request.string("instructions") ?? NSNull()] as [String: Any]]
            marker("Earlier messages were summarized", details: details, id: id, world: world)
            return [:]
        }
        case "conversation.reset": return { request, world in
            _ = try DemoRuns.carryingOn(request, world: world)
            marker("Context reset", details: ["note": request.string("note") ?? NSNull()], id: id, world: world)
            return [:]
        }
        case "conversation.dismissCompactionError": return { request, world in
            if let failure = request.int("errorId"), failure == world.conversations[id]?.state["compactionErrorId"] as? Int {
                world.changeState(of: id) { $0["compactionError"] = NSNull(); $0["compactionErrorId"] = NSNull() }
            }
            return [:]
        }
        case "conversation.carryOn": return { request, world in
            _ = try DemoRuns.carryingOn(request, world: world)
            let ref = try model(in: request, world: world)
            guard let wait = world.conversations[id]?.state["limitWait"] as? [String: Any],
                  let since = request.params["since"] as? NSNumber, (wait["since"] as? NSNumber)?.doubleValue == since.doubleValue else {
                throw DemoRefusal("No run is still waiting for a limit that can carry on with that model")
            }
            world.changeState(of: id) { state in
                state["limitWait"] = NSNull()
                state["busy"] = false
                setAgent(of: &state, model: ref, thinking: nil)
            }
            DemoReplies.carryOn(id, world: world)
            return ["switched": [id]]
        }
        case "abort": return { _, world in
            stop(id, world: world)
            return [:]
        }
        default: return nil // Submit, Continue, and Withdraw use the demo's usual replies and queue.
        }
    }

    static func open(_ project: String, world: DemoWorld) throws -> [String: Any] {
        guard let row = DemoProjects.project(project, world: world), !(row["deletedAt"] is NSNumber) else {
            throw DemoRefusal("Unknown project: \(project)")
        }
        guard !(row["archivedAt"] is NSNumber) else { throw DemoRefusal(DemoSettings.archived) }
        if let id = world.conversations.keys.first(where: { self.project(of: $0, world: world) == project && !DemoLibrary.isArchived($0, world: world) }) {
            return ["id": id, "made": false]
        }
        let id = world.newItemID()
        var state = DemoLibrary.newState(title: "Side chat", chat: false, agent: ["access": "read"], project: nil)
        state["sideChat"] = ["projectId": project]
        world.make(id, state: state)
        readChoice(for: id, project: project, world: world)
        return ["id": id, "made": true]
    }

    private static func project(of id: Int, world: DemoWorld) -> String? {
        (world.conversations[id]?.state["sideChat"] as? [String: String])?["projectId"]
    }

    private static func model(in request: DemoRequest, world: DemoWorld) throws -> [String: String] {
        guard let ref = request.params["model"] as? [String: String], offered(ref, world: world) != nil else {
            throw DemoRefusal("That model is not one your Mac offers now. Choose one it offers, or choose it on the Mac.")
        }
        return ref
    }

    private static func offered(_ ref: [String: String], world: DemoWorld) -> [String: Any]? {
        (world.event("providers")?["models"] as? [[String: Any]] ?? []).first {
            $0["hidden"] as? Bool != true && $0["provider"] as? String == ref["provider"] && $0["id"] as? String == ref["modelId"]
        }
    }

    private static func configure(_ request: DemoRequest, id: Int, project: String, world: DemoWorld) throws {
        guard !DemoLibrary.isArchived(id, world: world) else {
            throw DemoRefusal("This side chat is put away: choose the model in its project's open side chat.")
        }
        var choices = world.kept[choicesKey] as? [String: Choice] ?? [:]
        var choice = choices[project] ?? Choice()
        if request.params["model"] != nil { choice.model = try model(in: request, world: world) }
        if let value = request.params["thinkingLevel"] {
            let next = (world.conversations[id]?.state["sideChatModel"] as? [String: Any])?["next"] as? [String: Any]
            let ref = choice.model ?? next.map { ["provider": $0["provider"] as? String ?? "", "modelId": $0["modelId"] as? String ?? ""] }
            if let level = value as? String, let ref, let model = offered(ref, world: world),
               !(model["thinkingLevels"] as? [String] ?? []).contains(level) {
                throw DemoRefusal("\(model["name"] ?? ref["modelId"] ?? "The model") has no thinking level “\(level)”.")
            }
            choice.thinking = value as? String
        }
        choices[project] = choice
        world.kept[choicesKey] = choices
        if request.params["model"] != nil { world.kept[lastKey] = choice }
        for id in world.conversations.keys {
            if let project = self.project(of: id, world: world), !DemoLibrary.isArchived(id, world: world) {
                readChoice(for: id, project: project, world: world)
            }
        }
    }

    private static func readChoice(for id: Int, project: String, world: DemoWorld) {
        let choice = (world.kept[choicesKey] as? [String: Choice])?[project]
        let last = world.kept[lastKey] as? Choice
        let row = DemoProjects.project(project, world: world)
        let orchestrator = DemoSettings.agents(world).first { $0["id"] as? String == row?["orchestratorId"] as? String }
        let model = orchestrator?["model"] as? [String: String] ?? world.event("providers")?["defaultModel"] as? [String: String]
        let candidates = [("project", choice?.model, nil), ("last", last?.model, last?.thinking), ("orchestrator", model, orchestrator?["thinkingLevel"] as? String)]
        var from = "none"
        var gone: [String: String]?
        var next: [String: Any]?
        for (source, model, thinking) in candidates {
            guard let model else { continue }
            guard let offer = offered(model, world: world) else { if gone == nil { gone = model }; continue }
            from = source
            let levels = offer["thinkingLevels"] as? [String] ?? []
            let level = [choice?.thinking, thinking].compactMap { $0 }.first { levels.contains($0) }
            next = ["provider": model["provider"] ?? "", "modelId": model["modelId"] ?? "", "thinkingLevel": level ?? NSNull()]
            break
        }
        world.changeState(of: id) { state in
            state["sideChatModel"] = ["from": from, "gone": gone ?? NSNull(), "next": next ?? NSNull()] as [String: Any]
            if state["busy"] as? Bool != true {
                let model = next.map { ["provider": $0["provider"] as? String ?? "", "modelId": $0["modelId"] as? String ?? ""] }
                setAgent(of: &state, model: model, thinking: next?["thinkingLevel"] as? String)
            }
        }
    }

    private static func setAgent(of state: inout [String: Any], model: [String: String]?, thinking: String?) {
        var agent = state["agent"] as? [String: Any] ?? [:]
        agent["model"] = model ?? NSNull()
        agent["thinkingLevel"] = thinking ?? NSNull()
        state["agent"] = agent
    }

    private static func stop(_ id: Int, world: DemoWorld) {
        let queued = world.conversations[id]?.state["queued"] as? [[String: Any]] ?? []
        for item in queued {
            if let submission = item["id"] as? Int { DemoReplies.withdraw(submission, world: world) }
        }
        DemoRuns.stop(id, world: world)
    }

    private static func putAway(_ id: Int, project: String, world: DemoWorld) {
        guard !DemoLibrary.isArchived(id, world: world) else { return }
        stop(id, world: world)
        var row = DemoLibrary.newRow(id, title: "Side chat", agentId: nil, parent: nil, projectId: nil, chat: false, now: world.now)
        row["archivedAt"] = world.now
        row["subChats"] = 0
        row["sideChat"] = ["projectId": project]
        world.change("library") { $0["archived"] = [row] + DemoLibrary.archivedRows(world) }
        world.changeState(of: id) { $0["archived"] = true; $0["sideChatModel"] = NSNull() }
    }

    private static func marker(_ text: String, details: [String: Any], id: Int, world: DemoWorld) {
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
