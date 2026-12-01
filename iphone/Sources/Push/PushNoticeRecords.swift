import CryptoKit
import Foundation
import Security

// Built into both the app and the notification service extension: the proof that a notification on the phone is one
// the extension opened, verified and showed (docs/iphone.md section 7, #1084).
//
// iOS runs the service extension only for a push whose `aps` has `mutable-content`. A push without it is shown as its
// own alert says, under the category its `aps.category` names (with that category's buttons), and its custom keys
// become the notification's `userInfo`. So nothing in `userInfo` can show that the extension saw a notification: the
// relay, or whoever holds the push key and a phone's token, can write any key there, the need's id and kind included.
//
// The proof is a token the extension makes at random for each notice it shows, which it writes into that notification's
// `userInfo` (`PushUserInfo.notice`) and keeps, with what it verified (the need, its kind, whether it was shown whole),
// in a store of its own that no push can write: the Keychain's group the app shares with the extension. Neither the
// relay nor Apple ever sees the token, since it is made on the phone after the push came. A notification's button acts
// only when its token names a record here and the record agrees with the notification (`PushNoticeCheck`); anything
// else opens pi² on Needs you and answers nothing.

/// What the extension kept of a notice it showed: what the notification's buttons may act on.
struct PushNoticeRecord: Codable, Equatable, Sendable {
    /// The pairing it was kept under (`PushNoticePairing`, #1122): a button answers only under that pairing, so that a
    /// record that outlived its pairing's end can answer nothing under the next. Nil in a record a build before this
    /// one kept, which answers nothing either.
    let pairing: String?
    /// The push's item id, as the Mac sealed it.
    let item: String
    /// The need it is about, its kind (`PushKind`'s raw value), and whether it was filed under its kind's whole category
    /// (`PushNotice.offersWhole`): its text shown whole, or for a request for more reach nothing of it hidden from the
    /// phone (#1139). That decides its category's buttons (Allow once, Reply, Accept and Allow… only when whole).
    let need: String?
    let kind: String?
    let whole: Bool
    /// Where a tap opens: the project, and an orchestrator's answer's conversation.
    let projectId: String?
    let conversationId: Int?
    /// When it was kept, by the phone's clock.
    let kept: Date

    init(pairing: String?, item: String, need: String?, kind: String?, whole: Bool, projectId: String?, conversationId: Int?, kept: Date) {
        self.pairing = pairing
        self.item = item
        self.need = need
        self.kind = kind
        self.whole = whole
        self.projectId = projectId
        self.conversationId = conversationId
        self.kept = kept
    }

    init(_ notice: PushNotice, pairing: String, kept: Date) {
        self.init(
            pairing: pairing, item: notice.id, need: notice.need, kind: notice.kind?.rawValue, whole: notice.offersWhole,
            projectId: notice.projectId, conversationId: notice.conversationId, kept: kept)
    }
}

/// Where the records are kept: the Keychain's shared group on a phone (`PushNoticeKeychain`), the demo's memory for its
/// own local notifications, and stand-ins in the tests. Every failure to read is no record, so no answer.
protocol PushNoticeRecords: Sendable {
    /// Keeps `record` under `token`, making room as `PushNoticeCheck` bounds it (old ones first, then the oldest).
    func keep(_ record: PushNoticeRecord, as token: String) throws
    /// The record kept under `token`, or nil.
    func read(_ token: String) throws -> PushNoticeRecord?
    /// Forgets one record: it is old.
    func forget(_ token: String)
    /// Forgets one record and says whether it was there: true for exactly one caller, however many try at once, so that
    /// one notification answers once. A button answers only after this said true.
    func take(_ token: String) -> Bool
    /// Forgets the records of these needs: their notifications were taken away.
    func forget(needs: Set<String>)
    /// Forgets every record: the pairing ended.
    func wipe()
}

/// The token a notice is recorded under: 16 random bytes, base64url, made on the phone.
enum PushNoticeToken {
    static let bytes = 16

    /// A new token, or nil if the system's random generator failed (the notice then has no record, so no button acts).
    static func make() -> String? {
        var random = [UInt8](repeating: 0, count: bytes)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes, &random) == errSecSuccess else { return nil }
        return PushBase64URL.encode(Data(random))
    }

    static func isWellFormed(_ token: String) -> Bool {
        token.utf8.count == 22 && PushBase64URL.decode(token)?.count == bytes
    }
}

