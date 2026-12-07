
import Foundation
import RemoteKit
import Synchronization

/// A channel over one link (docs/iphone.md 5.2): RemoteKit's handshake, the phone first, then RemoteKit's frames in
/// transport messages, the same on every path. The phone pads every frame to 256 bytes.
///
/// Sealing and writing go through one queue, so that messages leave in the order their nonces were taken: two lines
/// sealed by two tasks and sent as each task got there would reach the Mac out of order, which fails the channel.
///
/// The writer closes the link once the queue is finished and all of it has gone. After `close`, nothing cuts that
/// short: a `drop`, or a read that fails because this end has said `bye`, leaves the link to the writer, so that what
/// was queued before the `bye` (the session's end, 4.5) reaches the Mac however late the writer gets its turn (#888).
final class OpenChannel: Sendable {
    let channel: Channel
    let link: any MessageLink
    let path: AppSession.Path
    private let order = Mutex(())
    private let outgoing = Inbox<Data>()
    /// Set by `close`, before its `bye` is sealed.
    private let closing = Mutex(false)
    /// How many of the Mac's transport messages it opened, and the length of the last: for the log, when one fails.
    private let opened = Mutex((count: 0, last: 0))
    /// How long a closed channel's writer has to send what was queued before the link is closed under it: only for a
    /// link whose sends never finish.
    static let drainWithin: Duration = .seconds(10)
    /// The writer: done once the queue is finished and all of it has gone, or a send failed.
    private let writer: Task<Void, Never>

    private init(channel: Channel, link: any MessageLink, path: AppSession.Path) {
        self.channel = channel
        self.link = link
        self.path = path
        let outgoing = outgoing
        writer = Task {
            while let message = await outgoing.next() {
                guard (try? await link.send(message)) != nil else { break }
            }
            link.close()
        }
    }

    /// The length of the Mac's answer to a connection's first message: KK's second message, its `e` and the tag of its
    /// empty payload (remotekit.md, "The handshakes"). A message of any other length is refused by the handshake whatever
    /// its bytes: shorter, it lacks the key or the tag; longer, it carries a payload, which the handshake refuses.
    static let connectionAnswerLength = Noise.dhLength + Noise.tagLength

    /// How many of the Mac's messages that cannot be the answer, by their length, a connection's handshake over the relay
    /// lets pass before it (#1350). The relay carries one channel at a time on the phone's socket and its frames name
    /// none, so a message of the channel before (its `bye`, the Mac having ended it as the phone stopped) can come just
    /// after the next channel's first message has gone. One is the case seen; three leaves room for an ack and a last
    /// line already on their way with it, and no more: past it the handshake fails as before.
    static let strayBound = 3

    /// Runs `handshake` over `link`: this side's message, then the Mac's within `limit`. A link that closes, a message
    /// that does not read, or none in time ends it, and the link is closed.
    ///
    /// Over the relay, a connection's handshake lets up to `strayBound` messages pass that are not the answer's length,
    /// within the same `limit` (#1350; `relayAnswer`): each is dropped unread, so the handshake never sees it and its
    /// state is as it was, and nothing of it is kept. Any message of the answer's length is read as the answer, and one
    /// that does not read fails the handshake, as on every other path and for the pairing handshake, which skip nothing
    /// and read once, as before. So no message is taken that the handshake would refuse: a message it would refuse by its
    /// length alone is waited past, not failed on.
    static func open(_ handshake: ChannelHandshake, over link: any MessageLink, path: AppSession.Path, within limit: Duration = .seconds(10)) async throws -> OpenChannel {
        do {
            try await link.send(try handshake.writeMessage())
            let answer: Data
            if path == .relay, handshake.kind == .connection {
                answer = try await relayAnswer(over: link, cutoff: ContinuousClock.now + limit)
            } else {
                guard let message = try await link.inbox.next(within: limit) else { throw LinkError.closed }
                answer = message
            }
            try handshake.readMessage(answer)
            let channel = try handshake.channel()
            channel.padding = Frame.paddingBlock
            return OpenChannel(channel: channel, link: link, path: path)
        } catch {
            link.close()
            throw error
        }
    }

