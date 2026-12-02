import Foundation
import LocalAuthentication
import RemoteKit
import SwiftUI
import Testing
import UIKit
@testable import pi2

/// A launch before the phone's first unlock (#1246). The pairing record is in the Keychain,
/// `AfterFirstUnlockThisDeviceOnly`: before anyone has unlocked the phone since it started, the Keychain refuses to read
/// it (`errSecInteractionNotAllowed`), and the launch must not take that for "nothing paired": no first screen, no
/// widgets' file cleared, no notification or kept notice taken away, and pushes registered for once it is known. The
/// simulator's Keychain has no lock, and an unsigned build has none at all, so the phone is stood in for here
/// (`FirstUnlockKeychain`, an injected `protectedDataAvailable`, a notification centre of the test's own). No test here
/// shows a real phone doing it.
@MainActor
@Suite(.serialized)
struct FirstUnlockTests {
    /// The Keychain as a phone's answers it, before its first unlock and after. Before it, every read is refused as the
    /// Keychain refuses it (`SystemKeychain.read` turns `errSecInteractionNotAllowed` into `KeysError.phoneLocked`), or,
    /// for the case that the phone answers so, as if there were nothing (`errSecItemNotFound`, nil); and so is every
    /// write, and every deletion is counted.
    final class FirstUnlockKeychain: KeychainStore, @unchecked Sendable {
        enum Refusal {
            case interactionNotAllowed
            case notFound
        }

        let items = MemoryKeychain()
        private let lock = NSLock()
        private var isUnlocked = true
        private var failing = 0
        private var deletions = 0
        var refusal = Refusal.interactionNotAllowed

        /// Whether the phone has been unlocked since it started.
        var unlockedOnce: Bool {
            get { lock.withLock { isUnlocked } }
            set { lock.withLock { isUnlocked = newValue } }
        }

        /// Reads that fail, with the phone unlocked, with another answer of the Keychain's.
        func failNext(_ count: Int) { lock.withLock { failing = count } }

        var deleted: Int { lock.withLock { deletions } }

        func write(_ data: Data, as item: KeyItem) throws {
            guard unlockedOnce else { throw KeysError.keychain(errSecInteractionNotAllowed, "keep the \(item.what)") }
            try items.write(data, as: item)
        }

        func read(_ item: KeyItem, context: LAContext?) throws -> Data? {
            let (unlocked, fails) = lock.withLock {
                guard isUnlocked, failing > 0 else { return (isUnlocked, false) }
                failing -= 1
                return (true, true)
            }
            if !unlocked {
                switch refusal {
                case .interactionNotAllowed: throw KeysError.phoneLocked
                case .notFound: return nil
                }
            }
            if fails { throw KeysError.keychain(errSecInternalComponent, "read the \(item.what)") }
            return try items.read(item, context: context)
        }

        func delete(_ item: KeyItem) throws {
            lock.withLock { deletions += 1 }
            try items.delete(item)
        }

        func names() throws -> [String] { try items.names() }

        func deleteEverything() throws {
            lock.withLock { deletions += 1 }
            try items.deleteEverything()
        }
    }

    static let record = PairingRecord(
        pairing: "AQEBAQEBAQEBAQEBAQEBAQ", device: "dev_AgICAgICAgICAgICAgICAg", macName: "Test Mac", macChannelKey: "",
        macIdentityKey: "", macRecordKey: "", homeKey: "", relay: "", addresses: [], pairedAt: Date(timeIntervalSince1970: 1_790_000_000))
    static let pairing = PushNoticePairing.of(pairing: record.pairing, device: record.device)
    static let endedPairing = PushNoticePairing.of(pairing: "AwMDAwMDAwMDAwMDAwMDAw", device: "dev_BAQEBAQEBAQEBAQEBAQEBA")

    /// The phone as the launch finds it: its Keychain, its keys and record (or none), its store, and what pi² shows
    /// outside its screens, wired as `Pi2App.init` wires them, with stand-ins for iOS.
    @MainActor
    final class Phone {
        let keychain: FirstUnlockKeychain
        let center = NotificationCenter()
        let keyring: PhoneKeyring
        let store: PhoneStore
        let link: PhoneLink
        /// The Keychain's deletions when the phone restarted: pairing made some.
        let deletedAtRestart: Int
        var deletedSinceRestart: Int { keychain.deleted - deletedAtRestart }
        let surfaces: PhoneSurfaces
        let widgets: AppCallsTests.Widgets
        let notifications = StandInCentre()
        let inbox: PushInbox
        let faceID = FakeFaceID()
        let registration: RemoteNotificationRegistration
        let registered = Count()
        var registrations: Int { registered.value }
        /// What iOS says: whether pi² is in front, and, when set, whether protected data is available whatever the
        /// Keychain does (#1254); unset, it says so once the phone was unlocked.
        let says: Says
        var followed = 0

