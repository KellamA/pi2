import CryptoKit
import Foundation
import PiModels

extension DemoScript {
    static let presented: [String: DemoAnswer] = [
        "presented.list": { request, world in
            let id = try DemoPresentation.conversation(request, world)
            return ["items": DemoPresentation.inConversation(id, world).map { [$0.record] } ?? []]
        },
        "presented.picture": { request, world in
            let id = try DemoPresentation.conversation(request, world)
            guard let presentation = request.string("presentation"), PresentationRecord.isID(presentation) else {
                throw DemoRefusal("presentation must be a presentation's id, such as p2")
            }
            guard let version = DemoPresentation.wholeNumber(request.params["version"]), version >= 1 else {
                throw DemoRefusal("version must be a whole number, from 1")
            }
            guard let item = DemoPresentation.wholeNumber(request.params["item"]), item >= 0 else {
                throw DemoRefusal("item must be a whole number, from 0")
            }
            guard let record = DemoPresentation.inConversation(id, world), record.record["id"] as? String == presentation,
                  let pictures = DemoPresentation.pictures[version], pictures.indices.contains(item) else {
                throw DemoRefusal("This conversation has no such presentation.")
            }
            return ["mimeType": DemoPresentation.mimeType, "data": pictures[item].base64]
        },
    ]
}

/// One presentation seeded alongside the recording, with the same tool entries, need and record a Mac sends for a
/// non-blocking `present` question. Only open conversations get the event when the question is answered.
@MainActor
struct DemoPresentation {
    private static let key = "DemoPresentation"
    private static let presentation = "p1"
    static let needID = "n-demo-present"
    private static let title = "Sign-in screen, three layouts"
    private static let question = "Which one should I build?"
    private static let labels = ["A", "B", "C"]
    private static let captions = ["The familiar form in a card", "The product’s promise beside the form", "Just the fields, with larger type"]
    private static let choices = labels.enumerated().map { ["id": "c\($0.offset + 1)", "label": "Use \($0.element)"] }
    fileprivate static let mimeType = "image/png"

    let conversationID: Int
    var versions: [[String: Any]]
    var record: [String: Any] { ["id": Self.presentation, "versions": versions] }

    fileprivate struct Picture {
        let item: [String: Any]
        let base64: String
    }

    fileprivate static let pictures: [Int: [Picture]] = Dictionary(uniqueKeysWithValues: (1...2).map { version in
        (version, labels.enumerated().map { index, label in
            let image = SignInMockup.draw(item: index, version: version, scale: 0.5)
            let png = image.pngData() ?? Data()
            let sha = SHA256.hash(data: png).map { String(format: "%02x", $0) }.joined()
            return Picture(item: [
                "kind": "picture", "label": label, "caption": captions[index], "name": "mockups/sign-in-\(label.lowercased()).png",
                "mimeType": mimeType, "sha256": sha, "bytes": png.count, "files": 1,
                "width": image.cgImage?.width ?? 0, "height": image.cgImage?.height ?? 0, "snapshot": NSNull(), "drawn": NSNull(),
            ], base64: png.base64EncodedString())
        })
    })

