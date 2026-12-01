
import Foundation
import UIKit
import UserNotifications

/// pi²'s notifications as the app takes them (docs/iphone-app.md, "Pushes"; docs/iphone.md section 7): the categories
/// set at launch, the notification centre's delegate, whose tap opens the card's screen once Face ID has opened the
/// session, and a background push that takes a notification away (`Pi2AppDelegate`).
///
/// Nothing here asks iOS for anything the person must allow: setting the categories and the delegate raises no prompt.
/// Registering for remote notifications needs Push Notifications on the app's App ID (#682), and is not done here.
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

/// The app delegate, for what SwiftUI's scene has no hook for: a background push (`remote-notification` in the app's
/// `UIBackgroundModes`), which iOS hands to the app, not to the service extension.
@MainActor
final class Pi2AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        // A `pushGone`, opened and verified, takes its need's notifications away; anything else changes nothing.
        await PushRemoval.handle(userInfo) ? .newData : .noData
    }
}
