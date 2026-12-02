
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
/// It takes the phone's mailbox (`read(with:)`, #1207; docs/iphone.md 5.3): at each `ready` and whenever the relay says
/// there is mail, one take at a time, through RemoteKit's acknowledged `take`, whose closure hands what came to the
/// reader (`PhoneMailbox`), remembers what it kept, and names what it is done with for `took`. `mail` and `ready`'s
/// count are the relay's word: a take is made at every `ready` whatever it says, and `mail` that brings nothing kept
/// makes the next take wait longer (`takePause`, doubling up to `longestTakePause`), so that a relay repeating it
/// cannot make the phone spin. Nothing is taken while it has no reader: before the store is joined, once the session
/// ended, and once the phone is unpaired or unpairing.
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

    /// The push token the relay is to have, and where giving it stands on this connection.
    private struct Giving {
        /// The token to give: the newest the connection handed in, nil while it has none.
        var token: RelayPushToken?
        /// The token the relay took on this socket, nil until one was.
        var given: RelayPushToken?
        /// A giver is running: `give` and `ready` leave the newest token to it.
        var running = false
        /// Counts the sockets that came ready, so that a token taken on one socket is not counted as given on the next.
        var socket = 0
    }

    /// Where taking the mailbox stands on this connection.
    private struct Taking {
        var reader: (any MailboxReading)?
        /// A take is under way, or waiting out its pause.
        var running = false
        /// A take is owed: a `ready` or `mail` came since the last one began.
        var due = false
        /// The pause before a take that follows another, which doubles while takes keep nothing.
        var pause: Duration
    }

    /// The pause before a take that follows another, at first.
    static let takePause: Duration = .seconds(1)
    /// The longest pause between takes the relay asks for with `mail`.
    static let longestTakePause: Duration = .seconds(64)

    let client: RelayClient
    private let state = Mutex<(status: Status, link: RelayChannelLink?, giving: Giving, taking: Taking)>((Status(), nil, Giving(), Taking(pause: RelayPath.takePause)))
    /// How many takes were begun: for the checks.
    let takes = Mutex(0)
    private let changes: @Sendable (Status) -> Void
    private static let log = Logger(subsystem: "dev.pi2.ios", category: "relay")

    init(
        mac: PairedMac, keys: PairedKeys, build: RelayBuild, connector: any RelayConnector, options: RelayOptions, itemMemory: RelayItemMemory = RelayItemMemory(),
        changed: @escaping @Sendable (Status) -> Void
    ) throws {
        client = try RelayClient(
            relay: mac.relay, role: .device(mac.pairing, mac.device), build: build,
            signer: try DeviceStatementSigner(keys.device).relaySigner, connector: connector, options: options, itemMemory: itemMemory)
        changes = changed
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
                // A new socket: the relay is given the token again on it (it writes it only when it changed).
                state.giving.socket += 1
                state.giving.given = nil
                // And the mailbox is taken on it, whatever its count says, without the pause a run of `mail` built up.
                state.taking.due = true
                state.taking.pause = Self.takePause
            case let .macOnline(online):
                state.status.macOnline = online
                status = state.status
            case .mail:
                state.taking.due = true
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
                // A Mac's notices never reach a phone's client.
                break
            }
        }
        closing?.close()
        if let status { changes(status) }
        if case .deviceReady = event { giveIfDue() }
        switch event {
        case .deviceReady, .mail: takeIfDue()
        default: break
        }
    }

    // MARK: - The mailbox (#1207)

    /// Who keeps what the mailbox holds (nil: nothing is taken). A reader given while the relay is ready takes at once.
    func read(with reader: (any MailboxReading)?) {
        state.withLock { state in
            state.taking.reader = reader
            if reader != nil { state.taking.due = true }
        }
        takeIfDue()
    }

    /// Starts the taker if a take is owed, the relay is ready, there is a reader, and none runs.
    private func takeIfDue() {
        let start = state.withLock { state in
            guard !state.taking.running, state.taking.due, state.status.ready, state.taking.reader != nil else { return false }
            state.taking.running = true
            return true
        }
        guard start else { return }
        let client = client
        Task {
            while true {
                let next: (any MailboxReading)? = self.state.withLock { state in
                    guard state.taking.due, state.status.ready, let reader = state.taking.reader else {
                        state.taking.running = false
                        return nil
                    }
                    state.taking.due = false
                    return reader
                }
                guard let reader = next else { return }
                self.takes.withLock { $0 += 1 }
                let genuine = TakeKept()
                do {
                    // Kept, remembered, then acknowledged: `took` names only what `keep` was done with (remotekit.md).
                    _ = try await client.take { taken in
                        let kept = try await reader.keep(taken)
                        await client.remember(kept.remember)
                        await reader.remembered(await client.itemMemory)
                        if kept.genuine { genuine.value.withLock { $0 = true } }
                        return kept.done
                    }
                } catch {
                    Self.log.notice("the mailbox was not taken: \(Self.describe(error), privacy: .public)")
                }
                // A take that kept something genuine lets the next come soon; one that kept nothing (a relay repeating
                // `mail`, or handing over what does not open) waits longer each time, up to a minute or so.
                let pause = self.state.withLock { state in
                    state.taking.pause = genuine.value.withLock { $0 } ? Self.takePause : min(state.taking.pause * 2, Self.longestTakePause)
                    return state.taking.pause
                }
                let owed = self.state.withLock { $0.taking.due }
                if owed { try? await Task.sleep(for: pause) }
            }
        }
    }

    // MARK: - The push token

    /// The push token the relay is to have (nil: none to give): given now if the relay is ready, else at its next `ready`.
    func give(_ token: RelayPushToken?) {
        state.withLock { $0.giving.token = token }
        giveIfDue()
    }

    /// Starts the giver if the relay is ready and has not taken the newest token on this socket, and none runs.
    private func giveIfDue() {
        let start = state.withLock { state in
            guard !state.giving.running, state.status.ready, let token = state.giving.token, state.giving.given != token else { return false }
            state.giving.running = true
            return true
        }
        guard start else { return }
        let client = client
        Task {
            // One socket's failure is not tried again on that socket: its next `ready` tries again.
            var failedOn: Int?
            while true {
                let next: (token: RelayPushToken, socket: Int)? = self.state.withLock { state in
                    guard state.status.ready, let token = state.giving.token, state.giving.given != token, state.giving.socket != failedOn else {
                        state.giving.running = false
                        return nil
                    }
                    return (token, state.giving.socket)
                }
                guard let next else { return }
                do {
                    try await client.setPushToken(next.token.apns, environment: next.token.environment)
                    self.state.withLock { state in
                        if state.giving.socket == next.socket { state.giving.given = next.token }
                    }
                } catch {
                    // The token itself is never logged (docs/iphone.md 5.3).
                    Self.log.notice("the relay did not take the push token: \(Self.describe(error), privacy: .public)")
                    failedOn = next.socket
                }
            }
        }
    }

    /// What went wrong giving the token or taking the mailbox, in words that name nothing either carries.
    private static func describe(_ error: any Error) -> String {
        if let error = error as? MailboxNotNow { return "not now (\(error))" }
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

/// Whether a take kept something genuine, as its closure says.
private final class TakeKept: Sendable {
    let value = Mutex(false)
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
