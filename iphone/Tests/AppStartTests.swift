
import CryptoKit
import Foundation
import LocalAuthentication
import RemoteKit
import Testing
@testable import pi2

/// The app's start-up (#680, `App/Launch.swift`, `App/PhoneLink.swift`, `App/RootView.swift`): which root for which
/// state, which transport the client is on, and, with Keys/'s keys in memory, the store in a folder of the test's own
/// and the test Mac over loopback TCP, the order of a session's start (store, connection, client, Outbox) and what a
/// revocation wipes.
@MainActor
@Suite(.serialized)
struct AppStartTests {
    // MARK: - Decisions

    @Test func theLaunchChoosesByTheLaunchValueThenByThePairing() {
        #expect(Launch.choice(paired: true) == .remote)
        #expect(Launch.choice(paired: false) == .firstRun)
        #expect(Launch.choice(paired: true, transport: "remote") == .remote)
        #expect(Launch.choice(paired: false, transport: "remote") == .firstRun, "remote with nothing paired is the first screen")
        #expect(Launch.choice(paired: true, transport: "demo") == .demo)
        #expect(Launch.choice(paired: false, transport: "replay") == .replay)
        #expect(Launch.choice(paired: false, connection: "home") == .stated)
        #expect(Launch.choice(paired: true, transport: "remote", connection: "home") == .remote)
        #expect(Launch.choice(paired: true, transport: "nonsense") == .remote, "a word that is no transport starts as with none")
    }

    @Test func theRootIsTheFirstScreenOnlyWhileNothingIsPaired() {
        #expect(RootView.screen(for: .notPaired) == .firstScreen)
        for connection: AppSession.Connection in [.demo, .connecting, .connected(.home), .connected(.relay, relayReachable: true), .outOfReach(lastSeen: nil)] {
            #expect(RootView.screen(for: connection) == .projects, "\(connection)")
        }
    }

    @Test func theClientIsOnTheChannelOrOnTheStoresLastState() {
        func carrier(_ state: AppSession.Connection, attached: Bool = false, open: Bool = true, empty: Bool = false) -> PhoneLink.Carrier {
            PhoneLink.carrier(for: state, attachedInSession: attached, storeOpen: open, cacheEmpty: empty)
        }
        #expect(carrier(.connected(.direct, relayReachable: false)) == .live)
        #expect(carrier(.connecting) == .cached, "the last state shows while the Mac is reached for")
        #expect(carrier(.connecting, empty: true) == .live, "nothing kept: nothing to show but the channel's")
        #expect(carrier(.connecting, attached: true) == .live, "a drop in a session stays on the channel, which resumes")
        #expect(carrier(.outOfReach(lastSeen: nil)) == .cached, "out of reach, writes go to the Outbox")
        #expect(carrier(.outOfReach(lastSeen: nil), open: false) == .live)
        #expect(carrier(.notPaired) == .none)
    }

    @Test func theOutOfReachStateKeepsTheLastHeardTheStoreKnows() {
        func aged(_ state: AppSession.Connection, _ lastHeard: Date?) -> AppSession.Connection {
            PhoneLink.aged(state, lastHeard: lastHeard)
        }
        let older = Date(timeIntervalSince1970: 1_000)
        let newer = Date(timeIntervalSince1970: 2_000)
        #expect(aged(.outOfReach(lastSeen: nil), older) == .outOfReach(lastSeen: older), "a fresh launch's nil comes from the store")
        #expect(aged(.outOfReach(lastSeen: older), newer) == .outOfReach(lastSeen: newer), "the store heard later than the connection kept")
        #expect(aged(.outOfReach(lastSeen: newer), older) == .outOfReach(lastSeen: newer), "the connection's own later time stands")
        #expect(aged(.outOfReach(lastSeen: nil), nil) == .outOfReach(lastSeen: nil), "nothing heard, ever, stays unknown")
        #expect(aged(.connecting, older) == .connecting)
        #expect(aged(.connected(.home), older) == .connected(.home))
    }

    // MARK: - With the test Mac

    private static func folder() -> StoreFolder {
        StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
    }

    struct Phone {
        let mac: TestMac
        let keyring: PhoneKeyring
        let store: PhoneStore
        let session: AppSession
        let link: PhoneLink
        let record: PairingRecord

