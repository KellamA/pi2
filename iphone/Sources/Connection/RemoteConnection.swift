
import Foundation
import Observation
import os
import RemoteKit

/// The connection to the paired Mac (docs/iphone.md 3.4, 5.1, 5.3, 5.4, 5.8, 6.5): the one object `App/` holds. It
/// reaches the Mac by whichever path comes first, home or relay, attaches with both signatures, carries the engine's
/// lines through `transport()`, resumes the session on a new channel when one drops, and says where it stands in
/// `connection`, in the words the connection bar draws.
///
/// What it acts on, and what it only shows:
/// - It unpairs (deletes the keys and the record) on the Mac's signed revocation alone, checked against the identity
///   key kept from pairing. Nothing the relay says is acted on: a stop with `left`, `removed` or any other word is
///   shown (`problem`), the relay path stays down until `start` is called again, and the home path is still tried.
/// - A refusal that trying again cannot help (`update`, `suspended`, `presence`, `clock`) stops it, with `problem`
///   saying what to do, until the person's word (`tryAgain`) or the next `start`; `resume` sends it to attach afresh
///   once; anything else, or a channel that closes with no word, is tried again after a wait that grows.
/// - While its presence key waits to be accepted on the Mac (Face ID set up again, 3.2), it offers the key in place of
///   attaching, once for each `start` or `tryAgain`, a timeout or an unreadable answer included (#891): an offer of the waiting key is free at the Mac, but an attach
///   under it would be refused. Told the key waits, it stops with `problem` saying to accept it on the Mac; told it is
///   accepted, it attaches at once, under it; any other end of an offer stops it too, since a refused offer counts
///   towards suspending the device.
/// - It moves the session between paths (5.8, #693): over the relay, the Mac's addresses are tried in the background,
///   and once one gives a channel whose Mac proves itself, the session resumes there and the relay channel is closed;
///   when a channel drops, the next attempt resumes the session wherever the Mac answers (the relay, at once).
/// - It hands the relay path this phone's push token (#1203; docs/iphone.md 3.3 step 9 and 7): the device token iOS
///   gave, as `pushTokens` reads it, with the build's push environment, from the first `start` on, and again whenever it
///   changes; the relay path gives it at each `ready`, and takes it back (`dropToken`) when iOS takes it away while the
///   phone stays paired (#1188). Never once the phone is unpaired or unpairing: as either begins,
///   every relay connection it holds (the session's, which may carry the leave, and one an earlier stop left open) is
///   told to give none, even at a `ready` to come; and never on the relay connection opened for a leave alone. A token
///   request already on the wire when that happens is not called back.
/// - It hands the relay path the Live Activities' tokens the same way (#1204; docs/iphone.md 7): each running activity's
///   token and each ended activity to drop, as `activityTokens` reads them, from the first `start` on and at each change;
///   the relay path gives them at each `ready`, and says when the relay dropped one, which `activityTokens` then forgets.
///   Under the same rules as the device token: none once the phone is unpaired or unpairing, nor on the leave's
///   connection. At the end of a pairing nothing is dropped: the relay forgets the activities with the phone's slot.
/// - It reads the phone's mailbox at the relay and puts the Outbox in the Mac's (#1207; docs/iphone.md 5.3, section 7
///   step 4), once `App/` has joined the store and the Outbox to it (`mailbox`): the session's relay path takes the
///   mailbox at each `ready` and on `mail`; and while the Mac is out of reach (the last attempt failed, and the relay
///   does not say the Mac is there), what waits in the Outbox is sealed and put in the Mac's mailbox (`MailboxCourier`),
///   as is anything handed to the mailbox before, whatever the path. The channel's courier (`EngineOutboxCourier`)
///   stays the way while the Mac is reached. Nothing is taken or put once the phone is unpaired or unpairing (the
///   relay paths are told to take nothing more, and the mailbox is closed), on the relay connection opened for a leave
///   alone, or once the session ended.
@MainActor
@Observable
final class RemoteConnection {
    /// What the connection bar says: `.connecting`, `.connected(path, relayReachable:)`, `.outOfReach(lastSeen:)`, and
    /// `.notPaired` once the Mac revoked this phone.
    private(set) var connection: AppSession.Connection = .connecting
    /// Why it stopped trying, or what the relay said, for the bar or a sheet to show; nil when all is well.
    private(set) var problem: ConnectionProblem?
    /// The Mac's name, as `paired` gave it.
    let macName: String
    /// The Mac revoked this phone: its keys and record are deleted, and the first screen comes back.
    private(set) var unpaired = false
    /// The person is unpairing it here (`unpairHere`): nothing starts again while the relay is told.
    @ObservationIgnored private var unpairing = false

