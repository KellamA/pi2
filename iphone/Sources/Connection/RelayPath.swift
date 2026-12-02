
import CryptoKit
import Foundation
import os
import RemoteKit
import Synchronization

/// The phone's own connection to the relay once paired (docs/iphone.md 5.3): RemoteKit's `RelayClient` as this
/// device, kept open while the app connects, which carries one channel at a time to the Mac.
///
/// What the relay says is its word (remotekit.md, "What a caller must and must not do"): whether the Mac is there, a
/// stop for `left`, `removed`, `not-listed` or any other word, `busy`. Each is reported to show, never acted on: the
/// phone forgets, wipes and re-pairs on nothing the relay says, only on the Mac's signed revocation, which comes inside
/// the channel. After a stop the relay path stays down until the app starts it again (the next launch, or the person's
/// word), and the home path is still tried.
///
/// It gives the relay this phone's push token (`give`, #1203): at each `ready`, every socket being a new connection to
/// the relay, and whenever the token changes while ready. One at a time, the newest token last; a token the relay did
/// not take is given again at the next `ready`, not before; it is sent once on a socket whether the relay refuses it or
/// never answers it, and the client's own limit (`RelayOptions.answerWithin`) ends a socket whose answer never comes.
/// Nothing is given while it has no token (`give(nil)`, which a giver already running reads before its next request),
/// and nothing is taken back when it loses one: the relay drops the token with the phone's slot (`leave`, or the Mac's
/// `removeDevice`).
///
/// It gives the Live Activities' tokens the same way (`give(activities:)`, #1204): each running activity's token at each
/// `ready` and whenever it changes (`activityToken`), and `dropActivity` for each activity that ended, once the relay
/// took it on any socket (`dropped` tells the connection). The device token goes first, then the drops, which make room
/// among the relay's five, then the activities' tokens; a request that failed on a socket is not asked again on it.
/// `give(activities: nil)` gives and drops none.
final class RelayPath: Sendable {
    /// What the relay last said, for the connection's state.
    struct Status: Equatable, Sendable {
        /// Connected and proved just now.
        var ready = false
        /// The relay says the Mac is connected: a hint.
        var macOnline: Bool?
        /// The relay stopped the client, with its word (or an HTTP status): shown, never acted on.
        var stopped: RelayStop?
    }

    /// One request of the giver's.
    private enum Request {
        case token(RelayPushToken)
        case activity(ItemID, RelayActivityToken)
        case drop(ItemID)

        /// What a failure is remembered by, for the rest of the socket.
        enum Key: Hashable {
            case token
            case activity(ItemID)
            case drop(ItemID)
        }

        var key: Key {
            switch self {
            case .token: .token
            case let .activity(id, _): .activity(id)
            case let .drop(id): .drop(id)
            }
        }
    }

    /// The push tokens the relay is to have, and where giving them stands on this connection.
    private struct Giving {
        /// The token to give: the newest the connection handed in, nil while it has none.
        var token: RelayPushToken?
        /// The token the relay took on this socket, nil until one was.
        var given: RelayPushToken?
        /// The Live Activities' tokens and ends to give (#1204): the newest the connection handed in, nil while none.
        var activities: RelayActivities?
        /// The activities' tokens the relay took on this socket.
        var givenActivities: [ItemID: RelayActivityToken] = [:]
        /// The ended activities whose tokens the relay dropped: done, on any socket.
        var dropped: Set<ItemID> = []
        /// What failed on this socket: asked again at the next `ready`, not before.
        var failed: Set<Request.Key> = []
        /// A giver is running: `give` and `ready` leave the newest tokens to it.
        var running = false
        /// Counts the sockets that came ready, so that a token taken on one socket is not counted as given on the next.
        var socket = 0

        /// The next request due on this socket: the device token, then the drops, then the activities' tokens.
        var next: Request? {
            if let token, given != token, !failed.contains(.token) { return .token(token) }
            guard let activities else { return nil }
            if let id = activities.ended.first(where: { !dropped.contains($0) && !failed.contains(.drop($0)) }) { return .drop(id) }
            let due = activities.tokens
                .filter { id, token in givenActivities[id] != token && !dropped.contains(id) && !failed.contains(.activity(id)) }
                .min { $0.key.text < $1.key.text }
            return due.map { .activity($0.key, $0.value) }
        }
    }

