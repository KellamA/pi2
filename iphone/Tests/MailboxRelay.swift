
import Foundation
import RemoteKit
import Synchronization
@testable import pi2

/// A relay in memory that keeps the phone's mailbox and the Mac's (#1207; relay/README.md, "The protocol"): it speaks
/// the protocol's first messages to the phone's client, says whether the Mac is connected as the test sets it, hands the
/// phone what the test left for it at each `take` (its items, then its state, then `taken`), deletes only what `took`
/// names, and keeps what the phone `put` for the Mac. It passes no channel: a test whose Mac is reached reaches it on the
/// home path. What it is scripted to do wrong (`Script`) is what a relay that lies can do: repeat, reorder, hand over too
/// much, say `mail` without end, refuse what it is given.
final class MailboxRelay: RelayConnector {
    struct Script: Sendable {
        /// What `ready` and `mac` say of the Mac.
        var macOnline = false
        /// Fail channel sends immediately, without interrupting mailbox traffic on the same socket.
        /// Use when the test needs a failed channel attempt but has nothing to prove about its timeout.
        var failChannelSends = false
        /// Hands every item twice in a take.
        var repeatEachItem = false
        /// Hands the items in the reverse order.
        var reverse = false
        /// Says `mail` after every `taken`, whether anything is new or not.
        var mailAfterEveryTake = false
        /// Hands these items at every take, whatever `took` said, besides the mailbox.
        var everyTake: [RelayMailItem] = []
        /// Hands more items than a phone's mailbox holds, which the client takes for a relay that lies.
        var tooMany = false
        /// Refuses every `put` with this word.
        var refusePuts: String?
        /// Never answers a `leave`.
        var holdLeave = false
        /// Never answers `token`, `activityToken` or `dropActivity` (#1203, #1204).
        var holdTokens = false
        /// Stores every `put` and never answers it, as a relay whose answer is lost.
        var holdPuts = false
        /// Hands this item in the state's slot at every take, whatever `took` said.
        var everyTakeState: RelayStateItem?
    }

    struct Put: Sendable {
        /// The message as the phone wrote it.
        let text: String
        let to: String
        let id: String
        let item: Data
        let presence: Bool
        /// The fields of `put`, in the order written.
        let fields: [String]
    }

    let script: Mutex<Script>
    /// The Mac the phone's channel bytes go to, as `PassingRelay` passes them; nil to pass none (the Mac away, or reached
    /// on the home path).
    let mac: TestMac?
    let connections = Mutex(0)
    /// How many sockets the phone's client closed.
    let closed = Mutex(0)
    /// What waits for the phone.
    let forPhone = Mutex<(items: [RelayMailItem], state: RelayStateItem?)>(([], nil))
    /// What the phone put in the Mac's mailbox, in order.
    let puts = Mutex<[Put]>([])
    let takes = Mutex(0)
    /// The ids each `took` named, in order.
    let tooks = Mutex<[[String]]>([])
    let leaves = Mutex(0)
    /// Every text message the phone sent, in order, with the number of the connection that carried it.
    let sent = Mutex<[(text: String, connection: Int)]>([])
    private let sockets = Mutex<[MailboxSocket]>([])

    init(_ script: Script = Script(), mac: TestMac? = nil) {
        self.script = Mutex(script)
        self.mac = mac
    }

    func connect(to url: URL, pairing: PairingID?) async throws -> any RelaySocket {
        let number = connections.withLock { count in
            count += 1
            return count
        }
        let socket = MailboxSocket(self, number: number)
        sockets.withLock { $0.append(socket) }
        return socket
    }

    /// Leaves items for the phone, and says `mail` on every socket, as the relay does when one arrives.
    func leave(_ items: [RelayMailItem], state: RelayStateItem? = nil) {
        forPhone.withLock { box in
            box.items += items
            if let state { box.state = state }
        }
        sayMail()
    }

    /// Closes every socket from the relay's side, with no word: the client connects again.
    func dropAll() {
        for socket in sockets.withLock({ $0 }) { socket.drop() }
    }

