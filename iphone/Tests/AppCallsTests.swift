
import CryptoKit
import Foundation
import Observation
import PiModels
import RemoteKit
import SwiftUI
import Synchronization
import Testing
import UIKit
@testable import pi2

/// The calls `App/` makes for the parts built as units (#901, `App/PhoneSurfaces.swift`): the widgets' file kept in step
/// with the session and their links opened as routes, with stand-ins for the app group's folders, WidgetKit and iOS.
@MainActor
@Suite(.serialized)
struct AppCallsTests {
    nonisolated static func folder(_ name: String) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appending(path: "\(name)-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    /// A session on the recording, as connected, once its library has come.
    static func replay(as connection: AppSession.Connection = .connected(.home)) async throws -> AppSession {
        let session = AppSession()
        session.macName = "Recorded Mac"
        session.start(try #require(ReplayTransport.recording()), as: connection)
        #expect(await Wait.until { session.engine.hasLoadedLibrary && !session.engine.projects.isEmpty })
        return session
    }

    /// The widgets' publisher on a folder of the test's own, counting WidgetKit's reloads.
    @MainActor
    final class Widgets {
        let file: WidgetsFile
        var reloads = 0
        lazy var publisher = WidgetsPublisher(file: file, reload: { [weak self] in self?.reloads += 1 })

        init() throws {
            file = WidgetsFile(folder: try AppCallsTests.folder("widgets"))
        }
    }

    // MARK: - Widgets (#699)

    @Test func theWidgetsFollowThePairedSession() async throws {
        let session = try await Self.replay()
        let widgets = try Widgets()
        var paired = true
        let surfaces = PhoneSurfaces(session: session, widgets: widgets.publisher, paired: { paired }, lastHeard: { nil })

        #expect(await Wait.until {
            surfaces.movedToBackground()
            return widgets.file.read() != nil
        }, "written once the client holds the Mac's state, at the latest when the app leaves the foreground")
        let written = try #require(widgets.file.read())
        #expect(written.needs.count == session.engine.needs.count)
        #expect(written.macName == "Recorded Mac")
        #expect(widgets.reloads >= 1)

        // The pairing ends: the file goes, and nothing more is written.
        surfaces.forgetTheMac()
        #expect(widgets.file.read() == nil)
        paired = false
        session.connection = .outOfReach(lastSeen: nil)
        try await Task.sleep(for: .milliseconds(100))
        surfaces.movedToBackground()
        #expect(widgets.file.read() == nil)
    }

    @Test func nothingIsWrittenBeforePairingAndTheDemoBringsItsOwnNumbers() async throws {
        let session = try await Self.replay()
        let widgets = try Widgets()
        let surfaces = PhoneSurfaces(session: session, widgets: widgets.publisher, paired: { false }, lastHeard: { nil })
        try await Task.sleep(for: .milliseconds(100))
        surfaces.movedToBackground()
        #expect(widgets.file.read() == nil, "not paired")

        // Paired, then the demo: the Mac's numbers go, and the demo's own are written in their place (#1210).
        let paired = try await Self.replay()
        let file = try Widgets()
        let following = PhoneSurfaces(session: paired, widgets: file.publisher, paired: { true }, lastHeard: { nil })
        #expect(await Wait.until { following.movedToBackground(); return file.file.read() != nil })
        #expect(file.file.read()?.macName == "Recorded Mac", "the Mac's")

        // The demo stands in for a Mac of its own (its numbers, its name): they are written where the Mac's were.
        paired.macName = nil
        paired.connection = .demo
        #expect(await Wait.until { following.movedToBackground(); return file.file.read()?.macName == DemoTransport.macName })
        #expect(file.file.read()?.needs.count == paired.engine.needs.count)
        #expect((file.file.read()?.heardAt.timeIntervalSinceNow ?? -1_000) > -60, "dated now")

        // The demo left: nothing of it stays where a Mac's numbers go.
        paired.connection = .notPaired
        #expect(await Wait.until { following.movedToBackground(); return file.file.read() == nil })
    }

    @Test func outOfReachTheWidgetsSayWhenTheMacWasLastHeard() async throws {
        let heard = Date(timeIntervalSinceNow: -3_600)
        let session = try await Self.replay(as: .outOfReach(lastSeen: heard))
        let widgets = try Widgets()
        let surfaces = PhoneSurfaces(session: session, widgets: widgets.publisher, paired: { true }, lastHeard: { heard })
        #expect(await Wait.until { surfaces.movedToBackground(); return widgets.file.read() != nil })
        let written = try #require(widgets.file.read())
        #expect(abs(written.heardAt.timeIntervalSince(heard)) < 0.01)
    }

    @Test func aSweepThatWipesTheMacsStateClearsTheWidgets() async throws {
        let session = try await Self.replay()
        let widgets = try Widgets()
        let surfaces = PhoneSurfaces(session: session, widgets: widgets.publisher, paired: { true }, lastHeard: { nil })
        #expect(await Wait.until { surfaces.movedToBackground(); return widgets.file.read() != nil })
        surfaces.swept([.outbox])
        #expect(widgets.file.read() != nil, "the Outbox alone going leaves the Mac's state")
        surfaces.swept([.cache])
        #expect(widgets.file.read() == nil)
    }

    @Test func aWidgetsLinkOpensItsRoute() throws {
        let links: [(WidgetsLink, Route)] = [
            (.needs(), .needs()),
            (.needs(project: "p-1", need: "n-2"), .needs(project: "p-1", need: "n-2")),
            (.needs(project: "p-1"), .needs(project: "p-1")),
            (.conversation(139), .conversation(139)),
            (.dashboard(), .dashboard()),
            (.dashboard(project: "p-1"), .dashboard(project: "p-1")),
            (.usage, .usage),
        ]
        for (link, route) in links {
            #expect(link.route == route)
            #expect(PhoneSurfaces.route(for: link.url) == route, "\(link.url)")
        }
        // A tap opens Needs you at the card it named, not at the top of the list (#1209).
        #expect(WidgetsLink.needs(project: "p-1", need: "n-2").route == .needs(project: "p-1", need: "n-2"))
        #expect(Route.needs(project: "p-1").at(need: "n-2") == .needs(project: "p-1", need: "n-2"))
        #expect(Route.needs(project: "p-1").at(need: nil) == .needs(project: "p-1"))
        #expect(Route.needs(project: "p-1").at(need: "") == .needs(project: "p-1"))
        #expect(Route.conversation(9).at(need: "n-2") == .conversation(9), "a notice's conversation is not a card")
        #expect(PhoneSurfaces.route(for: try #require(URL(string: "https://example.com/needs"))) == nil)
        #expect(PhoneSurfaces.route(for: try #require(URL(string: "pi2-widget://elsewhere"))) == nil)
    }

    // MARK: - The share sheet (#702)

    static let orchestrator = ShareDestination(conversation: 9, kind: .orchestrator, title: "Demo project", project: "Demo project")

    @Test func theShareSheetsListIsWrittenWhileConnectedOnly() async throws {
        let session = try await Self.replay()
        let drop = ShareDrop(folder: try Self.folder("share"))
        let surfaces = PhoneSurfaces(session: session, widgets: try Widgets().publisher, share: drop, paired: { true }, lastHeard: { nil })
        #expect(await Wait.until { drop.destinations(at: Date()) != nil })
        let list = try #require(drop.destinations(at: Date()))
        #expect(list.macName == "Recorded Mac")
        #expect(list.destinations.contains { $0.kind == .orchestrator && $0.title == "Demo project" })
        _ = surfaces

        // Not before pairing, nor in the demo, nor out of reach from the store's last state.
        for (connection, paired) in [(AppSession.Connection.connected(.home), false), (.demo, true), (.outOfReach(lastSeen: nil), true)] {
            let other = try await Self.replay(as: connection)
            let none = ShareDrop(folder: try Self.folder("share"))
            let following = PhoneSurfaces(session: other, widgets: try Widgets().publisher, share: none, paired: { paired }, lastHeard: { nil })
            try await Task.sleep(for: .milliseconds(100))
            #expect(none.destinations(at: Date()) == nil, "\(connection), paired: \(paired)")
            _ = following
        }
    }