    @ObservationIgnored private var mac: PairedMac
    @ObservationIgnored private let keys: PairedKeys
    @ObservationIgnored private let keyStore: any PairingKeySource
    @ObservationIgnored private let store: any PairingStore
    @ObservationIgnored private let routes: Routes
    @ObservationIgnored private let build: String
    @ObservationIgnored private let now: @Sendable () -> Date
    /// Where the phone's device token is read from, for the relay (#1203).
    @ObservationIgnored private let pushTokens: PushTokenSource
    /// The push token as last read, which the session's relay path is handed; nil while there is none to give.
    @ObservationIgnored private var pushToken: RelayPushToken?
    /// The token is followed (from the first `start`), until the phone is unpaired or unpairing; the Live Activities'
    /// tokens with it.
    @ObservationIgnored private var followsPushToken = false
    /// Where the Live Activities' tokens are read from, for the relay (#1204).
    @ObservationIgnored private let activityTokens: ActivityTokenSource
    /// The Live Activities' tokens and ends as last read, which the session's relay path is handed; nil while none.
    @ObservationIgnored private var relayActivities: RelayActivities?
    @ObservationIgnored private var relay: RelayPath?
    /// The phone's mailbox at the relay (#1207), which `App/` joins once the connection is made: the store and the
    /// Outbox it keeps into. Nil: nothing is taken from the mailbox or put in it.
    @ObservationIgnored var mailbox: PhoneMailbox? {
        didSet { mailboxJoined() }
    }
    /// A round of putting the Outbox in the mailbox is under way; another was asked for meanwhile.
    @ObservationIgnored private var mailboxRound = false
    @ObservationIgnored private var mailboxAgain = false
    /// The last round stopped on an item the relay did not take: none goes until `mailboxRetry` has passed or the relay
    /// is ready on a new socket, so that a relay that refuses every put is not asked again at once.
    @ObservationIgnored private var mailboxHeld = false
    @ObservationIgnored private var mailboxRetrying = false
    /// What was still pending and carried when the last round ended (an item too long for the mailbox): a change of the
    /// Outbox that adds nothing to it starts no round, so that a round's own writes do not start the next.
    @ObservationIgnored private var mailboxSettled: Set<String> = []
    @ObservationIgnored private var mailboxSettling = false
    @ObservationIgnored private var followsConnection = false
    /// An attempt since the last `start` or attach reached the Mac on no path: the Mac is out of reach, not only being
    /// reached for (a session starts out of reach until its first attempt ends).
    @ObservationIgnored private var reachFailed = false
    @ObservationIgnored private var relayWasReady = false
    /// How long after a round the relay did not take the next is tried. A check gives it less.
    @ObservationIgnored var mailboxRetry: Duration = .seconds(30)
    /// How long after the Outbox changes a round starts: a notification action's answer, written to the Outbox and sent
    /// to the mailbox by its own round at once (`PushActions`, #691), goes by that round, which says what came of it.
    @ObservationIgnored var mailboxSettle: Duration = .seconds(1)
    /// Whether each put in the mailbox asks Face ID (4.3's fallback, #1254, item 64): read from the session's presence
    /// signatures (`PresenceSigning.asksFaceIDEachSignature`) unless a check says.
    @ObservationIgnored var putsAskFaceID: (@MainActor () -> Bool)?
    /// The relay path a stop left open while an attach sent over it waits for the Mac's answer (#1169): stopped once every
    /// stop's hold on it has ended (`holds`), unless `start` took it back for the next session first.
    @ObservationIgnored private var lingering: RelayPath?
    /// What each stop keeps a relay path open for, a hold of its own for each stop (#1188): an attach's answer, a channel's
    /// last lines to be sent, each hold with its own count and its own limit. A relay path is stopped only once no hold on
    /// it is left, and a channel of the next session waits on it until then (`isHeld`).
    @ObservationIgnored private var holds: [RelayHold] = []
    /// The attach of this connection's own that waits over the relay, by its round's stop flag: what a stop keeps the relay
    /// path open for.
    @ObservationIgnored private var attachOnRelay: AttachStopped?
    /// The device token iOS gave was taken away while paired (#1188): the relay is to drop the one it holds (`dropToken`),
    /// until a relay path says it did or iOS gives a token again.
    @ObservationIgnored private var tokenTakenBack = false
    @ObservationIgnored private var runner: Task<Void, Never>?
    @ObservationIgnored private var channel: OpenChannel?
    /// The session moving to another path (5.8): the channel it is on, the channel it was resumed on, and how many of
    /// that channel's first lines it had already — the lines in flight at the moment of the move, which come twice.
    @ObservationIgnored private var move: (from: OpenChannel, to: OpenChannel, skip: Int)?
    /// The channel a move from is being made on (5.8): its acks are held until the Mac has resumed elsewhere or the
    /// round has ended, so that nothing it prunes its buffer by lies above the count the resume names.
    @ObservationIgnored private var heldAcks: OpenChannel?
    @ObservationIgnored private var current: ChannelTransport?
    @ObservationIgnored private var session: SessionID?
    @ObservationIgnored private var lastSeen: Date?
    /// The client's lines written while no channel carried the session, sent first on the next channel that carries the
    /// same session. They are that session's alone: when it ends (`forgetSession`, which `stop` calls too), they go with
    /// it, and their calls fail with its transport. Kept past a stop, they went at the first attach of a later Face ID
    /// session, minutes or hours on, with no call waiting for their answers and nothing on the screen (#1284).
    @ObservationIgnored private var waiting: [Data] = []
    @ObservationIgnored private var lastAcked: UInt64 = 0
    @ObservationIgnored private let log = Logger(subsystem: "dev.pi2.ios", category: "connection")
    /// How long it waits before trying again, by failures in a row: as the relay's client does (remotekit.md).
    @ObservationIgnored var backoff = RelayBackoff()
    /// How long it waits before the Mac's addresses are tried again, while the session runs over the relay (5.8): a Mac
    /// that is not at home yet, or whose addresses a `device` event changes, is tried again this often. A check gives it
    /// less.
    @ObservationIgnored var moveAgain: Duration = .seconds(30)
    /// How long a channel may last (5.2): then the phone, which opens every channel, ends it with `bye` and resumes the
    /// session on a new one, made with fresh keys, as after any drop (5.8). A channel is never rekeyed. A test gives it
    /// less.
    @ObservationIgnored var channelLife: Duration = .seconds(24 * 60 * 60)
    #if DEBUG
    /// A check's hook, called the moment a move is made (5.8): the Mac has resumed the session on the new channel and
    /// the relay channel is dropped, and `carry` has not yet gone on with the new one. Nil outside the phone's tests,
    /// and not in a release build at all.
    @ObservationIgnored var whenMoved: (@MainActor () -> Void)?
    /// A check's hook, given to each relay path this makes (`RelayPath.whenDropEnds`): called when a drop has decided to
    /// stop a path kept for a stop's socket alone, before it is stopped (#1254).
    @ObservationIgnored var whenRelayDropEnds: (@Sendable () async -> Void)?
    #endif

    /// A connection for the pairing kept in `store` with the keys kept in `keyStore`, or nil when none is paired (or
    /// what is kept does not read, which counts as none: nothing half kept is used).
    static func paired(
        keyStore: any PairingKeySource, store: any PairingStore, routes: Routes = Routes(), build: String = PhoneDescription.bundleBuild,
        now: @escaping @Sendable () -> Date = { Date() }, pushTokens: PushTokenSource = .registration, activityTokens: ActivityTokenSource = .shared
    ) async -> RemoteConnection? {
        guard let record = try? store.load(), let keys = try? await keyStore.pairedKeys() else { return nil }
        return try? RemoteConnection(
            record: record, keys: keys, keyStore: keyStore, store: store, routes: routes, build: build, now: now, pushTokens: pushTokens,
            activityTokens: activityTokens)
    }

    init(
        record: PairingRecord, keys: PairedKeys, keyStore: any PairingKeySource, store: any PairingStore, routes: Routes = Routes(),
        build: String = PhoneDescription.bundleBuild, now: @escaping @Sendable () -> Date = { Date() }, pushTokens: PushTokenSource = .registration,
        activityTokens: ActivityTokenSource = .shared
    ) throws {
        mac = try record.mac()
        macName = record.macName
        self.keys = keys
        self.keyStore = keyStore
        self.store = store
        self.routes = routes
        self.build = build
        self.now = now
        self.pushTokens = pushTokens
        self.activityTokens = activityTokens
    }

    /// The engine's lines for the session being attached or kept: the same transport until the session is lost, then
    /// a new one. Hand it to `EngineSession.connect`, again each time the session says it was lost.
    func transport() -> ChannelTransport {
        if let current, current.ended == nil { return current }
        let next = ChannelTransport(connection: self)
        current = next
        return next
    }

    /// Starts reaching the Mac, and keeps at it until `stop`. Called as a session opens (after Face ID, 4.5).
    func start() {
        guard runner == nil, !unpaired, !unpairing else { return }
        problem = nil
        if relay == nil, let lingering {
            // A stop's relay connection, still open for an attach's answer: taken back rather than a second one opened,
            // which the relay would take for this phone's new socket in place of that one. Its holds stay: the next
            // session's channel waits on it until they end (#1188). One a drop stopped meanwhile, or is stopping, is not
            // taken back: the path decides that under its own lock, so a drop at this very moment cannot stop it after it
            // was taken (#1254).
            self.lingering = nil
            if lingering.takeBack() { relay = lingering }
        }
        if relay == nil {
            relayWasReady = false
            relay = relayPath(changed: { [weak self] status in Task { @MainActor in self?.relayChanged(status) } })
            relay?.start()
        }
        relay?.read(with: mailboxReader())
        if followsPushToken {
            handTokenOn()
            relay?.give(activities: relayActivities)
        } else {
            followsPushToken = true
            followPushToken()
            followActivityTokens()
        }
        reachFailed = false
        connection = lastSeen.map { .outOfReach(lastSeen: $0) } ?? .connecting
        runner = Task { [weak self] in await self?.run() }
    }