        final class Count {
            var value = 0
        }

        final class Says {
            var inFront = false
            var unlocked: Bool?
        }

        /// A phone that was paired (or not), then restarted, and is not unlocked yet; pi² as iOS launches it then.
        init(paired: Bool, refusal: FirstUnlockKeychain.Refusal = .interactionNotAllowed, record: PairingRecord = FirstUnlockTests.record) throws {
            let standIn = FirstUnlockKeychain()
            keychain = standIn
            let keyring = PhoneKeyring(keys: PhoneKeys(keychain: standIn, secureEnclave: false), faceID: faceID, attester: NoAttester())
            self.keyring = keyring
            if paired {
                _ = try keyring.keys.makeDeviceKey()
                _ = try keyring.makePairingKeys()
                try KeychainPairingStore(keys: keyring.keys).save(record)
            }
            let widgets = try AppCallsTests.Widgets()
            self.widgets = widgets
            try widgets.file.write(WidgetsSnapshot(
                needs: [], activity: [], projects: [], agents: [], usage: nil, limits: nil, heardAt: Date(), macName: "Test Mac"))
            let inbox = PushInbox(folder: try AppCallsTests.folder("push"))
            self.inbox = inbox
            let notice = PushNotice(
                id: "AAAAAAAAAAAAAAAAAAAAAA", at: 0, kind: .approval, title: "Forge needs approval", subtitle: nil, body: "bash: ls",
                whole: true, need: "n-1", projectId: "p-1", conversationId: nil)
            let now = PushNoticePairing.of(pairing: record.pairing, device: record.device)
            try inbox.keep(notice, pairing: paired ? now : FirstUnlockTests.endedPairing)
            notifications.shown = [
                ("now", [PushUserInfo.pairing: now]), ("ended", [PushUserInfo.pairing: FirstUnlockTests.endedPairing]),
                ("placeholder", [:]),
            ]

            // Restarted: nothing reads until the first unlock.
            standIn.refusal = refusal
            standIn.unlockedOnce = false
            deletedAtRestart = standIn.deleted
            let says = Says()
            self.says = says
            let available: @MainActor () -> Bool = { says.unlocked ?? standIn.unlockedOnce }
            let store = PhoneStore(folder: StoreFolder(try AppCallsTests.folder("store")), protectedDataAvailable: available)
            self.store = store
            let link = PhoneLink(
                session: AppSession(), keyring: keyring, store: store, pairingStore: KeychainPairingStore(keys: keyring.keys),
                protectedDataAvailable: available, center: center,
                pairingReads: PairingReads(inFront: { says.inFront }, again: .milliseconds(20)))
            self.link = link
            let pairing: @MainActor () -> String? = { [weak link] in
                guard let link, link.paired, let record = link.record else { return nil }
                return PushNoticePairing.of(pairing: record.pairing, device: record.device)
            }
            surfaces = PhoneSurfaces(
                session: link.session, widgets: widgets.publisher,
                paired: { [weak link] in link?.paired ?? false }, known: { [weak link] in link?.pairingKnown ?? false },
                lastHeard: { [weak store] in store?.lastHeard }, pushInbox: inbox, pairing: pairing, notifications: notifications,
                activityControl: AppCallsTests.StandInActivities(), activitiesFile: nil)
            registration = RemoteNotificationRegistration(
                register: { [registered] in registered.value += 1 }, unregister: {}, needsPermission: { false }, requestPermission: {},
                center: NotificationCenter())
        }

        /// `Pi2App.init`'s `Launch.start(link)` and `registration.followPairing(link)`, then UIKit's launch.
        func launch() {
            let late = Launch.Late(followPairing: { [registration, weak self] link in
                self?.followed += 1
                registration.followPairing(link)
            })
            Launch.start(link, read: link.readPairing(), then: late)
            registration.followPairing(link)
            registration.applicationDidLaunch()
        }

