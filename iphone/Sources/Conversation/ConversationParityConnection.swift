import PiModels

extension ConversationMenuRequests {
    /// Use the bar's live check, plus the identity it captured. Its generic `call` is private to the bar.
    var parityChannelIsCurrent: Bool {
        guard let channel, Self.channel(in: session) === channel else { return false }
        return Self.liveNow(in: session, attachedNow: attachedNow)
    }

    func callOnParityChannel(_ method: String, _ params: [String: Any]) async throws -> JSONValue {
        guard parityChannelIsCurrent else { throw ConnectionChanged() }
        // As in the bar, EngineKit sends before it first suspends.
        return try await engine.call(method, params)
    }

    static func parityAttachedNow(_ link: PhoneLink?) -> (@MainActor () -> Bool)? {
        guard let link else { return nil }
        let paired = link.paired
        let attached = attachedNow(link)
        return { link.paired == paired && ConversationBarControls.sessionOpen(link) && (attached?() ?? true) }
    }
}