        /// Ends the session and stops the connection, then the test Mac: a connection left running keeps reaching for
        /// the stopped Mac, opening sockets while the tests after this one run (DemoTests counts the process's).
        @MainActor
        func stop() {
            keyring.session.end(.lockButton)
            link.connection?.stop()
            mac.stop()
        }
    }

    /// A phone paired with the test Mac through the link's own pairing flow, its session not opened yet. (IntentsTests
    /// uses it too.)
    static func pairedPhone(
        relay: (any RelayConnector)? = nil, storeReadable: @escaping @MainActor () -> Bool = { true },
        forgetSelfWithin: Duration? = nil
    ) async throws -> Phone {
        let mac = TestMac()
        let address = try await mac.listen()
        // Keys/'s keys in memory, with a Face ID that passes in a context of its own: the cache key reads only under one.
        let keyring = PhoneKeyring(keys: PhoneKeys(keychain: MemoryKeychain(), secureEnclave: false), faceID: ContextFaceID(), attester: NoAttester())
        let store = PhoneStore(folder: folder(), protectedDataAvailable: storeReadable)
        let session = AppSession()
        var routes = PairingTests.routes()
        if let relay { routes.relayConnector = relay }
        if let forgetSelfWithin { routes.forgetSelfWithin = forgetSelfWithin }
        let link = PhoneLink(session: session, keyring: keyring, store: store, routes: routes, phone: { .test })
        #expect(!link.paired && link.record == nil)
        let flow = link.pairingFlow()
        // Pairing is this setup's, not the subject: a try a stalled runner broke is made again (#910).
        guard case let .digits(digits, _, _) = try await PairingTests.digitsForSetup(flow, mac: mac, address: address) else {
            throw TestFailure("no digits: \(flow.step)")
        }
        mac.typed.push(digits)
        #expect(await Wait.until { flow.step == .paired(mac: mac.name) })
        let record = try #require(flow.record)
        #expect(link.record == record, "kept where the launch looks for it")
        return Phone(mac: mac, keyring: keyring, store: store, session: session, link: link, record: record)
    }

