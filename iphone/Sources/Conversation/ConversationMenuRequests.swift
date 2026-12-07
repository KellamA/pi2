import EngineKit
import Foundation
import PiModels

/// The requests the conversation's bar sends (#1358), each made as the Mac app makes it, through the session's client.
/// Every one is a phone's to send in an open session (docs/iphone.md 4.2): `conversation.export` is a reading, logged;
/// `conversation.compact`, `.reset` and `projects.startFresh` the person's ordinary acts; `conversation.fork`,
/// `conversation.configure` and `agents.save` changes the Mac tells the person of. Each answers with what to tell the
/// person when the engine refused it, in its words, or nil once it was taken.
@MainActor
struct ConversationMenuRequests {
    let engine: EngineSession<MessageField>
    let conversationID: Int

    /// The transcript, as the Mac's Export saves it (`StorageActions.export`): Markdown or JSON, as text.
    enum ExportFormat: String, CaseIterable, Identifiable {
        case markdown
        case json
        var id: String { rawValue }
        var menuTitle: String { self == .markdown ? "As Markdown" : "As JSON" }
        var fileExtension: String { self == .markdown ? "md" : "json" }
    }

    enum Exported: Equatable {
        case text(String)
        case refused(String)
    }

    func export(_ format: ExportFormat) async -> Exported {
        do {
            let result = try await engine.call("conversation.export", ["id": conversationID, "format": format.rawValue])
            guard let text = result["text"]?.stringValue else { return .refused("Not exported. Your Mac sent no transcript.") }
            return .text(text)
        } catch {
            return .refused(ConversationRequests.sentence("Not exported.", error.localizedDescription))
        }
    }

    /// Summarise Earlier Messages, or with a note of what the summary must keep (the Mac's `ContextMeter`).
    func summarise(note: String? = nil) async -> String? {
        var params: [String: Any] = ["id": conversationID]
        if let note { params["instructions"] = note }
        return await request("conversation.compact", params, failing: "Not summarised.")
    }

    /// Start Fresh Context…: the model stops seeing earlier messages; they stay in the conversation.
    func freshContext(note: String) async -> String? {
        await request("conversation.reset", ["id": conversationID, "note": note], failing: "Not started afresh.")
    }

    /// The project's Start Fresh, once the person has confirmed it (`ProjectHubs.startFresh`). The `projects` event then
    /// names the new conversation; it is answered here too, so the screen can show it.
    func startFresh(project: String) async -> (conversation: Int?, refusal: String?) {
        do {
            let result = try await engine.call("projects.startFresh", ["id": project])
            return (result["conversation"]?.intValue, nil)
        } catch {
            return (nil, ConversationRequests.sentence("Not started afresh.", error.localizedDescription))
        }
    }

    /// Fork From Last Answer (`EngineSession.fork`): a new conversation that goes on from that entry.
    func fork(at entry: Int) async -> (conversation: Int?, refusal: String?) {
        do {
            let result = try await engine.call("conversation.fork", ["id": conversationID, "entryId": entry])
            return (result["id"]?.intValue, nil)
        } catch {
            return (nil, ConversationRequests.sentence("Not forked.", error.localizedDescription))
        }
    }

    /// A chat's web switch (`ChatWebSwitch`), for its next message.
    func setWeb(_ on: Bool) async -> String? {
        await request("conversation.configure", ["id": conversationID, "web": on], failing: on ? "The web was not turned on." : "The web was not turned off.")
    }

    /// The model: the agent's, for all its conversations, in a project (`EngineClient.setModel`); else the conversation's
    /// own (`ModelMenu`).
    func setModel(_ model: ModelRef, owner: ConversationMenuReading.ModelOwner) async -> String? {
        let ref: [String: Any] = ["provider": model.provider, "modelId": model.modelId]
        switch owner {
        case .agent(let id, let name):
            // The engine keeps every setting of the agent it is not sent, and the agent's project.
            return await request("agents.save", ["agent": ["id": id, "name": name, "model": ref]], failing: "The model was not changed.")
        case .conversation:
            return await request("conversation.configure", ["id": conversationID, "model": ref], failing: "The model was not changed.")
        }
    }

    /// The thinking level, as `setModel` chooses whose (`EngineClient.setThinking`, `ModelMenu`).
    func setThinking(_ level: String, owner: ConversationMenuReading.ModelOwner) async -> String? {
        switch owner {
        case .agent(let id, let name):
            return await request("agents.save", ["agent": ["id": id, "name": name, "thinkingLevel": level]], failing: "The thinking level was not changed.")
        case .conversation:
            return await request("conversation.configure", ["id": conversationID, "thinkingLevel": level], failing: "The thinking level was not changed.")
        }
    }

    private func request(_ method: String, _ params: [String: Any], failing: String) async -> String? {
        do {
            try await engine.call(method, params)
            return nil
        } catch {
            return ConversationRequests.sentence(failing, error.localizedDescription)
        }
    }
}