/// Which pairing a notice record was kept under (#1122): a value made from the pairing's id and this phone's id there,
/// which names one pairing of one phone and reveals neither. Both ids are needed: a phone that unpairs and pairs again
/// with the same Mac is in the same pairing at the relay under a new device id, and the Mac's need ids are its own
/// counter, so an old record could name a need of the new pairing.
///
/// The extension keeps each record under the pairing whose keys opened its push; the app answers a button only while
/// the record's pairing is the one paired now (`PushNoticeCheck.record`, again just before `take` in `PushActions`).
/// That closes the race the end of a pairing has with the extension: the keys go first, then the records, and a
/// record the extension keeps in between, having read the keys before they went, would outlive the wipe. The extension
/// also reads the keys again once a record is kept, and forgets it if they are gone or another pairing's
/// (`PushDelivery.record`), so that such a record does not stay at all.
enum PushNoticePairing {
    /// What the demo's records are kept under, and its buttons answer under: it runs only with no Mac paired.
    static let demo = "demo"

    /// SHA-256 of a fixed label, then the pairing's id and the device's id, each after its length in UTF-8 bytes as
    /// four bytes, big-endian, in base64url. The lengths make the two ids read one way whatever they hold (#1128): a
    /// zero byte between them did only because both are checked to be ids first. A record kept under the value before
    /// this one (#1122's) names no pairing of now, so it answers nothing and is forgotten as it is found: once.
    static func of(pairing: String, device: String) -> String {
        var bytes = Data("pi2-notice-pairing".utf8)
        for part in [pairing, device] {
            let utf8 = Data(part.utf8)
            withUnsafeBytes(of: UInt32(utf8.count).bigEndian) { bytes.append(contentsOf: $0) }
            bytes.append(utf8)
        }
        return PushBase64URL.encode(Data(SHA256.hash(data: bytes)))
    }

    static func of(_ keys: PushKeys) -> String {
        of(pairing: keys.pairing, device: keys.device)
    }
}

/// Whether a notification is one the extension (or the demo) recorded, and what may be done with it.
enum PushNoticeCheck {
    /// How long a record is kept: a push is refused when more than a day old, so a notification older than that has
    /// nothing to act on that its card does not show better.
    static let keptFor: TimeInterval = 24 * 60 * 60
    /// How far ahead of the clock a record may be (the phone's clock moved back since).
    static let ahead: TimeInterval = 5 * 60
    /// The most records kept: twice the alerts the Mac sends a device in an hour.
    static let most = 200

    /// The record of the notification `response` came from, if its token names one that was kept under `pairing`, the
    /// pairing of now (`PushNoticePairing`), is not old and agrees with the notification's need and kind; nil otherwise,
    /// and for any record that cannot be read, or with no pairing now. A record of another pairing, or of none (kept by
    /// a build before #1122), is forgotten as it is found, as an old one is: nothing can ever answer through it.
    static func record(
        for response: PushResponse, in records: (any PushNoticeRecords)?, pairing: String?, now: Date
    ) -> PushNoticeRecord? {
        guard let records, let pairing, !pairing.isEmpty, let token = response.notice, PushNoticeToken.isWellFormed(token),
              let record = try? records.read(token)
        else { return nil }
        guard record.pairing == pairing else {
            records.forget(token)
            return nil
        }
        let age = now.timeIntervalSince(record.kept)
        guard age <= keptFor, age >= -ahead else {
            records.forget(token)
            return nil
        }
        guard record.need == response.need, record.kind == response.kind?.rawValue else { return nil }
        return record
    }

    /// The records to forget so that one more, kept at `now`, fits: every one older than a day, then the oldest, until
    /// fewer than `most` are left. One rule for every store (`PushNoticeKeychain`, `PushNoticeMemory`).
    static func toForget(_ kept: [(token: String, kept: Date)], now: Date) -> [String] {
        var left = kept.count
        var forget: [String] = []
        for record in kept.sorted(by: { ($0.kept, $0.token) < ($1.kept, $1.token) }) {
            guard now.timeIntervalSince(record.kept) > keptFor || left >= most else { break }
            forget.append(record.token)
            left -= 1
        }
        return forget
    }

    /// Whether `action` is one of the buttons the recorded notice was given: its kind's, for what it showed whole.
    static func offers(_ action: PushCategories.Action, _ record: PushNoticeRecord) -> Bool {
        guard let kind = record.kind.flatMap(PushKind.init(rawValue:)) else { return false }
        return PushCategories.actions(kind, whole: record.whole).contains(action)
    }
}

