import Foundation
import LocalAuthentication
import Security

/// How a Keychain item of the phone is kept (docs/iphone.md 3.2). Every class is `ThisDeviceOnly`, so no item moves to
/// another device, by iCloud Keychain or by a backup restored there, and none is synchronised.
enum KeyProtection: Equatable, Sendable {
    /// `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`: readable only while the phone is unlocked, never backed up
    /// or moved, deleted by iOS when the passcode is turned off.
    case whenPasscodeSet
    /// As `whenPasscodeSet`, plus `biometryCurrentSet`: readable only under an authentication context Face ID itself
    /// evaluated, and gone for good once Face ID is enrolled again.
    case whenPasscodeSetUnderFaceID
    /// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`: readable once the phone has been unlocked after it started,
    /// so the notification service extension can open what arrives while it is locked.
    case afterFirstUnlock
}

/// The phone's Keychain items, by name. The Secure Enclave keys are kept as CryptoKit's wrapped blobs, which only this
/// phone's Secure Enclave can use; in the simulator, as the software keys' bytes (section 10).
enum KeyItem: String, CaseIterable, Sendable {
    /// The device key (P-256, signing): a Secure Enclave blob, made when a code is scanned.
    case deviceKey = "device-key"
    /// The presence key (P-256, signing): a Secure Enclave blob whose key is usable only under Face ID.
    case presenceKey = "presence-key"
    /// The presence key's public half, SPKI DER, so it can be given without Face ID (the pairing claim, a new key).
    case presencePublicKey = "presence-key-public"
    /// LocalAuthentication's hash of the enrolled faces when the presence key was made: a different one means Face ID
    /// was enrolled again and the key is gone (3.2).
    case presenceFaceIDState = "presence-key-face-id-state"
    /// Present while a presence key made after Face ID was enrolled again waits for the person to accept it on the Mac.
    case presenceKeyWaiting = "presence-key-waiting"
    /// The channel key (Curve25519): its 32 raw private bytes.
    case channelKey = "channel-key"
    /// The record key (P-256, key agreement): its raw private bytes.
    case recordKey = "record-key"
    /// The cache key (256 bits, symmetric), read only under the session's Face ID.
    case cacheKey = "cache-key"
    /// What the phone keeps of the Mac (its name, keys, the pairing's id, the relay, its addresses), as the bytes the
    /// pairing gives it to keep.
    case macRecord = "mac"

    var protection: KeyProtection {
        switch self {
        case .deviceKey, .presenceKey, .presencePublicKey, .presenceFaceIDState, .presenceKeyWaiting, .channelKey: .whenPasscodeSet
        case .cacheKey: .whenPasscodeSetUnderFaceID
        case .recordKey, .macRecord: .afterFirstUnlock
        }
    }

    /// Whether the item goes in the access group the notification service extension shares (3.2: the record key and
    /// what the phone keeps of the Mac). Every other item goes in the app's own group, which the extension cannot read.
    var shared: Bool { protection == .afterFirstUnlock }
}

/// An item a store holds, with the access group the Keychain says it is in: for the wipe's check, and for a debug
/// build's look at where each item landed (#1086), which only a signed phone can show.
struct KeyPlacement: Equatable, Sendable {
    /// What an item is, as the listing tells it: by the records' service alone for a notice record, by the shape of its
    /// name for an item named like a token, never by a name it was given (#1128).
    enum Kind: Equatable, Sendable {
        /// Any item but those two, shown by its name.
        case named
        /// A notice record (`PushNoticeKeychain`, #1084), whatever its account says.
        case noticeRecord
        /// An item of another service whose name has a token's shape (#1122): not pi²'s, and never shown by name.
        case tokenShaped
    }

    /// The item's name (its account), or its label for an item that has none. Never a notice record's account, which is
    /// its token (`PushNoticeKeychain`, #1084): such an item is named `noticeRecord`; nor a name of a token's shape, named
    /// `tokenShaped`.
    let name: String
    let kind: Kind

