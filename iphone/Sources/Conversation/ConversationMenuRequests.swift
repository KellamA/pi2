import EngineKit
import Foundation
import PiModels

/// The requests the conversation's bar sends (#1358), each made as the Mac app makes it, through the session's client.
/// Every one is a phone's to send in an open session (docs/iphone.md 4.2): `conversation.export` is a reading, logged;
/// `conversation.compact`, `.reset` and `projects.startFresh` the person's ordinary acts; `conversation.fork`,
/// `conversation.configure` and `agents.save` changes the Mac tells the person of. Each answers with what to tell the
/// person when the engine refused it, in its words, or nil once it was taken.
///
/// Each is bound to the connection it was asked on (`channel`, taken at the tap, or as its prompt opened), and is sent
/// only while that same connection is the live one, looked at in the turn the request goes: never to the phone's kept
/// copy of the Mac's state, never to a channel that is still reaching for the Mac and would hold it until the Mac is
/// back, and never on a connection that came after the one the person saw. Refused so, nothing is sent or kept.
@MainActor
struct ConversationMenuRequests {
    let session: AppSession
    let conversationID: Int
    /// The connection the action was asked on; nil when the Mac could not be reached then.
    let channel: (any EngineTransport)?
    /// The connection's own word, read as each request goes, that it is attached to the Mac now (`PhoneLink`'s
    /// `connectionAttachedNow`): the session's mirror of it follows a turn later, and a channel that has just gone would
    /// hold the request until the Mac is back. Nil where there is no connection to ask: the demo, the recording, a test's
    /// stand-in.
    let attachedNow: (@MainActor () -> Bool)?

    var engine: EngineSession<MessageField> { session.engine }

    /// Bound to the connection that is live now.
    init(session: AppSession, conversationID: Int, attachedNow: (@MainActor () -> Bool)? = nil) {
        self.init(session: session, conversationID: conversationID, channel: Self.channel(in: session), attachedNow: attachedNow)
    }

    init(session: AppSession, conversationID: Int, channel: (any EngineTransport)?, attachedNow: (@MainActor () -> Bool)? = nil) {
        self.session = session
        self.conversationID = conversationID
        self.channel = channel
        self.attachedNow = attachedNow
    }

    /// The question to ask the paired Mac's connection itself, for `attachedNow`; nil with no Mac paired (the demo).
    static func attachedNow(_ link: PhoneLink?) -> (@MainActor () -> Bool)? {
        guard let link, link.paired else { return nil }
        return { link.connectionAttachedNow }
    }

    /// Whether an action taken now would go to the Mac: the live connection, and the connection's own word that it is
    /// attached. For what acts without a request of its own (opening Parent, or a Start Fresh link), looked at as it acts.
    static func liveNow(in session: AppSession, attachedNow: (@MainActor () -> Bool)?) -> Bool {
        channel(in: session) != nil && (attachedNow?() ?? true)
    }

    /// The live connection to the Mac (or the demo, or the recording): the client connected on a transport that is not
    /// the phone's kept copy, while the connection bar says the Mac is reached. Nil otherwise.
    static func channel(in session: AppSession) -> (any EngineTransport)? {
        guard HubRequests.isLive(session), let transport = session.engine.transport, !(transport is CachedTransport) else { return nil }
        return transport
    }

    /// Said, after what was not done, when the connection the action was asked on is no longer the live one.
    static let notOnItsConnection = "Your Mac can’t be reached on the connection this was asked on, so nothing was sent. Try again."

    /// Thrown before anything is sent when the connection has changed.
    struct ConnectionChanged: Error {}

    /// `engine.call`, only while the connection the action was asked on is the live one. `call` sends in the same turn
    /// as this look, so nothing comes between them.
    @discardableResult
    private func call(_ method: String, _ params: [String: Any]) async throws -> JSONValue {
        guard let channel, Self.channel(in: session) === channel, attachedNow?() ?? true else { throw ConnectionChanged() }
        return try await engine.call(method, params)
    }

