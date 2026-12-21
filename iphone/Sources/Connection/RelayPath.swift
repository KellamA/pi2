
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
/// and nothing is taken back at the end of a pairing: the relay drops the token with the phone's slot (`leave`, or the
/// Mac's `removeDevice`).
///
/// It gives the Live Activities' tokens the same way (`give(activities:)`, #1204): each running activity's token at each
/// `ready` and whenever it changes (`activityToken`), and `dropActivity` for each activity that ended, once the relay
/// took it on any socket (`dropped` tells the connection). The device token goes first, then the drops, which make room
/// among the relay's five, then the activities' tokens; a request that failed on a socket is not asked again on it.
/// `give(activities: nil)` gives and drops none.
///
/// It takes the device token back (`takeTokenBack`, `dropToken`, #1188) when iOS took it away while the phone is paired:
/// once, first, on the first socket that takes it, after which `tokenDropped` tells the connection; a new token given
/// meanwhile, or `give(nil)` (the pairing ending, whose leave drops it with the slot), calls it off.
///
/// A relay path a stop keeps open for an attach's answer or a `sessionEnd` (`holdThisSocketOnly`, #1188) is not
/// connected again when the relay drops its socket: what it was kept for went with that socket, and a new one would only
/// sign a hello for nothing. It is stopped instead. Whether such a path ends at a drop or is taken back for the next
/// session (`takeBack`) is decided under one lock (#1254): a drop and a take-back at the same moment never both win, so
/// the next session is never handed a path that is being stopped. The client asks that same lock before it dials again
/// (`DialAgainGate`, #1254): a reader slow to hear of the drop, or a stop slow to land, past the client's wait before it
/// dials again, no longer lets it dial (GitHub's job 156571688063).
///
/// A drop the client could not report, its events past `RelayOptions.eventBuffer` dropped unread (remotekit.md), is taken
/// for one as soon as the client says it opens the next socket or has it ready (#1273): the channel on the socket that
/// went is closed, and nothing is sent as if it were still up. A path kept for a stop's last words ends there, and is not
/// marked ready on the next socket (#1254). Its reason is not known, and the log says so.
///
/// A stopped path (`stop`, the end of a leave, or a drop of a socket kept alone) is never marked ready again, and starts
/// neither the giver nor the taker, though its client may still bring a socket's `ready` before its own stop lands
/// (#1254).
///
/// It takes the phone's mailbox (`read(with:)`, #1207; docs/iphone.md 5.3): at each `ready` and whenever the relay says
/// there is mail, one take at a time, through RemoteKit's acknowledged `take`, whose closure hands what came to the
/// reader (`PhoneMailbox`), remembers what it kept, and names what it is done with for `took`. `mail` and `ready`'s
/// count are the relay's word: a take is made at every `ready` whatever it says, and `mail` that brings nothing kept
/// makes the next take wait longer (`takePause`, doubling up to `longestTakePause`), so that a relay repeating it
/// cannot make the phone spin. Nothing is taken while it has no reader: before the store is joined, once the session
/// ended, and once the phone is unpaired or unpairing.
///
/// **The order at a `ready`** (#1207 with #1204): the mailbox first, then the tokens. The giver waits until the socket's
/// first take has ended (its `took` sent, or the take failed), then gives the device token, the drops and the activities'
/// tokens in #1204's order, one request at a time. With no reader joined, the giver waits for nothing. After that, a take
/// asked for by `mail` and the giver's requests share the client's one request at a time, first come, first served, so
/// each waits behind at most one request of the other's. A request the relay never answers holds what is behind it on that
/// socket only until the client takes the socket for dead (`RelayOptions.answerWithin`, looked at with each ping: about a
/// minute with the defaults); every request still waiting then fails at once, nothing more goes on that socket, and the
/// next socket begins again with the take. So the wait does not grow with the number of requests: at most one unanswered
/// request's limit for each socket, however many tokens and activities there are.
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
        case dropToken
        case activity(ItemID, RelayActivityToken)
        case drop(ItemID)

        /// What a failure is remembered by, for the rest of the socket.
        enum Key: Hashable {
            case token
            case dropToken
            case activity(ItemID)
            case drop(ItemID)
        }

        var key: Key {
            switch self {
            case .token: .token
            case .dropToken: .dropToken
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
        /// iOS took the token away while paired: the relay is to drop the one it holds, once, on any socket (#1188).
        var dropToken = false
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
            if dropToken, !failed.contains(.dropToken) { return .dropToken }
            if let token, given != token, !failed.contains(.token) { return .token(token) }
            guard let activities else { return nil }
            if let id = activities.ended.first(where: { !dropped.contains($0) && !failed.contains(.drop($0)) }) { return .drop(id) }
            let due = activities.tokens
                .filter { id, token in givenActivities[id] != token && !dropped.contains(id) && !failed.contains(.activity(id)) }
                .min { $0.key.text < $1.key.text }
            return due.map { .activity($0.key, $0.value) }
        }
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
        /// The last socket (by `Giving.socket`) whose first take has ended, kept or not: the giver waits for it.
        var doneOn = 0
        /// A new socket came ready while the taker waited out a pause: it takes at once.
        var wake = false
    }

    /// Whether the giver waits for the mailbox: a reader is joined and this socket's first take has not ended yet. A ready
    /// takes the mailbox first, then gives the tokens (see the order at the top of this type).
    private static func waitsForTake(_ state: (status: Status, link: RelayChannelLink?, giving: Giving, taking: Taking)) -> Bool {
        state.taking.reader != nil && state.taking.doneOn < state.giving.socket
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
    /// Told of each ended activity whose token the relay dropped (#1204).
    private let dropped: @Sendable (ItemID) -> Void
    /// Told when the relay dropped the device token (#1188).
    private let tokenDropped: @Sendable () -> Void
    /// Kept open for the socket it is on alone (`holdThisSocketOnly`), and whether it was stopped, or a drop decided to
    /// stop it: one lock for both, which `takeBack` and a drop each read and change at once (#1254).
    private let ending = Mutex((socketOnly: false, stopped: false))
    private static let log = Logger(subsystem: "dev.pi2.ios", category: "relay")
    #if DEBUG
    /// A check's hook, called when a drop has decided to stop a path kept for its socket alone, before it is stopped: a
    /// test opens the next session there, where a take-back once raced the drop (#1254). Nil outside the phone's tests,
    /// and not in a release build at all.
    let whenDropEnds = Mutex<(@Sendable () async -> Void)?>(nil)
    /// A check's hook, awaited before each of the client's events is handled: a test holds the reader there, so that the
    /// client's buffer fills and its notice of a drop is lost in the middle of a session (#1254). Read by the path's reader
    /// from the task that started the path; nil outside the phone's tests, and not in a release build at all. A test that
    /// sets it around `RemoteConnection.start()` reaches the tasks `start()` makes too, and any path started from them
    /// (none is today).
    @TaskLocal static var beforeEachEvent: (@Sendable (RelayEvent) async -> Void)? = nil
    /// How many times the giver was started, and how many requests it began: for the checks, as `takes` counts the takes
    /// (#1254, item 116). A stopped client refuses a request before it sends it, so nothing outside the path can tell
    /// whether a stopped path started its giver or began a request. Not in a release build at all.
    let givers = Mutex(0)
    let gives = Mutex(0)
    /// How many times the taker was started (`takeIfDue`), as `givers` counts the giver's starts (#1254, item 121): a
    /// taker started on a stopped path begins no take, its loop checking the stop again, so `takes` alone cannot tell
    /// whether its start check held. Not in a release build at all.
    let takers = Mutex(0)
    #endif

    init(
        mac: PairedMac, keys: PairedKeys, build: RelayBuild, connector: any RelayConnector, options: RelayOptions,
        itemMemory: RelayItemMemory = RelayItemMemory(),
        changed: @escaping @Sendable (Status) -> Void, dropped: @escaping @Sendable (ItemID) -> Void = { _ in },
        tokenDropped: @escaping @Sendable () -> Void = {}
    ) throws {
        let gate = DialAgainGate(connector)
        client = try RelayClient(
            relay: mac.relay, role: .device(mac.pairing, mac.device), build: build,
            signer: try DeviceStatementSigner(keys.device).relaySigner, connector: gate, options: options, itemMemory: itemMemory)
        changes = changed
        self.dropped = dropped
        self.tokenDropped = tokenDropped
        gate.again.withLock { $0 = { [weak self] in await self?.dialsAgain() ?? false } }
    }

    var status: Status { state.withLock { $0.status } }

    /// Whether `stop` (or the end of a leave, or a drop of a socket kept alone) stopped it: it never connects again.
    var isStopped: Bool { ending.withLock { $0.stopped } }

    func start() {
        let client = client
        Task {
            await client.start()
            #if DEBUG
            let hold = Self.beforeEachEvent
            #endif
            for await event in client.events {
                #if DEBUG
                if let hold { await hold(event) }
                #endif
                await self.handle(event)
            }
        }
    }

    func stop() {
        ending.withLock { $0.stopped = true }
        let client = client
        Task { await client.stop() }
        state.withLock { $0.link }?.close()
    }

    /// Kept open after the session ended for what a stop still waits for on this socket, an attach's answer or a
    /// `sessionEnd` (#1169), until `takeBack`. Meanwhile a socket the relay drops is not replaced: the client is stopped,
    /// since a new socket could carry neither, and its hello would be signed by the device key for nothing (#1188).
    func holdThisSocketOnly() {
        ending.withLock { $0.socketOnly = true }
    }

    /// Taken back for the next session: its sockets are replaced again when dropped. False when it is stopped already, or
    /// a drop has decided to stop it, which the same lock tells (#1254): the caller then opens a new path.
    func takeBack() -> Bool {
        ending.withLock { ending in
            guard !ending.stopped else { return false }
            ending.socketOnly = false
            return true
        }
    }

    /// Whether the socket that went ends this path, kept for it alone: decided and marked stopped at once, under the lock
    /// `takeBack` takes, so that a `takeBack` from now on answers false (#1254). True once, to whichever asks first: the
    /// reader at the drop, or the client about to dial again.
    private func dropEndsIt() -> Bool {
        ending.withLock { ending in
            guard ending.socketOnly, !ending.stopped else { return false }
            ending.stopped = true
            return true
        }
    }

    /// A drop ended this path (`dropEndsIt`): said, and a check's hook called, before it is stopped.
    private func droppedKeptSocket() async {
        Self.log.notice("a relay connection kept for a stop's last words dropped: not connected again")
        #if DEBUG
        if let hook = whenDropEnds.withLock({ $0 }) { await hook() }
        #endif
    }

    /// Asked by the client before each dial after its first (`DialAgainGate`, #1254): not once the path is stopped, nor
    /// when the socket that went was the one it was kept for alone, which this decides as the reader does at the drop.
    /// Only the client's wait before it dials again (half a second at least by default) stood between the drop's decision
    /// and the stop it called, so a reader or a stop that a busy runner held longer let it dial and sign a hello for
    /// nothing. A path taken back (`takeBack`) dials again as any other does.
    private func dialsAgain() async -> Bool {
        if dropEndsIt() {
            // The drop not heard yet: the reader is behind, or the client dropped its word with the events past its
            // buffer (#1273). Taken down here as the reader takes down a dropped socket, so that no channel stays on it and
            // it does not stay ready with its client stopped.
            let (status, closing) = state.withLock { state in
                state.status.ready = false
                defer { state.link = nil }
                return (state.status, state.link)
            }
            closing?.close()
            await droppedKeptSocket()
            changes(status)
        }
        guard isStopped else { return true }
        // Its stop may not have landed: it lands now, before the dial it ends, so nothing is dialled or signed.
        await client.stop()
        return false
    }

    /// `reasonUnknown`: a drop the client never reported, whose reason no one here knows (#1254).
    private func handle(_ event: RelayEvent, reasonUnknown: Bool = false) async {
        // A new socket, being opened or ready, while the one before is still taken for up: that socket went, and its
        // `disconnected` was lost, as the client drops the events past `RelayOptions.eventBuffer` that this end has not read
        // yet, that one among them (remotekit.md). It is handled as dropped first, so that no channel stays on it, no
        // request is sent as if it were up, and a socket kept for a stop's last words ends there (#1273).
        if Self.opensASocket(event), state.withLock({ $0.status.ready }) {
            Self.log.notice("a relay connection went without a word of its drop (events this end had not read were dropped)")
            // `.lost` and `retryAt` are read by nothing here: the log line says the reason is unknown (#1254).
            await handle(.disconnected(.lost, retryAt: 0), reasonUnknown: true)
            // A path kept for a stop's last words was stopped by that drop (#1188): the next socket's `ready` does not mark
            // it ready again, nor give the tokens on it, before its client has stopped (#1254).
            if isStopped { return }
        }
        var status: Status?
        var closing: RelayChannelLink?
        var endsHere = false
        state.withLock { state in
            switch event {
            case let .deviceReady(macOnline, _):
                // A stopped path whose client came ready before its stop landed: not marked ready (#1254).
                guard !isStopped else { break }
                state.status.ready = true
                state.status.macOnline = macOnline
                status = state.status
                // A new socket: the relay is given the tokens again on it (it writes each only when it changed), and
                // what failed on the last one is asked again.
                state.giving.socket += 1
                state.giving.given = nil
                state.giving.givenActivities = [:]
                state.giving.failed = []
                // And the mailbox is taken on it, whatever its count says, without the pause a run of `mail` built up.
                state.taking.due = true
                state.taking.pause = Self.takePause
                state.taking.wake = state.taking.running
            case let .macOnline(online):
                state.status.macOnline = online
                status = state.status
            case .mail:
                state.taking.due = true
            case let .data(_, bytes):
                state.link?.inbox.push(bytes)
            case let .disconnected(drop, _):
                Self.log.notice("relay connection dropped: \(reasonUnknown ? "reason unknown" : String(describing: drop), privacy: .public)")
                state.status.ready = false
                closing = state.link
                state.link = nil
                status = state.status
                endsHere = dropEndsIt()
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
        if endsHere {
            await droppedKeptSocket()
            stop()
        }
        if let status { changes(status) }
        if case .deviceReady = event { giveIfDue() }
        switch event {
        case .deviceReady, .mail: takeIfDue()
        default: break
        }
    }

    /// Whether the client says a new socket is being opened, or is ready: either means the socket before is gone.
    private static func opensASocket(_ event: RelayEvent) -> Bool {
        switch event {
        case .connecting, .deviceReady: true
        default: false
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
        // No reader: nothing for the giver to wait for.
        if reader == nil { giveIfDue() }
    }

    /// Starts the taker if a take is owed, the relay is ready, there is a reader, and none runs.
    private func takeIfDue() {
        let start = state.withLock { state in
            guard !state.taking.running, state.taking.due, state.status.ready, !isStopped, state.taking.reader != nil else { return false }
            state.taking.running = true
            return true
        }
        guard start else { return }
        #if DEBUG
        takers.withLock { $0 += 1 }
        #endif
        let client = client
        Task {
            while true {
                let next: (reader: any MailboxReading, socket: Int)? = self.state.withLock { state in
                    guard state.taking.due, state.status.ready, !self.isStopped, let reader = state.taking.reader else {
                        state.taking.running = false
                        return nil
                    }
                    state.taking.due = false
                    state.taking.wake = false
                    return (reader, state.giving.socket)
                }
                guard let next else {
                    // No take to make now (the relay dropped, or no reader): the giver is not held by one.
                    self.giveIfDue()
                    return
                }
                let reader = next.reader, socket = next.socket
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
                // The socket's first take has ended, kept or not: the tokens go now.
                let first = self.state.withLock { state in
                    guard state.taking.doneOn < socket else { return false }
                    state.taking.doneOn = socket
                    return true
                }
                if first { self.giveIfDue() }
                // A take that kept something genuine lets the next come soon; one that kept nothing (a relay repeating
                // `mail`, or handing over what does not open) waits longer each time, up to a minute or so.
                let pause = self.state.withLock { state in
                    state.taking.pause = genuine.value.withLock { $0 } ? Self.takePause : min(state.taking.pause * 2, Self.longestTakePause)
                    return state.taking.pause
                }
                let owed = self.state.withLock { $0.taking.due }
                if owed { await self.waitOut(pause) }
            }
        }
    }

    /// Waits out a pause between takes, or until a new socket comes ready, which takes at once.
    private func waitOut(_ pause: Duration) async {
        let end = ContinuousClock.now + pause
        while ContinuousClock.now < end {
            if state.withLock({ $0.taking.wake }) { return }
            try? await Task.sleep(for: min(.milliseconds(100), end - ContinuousClock.now))
        }
    }

    // MARK: - The push token

    /// The push token the relay is to have (nil: none to give): given now if the relay is ready, else at its next `ready`.
    func give(_ token: RelayPushToken?) {
        state.withLock { state in
            state.giving.token = token
            // A new token takes the dropped one's place at the relay; none at all (the pairing ending) asks nothing.
            state.giving.dropToken = false
        }
        giveIfDue()
    }

    /// iOS took the device token away while paired (#1188): the relay is to drop the one it holds (`dropToken`), now if it
    /// is ready, else at its next `ready`, once.
    func takeTokenBack() {
        state.withLock { state in
            state.giving.token = nil
            state.giving.dropToken = true
            // Whatever this socket took before, a token given after the drop is given again, the same one included.
            state.giving.given = nil
        }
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
            guard !state.giving.running, state.status.ready, !isStopped, !Self.waitsForTake(state), state.giving.next != nil else { return false }
            state.giving.running = true
            return true
        }
        guard start else { return }
        #if DEBUG
        givers.withLock { $0 += 1 }
        #endif
        let client = client
        Task {
            while true {
                // Read afresh before each request: a `give(nil)` or `give(activities: nil)` meanwhile stops what it named.
                let next: (request: Request, socket: Int)? = self.state.withLock { state in
                    guard state.status.ready, !self.isStopped, !Self.waitsForTake(state), let request = state.giving.next else {
                        state.giving.running = false
                        return nil
                    }
                    return (request, state.giving.socket)
                }
                guard let next else { return }
                #if DEBUG
                self.gives.withLock { $0 += 1 }
                #endif
                do {
                    switch next.request {
                    case let .token(token):
                        try await client.setPushToken(token.apns, environment: token.environment)
                        self.state.withLock { state in
                            if state.giving.socket == next.socket { state.giving.given = token }
                        }
                    case .dropToken:
                        try await client.dropToken()
                        // Done at the relay, whatever socket comes next; unless a token came meanwhile, which it now has.
                        let done = self.state.withLock { state in
                            // The relay holds no token now, whatever this socket was given before.
                            state.giving.given = nil
                            guard state.giving.dropToken else { return false }
                            state.giving.dropToken = false
                            return true
                        }
                        if done { self.tokenDropped() }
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
        case .dropToken: "the drop of the push token"
        case .activity: "a Live Activity's token"
        case .drop: "the drop of a Live Activity's token"
        }
    }

    /// What went wrong giving a token or taking the mailbox, in words that name nothing either carries.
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
        ending.withLock { $0.stopped = true }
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

/// The relay path's connector (#1254): the client's first dial goes straight through; each after it, once a socket went,
/// asks the path first (`again`), and is refused (the client then stopped) when the path says no.
private final class DialAgainGate: RelayConnector {
    private let connector: any RelayConnector
    private let dialled = Mutex(false)
    /// Set once the path is made; nil (never, after that) refuses nothing.
    let again = Mutex<(@Sendable () async -> Bool)?>(nil)

    init(_ connector: any RelayConnector) {
        self.connector = connector
    }

    func connect(to url: URL, pairing: PairingID?) async throws -> any RelaySocket {
        let first = dialled.withLock { dialled in
            defer { dialled = true }
            return !dialled
        }
        if !first, let again = again.withLock({ $0 }), !(await again()) { throw CancellationError() }
        return try await connector.connect(to: url, pairing: pairing)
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
