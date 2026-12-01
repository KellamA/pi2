import Foundation
import UserNotifications

/// Taking a notification away once its card is answered or withdrawn (docs/iphone.md section 7): the Mac sends a
/// background push, `pushGone` sealed inside and the needs gone named in it, which iOS hands to the app, not to the service extension (it has no
/// alert), best effort, since Apple may hold or drop these. The app also takes one away itself when it learns, from the
/// engine, that a need is gone, and when the person answers it.
enum PushRemoval {
    /// For the app's `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`: opens and verifies the
    /// background push and takes away the notifications of the needs it names. Returns whether it named any; a push
    /// that does not open, or is not a `pushGone`, takes nothing away.
    @discardableResult @MainActor
    static func handle(
        _ userInfo: [AnyHashable: Any], opener: (any PushOpening)? = PushOpeners.standard,
        keys: () throws -> PushKeys? = { try PushKeychain().keys() }, seen: PushSeen? = PushSeen.shared, center: UNUserNotificationCenter = .current(),
        now: Date = Date()
    ) async -> Bool {
        guard case let .gone(needs)? = try? PushDelivery.item(userInfo, opener: opener, keys: keys, seen: seen, now: now) else { return false }
        await takeAway(needs: Set(needs), center: center)
        return true
    }

    /// Takes away every notification shown or waiting for these needs, and forgets what the extension recorded of them
    /// (`PushNoticeRecords`), so that nothing answers them from a notification any more.
    @MainActor static func takeAway(
        needs: Set<String>, center: UNUserNotificationCenter = .current(), records: (any PushNoticeRecords)? = PushNoticeKeychain.shared
    ) async {
        records?.forget(needs: needs)
        let shown = await center.deliveredNotifications().map { ($0.request.identifier, $0.request.content.userInfo) }
        let waiting = await center.pendingNotificationRequests().map { ($0.identifier, $0.content.userInfo) }
        center.removeDeliveredNotifications(withIdentifiers: identifiers(of: needs, in: shown))
        center.removePendingNotificationRequests(withIdentifiers: identifiers(of: needs, in: waiting))
    }

    /// The identifiers of the notifications, of those given, that are about one of `needs`.
    static func identifiers(of needs: Set<String>, in notifications: [(String, [AnyHashable: Any])]) -> [String] {
        notifications.compactMap { identifier, info in
            guard let need = info[PushUserInfo.need] as? String, needs.contains(need) else { return nil }
            return identifier
        }
    }

    // MARK: - The end of a pairing (#1128)

    /// The pairing ended (unpaired, revoked, the keys gone; docs/iphone.md 3.6): every notification pi² has delivered
    /// or has waiting goes, whenever it came, the app running or not. Each is the ended pairing's, or the placeholder,
    /// which says nothing of a Mac, or a push that skipped the extension: none is another pairing's, since a pairing
    /// ends before the next is made, and the demo's run only while none is paired.
    @MainActor static func pairingEnded(in centre: any NotificationCentre) {
        centre.removeAll()
    }

    /// As pi² comes to the foreground: the delivered notifications that name a pairing other than `pairing`, the one of
    /// now (any, with none now), go. They are notices the extension handed iOS just after the end of their pairing had
    /// taken the rest away, having read its keys before they went. One that names no pairing (the placeholder, the app's
    /// own, the demo's, one a build before this one delivered) stays.
    @MainActor static func sweep(keeping pairing: String?, in centre: any NotificationCentre) async {
        let ended = await centre.delivered().compactMap { identifier, info -> String? in
            guard let named = info[PushUserInfo.pairing] else { return nil }
            return pairing != nil && named as? String == pairing ? nil : identifier
        }
        if !ended.isEmpty { centre.removeDelivered(ended) }
    }
}

/// What taking notifications away asks of iOS's notification centre (#1128): the system's, or a stand-in in the tests,
/// where an unsigned test host can neither be sent a push nor see one.
@MainActor
protocol NotificationCentre {
    /// Every notification shown, by its identifier, with its `userInfo`.
    func delivered() async -> [(String, [AnyHashable: Any])]
    func removeDelivered(_ identifiers: [String])
    /// Every notification shown and every one waiting.
    func removeAll()
}

/// The system's notification centre.
@MainActor
struct SystemNotificationCentre: NotificationCentre {
    func delivered() async -> [(String, [AnyHashable: Any])] {
        await UNUserNotificationCenter.current().deliveredNotifications().map { ($0.request.identifier, $0.request.content.userInfo) }
    }

    func removeDelivered(_ identifiers: [String]) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    func removeAll() {
        let centre = UNUserNotificationCenter.current()
        centre.removeAllDeliveredNotifications()
        centre.removeAllPendingNotificationRequests()
    }
}