    /// Ends the session (4.5): says so on the channel (`sessionEnd`), closes it and the relay's connection, and tries no
    /// more until `start`. An attach not yet sent never goes; one waiting for the Mac's answer, a move's or the
    /// connection's own, is answered, and a session the Mac opened or resumed on it ended there (#1139, #1169), the relay's
    /// connection kept open for it if it went over the relay, for the answer's limit at most. The client's lines still
    /// waiting for a channel never go: they were the session's (#1284).
    func stop() {
        runner?.cancel()
        runner = nil
        // The session's end: nothing more is taken from the mailbox on a relay connection kept open for an attach's answer.
        relay?.read(with: nil)
        // A channel over the relay sends its `sessionEnd` through the relay's connection: that is stopped only once the
        // channel's writer has sent it (#1169, from #1182's second read), not as soon as it is queued.
        var draining: OpenChannel?
        if let channel {
            try? channel.send(.sessionEnd)
            channel.close()
            if channel.path == .relay { draining = channel }
        }
        channel = nil
        // A move landing (5.8): the Mac has resumed the session on the channel it moved to, and the relay channel is
        // dropped already, so the session is ended there; `run`, cancelled, carries that channel no further.
        if let move {
            try? move.to.send(.sessionEnd)
            move.to.close()
        }
        forgetSession("The session ended.")
        // An attach sent over the relay that waits for the Mac's answer reads it through the relay's connection, and ends
        // there the session the Mac opened on it (#1169); a channel over the relay sends its `sessionEnd` through it. The
        // connection stays open until both are done, at most for the answer's limit and a second, and nothing else goes
        // on it, the run being cancelled. The hold is this stop's own (#1188): an earlier stop's limit, or its attach's
        // late answer, never ends it.
        let attach = attachOnRelay
        if relay != nil { attachOnRelay = nil }
        if let relay {
            // Only the socket it is on now can carry either: one that is not up has closed the attach's link and the
            // channel's writer with it, and a new one would carry neither (#1188).
            let count = relay.status.ready ? (attach != nil ? 1 : 0) + (draining != nil ? 1 : 0) : 0
            if count > 0 {
                let hold = RelayHold(relay: relay, count: count, attach: attach)
                holds.append(hold)
                // A second beyond the attach's own limit, which runs from before the stop.
                let limit = Attach.answerWithin + .seconds(1)
                Task { [weak self] in
                    try? await Task.sleep(for: limit)
                    self?.end(hold)
                }
                if let draining {
                    Task { [weak self] in
                        await draining.sent()
                        self?.release(hold)
                    }
                }
            }
            if isHeld(relay) {
                if lingering !== relay { lingering?.stop() }
                lingering = relay
                // Kept open for this socket alone: a relay that drops it is not dialled again with a hello the device key
                // signs for nothing (#1188).
                relay.holdThisSocketOnly()
            } else {
                relay.stop()
            }
        }
        relay = nil
        if !unpaired { connection = .outOfReach(lastSeen: lastSeen) }
    }

    /// Whether a stop's hold on `relay` is still open. A channel of the next session waits until none is (#1188): a new
    /// channel on that connection would end the one an attach's answer or a `sessionEnd` is still on (the relay carries
    /// one channel at a time), and leave the session the Mac opened there for its resume window.
    private func isHeld(_ relay: RelayPath) -> Bool {
        holds.contains { $0.relay === relay }
    }

    /// The hold's limit passed, or nothing is left for it to wait for: once no hold is left on its relay path, a path
    /// that is lingering (not taken back for the next session) is stopped.
    ///
    /// The `isHeld` check can find no other hold today, and no test runs it (#1254): a path holds two only if a second
    /// stop finds an attach or a channel of the next session on it while the first's hold lasts, and the next session's
    /// channel waits for every hold on its path to end first (`attempts`). It is kept so that this stays right if that
    /// wait ever goes: each stop's hold must never close the path under another's (#1188).
    private func end(_ hold: RelayHold) {
        guard let index = holds.firstIndex(where: { $0 === hold }) else { return }
        holds.remove(at: index)
        let relay = hold.relay
        guard !isHeld(relay), lingering === relay else { return }
        lingering = nil
        relay.stop()
    }

    /// One thing the hold waited for is done: ended once none is left.
    private func release(_ hold: RelayHold) {
        hold.count -= 1
        if hold.count <= 0 { end(hold) }
    }

    /// A round's attach is answered, or gave up: the hold a stop made for it lets go of its relay path.
    private func attachAnswered(_ stopped: AttachStopped) {
        if attachOnRelay === stopped { attachOnRelay = nil }
        guard let hold = holds.first(where: { $0.attach === stopped }) else { return }
        hold.attach = nil
        release(hold)
    }

    /// "Unpair this iPhone" from the phone's side, and the first step of pairing again (3.3, 3.6): the session ends, the
    /// relay is told `leave`, signed with the device key, and only then are the keys and the record deleted. The leave
    /// goes whether the Mac is reachable or not: on the session's relay connection if it has one that the relay has not
    /// stopped, else on one opened for the leave alone (the phone offline until now, or the session never reached the
    /// relay), waiting up to `Routes.leaveWithin` for it to be ready and for the relay's answer. Answers whether the relay
    /// answered the leave: false means the relay may still keep this phone's slot, push token and mailbox, and the Mac
    /// hears nothing from it, which the caller says (#1087). `devices.forgetSelf`, which revokes the phone on the Mac, is
    /// a request of the engine's the app sends through its client before this. Once the Mac's signed revocation has
    /// unpaired the phone, the Mac was told and removes the phone at the relay itself: true, with nothing opened and
    /// nothing signed, the keys being gone already.
    @discardableResult
    func unpairHere() async -> Bool {
        guard !unpaired else { return true }
        unpairing = true
        // No relay connection of a pairing being ended hands the push token over again (#1203): neither the session's,
        // which may carry the leave and come ready (again) while it waits, nor one an earlier stop left open. Nor a Live
        // Activity's token, given or dropped (#1204): the leave takes them all off the relay with the phone's slot.
        relay?.give(nil)
        lingering?.give(nil)
        relay?.give(activities: nil)
        lingering?.give(activities: nil)
        // Nor takes or acknowledges its mailbox, nor puts anything in the Mac's (#1207): a take under way keeps nothing.
        relay?.read(with: nil)
        lingering?.read(with: nil)
        mailbox?.close()
        // The session's relay client, if the relay has not stopped it: `stop` below must not close its socket under the
        // leave. One the relay stopped takes no leave, and a new one is opened in its place.
        let held = relay
        relay = nil
        stop()
        let path: RelayPath?
        if let held, held.status.stopped == nil {
            path = held
        } else {
            held?.stop()
            path = relayPath(changed: { _ in })
            path?.start()
        }
        // The notice the Mac believes names its identity key, which the relay never sees (#813). A pairing made with the
        // relay off has no relay to tell (`relayPath` makes none for it): not told, at once, rather than after a wait for
        // a relay that does not exist (#1188).
        let told = await path?.leave(mac: mac.identityKey, within: routes.leaveWithin) ?? false
        if !told { log.notice("unpairing: the relay did not answer the leave") }
        await unpair()
        return told
    }

    /// Reads the push token and hands it to the session's relay path, then again at each change. Once the phone is
    /// unpaired or unpairing there is no session's relay path to hand it to (`unpair` and `unpairHere` let it go first,
    /// and `start` makes none), and the paths it had were told to give none (`give(nil)`).
    ///
    /// A token that iOS takes away while paired is taken back at the relay too (`dropToken`, #1188), so that nothing is
    /// pushed to a token this phone no longer has; never at the end of a pairing, whose leave or revocation drops it with
    /// the phone's slot.
    private func followPushToken() {
        // Unpaired or unpairing: nothing to hand on, and the observation ends here rather than re-arming at each change
        // for the life of the object (#1188).
        guard !unpaired, !unpairing else { return }
        let had = pushToken
        pushToken = withObservationTracking {
            pushTokens.current()
        } onChange: { [weak self] in
            Task { @MainActor in self?.followPushToken() }
        }
        if pushToken != nil {
            tokenTakenBack = false
        } else if had != nil {
            tokenTakenBack = true
        }
        handTokenOn()
    }

    /// The token as last read, or its drop, to the session's relay path.
    private func handTokenOn() {
        if tokenTakenBack {
            relay?.takeTokenBack()
        } else {
            relay?.give(pushToken)
        }
    }

    /// A relay path's relay dropped the token iOS took away: not asked again, unless iOS gives and takes one again.
    private func tokenDropped() {
        if pushToken == nil { tokenTakenBack = false }
    }