    /// The Mac's answer to a connection's first message over the relay, or what is to be read as it: the first message
    /// of the answer's length, or the one after `strayBound` that were not (#1350). One cutoff for the whole wait, fixed
    /// when the first message has gone: each read is given the time left to it, and a read that returns after it is a
    /// timeout whatever it brought, since `Inbox` starts each wait's own clock only when its timer runs. A message let
    /// pass is held for one turn of the loop and dropped unread.
    static func relayAnswer(
        over link: any MessageLink, cutoff: ContinuousClock.Instant,
        now: @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now },
        next: @Sendable (any MessageLink, Duration) async throws -> Data? = { try await $0.inbox.next(within: $1) }
    ) async throws -> Data {
        var skips = strayBound
        while true {
            let left = cutoff - now()
            guard left > .zero else { throw LinkError.timedOut }
            let read = try await next(link, left)
            guard now() <= cutoff else { throw LinkError.timedOut }
            guard let message = read else { throw LinkError.closed }
            if message.count == connectionAnswerLength || skips == 0 { return message }
            skips -= 1
        }
    }

    func send(line: Data) throws {
        try order.withLock { _ in
            for message in try channel.seal(line: line) { outgoing.push(message) }
        }
    }

    func send(_ line: ControlLine) throws {
        try send(line: line.line)
    }

    func sendAck(_ count: UInt64) throws {
        try order.withLock { _ in outgoing.push(try channel.sealAck(count)) }
    }

    func sendPing() throws {
        try order.withLock { _ in outgoing.push(try channel.sealPing()) }
    }

    /// Ends the channel with `bye`, after what is queued; the writer closes the link once all of it has gone.
    func close() {
        let first = closing.withLock { closing in
            defer { closing = true }
            return !closing
        }
        guard first else { return }
        try? order.withLock { _ in outgoing.push(try channel.sealBye()) }
        outgoing.finish()
        let link = link
        Task {
            try? await Task.sleep(for: Self.drainWithin)
            link.close()
        }
    }

    /// Waits until the writer has sent all that was queued before `close` (or `drop`), and closed the link: what may close
    /// the link's carrier under it (the relay's connection, #1169) waits for this first. Bounded by `drainWithin` after
    /// `close`, and by the carrier's own end.
    func sent() async {
        await writer.value
    }

    /// Closes the link at once, without `bye`: after the channel failed, or the Mac's word was not believed. Once
    /// `close` was called it does nothing: the writer is sending the last of it, and closes the link after.
    func drop() {
        guard !closing.withLock({ $0 }) else { return }
        outgoing.finish()
        link.close()
    }

    /// The next thing the Mac sent: nil once the link closed, or the channel ended or failed. A message that does not
    /// open fails the channel for good (RemoteKit's `Channel`), and the link is dropped.
    func next(within limit: Duration? = nil) async throws -> ChannelEvent? {
        while true {
            let message: Data?
            if let limit { message = try await link.inbox.next(within: limit) } else { message = await link.inbox.next() }
            guard let message else { return nil }
            do {
                opened.withLock { $0 = ($0.count + 1, message.count) }
                // A part of a longer line gives nothing yet.
                if let event = try channel.open(message) { return event }
            } catch {
                // This end said `bye`: what the Mac sent before it heard does not open, and is no failure.
                if closing.withLock({ $0 }) { return nil }
                drop()
                let (count, last) = opened.withLock { $0 }
                throw OpenChannelFailure(after: count, length: last, error: error)
            }
        }
    }

    /// The next whole line, skipping pings and acks: nil once the channel ends.
    func nextLine(within limit: Duration) async throws -> Data? {
        let deadline = ContinuousClock.now + limit
        while true {
            let left = deadline - .now
            guard left > .zero else { throw LinkError.timedOut }
            switch try await next(within: left) {
            case let .line(line): return line
            case .ack, .ping: continue
            case .bye, nil: return nil
            }
        }
    }
}

/// A transport message that did not open: which one it was, by count and length, for the log.
struct OpenChannelFailure: Error, CustomStringConvertible {
    let after: Int
    let length: Int
    let error: any Error
    var description: String { "message \(after), \(length) bytes: \(error)" }
}