    private static func words(_ what: String, _ error: Error) -> String {
        if error is ConnectionChanged { return ConversationRequests.sentence(what, notOnItsConnection) }
        return ConversationRequests.sentence(what, error.localizedDescription)
    }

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
            let result = try await call("conversation.export", ["id": conversationID, "format": format.rawValue])
            guard let text = result["text"]?.stringValue else { return .refused("Not exported. Your Mac sent no transcript.") }
            return .text(text)
        } catch {
            return .refused(Self.words("Not exported.", error))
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
    /// Said when Start Fresh's question no longer stands for the project as it is.
    static let freshChanged = "The project’s conversation with its orchestrator changed after you were asked, so nothing was sent. Look at it again before starting afresh."

    /// Start Fresh, for the conversation and the orchestrator the person was asked about: refused, with nothing sent, if
    /// the project's conversation with its orchestrator, or its orchestrator, is no longer those (#1358). The engine
    /// starts afresh from whichever conversation is current when it is asked.
    func startFresh(project: String, conversation: Int, orchestrator: String) async -> (conversation: Int?, refusal: String?) {
        guard let row = engine.projects.first(where: { $0.id == project }), row.conversation == conversation, row.orchestratorId == orchestrator else {
            return (nil, ConversationRequests.sentence("Not started afresh.", Self.freshChanged))
        }
        do {
            let result = try await call("projects.startFresh", ["id": project])
            return (result["conversation"]?.intValue, nil)
        } catch {
            return (nil, Self.words("Not started afresh.", error))
        }
    }

    /// Fork From Last Answer (`EngineSession.fork`): a new conversation that goes on from that entry.
    func fork(at entry: Int) async -> (conversation: Int?, refusal: String?) {
        do {
            let result = try await call("conversation.fork", ["id": conversationID, "entryId": entry])
            return (result["id"]?.intValue, nil)
        } catch {
            return (nil, Self.words("Not forked.", error))
        }
    }

    /// A chat's web switch (`ChatWebSwitch`), for its next message.
    func setWeb(_ on: Bool) async -> String? {
        await request("conversation.configure", ["id": conversationID, "web": on], failing: on ? "The web was not turned on." : "The web was not turned off.")
    }

    /// The model: the agent's, for all its conversations, in a project (`EngineClient.setModel`); else the conversation's
    /// own (`ModelMenu`). For the owner `reading` names; with none (put away, a side chat, an agent not known), nothing is
    /// sent and the reading's reason is said. The conversation is looked at again as it is now: put away since the menu
    /// was drawn, it is refused, never sent for another owner (#1358).
    func setModel(_ model: ModelRef, for reading: ConversationMenuReading) async -> String? {
        let failing = "The model was not changed."
        if putAwayNow { return ConversationRequests.sentence(failing, ConversationMenuReading.restoreToChange) }
        guard let owner = reading.owner else { return ConversationRequests.sentence(failing, reading.modelUnavailable) }
        return await setModel(model, owner: owner)
    }

    /// The thinking level, as `setModel(_:for:)`.
    func setThinking(_ level: String, for reading: ConversationMenuReading) async -> String? {
        let failing = "The thinking level was not changed."
        if putAwayNow { return ConversationRequests.sentence(failing, ConversationMenuReading.restoreToChange) }
        guard let owner = reading.owner else { return ConversationRequests.sentence(failing, reading.modelUnavailable) }
        return await setThinking(level, owner: owner)
    }

    /// Whether this conversation is put away by what the phone knows now (`ConversationMenuReading.isPutAway`).
    private var putAwayNow: Bool {
        ConversationMenuReading.isPutAway(conversationID, state: engine.open[conversationID]?.state, conversations: engine.conversations, archived: engine.archived)
    }

    #if DEBUG
    /// Puts the conversation away (`conversation.archive`, as the lists' Archive sends it), for a picture of the bar on a
    /// conversation put away (`PI2_CONVERSATION_BAR=archive`): through the same guard as every other request.
    func archiveForPicture() async -> String? {
        await request("conversation.archive", ["id": conversationID], failing: "Not archived.")
    }
    #endif

    private func setModel(_ model: ModelRef, owner: ConversationMenuReading.ModelOwner) async -> String? {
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
    private func setThinking(_ level: String, owner: ConversationMenuReading.ModelOwner) async -> String? {
        switch owner {
        case .agent(let id, let name):
            return await request("agents.save", ["agent": ["id": id, "name": name, "thinkingLevel": level]], failing: "The thinking level was not changed.")
        case .conversation:
            return await request("conversation.configure", ["id": conversationID, "thinkingLevel": level], failing: "The thinking level was not changed.")
        }
    }

    private func request(_ method: String, _ params: [String: Any], failing: String) async -> String? {
        do {
            try await call(method, params)
            return nil
        } catch {
            return Self.words(failing, error)
        }
    }
}
