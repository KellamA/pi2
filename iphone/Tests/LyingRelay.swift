
import Foundation
import RemoteKit
import Synchronization
@testable import pi2

/// A relay that lies, in memory (#680; remotekit.md, "What a caller must and must not do"): it speaks the protocol's
/// first messages to the phone's client, then says what the test gives it. Every word of it is the relay's, which the
/// phone shows and never acts on.
final class LyingRelay: RelayConnector {
    enum Script: Sendable {
        /// Refuses the phone's hello with this word, then closes.
        case refuse(String)
        /// Ready, then sends this text, as if it were a message for this end.
        case readyThenSay(String)
        /// Ready, then answers nothing, a leave among it.
        case readyThenSilent
        /// Ready, then answers a leave as the relay does: the device removed, the socket closed with `left`. Every leave
        /// is kept in `leaves`.
        case readyThenLeave
        /// As `readyThenLeave`, but every `token` is refused with this word (#1203).
        case refuseTokens(String)
        /// As `readyThenLeave`, but no `token` is ever answered (#1203).
        case neverAnswerTokens
        /// As `readyThenLeave`, but every `activityToken` and `dropActivity` is refused with this word (#1188).
        case refuseActivities(String)
        /// As `readyThenLeave`, but no `activityToken` or `dropActivity` is ever answered (#1188).
        case neverAnswerActivities
        /// As `readyThenLeave`, but each `activityToken` and `dropActivity` is answered after `activities`, and a leave
        /// after `leave` (#1188).
        case answerLate(activities: Duration, leave: Duration)
    }

    let script: Script
    let connections = Mutex(0)
    /// The `leave` messages the phone sent, as their text.
    let leaves = Mutex<[String]>([])
    /// The `token` messages the phone sent (#1203), as their text, with the number of the connection (from 1) that
    /// carried each; answered `ok` after `ready`, unless the script is silent.
    let tokens = Mutex<[(text: String, connection: Int)]>([])
    /// The `activityToken` and `dropActivity` messages the phone sent (#1204), in order, as their text, with the number of
    /// the connection that carried each; answered `ok` after `ready`, unless the script is silent.
    let activities = Mutex<[(text: String, connection: Int)]>([])
    /// The connection that carried each `dropToken` the phone sent (#1188), answered `ok` after `ready` unless the script
    /// is silent.
    let tokenDrops = Mutex<[Int]>([])
    /// The connection (from 1) each `ready` was said on, in order, as it was said (#1682); `readyThenSay`'s is not counted.
    let readies = Mutex<[Int]>([])
    /// The sockets it gave, for `dropAll`.
    private let sockets = Mutex<[LyingSocket]>([])
    /// Whether each `ready` waits for `releaseReady` (#1430), and the sockets whose `ready` waits.
    private let readyHeld: Mutex<(held: Bool, waiting: [LyingSocket])>

    /// `holdingReady`: no socket is told `ready` until `releaseReady` (#1430), so that a test orders the relay's ready
    /// after a step of its own, by a gate rather than by time. `refuse` says no `ready`, and `readyThenSay`'s is not held.
    init(_ script: Script, holdingReady: Bool = false) {
        self.script = script
        readyHeld = Mutex((holdingReady, []))
    }

    /// Tells `ready` to every socket held for it, and to every socket from now on at once.
    func releaseReady() {
        let waiting = readyHeld.withLock { held in
            held.held = false
            defer { held.waiting = [] }
            return held.waiting
        }
        for socket in waiting { socket.sayReady() }
    }

    /// Whether `socket`'s `ready` waits for `releaseReady`: kept to be told then if so.
    fileprivate func readyWaits(_ socket: LyingSocket) -> Bool {
        readyHeld.withLock { held in
            if held.held { held.waiting.append(socket) }
            return held.held
        }
    }

    func connect(to url: URL, pairing: PairingID?) async throws -> any RelaySocket {
        let number = connections.withLock { count in
            count += 1
            return count
        }
        let socket = LyingSocket(script, relay: self, number: number)
        sockets.withLock { $0.append(socket) }
        return socket
    }

    /// Closes every socket from the relay's side, with no word, as a relay that went away does: the client connects again.
    func dropAll() {
        for socket in sockets.withLock({ $0 }) { socket.close() }
    }
}

final class LyingSocket: RelaySocket {
    private let script: LyingRelay.Script
    private let relay: LyingRelay?
    private let number: Int
    private let frames = Inbox<RelayFrame>()
    private let closing = Mutex<String?>(nil)

    init(_ script: LyingRelay.Script, relay: LyingRelay? = nil, number: Int = 0) {
        self.script = script
        self.relay = relay
        self.number = number
    }