    @Test func aSharedDraftGoesOnTheChannelAndItsConversationOpens() async throws {
        let drop = ShareDrop(folder: try Self.folder("share"))
        let draft = ShareDraft(writtenAt: Date(), destination: Self.orchestrator, text: "Look at this", attachments: [])
        try drop.add(draft)
        var sent: [(String, [String: Any])] = []
        var way = AppShareSender.Way.none
        let centre = StandInShareReminderCentre()
        let surfaces = PhoneSurfaces(
            session: AppSession(), widgets: try Widgets().publisher, share: drop, shareReminderCentre: centre,
            paired: { true }, lastHeard: { nil },
            shareWay: { way }, keep: { _, _ in Issue.record("nothing goes to the Outbox while connected") })
        // Locked: nothing goes, nothing is lost.
        #expect(await surfaces.pickUpShares() == nil)
        #expect(drop.all().map(\.id) == [draft.id])
        #expect(centre.pendingRemoved.isEmpty)
        #expect(centre.deliveredRemoved.isEmpty)

        way = .channel
        let report = await surfaces.pickUpShares(through: AppShareSender(way: { way }, call: { method, params in sent.append((method, params)) }, keep: { _, _ in }))
        #expect(report?.taken == [draft.id])
        #expect(sent.map(\.0) == ["submit"])
        #expect(sent.first?.1["requestId"] as? String == draft.id, "the draft's id is the message's request id")
        #expect(sent.first?.1["id"] as? Int == 9)
        #expect(drop.all().isEmpty)
        #expect(surfaces.pendingRoute == .conversation(9), "shared moments ago: its conversation opens")
        #expect(centre.pendingRemoved == [[ShareReminder.identifier]])
        #expect(centre.deliveredRemoved == [[ShareReminder.identifier]])
    }

    @Test func outOfReachWordsWaitInTheOutboxAndAPhotoWaitsInTheFolder() async throws {
        let drop = ShareDrop(folder: try Self.folder("share"))
        let old = Date(timeIntervalSinceNow: -3_600)
        let words = ShareDraft(writtenAt: old, destination: Self.orchestrator, text: "On the train", attachments: [])
        let photo = ShareDraft(writtenAt: old.addingTimeInterval(1), destination: Self.orchestrator, text: "This", attachments: [.picture(name: "a.jpg", mimeType: "image/jpeg", data: Data([1, 2, 3]))])
        try drop.add(words)
        try drop.add(photo)
        var kept: [String] = []
        let sender = AppShareSender(way: { .outbox }, call: { _, _ in Issue.record("nothing goes on the channel out of reach") }, keep: { method, params in
            kept.append(params["requestId"] as? String ?? method)
        })
        let surfaces = PhoneSurfaces(session: AppSession(), widgets: try Widgets().publisher, share: drop, paired: { true }, lastHeard: { nil }, shareWay: { .outbox })
        let report = try #require(await surfaces.pickUpShares(through: sender))
        #expect(report.kept == [words.id])
        #expect(kept == [words.id])
        #expect(report.stopped == AppShareSender.waitsForTheMac)
        #expect(drop.all().map(\.id) == [photo.id], "the photo waits for the Mac")
        #expect(surfaces.pendingRoute == nil, "shared an hour ago: nothing is opened")
    }

    @Test func theSendersAnswersAreTheOutboxCouriers() async throws {
        let draft = ShareDraft(writtenAt: Date(), destination: Self.orchestrator, text: "Hi", attachments: [])
        let refused = AppShareSender(way: { .channel }, call: { _, _ in throw EngineError(message: "No such conversation.") }, keep: { _, _ in })
        #expect(await refused.deliver(draft) == .refused("No such conversation."))
        let lost = AppShareSender(way: { .channel }, call: { _, _ in throw EngineError(message: "Not connected.", unanswered: true) }, keep: { _, _ in })
        #expect(await lost.deliver(draft) == .unreachable("Not connected."))
        let full = AppShareSender(way: { .outbox }, call: { _, _ in }, keep: { _, _ in throw StoreError("The Outbox is full.") })
        #expect(await full.deliver(draft) == .refused("The Outbox is full."))
        let locked = AppShareSender(way: { .none }, call: { _, _ in }, keep: { _, _ in })
        #expect(await locked.deliver(draft) == .unreachable(AppShareSender.locked))
    }

    @Test func aShareThatWasNotSentIsShownBesideTheOutboxUntilItIsDismissed() async throws {
        let drop = ShareDrop(folder: try Self.folder("share"))
        let draft = ShareDraft(writtenAt: Date(), destination: Self.orchestrator, text: "Look at this", attachments: [])
        try drop.add(draft)
        let surfaces = PhoneSurfaces(
            session: AppSession(), widgets: try Widgets().publisher, share: drop, paired: { true }, lastHeard: { nil },
            shareWay: { .channel })
        // Nothing was marked not sent yet.
        #expect(surfaces.sharesNotSent.isEmpty)
        let refused = AppShareSender(way: { .channel }, call: { _, _ in throw EngineError(message: "No such conversation.") }, keep: { _, _ in })
        let report = try #require(await surfaces.pickUpShares(through: refused))
        #expect(report.notSent == [draft.id])
        #expect(drop.notSent.map(\.id) == [draft.id])
        #expect(surfaces.sharesNotSent.map(\.id) == [draft.id], "shown beside the Outbox's own until the person removes it")
        #expect(surfaces.sharesNotSent.first?.state == .notSent("No such conversation."))
        #expect(RootView.outboxShows([], sharesNotSent: surfaces.sharesNotSent.count), "the line under the projects list shows it")

        surfaces.dismissNotSentShare(draft.id)
        #expect(surfaces.sharesNotSent.isEmpty)
        #expect(drop.notSent.isEmpty, "removed from the shared folder too")
    }

    @Test func forgettingTheMacWipesTheShareFolder() throws {
        let drop = ShareDrop(folder: try Self.folder("share"))
        try drop.add(ShareDraft(writtenAt: Date(), destination: Self.orchestrator, text: "Hi", attachments: []))
        let surfaces = PhoneSurfaces(session: AppSession(), widgets: try Widgets().publisher, share: drop, paired: { true }, lastHeard: { nil })
        surfaces.forgetTheMac()
        #expect(!FileManager.default.fileExists(atPath: drop.folder.path))
    }

    // MARK: - APNs registration (#1201)

    /// Only the lifecycle is under test, so the record names no reachable Mac and is not saved.
    private static let registrationRecord = PairingRecord(
        pairing: "test", device: "test", macName: "Test Mac", macChannelKey: "", macIdentityKey: "",
        macRecordKey: "", homeKey: "", relay: "", addresses: [], pairedAt: Date())

    private static func registrationLink(faceID: any FaceIDGate = FakeFaceID()) throws -> PhoneLink {
        let keyring = PhoneKeyring(keys: PhoneKeys(keychain: MemoryKeychain(), secureEnclave: false), faceID: faceID, attester: NoAttester())
        _ = try keyring.keys.makeDeviceKey()
        _ = try keyring.makePairingKeys()
        return PhoneLink(session: AppSession(), keyring: keyring, store: PhoneStore(folder: StoreFolder(try folder("registration"))),
                         pairingStore: MemoryPairingStore())
    }