    let client: RelayClient
    private let state = Mutex<(status: Status, link: RelayChannelLink?, giving: Giving)>((Status(), nil, Giving()))
    private let changes: @Sendable (Status) -> Void
    /// Told of each ended activity whose token the relay dropped (#1204).
    private let dropped: @Sendable (ItemID) -> Void
    private static let log = Logger(subsystem: "dev.pi2.ios", category: "relay")

    init(
        mac: PairedMac, keys: PairedKeys, build: RelayBuild, connector: any RelayConnector, options: RelayOptions,
        changed: @escaping @Sendable (Status) -> Void, dropped: @escaping @Sendable (ItemID) -> Void = { _ in }
    ) throws {
        client = try RelayClient(
            relay: mac.relay, role: .device(mac.pairing, mac.device), build: build,
            signer: try DeviceStatementSigner(keys.device).relaySigner, connector: connector, options: options)
        changes = changed
        self.dropped = dropped
    }

    var status: Status { state.withLock { $0.status } }

    func start() {
        let client = client
        Task {
            await client.start()
            for await event in client.events { self.handle(event) }
        }
    }

    func stop() {
        let client = client
        Task { await client.stop() }
        state.withLock { $0.link }?.close()
    }

    private func handle(_ event: RelayEvent) {
        var status: Status?
        var closing: RelayChannelLink?
        state.withLock { state in
            switch event {
            case let .deviceReady(macOnline, _):
                state.status.ready = true
                state.status.macOnline = macOnline
                status = state.status
                // A new socket: the relay is given the tokens again on it (it writes each only when it changed), and
                // what failed on the last one is asked again.
                state.giving.socket += 1
                state.giving.given = nil
                state.giving.givenActivities = [:]
                state.giving.failed = []
            case let .macOnline(online):
                state.status.macOnline = online
                status = state.status
            case let .data(_, bytes):
                state.link?.inbox.push(bytes)
            case let .disconnected(drop, _):
                Self.log.notice("relay connection dropped: \(String(describing: drop), privacy: .public)")
                state.status.ready = false
                closing = state.link
                state.link = nil
                status = state.status
            case let .stopped(reason):
                state.status.ready = false
                // The user's own stop says nothing of the relay.
                if reason != .stopped { state.status.stopped = reason }
                closing = state.link
                state.link = nil
                status = state.status
            default:
                // A Mac's notices never reach a phone's client; `mail` is the mailbox's (#692).
                break
            }
        }
        closing?.close()
        if let status { changes(status) }
        if case .deviceReady = event { giveIfDue() }
    }

    // MARK: - The push token

    /// The push token the relay is to have (nil: none to give): given now if the relay is ready, else at its next `ready`.
    func give(_ token: RelayPushToken?) {
        state.withLock { $0.giving.token = token }
        giveIfDue()
    }

    /// The Live Activities' tokens and ends the relay is to have (nil: none to give or drop, #1204): given now if the
    /// relay is ready, else at its next `ready`.
    func give(activities: RelayActivities?) {
        state.withLock { $0.giving.activities = activities }
        giveIfDue()
    }

    /// Starts the giver if the relay is ready and something is due on this socket, and none runs.
    private func giveIfDue() {
        let start = state.withLock { state in
            guard !state.giving.running, state.status.ready, state.giving.next != nil else { return false }
            state.giving.running = true
            return true
        }
        guard start else { return }
        let client = client
        Task {
            while true {
                // Read afresh before each request: a `give(nil)` or `give(activities: nil)` meanwhile stops what it named.
                let next: (request: Request, socket: Int)? = self.state.withLock { state in
                    guard state.status.ready, let request = state.giving.next else {
                        state.giving.running = false
                        return nil
                    }
                    return (request, state.giving.socket)
                }
                guard let next else { return }
                do {
                    switch next.request {
                    case let .token(token):
                        try await client.setPushToken(token.apns, environment: token.environment)
                        self.state.withLock { state in
                            if state.giving.socket == next.socket { state.giving.given = token }
                        }
                    case let .activity(id, token):
                        try await client.setActivityToken(token.apns, environment: token.environment, for: id)
                        self.state.withLock { state in
                            if state.giving.socket == next.socket { state.giving.givenActivities[id] = token }
                        }
                    case let .drop(id):
                        try await client.dropActivity(id)
                        self.state.withLock { _ = $0.giving.dropped.insert(id) }
                        self.dropped(id)
                    }
                } catch {
                    // No token, and no activity's id, is ever logged (docs/iphone.md 5.3).
                    Self.log.notice("the relay did not take \(Self.describe(next.request), privacy: .public): \(Self.describe(error), privacy: .public)")
                    // One socket's failure is not asked again on that socket: its next `ready` asks again.
                    self.state.withLock { state in
                        if state.giving.socket == next.socket { state.giving.failed.insert(next.request.key) }
                    }
                }
            }
        }
    }