    /// Reads the Live Activities' tokens and ends and hands them to the session's relay path, then again at each change,
    /// as `followPushToken` does the device token, and under the same rules (#1204).
    private func followActivityTokens() {
        guard !unpaired, !unpairing else { return }
        relayActivities = withObservationTracking {
            activityTokens.current()
        } onChange: { [weak self] in
            Task { @MainActor in self?.followActivityTokens() }
        }
        relay?.give(activities: relayActivities)
    }

    /// The relay dropped an ended activity's token: it is forgotten, and not dropped again.
    private func activityDropped(_ id: ItemID) {
        activityTokens.dropped(id)
    }

    /// The phone's own connection to the relay, as this device, not started: given nothing until it is handed the tokens
    /// (the leave's connection never is), telling this connection of each activity's token the relay dropped, and
    /// remembering the mailbox items taken on the ones before (#1207). None for a pairing made with the Mac's relay switch
    /// off, whose code names the engine's placeholder (`PairedMac.noRelay`, #1169): there is no relay to reach, and a dial
    /// of the placeholder would only look up a name no resolver answers (#1188).
    private func relayPath(changed: @escaping @Sendable (RelayPath.Status) -> Void) -> RelayPath? {
        guard !mac.namesNoRelay else { return nil }
        let path = try? RelayPath(
            mac: mac, keys: keys, build: RelayBuild(build) ?? RelayBuild("1")!, connector: routes.relayConnector, options: routes.relayOptions,
            itemMemory: mailbox?.itemMemory ?? RelayItemMemory(), changed: changed,
            dropped: { [weak self] id in Task { @MainActor in self?.activityDropped(id) } },
            tokenDropped: { [weak self] in Task { @MainActor in self?.tokenDropped() } })
        #if DEBUG
        path?.whenDropEnds.withLock { $0 = whenRelayDropEnds }
        #endif
        return path
    }

    // MARK: - The mailbox (#1207)

    /// The store and the Outbox were joined: the mailbox is taken on the session's relay path, and the Outbox followed.
    private func mailboxJoined() {
        guard let mailbox else { return }
        mailbox.outboxChanged = { [weak self] in self?.outboxChanged() }
        mailbox.watchOutbox()
        relay?.read(with: mailboxReader())
        if !followsConnection {
            followsConnection = true
            followConnection()
        }
        sendThroughMailbox(.connection)
    }

    /// Who keeps what the mailbox holds: nil once the pairing is ending or ended.
    private func mailboxReader() -> (any MailboxReading)? {
        guard let mailbox, !mailbox.isClosed, !unpairing, !unpaired else { return nil }
        return mailbox.reader(for: mac)
    }

    /// The Mac is out of reach: an attempt of this session reached it on no path and none has since, and the relay does
    /// not say the Mac is connected to it (a hint; a relay that says so wrongly only keeps the Outbox for the channel,
    /// where nothing is lost). Not after the Mac answered with a refusal (`stopTrying`): it was reached.
    private var macAway: Bool {
        guard reachFailed, case .outOfReach = connection else { return false }
        return relay?.status.macOnline != true
    }

    /// Whether anything may be put in the Mac's mailbox now: the session's relay path ready, and the pairing not ending.
    private var mailboxOpen: Bool {
        guard let mailbox, !mailbox.isClosed, !unpaired, !unpairing, let relay else { return false }
        return relay.status.ready && relay.status.stopped == nil
    }

    private func followConnection() {
        _ = withObservationTracking {
            connection
        } onChange: { [weak self] in
            Task { @MainActor in
                self?.followConnection()
                self?.sendThroughMailbox(.connection)
            }
        }
    }

    /// The Outbox changed: what it adds goes to the mailbox a moment later, if the Mac is still out of reach.
    private func outboxChanged() {
        guard !mailboxSettling else { return }
        mailboxSettling = true
        let settle = mailboxSettle
        Task { [weak self] in
            try? await Task.sleep(for: settle)
            self?.mailboxSettling = false
            self?.sendThroughMailbox(.outbox)
        }
    }

    private enum MailboxTrigger { case outbox, connection, relayReady, retry }

    /// Puts in the Mac's mailbox what waits for it, if the courier carries any of it now (`MailboxCourier.carries`): one
    /// round at a time, through the Outbox, which marks each item it hands over as one for the mailbox alone.
    private func sendThroughMailbox(_ trigger: MailboxTrigger) {
        // In fallback, a put may sign only for what the person asked for just now (#1254, item 64). A retry can put
        // bytes already sealed without signing; for the rest the Outbox offers Send now.
        let faceIDEachPut = self.faceIDEachPut
        if let outbox = mailbox?.outbox {
            if outbox.putsAskFaceID != faceIDEachPut { outbox.putsAskFaceID = faceIDEachPut }
            if outbox.putsWaitForThePerson != (faceIDEachPut && macAway) { outbox.putsWaitForThePerson = faceIDEachPut && macAway }
        }
        guard mailboxOpen, let mailbox, mailbox.store.isOpen else { return }
        if trigger == .relayReady || trigger == .retry {
            mailboxHeld = false
            mailboxSettled = []
        }
        guard !mailboxHeld else { return }
        let outbox = mailbox.outbox
        let inner = mailboxCourier(mailbox)
        let courier = ConnectionMailboxCourier(
            inner: inner, asksFaceID: { [weak self] in self?.faceIDEachPut ?? true },
            allows: { [weak self] item in
                guard let self else { return false }
                // A fresh Send now reopens only this ID; other settled IDs wait for a retry or relay ready.
                return !self.mailboxSettled.contains(item.id) || outbox.isAsked(item)
            })
        let eligible = { (item: OutboxItem) in
            item.isPending && inner.carries(item)
                && (!faceIDEachPut || outbox.isAsked(item) || courier.putsWithoutSigning(item))
        }
        guard outbox.items.contains(where: { eligible($0) && courier.allows($0) }) else { return }
        guard !mailboxRound else {
            mailboxAgain = true
            return
        }
        mailboxRound = true
        Task { [weak self] in
            let report = await outbox.send(through: courier)
            guard let self else { return }
            self.mailboxRound = false
            if !report.inMailbox.isEmpty || !report.notSent.isEmpty || report.stopped != nil {
                self.log.notice("Outbox to the mailbox: \(report.inMailbox.count) put, \(report.notSent.count) not sent\(report.stopped == nil ? "" : ", stopped", privacy: .public)")
            }
            self.mailboxSettled.formUnion(outbox.items.filter(eligible).map(\.id))
            self.mailboxSettled.formIntersection(outbox.items.filter(\.isPending).map(\.id))
            if report.stopped != nil { self.holdMailbox() }
            if self.mailboxAgain {
                self.mailboxAgain = false
                self.sendThroughMailbox(.outbox)
            }
        }
    }

    /// The relay did not take an item: nothing more goes until `mailboxRetry` has passed, or the relay is ready again.
    private func holdMailbox() {
        mailboxHeld = true
        guard !mailboxRetrying else { return }
        mailboxRetrying = true
        let retry = mailboxRetry
        Task { [weak self] in
            try? await Task.sleep(for: retry)
            self?.mailboxRetrying = false
            self?.sendThroughMailbox(.retry)
        }
    }

    private func mailboxCourier(_ mailbox: PhoneMailbox) -> MailboxCourier {
        MailboxCourier(
            mac: mac, keys: keys, recordKey: { [weak mailbox] in try mailbox?.readRecordKey() },
            isOpen: { [weak self] in self?.mailboxOpen ?? false },
            macAway: { [weak self] in self?.macAway ?? false },
            put: { [weak self] item, id, presence in await self?.putForOutbox(item, id: id, presence: presence) ?? .notSent },
            now: mailbox.now, sealed: mailbox.sealed)
    }

    /// Whether each put in the mailbox asks Face ID now (#1254, item 64).
    private var faceIDEachPut: Bool {
        putsAskFaceID?() ?? keys.presence.asksFaceIDEachSignature
    }

