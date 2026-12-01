import os
import UserNotifications

/// pi²'s notification service extension (docs/iphone.md section 7): every push with `mutable-content` passes through
/// here before iOS shows it. It opens `sealed` with the phone's record key and checks the Mac's signature, and always
/// replaces the title and the body: with what was inside the seal, under its kind's category (its buttons) and its
/// project's thread, or with *pi²: Something needs you* when the push has no seal or it does not open or verify. It keeps
/// what it showed in its own small file, for the app to merge into its store when the phone is unlocked, and records
/// what it verified under a token of its own in the Keychain group only it and the app share (`PushNoticeRecords`): a
/// notification's button answers only through that record, never through what a push wrote (#1084).
///
/// The work is in `iphone/Sources/Push/`, which the app builds too and the unit tests reach: this file only hands
/// the push to `PushDelivery` and its answer to iOS.
final class NotificationService: UNNotificationServiceExtension {
    private static let log = Logger(subsystem: "dev.pi2.ios.notifications", category: "service")

    private var handler: ((UNNotificationContent) -> Void)?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        handler = contentHandler
        PushCategories.register()
        // The notice is kept for the app in the extension's own file inside `deliver`, before the keys are read again,
        // so that one kept as the pairing ends is taken by the end's wipe or forgotten here (#1128).
        let (content, outcome) = PushDelivery.deliver(
            request.content.userInfo, opener: PushOpeners.standard, keys: { try PushKeychain().keys() }, seen: PushSeen.shared,
            records: PushNoticeKeychain.shared, inbox: PushInbox.shared,
            notKept: { Self.log.error("pi² notification service: the notice was shown but not kept for the app") })
        // The outcome in fixed words, never the text (docs/remotekit.md, "Errors").
        Self.log.notice("pi² notification service: \(outcome.logLine, privacy: .public)")
        hand(content)
    }

    override func serviceExtensionTimeWillExpire() {
        // Never the push's own alert: if time ran out first, the placeholder (section 7).
        hand(PushDelivery.placeholder())
    }

    private func hand(_ content: UNNotificationContent) {
        guard let handler else { return }
        self.handler = nil
        handler(content)
    }
}