    func send(_ frame: RelayFrame) async throws {
        guard !frames.isFinished else { throw RelaySocketClosed() }
        guard case let .text(text) = frame else { return }
        if let what = ["activityToken", "dropActivity"].first(where: { text.hasPrefix("{\"\($0)\"") }) {
            relay?.activities.withLock { $0.append((text, number)) }
            switch script {
            case .readyThenSilent, .neverAnswerActivities:
                return
            case let .refuseActivities(word):
                frames.push(.text(JSON.text(.object([("refused", .object([("what", .string(what)), ("why", .string(word))]))]))))
            case let .answerLate(late, _):
                Task {
                    try? await Task.sleep(for: late)
                    self.frames.push(.text(JSON.text(.object([("ok", .object([("what", .string(what))]))]))))
                }
            default:
                frames.push(.text(JSON.text(.object([("ok", .object([("what", .string(what))]))]))))
            }
        } else if text.hasPrefix(#"{"dropToken""#) {
            relay?.tokenDrops.withLock { $0.append(number) }
            if case .readyThenSilent = script { return }
            frames.push(.text(JSON.text(.object([("ok", .object([("what", .string("dropToken"))]))]))))
        } else if text.hasPrefix(#"{"token""#) {
            relay?.tokens.withLock { $0.append((text, number)) }
            switch script {
            case .readyThenSilent, .neverAnswerTokens:
                return
            case let .refuseTokens(word):
                frames.push(.text(JSON.text(.object([("refused", .object([("what", .string("token")), ("why", .string(word))]))]))))
            default:
                frames.push(.text(JSON.text(.object([("ok", .object([("what", .string("token"))]))]))))
            }
        } else if text.hasPrefix(#"{"leave""#) {
            relay?.leaves.withLock { $0.append(text) }
            switch script {
            case .refuse, .readyThenSay, .readyThenSilent: return
            case let .answerLate(_, late):
                Task {
                    try? await Task.sleep(for: late)
                    self.frames.push(.text(JSON.text(.object([("refused", .object([("why", .string("left"))]))]))))
                    self.closing.withLock { $0 = "left" }
                    self.frames.finish()
                }
                return
            default: break
            }
            frames.push(.text(JSON.text(.object([("refused", .object([("why", .string("left"))]))]))))
            closing.withLock { $0 = "left" }
            frames.finish()
        } else if text.hasPrefix(#"{"hello""#) {
            frames.push(.text(JSON.text(.object([("challenge", .string(Base64URL.encode(Bytes.random(32))))]))))
        } else if text.hasPrefix(#"{"proof""#) {
            switch script {
            case let .refuse(word):
                frames.push(.text(JSON.text(.object([("refused", .object([("why", .string(word))]))]))))
                closing.withLock { $0 = word }
                frames.finish()
            case let .readyThenSay(lie):
                frames.push(.text(JSON.text(.object([("ready", .object([("mac", .bool(true)), ("mail", .integer(0))]))]))))
                frames.push(.text(lie))
            case .readyThenSilent, .readyThenLeave, .refuseTokens, .neverAnswerTokens, .refuseActivities, .neverAnswerActivities, .answerLate:
                if relay?.readyWaits(self) != true { sayReady() }
            }
        }
    }

    fileprivate func sayReady() {
        relay?.readies.withLock { $0.append(number) }
        frames.push(.text(JSON.text(.object([("ready", .object([("mac", .bool(true)), ("mail", .integer(0))]))]))))
    }

    func receive() async throws -> RelayFrame {
        if let frame = await frames.next() { return frame }
        throw RelaySocketClosed(code: 1008, reason: closing.withLock { $0 })
    }

    func close() {
        frames.finish()
    }
}

/// A relay out of reach, as for a phone offline: no connection opens. Counts how often it was tried.
final class UnreachableRelay: RelayConnector {
    let connections = Mutex(0)

    func connect(to url: URL, pairing: PairingID?) async throws -> any RelaySocket {
        connections.withLock { $0 += 1 }
        throw URLError(.notConnectedToInternet)
    }
}

/// A relay that refuses the phone's first connection with `word`, then answers as `LyingRelay(.readyThenLeave)`.
final class RefusingOnceRelay: RelayConnector {
    let word: String
    let connections = Mutex(0)
    let leaving = LyingRelay(.readyThenLeave)

    init(word: String) {
        self.word = word
    }

    func connect(to url: URL, pairing: PairingID?) async throws -> any RelaySocket {
        let first = connections.withLock { count in
            count += 1
            return count == 1
        }
        return first ? LyingSocket(.refuse(word)) : try await leaving.connect(to: url, pairing: pairing)
    }
}
