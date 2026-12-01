import Foundation
import Security

/// Reads the keys a push is opened with from the Keychain items `Keys/` writes in the access group the app shares with
/// the service extension (docs/iphone.md 3.2: the record key, and what the phone keeps of the Mac, both
/// `AfterFirstUnlockThisDeviceOnly`, so a push that comes while the phone is locked still opens). The extension cannot
/// build `Keys/`, so the items' names are repeated here and must stay as `KeyItem` and `SystemKeychain` name them
/// (`PushTests` checks it).
///
/// An unsigned build has no Keychain at all (`errSecMissingEntitlement`, docs/iphone-app.md "The extensions"), so in the
/// simulator this finds nothing and every push shows the placeholder.
struct PushKeychain: Sendable {
    static let service = "dev.pi2.ios.keys"
    static let recordKeyItem = "record-key"
    static let macRecordItem = "mac"
    /// The access group shared with the app (3.2): the group the extension's entitlements give it, which is the one the
    /// app writes the record key and what it keeps of the Mac to (`KeychainGroup`, whose `PI2KeychainAccessGroup` this
    /// bundle carries too, so the two name the same group). Nil in a build with none, which reads no item either way (an
    /// unsigned build has no Keychain, and in the simulator this finds nothing).
    static let accessGroup: String? = KeychainGroup.id

    /// Reads an item by its name: the Keychain's, or in the tests the stand-in the pairing's own code wrote to.
    private let item: @Sendable (_ account: String) throws -> Data?

    init() {
        item = { try Self.read($0) }
    }

    init(reading item: @escaping @Sendable (_ account: String) throws -> Data?) {
        self.item = item
    }

    /// The keys, or nil if the phone has none (not paired, or the items cannot be read).
    func keys() throws -> PushKeys? {
        guard let record = try item(Self.recordKeyItem), let mac = try item(Self.macRecordItem) else { return nil }
        return try PushMacRecord.keys(recordKey: record, macRecord: mac)
    }

    private static func read(_ account: String) throws -> Data? {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: account,
            kSecUseDataProtectionKeychain as String: true,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        if let group = Self.accessGroup { query[kSecAttrAccessGroup as String] = group }
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        switch status {
        case errSecSuccess: return result as? Data
        case errSecItemNotFound: return nil
        default: throw PushRefusal.noKeys
        }
    }
}

/// What the phone keeps of its Mac (`KeyItem.macRecord`), as far as a push needs it: of the pairing's own record
/// (`PairingRecord`, which the pairing writes with `encoded()`), only its `PushPart`, decoded by the record's own names
/// so that the two cannot name its fields differently (#1084), and alone so that the rest of the record cannot stop a
/// push from opening (#1122): the pairing's id, this phone's id, and the Mac's identity key and record key (SPKI DER in
/// base64url, as the pairing payload's `i` and `r`). A record missing any of the four opens nothing (`noKeys`, which
/// the extension logs as the placeholder's reason).
enum PushMacRecord {
    static func keys(recordKey: Data, macRecord: Data) throws -> PushKeys {
        guard let record = try? PairingRecord.PushPart.decoded(from: macRecord),
              !record.pairing.isEmpty, !record.device.isEmpty,
              let identity = PushBase64URL.decode(record.macIdentityKey),
              let macRecord = PushBase64URL.decode(record.macRecordKey)
        else { throw PushRefusal.noKeys }
        return PushKeys(pairing: record.pairing, device: record.device, recordKey: recordKey, macRecordKey: macRecord, macIdentityKey: identity)
    }
}