    /// `MailboxCourier`, saying whether each of its puts asks Face ID, read at each item (#1254, item 64), so that the
    /// Outbox hands it only what the person asked for just now while it does, or what it would put again with the bytes
    /// it sealed before (`MailboxSealed`), which asks no signature.
    struct ConnectionMailboxCourier: OutboxCourier {
        let inner: MailboxCourier
        let asksFaceID: @MainActor () -> Bool
        var allows: @MainActor (OutboxItem) -> Bool = { _ in true }

        static let notAsked = "Face ID is asked for each thing left in pi²’s relay, so this waits for you to send it."

        var putsInMailbox: Bool { inner.putsInMailbox }
        func readyToPut() async -> String? { await inner.readyToPut() }
        func carries(_ item: OutboxItem) -> Bool { allows(item) && inner.carries(item) }
        func putsAskFaceID() async -> Bool { asksFaceID() }

        func putsWithoutSigning(_ item: OutboxItem) -> Bool { sealedCopy(of: item) != nil }

        private func sealedCopy(of item: OutboxItem) -> Data? {
            guard let presenceKey = try? inner.keys.presence.presencePublicKeyDER() else { return nil }
            return inner.sealed?.item(for: item.id, presenceKey: presenceKey)
        }

        func deliver(_ item: OutboxItem) async -> OutboxDelivery { await deliver(item, faceIDUntil: nil) }

        func deliver(_ item: OutboxItem, faceIDUntil: ContinuousClock.Instant?) async -> OutboxDelivery {
            if faceIDUntil == nil, asksFaceID() {
                // In fallback this is a put of these exact bytes or nothing. Never pass the item to a path that could
                // sign it if the key or the cached bytes no longer match what the Outbox saw.
                guard inner.carries(item), let id = ItemID(item.id), (try? inner.recordKey()) != nil,
                      let sealed = sealedCopy(of: item), inner.isOpen() else { return .notCarried(Self.notAsked) }
                switch await inner.put(sealed, id, item.widens) {
                case .stored: return .inMailbox
                case .notSent: return .notCarried(MailboxCourier.relayDidNotTake)
                case .unknown: return .unreachable(MailboxCourier.relayDidNotTake)
                }
            }
            // Try the existing context. If it cannot sign, the session may prompt only within this item's deadline.
            let keys = inner.keys
            let prompt = faceIDUntil.map { PresencePromptPermission.mailbox(until: $0) } ?? .none
            let courier = MailboxCourier(
                mac: inner.mac, keys: PairedKeys(device: keys.device, presence: ItemPresence(inner: keys.presence, permission: prompt),
                    channel: keys.channel, publicKeys: keys.publicKeys),
                recordKey: inner.recordKey, isOpen: inner.isOpen, macAway: inner.macAway, put: inner.put,
                now: inner.now, sealed: inner.sealed)
            return await courier.deliver(item)
        }

        /// The general mailbox courier calls the connection-style signing entry point; carry this item's permission instead.
        private struct ItemPresence: PresenceSigning {
            let inner: any PresenceSigning
            let permission: PresencePromptPermission

            func presencePublicKeyDER() throws -> Data? { try inner.presencePublicKeyDER() }
            func presenceKeyWaits() throws -> Bool { try inner.presenceKeyWaits() }
            func presenceKeyWasAccepted() throws { try inner.presenceKeyWasAccepted() }
            func signPresence(_ data: Data, prompt: PresencePromptPermission) async throws -> Data {
                try await inner.signPresence(data, prompt: permission)
            }
        }
    }

    /// One Outbox item, sealed, into the Mac's mailbox on the session's relay path.
    private func putForOutbox(_ item: Data, id: ItemID, presence: Bool) async -> MailboxPut {
        guard mailboxOpen, let relay else { return .notSent }
        return await Self.put(item, id: id, presence: presence, on: relay)
    }

    /// The person's word after a problem: try again now.
    func tryAgain() {
        stop()
        start()
    }

    /// Whether the session's relay path is ready to put an item in the Mac's mailbox, waiting up to `within` for it
    /// (#1254, item 63): a notification action's round asks it before it marks an item for the mailbox (`PushMailbox`),
    /// and then puts with no wait of its own. False at once, and at each look, once Unpair has started or the Mac has
    /// revoked the phone, with no relay path, or one the relay stopped. It hands nothing out. A cancelled task waits no
    /// more: not ready, rather than look again every 50 ms until the deadline, its sleep no longer sleeping (#1254).
    func relayReady(within: Duration) async -> Bool {
        let deadline = ContinuousClock.now + within
        while true {
            guard !unpairing, !unpaired, let relay, relay.status.stopped == nil else { return false }
            if relay.status.ready { return true }
            guard !Task.isCancelled, ContinuousClock.now < deadline else { return false }
            try? await Task.sleep(for: .milliseconds(50))
        }
    }

    /// Puts a sealed item in the Mac's mailbox through the relay (docs/iphone.md 5.3), waiting up to `within` for the
    /// relay connection to be ready, as a notification action's answer goes while the Mac is away (#691; `PushMailbox`).
    /// Nil when nothing went to the relay: no relay path to put it through, it did not come ready, the pairing is ending,
    /// or the client refused the request before sending it. False when it went and is not known to be stored: refused,
    /// or its answer lost (the socket dropped, the client stopped with it on its way), so it may be in the mailbox (#1207).
    /// True when it is in the mailbox. The relay stores an item whether the Mac is connected or not, and the engine takes
    /// it only once, by its nonce (4.3). A cancelled task waits no more for the relay: nil, nothing having gone (#1254).
    func putInMailbox(_ item: Data, id: ItemID, presence: Bool, within: Duration) async -> Bool? {
        guard !unpairing, !unpaired, let relay, relay.status.stopped == nil else { return nil }
        let deadline = ContinuousClock.now + within
        while !relay.status.ready {
            guard !Task.isCancelled, ContinuousClock.now < deadline else { return nil }
            try? await Task.sleep(for: .milliseconds(50))
        }
        switch await Self.put(item, id: id, presence: presence, on: relay) {
        case .stored: return true
        case .notSent: return nil
        case .unknown: return false
        }
    }

    /// One sealed item into the Mac's mailbox on `relay`, and what became of it. Only a refusal the client makes before
    /// anything is sent is `notSent`; a request that went and came back with no answer, or the client stopped with it on
    /// its way (`stopped`, which the client gives for both), is `unknown`: it may be stored.
    private static func put(_ item: Data, id: ItemID, presence: Bool, on relay: RelayPath) async -> MailboxPut {
        do {
            switch try await relay.client.put(item, id: id, to: .mac, presence: presence) {
            case .stored, .alreadyThere: return .stored
            }
        } catch let error as RelayClientError {
            switch error {
            case .notConnected, .invalid, .wrongEnd: return .notSent
            default: return .unknown
            }
        } catch {
            return .unknown
        }
    }

    // MARK: - From the transport

    func send(line: Data, from transport: ChannelTransport) {
        guard transport === current else { return }
        guard let channel, transport.isAttached else {
            waiting.append(line)
            return
        }
        do {
            try channel.send(line: line)
            transport.went(line)
        } catch {
            waiting.append(line)
            channel.drop()
        }
    }

    /// The client let `transport` go: for another (`AppSession.start`: the store's last state while the Mac is out of
    /// reach, the lock), which fails every call still waiting on it (`EngineSession.connect`, #1254), or because it closed
    /// (`EngineSession.retry`, on the `.closed` that `ChannelTransport.end` gives it, as at `stop()`'s `forgetSession`),
    /// which fails them too. What it wrote that waits for a channel was those calls': it goes with them,
    /// rather than reach the Mac on the next channel with nobody waiting for its answer, after the person was told it may
    /// not have arrived, or after a message it carried was kept in the Outbox and taken out of it there (#1284). At
    /// `stop()` this and `forgetSession` each empty `waiting`, so each covers the other: a transport no client was started
    /// on is told nothing at its end, and `forgetSession` alone forgets its lines (#1254, items 122 and 125).
    func cancelled(_ transport: ChannelTransport) {
        if transport === current { waiting = [] }
    }