        /// The first unlock: the Keychain reads, and iOS says protected data is available.
        func unlock(saying name: Notification.Name = UIApplication.protectedDataDidBecomeAvailableNotification) {
            keychain.unlockedOnce = true
            center.post(name: name, object: nil)
        }

        /// Lets what the launch queued run (the surfaces' follow of the session), so that what it would clear is cleared.
        func settle() async {
            for _ in 0..<5 { await Task.yield() }
            try? await Task.sleep(for: .milliseconds(100))
        }

        /// What iOS still shows, and the extension's notices, by name.
        var shown: [String] { notifications.shown.map(\.0) }
        var noticesKept: Int { (try? FileManager.default.contentsOfDirectory(atPath: inbox.folder.path).count) ?? 0 }
    }

    // MARK: - Reading the record

    @Test func theRecordIsToldApartFromNoneAndFromNotKnownYet() throws {
        let keychain = FirstUnlockKeychain()
        let keys = PhoneKeys(keychain: keychain, secureEnclave: false)
        let store = KeychainPairingStore(keys: keys)
        var available = true
        #expect(store.read(protectedDataAvailable: { available }) == .notPaired, "unlocked, nothing kept")
        try store.save(Self.record)
        #expect(store.read(protectedDataAvailable: { available }) == .paired(Self.record))

        // Restarted, not unlocked yet: the Keychain's errSecInteractionNotAllowed.
        keychain.unlockedOnce = false
        available = false
        #expect(store.read(protectedDataAvailable: { available }) == .notKnownYet)
        #expect(throws: KeysError.phoneLocked) { try store.load() }
        // A phone that answers "not found" then is not believed either: nothing is taken for gone before the unlock.
        keychain.refusal = .notFound
        #expect(store.read(protectedDataAvailable: { available }) == .notKnownYet)
        try store.delete()
        #expect(store.read(protectedDataAvailable: { available }) == .notKnownYet, "none at all, still not known while locked")

        // Unlocked: what it says is believed.
        keychain.unlockedOnce = true
        available = true
        #expect(store.read(protectedDataAvailable: { available }) == .notPaired)
        try store.save(Self.record)
        keychain.failNext(1)
        #expect(store.read(protectedDataAvailable: { available }) == .paired(Self.record), "a read that failed once is tried once more")
        keychain.failNext(2)
        #expect(store.read(protectedDataAvailable: { available }) == .notPaired, "one that fails twice with the phone unlocked is none, as before")
        // The Keychain says locked although iOS says unlocked (the moment the phone locks): not known, not none.
        keychain.unlockedOnce = false
        keychain.refusal = .interactionNotAllowed
        #expect(store.read(protectedDataAvailable: { available }) == .notKnownYet)
    }

    @Test func theLaunchChoosesNothingWhileThePairingIsNotKnown() {
        #expect(Launch.choice(paired: false, known: false) == .notKnownYet)
        #expect(Launch.choice(paired: false, known: true) == .firstRun)
        #expect(Launch.choice(paired: true, known: true) == .remote)
        #expect(Launch.choice(paired: false, known: false, transport: "remote") == .notKnownYet)
        #expect(Launch.choice(paired: false, known: false, transport: "demo") == .demo, "a debug build's launch value first, as before")
    }

    // MARK: - A paired phone