    @Test func aPairedLaunchRegistersAndAnnouncesNewDeviceTokens() async throws {
        var registrations = 0
        let registration = RemoteNotificationRegistration(
            register: { registrations += 1 }, needsPermission: { true },
            requestPermission: { Issue.record("a launch with an existing pairing does not ask again") }, center: NotificationCenter())
        let link = try Self.registrationLink()
        link.startPaired(Self.registrationRecord)
        registration.followPairing(link)
        #expect(registrations == 0, "waits for UIKit to launch")
        registration.applicationDidLaunch()
        #expect(registrations == 1, "register even before Face ID")
        #expect(await registration.beforeOpeningFaceID())
        #expect(registrations == 1)
        #expect(registration.deviceToken == nil)

        let first = Data([1, 2, 3])
        let second = Data([4, 5, 6, 7])
        let changes = Mutex(0)
        withObservationTracking { _ = registration.deviceToken } onChange: { changes.withLock { $0 += 1 } }
        registration.didRegister(deviceToken: first)
        #expect(registration.deviceToken == first)
        #expect(changes.withLock { $0 } == 1)

        withObservationTracking { _ = registration.deviceToken } onChange: { changes.withLock { $0 += 1 } }
        registration.didRegister(deviceToken: first)
        #expect(changes.withLock { $0 } == 1, "the same token is not a change")
        registration.didRegister(deviceToken: second)
        #expect(registration.deviceToken == second)
        #expect(changes.withLock { $0 } == 2)

        // A failure lets the token go, so that the connection has the relay drop it (#1254); the next token is taken.
        withObservationTracking { _ = registration.deviceToken } onChange: { changes.withLock { $0 += 1 } }
        registration.didFailToRegister(NSError(domain: "TestRegistration", code: 1))
        #expect(registration.deviceToken == nil, "a failure lets the token go")
        #expect(changes.withLock { $0 } == 3)
        withObservationTracking { _ = registration.deviceToken } onChange: { changes.withLock { $0 += 1 } }
        registration.didFailToRegister(NSError(domain: "TestRegistration", code: 1))
        #expect(changes.withLock { $0 } == 3, "none to let go: no change")
        registration.didRegister(deviceToken: second)
        #expect(registration.deviceToken == second && changes.withLock { $0 } == 4)
    }

    @Test func aFailedRegistrationIsMadeAgainAtTheNextForegroundOnce() async throws {
        // A registration iOS answers with a failure, after a token or not (#1254, from #1268's read): made again at the next
        // return to the foreground, once, so that a passing failure does not leave pushes off for the life of the process.
        var registrations = 0
        let center = NotificationCenter()
        let registration = RemoteNotificationRegistration(register: { registrations += 1 }, center: center)
        let link = try Self.registrationLink()
        link.startPaired(Self.registrationRecord)
        registration.followPairing(link)
        registration.applicationDidLaunch()
        #expect(registrations == 1)
        func foreground() async {
            center.post(name: UIApplication.willEnterForegroundNotification, object: nil)
            // The observer runs on the main queue.
            try? await Task.sleep(for: .milliseconds(100))
        }
        await foreground()
        #expect(registrations == 1, "no failure: not registered again")

        registration.didRegister(deviceToken: Data([1]))
        registration.didFailToRegister(NSError(domain: "TestRegistration", code: 1))
        #expect(registration.deviceToken == nil && registrations == 1, "not again at once")
        await foreground()
        #expect(await Wait.until { registrations == 2 }, "again at the next foreground")
        await foreground()
        #expect(registrations == 2, "once: not at every foreground after")
        registration.didRegister(deviceToken: Data([2]))
        #expect(registration.deviceToken == Data([2]))

        // A failure with no token before, then the pairing ends before the foreground: nothing is registered for it.
        registration.didFailToRegister(NSError(domain: "TestRegistration", code: 1))
        registration.pairingEnded()
        await foreground()
        #expect(registrations == 2, "no pairing: nothing registered")
    }

    @Test func finishingPairingRegistersAndAsksOnceBeforeFaceID() async throws {
        var registrations = 0
        var requests = 0
        let (waiting, permissionResult) = AsyncStream<Void>.makeStream()
        defer { permissionResult.finish() }
        let registration = RemoteNotificationRegistration(
            register: { registrations += 1 }, needsPermission: { true }, requestPermission: {
                requests += 1
                for await _ in waiting {}
            }, center: NotificationCenter())
        let base = FakeFaceID()
        base.outcomes = [.cancelled, .cancelled]
        let faceID = PairingNotificationFaceID(notifications: registration, faceID: base)
        let link = try Self.registrationLink(faceID: faceID)
        faceID.isOpening = { [weak link] in link?.keyring.session.state == .opening }
        registration.applicationDidLaunch()
        registration.followPairing(link)
        #expect(registrations == 0 && requests == 0)

        link.didPair(Self.registrationRecord)
        #expect(await Wait.until { requests == 1 })
        #expect(registrations == 1 && base.checks == 0, "APNs registration is not held by permission; Face ID is")
        #expect(registration.askingPermission)
        permissionResult.finish()
        #expect(await Wait.until { base.checks == 1 && link.keyring.session.state == .locked })
        #expect(!registration.askingPermission)
        await link.keyring.session.open()
        #expect(base.checks == 2 && requests == 1 && registrations == 1, "a later unlock does not ask or register again")
    }

    @Test func endingThePairingUnregistersAndForgetsTheToken() async throws {
        var unregistrations = 0
        let registration = RemoteNotificationRegistration(register: {}, unregister: { unregistrations += 1 }, center: NotificationCenter())
        let link = try Self.registrationLink()
        link.startPaired(Self.registrationRecord)
        link.onEnded = { _ in registration.pairingEnded() }
        registration.applicationDidLaunch()
        registration.followPairing(link)
        registration.didRegister(deviceToken: Data([1]))
        #expect(registration.deviceToken == Data([1]))
        let changes = Mutex(0)
        withObservationTracking { _ = registration.deviceToken } onChange: { changes.withLock { $0 += 1 } }

        await link.unpairThisIPhone()
        #expect(!link.paired && unregistrations == 1)
        #expect(registration.deviceToken == nil && changes.withLock { $0 } == 1)
        registration.didRegister(deviceToken: Data([2]))
        #expect(registration.deviceToken == nil, "a late callback cannot restore a token")
    }

    @Test func aPairingMadeWithTheRelayOffIsSaidToBeAtHomeOnly() async throws {
        // The record names the engine's placeholder for no relay (#1169): the bar says so, as the person's choice (#1188).
        let link = try Self.registrationLink()
        var record = Self.registrationRecord
        record.relay = PairedMac.noRelay
        link.startPaired(record)
        #expect(link.session.pairedWithoutRelay)
        let reading = HomeConnectionBar.Reading(.connected(.home, relayReachable: false), mac: "Test Mac", withoutRelay: link.session.pairedWithoutRelay)
        #expect(reading.line == "Test Mac · at home only")
        await link.unpairThisIPhone()
        #expect(!link.session.pairedWithoutRelay, "nothing paired: nothing to say of a relay")
        link.startPaired(Self.registrationRecord)
        #expect(!link.session.pairedWithoutRelay, "a pairing with a relay")
    }

    @Test func theDemoDoesNotRegisterOrAskForPushPermission() async throws {
        let registration = RemoteNotificationRegistration(
            register: { Issue.record("the demo does not register") }, unregister: { Issue.record("the demo does not unregister") },
            needsPermission: { true }, requestPermission: { Issue.record("the demo does not ask for push permission") },
            center: NotificationCenter())
        let link = try Self.registrationLink()
        link.startPaired(Self.registrationRecord)
        link.session.connection = .demo
        registration.applicationDidLaunch()
        registration.followPairing(link)
        #expect(!(await registration.beforeOpeningFaceID()))
        registration.didRegister(deviceToken: Data([1]))
        #expect(registration.deviceToken == nil)
    }

    // MARK: - Notifications (#690)

    /// The pairing the notices below are kept under (#1122).
    private static let pairing = PushNoticePairing.of(pairing: "AQEBAQEBAQEBAQEBAQEBAQ", device: "dev_AgICAgICAgICAgICAgICAg")