    // MARK: - The loop

    private func run() async {
        var failures = 0
        var resumeRefused = false
        // Set once the Mac answered `presenceKeyAccepted` in this run: it attaches from then on, even if the Keychain
        // could not forget that the key waited.
        var offerAccepted = false
        while !Task.isCancelled, !unpaired {
            do {
                // A channel that loses is dropped: its link closed, with no `bye` and no attach, so the Mac has no
                // session to end on it.
                let proved = try await Race.first(attempts(), closing: { $0.channel.drop() })
                // A new presence key that waits to be accepted on the Mac signs no attach there: it is offered instead, and
                // the phone never attaches while it waits (#891). A mark that cannot be read is taken as waiting: an offer
                // of the key in use is answered `presenceKeyAccepted` and counted nothing, so it costs the attach no more
                // than a channel. Every presence signature, the offer's and the attach after it, is the one key the phone
                // holds, which is the waiting key once one was made (`PhoneKeys.replacePresenceKey` writes it in place of
                // the old one).
                if !offerAccepted, (try? keys.presence.presenceKeyWaits()) != false {
                    // Once for each `start` or `tryAgain`, whatever happens to it: an answer that does not come within ten
                    // seconds, or does not read, is not offered again by itself, since the engine may have answered it with
                    // a refusal that counts towards suspending the device (a relay can hold back the answer).
                    let answer: Attach.OfferOutcome
                    do {
                        answer = try await Attach.offer(proved, mac: mac, keys: keys, build: build, now: now)
                    } catch let Attach.Failure.presence(error) {
                        stopTrying(.faceID(error))
                        return
                    } catch {
                        // No answer came, or none the phone reads: never the words for another key waiting, since the
                        // key the Mac shows may be this one (#1016).
                        if !Task.isCancelled { stopTrying(.presenceKeyNoAnswer) }
                        return
                    }
                    guard !Task.isCancelled else { return }
                    switch answer {
                    case .accepted:
                        offerAccepted = true
                        try? keys.presence.presenceKeyWasAccepted()
                        failures = 0
                        continue
                    case .refused(.presence?):
                        stopTrying(.presenceKeyWaits)
                    case let .refused(reason?) where reason != .resume:
                        stopTrying(ConnectionProblem(reason))
                    case .revoked:
                        await unpair()
                    case .dropped:
                        stopTrying(.presenceKeyNoAnswer)
                    case .refused, .closed:
                        stopTrying(.presenceKeyNotTaken)
                    }
                    return
                }
                let resume = session.flatMap { session in current.map { Attach.Resume(session: session, received: $0.received) } }
                // As a move's attach (#1139), and for the same reason (#1169): made in a task of its own, which `stop`'s
                // cancellation does not reach, and told of it. Stopped before it goes, it never goes, and the channel is
                // dropped with nothing on it; once sent, its answer is awaited, so that a session the Mac opened or resumed
                // on it is ended there, rather than left for its resume window when the channel goes.
                let stopped = AttachStopped()
                let attaching = Task { [mac = self.mac, keys = self.keys, build = self.build, now = self.now] in
                    try await Attach.attach(proved, mac: mac, keys: keys, resume: resume, build: build, now: now, going: { !stopped.isSet })
                }
                if proved.channel.path == .relay { attachOnRelay = stopped }
                let outcome: Attach.Outcome
                do {
                    outcome = try await withTaskCancellationHandler {
                        try await attaching.value
                    } onCancel: {
                        stopped.set()
                    }
                } catch {
                    attachAnswered(stopped)
                    throw error
                }
                guard !Task.isCancelled else {
                    // Stopped as the Mac answered: `sessionEnd` now, after the answer, since pi² Remote closes a channel that
                    // sends a line while its attach waits for the engine.
                    if case let .attached(_, channel) = outcome {
                        log.notice("the session was stopped while its attach waited; it is ended at the Mac too")
                        try? channel.send(.sessionEnd)
                        channel.close()
                        // Sent, not only queued, before a relay kept open for it is stopped (#1182's second read).
                        await channel.sent()
                    }
                    attachAnswered(stopped)
                    return
                }
                attachAnswered(stopped)
                switch outcome {
                case let .attached(attached, channel):
                    failures = 0
                    resumeRefused = false
                    // The lines waiting were the lost session's: its calls fail with it, and none goes to the next.
                    if !attached.resume, session != nil { forgetSession("The Mac did not resume the session.") }
                    session = attached.session
                    // Carried until it drops, or until the session moves to another path (5.8): then the channel it
                    // moved to, with the lines of it the phone had already.
                    var carried = (channel: channel, skip: 0)
                    while let next = await carry(carried.channel, attached: attached, skip: carried.skip) {
                        // Stopped as the session moved: no round on the channel it moved to, which `stop` ended.
                        guard !Task.isCancelled else {
                            next.channel.drop()
                            return
                        }
                        carried = next
                    }
                    continue
                case .refused(.resume?) where !resumeRefused:
                    // The session is gone: attach afresh at once, once (remotekit.md).
                    resumeRefused = true
                    forgetSession("The Mac could not resume the session.")
                    continue
                case let .refused(reason?) where reason != .resume:
                    stopTrying(ConnectionProblem(reason))
                    return
                case .revoked:
                    await unpair()
                    return
                case .refused, .closed:
                    failures += 1
                }
            } catch let failure as Attach.Failure {
                switch failure {
                case let .presence(error):
                    // Not after a stop: a signature that failed as the session ended marks no stopped connection.
                    if !Task.isCancelled { stopTrying(.faceID(error)) }
                    return
                case .macNotProved:
                    problem = .macNotProved
                    failures += 1
                case .deviceKey, .unreadable:
                    failures += 1
                }
            } catch {
                failures += 1
            }
            if Task.isCancelled { return }
            // An attempt of this session found no Mac on any path: what waits may go to its mailbox (#1207).
            reachFailed = true
            connection = .outOfReach(lastSeen: lastSeen)
            let wait = backoff.delay(attempt: max(failures - 1, 0), random: Double.random(in: 0..<1))
            try? await Task.sleep(for: .milliseconds(wait))
        }
    }

    /// The paths for one attempt: the Mac's last addresses and Bonjour, and the relay unless it stopped. Each goes as far
    /// as a channel whose Mac proved itself, and the first such channel is kept (5.1), not the first link: once ready,
    /// the relay gives a link at once, whether or not the Mac answers through it, and would win every race (#898).
    private func attempts() -> [@Sendable () async throws -> Attach.Proved] {
        var links = HomeReach.attempts(addresses: mac.addresses, homeKey: mac.homeKey, pairing: mac.pairing, routes: routes)
        if let relay, relay.status.stopped == nil {
            let within = routes.relayWithin
            links.append { [weak self] in
                // A stop just before still uses this connection for an attach's answer or a `sessionEnd` (#1188): the new
                // channel waits for them, a stop's limit at most, and the home paths go meanwhile.
                while await self?.isHeld(relay) == true { try await Task.sleep(for: .milliseconds(50)) }
                return Reached(link: try await relay.openLink(within: within), path: .relay)
            }
        }
        let mac = mac, keys = keys
        return links.map { link in
            {
                let reached = try await link()
                return try await Attach.prove(over: reached.link, path: reached.path, mac: mac, keys: keys)
            }
        }
    }