/// The records in the Keychain, in the access group only the app and its notification service extension have
/// (`keychain-access-groups` in their two entitlements files, docs/iphone.md 3.2). The widgets and the share extension
/// share the app group's container, but not this group, so they cannot write a record; nor can a push. Each record is
/// an item of its own, named by its token, `AfterFirstUnlockThisDeviceOnly` so that the extension can keep one while the
/// phone is locked, and labelled with its need so that taking a need's notifications away forgets its records in one
/// call. None without the group (an unsigned build, the simulator), where no push opens either.
struct PushNoticeKeychain: PushNoticeRecords {
    static let service = "dev.pi2.ios.notices"
    let group: String

    static var shared: PushNoticeKeychain? { KeychainGroup.id.map { PushNoticeKeychain(group: $0) } }

    // Every query is made by one of the static functions below, each from `base(group:)`, so that every add, read,
    // delete and list names the shared group (`KeychainGroupTests` checks each).

    /// What every query of the records holds: their class and service, the shared group, the data-protection Keychain,
    /// and never synchronised.
    static func base(group: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccessGroup as String: group,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrSynchronizable as String: false,
        ]
    }

    /// One record, by its token.
    static func one(_ token: String, group: String) -> [String: Any] {
        var query = base(group: group)
        query[kSecAttrAccount as String] = token
        return query
    }

    /// Adding a record: labelled with its need, readable after the first unlock, on this phone only.
    static func addition(_ record: PushNoticeRecord, as token: String, group: String) throws -> [String: Any] {
        var attributes = one(token, group: group)
        attributes[kSecAttrLabel as String] = record.need ?? ""
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        attributes[kSecValueData as String] = try JSONEncoder().encode(record)
        return attributes
    }

    /// Reading a record's data.
    static func reading(_ token: String, group: String) -> [String: Any] {
        var query = one(token, group: group)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        return query
    }

    /// Every record of a need.
    static func ofNeed(_ need: String, group: String) -> [String: Any] {
        var query = base(group: group)
        query[kSecAttrLabel as String] = need
        return query
    }

    /// Listing every record's attributes (its account and when it was made), for the bound.
    static func listing(group: String) -> [String: Any] {
        var query = base(group: group)
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitAll
        return query
    }

    func keep(_ record: PushNoticeRecord, as token: String) throws {
        guard PushNoticeToken.isWellFormed(token) else { return }
        // The bound rests on the listing: a store that cannot be listed takes no record (and the notice's buttons
        // then answer nothing), rather than grow past it.
        try makeRoom(now: record.kept)
        let status = SecItemAdd(try Self.addition(record, as: token, group: group) as CFDictionary, nil)
        guard status == errSecSuccess else { throw PushNoticeKeychainError(status: status) }
    }

    func read(_ token: String) throws -> PushNoticeRecord? {
        guard PushNoticeToken.isWellFormed(token) else { return nil }
        var result: CFTypeRef?
        let status = SecItemCopyMatching(Self.reading(token, group: group) as CFDictionary, &result)
        switch status {
        case errSecSuccess:
            guard let data = result as? Data else { return nil }
            return try JSONDecoder().decode(PushNoticeRecord.self, from: data)
        case errSecItemNotFound:
            return nil
        default:
            throw PushNoticeKeychainError(status: status)
        }
    }

    func forget(_ token: String) {
        _ = take(token)
    }

    /// The Keychain deletes an item once: only the call that deleted it hears `errSecSuccess`.
    func take(_ token: String) -> Bool {
        guard PushNoticeToken.isWellFormed(token) else { return false }
        return SecItemDelete(Self.one(token, group: group) as CFDictionary) == errSecSuccess
    }

    func forget(needs: Set<String>) {
        for need in needs where !need.isEmpty {
            SecItemDelete(Self.ofNeed(need, group: group) as CFDictionary)
        }
    }

    func wipe() {
        SecItemDelete(Self.base(group: group) as CFDictionary)
    }

    /// Forgets what is old, then the oldest, until one more fits under `PushNoticeCheck.most` (`toForget`), by the
    /// date the Keychain made each item; throws if the records cannot be listed.
    private func makeRoom(now: Date) throws {
        var result: CFTypeRef?
        let status = SecItemCopyMatching(Self.listing(group: group) as CFDictionary, &result)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw PushNoticeKeychainError(status: status) }
        let kept = (result as? [[String: Any]] ?? []).compactMap { attributes -> (token: String, kept: Date)? in
            guard let token = attributes[kSecAttrAccount as String] as? String else { return nil }
            return (token, attributes[kSecAttrCreationDate as String] as? Date ?? .distantPast)
        }
        for token in PushNoticeCheck.toForget(kept, now: now) { forget(token) }
    }
}

/// A Keychain call on the records that failed, by its status alone.
struct PushNoticeKeychainError: Error, Equatable {
    let status: OSStatus
}
