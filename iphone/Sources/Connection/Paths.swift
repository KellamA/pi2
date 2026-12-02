import Foundation
import RemoteKit
import Synchronization

/// The Mac's addresses, and moving a session to one of them (docs/iphone.md 5.1, 5.4, 5.8; #693).
///
/// The relay is the path that must always work; a direct channel is tried because it is cheaper, never because something
/// needs it. A phone that is away reaches its Mac over the relay, and when it comes home the Mac's listener is reachable
/// at an address of the Mac's: while the session runs over the relay, the addresses of the Mac's `device` event are tried
/// in the background, and the first channel whose Mac proves itself there resumes the session (`Attach.attach` with the
/// session and the count of lines the phone has had). Nothing of a move is decided here: the Mac's identity key, the
/// device key and the presence key check the channel as every other, and the engine resumes the session alone. Once the
/// Mac resumes it, `RemoteConnection` closes the relay channel and carries on: the lines in flight at the moment of the
/// move come twice, which the phone drops by their count (5.8).
///
/// The addresses are the ones the Mac last gave, in `paired` and in its `device` event (5.6). They are kept with the
/// pairing record, so the next connection tries them too.
struct Paths: Sendable {
    let mac: PairedMac
    let keys: PairedKeys
    let routes: Routes
    let build: String
    let now: @Sendable () -> Date

    /// What trying the Mac's addresses came to.
    enum Outcome: Sendable {
        /// A channel the Mac proved itself on, which resumed `session` from `named` lines: the session is on it now, and
        /// the channel it was on is the caller's to close.
        case moved(OpenChannel, Attached, named: UInt64)
        /// The Mac refused the attach, with a reason this build reads (`Refusal.Reason`), or none: the caller says what
        /// it means, or ignores it while the session goes on over the relay.
        case refused(Refusal.Reason?)
        /// No address gave a channel that proved, before the move stopped being wanted (the channel it was for ending,
        /// or the task cancelled). A channel the Mac gave a new session instead of resuming is one of these too.
        case unavailable
    }

    /// Tries the Mac's addresses, all at once, until one gives a channel whose Mac proved itself; on it, attaches with
    /// `session` to resume, the count `received` being the phone's at the moment of the attach. One round: the caller
    /// tries it again while it still wants the move, which is also how the addresses a `device` event brings are picked up.
    ///
    /// A channel the Mac answers with a new session instead of the one to resume is not kept: that session is not the one
    /// over the relay, and the phone would hold two at the engine. It is ended there with `sessionEnd` and closed, not
    /// dropped, so that the Mac does not keep it for its resume window (#1169): the Mac opens one when the session named
    /// is gone, as it is when the person's stop ended it over the relay before this attach came.
    ///
    /// **A round cancelled** (the person stopped the session, or the channel it was for ended; #1139) sends no attach it
    /// has not sent yet: the channel is dropped with nothing on it for the Mac to resume. One already sent is answered
    /// whatever happens to the round meanwhile, and the outcome given as for any round, `.moved` included, so that the
    /// caller can end there a session the Mac resumed on it. Cutting that wait would drop the channel with the session on
    /// it, which the Mac would keep for its resume window (5.8); and a `sessionEnd` sent before the answer would not end
    /// it, since pi² Remote closes a channel that sends any line while its attach waits (`PhoneConnection.heard`).
    func move(session: SessionID, received: @MainActor @Sendable () -> UInt64) async -> Outcome {
        let attempts = attempts()
        guard !attempts.isEmpty else { return .unavailable }
        do {
            let proved = try await Race.first(attempts, closing: { $0.channel.drop() })
            // Read at the attach, never before: a line that comes while the channel is made is one the phone has, and
            // the Mac must not send it again.
            let named = await received()
            guard !Task.isCancelled else {
                proved.channel.drop()
                return .unavailable
            }
            // The attach is made in a task of its own, which the round's cancellation does not reach, and told of it: it
            // goes only if the round was not cancelled by the moment it is signed, and once sent its answer is awaited.
            let stopped = AttachStopped()
            let mac = mac, keys = keys, build = build, now = now
            let attaching = Task {
                try await Attach.attach(
                    proved, mac: mac, keys: keys, resume: Attach.Resume(session: session, received: named), build: build, now: now,
                    going: { !stopped.isSet })
            }
            let outcome = try await withTaskCancellationHandler {
                try await attaching.value
            } onCancel: {
                stopped.set()
            }
            switch outcome {
            case let .attached(attached, channel):
                guard attached.resume, attached.session == session else {
                    // A new session, not the one to resume: the Mac had ended that one (the person's stop, whose
                    // `sessionEnd` over the relay came first), or no longer had it. Nobody here wants it, so it is ended
                    // there, after the answer, rather than dropped and kept by the Mac for its resume window (#1169).
                    try? channel.send(.sessionEnd)
                    channel.close()
                    return .unavailable
                }
                return .moved(channel, attached, named: named)
            case let .refused(reason):
                return .refused(reason)
            case .revoked:
                // Its signed revocation comes on the session's own channel, which is the one to act on it (3.6).
                return .unavailable
            case .closed:
                return .unavailable
            }
        } catch {
            // A network that changed under it, or no answer: another round, if the move is still wanted.
            return .unavailable
        }
    }

    /// Each of the Mac's addresses, dialled and proved at once, as the connection's own attempts are (5.4): the first
    /// channel whose Mac proves itself is kept by `Race`.
    private func attempts() -> [@Sendable () async throws -> Attach.Proved] {
        let mac = mac, keys = keys, routes = routes
        return mac.addresses.compactMap(MacAddress.endpoint).map { endpoint in
            {
                let link = try await routes.dialer.dial(endpoint, within: routes.dialWithin)
                return try await Attach.prove(over: link, path: .direct, mac: mac, keys: keys)
            }
        }
    }
}

/// Whether an attach's round was cancelled, as the attach asks just before it goes: a move's (#1139), or the
/// connection's own (#1169).
final class AttachStopped: Sendable {
    private let value = Mutex(false)

    var isSet: Bool { value.withLock { $0 } }
    func set() { value.withLock { $0 = true } }
}

/// What the phone reads of the Mac's `device` event (docs/iphone.md 5.6): the addresses it tries.
enum MacEvent {
    /// The Mac's addresses, as its `device` event gives them; nil for a line that is not one, or whose addresses are not
    /// what the pairing code and `paired` take (`PairingPayload.maxAddresses` at most, each a host and a port): those
    /// are not kept, and the ones held stay. An event with no addresses is an empty list: the Mac has none to give now,
    /// and the phone tries none.
    static func addresses(in line: Data) -> [String]? {
        // Every line of the session comes here, and the engine's client parses it after: only a line that could be a
        // `device` event is parsed here too. One is an object whose `event` is the text "device", which a line in UTF-8
        // holds either as those bytes or with an escape (`\u`); a line in UTF-16 or UTF-32, which the parse below also
        // reads, has a zero byte. A line with none of the three is not one, whatever the order of its keys.
        guard line.firstRange(of: deviceBytes) != nil || line.firstRange(of: escapeBytes) != nil || line.contains(0) else { return nil }
        guard let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any], object["event"] as? String == "device" else { return nil }
        guard let given = object["addresses"] else { return [] }
        guard let addresses = given as? [String], addresses.count <= PairingPayload.maxAddresses, addresses.allSatisfy(PairingPayload.isHostAndPort) else { return nil }
        return addresses
    }

    private static let deviceBytes = Data(#""device""#.utf8)
    private static let escapeBytes = Data(#"\u"#.utf8)
}