    /// Carries the session's lines on `channel` until it drops. `skip` is how many of its first session lines the phone
    /// already has, which a move sends twice (5.8). The channel the session moved to is returned when it moves: the
    /// session goes on there, with the count of its lines the phone already has, and nothing of the session ends.
    private func carry(_ channel: OpenChannel, attached: Attached, skip: Int = 0) async -> (channel: OpenChannel, skip: Int)? {
        self.channel = channel
        let transport = transport()
        // What the phone has had, less what this channel sends again: the count the Mac's ack is owed from.
        lastAcked = transport.received - UInt64(min(skip, Int(clamping: transport.received)))
        transport.channelStarted()
        transport.becameAttached()
        lastSeen = now()
        reachFailed = false
        connection = .connected(channel.path, relayReachable: channel.path == .relay || relay?.status.ready == true)
        var skip = skip
        let queued = waiting
        waiting = []
        for line in queued { send(line: line, from: transport) }
        if skip > 0 {
            // The lines in flight came twice, and the phone has had them: acknowledged at once, so that the Mac lets
            // them go.
            ack(force: true)
        }

        let acks = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                self?.ack(force: true)
            }
        }
        defer { acks.cancel() }
        // The channel's life, from when it was attached (5.2): at its end the channel is closed with `bye`, which the Mac
        // takes for a channel that dropped, keeping the session; the loop below then ends, and the next attempt resumes
        // the session on a new channel. A session moved to a channel of its own starts that channel's life afresh.
        let life = channelLife
        let ageing = Task { [weak self] in
            guard (try? await Task.sleep(for: life)) != nil, let self, self.channel === channel else { return }
            self.log.notice("the channel reached its life's end; the session resumes on a new one")
            channel.close()
        }
        defer { ageing.cancel() }
        // Over the relay, the Mac's addresses are tried in the background: a channel that proves there resumes the
        // session, and it moves (5.8). Cancelled with this channel, so that a move on the direct path tries none.
        let mover = channel.path == .relay ? Task { [weak self] in await self?.moveOff(channel) } : nil
        defer { mover?.cancel() }
        var bytes = 0
        while !Task.isCancelled {
            let event: ChannelEvent?
            do {
                event = try await channel.next()
            } catch {
                log.notice("channel failed: \(String(describing: error), privacy: .public)")
                break
            }
            guard let event else {
                log.notice("channel closed")
                break
            }
            // The session moved to another channel: what this one still holds is that channel's to send again.
            if self.channel !== channel { break }
            // The move is made: a line that was still in the channel comes again from the count the resume named, and
            // delivering it here would be the second time (5.8).
            if move?.from === channel { break }
            lastSeen = now()
            switch event {
            case let .line(line):
                if line.starts(with: Data(#"{"revoked":"#.utf8)), case let .revoked(revocation)? = try? ControlLine.parse(line, from: .mac) {
                    if (try? Attach.verified(revocation, mac: mac)) == true {
                        await unpair()
                        return nil
                    }
                    channel.drop()
                    break
                }
                if line.starts(with: Data(#"{"homeKey":"#.utf8)) {
                    // The home tag's key, on every attach and when the Mac makes a new one after a revocation: kept in
                    // place of the one held, never passed to the engine (remotekit.md, "The home key").
                    guard case let .homeKey(key)? = try? ControlLine.parse(line, from: .mac) else {
                        channel.drop()
                        break
                    }
                    keep(key)
                    continue
                }
                // The Mac's addresses (5.6), which the next attempt and a move try: a line of the session's, counted
                // with the rest (5.8), so it is passed on as well.
                if let addresses = MacEvent.addresses(in: line) { keep(addresses) }
                if skip > 0 {
                    // A line the move sent twice, and the phone already had: dropped by its count (5.8).
                    skip -= 1
                    continue
                }
                transport.deliver(line)
                bytes += line.count
                // An ack every second or every 64 KB (5.8), whichever comes first.
                if bytes >= 64 * 1024 {
                    bytes = 0
                    ack(force: true)
                }
            case let .ack(count):
                transport.counted(count)
                continue
            case .ping:
                continue
            case .bye:
                log.notice("channel ended with bye")
            }
            if case .bye = event { break }
        }
        if self.channel === channel { self.channel = nil }
        channel.drop()
        // The channel the session moved to, once the Mac resumed it there: carried on, with the lines it sent twice.
        if let moved = move, moved.from === channel {
            move = nil
            return (moved.to, moved.skip)
        }
        // What the Mac had not counted is sent again, on the next channel, by the calls that wait on it (5.8).
        if transport === current { transport.channelEnded() }
        if !Task.isCancelled, !unpaired { connection = .connecting }
        return nil
    }

    /// The session on `from` runs over the relay: tries the Mac's addresses in the background and moves the session to
    /// the first channel whose Mac proves itself there (5.8). The attach names the session to resume, signed by the
    /// device key and by the presence key as any other, and the count of lines the phone has had at that moment; once
    /// the Mac resumes it, the session is on the new channel, the relay channel is closed, and `carry` goes on with it.
    /// Cancelled with the channel it was started for.
    private func moveOff(_ from: OpenChannel) async {
        guard let session, let transport = current else { return }
        while !Task.isCancelled, self.channel === from {
            // Nothing this channel receives is acknowledged while the round runs (5.8): the count the resume names is
            // read in it, and the Mac must not have pruned past that count when it resumes.
            heldAcks = from
            let paths = Paths(mac: mac, keys: keys, routes: routes, build: build, now: now)
            let outcome = await paths.move(session: session) { [weak self] in self?.current?.received ?? 0 }
            // The round ends the moment its outcome is known — moved, refused or unavailable, or cancelled with it — and
            // the hold must end there too, never across the pause before the next round: a phone away from home has no
            // address that answers, so round after round would otherwise acknowledge nothing at all, and the Mac, which
            // prunes its buffer by these acks alone, would let its oldest lines go past what it keeps: the next drop
            // would end the session instead of resuming it (5.8). What the round held goes now, if it was due, unless
            // the session moves, whose own channel acks it from the count it has.
            if heldAcks === from {
                heldAcks = nil
                if case .moved = outcome {} else { ack(force: true) }
            }
            guard !Task.isCancelled, self.channel === from else {
                // The channel it was for ended while the address was tried: the session goes on from the next attempt.
                // Unless the person ended it (`stop`) or the phone let it go, as the round waited for the Mac's answer to
                // an attach it had sent (#1139): the Mac has resumed it on this channel, and would keep it for its resume
                // window if the channel were only dropped. It is ended there, as `stop` ends it on any channel.
                if case let .moved(channel, _, _) = outcome {
                    if self.session != session {
                        log.notice("a move landed after the session ended here; it is ended at the Mac too")
                        try? channel.send(.sessionEnd)
                        channel.close()
                    } else {
                        channel.drop()
                    }
                }
                return
            }
            switch outcome {
            case let .moved(channel, attached, named):
                guard attached.session == session else {
                    channel.drop()
                    return
                }
                // The lines the phone had not had come again from `named` (5.8): the ones it had already, and what
                // came before the session moved, are dropped by `carry`, counted from the session's own numbering.
                let skip = Int(transport.received - min(named, transport.received))
                log.notice("the session moves off the relay, to \(channel.path == .home ? "the home path" : "an address"), \(skip) line(s) sent twice")
                move = (from: from, to: channel, skip: skip)
                from.drop()
                #if DEBUG
                whenMoved?()
                #endif
                return
            case let .refused(reason):
                // The Mac's word for the device, not for this channel: the session over the relay goes on, and an attach
                // afresh there answers it, in the words the connection bar shows. Not tried again: each refusal is
                // counted towards a suspension of the device (3.6).
                log.notice("the Mac refused a move to one of its addresses: \(String(describing: reason), privacy: .public)")
                return
            case .unavailable:
                break
            }
            // Nothing answered this round: the Mac's addresses, or a device event's, are tried again in a while.
            try? await Task.sleep(for: moveAgain)
        }
    }

    /// Keeps a home key the Mac sent, if it is not the one held: in the record, and for the next Bonjour search.
    private func keep(_ key: HomeKey) {
        guard key != mac.homeKey else { return }
        do {
            guard var record = try store.load() else { return }
            record.homeKey = Base64URL.encode(key.rawRepresentation)
            try store.save(record)
            mac = try record.mac()
        } catch {
            log.notice("the Mac's new home key was not kept")
        }
    }

    private func ack(force: Bool) {
        guard let channel, let current, current.received > lastAcked else { return }
        // A move from this channel is in flight: nothing is acknowledged on it until the Mac has resumed elsewhere or
        // the round has ended (5.8). The count a resume names is read during the round, and pi² Remote prunes its
        // buffer by every ack it takes: an ack above that count would make it send the session's lines again from
        // above it, and the phone, dropping the lines in flight by their count, would drop lines it never had.
        guard heldAcks !== channel else { return }
        lastAcked = current.received
        try? channel.sendAck(current.received)
    }

    /// Keeps the Mac's addresses as its `device` event gave them (5.6), if they changed: in the record, and for the
    /// next attempt and any move to them.
    private func keep(_ addresses: [String]) {
        guard addresses != mac.addresses else { return }
        do {
            guard var record = try store.load() else { return }
            record.addresses = addresses
            try store.save(record)
            mac = try record.mac()
        } catch {
            log.notice("the Mac's new addresses were not kept")
        }
    }

    private func forgetSession(_ why: String) {
        session = nil
        waiting = []
        current?.end(why)
    }

    private func stopTrying(_ problem: ConnectionProblem) {
        self.problem = problem
        log.notice("stopped trying: \(problem.title, privacy: .public)")
        runner = nil
        // The Mac answered (or Face ID stopped it): not a Mac out of reach, whose mailbox would take what waits.
        reachFailed = false
        connection = .outOfReach(lastSeen: lastSeen)
    }

    /// The Mac's signed revocation (3.6): the keys and the record go, and the first screen comes back. The cache, the
    /// Outbox and the notifications are the store's to clear (#692).
    private func unpair() async {
        unpaired = true
        runner = nil
        channel?.drop()
        channel = nil
        relay?.give(nil)
        lingering?.give(nil)
        relay?.give(activities: nil)
        lingering?.give(activities: nil)
        relay?.read(with: nil)
        lingering?.read(with: nil)
        mailbox?.close()
        relay?.stop()
        relay = nil
        lingering?.stop()
        lingering = nil
        holds = []
        forgetSession("This iPhone was revoked on the Mac.")
        try? await keyStore.wipe()
        try? store.delete()
        connection = .notPaired
    }

    private func relayChanged(_ status: RelayPath.Status) {
        if let stopped = status.stopped, problem == nil { problem = .relaySaid(RelayPath.word(stopped)) }
        if case let .connected(path, _) = connection {
            connection = .connected(path, relayReachable: path == .relay || status.ready)
        }
        // Ready on a new socket, or what it says of the Mac changed: the Outbox may go to the mailbox now.
        let fresh = status.ready && !relayWasReady
        relayWasReady = status.ready
        sendThroughMailbox(fresh ? .relayReady : .connection)
    }
}

