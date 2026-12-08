
import Foundation

/// What the demo mode answers, and how (docs/iphone.md 9.4; docs/iphone-app.md, "The demo mode"). `DemoTransport` hands
/// each request the screens send to the answer of its method here, which reads and changes `DemoWorld`, the recording as
/// it stands, and answers as the engine would: a result, or a refusal in the engine's words. A request no answer here
/// takes is refused with a line saying the demo does not do it, and changes nothing.
///
/// Each feature keeps its answers in a file of its own in this folder, as a table by method, and adds one line to
/// `features` below. Answers do what the engine does, in the shape it does it: they never invent a kind of result or event
/// the engine does not send.
@MainActor
enum DemoScript {
    /// Every feature's answers. A screen's issue that needs one more adds its table here, in a line of its own.
    static let features: [[String: DemoAnswer]] = [
        conversations,  // Script/ConversationAnswers.swift (#684, #687): open, close, shown, older, submit, abort, withdraw,
                        // continue, conversation.image
        needs,          // Script/NeedsAnswers.swift (#684, #686): needs.list, needs.answer, inbox.decide, inbox.answer
        handoff,        // Script/HandoffAnswers.swift (#1361): chat.continueWithAgent
        presented,      // Script/PresentedAnswers.swift (#1319): presented.list, presented.picture
        library,        // Script/LibraryAnswers.swift (#685, #687): conversation.create (a chat), .pin, .archive, .unarchive,
                        // search
        projects,       // Script/ProjectAnswers.swift (#685, #688): projects.set, .rename, .archive, .startFresh, .watch
        usage,          // Script/UsageAnswers.swift (#697): usage.setBudget, limits.refresh
        settings,       // Script/SettingsAnswers.swift (#697): a project's repository, projects.delete; agents.save; the app's
                        // settings; schedules
        board,          // Script/BoardAnswers.swift (#696): projects.rules.*, memory.add/.edit/.delete/.setEnabled,
                        // agents.allowEverything (off), branches.refresh
        work,           // Script/WorkAnswers.swift (#694): work.list, work.create, work.act
        conversationsScreens, // Script/ConversationsAnswers.swift (#698): conversation.rename, .delete, settings.setAutoArchive,
                        // background.output, .stop, files.preview, projects.unarchive, .restoreConversation, .folders, .create
        github,         // Script/GitHubAnswers.swift (#684, #694, #695): github.refresh, .show, .diff, .merge, .sendBack, .settle
        agents,         // Script/AgentAnswers.swift (#684, #696): agents.save, .duplicate, .delete, .restore, .updateFromTemplate,
                        // projects.addAgent, .setOrchestrator, rules.add, .remove
        worktrees,      // Script/WorktreeAnswers.swift (#684, #696): worktree.suggest, .create, .remove
        pushes,         // Script/PushAnswers.swift (#1205): pushes.set
        conversationBar, // Script/ConversationBarAnswers.swift (#1358): conversation.export, conversation.configure
        conversationBanners, // Script/ConversationBannerAnswers.swift (#1452): conversation.compact, .dismissCompactionError, .carryOn
        phoneLog,       // Script/DeviceLogAnswers.swift (#1363): devices.selfLog
        sideChat,       // Script/SideChatAnswers.swift (#1364): engine.info, sideChat.open, side-chat-specific actions
    ]

    /// The answers by method. Two features answering the same method is a mistake, which the tests catch.
    static let answers: [String: DemoAnswer] = features.reduce(into: [:]) { all, feature in
        all.merge(feature) { first, _ in first }
    }

    /// The methods answered more than once across `features`, for the test that none is.
    static var answeredTwice: [String] {
        var seen = Set<String>()
        return features.flatMap(\.keys).filter { !seen.insert($0).inserted }.sorted()
    }

    /// The line answering `request`, as the engine would write it.
    static func reply(to request: DemoRequest, in world: DemoWorld) -> [String: Any] {
        guard let answer = DemoSideChats.answer(for: request, in: world) ?? answers[request.method] else {
            world.unanswered.append(request.method)
            let refusal = "The demo does not do \(request.method): nothing was changed. On a Mac paired with this iPhone, pi² does it."
            world.asked.append((request.method, refusal))
            return ["id": request.id, "error": refusal]
        }
        let refusal: String
        do {
            let result = try answer(request, world)
            world.asked.append((request.method, nil))
            return ["id": request.id, "result": result]
        } catch let refused as DemoRefusal {
            refusal = refused.message
        } catch {
            refusal = error.localizedDescription
        }
        world.asked.append((request.method, refusal))
        return ["id": request.id, "error": refusal]
    }
}

/// One request's answer: it reads the request, changes the world (which sends the events that follow), and returns the
/// result, or throws `DemoRefusal` with the engine's words for a refusal.
typealias DemoAnswer = @MainActor (DemoRequest, DemoWorld) throws -> [String: Any]

/// A request as a screen sent it through the client: `{ id, method, params }`.
struct DemoRequest {
    let id: Int
    let method: String
    let params: [String: Any]

    init(id: Int, method: String, params: [String: Any] = [:]) {
        self.id = id
        self.method = method
        self.params = params
    }

    /// Reads one line the client sent, or nil for one that is not a request.
    init?(line: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              let id = (object["id"] as? NSNumber)?.intValue, let method = object["method"] as? String else { return nil }
        self.init(id: id, method: method, params: object["params"] as? [String: Any] ?? [:])
    }

    func int(_ key: String) -> Int? { (params[key] as? NSNumber)?.intValue }
    func string(_ key: String) -> String? { params[key] as? String }

    /// The parameter `key` as a whole number, or the engine's refusal.
    func requireInt(_ key: String) throws -> Int {
        guard let value = int(key) else { throw DemoRefusal("\(key) must be a number") }
        return value
    }

    /// The parameter `key` as text, or the engine's refusal.
    func requireString(_ key: String) throws -> String {
        guard let value = string(key) else { throw DemoRefusal("\(key) must be text") }
        return value
    }
}

/// A refusal, in the words the engine uses for it.
struct DemoRefusal: Error {
    let message: String
    init(_ message: String) { self.message = message }
}
