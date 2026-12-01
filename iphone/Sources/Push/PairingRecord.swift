import Foundation

// Built into both the app and the notification service extension (docs/iphone-app.md, "The extensions"): the one
// definition of what the phone keeps of its Mac, which the pairing writes and the extension reads to open a push. Only
// Foundation here; reading the texts into keys is the app's (`PairingRecord.mac()`, KeyNeeds.swift) and RemoteKit's.

/// What the phone keeps of its Mac (docs/iphone.md 3.2, "What the phone keeps of the Mac"), written once `paired`
/// came, in texts as the payload and the lines write them. Its fields' names are its JSON's: the pairing writes it with
/// `encoded()` (`KeychainPairingStore`), and the app and the service extension read it with `decoded(from:)`, so that
/// neither side can name a field the other does not write (#1084: the extension once read `identityKey` and `recordKey`
/// from a record that holds `macIdentityKey` and `macRecordKey`, and so opened no push in a signed build).
struct PairingRecord: Codable, Equatable, Sendable {
    var pairing: String
    /// This device's id at the engine and the relay, from `paired`.
    var device: String
    var macName: String
    var macChannelKey: String
    /// The Mac's identity key and record key: SPKI DER in base64url, as the pairing payload's `i` and `r`.
    var macIdentityKey: String
    var macRecordKey: String
    /// The home tag's key (remotekit.md, "The home key"): from `paired`, and in place of it the last a `homeKey` line
    /// gave. A secret: kept only here, with the keys.
    var homeKey: String
    var relay: String
    /// The Mac's last addresses, `a.b.c.d:port` or `[v6]:port`.
    var addresses: [String]
    var pairedAt: Date

    /// Its JSON's names, spelled out so that what a push reads of it (`PushPart`) names its fields by the same cases: a
    /// field renamed here is renamed there, or nothing compiles.
    enum CodingKeys: String, CodingKey {
        case pairing, device, macName, macChannelKey, macIdentityKey, macRecordKey, homeKey, relay, addresses, pairedAt
    }

    /// What the notification service extension needs of the record to open a push, and nothing more (#1122): the
    /// pairing's id, this phone's id, and the Mac's identity key and record key. Decoded alone, by the record's own
    /// names, so that a field added to the record, or one of its others changed or gone, cannot stop notifications; and
    /// the extension holds none of the record's secrets but what opening a push takes (not the home key, not the
    /// channel key).
    struct PushPart: Decodable, Equatable, Sendable {
        let pairing: String
        let device: String
        let macIdentityKey: String
        let macRecordKey: String

        init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            pairing = try fields.decode(String.self, forKey: .pairing)
            device = try fields.decode(String.self, forKey: .device)
            macIdentityKey = try fields.decode(String.self, forKey: .macIdentityKey)
            macRecordKey = try fields.decode(String.self, forKey: .macRecordKey)
        }

        /// The part those bytes hold; throws for bytes that are not a record, or that lack one of its four fields.
        static func decoded(from data: Data) throws -> PushPart {
            try JSONDecoder().decode(PushPart.self, from: data)
        }
    }

    /// The bytes kept in the Keychain (`KeyItem.macRecord`).
    func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return try encoder.encode(self)
    }

    /// The record those bytes hold; throws for bytes that are not one.
    static func decoded(from data: Data) throws -> PairingRecord {
        try JSONDecoder().decode(PairingRecord.self, from: data)
    }
}
