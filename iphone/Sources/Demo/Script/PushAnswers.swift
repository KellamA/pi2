import Foundation

extension DemoScript {
    static let pushes: [String: DemoAnswer] = [
        "pushes.set": { request, world in try DemoPushes.set(request.params, world: world) },
    ]
}

/// A demo world stands in for one device. Its settings and requests to be told about an answer never leave it.
@MainActor
enum DemoPushes {
    private static let settingsKey = "DemoPushes.settings"
    private static let wantedKey = "DemoPushes.wanted"
    private static let switches = ["needs", "limits", "answers"]

    private static func settings(_ world: DemoWorld) -> [String: Any] {
        world.kept[settingsKey] as? [String: Any] ?? [
            "needs": true, "limits": true, "answers": true, "quiet": [String](), "follows": [[String: String]](),
        ]
    }

    static func set(_ params: [String: Any], world: DemoWorld) throws -> [String: Any] {
        for key in params.keys where !switches.contains(key) && key != "project" {
            throw DemoRefusal("Unknown setting: \(key)")
        }
        var next = settings(world)
        for key in switches {
            guard let value = params[key] else { continue }
            guard let on = boolean(value) else { throw DemoRefusal("\(key) is on or off") }
            next[key] = on
        }
        if let value = params["project"] {
            guard let project = value as? [String: Any], project.count == 2,
                  let id = project["id"] as? String, let quiet = boolean(project["quiet"]) else {
                throw DemoRefusal("project is { id, quiet }")
            }
            guard knownProject(id, world: world) else { throw DemoRefusal("Unknown project: \(id.prefix(64))") }
            var quieted = (next["quiet"] as? [String] ?? []).filter { $0 != id && knownProject($0, world: world) }
            if quiet { quieted.append(id) }
            next["quiet"] = quieted
        }
        if !params.isEmpty { world.kept[settingsKey] = next }
        return next
    }

    /// Like the Mac, track one notice per current orchestrator conversation, for the end of its run.
    static func wantAnswer(for conversation: Int, request: DemoRequest, world: DemoWorld) {
        guard boolean(request.params["tellWhenAnswered"]) == true,
              let notice = answerNotice(conversation, world: world), allowsAnswers(notice.projectID, world: world) else { return }
        var wanted = world.kept[wantedKey] as? Set<Int> ?? []
        wanted.insert(conversation)
        world.kept[wantedKey] = wanted
    }

    static func runEnded(_ conversation: Int, world: DemoWorld) {
        var wanted = world.kept[wantedKey] as? Set<Int> ?? []
        guard wanted.remove(conversation) != nil else { return }
        world.kept[wantedKey] = wanted
        guard let notice = answerNotice(conversation, world: world), allowsAnswers(notice.projectID, world: world) else { return }
        world.showAnswerNotice(notice)
    }

    private static func answerNotice(_ conversation: Int, world: DemoWorld) -> DemoAnswerNotice? {
        guard let project = DemoProjects.all(world).first(where: { ($0["conversation"] as? Int) == conversation }),
              !(project["deletedAt"] is NSNumber), let id = project["id"] as? String, let name = project["name"] as? String else { return nil }
        let agent = try? DemoAgents.agent(project["orchestratorId"] as? String, world: world)
        return DemoAnswerNotice(projectID: id, projectName: name, conversationID: conversation, agentName: agent?["name"] as? String)
    }

    private static func knownProject(_ id: String, world: DemoWorld) -> Bool {
        guard let project = DemoProjects.project(id, world: world) else { return false }
        return !(project["deletedAt"] is NSNumber)
    }

    private static func allowsAnswers(_ id: String, world: DemoWorld) -> Bool {
        let settings = settings(world)
        return settings["answers"] as? Bool == true && (settings["quiet"] as? [String])?.contains(id) != true
    }

    private static func boolean(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }
}

struct DemoAnswerNotice: Equatable {
    let projectID: String
    let projectName: String
    let conversationID: Int
    let agentName: String?
}