    @Test func aPairedPhoneLaunchedBeforeItsFirstUnlockLosesNothing() async throws {
        let phone = try Phone(paired: true)
        phone.launch()
        await phone.settle()

        // Not known: nothing says unpaired, and nothing of the Mac is cleared or taken away.
        #expect(!phone.link.pairingKnown && !phone.link.paired)
        #expect(phone.link.session.connection == .connecting)
        #expect(RootView.screen(for: phone.link.session.connection) == .projects, "not the first screen")
        #expect(!phone.link.isOpenForIntents, "an intent does not go on as with nothing paired")
        #expect(!RootView.isOpen(phone.link), "nor a route from a widget, a notification or a Live Activity (#1254)")
        #expect(phone.widgets.file.read() != nil && phone.widgets.reloads == 0, "the widgets' file stays")
        await phone.surfaces.sweepEndedPairings()
        phone.surfaces.movedToForeground()
        await phone.settle()
        #expect(phone.shown == ["now", "ended", "placeholder"], "no notification is taken away")
        #expect(phone.noticesKept == 1, "nor a notice the extension kept")
        #expect(phone.registrations == 0 && phone.followed == 0)
        #expect(phone.deletedSinceRestart == 0, "no key or record is deleted")
        phone.surfaces.movedToBackground()

        // The first unlock: the record reads, and the launch goes on as a paired one.
        phone.unlock()
        #expect(phone.link.pairingKnown && phone.link.paired)
        #expect(phone.link.session.macName == "Test Mac")
        #expect(phone.link.session.connection == .outOfReach(lastSeen: nil))
        #expect(RootView.screen(for: phone.link.session.connection) == .projects)
        #expect(!phone.link.isOpenForIntents && !RootView.isOpen(phone.link), "behind Face ID now")
        #expect(phone.followed == 1 && phone.registrations == 1, "pushes registered for by the pairing known now")
        await phone.settle()
        #expect(phone.widgets.file.read() != nil && phone.widgets.reloads == 0, "the widgets' file still stays")

        // The first return to the foreground takes away only what an ended pairing left.
        await phone.surfaces.sweepEndedPairings()
        #expect(phone.shown == ["now", "placeholder"])
        #expect(phone.noticesKept == 1, "the notice is the pairing of now's")
        #expect(phone.deletedSinceRestart == 0)

        // Heard once: a second unlock reads nothing again.
        phone.center.post(name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
        #expect(phone.followed == 1)
    }

    /// The presence gate as SwiftUI drives it (`PresenceGateModifier`): the scene's phase as it changes, and the gate's
    /// `isOn` (the link's `paired`) as the view draws it, each heard in the order a test gives. The view is not drawn
    /// here: what the order of the two is on a phone, only a phone shows.
    @MainActor
    final class Gate {
        let link: PhoneLink
        var asking = PresenceAsking()
        private(set) var phase: ScenePhase = .background
        /// `isOn` as the view last drew it, which may lag the link's.
        private(set) var isOn = false

        init(_ link: PhoneLink) {
            self.link = link
        }

        /// `onChange(of: phase)`, with `isOn` as last drawn.
        func phase(_ phase: ScenePhase) {
            self.phase = phase
            asking.phaseChanged(to: phase, isOn: isOn, session: link.keyring.session)
        }

        /// The view draws again with the link's `paired`: `onChange(of: isOn)` if it changed.
        func draw() {
            guard link.paired != isOn else { return }
            isOn = link.paired
            asking.turned(on: isOn, in: phase, session: link.keyring.session)
        }

        /// Face ID's own sheet: pi² inactive while it shows, active again once it is gone.
        func faceIDSheet() {
            phase(.inactive)
            phase(.active)
        }
    }

    /// pi² came to the front before the record read (iOS's notice of the unlock did not reach it, and the read was made at
    /// `didBecomeActive`): the lock screen's ask at the foreground has passed, so the gate asks as it turns on, once, and
    /// not again when Face ID's own sheet goes after a cancel (#1254).
    @Test func faceIDIsAskedOnceIfPiIsInFrontWhenThePairingReads() async throws {
        let phone = try Phone(paired: true)
        phone.faceID.outcomes = [.cancelled, .cancelled]
        let gate = Gate(phone.link)
        gate.phase(.background)
        phone.launch()
        await phone.settle()
        gate.draw()
        gate.phase(.inactive)
        gate.phase(.active)
        await phone.settle()
        #expect(phone.faceID.checks == 0, "nothing to ask while the pairing is not known")

        phone.says.inFront = true
        phone.unlock(saying: UIApplication.didBecomeActiveNotification)
        #expect(phone.link.paired)
        gate.draw()
        #expect(await Wait.until { phone.faceID.checks == 1 && phone.keyring.session.state == .locked })
        gate.faceIDSheet()
        await phone.settle()
        #expect(phone.faceID.checks == 1, "a cancel is not followed by a second ask")
        #expect(phone.keyring.session.state == .locked, "the lock screen, with its own button")

        // The next return to the foreground asks, as any does.
        gate.phase(.background)
        gate.phase(.inactive)
        gate.phase(.active)
        #expect(await Wait.until { phone.faceID.checks == 2 })
    }

    /// The record read as pi² was on its way to the front (`willEnterForeground`) or in the background: Face ID is asked
    /// once, as pi² is in front with the gate on, whichever of the phase and the gate's turning on the view hears first.
    @Test func faceIDIsAskedOnceWhicheverTheViewHearsFirst() async throws {
        // The phase first, the gate drawn on after it.
        let first = try Phone(paired: true)
        first.faceID.outcomes = [.cancelled]
        let gate = Gate(first.link)
        first.launch()
        gate.phase(.background)
        first.unlock(saying: UIApplication.willEnterForegroundNotification)
        #expect(first.link.paired)
        gate.phase(.inactive)
        gate.phase(.active)
        await first.settle()
        #expect(first.faceID.checks == 0, "the gate was still drawn off")
        gate.draw()
        #expect(await Wait.until { first.faceID.checks == 1 && first.keyring.session.state == .locked })
        gate.faceIDSheet()
        await first.settle()
        #expect(first.faceID.checks == 1)

        // The gate drawn on first, in the background: nothing is asked until pi² is in front.
        let second = try Phone(paired: true)
        second.faceID.outcomes = [.cancelled]
        let other = Gate(second.link)
        second.launch()
        other.phase(.background)
        second.unlock()
        other.draw()
        await second.settle()
        #expect(second.faceID.checks == 0, "left to the foreground")
        other.phase(.inactive)
        other.phase(.active)
        #expect(await Wait.until { second.faceID.checks == 1 && second.keyring.session.state == .locked })
        other.faceIDSheet()
        await second.settle()
        #expect(second.faceID.checks == 1)
    }

    /// The presence gate itself, drawn in a window as `RootView` draws it (`.presenceGate(session, isOn: link.paired)`),
    /// with pi² in front: the pairing reads late, the gate turns on, and its view asks Face ID once (#1254). Nothing but
    /// the view's own `onChange(of: isOn)` asks here: the scene's phase stays active throughout. The phase is given to the
    /// view rather than taken from the test host's scene, whose state the run does not choose.
    @Test func theGateDrawnAsksFaceIDAsItTurnsOnInFront() async throws {
        let phone = try Phone(paired: true)
        phone.faceID.outcomes = [.cancelled]
        phone.launch()
        #expect(!phone.link.paired)
        // The test host's scene connects as it launches, which a test run first can be ahead of.
        _ = await Wait.until(30) { UIApplication.shared.connectedScenes.contains { $0 is UIWindowScene } }
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first, "no window scene in the test host")
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        window.rootViewController = UIHostingController(rootView: GatedView(link: phone.link).environment(\.scenePhase, .active))
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(200))
        #expect(phone.faceID.checks == 0, "the gate is off while the pairing is not known")

