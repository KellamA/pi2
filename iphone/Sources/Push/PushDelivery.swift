import Foundation
import UserNotifications

/// What the service extension does with each push (docs/iphone.md section 7): opens `sealed` with the phone's record
/// key, checks the Mac's signature, and **always replaces the title and the body**, with what was inside the seal or,
/// when it is missing, does not open, does not verify or is not a notification, with *pi²: Something needs you*,
/// whatever the push's own alert said. So neither a hostile relay nor a leaked push key can put words on a pi²
/// notification. Then the category of its kind (its buttons) and its thread (its project), and the item kept in the
/// extension's own file for the app to merge.
enum PushDelivery {
    static let placeholderTitle = "pi²"
    static let placeholderBody = "Something needs you"

    /// What happened to a push, for the extension's log; never the text.
    enum Outcome: Equatable, Sendable {
        case shown(PushNotice)
        case placeholder(PushRefusal)

        var logLine: String {
            switch self {
            case let .shown(notice): "shown, category \(notice.category ?? "none")"
            case let .placeholder(why): "placeholder: \(why.words)"
            }
        }
    }

    /// The notification to show for a push whose payload is `userInfo`, and what happened. `keys` is read only once
    /// the push is one to open, so a push with no seal reads no Keychain item. `seen` remembers the pushes opened, so
    /// that one handed back is not shown again (none in a build without the app group: nothing is remembered then).
    /// `records` keeps what was verified of a notice shown, under a token of its own written into the notification
    /// (#1084), under the pairing whose keys opened it (#1122): only a notice kept there has buttons that answer. None,
    /// or a record that could not be kept, and the notice is shown, but its buttons only open pi² on Needs you.
    static func deliver(
        _ userInfo: [AnyHashable: Any], opener: (any PushOpening)?, keys: () throws -> PushKeys?, seen: PushSeen? = nil,
        records: (any PushNoticeRecords)? = nil, now: Date = Date()
    ) -> (content: UNNotificationContent, outcome: Outcome) {
        do {
            var opened: PushKeys?
            let notice = try open(userInfo, opener: opener, keys: { opened = try keys(); return opened }, seen: seen, now: now)
            let token = opened.flatMap { record(notice, openedWith: $0, in: records, keys: keys, now: now) }
            return (content(for: notice, token: token), .shown(notice))
        } catch let refusal as PushRefusal {
            return (placeholder(), .placeholder(refusal))
        } catch {
            return (placeholder(), .placeholder(.doesNotOpen))
        }
    }

    /// The notice inside a push, opened and verified; throws `PushRefusal` otherwise. A `pushGone` in an alert is
    /// not one to show.
    static func open(
        _ userInfo: [AnyHashable: Any], opener: (any PushOpening)?, keys: () throws -> PushKeys?, seen: PushSeen? = nil, now: Date = Date()
    ) throws -> PushNotice {
        guard case let .notice(notice) = try item(userInfo, opener: opener, keys: keys, seen: seen, now: now) else { throw PushRefusal.notANotice }
        return notice
    }

    /// What a push holds, opened and verified: a notice, or the needs whose notifications are to be taken away. A push
    /// whose id was opened before is refused (`replayed`): only one that opened, verified and was read is remembered, so
    /// that pushes made up by someone else cannot fill the memory.
    static func item(
        _ userInfo: [AnyHashable: Any], opener: (any PushOpening)?, keys: () throws -> PushKeys?, seen: PushSeen? = nil, now: Date = Date()
    ) throws -> PushItem {
        let sealed = try SealedPush.read(userInfo)
        guard let opener else { throw PushRefusal.noOpener }
        guard let keys = try? keys() else { throw PushRefusal.noKeys }
        let opened = try opener.open(sealed, keys: keys)
        let item = try PushItem.read(opened, now: now)
        if let seen, !seen.firstTime(opened.id, now: now) { throw PushRefusal.replayed }
        return item
    }

    /// Keeps what was verified of `notice` under a new token, named by the pairing of the keys it was opened with, and
    /// gives the token; nil if it could not be kept.
    ///
    /// The pairing may have ended since its keys were read (#1122): the app deletes the keys first, then the records.
    /// So once the record is kept, the keys are read again, and a record whose pairing's keys are gone, or are another
    /// pairing's, is forgotten here and the notice shown without a token: its buttons answer nothing. If the keys were
    /// still there, the wipe of the records comes after this record was kept, and takes it. Either way none outlives its
    /// pairing; and one that did would still answer nothing under another (`PushNoticeCheck.record`).
    static func record(
        _ notice: PushNotice, openedWith opened: PushKeys, in records: (any PushNoticeRecords)?, keys: () throws -> PushKeys?, now: Date
    ) -> String? {
        guard let records, let token = PushNoticeToken.make() else { return nil }
        let pairing = PushNoticePairing.of(opened)
        do {
            try records.keep(PushNoticeRecord(notice, pairing: pairing, kept: now), as: token)
        } catch {
            return nil
        }
        guard let still = try? keys(), PushNoticePairing.of(still) == pairing else {
            records.forget(token)
            return nil
        }
        return token
    }

    /// A notice as iOS shows it. Made afresh, so nothing of the push's own alert, sound or payload is kept. `token` is
    /// the one its record was kept under, if it was.
    static func content(for notice: PushNotice, token: String? = nil) -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.subtitle = notice.subtitle ?? ""
        content.body = notice.body
        content.categoryIdentifier = notice.category ?? ""
        content.threadIdentifier = notice.thread
        content.sound = .default
        var info: [String: Any] = [PushUserInfo.item: notice.id]
        if let token { info[PushUserInfo.notice] = token }
        if let need = notice.need { info[PushUserInfo.need] = need }
        if let kind = notice.kind { info[PushUserInfo.kind] = kind.rawValue }
        if let project = notice.projectId { info[PushUserInfo.projectId] = project }
        if let conversation = notice.conversationId { info[PushUserInfo.conversationId] = conversation }
        content.userInfo = info
        return content
    }

    /// *pi²: Something needs you*, with no category, so no button, and no thread.
    static func placeholder() -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = placeholderTitle
        content.body = placeholderBody
        content.sound = .default
        content.userInfo = [:]
        return content
    }
}