    /// A notification's `userInfo` as the service extension writes it, and its record kept in `records` (#1084), under
    /// `pairing`.
    private static func recorded(
        _ info: [String: Any], in records: any PushNoticeRecords, pairing: String = AppCallsTests.pairing
    ) throws -> [AnyHashable: Any] {
        let token = try #require(PushNoticeToken.make())
        try records.keep(PushNoticeRecord(
            pairing: pairing, item: "item", need: info["need"] as? String, kind: info["kind"] as? String, whole: true,
            projectId: info["projectId"] as? String, conversationId: info["conversationId"] as? Int, kept: Date()), as: token)
        return info.merging([PushUserInfo.notice: token]) { _, token in token }
    }

    @Test func aNotificationOpensItsCardsScreen() throws {
        let records = PushNoticeMemory()
        func route(_ info: [AnyHashable: Any], action: String = "com.apple.UNNotificationDefaultActionIdentifier") -> Route {
            let response = PushResponse(action: action, userInfo: info, reply: nil)
            return response.route(PushNoticeCheck.record(for: response, in: records, pairing: Self.pairing, now: Date()))
        }
        func shown(_ info: [String: Any]) throws -> [AnyHashable: Any] { try Self.recorded(info, in: records) }
        #expect(route(try shown(["need": "n-1", "kind": "approval", "projectId": "p-1", "conversationId": 9])) == .needs(project: "p-1"))
        #expect(route(try shown(["need": "n-1", "kind": "question", "projectId": ""]), action: "reply") == .needs(), "a card outside projects")
        #expect(route(try shown(["kind": "notice", "projectId": "p-1", "conversationId": 9])) == .conversation(9), "an orchestrator's answer")
        #expect(route(try shown(["kind": "notice", "projectId": "p-1"])) == .project("p-1", tab: .chat))
        #expect(route([:]) == .needs(), "the placeholder names nothing: all of Needs you")
        // A push that skipped the extension names what it likes; with no record, it opens all of Needs you.
        #expect(route(["need": "n-1", "kind": "notice", "projectId": "p-1", "conversationId": 9]) == .needs())
        // A record of another pairing names nothing either (#1122).
        #expect(route(try Self.recorded(["need": "n-1", "kind": "approval", "projectId": "p-1"], in: records, pairing: "another")) == .needs())
    }

    @Test func theCategoriesAreSetAtLaunchAndATapWaitsForFaceID() throws {
        let records = PushNoticeMemory()
        let surfaces = PhoneSurfaces(
            session: AppSession(), widgets: try Widgets().publisher, paired: { false }, lastHeard: { nil }, noticeRecords: records,
            pairing: { Self.pairing })
        surfaces.pushTapped(PushResponse(action: "open", userInfo: try Self.recorded(["need": "n-1", "kind": "rule", "projectId": "p-2"], in: records), reply: nil))
        #expect(surfaces.pendingRoute == .needs(project: "p-2", need: "n-1"), "the card the notification named (#1209)")
        surfaces.pushTapped(PushResponse(action: "open", userInfo: ["need": "n-1", "kind": "rule", "projectId": "p-3"], reply: nil))
        #expect(surfaces.pendingRoute == .needs(), "a notification the extension did not record opens all of Needs you")
        #expect(surfaces.notificationNotSent == nil, "Open sends nothing anyway: nothing to say")
    }