    @Test func aSessionOpensTheStoreThenConnectsThenSendsTheOutboxFirst() async throws {
        let phone = try await Self.pairedPhone()
        defer { phone.stop() }
        // Something written while the Mac was out of reach, waiting in the Outbox from an earlier session.
        await phone.keyring.session.open()
        phone.store.open(key: try #require(try phone.keyring.session.cacheKey()))
        try phone.link.outbox.add("submit", ["id": 9, "text": "Written on the train"])
        phone.store.close()
        phone.keyring.session.end(.lockButton)
        let before = phone.link.steps.count

        phone.link.didPair(phone.record)
        #expect(phone.link.paired)
        #expect(RootView.screen(for: phone.session.connection) == .projects)
        #expect(await Wait.until { phone.link.steps.contains(.outboxSent) })
        let steps = Array(phone.link.steps.dropFirst(before))
        // In order: the store, the connection, then the channel and the Outbox on it, once. An attempt the phone gave up
        // (an answer later than 3.4's ten seconds, on a runner that stalls) shows between them as the store's last state,
        // then the channel again (#910).
        #expect(steps.prefix(2) == [.storeOpened, .connectionStarted] && steps.suffix(2) == [.live, .outboxSent], "\(steps)")
        #expect(steps.dropFirst(2).dropLast(2).allSatisfy { $0 == .live || $0 == .cached }, "\(steps)")
        #expect(await Wait.until { phone.session.engine.projects.count == 2 }, "the projects list on the live connection")
        #expect(phone.session.connection == .connected(.direct, relayReachable: false), "the connection's state, mirrored")
        #expect(phone.session.macName == phone.mac.name)
        #expect(phone.link.carrier == .live)
        let requests = phone.mac.state.withLock { $0.requests }
        #expect(requests.first == "submit", "the Outbox goes before anything new: \(requests)")
        // The recorded Mac refuses a message: it stays, saying why, to send again.
        #expect(phone.link.outbox.items.count == 1 && phone.link.outbox.waitingCount == 0)
    }

    @Test func theSessionsEndForgetsTheCacheKeyAndSaysSoToTheMac() async throws {
        let phone = try await Self.pairedPhone()
        defer { phone.stop() }
        phone.link.didPair(phone.record)
        #expect(await Wait.until { phone.session.engine.projects.count == 2 })
        #expect(phone.store.isOpen)

        phone.keyring.session.end(.lockButton)
        #expect(!phone.store.isOpen, "the cache key is forgotten")
        #expect(phone.link.carrier == .none)
        #expect(await Wait.until { phone.mac.state.withLock { $0.sessionEnds } == 1 }, "remote.sessionEnd on the channel")
        #expect(await Wait.until { phone.session.engine.status != .connected }, "the client reaches nothing while locked")
        #expect(phone.link.paired, "still paired: the lock screen, not the first screen")

        // Face ID again: a new session at the Mac.
        await phone.keyring.session.open()
        #expect(await Wait.until { phone.mac.state.withLock { $0.attachedCount } == 2 })
        #expect(await Wait.until { phone.session.engine.status == .connected && phone.link.carrier == .live })
    }

    // MARK: - Ends and opens in a row (#899)

    // Each of these ends and opens the session with no `await` between that could let the main actor run anything else,
    // so that what the end queued (the stopped connection's state, which its watch follows; the keyring's state, which
    // `watchPresence` follows) runs only after all of it: the order a person gets with an unlock right after the lock.

    /// Lets the main actor run what is queued on it, and what that queues in turn, by waiting for tasks queued after it.
    /// (A wait for the Mac can end at once: its channel's writer runs off the main actor.)
    private static func settle() async {
        for _ in 0..<3 { await Task { @MainActor in }.value }
    }

    /// A phone paired with the test Mac, its first session on the channel and its Outbox sent.
    private static func livePhone(relay: (any RelayConnector)? = nil, forgetSelfWithin: Duration? = nil) async throws -> Phone {
        let phone = try await pairedPhone(relay: relay, forgetSelfWithin: forgetSelfWithin)
        phone.link.didPair(phone.record)
        #expect(await Wait.until { phone.link.steps.contains(.outboxSent) && phone.session.engine.projects.count == 2 })
        #expect(phone.link.carrier == .live)
        return phone
    }

    @Test func faceIDRightAfterTheEndStartsTheConnectionAgain() async throws {
        let phone = try await Self.livePhone()
        defer { phone.stop() }
        let before = phone.link.steps.count

        phone.keyring.session.end(.lockButton)
        await phone.keyring.session.open()
        #expect(phone.keyring.session.state == .open)
        #expect(Array(phone.link.steps.dropFirst(before)) == [.sessionEnded], "nothing queued has run yet")

        // The stopped connection's `.outOfReach` is followed now, in a session open with the store not yet opened: it
        // must not choose the channel and so stand in for the session's start.
        #expect(await Wait.until { phone.mac.state.withLock { $0.attachedCount } == 2 }, "a new session at the Mac")
        #expect(await Wait.until { phone.session.engine.status == .connected && phone.link.carrier == .live })
        let steps = Array(phone.link.steps.dropFirst(before))
        #expect(Array(steps.prefix(3)) == [.sessionEnded, .storeOpened, .connectionStarted], "\(steps)")
        #expect(phone.store.isOpen)
    }

    @Test func aLockWhileReachingTheMacThenFaceIDStartsItAgain() async throws {
        let phone = try await Self.pairedPhone()
        defer { phone.stop() }
        let before = phone.link.steps.count
        phone.link.startPaired(phone.record)
        await phone.keyring.session.open()
        // The session's start, run here rather than by the task `watchPresence` queued, which comes later and must do
        // nothing: the connection is started and reaching the Mac, its loop not yet run.
        await phone.link.sessionOpened()
        #expect(Array(phone.link.steps.dropFirst(before)) == [.storeOpened, .connectionStarted, .live])
        #expect(phone.link.connection?.connection == .connecting)

        phone.keyring.session.end(.lockButton)
        await phone.keyring.session.open()

        #expect(await Wait.until { phone.session.engine.status == .connected && phone.link.carrier == .live })
        #expect(await Wait.until { phone.link.steps.contains(.outboxSent) })
        let steps = Array(phone.link.steps.dropFirst(before))
        #expect(Array(steps.prefix(6)) == [.storeOpened, .connectionStarted, .live, .sessionEnded, .storeOpened, .connectionStarted], "\(steps)")
        #expect(phone.mac.state.withLock { $0.attachedCount } == 1, "the first start never reached the Mac")
    }

    @Test func unlockLockUnlockStartsTheConnectionOnce() async throws {
        let phone = try await Self.livePhone()
        defer { phone.stop() }
        let before = phone.link.steps.count

        phone.keyring.session.end(.lockButton)
        await phone.keyring.session.open()
        phone.keyring.session.end(.lockButton)
        await phone.keyring.session.open()

        #expect(await Wait.until { phone.mac.state.withLock { $0.attachedCount } == 2 })
        #expect(await Wait.until { phone.session.engine.status == .connected && phone.link.carrier == .live })
        let steps = Array(phone.link.steps.dropFirst(before))
        #expect(Array(steps.prefix(4)) == [.sessionEnded, .sessionEnded, .storeOpened, .connectionStarted], "\(steps)")
        #expect(steps.filter { $0 == .connectionStarted }.count == 1, "\(steps)")
    }

    @Test func unlockThenLockLeavesTheConnectionStopped() async throws {
        let phone = try await Self.livePhone()
        defer { phone.stop() }
        let before = phone.link.steps.count

        phone.keyring.session.end(.lockButton)
        await phone.keyring.session.open()
        phone.keyring.session.end(.lockButton)
        // Everything the ends and the open queued runs now, before what is queued after it.
        await Self.settle()
        #expect(await Wait.until { phone.mac.state.withLock { $0.sessionEnds } == 1 })
        #expect(await Wait.until { phone.session.engine.status != .connected })
        #expect(Array(phone.link.steps.dropFirst(before)) == [.sessionEnded, .sessionEnded], "nothing started while locked")
        #expect(phone.link.carrier == .none && !phone.store.isOpen)
        #expect({ if case .outOfReach = phone.session.connection { true } else { false } }(), "\(phone.session.connection)")

        await phone.keyring.session.open()
        #expect(await Wait.until { phone.mac.state.withLock { $0.attachedCount } == 2 })
        #expect(await Wait.until { phone.session.engine.status == .connected && phone.link.carrier == .live })
    }

    @Test func aWipeAfterTheEndLeavesNothingStarted() async throws {
        let phone = try await Self.livePhone()
        defer { phone.stop() }
        let before = phone.link.steps.count

        phone.keyring.session.end(.lockButton)
        await phone.link.unpairThisIPhone()
        await phone.keyring.session.open()
        #expect(phone.keyring.session.state == .failed(.keysGone), "no keys to open with")

        await Self.settle()
        #expect(await Wait.until { phone.mac.state.withLock { $0.sessionEnds } == 1 })
        #expect(Array(phone.link.steps.dropFirst(before)) == [.sessionEnded, .wiped(.unpaired)])
        #expect(!phone.link.paired && phone.link.connection == nil && phone.link.carrier == .none)
        #expect(phone.session.connection == .notPaired, "the stopped connection's state is not shown")
        // Locked, the Mac is not asked; and the code's relay is one where nothing listens: neither was told (#1087).
        #expect(phone.link.ended == .unpairedUntold)
    }

    @Test func unpairingWithTheMacAttachedSaysItWasTold() async throws {
        // The Mac answers `devices.forgetSelf` as the engine does: it revokes the phone, whose signed `revoked` line ends
        // the session before any answer, and removes it at the relay itself (3.6). The Mac was told; the pairing ends
        // once; and nothing reaches for the relay with the keys the revocation deleted.
        let relay = LyingRelay(.readyThenLeave)
        let phone = try await Self.livePhone(relay: relay)
        defer { phone.stop() }
        phone.mac.rules.withLock { $0.forgetSelf = .revokes }
        let before = phone.link.steps.count
        let connections = relay.connections.withLock { $0 }
        var endings: [PhoneLink.Ending] = []
        phone.link.onEnded = { endings.append($0) }

        await phone.link.unpairThisIPhone()
        #expect(phone.mac.state.withLock { $0.requests.contains("devices.forgetSelf") })
        #expect(phone.link.ended == .unpaired, "the Mac revoked it: told")
        await Self.settle()
        try await Task.sleep(for: .seconds(1))
        #expect(endings == [.unpaired], "forgotten once: \(endings)")
        let steps = Array(phone.link.steps.dropFirst(before))
        #expect(steps.filter { if case .wiped = $0 { true } else { false } } == [.wiped(.unpaired)], "the store wiped once: \(steps)")
        #expect(relay.connections.withLock { $0 } == connections && relay.leaves.withLock { $0.isEmpty }, "no relay connection and no leave after the revocation")
        #expect(try phone.keyring.keys.deviceKey() == nil && (try phone.link.pairingStore.load()) == nil)
    }

    @Test(.timeLimit(.minutes(1)))
    func aMacThatNeverAnswersHoldsUnpairingNoLongerThanItsBound() async throws {
        // The Mac takes `devices.forgetSelf` and never answers: unpairing goes on after `forgetSelfWithin`, tells the
        // relay, and wipes, all within the two bounds.
        let relay = LyingRelay(.readyThenLeave)
        let phone = try await Self.livePhone(relay: relay, forgetSelfWithin: .seconds(1))
        defer { phone.stop() }
        phone.mac.rules.withLock { $0.forgetSelf = .silent }
        let started = ContinuousClock.now
        await phone.link.unpairThisIPhone()
        let took = ContinuousClock.now - started
        let bound = phone.link.routes.forgetSelfWithin + phone.link.routes.leaveWithin
        #expect(took < bound + .seconds(2), "within the bound: \(took)")
        #expect(phone.mac.state.withLock { $0.requests.contains("devices.forgetSelf") })
        #expect(relay.leaves.withLock { $0.count } == 1, "the relay was told")
        #expect(phone.link.ended == .unpaired)
        #expect(try phone.keyring.keys.deviceKey() == nil && (try phone.link.pairingStore.load()) == nil)
    }

    @Test func aLockAndFaceIDWhileUnpairingWaitsForTheMacEndThePairingOnce() async throws {
        // #1117: the person locks pi² and opens it again while unpairing waits for the Mac, and the Mac revokes the phone
        // at the attach the new session makes. That session's watch must not end the pairing as well: one ending, one
        // wipe of the store, and what the Outbox had not sent still shown.
        //
        // The lock fails the request (3.6: a failed request is not the Mac's word), and the wait for the Mac ends at its
        // next look, within 50 ms. Over this loopback the revocation nearly always comes first (#1192): then nothing goes
        // to the relay, and the new session's watch sees the connection unpaired while the wait runs, which is the order
        // #1117 is about. When the look comes first, as on a slow runner, the relay is told once, as the next test holds
        // every time. No test can make the revocation win every time: the phone gives it 50 ms at most.
        let (leaves, signed) = try await Self.lockAndOpenWhileUnpairing(revokingAfterTheLeave: false)
        #expect(leaves <= 1 && signed, "no leave when the revocation came in the wait, else one, with this phone's key: \(leaves)")
    }

    @Test func aLockWhileUnpairingWaitsForTheMacTellsTheRelayOnce() async throws {
        // #1192: the same, in the order a path slower than this loopback gives, and a slow runner gave on `main`: the Mac's
        // revocation at the new session's attach comes only after the wait ended on the request the lock failed. The relay
        // is told, once, with the device key this phone still holds, and a revocation that comes after it (if the new
        // session's attach went before the unpairing stopped the connection) ends nothing again.
        let (leaves, signed) = try await Self.lockAndOpenWhileUnpairing(revokingAfterTheLeave: true)
        #expect(leaves == 1 && signed, "the relay told once, with this phone's key: \(leaves)")
    }

    /// Unpairing waits for the Mac, which takes `devices.forgetSelf` and does not answer; the person locks pi² and opens it
    /// again, and the Mac answers the new session's attach with its signed revocation: at once, or, with
    /// `revokingAfterTheLeave`, only once the relay has had the phone's leave. Checks what holds in either order (#1117):
    /// one ending, one wipe of the store, what the Outbox had not sent still shown, nothing of the pairing left. Answers
    /// how many leaves the relay had, and whether each was signed by this phone's device key, for its Mac.
    private static func lockAndOpenWhileUnpairing(revokingAfterTheLeave: Bool) async throws -> (leaves: Int, signed: Bool) {
        let relay = LyingRelay(.readyThenLeave)
        let phone = try await Self.livePhone(relay: relay)
        defer { phone.stop() }
        let mac = try phone.record.mac()
        let keys = try #require(try phone.keyring.keys.publicKeys())
        let deviceKey = try P256.Signing.PublicKey(derRepresentation: keys.device)
        let item = try phone.link.outbox.add("submit", ["id": 9, "text": "Not yet sent"])
        phone.mac.rules.withLock { $0.forgetSelf = .silent }
        let before = phone.link.steps.count
        var endings: [PhoneLink.Ending] = []
        phone.link.onEnded = { endings.append($0) }

        let unpairing = Task { await phone.link.unpairThisIPhone() }
        #expect(await Wait.until { phone.mac.state.withLock { $0.requests.contains("devices.forgetSelf") } }, "the Mac was asked")
        phone.mac.rules.withLock { rules in
            rules.revokeWithLine = true
            if revokingAfterTheLeave { rules.revokeWhen = { relay.leaves.withLock { !$0.isEmpty } } }
        }
        // Locked and opened again with nothing run between, and the new session started here, before what the lock
        // queued. The lock's end of the session fails the request at once (`EngineSession` fails what waits when its
        // transport closes): a request this phone's own lock cut off, not an answer.
        phone.keyring.session.end(.lockButton)
        await phone.keyring.session.open()
        await phone.link.sessionOpened()
        await unpairing.value
        await Self.settle()
        try await Task.sleep(for: .seconds(1))

        let steps = Array(phone.link.steps.dropFirst(before))
        #expect(steps.contains(.connectionStarted), "the session opened during the wait started the connection: \(steps)")
        #expect(endings == [.unpaired], "ended once, the Mac or the relay told: \(endings)")
        #expect(steps.filter { if case .wiped = $0 { true } else { false } } == [.wiped(.unpaired)], "the store wiped once: \(steps)")
        #expect(phone.link.unsent.map(\.id) == [item.id], "what the Outbox had not sent, still shown")
        #expect(!phone.link.paired && phone.link.connection == nil && phone.session.connection == .notPaired)
        #expect(try phone.keyring.keys.deviceKey() == nil && (try phone.link.pairingStore.load()) == nil)

        let leaves = relay.leaves.withLock { $0 }
        let signed = try leaves.allSatisfy { leave in
            let fields = try #require(try JSONSerialization.jsonObject(with: Data(leave.utf8)) as? [String: Any])
            let body = try #require(fields["leave"] as? [String: Any])
            let at = try #require((body["at"] as? NSNumber)?.int64Value)
            let noticeText = try #require(body["notice"] as? String)
            let notice = try #require(Base64URL.decode(noticeText))
            return RelayLeft(device: mac.device, at: at, notice: notice).verified(pairing: mac.pairing, identityKey: mac.identityKey, deviceKey: deviceKey, now: at) != nil
        }
        return (leaves.count, signed)
    }

    @Test func aSecondUnpairWhileTheFirstWaitsDoesNothing() async throws {
        // #1117: Unpair called again while the first waits for the Mac returns at once, and the pairing ends once.
        let relay = LyingRelay(.readyThenLeave)
        let phone = try await Self.livePhone(relay: relay)
        defer { phone.stop() }
        phone.mac.rules.withLock { $0.forgetSelf = .silent }
        var endings: [PhoneLink.Ending] = []
        phone.link.onEnded = { endings.append($0) }

        let first = Task { await phone.link.unpairThisIPhone() }
        #expect(await Wait.until { phone.mac.state.withLock { $0.requests.contains("devices.forgetSelf") } })
        let started = ContinuousClock.now
        await phone.link.unpairThisIPhone()
        #expect(ContinuousClock.now - started < .seconds(2), "the second call did not wait for the Mac")
        #expect(phone.link.paired && endings.isEmpty, "and ended nothing: the first is still waiting")
        // The first call had to be unanswered until here, but need not use up its timeout now.
        phone.mac.dropChannels()
        await first.value
        await Self.settle()
        #expect(endings == [.unpaired], "ended once: \(endings)")
        #expect(relay.leaves.withLock { $0.count } == 1, "one leave")
    }

    /// A paired phone on the first screen of a launch that has not opened its pairing, as when the record did not read at
    /// launch (before the first unlock) and reads at the scan: a link with no connection, its relay `relay`.
    private static func firstScreenLink(_ phone: Phone, relay: any RelayConnector) throws -> PhoneLink {
        var routes = PairingTests.routes()
        routes.relayConnector = relay
        let link = PhoneLink(session: phone.session, keyring: phone.keyring, store: phone.store, pairingStore: phone.link.pairingStore, routes: routes, phone: { .test })
        #expect(link.connection == nil && !link.paired)
        return link
    }

    @Test func replacingAPairingTellsTheOldPairingsRelay() async throws {
        let phone = try await Self.pairedPhone()
        defer { phone.stop() }
        let relay = LyingRelay(.readyThenLeave)
        let link = try Self.firstScreenLink(phone, relay: relay)
        let old = try phone.record.mac()
        let oldKeys = try #require(try phone.keyring.keys.publicKeys())
        let oldDeviceKey = try P256.Signing.PublicKey(derRepresentation: oldKeys.device)
        let second = TestMac()
        defer { second.stop() }
        let address = try await second.listen()
        let flow = link.pairingFlow()
        flow.scanned(try second.payload(relay: PairingTests.noRelay, addresses: [address]).text)
        #expect(flow.step == .replace(current: phone.mac.name, new: second.name), "\(flow.step)")

        flow.replace()
        #expect(await Wait.until { if case .digits = flow.step { true } else { false } }, "\(flow.step)")
        let leaves = relay.leaves.withLock { $0 }
        #expect(leaves.count == 1, "one leave, for the old pairing: \(leaves.count)")
        let leave = try #require(leaves.first)
        let fields = try #require(try JSONSerialization.jsonObject(with: Data(leave.utf8)) as? [String: Any])
        let body = try #require(fields["leave"] as? [String: Any])
        let at = try #require((body["at"] as? NSNumber)?.int64Value)
        let noticeText = try #require(body["notice"] as? String)
        let notice = try #require(Base64URL.decode(noticeText))
        #expect(
            RelayLeft(device: old.device, at: at, notice: notice).verified(pairing: old.pairing, identityKey: old.identityKey, deviceKey: oldDeviceKey, now: at) != nil,
            "signed by the old device key, for the old Mac")
        guard case let .digits(digits, _, _) = flow.step else { return }
        second.typed.push(digits)
        #expect(await Wait.until { flow.step == .paired(mac: second.name) })
        #expect(flow.notTold == nil, "told: nothing to say on the paired screen")
    }

