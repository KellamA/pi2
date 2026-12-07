
import Foundation
import RemoteKit
import Synchronization
@testable import pi2

/// A relay in memory that does its work (#898): it speaks the protocol's first messages to the phone's client, then
/// passes each channel's bytes between it and a `TestMac`, as the relay passes them between the phone's socket and the
/// Mac's. Or it says the Mac is not connected, and the phone's bytes go nowhere.
final class PassingRelay: RelayConnector {
    enum Mac: Sendable {
        /// Connected to the relay: the phone's bytes reach it, and its own come back, the first of each channel `late`.
        case connected(TestMac, late: Duration = .zero)
        /// Not connected to the relay: `ready` says so (`mac: false`), and the phone's bytes are dropped.
        case away
    }

    let mac: Mac
    let connections = Mutex(0)
    /// How many of those the phone's client closed.
    let closed = Mutex(0)
    /// How many of those the relay dropped (`dropAll`), which `closed` does not count.
    let dropped = Mutex(0)
    /// How many messages the phone sent on each channel through it, in the order the channels began.
    let fromPhone = Mutex<[Int]>([])
    /// The `token` messages the phone sent (#1203), as their text, each answered `ok` as the relay does, with the number
    /// of the connection (from 1) that carried it.
    let tokens = Mutex<[(text: String, connection: Int)]>([])
    /// The `activityToken` and `dropActivity` messages the phone sent (#1204), in order, as their text, each answered `ok`
    /// as the relay does, with the number of the connection that carried it.
    let activities = Mutex<[(text: String, connection: Int)]>([])
    /// The connection that carried each `dropToken` the phone sent (#1188), each answered `ok` as the relay does.
    let tokenDrops = Mutex<[Int]>([])
    /// How many of the channels a phone begins after another on the same socket get a stray message first (#1343): one
    /// of the channel before, still on its way to the phone as the next began, which comes before the new channel's answer,
    /// as through the real relay (remotekit.md, "On the relay, a phone's slot holds one channel at a time").
    let strays = Mutex(0)
    /// How many such messages each of those channels gets, one after the other (#1350).
    let straysEach = Mutex(1)
    /// Set before the phone begins a channel through it (#1350): the next channel to begin holds every message the Mac
    /// sends on it once the phone's `n`th message on it has come, in order, until `release()`. Taken by that channel alone,
    /// so that a test decides when the Mac's answer to what the phone sent comes, not the clock.
    let holdsAfter = Mutex<Int?>(nil)
    let held = PassingGate()
    /// The sockets it gave, for `dropAll`.
    private let sockets = Mutex<[PassingSocket]>([])

    init(_ mac: Mac) {
        self.mac = mac
    }

    func connect(to url: URL, pairing: PairingID?) async throws -> any RelaySocket {
        let number = connections.withLock { count in
            count += 1
            return count
        }
        let socket = PassingSocket(self, number: number)
        sockets.withLock { $0.append(socket) }
        return socket
    }

    /// The Mac's channel open now on each socket passes `count` more of the Mac's messages to the phone, then none (#1350):
    /// the rest of that channel's are dropped, as a relay drops what it held for a channel the next one ended. So none of
    /// the channel's own late messages can come after the phone has begun the next channel, and `strays` are the only
    /// ones that do: a test that counts channels then counts what it meant, not how fast the Mac and the phone ran.
    func quietAfter(_ count: Int) {
        for socket in sockets.withLock({ $0 }) { socket.quietAfter(count) }
    }

    /// Lets what `holdsAfter` held go on to the phone, and anything after it.
    func release() {
        held.open()
    }

    /// Closes every socket from the relay's side, with no word, as a relay that went away does: the client connects again.
    func dropAll() {
        for socket in sockets.withLock({ $0 }) { socket.drop() }
    }
}

final class PassingSocket: RelaySocket {
    private let relay: PassingRelay
    private let number: Int
    private var mac: PassingRelay.Mac { relay.mac }
    private let frames = Inbox<RelayFrame>()
    /// The Mac's end of the channel the phone's bytes go to now.
    private let channel = Mutex<RelayedLink?>(nil)

    init(_ relay: PassingRelay, number: Int) {
        self.relay = relay
        self.number = number
    }

