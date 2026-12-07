
import EngineKit
import Foundation
import Observation
import os
import PiModels

/// What became of a request an intent sent (docs/iphone.md 4.2, the mailbox column).
enum IntentDelivery: Equatable, Sendable {
    /// The Mac took it.
    case taken
    /// The Mac is out of reach, and the request waits for it in the Outbox, to go through the relay's mailbox (#692).
    case kept
    /// The Mac, or what stands in for it, refused it: the engine's own words.
    case refused(String)
    /// No confirmed delivery: nothing was sent, or pi² cannot tell where it went.
    case unreachable(String)
}

/// Sends a request or keeps it for later: the one seam between the intents and the way the session reaches its Mac.
///
/// The Outbox (#692) keeps what the person writes while the Mac is out of reach by standing in for the Mac on the
/// session's own client: `AppSession` then runs `CachedTransport`, which answers a request it keeps with
/// `{ "outbox": <item id> }` and refuses the rest with why. So `IntentEngineCourier` below is the only courier the app
/// needs, and the Outbox has to offer nothing more than that answer, with the session running it while `.outOfReach`.
///
/// Only the phone's own cache keeps: what went to any other transport, the Mac's channel among them, is taken, whatever
/// its answer says (#1254, item 126, as item 118 has it for cards, notifications and messages). The engine never answers
/// `{ "outbox": … }`, so from the Mac such an answer is an answer like any other.
@MainActor
protocol IntentCourier {
    /// Sends the person's message to a conversation, steered into the answer being written when `steer`, else queued.
    func message(_ text: String, to conversation: Int, steer: Bool) async -> IntentDelivery
    /// Sends any other request.
    func request(_ method: String, _ params: [String: Any]) async -> IntentDelivery
}

/// The courier over the session's client, `session.engine`: the requests go exactly as the app's screens send them.
@MainActor
struct IntentEngineCourier: IntentCourier {
    let session: AppSession
    private var engine: EngineSession<MessageField> { session.engine }

    func message(_ text: String, to conversation: Int, steer: Bool) async -> IntentDelivery {
        // `submit` waits up to a minute for an engine that is not there; nothing is waiting to answer it.
        guard engine.status == .connected else { return .unreachable(IntentWords.unreachableNotSent) }
        // Submit keeps the outgoing chip and can retry with the same request ID. Its success doesn't say which
        // transport answered, so only an uninterrupted transport proves which kind of success it was.
        let changed = OSAllocatedUnfairLock(initialState: false)
        let onThePhone = withObservationTracking {
            engine.transport is CachedTransport
        } onChange: {
            changed.withLock { $0 = true }
        }
        switch await engine.submit(text, to: conversation, steer: steer) {
        case .sent:
            if changed.withLock({ $0 }) { return .unreachable(IntentWords.submitTransportChanged) }
            return onThePhone ? .kept : .taken
        case .refused:
            return .refused(engine.lastError ?? "The message was not sent.")
        case .unconfirmed:
            return .unreachable(engine.lastError ?? "Your Mac stopped answering, and pi² can’t tell whether it took the message.")
        }
    }

    func request(_ method: String, _ params: [String: Any]) async -> IntentDelivery {
        guard engine.status == .connected else { return .unreachable(IntentWords.unreachableNotSent) }
        // Read in the turn the call is sent, as `NeedAnswering.deliver` reads it: nothing suspends before `call` sends.
        let onThePhone = engine.transport is CachedTransport
        do {
            let result = try await engine.call(method, params)
            // `CachedTransport`'s answer; from any other transport the same answer is taken (#1254, item 126).
            return onThePhone && result["outbox"]?.stringValue != nil ? .kept : .taken
        } catch let error as EngineError where error.unanswered {
            return .unreachable(error.message)
        } catch {
            return .refused(error.localizedDescription)
        }
    }
}