    @Test func aReplacementWhoseOldRelayWasNotToldSaysSoOncePaired() async throws {
        let phone = try await Self.pairedPhone()
        defer { phone.stop() }
        let link = try Self.firstScreenLink(phone, relay: UnreachableRelay())
        let second = TestMac()
        defer { second.stop() }
        let address = try await second.listen()
        let flow = link.pairingFlow()
        flow.scanned(try second.payload(relay: PairingTests.noRelay, addresses: [address]).text)
        flow.replace()
        #expect(await Wait.until(20) { if case .digits = flow.step { true } else { false } }, "\(flow.step)")
        guard case let .digits(digits, _, _) = flow.step else { return }
        second.typed.push(digits)
        #expect(await Wait.until { flow.step == .paired(mac: second.name) })
        let notTold = try #require(flow.notTold, "the paired screen says the old Mac was not told")
        #expect(notTold.mac == phone.mac.name)
        let words = PairingDoneScreen.notToldWords(notTold)
        #expect(words.contains(phone.mac.name) && words.contains("revoke it in pi² › Settings › Devices"), "\(words)")
        // True of a pairing made with the relay off too, which has no relay to tell (#1254): no relay said to be tried.
        #expect(words.contains("if that pairing used it") && !words.contains("or pi²'s relay"), "\(words)")
    }