    func send(_ frame: RelayFrame) async throws {
        guard !frames.isFinished else { throw RelaySocketClosed() }
        switch frame {
        case let .text(text):
            if text.hasPrefix(#"{"hello""#) {
                frames.push(.text(JSON.text(.object([("challenge", .string(Base64URL.encode(Bytes.random(32))))]))))
            } else if text.hasPrefix(#"{"proof""#) {
                let online = if case .connected = mac { true } else { false }
                frames.push(.text(JSON.text(.object([("ready", .object([("mac", .bool(online)), ("mail", .integer(0))]))]))))
            } else if text.hasPrefix(#"{"ping""#) {
                frames.push(.text(JSON.text(.object([("pong", .object([]))]))))
            } else if text.hasPrefix(#"{"token""#) {
                relay.tokens.withLock { $0.append((text, number)) }
                frames.push(.text(JSON.text(.object([("ok", .object([("what", .string("token"))]))]))))
            } else if text == #"{"dropToken":{}}"# {
                relay.tokenDrops.withLock { $0.append(number) }
                frames.push(.text(JSON.text(.object([("ok", .object([("what", .string("dropToken"))]))]))))
            } else if let what = ["activityToken", "dropActivity"].first(where: { text.hasPrefix("{\"\($0)\"") }) {
                relay.activities.withLock { $0.append((text, number)) }
                frames.push(.text(JSON.text(.object([("ok", .object([("what", .string(what))]))]))))
            }
        case let .binary(bytes):
            guard case let .connected(testMac, late) = mac else { return }
            // A handshake's first message begins a new channel, as at the test Mac's end of the real relay: the phone
            // pads every frame, so none of its transport messages is that short.
            let (link, fresh, after): (RelayedLink, Bool, Bool) = channel.withLock { channel in
                if bytes.count != ChannelHandshake.connectionFirstMessageLength, let link = channel { return (link, false, false) }
                let after = channel != nil
                channel?.close()
                let link = RelayedLink(toPhone: frames, late: late, holdsAfter: relay.holdsAfter.withLock { held in
                    defer { held = nil }
                    return held
                }, gate: relay.held)
                channel = link
                return (link, true, after)
            }
            relay.fromPhone.withLock { counts in
                if fresh { counts.append(1) } else { counts[counts.count - 1] += 1 }
            }
            let stray = after && relay.strays.withLock { strays in
                guard strays > 0 else { return false }
                strays -= 1
                return true
            }
            // Sealed under the old channel's keys, which the new one's handshake cannot read: random bytes read the same.
            // It is queued here, before the Mac has seen the new channel, so it comes before that channel's answer.
            if stray {
                for _ in 0..<relay.straysEach.withLock({ $0 }) { frames.push(.binary(Bytes.random(Frame.paddingBlock))) }
            }
            // Counted before the Mac can read it, so that what the Mac sends in answer is held.
            link.cameFromPhone()
            link.inbox.push(bytes)
            if fresh { Task { await testMac.serve(link) } }
        }
    }

    func quietAfter(_ count: Int) {
        channel.withLock { $0 }?.passes.withLock { $0 = count }
    }

    func receive() async throws -> RelayFrame {
        if let frame = await frames.next() { return frame }
        throw RelaySocketClosed(code: 1000, reason: nil)
    }

    func close() {
        if !frames.isFinished { relay.closed.withLock { $0 += 1 } }
        frames.finish()
        channel.withLock { $0 }?.close()
    }

    /// The relay's side going: counted in `dropped`, never in `closed`, and the phone's close after it counts nothing.
    func drop() {
        if !frames.isFinished { relay.dropped.withLock { $0 += 1 } }
        frames.finish()
        channel.withLock { $0 }?.close()
    }
}

/// The Mac's end of one channel through `PassingRelay`: what it sends goes to the phone's socket, the first message
/// after `late`, the rest in order behind it.
final class RelayedLink: MessageLink {
    let inbox = Inbox<Data>()
    private let toPhone: Inbox<RelayFrame>
    private let late: Mutex<Duration?>
    /// How many more of the Mac's messages go to the phone (`PassingRelay.quietAfter`); nil, all of them. Counted as each
    /// goes, after any hold, so that a count set while one is held counts from it.
    let passes = Mutex<Int?>(nil)
    /// After how many of the phone's messages the Mac's are held (`PassingRelay.holdsAfter`), and how many have come.
    private let holdsAfter: Int?
    private let fromPhone = Mutex(0)
    private let gate: PassingGate

    init(toPhone: Inbox<RelayFrame>, late: Duration, holdsAfter: Int? = nil, gate: PassingGate = PassingGate()) {
        self.toPhone = toPhone
        self.late = Mutex(late)
        self.holdsAfter = holdsAfter
        self.gate = gate
    }

    func cameFromPhone() {
        fromPhone.withLock { $0 += 1 }
    }

    func send(_ message: Data) async throws {
        guard !inbox.isFinished else { throw LinkError.closed }
        if let holdsAfter, fromPhone.withLock({ $0 }) >= holdsAfter {
            await gate.wait()
            guard !inbox.isFinished else { throw LinkError.closed }
        }
        let passes = self.passes.withLock { left in
            guard let count = left else { return true }
            guard count > 0 else { return false }
            left = count - 1
            return true
        }
        guard passes else { return }
        if let wait = late.withLock({ late in
            defer { late = nil }
            return late
        }), wait > .zero {
            try? await Task.sleep(for: wait)
        }
        toPhone.push(.binary(message))
    }

    func close() { inbox.finish() }
}

/// Closed until it is opened, once: then every wait ends, and none waits again.
final class PassingGate: Sendable {
    private let state = Mutex<(open: Bool, waiting: [CheckedContinuation<Void, Never>])>((false, []))

    func open() {
        let waiting = state.withLock { state in
            state.open = true
            defer { state.waiting = [] }
            return state.waiting
        }
        for waiter in waiting { waiter.resume() }
    }

    func wait() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let open = state.withLock { state in
                if state.open { return true }
                state.waiting.append(continuation)
                return false
            }
            if open { continuation.resume() }
        }
    }
}