    /// The name every notice record is listed under, in place of its account: the account is the token that proves a
    /// notification was verified, and nothing that lists the Keychain may show or keep it.
    static let noticeRecord = "notice record"

    /// The name an item of any other service is listed under when its own name has a token's shape (#1122): it is not
    /// a notice record, and is shown as what it is, but its name could still be a token, so it is never shown.
    static let tokenShaped = "an item named like a token"

    /// An item as a Keychain search's attributes describe it: its account, or its label, as its name, except a notice
    /// record's (by its service alone), which is `noticeRecord` whatever its account says, and a name with a token's
    /// shape, which is `tokenShaped`.
    static func from(_ attributes: [String: Any]) -> KeyPlacement {
        let group = attributes[kSecAttrAccessGroup as String] as? String
        if attributes[kSecAttrService as String] as? String == PushNoticeKeychain.service {
            return .noticeRecord(in: group)
        }
        let name = attributes[kSecAttrAccount as String] as? String
            ?? attributes[kSecAttrLabel as String] as? String
            ?? "an item with no name"
        return KeyPlacement(name: name, group: group)
    }
    /// The access group the Keychain reports it in; nil in a store that has no groups (the simulator's file, a test's
    /// stand-in).
    let group: String?

    /// An item of any kind but a notice record, by its name: one with a token's shape is `tokenShaped`, and its name is
    /// not kept. A name that reads like one of the two sentinels is still only a name (#1128).
    init(name: String, group: String?) {
        if PushNoticeToken.isWellFormed(name) {
            self.init(name: Self.tokenShaped, kind: .tokenShaped, group: group)
        } else {
            self.init(name: name, kind: .named, group: group)
        }
    }

    /// A notice record, told by its service.
    static func noticeRecord(in group: String?) -> KeyPlacement {
        KeyPlacement(name: noticeRecord, kind: .noticeRecord, group: group)
    }

    private init(name: String, kind: Kind, group: String?) {
        self.name = name
        self.kind = kind
        self.group = group
    }
}

/// Where the items are kept: the Keychain on a phone, a stand-in in tests and, where the Keychain refuses an unsigned
/// build, in the simulator. Bytes in, bytes out; nothing here interprets them.
protocol KeychainStore: Sendable {
    /// Keeps `data` as `item`, with the item's protection, in place of what it held.
    func write(_ data: Data, as item: KeyItem) throws
    /// The item's bytes, or nil if there is none. An item under Face ID is read with `context`, which must be one Face
    /// ID evaluated and which may show nothing more; without one it is refused.
    func read(_ item: KeyItem, context: LAContext?) throws -> Data?
    func delete(_ item: KeyItem) throws
    /// The name of every item this app can reach, whoever wrote it: for the wipe's check and the first launch.
    func names() throws -> [String]
    /// Every item this app can reach, with the group it is in: for a debug build's look at the groups.
    func placements() throws -> [KeyPlacement]
    /// Removes every item this app can reach, ours or left by an earlier installation.
    func deleteEverything() throws
}

extension KeychainStore {
    /// A store with no access groups (the simulator's file, a test's stand-in) lists its names with none.
    func placements() throws -> [KeyPlacement] {
        try names().map { KeyPlacement(name: $0, group: nil) }
    }
}

/// The data-protection Keychain, as a signed phone build has it.
///
/// Every item is written and read with its access group named (3.2, #1086): the shared group for the items marked
/// `shared`, the app's own for every other. iOS puts an item added with no group in the first group the entitlements
/// list, so nothing here leaves the choice to that order; and a build that does not know both groups (`KeychainGroups`)
/// writes and reads nothing.
struct SystemKeychain: KeychainStore {
    static let service = "dev.pi2.ios.keys"
    /// The access group shared with the notification service extension, for the items marked `shared` (3.2): the group
    /// the app's entitlements give it, as the build expanded it (`KeychainGroup`). `PushKeychain` reads the same one.
    static let sharedAccessGroup: String? = KeychainGroup.id