    @Test func unpairingWithNoConnectionYetStillTellsTheRelay() async throws {
        // Paired, and no session has opened on this launch: no connection was made. One is made for the leave, which a
        // relay that answers takes.
        let phone = try await Self.pairedPhone()
        defer { phone.stop() }
        let relay = LyingRelay(.readyThenLeave)
        var routes = PairingTests.routes()
        routes.relayConnector = relay
        var record = phone.record
        record.relay = "wss://relay.example.dev/v1"
        try phone.link.pairingStore.save(record)
        let link = PhoneLink(session: phone.session, keyring: phone.keyring, store: phone.store, pairingStore: phone.link.pairingStore, routes: routes, phone: { .test })
        link.startPaired(record)
        #expect(link.connection == nil)
        await link.unpairThisIPhone()
        #expect(relay.leaves.withLock { $0.count } == 1, "the relay was told")
        #expect(link.ended == .unpaired)
        #expect(try phone.keyring.keys.deviceKey() == nil && (try link.pairingStore.load()) == nil)
    }

    @Test func everyEndingHasWordsOfItsOwn() {
        let endings: [PhoneLink.Ending] = [.revoked, .unpaired, .unpairedUntold, .keysGone]
        #expect(Set(endings.map(\.title)).count == endings.count && Set(endings.map(\.words)).count == endings.count)
        let untold = PhoneLink.Ending.unpairedUntold.words
        #expect(untold.contains("your Mac could not be reached") && untold.contains("revoke it in pi² › Settings › Devices"), "\(untold)")
        // True of a pairing made with the relay off too, which had no relay to reach (#1254).
        #expect(untold.contains("if this iPhone used it") && !untold.contains("neither"), "\(untold)")
    }