    func sayMail() {
        for socket in sockets.withLock({ $0 }) { socket.say(#"{"mail":{}}"#) }
    }

    /// The texts the phone sent after the first `count`.
    func sent(after count: Int) -> [String] {
        sent.withLock { Array($0.dropFirst(count)).map(\.text) }
    }
}

final class MailboxSocket: RelaySocket {
    private let relay: MailboxRelay
    private let number: Int
    private let frames = Inbox<RelayFrame>()
    private let closing = Mutex<String?>(nil)
    /// The Mac's end of the channel the phone's bytes go to now.
    private let channel = Mutex<RelayedLink?>(nil)

    init(_ relay: MailboxRelay, number: Int) {
        self.relay = relay
        self.number = number
    }

    func say(_ text: String) {
        guard !frames.isFinished else { return }
        frames.push(.text(text))
    }

    private func answer(_ name: String, _ body: [(String, JSONValue)]) {
        say(JSON.text(.object([(name, .object(body))])))
    }

    func send(_ frame: RelayFrame) async throws {
        guard !frames.isFinished else { throw RelaySocketClosed() }
        if case let .binary(bytes) = frame {
            if relay.script.withLock({ $0.failChannelSends }) { throw RelaySocketClosed() }
            // As `PassingSocket`: a handshake's first message begins a new channel to the test Mac.
            guard let testMac = relay.mac else { return }
            let (link, fresh): (RelayedLink, Bool) = channel.withLock { channel in
                if bytes.count != ChannelHandshake.connectionFirstMessageLength, let link = channel { return (link, false) }
                channel?.close()
                let link = RelayedLink(toPhone: frames, late: .zero)
                channel = link
                return (link, true)
            }
            link.inbox.push(bytes)
            if fresh { Task { await testMac.serve(link) } }
            return
        }
        guard case let .text(text) = frame else { return }
        relay.sent.withLock { $0.append((text, number)) }
        let script = relay.script.withLock { $0 }
        guard let message = try? JSON.parse(text), let name = message.keys?.first, let body = message[name] else { return }
        switch name {
        case "hello":
            say(JSON.text(.object([("challenge", .string(Base64URL.encode(Bytes.random(32))))])))
        case "proof":
            let mail = relay.forPhone.withLock { $0.items.count + ($0.state == nil ? 0 : 1) }
            answer("ready", [("mac", .bool(script.macOnline)), ("mail", .integer(Int64(mail)))])
        case "ping":
            answer("pong", [])
        case "token", "activityToken", "dropActivity":
            guard !script.holdTokens else { return }
            answer("ok", [("what", .string(name))])
        case "take":
            relay.takes.withLock { $0 += 1 }
            let (stored, state) = relay.forPhone.withLock { ($0.items, $0.state) }
            var items = stored + script.everyTake
            if script.reverse { items.reverse() }
            if script.repeatEachItem { items = items.flatMap { [$0, $0] } }
            if script.tooMany { items = (0...RelayLimits.deviceMailbox).map { _ in items.first ?? Self.garbage() } }
            for item in items {
                answer("item", [("from", .string("mac")), ("id", .string(item.id.text)), ("item", .string(Base64URL.encode(item.item))), ("presence", .bool(item.presence))])
            }
            if let state = script.everyTakeState ?? state {
                answer("state", [("id", .string(state.id.text)), ("item", .string(Base64URL.encode(state.item)))])
            }
            answer("taken", [("count", .integer(Int64(items.count + ((script.everyTakeState ?? state) == nil ? 0 : 1))))])
            if script.mailAfterEveryTake { say(#"{"mail":{}}"#) }
        case "took":
            let ids = (body["ids"].flatMap { value -> [String]? in
                guard case let .array(list) = value else { return nil }
                return list.compactMap(\.stringValue)
            }) ?? []
            relay.tooks.withLock { $0.append(ids) }
            relay.forPhone.withLock { box in
                box.items.removeAll { ids.contains($0.id.text) }
                if let state = box.state, ids.contains(state.id.text) { box.state = nil }
            }
            answer("ok", [("what", .string("took"))])
        case "put":
            let fields = body.keys ?? []
            let id = body["id"]?.stringValue ?? ""
            if let word = script.refusePuts {
                answer("refused", [("what", .string("put")), ("why", .string(word))])
                return
            }
            let exists = relay.puts.withLock { puts in puts.contains { $0.id == id } }
            relay.puts.withLock {
                $0.append(MailboxRelay.Put(
                    text: text, to: body["to"]?.stringValue ?? "", id: id, item: body["item"]?.stringValue.flatMap { Base64URL.decode($0) } ?? Data(),
                    presence: body["presence"]?.boolValue ?? false, fields: fields))
            }
            if script.holdPuts { return }
            if exists {
                answer("refused", [("what", .string("put")), ("why", .string("exists"))])
            } else {
                answer("ok", [("what", .string("put"))])
            }
        case "leave":
            relay.leaves.withLock { $0 += 1 }
            guard !script.holdLeave else { return }
            answer("refused", [("why", .string("left"))])
            closing.withLock { $0 = "left" }
            frames.finish()
        default:
            break
        }
    }

    /// Bytes that begin as a sealed item does and open as nothing.
    static func garbage() -> RelayMailItem {
        RelayMailItem(from: .mac, id: .random(), item: Data([0x04]) + Bytes.random(200), presence: false)
    }

    func receive() async throws -> RelayFrame {
        if let frame = await frames.next() { return frame }
        throw RelaySocketClosed(code: 1008, reason: closing.withLock { $0 })
    }

    /// The relay's side going: not counted in `closed`.
    func drop() {
        frames.finish()
        channel.withLock { $0 }?.close()
    }

    func close() {
        if !frames.isFinished { relay.closed.withLock { $0 += 1 } }
        frames.finish()
        channel.withLock { $0 }?.close()
    }
}
