import EngineKit
import Foundation
import PiModels

/// The requests the conversation's screen makes, each made as the Mac app makes it, through the same client
/// (`session.engine`), so that they work as they are once a real channel carries them (docs/iphone.md 4.2: every one of
/// them is a phone's to send). Each answers with what to tell the person when the engine refused it, in its words, or
/// nil when it was taken; none answers for the engine.
@MainActor
struct ConversationRequests {
    let engine: EngineSession<MessageField>
    let conversationID: Int

    /// Sends a message: `submit`, as the Mac's message field sends it (`ConversationDraft.send`, through
    /// `EngineSession.submit`, which keeps it in `outgoing` until the conversation shows it). `steer` while the agent
    /// works and the person chose Steer; queued otherwise.
    func send(_ text: String, pictures: [ConversationPicture], steer: Bool, tellWhenAnswered: Bool = false) async -> SendOutcome {
        // Refused here as the engine would refuse it (#924), and given back to the field without a request.
        if let tooLong = TypedTextLimit.refusal(text) { return .refused(Self.sentence("Not sent.", tooLong)) }
        let attachments = pictures.map(\.payload)
        if tellWhenAnswered { return await sendWithNotice(text, attachments: attachments, steer: steer) }
        let outcome = await engine.submit(text, attachments: attachments, to: conversationID, steer: steer)
        switch outcome {
        case .sent:
            return .sent
        case .refused:
            return .refused(Self.sentence("Not sent.", engine.lastError))
        case .unconfirmed:
            return .unconfirmed(engine.lastError ?? "The message may not have been sent. Check the conversation before sending it again.")
        }
    }

    /// The current project conversation is the only one the engine can notify for (iphone.md 7.1).
    static func answerNoticeAvailable(_ id: Int, in session: AppSession) -> Bool {
        HubRequests.isLive(session) && session.engine.projects.contains { $0.conversation == id && $0.archivedAt == nil }
    }

    static let answerNoticeUnavailable = "Not sent. To ask for an answer notification, connect to your Mac and use the current conversation with the orchestrator."

    private func sendWithNotice(_ text: String, attachments: [[String: Any]], steer: Bool) async -> SendOutcome {
        // EngineKit's submit helper has no notification flag. Send through its call API and do not repeat an
        // unconfirmed request: the engine registers the alert before it checks the submit's request id.
        var params: [String: Any] = [
            "id": conversationID, "text": text, "mode": steer ? "steer" : "queue",
            "requestId": UUID().uuidString, "tellWhenAnswered": true,
        ]
        if !attachments.isEmpty { params["attachments"] = attachments }
        // Read in the turn the call is sent, as `NeedAnswering.deliver` reads it: nothing suspends before `call` sends.
        let onThePhone = engine.transport is CachedTransport
        do {
            let result = try await engine.call("submit", params)
            // Taken by the Mac, or kept in the Outbox (`CachedTransport`'s answer), whose chip then says so (#1284). Only
            // the phone's own cache answers `{ "outbox": id }`: from the Mac's channel it is not taken as kept (#1254,
            // item 118), and a reply with no submission says it may have been sent, as before #1284.
            if result["submissionId"]?.intValue != nil || (onThePhone && result["outbox"]?.stringValue != nil) { return .sent }
        } catch let error as EngineError where !error.unanswered {
            return .refused(Self.sentence("Not sent.", error.localizedDescription))
        } catch {
            // A dropped line may have reached the Mac. Do not put the draft back as if the Mac refused it.
        }
        return .unconfirmed("The message may have been sent. Check the conversation before sending it again.")
    }

    enum SendOutcome: Equatable {
        case sent
        /// The engine refused it: the message goes back in the field.
        case refused(String)
        /// No answer came: it may have been taken. It does not go back, so that it is not sent twice.
        case unconfirmed(String)
    }

    /// Stop: `abort`, as the Mac's Stop button sends it (`ChatView`): ends the run and everything it started.
    func stop() async -> String? {
        await request("abort", ["id": conversationID], failing: "Not stopped.")
    }

    /// Takes back a queued message before the model reads it: `withdraw`, as the Mac's chip's Remove sends it.
    func withdraw(_ submission: Int) async -> String? {
        await request("withdraw", ["submissionId": submission], failing: "Not taken back.")
    }

    /// Resumes a run that stopped, without a new message: `continue`, as the Mac's Continue sends it.
    func carryOn() async -> String? {
        await request("continue", ["id": conversationID], failing: "Not continued.")
    }

    /// Brings an archived conversation back, or the one this sub-chat belongs to: `conversation.unarchive`, as the
    /// Mac's Restore sends it.
    func restore(_ id: Int) async -> String? {
        await request("conversation.unarchive", ["id": id], failing: "Not restored.")
    }

    /// One of an entry's pictures, for the page: `conversation.image`, as the Mac's page bridge asks for it
    /// (`TranscriptBridge.sendPicture`). Nil when it could not be had.
    func picture(entry: Int, index: Int) async -> (data: String, mimeType: String)? {
        do {
            let result = try await engine.call("conversation.image", ["id": conversationID, "entryId": entry, "index": index])
            guard let data = result["data"]?.stringValue, let type = result["mimeType"]?.stringValue else {
                #if DEBUG
                ConversationDebugControls.note("picture \(entry)/\(index) came without data: \(String(describing: result).prefix(200))")
                #endif
                return nil
            }
            return (data, type)
        } catch {
            #if DEBUG
            ConversationDebugControls.note("picture \(entry)/\(index) not had: \(error.localizedDescription)")
            #endif
            return nil
        }
    }

    /// The conversation's presentations (#1213): `presented.list`, a phone's reading request (docs/iphone.md 4.2, 5.7),
    /// as the Mac's window reads them (`PresentedEngine.presentedList`). Each record the phone cannot read is left out.
    func presentedList() async throws -> [PresentationRecord] {
        let answer = try await engine.call("presented.list", ["id": conversationID])
        return PresentationRecord.list(from: try JSONEncoder().encode(answer))
    }

    /// One presented picture, or a page's drawn picture, as the Mac's copy for a phone: `presented.picture`, checked
    /// before the page sees it (`PresentedForPhone.picture`). Nil when it was refused, could not be had, or was not what
    /// the contract says it is; the page then shows its failed picture.
    func presentedPicture(_ ref: PresentedPictureRef) async -> PresentedPicture? {
        do {
            let answer = try await engine.call("presented.picture", ["id": conversationID, "presentation": ref.presentation, "version": ref.version, "item": ref.item])
            let picture = PresentedForPhone.picture(from: answer)
            #if DEBUG
            if picture == nil { ConversationDebugControls.note("presented \(ref.presentation)/\(ref.version)/\(ref.item): the answer is not a picture a phone takes") }
            #endif
            return picture
        } catch {
            #if DEBUG
            ConversationDebugControls.note("presented \(ref.presentation)/\(ref.version)/\(ref.item) not had: \(error.localizedDescription)")
            #endif
            return nil
        }
    }

    private func request(_ method: String, _ params: [String: Any], failing: String) async -> String? {
        do {
            try await engine.call(method, params)
            return nil
        } catch {
            return Self.sentence(failing, error.localizedDescription)
        }
    }

    /// "Not sent." and the engine's reason after it.
    static func sentence(_ what: String, _ why: String?) -> String {
        guard let why, !why.isEmpty else { return what }
        return "\(what) \(why)"
    }
}
