
import Foundation
import Observation
import os
import UIKit
import UserNotifications

/// pi²'s notifications as the app takes them (docs/iphone-app.md, "Pushes"; docs/iphone.md section 7): the categories
/// set at launch, the notification centre's delegate, whose tap opens the card's screen once Face ID has opened the
/// session, and a background push that takes a notification away (`Pi2AppDelegate`).
///
/// Installing the categories and delegate raises no prompt. The paired app's APNs registration and its one-time
/// permission request are separate (`RemoteNotificationRegistration`).
@MainActor
final class AppNotifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = AppNotifications()

    /// Where a tap goes: the app's `PhoneSurfaces`, set at launch.
    weak var surfaces: PhoneSurfaces?

    /// Sets section 7's categories and makes this the centre's delegate: at launch, and again when the demo, which
    /// installs its own, is left.
    func install(on center: UNUserNotificationCenter = .current()) {
        PushCategories.register(on: center)
        center.delegate = self
    }

    // MARK: - UNUserNotificationCenterDelegate

    /// Shown while pi² is open too: the person may be on another screen than the card's. But a push only if the service
    /// extension verified it and recorded it (#1084): one that skipped the extension, or that it could not verify, is not
    /// presented while pi² is in front. iOS shows those while pi² is in the background, which no app can prevent.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let request = notification.request
        let presented = await Self.presents(
            request.content.userInfo, fromPush: request.trigger is UNPushNotificationTrigger, records: PushNoticeKeychain.shared,
            pairing: { await MainActor.run { self.surfaces?.noticePairing } })
        return presented ? [.banner, .list, .sound] : []
    }

    /// Whether a notification is presented while pi² is in front: the app's own local ones always, a push only with a
    /// record the extension kept of it, under the pairing of now, that agrees with it. The pairing of now is a Keychain
    /// read, asked for only once the push has a token of the record's shape (#1128): a push with none, the placeholder
    /// or one that skipped the extension, reads nothing, and is not presented either way.
    nonisolated(nonsending) static func presents(
        _ userInfo: [AnyHashable: Any], fromPush: Bool, records: (any PushNoticeRecords)?, pairing: () async -> String?,
        now: Date = Date()
    ) async -> Bool {
        guard fromPush else { return true }
        let shown = PushResponse(action: UNNotificationDefaultActionIdentifier, userInfo: userInfo, reply: nil)
        guard records != nil, let token = shown.notice, PushNoticeToken.isWellFormed(token) else { return false }
        return PushNoticeCheck.record(for: shown, in: records, pairing: await pairing(), now: now) != nil
    }

    /// A tap or a button opens pi² on the card it came from; doing what a button chose is P22's (#691).
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        // A local share reminder just brings pi² forward, where the usual share pickup runs.
        let request = response.notification.request
        if request.identifier == ShareReminder.identifier, request.trigger == nil { return }
        let tapped = PushResponse(response)
        await MainActor.run {
            surfaces?.pushTapped(tapped)
        }
    }
}

extension PushResponse {
    /// The screen a notification opens (section 7), from the record the extension kept of it (`PushNoticeCheck`): an
    /// orchestrator's answer opens its conversation; a card, its project's Needs you. With no record (the placeholder,
    /// *pi²: Something needs you*, or a push that skipped the extension, whose `userInfo` may name anything), all of
    /// Needs you, where every real card is.
    func route(_ record: PushNoticeRecord?) -> Route {
        guard let record else { return .needs() }
        if record.kind == PushKind.notice.rawValue {
            if let conversation = record.conversationId, conversation > 0 { return .conversation(conversation) }
            if let project = record.projectId, !project.isEmpty { return .project(project, tab: .chat) }
            return .home
        }
        return .needs(project: record.projectId.flatMap { $0.isEmpty ? nil : $0 })
    }
}

/// The paired app's APNs registration. The opaque device token is read and observed as `deviceToken` on the main
/// actor (e.g. with `withObservationTracking`). It lives in process memory only and is never logged or backed up.
///
/// A registration iOS answers with a failure lets go the token it gave before, and is made again at the next return to
/// the foreground, once for each (#1254): a passing failure costs pushes until the person next opens pi², not until the
/// process ends.
@MainActor
@Observable
final class RemoteNotificationRegistration {
    static let shared = RemoteNotificationRegistration()

    private(set) var deviceToken: Data?
    private(set) var askingPermission = false
    @ObservationIgnored private weak var link: PhoneLink?
    @ObservationIgnored private var didLaunch = false
    @ObservationIgnored private var registered = false
    @ObservationIgnored private var askAfterPairing = true
    @ObservationIgnored private var permission: Task<Void, Never>?
    @ObservationIgnored private var pairingGeneration = 0
    /// iOS answered the registration with a failure: it is made again at the next return to the foreground.
    @ObservationIgnored private var registerAgain = false
    @ObservationIgnored private let register: () -> Void
    @ObservationIgnored private let unregister: () -> Void
    @ObservationIgnored private let needsPermission: () async -> Bool
    @ObservationIgnored private let requestPermission: () async throws -> Void
    @ObservationIgnored private let log = Logger(subsystem: "dev.pi2.ios", category: "push-registration")

