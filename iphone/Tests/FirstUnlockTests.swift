import Foundation
import LocalAuthentication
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
        var inFront = false
        var followed = 0

        final class Count {
            var value = 0
        }

        /// A phone that was paired (or not), then restarted, and is not unlocked yet; pi² as iOS launches it then.
        init(paired: Bool, refusal: FirstUnlockKeychain.Refusal = .interactionNotAllowed) throws {
            let standIn = FirstUnlockKeychain()
            keychain = standIn
            let keyring = PhoneKeyring(keys: PhoneKeys(keychain: standIn, secureEnclave: false), faceID: faceID, attester: NoAttester())
            self.keyring = keyring
            if paired {
                _ = try keyring.keys.makeDeviceKey()
                _ = try keyring.makePairingKeys()
                try KeychainPairingStore(keys: keyring.keys).save(FirstUnlockTests.record)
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
            try inbox.keep(notice, pairing: paired ? FirstUnlockTests.pairing : FirstUnlockTests.endedPairing)
            notifications.shown = [
                ("now", [PushUserInfo.pairing: FirstUnlockTests.pairing]), ("ended", [PushUserInfo.pairing: FirstUnlockTests.endedPairing]),
                ("placeholder", [:]),
            ]

            // Restarted: nothing reads until the first unlock.
            standIn.refusal = refusal
            standIn.unlockedOnce = false
            deletedAtRestart = standIn.deleted
            let available: @MainActor () -> Bool = { standIn.unlockedOnce }
            let store = PhoneStore(folder: StoreFolder(try AppCallsTests.folder("store")), protectedDataAvailable: available)
            self.store = store
            let link = PhoneLink(
                session: AppSession(), keyring: keyring, store: store, pairingStore: KeychainPairingStore(keys: keyring.keys),
                protectedDataAvailable: available, center: center)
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
                register: { [registered] in registered.value += 1 }, unregister: {}, needsPermission: { false }, requestPermission: {})
        }

        /// `Pi2App.init`'s `Launch.start(link)` and `registration.followPairing(link)`, then UIKit's launch.
        func launch() {
            let late = Launch.Late(
                followPairing: { [registration, weak self] link in
                    self?.followed += 1
                    registration.followPairing(link)
                },
                inFront: { [weak self] in self?.inFront ?? false })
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
        #expect(!phone.link.isOpenForIntents, "behind Face ID now")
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

    /// pi² came to the front before the record read (iOS's notice of the unlock did not reach it): the lock screen's own
    /// ask at launch has passed, so Face ID is asked then.
    @Test func faceIDIsAskedIfPiIsInFrontWhenThePairingReads() async throws {
        let phone = try Phone(paired: true)
        phone.faceID.outcomes = [.cancelled]
        phone.launch()
        await phone.settle()
        #expect(phone.faceID.checks == 0)
        phone.inFront = true
        phone.unlock(saying: UIApplication.didBecomeActiveNotification)
        #expect(phone.link.paired)
        #expect(await Wait.until { phone.faceID.checks == 1 && phone.keyring.session.state == .locked })
    }

    @Test func faceIDIsLeftToTheLockScreenIfPiIsNotInFront() async throws {
        let phone = try Phone(paired: true)
        phone.launch()
        phone.unlock()
        #expect(phone.link.paired)
        await phone.settle()
        #expect(phone.faceID.checks == 0)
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
        #expect(phone.followed == 1 && phone.registrations == 0)
        // The widgets' file of a pairing that ended while pi² was not running goes, as at any launch with nothing paired.
        #expect(await Wait.until { phone.widgets.file.read() == nil })
        // With nothing paired, every notification that names a pairing is an ended one's, and goes, with its notice.
        await phone.surfaces.sweepEndedPairings()
        #expect(phone.shown == ["placeholder"])
        #expect(phone.noticesKept == 0, "the ended pairing's notice goes")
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
