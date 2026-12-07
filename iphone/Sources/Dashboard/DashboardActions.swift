import EngineKit
import Foundation
import PiModels

@MainActor
enum DashboardActions {
    static let offline = "Your Mac is out of reach. Try again when it’s connected."

    enum Notice: Equatable, Hashable {
        case limit(String)
        case recovery(Double)
    }

    static func channel(in session: AppSession) -> (any EngineTransport)? {
        guard HubRequests.isLive(session), let transport = session.engine.transport,
              !(transport is CachedTransport) else { return nil }
        return transport
    }

    /// Stop on this channel only. If it drops mid-batch, don't send the rest to the Outbox or a replacement channel.
    /// An engine refusal of one run does not hold up the rest. `attachedNow` is the connection's own word, asked before
    /// every stop, since the session's copy of it follows a turn later.
    static func stop(_ ids: [Int], in session: AppSession, on expected: any EngineTransport,
                     attachedNow: (@MainActor () -> Bool)? = nil) async -> String? {
        var problems: [String] = []
        for (index, id) in ids.enumerated() {
            guard channel(in: session) === expected, attachedNow?() ?? true else {
                let left = ids.count - index
                problems.append(left == 1 ? "1 stop was not sent. The connection changed." : "\(left) stops were not sent. The connection changed.")
                break
            }
            do {
                try await session.engine.call("abort", ["id": id])
            } catch {
                problems.append(words(error, action: "stop run #\(id)"))
            }
        }
        return problems.isEmpty ? nil : problems.joined(separator: "\n")
    }

    static func dismiss(_ notice: Notice, in session: AppSession, on expected: any EngineTransport,
                        attachedNow: (@MainActor () -> Bool)? = nil) async -> String? {
        guard channel(in: session) === expected, attachedNow?() ?? true else { return offline }
        do {
            switch notice {
            case .limit(let id):
                try await session.engine.call("limits.dismiss", ["id": id])
            case .recovery(let at):
                // A restart may have replaced this notice between the tap and the call. The request has no notice ID.
                guard session.engine.recovery?.at == at else { return nil }
                try await session.engine.call("recovery.dismiss")
            }
            return nil
        } catch {
            return words(error, action: "dismiss the notice")
        }
    }

    private static func words(_ error: Error, action: String) -> String {
        if (error as? EngineError)?.unanswered == true {
            return "Your Mac did not say whether it took the request to \(action)."
        }
        return "Could not \(action): \(error.localizedDescription)"
    }
}