    @Test func locksAndUnlocksAddNoWatchOfTheConnection() async throws {
        let phone = try await Self.livePhone()
        defer { phone.stop() }
        // Each Face ID session on the channel, then locked: a watch each session left behind would follow every change.
        for cycle in 2...4 {
            phone.keyring.session.end(.lockButton)
            await Self.settle()
            await phone.keyring.session.open()
            #expect(await Wait.until { phone.mac.state.withLock { $0.attachedCount } == cycle }, "session \(cycle) at the Mac")
            #expect(await Wait.until { phone.session.engine.status == .connected && phone.link.carrier == .live })
        }
        await Self.settle()
        let before = phone.link.followed

        // One change of the connection's state, the stop's: followed once.
        phone.keyring.session.end(.lockButton)
        await Self.settle()
        #expect(phone.link.followed - before == 1)
        #expect({ if case .outOfReach = phone.session.connection { true } else { false } }(), "\(phone.session.connection)")

        // The watch left is the current one: Face ID again puts the client on the channel.
        await phone.keyring.session.open()
        #expect(await Wait.until { phone.mac.state.withLock { $0.attachedCount } == 5 })
        #expect(await Wait.until { phone.session.engine.status == .connected && phone.link.carrier == .live })
    }

    @Test func theMacsRevocationWipesTheStoreAndTheKeysAndShowsWhatWasNotSent() async throws {
        let phone = try await Self.pairedPhone()
        defer { phone.stop() }
        phone.link.didPair(phone.record)
        #expect(await Wait.until { phone.link.steps.contains(.outboxSent) && phone.session.engine.projects.count == 2 })
        let item = try phone.link.outbox.add("submit", ["id": 9, "text": "Not yet sent"])
        #expect(await Wait.until { phone.store.isOpen })

        phone.mac.rules.withLock { $0.revokeWithLine = true }
        phone.mac.dropChannels()
        #expect(await Wait.until { !phone.link.paired })
        #expect(phone.session.connection == .notPaired)
        #expect(RootView.screen(for: phone.session.connection) == .firstScreen)
        #expect(phone.link.ended == .revoked)
        #expect(phone.link.steps.contains(.wiped(.revoked)))
        #expect(phone.store.lastWipe == .revoked && !phone.store.isOpen && !phone.store.folder.exists, "the store, whole")
        #expect(phone.link.unsent.map(\.id) == [item.id], "what the Outbox had not sent, shown before it is gone")
        #expect(try phone.keyring.keys.deviceKey() == nil, "the keys")
        #expect(try phone.link.pairingStore.load() == nil, "the Mac's record")
        #expect(phone.link.connection == nil)
    }

    /// A session Face ID opens while the store cannot be read (the phone locked again as it opened, #1240): the store is
    /// not open, and the start does not say it opened it (#1246); the connection starts as before.
    @Test func aStoreThatDidNotOpenIsNotSaidToHave() async throws {
        let phone = try await Self.pairedPhone(storeReadable: { false })
        defer { phone.stop() }
        phone.link.didPair(phone.record)
        #expect(await Wait.until { phone.link.steps.contains(.connectionStarted) })
        #expect(!phone.store.isRead && !phone.store.isOpen)
        #expect(!phone.link.steps.contains(.storeOpened), "\(phone.link.steps)")
    }
}

/// Face ID that always passes, with a context, as LocalAuthentication's would give (`FakeFaceID` gives none).
@MainActor
private final class ContextFaceID: FaceIDGate {
    final class Pass: FaceIDPass {
        let context: LAContext? = LAContext()
        let stateHash: Data? = Data("faces-1".utf8)
        func invalidate() { context?.invalidate() }
    }

    func availability() -> Result<Data?, SessionFailure> { .success(Data("faces-1".utf8)) }
    func check(reason: String) async -> FaceIDOutcome { .passed(Pass()) }
}

private struct TestFailure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}