    static func seed(_ world: DemoWorld, now: Date) {
        guard let projects = world.event("projects")?["projects"] as? [[String: Any]],
              let project = projects.first(where: { $0["name"] as? String == "Demo project" }),
              let projectID = project["id"] as? String, let id = project["conversation"] as? Int,
              let row = DemoLibrary.row(id, world: world), world.conversations[id] != nil else { return }
        let at = (now.timeIntervalSince1970 * 1000).rounded()
        let versions: [[String: Any]] = pictures.keys.sorted().map { version in
            ["version": version, "callId": "demo-present-\(version)", "title": title,
             "createdAt": version == 2 ? at : at - 60_000, "items": pictures[version]?.map(\.item) ?? [],
             "question": version == 2 ? ["text": question, "need": needID, "choices": choices, "answer": NSNull()] as [String: Any] : NSNull(),
             "network": ["allowed": false, "changes": []] as [String: Any]]
        }
        world.kept[key] = DemoPresentation(conversationID: id, versions: versions)
        for (index, version) in versions.enumerated() {
            let number = index + 1
            let callID = "demo-present-\(number)"
            let items = pictures[number]?.map { ["path": $0.item["name"] ?? "", "caption": $0.item["caption"] ?? ""] } ?? []
            var arguments: [String: Any] = ["title": title, "items": items]
            let asks = number == 2
            if asks {
                arguments["update"] = presentation
                arguments["question"] = question
                arguments["wait"] = false
            }
            world.append([
                ["id": world.newItemID(), "kind": "user", "text": asks ? "Make the buttons bigger in all three, then I’ll pick." : "Show me three ideas for the sign-in screen."],
                ["id": world.newItemID(), "kind": "assistant", "text": "", "model": "demo-1", "stop": "toolUse",
                 "toolCalls": [["callId": callID, "name": "present", "arguments": arguments]]],
                ["id": world.newItemID(), "kind": "tool", "callId": callID, "name": "present", "isError": false,
                 "text": "Presented \"\(title)\" as \(presentation), version \(number)." + (asks ? "\n\nThe question is under Needs you; the answer comes to you as a message." : ""),
                 "details": version.merging(["presentation": presentation]) { _, id in id }],
            ], to: id)
        }
        let conversationTitle = row["title"] as? String ?? title
        let need: [String: Any] = [
            "id": needID, "kind": "decision", "projectId": projectID, "conversationId": id, "rootConversationId": id,
            "title": conversationTitle, "rootTitle": conversationTitle, "agentId": row["agentId"] ?? NSNull(), "agentName": "Orchestrator",
            "createdAt": at, "blocking": false, "question": question, "choices": choices, "words": true,
            "presentation": ["conversationId": id, "presentation": presentation, "version": 2],
        ]
        world.change("needs") { $0["items"] = ($0["items"] as? [[String: Any]] ?? []) + [need] }
    }

    /// The transcript's tool result stays as it was. A new record supersedes it on the live page and on reopen.
    static func answer(_ needID: String?, choice: String?, words: String?, in id: Int, world: DemoWorld) -> String? {
        guard needID == Self.needID, var current = inConversation(id, world),
              let index = current.versions.indices.last, var question = current.versions[index]["question"] as? [String: Any] else { return nil }
        let said: String
        if let choice, let index = choices.firstIndex(where: { $0["label"] == choice }) {
            question["answer"] = ["chose": choice]
            said = "The person chose \(labels[index])."
        } else if let words {
            question["answer"] = ["words": words]
            said = "The person answered: \(words.trimmingCharacters(in: .whitespacesAndNewlines))"
        } else {
            return nil
        }
        current.versions[index]["question"] = question
        world.kept[key] = current
        if world.opened.contains(id) {
            world.send(DemoWorld.line(["event": "conversation.presented", "id": id, "record": current.record]))
        }
        return said
    }

    fileprivate static func inConversation(_ id: Int, _ world: DemoWorld) -> Self? {
        guard let found = world.kept[key] as? Self, found.conversationID == id else { return nil }
        return found
    }

    fileprivate static func conversation(_ request: DemoRequest, _ world: DemoWorld) throws -> Int {
        guard let id = wholeNumber(request.params["id"]) else { throw DemoRefusal("id must be a conversation's number") }
        guard world.conversations[id] != nil else { throw DemoRefusal("Unknown conversation: \(id)") }
        return id
    }

    /// `Number.isSafeInteger` in the engine: do not accept booleans or silently truncate fractions.
    fileprivate static func wholeNumber(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              abs(number.doubleValue) <= 9_007_199_254_740_991 else { return nil }
        return Int(exactly: number.doubleValue)
    }
}