    /// The groups this keychain names; nil in a build that has none (an unsigned one), where every write and read is
    /// refused with `KeysError.noKeychainGroup`.
    let groups: KeychainGroups?

    init(groups: KeychainGroups? = KeychainGroups.app) {
        self.groups = groups
    }

    /// The group `item` belongs in (3.2): the shared one for the record key and what the phone keeps of the Mac, the
    /// app's own for every key of its own and the Face ID marks.
    static func group(of item: KeyItem, in groups: KeychainGroups) -> String {
        item.shared ? groups.shared : groups.own
    }

    /// The access groups a search must reach. No group at all, which Apple's Keychain reads as any group the app is in
    /// ("Sharing access to keychain items among a collection of apps"), then each of the app's two groups by name, when
    /// the build knows them. The first launch's wipe and Unpair this iPhone must reach the items in both (3.2, 3.6);
    /// naming each as well keeps that from resting on the first search alone.
    static func accessGroups(_ groups: KeychainGroups?) -> [String?] {
        guard let groups else { return [nil] }
        return [nil, groups.own, groups.shared]
    }

    /// Every search a list or a wipe makes: each item class in each access group (`accessGroups`). One list for both, so
    /// that neither can reach one group and leave the other's items behind; `KeychainGroupTests` checks that both groups
    /// are in it, which the simulator cannot show by emptying one, a build there having no group at all.
    static func searches(_ groups: KeychainGroups?) -> [(itemClass: CFString, group: String?)] {
        classes.flatMap { itemClass in accessGroups(groups).map { (itemClass, $0) } }
    }

    private static var classes: [CFString] { [
        kSecClassGenericPassword, kSecClassInternetPassword, kSecClassKey, kSecClassCertificate, kSecClassIdentity,
    ] }