/// What one stop keeps a relay path open for (#1169, #1188): the attach sent over it that waits for the Mac's answer, and
/// the channel's `sessionEnd` being sent, counted apart from every other stop's.
@MainActor
private final class RelayHold {
    let relay: RelayPath
    var count: Int
    /// The attach it waits for, until it is answered or gave up.
    var attach: AttachStopped?

    init(relay: RelayPath, count: Int, attach: AttachStopped?) {
        self.relay = relay
        self.count = count
        self.attach = attach
    }
}

/// What stopped the connection, or what the relay said, in the words the phone shows (docs/design/iphone.md, "The
/// phone when the Mac is asleep or out of reach"; remotekit.md, "The refused line").
enum ConnectionProblem: Equatable, Sendable {
    /// `refused` with `update`.
    case update
    /// `refused` with `suspended`.
    case suspended
    /// `refused` with `presence`.
    case presence
    /// `refused` with `clock`.
    case clock
    /// Face ID has not opened a session, or it ended.
    case faceID(PresenceError)
    /// What answered on a path did not prove it is the paired Mac.
    case macNotProved
    /// The new Face ID key, made when Face ID was set up again, waits to be accepted on the Mac: the offer was answered
    /// `refused` with `presence` (#891).
    case presenceKeyWaits
    /// The Mac refused the offer of the new Face ID key with no reason (`bye` alone, or a reason this build does not
    /// know): as it does when another new key already waits there.
    case presenceKeyNotTaken
    /// No answer to the offer of the new Face ID key came back, or none the phone could read: within ten seconds, before
    /// the link dropped (#1016). The key the Mac shows may be this one, so the words say only to try again.
    case presenceKeyNoAnswer
    /// The relay stopped this phone's connection, with its word: shown as the relay's word, never acted on.
    case relaySaid(String)

    init(_ reason: Refusal.Reason) {
        switch reason {
        case .update: self = .update
        case .suspended: self = .suspended
        case .presence: self = .presence
        case .clock: self = .clock
        case .resume: self = .relaySaid("resume")
        }
    }

    var title: String {
        switch self {
        case .update: "Update pi² for iPhone"
        case .suspended: "Your Mac suspended this iPhone"
        case .presence: "Your Mac did not take Face ID"
        case .clock: "The clocks are apart"
        case .faceID: "Face ID needed"
        case .macNotProved: "Not your Mac"
        case .presenceKeyWaits: "Accept the new Face ID key on your Mac"
        case .presenceKeyNotTaken: "Your Mac did not take the new Face ID key"
        case .presenceKeyNoAnswer: "No answer from your Mac"
        case .relaySaid: "What pi²'s relay says"
        }
    }

    var words: String {
        switch self {
        case .update:
            "This version of pi² for iPhone is older than your Mac takes. Update it from TestFlight, then open it again."
        case .suspended:
            "Your Mac suspended this iPhone after tries it refused. To use it again, resume this iPhone on your Mac in pi² › Settings › Devices."
        case .presence:
            "Your Mac did not take this iPhone's Face ID. Open pi² again to use Face ID. If Face ID was set up again on this iPhone, accept its new key on your Mac in Settings › Devices first."
        case .clock:
            "This iPhone's clock and your Mac's differ by more than two minutes. On both, turn on setting the date and time automatically, then try again."
        case .faceID(.sessionNotOpen):
            "pi² is locked. Open it with Face ID to reach your Mac."
        case .faceID(.faceIDNotPassed):
            "Face ID did not pass, so pi² did not connect to your Mac. Try again."
        case .macNotProved:
            "Something answered as your Mac but could not prove it is. Nothing was sent to it; pi² keeps trying your Mac."
        case .presenceKeyWaits:
            "Face ID was set up again on this iPhone, so pi² made a new key for it and sent it to your Mac. On your Mac, accept it in pi² › Settings › Devices, only if you set up Face ID yourself. Then tap Try again here."
        case .presenceKeyNotTaken:
            "Your Mac did not take the new key pi² made when Face ID was set up again on this iPhone. If your Mac shows another new key for this iPhone in pi² › Settings › Devices, it is not this iPhone's: refuse it there, then tap Try again here."
        case .presenceKeyNoAnswer:
            "pi² offered your Mac the new key it made when Face ID was set up again on this iPhone, and nothing came back. Tap Try again."
        case let .relaySaid(word):
            switch word {
            case "left", "removed", "not-listed", "deleted", "unknown-pairing":
                "pi²'s relay says this iPhone is no longer paired with your Mac there. Only your Mac can unpair it, so nothing was forgotten: pi² still reaches your Mac on your home network, and tries the relay again the next time it opens."
            case "update-required":
                "pi²'s relay says this version of pi² for iPhone is too old. Update it from TestFlight."
            default:
                "pi²'s relay stopped this iPhone's connection (it says “\(word)”). Nothing was forgotten: pi² still reaches your Mac on your home network, and tries the relay again the next time it opens."
            }
        }
    }
}
