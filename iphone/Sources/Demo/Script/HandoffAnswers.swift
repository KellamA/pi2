import Foundation

extension DemoScript {
    static let handoff: [String: DemoAnswer] = [
        "chat.continueWithAgent": { request, world in
            let source = try request.requireInt("id")
            guard let chat = world.conversations[source] else { throw DemoRefusal("Unknown conversation: \(source)") }
            guard chat.state["chat"] as? Bool == true else { throw DemoRefusal("Only a chat can be continued with an agent") }
            guard chat.state["busy"] as? Bool != true else {
                throw DemoRefusal("The chat is still answering. Wait for it to finish, or stop it, then continue with an agent.")
            }
            guard chat.items.contains(where: { $0["kind"] as? String == "user" }) else {
                throw DemoRefusal("This chat has nothing in it yet to continue from")
            }
            let projectID = try request.requireString("projectId")
            guard let project = DemoProjects.project(projectID, world: world), !(project["deletedAt"] is NSNumber) else {
                throw DemoRefusal("Unknown project: \(projectID)")
            }
            if project["archivedAt"] is NSNumber { throw DemoRefusal(DemoSettings.archived) }
            let orchestrator = project["orchestratorId"] as? String
            let agentID = request.string("agentId") ?? orchestrator
            guard let agent = DemoSettings.agents(world).first(where: { $0["id"] as? String == agentID && $0["projectId"] as? String == projectID && $0["removedAt"] == nil }) else {
                throw DemoRefusal("Choose one of the project's agents to continue with")
            }
            let title = (chat.state["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "From a chat"
            let id: Int
            if agentID == orchestrator {
                id = try (project["conversation"] as? Int) ?? DemoProjects.startFresh(projectID, world: world)
            } else {
                id = try DemoLibrary.startWith(agent, title: title, world: world)
                DemoLibrary.changeRow(id, world: world) { $0["continuedFrom"] = source }
            }
            DemoLibrary.changeRow(source, world: world) { row in
                let destinations = row["continuedIn"] as? [Int] ?? []
                if !destinations.contains(id) { row["continuedIn"] = destinations + [id] }
            }
            let lines = chat.items.compactMap { item -> String? in
                guard let role = item["kind"] as? String, ["user", "assistant"].contains(role), let words = item["text"] as? String else { return nil }
                return "**\(role == "user" ? "The person" : "The chat’s assistant"):**\n\n\(words)"
            }
            let context: [String: Any] = ["kind": "text", "name": "Chat - \(title).md", "text": lines.joined(separator: "\n\n")]
            let attachments = chat.items.flatMap { DemoAttachments.forHandoff(entry: $0["id"] as? Int ?? 0, world: world) }
            DemoReplies.take(.init(submission: world.newSubmissionID(), text: request.string("text") ?? "",
                                   mode: agentID == orchestrator ? "steer" : "queue", attachments: [context] + attachments), in: id, world: world)
            return ["id": id]
        },
    ]
}