    init(
        register: @escaping @MainActor () -> Void = { UIApplication.shared.registerForRemoteNotifications() },
        unregister: @escaping @MainActor () -> Void = { UIApplication.shared.unregisterForRemoteNotifications() },
        needsPermission: @escaping @MainActor () async -> Bool = {
            #if DEBUG && targetEnvironment(simulator)
            // `test-copy pair` can answer Face ID, but cannot tap the system notification prompt.
            if PairingDebugLaunch.payload != nil { return false }
            #endif
            return await UNUserNotificationCenter.current().notificationSettings().authorizationStatus == .notDetermined
        },
        requestPermission: @escaping @MainActor () async throws -> Void = {
            _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        },
        center: NotificationCenter = .default
    ) {
        self.register = register
        self.unregister = unregister
        self.needsPermission = needsPermission
        self.requestPermission = requestPermission
        // Kept by the centre for the life of the process, as the one shared registration is; a test's own centre goes with it.
        _ = center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.cameToForeground() }
        }
    }

    /// pi² came to the foreground: a registration iOS refused is made again, once.
    private func cameToForeground() {
        guard registerAgain, registered, isPaired else { return }
        registerAgain = false
        log.notice("Registering for remote notifications again after a failure.")
        register()
    }

    /// Called after Launch has chosen a real pairing or a non-paired mode. A restored pairing registers again without
    /// prompting; it isn't a new pairing, even if iOS has not yet asked for permission.
    func followPairing(_ link: PhoneLink) {
        self.link = link
        askAfterPairing = !isPaired
        registerIfPaired()
    }

    private var isPaired: Bool {
        guard let link else { return false }
        return link.paired && link.session.connection != .demo
    }

    func applicationDidLaunch() {
        didLaunch = true
        registerIfPaired()
    }

    private func registerIfPaired() {
        guard didLaunch, isPaired, !registered else { return }
        // APNs registration is independent of permission to display alerts.
        registered = true
        register()
    }

    /// PhoneLink opens Face ID as soon as the pairing finishes. Ask for notifications first (docs/iphone.md 3.3,
    /// step 9), sharing any request still in flight if the session is interrupted and reopened.
    func beforeOpeningFaceID() async -> Bool {
        guard isPaired else { return false }
        registerIfPaired()
        let generation = pairingGeneration
        if askAfterPairing {
            askAfterPairing = false
            permission = Task { [weak self] in await self?.askPermission(generation: generation) }
        }
        await permission?.value
        return pairingGeneration == generation && isPaired
    }

    private func askPermission(generation: Int) async {
        guard isPaired, await needsPermission(), pairingGeneration == generation, isPaired else { return }
        askingPermission = true
        do {
            try await requestPermission()
        } catch {
            log.error("Could not ask iOS for notification permission (code \((error as NSError).code)).")
        }
        guard pairingGeneration == generation else { return }
        askingPermission = false
    }

    func pairingEnded() {
        pairingGeneration += 1
        permission?.cancel()
        permission = nil
        askAfterPairing = true
        askingPermission = false
        registered = false
        registerAgain = false
        unregister()
        if deviceToken != nil { deviceToken = nil }
    }

    func didRegister(deviceToken: Data) {
        // An in-flight registration may still call back after unpairing.
        guard registered, isPaired, self.deviceToken != deviceToken else { return }
        self.deviceToken = deviceToken
    }

    /// iOS could not register: a token it gave before is let go, as no longer known to reach this phone, and the relay is
    /// told to drop the one it holds (`dropToken`, which the connection sends for a token taken away while paired, #1254).
    func didFailToRegister(_ error: any Error) {
        guard registered, isPaired else { return }
        log.error("Could not register for remote notifications (code \((error as NSError).code)).")
        if deviceToken != nil { deviceToken = nil }
        registerAgain = true
    }
}

/// Keeps the two system prompts from competing on a new pairing, without changing how Face ID authenticates or
/// how each of its checks signs. Only opening the session waits, not a check for a connection's signature.
@MainActor
final class PairingNotificationFaceID: FaceIDGate {
    private let faceID: any FaceIDGate
    private let notifications: RemoteNotificationRegistration
    var isOpening: () -> Bool = { true }
    private var openingAttempt = 0

    init(notifications: RemoteNotificationRegistration, faceID: any FaceIDGate = LocalFaceID()) {
        self.notifications = notifications
        self.faceID = faceID
    }

    func availability() -> Result<Data?, SessionFailure> { faceID.availability() }

    func check(reason: String) async -> FaceIDOutcome {
        if reason == PresenceSession.openReason {
            openingAttempt += 1
            let attempt = openingAttempt
            // Locking or reopening pi² while the request waits must not start a superseded Face ID check.
            guard await notifications.beforeOpeningFaceID(), isOpening(), attempt == openingAttempt else { return .cancelled }
        }
        return await faceID.check(reason: reason)
    }
}

/// The app delegate, for APNs registration and for a background push (`remote-notification` in `UIBackgroundModes`),
/// which iOS hands to the app, not to the service extension.
@MainActor
final class Pi2AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        RemoteNotificationRegistration.shared.applicationDidLaunch()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        RemoteNotificationRegistration.shared.didRegister(deviceToken: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        RemoteNotificationRegistration.shared.didFailToRegister(error)
    }

    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        // A `pushGone`, opened and verified, takes its need's notifications away; anything else changes nothing.
        await PushRemoval.handle(userInfo) ? .newData : .noData
    }
}