        phone.says.inFront = true
        phone.unlock(saying: UIApplication.didBecomeActiveNotification)
        #expect(phone.link.paired)
        #expect(await Wait.until(30) { phone.faceID.checks == 1 && phone.keyring.session.state == .locked })
        try await Task.sleep(for: .milliseconds(200))
        #expect(phone.faceID.checks == 1, "asked once")
    }

    /// What `RootView` puts behind the presence gate, reduced to the gate.
    struct GatedView: View {
        let link: PhoneLink

        var body: some View {
            Color.clear.presenceGate(link.keyring.session, isOn: link.paired)
        }
    }

    // MARK: - A Keychain that says locked with the phone unlocked (#1254)

    /// The Keychain keeps refusing the record as locked while iOS says the phone is unlocked: the reads made in front are
    /// counted and made again a moment apart up to `PairingReads.limit`, then the projects list says so. Nothing is
    /// decided meanwhile, and the record that reads at last goes on as at any late read.
    @Test func aKeychainThatSaysLockedWithThePhoneUnlockedIsToldAfterTheLimit() async throws {
        let phone = try Phone(paired: true)
        phone.launch()
        await phone.settle()
        phone.says.unlocked = true

        // In the background: read at the unlock, not counted, not read again by itself.
        phone.center.post(name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
        try await Task.sleep(for: .milliseconds(100))
        #expect(phone.link.pairingReads.refusedInFront == 0)
        #expect(!RootView.saysPairingUnread(phone.link))

        // In front: read again a moment apart, up to the limit, then the person is told, and it stops reading by itself.
        phone.says.inFront = true
        phone.center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        #expect(await Wait.until { phone.link.pairingReads.stuck })
        #expect(RootView.saysPairingUnread(phone.link))
        try await Task.sleep(for: .milliseconds(200))
        #expect(phone.link.pairingReads.refusedInFront == PairingReads.limit)

        // Still closed: nothing said unpaired, cleared, removed or registered.
        #expect(!phone.link.pairingKnown && !phone.link.paired && phone.link.session.connection == .connecting)
        #expect(RootView.screen(for: phone.link.session.connection) == .projects)
        #expect(!RootView.isOpen(phone.link) && !phone.link.isOpenForIntents)
        #expect(phone.deletedSinceRestart == 0)
        #expect(phone.widgets.file.read() != nil && phone.widgets.reloads == 0)
        #expect(phone.registrations == 0 && phone.followed == 0)
        await phone.surfaces.sweepEndedPairings()
        #expect(phone.shown.count == 3 && phone.noticesKept == 1)

        // The Keychain reads at last, as pi² comes back: the launch goes on, and the notice goes.
        phone.keychain.unlockedOnce = true
        phone.center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        #expect(phone.link.pairingKnown && phone.link.paired)
        #expect(!RootView.saysPairingUnread(phone.link) && phone.link.pairingReads.refusedInFront == 0)
        #expect(phone.followed == 1 && phone.registrations == 1)
        #expect(PairingUnreadNotice.words.contains("Nothing has been removed"))
    }

    /// A lag between iOS saying the phone is unlocked and the Keychain reading, in front: the read made again a moment
    /// later finds the record, with no notice of iOS's and nothing said to the person.
    @Test func aMomentsLagIsReadPastByItself() async throws {
        let phone = try Phone(paired: true)
        phone.launch()
        phone.says.unlocked = true
        phone.says.inFront = true
        phone.center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        #expect(phone.link.pairingReads.refusedInFront == 1)
        phone.keychain.unlockedOnce = true
        #expect(await Wait.until { phone.link.paired })
        #expect(!phone.link.pairingReads.stuck && phone.link.pairingReads.refusedInFront == 0)
    }

    /// Only a read made while iOS says the phone is unlocked counts (#1254): pi² in front before the first unlock, as iOS
    /// says it, is read at each return to the front, and is neither counted, read again by itself nor told it is stuck.
    @Test func onlyReadsMadeWithThePhoneUnlockedAreCounted() async throws {
        let phone = try Phone(paired: true)
        phone.launch()
        phone.says.unlocked = false
        phone.says.inFront = true
        var retries: [PairingReads.Retry] = []
        phone.link.pairingReads.whenRetry = { retries.append($0) }
        for _ in 0..<PairingReads.limit {
            phone.center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        }
        // None is set to be read again, which a read made again could only follow: so none can come after.
        #expect(retries.isEmpty, "no read made again is due")
        #expect(phone.link.pairingReads.refusedInFront == 0)
        #expect(!phone.link.pairingReads.stuck && !RootView.saysPairingUnread(phone.link))
        #expect(!phone.link.pairingKnown && phone.link.session.connection == .connecting)

        // iOS says unlocked, the Keychain still says locked: that read counts.
        phone.says.unlocked = true
        phone.says.inFront = false
        phone.center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        #expect(phone.link.pairingReads.refusedInFront == 0, "nor one made while pi² is not in front")
        phone.says.inFront = true
        phone.center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        #expect(phone.link.pairingReads.refusedInFront == 1)
    }

    /// The read made again two seconds after a counted one is made only if pi² is still in front then (#1254): once it has
    /// left, nothing reads the record until pi² comes back, and the read its return makes goes on as any.
    @Test func theReadMadeAgainWaitsForPiToBeInFront() async throws {
        let phone = try Phone(paired: true)
        phone.launch()
        phone.says.unlocked = true
        phone.says.inFront = true
        var retries: [PairingReads.Retry] = []
        phone.link.pairingReads.whenRetry = { retries.append($0) }
        phone.center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        #expect(phone.link.pairingReads.refusedInFront == 1 && retries == [.due], "a read made again is due")

        // pi² leaves the front before it is due, and the Keychain would read now.
        phone.says.inFront = false
        phone.keychain.unlockedOnce = true
        #expect(await Wait.until { retries.count == 2 }, "the read made again falls due")
        #expect(retries == [.due, .dropped], "and is not made")
        #expect(!phone.link.pairingKnown && !phone.link.paired, "not read while pi² is not in front")
        #expect(phone.followed == 0 && phone.registrations == 0)

        phone.says.inFront = true
        phone.center.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        #expect(phone.link.pairingKnown && phone.link.paired)
        #expect(phone.link.pairingReads.refusedInFront == 0 && phone.followed == 1)
    }

    @Test func aPhoneThatSaysNotFoundBeforeItsFirstUnlockIsStillPaired() async throws {
        let phone = try Phone(paired: true, refusal: .notFound)
        phone.launch()
        await phone.settle()
        #expect(!phone.link.pairingKnown && phone.link.session.connection == .connecting)
        #expect(phone.widgets.file.read() != nil)

        // iOS's notice of the unlock may not come to a suspended app: coming to the foreground reads it too.
        phone.unlock(saying: UIApplication.willEnterForegroundNotification)
        #expect(phone.link.paired)
        await phone.settle()
        #expect(phone.widgets.file.read() != nil)
    }

    // MARK: - An unpaired phone

    @Test func anUnpairedPhoneIsTreatedAsOneOnceItIsUnlocked() async throws {
        let phone = try Phone(paired: false)
        phone.launch()
        await phone.settle()
        #expect(!phone.link.pairingKnown && phone.link.session.connection == .connecting)
        #expect(phone.widgets.file.read() != nil, "nothing is cleared before it is known")
        await phone.surfaces.sweepEndedPairings()
        #expect(phone.shown.count == 3 && phone.noticesKept == 1)

        phone.unlock()
        #expect(phone.link.pairingKnown && !phone.link.paired)
        #expect(RootView.screen(for: phone.link.session.connection) == .firstScreen)
        #expect(phone.link.isOpenForIntents, "an intent says nothing is paired")
        #expect(RootView.isOpen(phone.link))
        #expect(phone.followed == 1 && phone.registrations == 0)
        // The widgets' file of a pairing that ended while pi² was not running goes, as at any launch with nothing paired.
        #expect(await Wait.until { phone.widgets.file.read() == nil })
        // With nothing paired, every notification that names a pairing is an ended one's, and goes, with its notice.
        await phone.surfaces.sweepEndedPairings()
        #expect(phone.shown == ["placeholder"])
        #expect(phone.noticesKept == 0, "the ended pairing's notice goes")
    }

    /// A late read in front that finds nothing paired sweeps what ended pairings left at once (#1254): the sweep pi²'s
    /// coming to the foreground asked for waited for the pairing, and does not wait for the next foreground.
    @Test func aLateReadThatFindsNothingPairedSweepsAtOnce() async throws {
        let phone = try Phone(paired: false)
        phone.launch()
        await phone.settle()
        phone.surfaces.movedToForeground()
        await phone.settle()
        #expect(phone.shown.count == 3 && phone.noticesKept == 1, "nothing goes while it is not known")

        phone.says.inFront = true
        phone.unlock(saying: UIApplication.didBecomeActiveNotification)
        #expect(phone.link.pairingKnown && !phone.link.paired)
        #expect(await Wait.until { phone.shown == ["placeholder"] && phone.noticesKept == 0 })
    }

    // MARK: - A notification's button (#1254)

    /// The gate `PhoneSurfaces(link:)` gives a notification's button (`PushActions.run`'s `isOpen`), run as the app makes
    /// it: paired and locked, the button waits for Face ID and says it did not come in time; once Face ID opens the session
    /// during the wait, the button goes on to its card; and a pairing that is not known yet keeps the gate shut (#1254),
    /// which a gate that took "not paired" for "nothing to answer" would open. At launch, before the first unlock, the
    /// button stops before the gate, at its record: no pairing reads, so no record is found. The gate is reached with the
    /// pairing not known only by a record found while it was, which the app never makes (the launch alone waits for the
    /// pairing): the test makes it, so that the gate's own answer is the one seen.
    @Test func aNotificationButtonGoesOnlyUnderTheSessionFaceIDOpened() async throws {
        let mac = TestMac()
        defer { mac.stop() }
        let paired = try Paired(device: .random(), pairing: mac.pairing, name: mac.name, addresses: ["127.0.0.1:9"], homeKey: .random())
        let record = PairingRecord(payload: try mac.payload(relay: PairingTests.noRelay, addresses: []), paired: paired, at: Date())
        let phone = try Phone(paired: true, record: record)
        let records = CountedRecords()
        let surfaces = PhoneSurfaces(
            link: phone.link, records: records, notifications: StandInCentre(), activityControl: AppCallsTests.StandInActivities(),
            activitiesFile: nil, buttonWaits: (faceID: .milliseconds(1500), card: .zero))
        let pairing = PushNoticePairing.of(pairing: record.pairing, device: record.device)
        func button() throws -> PushResponse {
            let token = try #require(PushNoticeToken.make())
            try records.keep(PushNoticeRecord(
                pairing: pairing, item: "item", need: "n-1", kind: "approval", whole: true, projectId: "p-1", conversationId: nil, kept: Date()),
                as: token)
            return PushResponse(action: "deny", userInfo: [PushUserInfo.notice: token, PushUserInfo.need: "n-1", PushUserInfo.kind: "approval"], reply: nil)
        }

        // Not known yet, at launch: no pairing reads, so no record is found, and nothing is answered. This stops before the
        // gate; the last step below reaches it.
        phone.launch()
        surfaces.pushTapped(try button())
        #expect(surfaces.notificationNotSent == .notChecked)
        #expect(surfaces.pendingRoute == .needs())

        // Paired and locked: the button waits for Face ID, which does not come.
        phone.unlock()
        #expect(phone.link.paired && phone.keyring.session.state == .locked)
        surfaces.pushTapped(try button())
        #expect(surfaces.notificationNotSent == nil)
        #expect(surfaces.pendingRoute == .needs(project: "p-1", need: "n-1"))
        #expect(await Wait.until { surfaces.notificationNotSent == .faceIDTooLate })

        // Face ID opens the session while the button waits: it goes on, past Face ID, to a card this test's Mac never
        // lists, and what it says names the card, not Face ID (#1254). Its wait for Face ID is a minute, so the session
        // opens within it however slow the run; what ends the button is its own wait for the card.
        let patient = PhoneSurfaces(
            link: phone.link, records: records, notifications: StandInCentre(), activityControl: AppCallsTests.StandInActivities(),
            activitiesFile: nil, buttonWaits: (faceID: .seconds(60), card: .zero))
        patient.pushTapped(try button())
        #expect(patient.notificationNotSent == nil)
        await phone.keyring.session.open()
        #expect(phone.keyring.session.state == .open && phone.link.isOpenForIntents)
        #expect(await Wait.until { patient.notificationNotSent == .cardTooLate }, "past Face ID, the card's wait ran out")
        phone.keyring.session.end(.lockButton)

        // The pairing turns "not known yet" while a button waits at the gate, with its record found: the gate stays shut,
        // and the button says Face ID came too late rather than going on to its card.
        #expect(phone.keyring.session.state == .locked)
        let looked = records.reads
        surfaces.pushTapped(try button())
        #expect(surfaces.notificationNotSent == nil)
        // The tap's own look, then the button's, which goes straight on to the gate's first answer and waits.
        #expect(await Wait.until { records.reads == looked + 2 })
        phone.link.waitForPairing { _ in }
        #expect(!phone.link.pairingKnown && !phone.link.paired && !phone.link.isOpenForIntents)
        #expect(await Wait.until { surfaces.notificationNotSent == .faceIDTooLate })
    }

    /// The extension's records of notifications, held in memory, counting how often one is looked up: a button looks its
    /// record up as it is tapped, then again as it is answered, before it waits at the gate.
    final class CountedRecords: PushNoticeRecords, @unchecked Sendable {
        private let records = PushNoticeMemory()
        private let lock = NSLock()
        private var looked = 0

        var reads: Int { lock.withLock { looked } }

        func keep(_ record: PushNoticeRecord, as token: String) throws { try records.keep(record, as: token) }

        func read(_ token: String) throws -> PushNoticeRecord? {
            lock.withLock { looked += 1 }
            return try records.read(token)
        }

        func forget(_ token: String) { records.forget(token) }
        func take(_ token: String) -> Bool { records.take(token) }
        func forget(needs: Set<String>) { records.forget(needs: needs) }
        func wipe() { records.wipe() }
    }

    // MARK: - A launch that knows at once

    /// The launch looks at the widgets' file once it knows whether a Mac is paired: not before `Launch` has read the
    /// record, when every phone looked unpaired and a paired phone's file was cleared at each launch.
    @Test func aPairedLaunchKeepsTheWidgetsFile() async throws {
        let phone = try Phone(paired: true)
        phone.keychain.unlockedOnce = true
        phone.launch()
        #expect(phone.link.pairingKnown && phone.link.paired)
        await phone.settle()
        #expect(phone.widgets.file.read() != nil && phone.widgets.reloads == 0)
        #expect(phone.followed == 0, "nothing to do later")
    }
}