    /// A button that would answer, pressed on a notification the extension did not record, sends nothing, and Needs you
    /// says so (#1084); on a recorded one, nothing is said.
    @Test func aButtonThatDidNothingIsSaidOnNeedsYou() throws {
        let records = PushNoticeMemory()
        let surfaces = PhoneSurfaces(
            session: AppSession(), widgets: try Widgets().publisher, paired: { true }, lastHeard: { nil }, noticeRecords: records,
            pairing: { Self.pairing })
        let forged: [AnyHashable: Any] = ["aps": ["alert": "bash: npm test", "category": "pi2.approval"], "need": "n-1", "kind": "approval"]
        surfaces.pushTapped(PushResponse(action: "allowOnce", userInfo: forged, reply: nil))
        #expect(surfaces.notificationNotSent == .notChecked)
        #expect(surfaces.pendingRoute == .needs())
        surfaces.pushTapped(PushResponse(action: "reply", userInfo: forged, reply: "yes"))
        #expect(surfaces.notificationNotSent == .notChecked)
        // A tap on it says nothing: a tap never answers.
        surfaces.pushTapped(PushResponse(action: "com.apple.UNNotificationDefaultActionIdentifier", userInfo: forged, reply: nil))
        #expect(surfaces.notificationNotSent == nil)
        // A recorded notice's button: nothing to say.
        let recorded = try Self.recorded(["need": "n-1", "kind": "approval", "projectId": "p-1"], in: records)
        surfaces.pushTapped(PushResponse(action: "deny", userInfo: recorded, reply: nil))
        #expect(surfaces.notificationNotSent == nil)
        // One recorded under another pairing (#1122) is said as one with no record.
        let ended = try Self.recorded(["need": "n-1", "kind": "approval", "projectId": "p-1"], in: records, pairing: "ended")
        surfaces.pushTapped(PushResponse(action: "deny", userInfo: ended, reply: nil))
        #expect(surfaces.notificationNotSent == .notChecked)
        #expect(surfaces.pendingRoute == .needs())
        // The line sends the person to the card, to read it before answering, not to what the notification said.
        #expect(PushActions.NotSent.notChecked.words
            == "That notification could not be checked, so nothing was sent from it. Read the card here before answering it.")
        // Pi2App.init installs the app's delegate in the test host too.
        #expect(AppNotifications.shared.surfaces != nil)
        #expect(PushCategories.all.count == PushKind.allCases.count + PushKind.allCases.filter(\.hasCutCategory).count)
    }

    @Test func aNeedTheMacNoLongerListsTakesItsNotificationsAway() async throws {
        // The demo answers needs.answer as the engine does; started as a connected Mac for this test.
        let session = AppSession()
        session.start(try #require(DemoTransport.recorded()), as: .connected(.home))
        #expect(await Wait.until { session.engine.hasLoadedLibrary && !session.engine.needs.isEmpty })
        var gone: [Set<String>] = []
        var paired = true
        let surfaces = PhoneSurfaces(
            session: session, widgets: try Widgets().publisher, paired: { paired }, lastHeard: { nil }, takeAway: { gone.append($0) })
        let need = try #require(session.engine.needs.first { $0.kind == "question" })
        _ = try await session.engine.call("needs.answer", ["id": need.id, "answer": ["kind": "question", "text": "Everyone"]])
        #expect(await Wait.until { gone.contains([need.id]) })
        #expect(gone == [[need.id]], "only the need that went")

        // The pairing ends: the extension's notices go too.
        let inbox = PushInbox(folder: try Self.folder("push"))
        let ending = PhoneSurfaces(session: AppSession(), widgets: try Widgets().publisher, paired: { false }, lastHeard: { nil }, pushInbox: inbox)
        try FileManager.default.createDirectory(at: inbox.folder, withIntermediateDirectories: true)
        ending.pairingEnded()
        #expect(!FileManager.default.fileExists(atPath: inbox.folder.path))
        paired = false
        _ = surfaces
    }

    /// **The end of a pairing takes its notifications away** (3.6, #1128), whichever way it ends (every ending calls
    /// `pairingEnded`, `PhoneLink.forget`): every notification shown or waiting, the extension's records and its file.
    /// A notice the extension hands iOS just after, having read the keys before they went, names the ended pairing, and
    /// goes as pi² next comes to the foreground, with its notice in the file; what names the pairing of now, or none,
    /// stays. While a Mac is paired whose pairing does not read, nothing goes.
    @Test func theEndOfAPairingTakesItsNotificationsAway() async throws {
        let centre = StandInCentre()
        let records = PushNoticeMemory()
        let inbox = PushInbox(folder: try Self.folder("push"))
        var paired = true
        var pairing: String? = Self.pairing
        let surfaces = PhoneSurfaces(
            session: AppSession(), widgets: try Widgets().publisher, paired: { paired }, lastHeard: { nil }, pushInbox: inbox,
            noticeRecords: records, pairing: { pairing }, notifications: centre, activityControl: StandInActivities(), activitiesFile: nil)
        let shown = try Self.recorded(["need": "n-1", "kind": "approval", "projectId": "p-1"], in: records)
        centre.shown = [("n-1", shown.merging([PushUserInfo.pairing: Self.pairing]) { $1 }), ("placeholder", [:])]
        centre.waiting = 1
        let notice = PushNotice(
            id: "AAAAAAAAAAAAAAAAAAAAAA", at: 0, kind: .approval, title: "Forge needs approval", subtitle: nil, body: "bash: ls",
            whole: true, need: "n-1", projectId: "p-1", conversationId: nil)
        try inbox.keep(notice, pairing: Self.pairing)

        // The pairing of now's stay as pi² comes to the foreground.
        await surfaces.sweepEndedPairings()
        #expect(centre.shown.count == 2)

        paired = false
        pairing = nil
        surfaces.pairingEnded()
        #expect(centre.shown.isEmpty && centre.waiting == 0, "every notification shown or waiting")
        #expect(records.count == 0)
        #expect(!FileManager.default.fileExists(atPath: inbox.folder.path))

        // The extension, having read the keys before they went, hands iOS its notice after the end, and keeps it in its
        // file: both go as pi² next comes to the foreground. The placeholder, which says nothing of a Mac, stays.
        centre.shown = [("late", [PushUserInfo.need: "n-2", PushUserInfo.pairing: Self.pairing]), ("placeholder", [:])]
        try inbox.keep(notice, pairing: Self.pairing)
        surfaces.movedToForeground()
        #expect(await Wait.until { centre.shown.map(\.0) == ["placeholder"] })
        #expect(try FileManager.default.contentsOfDirectory(atPath: inbox.folder.path).isEmpty)
        surfaces.movedToBackground()

        // Paired again: the new pairing's stay, and the old one's go.
        let new = PushNoticePairing.of(pairing: "AQEBAQEBAQEBAQEBAQEBAQ", device: "dev_AwMDAwMDAwMDAwMDAwMDAw")
        paired = true
        pairing = new
        centre.shown = [("old", [PushUserInfo.pairing: Self.pairing]), ("new", [PushUserInfo.pairing: new])]
        await surfaces.sweepEndedPairings()
        #expect(centre.shown.map(\.0) == ["new"])

        // Paired, but the pairing does not read: nothing is known to have ended, and nothing goes.
        pairing = nil
        centre.shown = [("old", [PushUserInfo.pairing: Self.pairing]), ("new", [PushUserInfo.pairing: new])]
        await surfaces.sweepEndedPairings()
        #expect(centre.shown.count == 2)
    }

    /// A button whose Face ID did not open pi² in time sent nothing (#1077): Needs you says so, as the card opens.
    @Test func aButtonFaceIDDidNotOpenInTimeIsSaidOnNeedsYou() async throws {
        let records = PushNoticeMemory()
        let surfaces = PhoneSurfaces(
            session: AppSession(), widgets: try Widgets().publisher, paired: { true }, lastHeard: { nil }, noticeRecords: records,
            pairing: { Self.pairing }, answer: { _ in .faceIDTooLate })
        let recorded = try Self.recorded(["need": "n-1", "kind": "approval", "projectId": "p-1"], in: records)
        surfaces.pushTapped(PushResponse(action: "deny", userInfo: recorded, reply: nil))
        #expect(surfaces.pendingRoute == .needs(project: "p-1", need: "n-1"))
        #expect(await Wait.until { surfaces.notificationNotSent == .faceIDTooLate })
    }

    // MARK: - The Live Activity (#700)

    /// ActivityKit standing in: what runs, and every call. Each activity started gets an id of its own, as iOS gives one;
    /// its end, whoever ended it, is told as ActivityKit's state updates tell it (#1204).
    @MainActor
    final class StandInActivities: ProjectActivityControl {
        var areAllowed = true
        var refusal: ProjectActivityRefusal?
        var running: [String: ProjectActivities.State] = [:]
        var calls: [String] = []
        /// Whether each start asked iOS for a push token, in order.
        var askedForTokens: [Bool] = []
        /// Each running project's activity id.
        private(set) var ids: [String: String] = [:]
        private var changed: (@MainActor (ProjectActivityChange) -> Void)?

        func shown(projectID: String) -> ProjectActivities.State? { running[projectID] }

        var activities: [ProjectActivity] {
            running.keys.sorted().compactMap { project in ids[project].map { ProjectActivity(projectID: project, activity: $0) } }
        }

        func start(projectID: String, projectName: String, state: ProjectActivities.State, throughRelay: Bool) async throws {
            calls.append("start \(projectName)")
            askedForTokens.append(throughRelay)
            if let refusal { throw refusal }
            set(projectID, state)
        }

        func end(projectID: String) async {
            calls.append("end \(projectID)")
            set(projectID, nil)
        }

        func endAll() async {
            calls.append("endAll")
            for project in running.keys.sorted() { set(project, nil) }
            running = [:]
        }

        func reconcile(followed: [(id: String, name: String)], state: (String) -> ProjectActivities.State?, throughRelay: Bool) async -> [String: ProjectActivityRefusal] {
            calls.append("reconcile \(followed.map(\.name).joined(separator: ","))")
            for project in followed {
                if running[project.id] == nil, state(project.id) != nil { askedForTokens.append(throughRelay) }
                set(project.id, state(project.id))
            }
            return [:]
        }

        func watch(_ changed: @escaping @MainActor (ProjectActivityChange) -> Void) {
            self.changed = changed
        }

        /// The project's activity: started (with a new id) or updated, or ended and its end told.
        private func set(_ project: String, _ state: ProjectActivities.State?) {
            if let state {
                if ids[project] == nil { ids[project] = ItemID.random().text }
                running[project] = state
            } else {
                running[project] = nil
                if let id = ids.removeValue(forKey: project) { changed?(.ended(ProjectActivity(projectID: project, activity: id))) }
            }
        }

        /// iOS gives the project's running activity a push token.
        func give(_ token: String, to project: String) {
            guard let id = ids[project] else { return }
            changed?(.token(ProjectActivity(projectID: project, activity: id), apns: token))
        }

        /// The person, or iOS, ends the project's activity, outside the app.
        func endOutside(_ project: String) {
            set(project, nil)
        }
    }

    @Test func theSwitchStartsAndEndsTheProjectsActivityAndIsKept() async throws {
        let session = try await Self.replay()
        let control = StandInActivities()
        let file = try Self.folder("live").appending(path: "followed.json")
        let surfaces = PhoneSurfaces(session: session, widgets: try Widgets().publisher, paired: { true }, lastHeard: { nil }, activityControl: control, activitiesFile: file)
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        let following = surfaces.activities
        #expect(!following.isOn(project.id), "off by default")

        await following.turnOn(project)
        #expect(control.calls == ["start Demo project"])
        let started = try #require(control.running[project.id])
        let counted = ProjectActivities.State.counted(projectID: project.id, activity: session.engine.activity, needs: session.engine.needs, finished: 0, at: Date())
        #expect((started.working, started.needs, started.finished) == (counted.working, counted.needs, 0), "the project's numbers, as the Mac counts them")
        #expect(following.isOn(project.id))
        #expect(ProjectActivityFollowing(session: session, control: control, file: file, heardAt: { nil }).isOn(project.id), "kept on the phone")

        await following.turnOff(project.id)
        #expect(control.calls.last == "end \(project.id)")
        #expect(!following.isOn(project.id))
        #expect(!ProjectActivityFollowing(session: session, control: control, file: file, heardAt: { nil }).isOn(project.id))
    }

    @Test func aRefusalShowsUnderTheSwitchWhichStaysOff() async throws {
        let session = try await Self.replay()
        let control = StandInActivities()
        let surfaces = PhoneSurfaces(session: session, widgets: try Widgets().publisher, paired: { true }, lastHeard: { nil }, activityControl: control, activitiesFile: nil)
        let project = try #require(session.engine.projects.first)

        control.areAllowed = false
        await surfaces.activities.turnOn(project)
        #expect(!surfaces.activities.allowed)
        #expect(surfaces.activities.problems[project.id] == ProjectActivityRefusal.notAllowed.words)
        #expect(control.calls.isEmpty, "nothing asked of iOS while it has them off")

        control.areAllowed = true
        control.refusal = ProjectActivityRefusal(words: "iOS shows too many Live Activities already. End one, then try again.")
        await surfaces.activities.turnOn(project)
        #expect(surfaces.activities.problems[project.id] == control.refusal?.words)
        #expect(!surfaces.activities.isOn(project.id))
    }

    @Test func theForegroundReconcilesAndTheEndOfThePairingEndsThemAll() async throws {
        let session = try await Self.replay()
        let control = StandInActivities()
        let file = try Self.folder("live").appending(path: "followed.json")
        let surfaces = PhoneSurfaces(session: session, widgets: try Widgets().publisher, paired: { true }, lastHeard: { nil }, activityControl: control, activitiesFile: file)
        let project = try #require(session.engine.projects.first { $0.name == "Demo project 2" })
        await surfaces.activities.turnOn(project)
        control.calls = []
        // iOS ended it meanwhile (eight hours): coming to the foreground brings it back in line.
        control.running = [:]
        surfaces.movedToForeground()
        #expect(await Wait.until { control.calls.contains("reconcile Demo project 2") })
        #expect(control.running[project.id] != nil)
        surfaces.movedToBackground()

        surfaces.pairingEnded()
        #expect(await Wait.until { control.calls.last == "endAll" })
        #expect(surfaces.activities.followed.isEmpty)
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    // MARK: - The Live Activity's tokens and `pushes.follow` (#1204)

    /// The paired Mac's half of `pushes.follow` standing in: what it follows, kept as `engine/src/pushes.ts` keeps it (one
    /// activity a project, a new one replacing the one before), and each request, in order.
    @MainActor
    final class FollowingMac {
        var follows: [ProjectActivity] = []
        var requests: [String] = []
        /// A refusal of every `pushes.follow` that turns one on, in the engine's words.
        var refusal: String?

        func call(_ method: String, _ params: [String: Any]) async throws -> PiModels.JSONValue {
            switch method {
            case "pushes.set" where params.isEmpty:
                requests.append("read")
            case "pushes.follow":
                let project = params["projectId"] as? String ?? "", activity = params["activity"] as? String ?? "", on = params["on"] as? Bool
                #expect(Set(params.keys) == ["projectId", "activity", "on"] && on != nil, "exactly the three members: \(params)")
                requests.append("\(on == true ? "follow" : "unfollow") \(project) \(activity)")
                if on == true, let refusal { throw EngineError(message: refusal) }
                follows.removeAll { $0.activity == activity || (on == true && $0.projectID == project) }
                if on == true { follows.append(ProjectActivity(projectID: project, activity: activity)) }
            default:
                throw EngineError(message: "Not a request this stand-in takes: \(method).")
            }
            return .object(["follows": .array(follows.map { .object(["projectId": .string($0.projectID), "activity": .string($0.activity)]) })])
        }
    }

    static func following(_ session: AppSession, _ control: StandInActivities, _ mac: FollowingMac, _ tokens: LiveActivityTokens) -> ProjectActivityFollowing {
        ProjectActivityFollowing(session: session, control: control, file: nil, heardAt: { Date() }, tokens: tokens, call: { try await mac.call($0, $1) })
    }

    @Test func eachActivitysTokenGoesTowardsTheRelayAndItsEndIsDropped() async throws {
        // Paired, the Mac out of reach: the tokens wait for the relay; the Mac is told nothing until it is reached.
        let session = try await Self.replay(as: .outOfReach(lastSeen: nil))
        let control = StandInActivities(), mac = FollowingMac(), tokens = LiveActivityTokens()
        let following = Self.following(session, control, mac, tokens)
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })

        await following.turnOn(project)
        #expect(control.askedForTokens == [true], "iOS is asked for the activity's push token")
        let first = try #require(control.ids[project.id].flatMap(ItemID.init))
        control.give(ConnectionTests.activityToken, to: project.id)
        #expect(tokens.tokens == [first: ConnectionTests.activityToken])
        control.give(ConnectionTests.newActivityToken, to: project.id)
        #expect(tokens.tokens == [first: ConnectionTests.newActivityToken], "a new token in its place")

        // The person dismisses it from the Lock Screen: its token is dropped at the relay.
        control.endOutside(project.id)
        #expect(tokens.tokens.isEmpty && tokens.ended == [first])
        control.give(ConnectionTests.activityToken, to: project.id)
        #expect(tokens.tokens.isEmpty, "nothing of an activity that ended")

        // Started again by the app, then ended by the switch: the same.
        await following.reconcile()
        let second = try #require(control.ids[project.id].flatMap(ItemID.init))
        #expect(second != first && control.askedForTokens == [true, true])
        control.give(ConnectionTests.otherActivityToken, to: project.id)
        #expect(tokens.tokens == [second: ConnectionTests.otherActivityToken])
        await following.turnOff(project.id)
        #expect(tokens.tokens.isEmpty && tokens.ended == [first, second])
        try await Task.sleep(for: .milliseconds(300))
        #expect(mac.requests.isEmpty, "the Mac out of reach is told nothing")

        // The pairing ends: nothing is dropped, the relay forgetting them with the phone.
        await following.turnOn(project)
        control.give(ConnectionTests.activityToken, to: project.id)
        #expect(!tokens.tokens.isEmpty)
        await following.endAll()
        #expect(tokens.tokens.isEmpty && tokens.ended.isEmpty)
    }

    /// Whether the launch knows if a Mac is paired, as `PhoneLink.pairingKnown` says it, for a test to change.
    @MainActor
    @Observable
    final class Known {
        var value: Bool
        init(_ value: Bool) { self.value = value }
    }

    @Test func noTokenGoesTowardsTheRelayWhileNoMacIsPaired() async throws {
        // An activity of an earlier launch gives its token before the pairing is read (a launch before the first unlock,
        // #1246: the session says `.connecting`, the pairing not known): kept, and handed on only once a Mac is known to be
        // paired (#1188, from #1252's read).
        let session = try await Self.replay(as: .connecting)
        let control = StandInActivities(), mac = FollowingMac(), tokens = LiveActivityTokens(), known = Known(false)
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        try await control.start(projectID: project.id, projectName: project.name, state: ProjectActivities.State(working: 1, needs: 0, finished: 0, at: Date()), throughRelay: true)
        let following = ProjectActivityFollowing(
            session: session, control: control, file: nil, heardAt: { Date() }, pairingKnown: { known.value }, tokens: tokens, call: { try await mac.call($0, $1) })
        let id = try #require(control.ids[project.id].flatMap(ItemID.init))
        control.give(ConnectionTests.activityToken, to: project.id)
        try await Task.sleep(for: .milliseconds(300))
        #expect(tokens.tokens.isEmpty, "not while it is not known whether a Mac is paired")
        session.connection = .outOfReach(lastSeen: nil)
        known.value = true
        #expect(await Wait.until { tokens.tokens == [id: ConnectionTests.activityToken] }, "handed on once one is known to be")
        _ = following
    }

    @Test func tokensGatheredBeforeALaunchFindsNoPairingAreForgotten() async throws {
        // A launch before the first unlock gathers an activity's token; the pairing then reads as none (#1188, from #1252's
        // read): what was gathered is forgotten, so a pairing made later in the same process is not given it.
        let session = try await Self.replay(as: .connecting)
        let control = StandInActivities(), mac = FollowingMac(), tokens = LiveActivityTokens(), known = Known(false)
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        try await control.start(projectID: project.id, projectName: project.name, state: ProjectActivities.State(working: 1, needs: 0, finished: 0, at: Date()), throughRelay: true)
        let following = ProjectActivityFollowing(
            session: session, control: control, file: nil, heardAt: { Date() }, pairingKnown: { known.value }, tokens: tokens, call: { try await mac.call($0, $1) })
        control.give(ConnectionTests.activityToken, to: project.id)
        known.value = true
        session.connection = .notPaired
        try await Task.sleep(for: .milliseconds(300))
        #expect(tokens.tokens.isEmpty)
        // A pairing made now: nothing gathered before it is given.
        session.connection = .outOfReach(lastSeen: nil)
        try await Task.sleep(for: .milliseconds(300))
        #expect(tokens.tokens.isEmpty, "the token of the launch that found no pairing is not handed on")
        // A token iOS gives from now on is.
        let id = try #require(control.ids[project.id].flatMap(ItemID.init))
        control.give(ConnectionTests.newActivityToken, to: project.id)
        #expect(await Wait.until { tokens.tokens == [id: ConnectionTests.newActivityToken] })
        _ = following
    }

    @Test func theMacsListIsMatchedByTheActivityAloneAndReadSoFarOnly() async throws {
        // A Mac that names an activity running here under another project (#1188, from #1248's read): not unfollowed, and
        // its token not dropped; followed again under its own project, which takes the wrong one's place at the Mac.
        let session = try await Self.replay()
        let control = StandInActivities(), mac = FollowingMac(), tokens = LiveActivityTokens()
        let following = Self.following(session, control, mac, tokens)
        let projects = session.engine.projects.filter { $0.archivedAt == nil && $0.deletedAt == nil }
        let project = projects[0], other = projects[1]
        #expect(await Wait.until { mac.requests == ["read"] })
        await following.turnOn(project)
        let id = try #require(control.ids[project.id])
        let running = ProjectActivity(projectID: project.id, activity: id)
        #expect(await Wait.until { mac.follows == [running] })
        control.give(ConnectionTests.activityToken, to: project.id)

        mac.follows = [ProjectActivity(projectID: other.id, activity: id), ProjectActivity(projectID: project.id, activity: id)]
        session.start(try #require(ReplayTransport.recording()), as: .connected(.home))
        #expect(await Wait.until { mac.requests.filter { $0 == "read" }.count == 2 })
        try await Task.sleep(for: .milliseconds(300))
        #expect(!mac.requests.contains { $0.hasPrefix("unfollow") }, "\(mac.requests)")
        let item = try #require(ItemID(id))
        #expect(tokens.ended.isEmpty && tokens.tokens[item] == ConnectionTests.activityToken, "its token stays at the relay")

        mac.follows = [ProjectActivity(projectID: other.id, activity: id)]
        session.start(try #require(ReplayTransport.recording()), as: .connected(.home))
        #expect(await Wait.until { mac.follows == [running] }, "followed again under its own project: \(mac.requests)")
        #expect(!mac.requests.contains { $0.hasPrefix("unfollow") } && tokens.ended.isEmpty)

        // A list longer than a phone may follow: read only as far as that, so that it costs no more requests and pushes
        // no real ended activity out of those kept for the relay to drop.
        let real = ItemID.random()
        tokens.drop(real.text)
        mac.follows = [running] + (0..<20).map { _ in ProjectActivity(projectID: other.id, activity: ItemID.random().text) }
        let before = mac.requests.count
        session.start(try #require(ReplayTransport.recording()), as: .connected(.home))
        #expect(await Wait.until { mac.requests.count >= before + ProjectActivityFollowing.followsRead }, "\(mac.requests.dropFirst(before))")
        try await Task.sleep(for: .milliseconds(500))
        let unfollowed = mac.requests.dropFirst(before).filter { $0.hasPrefix("unfollow") }
        #expect(unfollowed.count == ProjectActivityFollowing.followsRead - 1, "\(unfollowed.count) unfollowed")
        #expect(tokens.ended.first == real && tokens.ended.count == ProjectActivityFollowing.followsRead, "the real one is still kept to drop")
    }

    @Test func theDemoAsksForNoTokenAndTellsTheRelayAndTheMacNothing() async throws {
        let session = try await Self.replay(as: .demo)
        let control = StandInActivities(), mac = FollowingMac(), tokens = LiveActivityTokens()
        let following = Self.following(session, control, mac, tokens)
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        await following.turnOn(project)
        #expect(control.askedForTokens == [false], "no push token asked of iOS")
        // Were iOS to give one anyway, it would go nowhere.
        control.give(ConnectionTests.activityToken, to: project.id)
        await following.turnOff(project.id)
        try await Task.sleep(for: .milliseconds(300))
        #expect(tokens.tokens.isEmpty && tokens.ended.isEmpty)
        #expect(mac.requests.isEmpty)
    }

    @Test func aPairingWithTheRelayOffAsksForNoActivityToken() async throws {
        // A pairing made with the Mac's relay switch off has no relay to give a Live Activity's push token to (#1254, from
        // #1257's read): iOS is not asked for one, when the switch starts an activity nor when the foreground starts one
        // again.
        let session = try await Self.replay()
        session.pairedWithoutRelay = true
        let control = StandInActivities(), mac = FollowingMac(), tokens = LiveActivityTokens()
        let following = Self.following(session, control, mac, tokens)
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        await following.turnOn(project)
        #expect(control.askedForTokens == [false], "no push token asked of iOS")
        control.endOutside(project.id)
        await following.reconcile()
        #expect(control.askedForTokens == [false, false], "nor for the one started again")
        // The same Mac paired with the relay on asks again.
        session.pairedWithoutRelay = false
        await following.turnOff(project.id)
        await following.turnOn(project)
        #expect(control.askedForTokens == [false, false, true])
    }

    @Test func theMacIsToldAsEachStartsAndEndsAndAtEachNewSession() async throws {
        let session = try await Self.replay()
        let control = StandInActivities(), mac = FollowingMac(), tokens = LiveActivityTokens()
        let following = Self.following(session, control, mac, tokens)
        let projects = session.engine.projects.filter { $0.archivedAt == nil && $0.deletedAt == nil }
        #expect(projects.count >= 2)
        let project = projects[0], other = projects[1]
        // A launch's first session reads the Mac's list.
        #expect(await Wait.until { mac.requests == ["read"] })

        await following.turnOn(project)
        let id = try #require(control.ids[project.id])
        #expect(await Wait.until { mac.follows == [ProjectActivity(projectID: project.id, activity: id)] }, "\(mac.requests)")
        #expect(mac.requests.last == "follow \(project.id) \(id)")
        await following.turnOff(project.id)
        #expect(await Wait.until { mac.follows.isEmpty }, "\(mac.requests)")
        #expect(mac.requests.last == "unfollow \(project.id) \(id)")

        // iOS ends one: the Mac is told.
        await following.turnOn(other)
        let otherID = try #require(control.ids[other.id])
        #expect(await Wait.until { mac.follows == [ProjectActivity(projectID: other.id, activity: otherID)] })
        control.endOutside(other.id)
        #expect(await Wait.until { mac.follows.isEmpty }, "\(mac.requests)")

        // The Mac's list and the phone's apart (an activity of an earlier launch it still follows, and one running here it
        // does not): a new session brings them in line, and the stale one's token is dropped at the relay too.
        await following.turnOn(other)
        let running = ProjectActivity(projectID: other.id, activity: try #require(control.ids[other.id]))
        #expect(await Wait.until { mac.follows == [running] })
        let stale = ProjectActivity(projectID: project.id, activity: ItemID.random().text)
        mac.follows = [stale]
        let reads = mac.requests.filter { $0 == "read" }.count
        // A session resumed on the same transport is the same session at the Mac, which keeps its follows: not read again.
        session.connection = .connecting
        session.connection = .connected(.home)
        try await Task.sleep(for: .milliseconds(300))
        #expect(mac.requests.filter { $0 == "read" }.count == reads)
        session.start(try #require(ReplayTransport.recording()), as: .connected(.home))
        #expect(await Wait.until { mac.follows == [running] }, "\(mac.requests)")
        #expect(mac.requests.suffix(3) == ["read", "unfollow \(project.id) \(stale.activity)", "follow \(other.id) \(running.activity)"])
        #expect(tokens.ended.last == ItemID(stale.activity), "dropped at the relay, as each the Mac was told to follow no more")

        // The Mac's refusal shows under the project's switch.
        mac.refusal = "A phone follows at most 5 projects in Live Activities. Turn one off first."
        await following.turnOn(project)
        #expect(await Wait.until { following.problems[project.id] == mac.refusal })
        #expect(following.isOn(project.id), "the activity runs on the phone all the same")
    }

    @Test func theMacIsToldNothingUnlessConnectedToIt() async throws {
        // Out of reach (as while Unpair tells the relay, the session ended): nothing; told once reached.
        let session = try await Self.replay(as: .outOfReach(lastSeen: nil))
        let control = StandInActivities(), mac = FollowingMac(), tokens = LiveActivityTokens()
        let following = Self.following(session, control, mac, tokens)
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        await following.turnOn(project)
        try await Task.sleep(for: .milliseconds(300))
        #expect(mac.requests.isEmpty)
        session.connection = .connected(.home)
        let id = try #require(control.ids[project.id])
        #expect(await Wait.until { mac.follows == [ProjectActivity(projectID: project.id, activity: id)] }, "\(mac.requests)")

        // Revoked: nothing more, an activity's end included.
        let told = mac.requests.count
        session.connection = .notPaired
        control.endOutside(project.id)
        try await Task.sleep(for: .milliseconds(300))
        #expect(mac.requests.count == told)
    }

    @Test func aLiveActivitysTapOpensTheProjectsHubOnNow() {
        #expect(PhoneSurfaces.route(for: ProjectActivityLink(projectID: "p-1").url) == .project("p-1", tab: .now))
    }

    @Test func theSwitchsWordsAreTheContracts() {
        #expect(ProjectLiveActivitySection.line.contains("can read these three numbers; never the project’s name"))
        #expect(ProjectActivityRefusal.notAllowed.words == "Live Activities are off for pi². Turn them on in Settings › pi² › Live Activities.")
    }

    /// The switch follows a project wherever its numbers are: a paired Mac's, which may be out of reach, and the demo's
    /// own (#1210). With no Mac paired and no demo there is nothing for it to follow.
    @Test func theSwitchCanBeTurnedInTheDemoToo() {
        #expect(ProjectLiveActivitySection.available(allowed: true, connection: .connected(.home)))
        #expect(ProjectLiveActivitySection.available(allowed: true, connection: .outOfReach(lastSeen: nil)))
        #expect(ProjectLiveActivitySection.available(allowed: true, connection: .connecting))
        #expect(ProjectLiveActivitySection.available(allowed: true, connection: .demo), "the demo's own numbers are there to follow")
        #expect(!ProjectLiveActivitySection.available(allowed: true, connection: .notPaired), "nothing to follow")
        #expect(!ProjectLiveActivitySection.available(allowed: false, connection: .demo), "iOS has pi²'s Live Activities off")
    }

    /// Launched with no Mac paired and no demo, the widgets' file goes: a demo's numbers, or a pairing that ended while
    /// pi² was not running, would otherwise be drawn for up to the seven days a snapshot is kept (#1210). Launched with a
    /// Mac paired, the Mac's last numbers stay until it is reached.
    @Test func aLaunchWithNothingPairedTakesWhatADemoLeftOutOfTheWidgets() throws {
        func snapshot(_ macName: String) -> WidgetsSnapshot {
            WidgetsSnapshot(needs: [], activity: [], projects: [], agents: [], usage: nil, limits: nil, heardAt: Date(), macName: macName)
        }
        func folder(_ name: String) throws -> WidgetsFile { WidgetsFile(folder: try Self.folder(name)) }

        let demo = try folder("widgets-demo-left")
        try demo.write(snapshot(DemoTransport.macName))
        #expect(demo.read()?.macName == DemoTransport.macName)
        let none = AppSession()
        let surfaces = PhoneSurfaces(session: none, widgets: WidgetsPublisher(file: demo, reload: {}), paired: { false }, lastHeard: { nil })
        #expect(surfaces.session.connection == .notPaired)
        #expect(demo.read() == nil, "the demo's numbers go")

        let mac = try folder("widgets-mac-kept")
        try mac.write(snapshot("Recorded Mac"))
        let paired = AppSession(connection: .connecting)
        let other = PhoneSurfaces(session: paired, widgets: WidgetsPublisher(file: mac, reload: {}), paired: { true }, lastHeard: { nil })
        #expect(other.session.connection == .connecting)
        #expect(mac.read()?.macName == "Recorded Mac", "the Mac's last numbers stay until it is reached")
    }

    // MARK: - The Outbox (#692)

    @Test func theOutboxIsARouteAndItsLineShowsWhileSomethingWaits() throws {
        #expect(RouteView.view(for: .outbox) is OutboxView)
        #expect(DebugLaunch.route("outbox", projects: []) == .outbox)

        let store = PhoneStore(folder: StoreFolder(try Self.folder("store")))
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store)
        #expect(!RootView.outboxShows(outbox.items))
        let item = try outbox.add("submit", ["id": 9, "text": "Written on the train"])
        #expect(RootView.outboxShows(outbox.items))
        outbox.receipt(for: item.id, taken: false, why: "No such conversation.")
        #expect(RootView.outboxShows(outbox.items), "not sent, saying why")
        try outbox.remove(item.id)
        #expect(!RootView.outboxShows(outbox.items))
        #expect(RootView.outboxShows(outbox.items, sharesNotSent: 1), "a share that did not go shows the line too (#1209)")
        #expect(!RootView.outboxShows([], sharesNotSent: 0))
    }

    /// The Outbox's line under the projects list and its screen's cards, drawn with `ImageRenderer` into
    /// `app/build/shots/901/` when that folder exists.
    @Test func theOutboxDraws() throws {
        let store = PhoneStore(folder: StoreFolder(try Self.folder("store")))
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store)
        _ = try outbox.add("submit", ["id": 9, "text": "Can you look at the failing check before the release?"])
        let refused = try outbox.add("abort", ["id": 17])
        outbox.receipt(for: refused.id, taken: false, why: "That run had already finished.")
        let shots = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../../app/build/shots/901")
        for scheme in [ColorScheme.light, .dark] {
            let view = VStack(alignment: .leading, spacing: 14) {
                OutboxLine(outbox: outbox)
                ForEach(outbox.items) { item in OutboxCard(item: item, problem: .constant(nil), outbox: outbox) }
            }
            .padding(20)
            .frame(width: 402)
            .background(Color(uiColor: .systemBackground))
            .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 3
            let image = try #require(renderer.uiImage)
            #expect(image.size.height > 100)
            if FileManager.default.fileExists(atPath: shots.path) {
                try #require(image.pngData()).write(to: shots.appending(path: "outbox-\(scheme == .dark ? "dark" : "light").png"))
            }
        }
    }

    @Test func aTapWaitsAsTheRouteToOpen() async throws {
        let session = AppSession()
        let surfaces = PhoneSurfaces(session: session, widgets: try Widgets().publisher, paired: { false }, lastHeard: { nil })
        #expect(!surfaces.open(try #require(URL(string: "pi2://pair?x=1"))))
        #expect(surfaces.pendingRoute == nil)
        #expect(surfaces.open(WidgetsLink.usage.url))
        #expect(surfaces.pendingRoute == .usage)
    }
}