    /// What names one item: its class, service, account and access group (`group(of:in:)`). Every write and read is made
    /// from this, so none can leave the group to iOS; without both groups it throws, and nothing is written or read.
    static func query(_ item: KeyItem, groups: KeychainGroups?) throws -> [String: Any] {
        guard let groups else { throw KeysError.noKeychainGroup }
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: item.rawValue,
            kSecAttrAccessGroup as String: group(of: item, in: groups),
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrSynchronizable as String: false,
        ]
    }

    /// What `write` adds: the item's query (its group named), its bytes and its protection.
    static func addition(_ data: Data, as item: KeyItem, groups: KeychainGroups?) throws -> [String: Any] {
        var attributes = try query(item, groups: groups)
        attributes[kSecValueData as String] = data
        switch item.protection {
        case .whenPasscodeSet:
            attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly
        case .afterFirstUnlock:
            attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        case .whenPasscodeSetUnderFaceID:
            attributes[kSecAttrAccessControl as String] = try KeyAccess.underFaceID(privateKey: false)
        }
        return attributes
    }

    /// What `read` asks for: the item's query (its group named), its bytes, and the session's context for an item under
    /// Face ID.
    static func reading(_ item: KeyItem, context: LAContext?, groups: KeychainGroups?) throws -> [String: Any] {
        var query = try query(item, groups: groups)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        if item.protection == .whenPasscodeSetUnderFaceID {
            guard let context else { throw KeysError.sessionNotOpen }
            query[kSecUseAuthenticationContext as String] = context
        }
        return query
    }

    /// What `delete` removes: the item's name in every group the app is in, as the wipe does, not only in the group it
    /// belongs in. So writing an item again, which deletes it first, also takes away a copy of it left in another group,
    /// such as one written by a build from before #1086 into the group the extension reads.
    static func removal(_ item: KeyItem) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: item.rawValue,
            kSecUseDataProtectionKeychain as String: true,
            kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
        ]
    }

    func write(_ data: Data, as item: KeyItem) throws {
        // Made before anything is deleted, so that a build with no groups changes nothing.
        let attributes = try Self.addition(data, as: item, groups: groups)
        try delete(item)
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeysError.keychain(status, "keep the \(item.what)") }
    }

    func read(_ item: KeyItem, context: LAContext?) throws -> Data? {
        let query = try Self.reading(item, context: context, groups: groups)
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecSuccess:
            return result as? Data
        case errSecItemNotFound:
            return nil
        case errSecInteractionNotAllowed:
            throw item.protection == .whenPasscodeSetUnderFaceID ? KeysError.needsFaceIDAgain : KeysError.phoneLocked
        default:
            throw KeysError.keychain(status, "read the \(item.what)")
        }
    }

    func delete(_ item: KeyItem) throws {
        let status = SecItemDelete(Self.removal(item) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeysError.keychain(status, "delete the \(item.what)")
        }
    }

    func names() throws -> [String] {
        try placements().map(\.name).sorted()
    }

    /// Every item the app can reach, in either group or any other it is in, with the group the Keychain reports. The
    /// searches overlap (no group reaches both named ones), so an item found twice, by its persistent reference, is
    /// listed once.
    func placements() throws -> [KeyPlacement] {
        // Listing reads attributes only; a context that may show nothing keeps an item under Face ID from asking.
        let quiet = LAContext()
        quiet.interactionNotAllowed = true
        var placements: [KeyPlacement] = []
        var seen: Set<Data> = []
        for search in Self.searches(groups) {
            var query: [String: Any] = [
                kSecClass as String: search.itemClass,
                kSecReturnAttributes as String: true,
                kSecReturnPersistentRef as String: true,
                kSecMatchLimit as String: kSecMatchLimitAll,
                kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
                kSecUseDataProtectionKeychain as String: true,
                kSecUseAuthenticationContext as String: quiet,
            ]
            if let group = search.group { query[kSecAttrAccessGroup as String] = group }
            var result: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &result)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                throw KeysError.keychain(status, "list the Keychain")
            }
            for attributes in result as? [[String: Any]] ?? [] {
                if let reference = attributes[kSecValuePersistentRef as String] as? Data {
                    guard seen.insert(reference).inserted else { continue }
                }
                placements.append(KeyPlacement.from(attributes))
            }
        }
        return placements.sorted { ($0.name, $0.group ?? "") < ($1.name, $1.group ?? "") }
    }

    func deleteEverything() throws {
        for search in Self.searches(groups) {
            var query: [String: Any] = [
                kSecClass as String: search.itemClass,
                kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
                kSecUseDataProtectionKeychain as String: true,
            ]
            if let group = search.group { query[kSecAttrAccessGroup as String] = group }
            let status = SecItemDelete(query as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                throw KeysError.keychain(status, "empty the Keychain")
            }
        }
    }
}

/// The access controls of 3.2, made in one place so that the keys and the items cannot drift apart.
enum KeyAccess {
    /// The device key's: unlocked phone, this device only, usable to sign.
    static func deviceKey() throws -> SecAccessControl {
        try make([.privateKeyUsage])
    }

    /// The presence key's (`privateKey: true`) and the cache key's: as the device key's, plus the faces enrolled now.
    /// `biometryCurrentSet` alone, with no `.or(.devicePasscode)`: the passcode is what a thief who watched it has
    /// (4.5).
    static func underFaceID(privateKey: Bool) throws -> SecAccessControl {
        try make(privateKey ? [.privateKeyUsage, .biometryCurrentSet] : [.biometryCurrentSet])
    }

    private static func make(_ flags: SecAccessControlCreateFlags) throws -> SecAccessControl {
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, flags, &error) else {
            _ = error?.takeRetainedValue()
            throw KeysError.noPasscode
        }
        return access
    }
}

extension KeyItem {
    /// What the item is, in words for an error.
    var what: String {
        switch self {
        case .deviceKey: "device key"
        case .presenceKey, .presencePublicKey, .presenceFaceIDState, .presenceKeyWaiting: "Face ID key"
        case .channelKey: "channel key"
        case .recordKey: "record key"
        case .cacheKey: "cache key"
        case .macRecord: "Mac's details"
        }
    }
}