    /// Which request it was, in words that name no token and no activity.
    private static func describe(_ request: Request) -> String {
        switch request {
        case .token: "the push token"
        case .activity: "a Live Activity's token"
        case .drop: "the drop of a Live Activity's token"
        }
    }

    /// What went wrong giving the token, in words that name nothing the token is.
    private static func describe(_ error: any Error) -> String {
        guard let error = error as? RelayClientError else { return "not answered" }
        switch error {
        case .notConnected: return "not connected"
        case .disconnected: return "disconnected"
        case let .refused(why): return "refused (\(why.word))"
        case .busy: return "busy"
        case let .http(status): return "http-\(status)"
        case .lost: return "no answer"
        case .unreadable: return "unreadable answer"
        case .wrongEnd: return "wrong end"
        case .cannotSign: return "cannot sign"
        case .stopped: return "stopped"
        case .invalid: return "not a token the relay takes"
        }
    }

    /// Removes this phone from the pairing at the relay (3.6): `leave`, signed with the device key, once the connection is
    /// ready, and the relay's answer. True once the relay answered it (its client stops with `left`); false if the
    /// connection did not come ready, the relay stopped it with another word, or no answer came, all within `limit`,
    /// which bounds the whole: the person waits on it. A leave cut off by a dropped socket is sent again on the next one,
    /// within the same limit. The client is stopped either way, so nothing signed by the device key goes after it returns,
    /// and the caller may delete the key.
    func leave(mac identityKey: P256.Signing.PublicKey, within limit: Duration) async -> Bool {
        let client = client
        let deadline = ContinuousClock.now + limit
        let leaving = Task { () -> Bool in
            while ContinuousClock.now < deadline {
                guard self.status.ready else {
                    // A relay that refused this phone (`left`, `not-listed`, any word) takes no leave on this client.
                    if self.status.stopped != nil { return false }
                    try? await Task.sleep(for: .milliseconds(50))
                    continue
                }
                do {
                    try await client.leave(mac: identityKey)
                    return true
                } catch RelayClientError.notConnected, RelayClientError.disconnected {
                    // The socket went between the ready and the leave, or under it: the next one is tried.
                    try? await Task.sleep(for: .milliseconds(50))
                } catch {
                    // No answer within the client's own limit, or the client stopped: not told, as far as the phone knows.
                    return false
                }
            }
            return false
        }
        // At the limit, the client is stopped: a leave still waiting for its answer ends then, as not answered.
        let limiter = Task {
            guard (try? await Task.sleep(until: deadline)) != nil else { return }
            await client.stop()
        }
        let told = await leaving.value
        limiter.cancel()
        await client.stop()
        state.withLock { $0.link }?.close()
        return told
    }

    /// A link to the Mac for one channel, once the relay is ready: within `limit`, or `LinkError.timedOut`. A link
    /// opened before it is closed: one channel at a time.
    func openLink(within limit: Duration) async throws -> any MessageLink {
        let deadline = ContinuousClock.now + limit
        while !status.ready {
            if let stopped = status.stopped { throw LinkError.relay(RelayWord(word: Self.word(stopped))) }
            guard ContinuousClock.now < deadline else { throw LinkError.timedOut }
            try await Task.sleep(for: .milliseconds(50))
        }
        let link = RelayChannelLink(client: client)
        let previous = state.withLock { state in
            defer { state.link = link }
            return state.link
        }
        previous?.close()
        return link
    }

    static func word(_ stop: RelayStop) -> String {
        switch stop {
        case .stopped: "stopped"
        case let .refused(why): why.word
        case let .http(status): "http-\(status)"
        case .cannotSign: "cannot-sign"
        }
    }
}

/// One channel's link over the phone's relay connection.
final class RelayChannelLink: MessageLink {
    let inbox = Inbox<Data>()
    private let client: RelayClient

    init(client: RelayClient) {
        self.client = client
    }

    func send(_ message: Data) async throws {
        guard !inbox.isFinished else { throw LinkError.closed }
        do {
            try await client.send(message)
        } catch {
            throw LinkError.closed
        }
    }

    func close() {
        inbox.finish()
    }
}
