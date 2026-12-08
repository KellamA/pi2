import EngineKit
import Foundation
import PiModels

/// The side chat and the status banners send only on the live channel, never with the ordinary message sender (which
/// may retry or save a message for later). Capture this value when a button is tapped or a prompt opens.
@MainActor
struct ConversationChannelRequests {
    nonisolated static let notOnItsConnection = "Your Mac can't be reached. Ask again once it can."

    private let session: AppSession
    private let channel: (any EngineTransport)?
    private let attachedNow: @MainActor () -> Bool

    init(session: AppSession, link: PhoneLink?) {
        self.init(session: session, attachedNow: Self.attachmentCheck(session: session, link: link))
    }

    init(session: AppSession, attachedNow: @escaping @MainActor () -> Bool) {
        self.session = session
        self.attachedNow = attachedNow
        channel = Self.liveChannel(in: session, attachedNow: attachedNow)
    }

    static func attachmentCheck(session: AppSession, link: PhoneLink?) -> @MainActor () -> Bool {
        { [weak session, weak link] in
            if session?.connection == .demo { return true }
            return link?.connectionAttachedNow == true
        }
    }

    static func liveChannel(in session: AppSession, attachedNow: @MainActor () -> Bool) -> (any EngineTransport)? {
        guard HubRequests.isLive(session), let transport = session.engine.transport, !(transport is CachedTransport), attachedNow() else { return nil }
        return transport
    }

    var isOnItsConnection: Bool {
        guard let channel else { return false }
        return Self.liveChannel(in: session, attachedNow: attachedNow) === channel
    }

    func compact(_ id: Int, instructions: String? = nil) async -> String? {
        var params: [String: Any] = ["id": id]
        if let instructions { params["instructions"] = instructions }
        return await request("conversation.compact", params)
    }

    func dismissCompactionError(_ id: Int, errorId: Int) async -> String? {
        await request("conversation.dismissCompactionError", ["id": id, "errorId": errorId])
    }

    func carryOn(_ id: Int, model: ModelRef, since: Double) async -> String? {
        await request("conversation.carryOn", ["id": id, "model": Self.modelParams(model), "since": since])
    }

    struct Opened: Equatable {
        let id: Int
        let made: Bool
    }

    func open(projectId: String) async -> (opened: Opened?, refusal: String?) {
        do {
            let answer = try await call("sideChat.open", ["projectId": projectId])
            // Its id belongs to the Mac that answered. Don't start a transcript subscription on a replacement.
            guard isOnItsConnection else { return (nil, Self.notOnItsConnection) }
            guard case .number(let number)? = answer["id"], let id = Int(exactly: number),
                  case .bool(let made)? = answer["made"] else {
                return (nil, "Your Mac didn't send a side chat to open.")
            }
            return (Opened(id: id, made: made), nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }

    /// Nil means accepted. The caller keeps the text and attachments until then. No automatic retry.
    func submit(_ text: String, attachments: [[String: Any]] = [], to id: Int, steer: Bool = false,
                requestId: String = UUID().uuidString) async -> String? {
        var params: [String: Any] = ["id": id, "text": text, "requestId": requestId]
        if !attachments.isEmpty { params["attachments"] = attachments }
        if steer { params["mode"] = "steer" }
        return await request("submit", params)
    }

    func resume(_ id: Int) async -> String? { await request("continue", ["id": id]) }
    func abort(_ id: Int) async -> String? { await request("abort", ["id": id]) }
    func withdraw(submissionId: Int) async -> String? { await request("withdraw", ["submissionId": submissionId]) }

    enum ThinkingChoice {
        case unchanged
        case automatic
        case level(String)
    }

    func configure(_ id: Int, model: ModelRef? = nil, thinking: ThinkingChoice = .unchanged) async -> String? {
        var params: [String: Any] = ["id": id]
        if let model { params["model"] = Self.modelParams(model) }
        switch thinking {
        case .unchanged: break
        case .automatic: params["thinkingLevel"] = NSNull()
        case .level(let level): params["thinkingLevel"] = level
        }
        return await request("conversation.configure", params)
    }

    func archive(_ id: Int) async -> String? { await request("conversation.archive", ["id": id]) }

    func reset(_ id: Int, note: String? = nil) async -> String? {
        var params: [String: Any] = ["id": id]
        if let note { params["note"] = note }
        return await request("conversation.reset", params)
    }

    /// Done and a swipe always drop the local subscription, even offline. This is not Put Away.
    func closeSubscription(_ id: Int) {
        session.engine.closeConversation(id) { isOnItsConnection }
    }

    private static func modelParams(_ model: ModelRef) -> [String: String] {
        ["provider": model.provider, "modelId": model.modelId]
    }

    private func call(_ method: String, _ params: [String: Any]) async throws -> JSONValue {
        // EngineSession.call sends before it suspends. Never ask a waiting or replacement channel to send this later.
        guard isOnItsConnection else { throw ReachedNoMac() }
        return try await session.engine.call(method, params)
    }

    private func request(_ method: String, _ params: [String: Any]) async -> String? {
        do {
            try await call(method, params)
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    private struct ReachedNoMac: LocalizedError {
        var errorDescription: String? { ConversationChannelRequests.notOnItsConnection }
    }
}

typealias SideChatRequests = ConversationChannelRequests
