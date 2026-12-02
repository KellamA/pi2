
import CryptoKit
import Foundation
import Observation
import os
import RemoteKit
import UIKit

// Where `Keys/` meets pairing, the connection and RemoteKit (#680): `PhoneKeyring` as a `PairingKeySource`, the device
// key as RemoteKit's `StatementSigner`, the presence session's asynchronous signature in an attach, App Attest's
// `Attestation` as the relay's and the Mac's, and the Mac's record in the Keychain through `keepMacRecord`.
//
// Signatures need no conversion: Keys/ gives 64 raw bytes, r then s (IEEE P1363), which is what RemoteKit's
// `StatementSigner.sign` gives and its verifier reads; each is checked against the public key here before it is used,
// so that a key giving another encoding fails here and not at the Mac. Public keys: Keys/ gives SPKI DER, read back
// with RemoteKit's `PublicKeys`, which takes only the encoding CryptoKit writes.

extension PhoneKeyring: PairingKeySource {
    func makeDeviceKey() throws -> any DeviceKeySigning {
        try keys.makeDeviceKey()
    }

    func pairedKeys() throws -> PairedKeys? {
        guard let device = try keys.deviceKey(), let channel = try keys.channelKey(), let publicKeys = try keys.publicKeys() else { return nil }
        return PairedKeys(device: device, presence: session, channel: channel, publicKeys: publicKeys)
    }
}

/// The device key as RemoteKit signs with it: `pair`, `attach`, the relay's proofs.
struct DeviceStatementSigner: StatementSigner, Sendable {
    let key: any DeviceKeySigning
    let publicKey: P256.Signing.PublicKey

    init(_ key: any DeviceKeySigning) throws {
        guard let publicKey = PublicKeys.signingKey(fromBase64URL: Base64URL.encode(key.publicKeyDER)) else {
            throw RemoteKitError("device key", "not a P-256 key in SPKI DER")
        }
        self.key = key
        self.publicKey = publicKey
    }

    func sign(_ data: Data) throws -> Data {
        let signature = try key.sign(data)
        guard let ecdsa = try? P256.Signing.ECDSASignature(rawRepresentation: signature), publicKey.isValidSignature(ecdsa, for: data) else {
            throw RemoteKitError("device key", "a signature that is not 64 raw bytes by this key")
        }
        return signature
    }

    var relaySigner: RelaySigner {
        let key = key
        return RelaySigner(publicKey: publicKey, sign: { try key.sign($0) })
    }
}

extension PairingPublicKeys {
    /// The claim's `device`, from the four public halves Keys/ made, each read back by RemoteKit.
    func description(of phone: PhoneDescription) throws -> DeviceDescription {
        guard let device = PublicKeys.signingKey(fromBase64URL: Base64URL.encode(self.device)),
              let presence = PublicKeys.signingKey(fromBase64URL: Base64URL.encode(self.presence)),
              let channel = PublicKeys.channelKey(fromBase64URL: Base64URL.encode(self.channel)),
              let record = PublicKeys.agreementKey(fromBase64URL: Base64URL.encode(self.record))
        else { throw RemoteKitError("pair", "a public key RemoteKit does not read") }
        return DeviceDescription(
            name: phone.name, model: phone.model, system: phone.system, build: phone.build, deviceKey: device, presenceKey: presence,
            channelKey: channel, recordKey: record)
    }
}

extension Attestation {
    /// For the relay's join: App Attest's, or nil for a build without it, which the relay's join does not take.
    var forRelay: RelayAttestation? {
        get throws {
            switch self {
            case let .appAttest(keyID, object):
                guard let id = AttestKeyID(keyID) else { throw KeysError.appAttest(-1) }
                return RelayAttestation(attestation: object, keyId: id)
            case .noneSimulator:
                return nil
            }
        }
    }

    /// For `pair`: the object and key id, or both null from a build without App Attest, which only a throwaway copy's
    /// engine takes (3.3 step 5).
    var forPair: (object: Data?, keyId: String?) {
        get throws {
            switch self {
            case let .appAttest(keyID, object):
                guard AttestKeyID(keyID) != nil else { throw KeysError.appAttest(-1) }
                return (object, keyID)
            case .noneSimulator:
                return (nil, nil)
            }
        }
    }
}

extension PresenceError {
    /// The presence session's refusal in the connection's terms; nil for any other error.
    init?(_ error: any Error) {
        switch error as? KeysError {
        case .sessionNotOpen?, .needsFaceIDAgain?: self = .sessionNotOpen
        case .faceIDNotPassed?: self = .faceIDNotPassed
        default: return nil
        }
    }
}

enum PresenceSignatures {
    /// An attach with both signatures, the presence one asked of the session, which signs asynchronously (it may
    /// show Face ID, 4.3's fallback) where RemoteKit's `AttachClaim.make` signs synchronously. So the claim is made
    /// twice from the same fields: once with throwaway keys, for the exact text RemoteKit writes, which the session
    /// then signs; then with the device key and that signature, which is used only if the text is the same.
    static func attach(
        pairing: PairingID, device: DeviceID, session: SessionID?, received: UInt64?, binding: Data, challenge: Data, build: String, at date: Date,
        deviceKey: any DeviceKeySigning, presence: any PresenceSigning
    ) async throws -> AttachClaim {
        let throwaway = P256.Signing.PrivateKey()
        let draft = try AttachClaim.make(
            pairing: pairing, device: device, session: session, received: received, binding: binding, challenge: challenge, build: build, at: date,
            deviceKey: throwaway, presenceKey: throwaway)
        let text = Data(draft.statement.text.utf8)
        let signature = try await presence.signPresence(text)
        guard let presenceKey = PublicKeys.signingKey(fromBase64URL: Base64URL.encode(try presence.presencePublicKeyDER() ?? Data())) else {
            throw KeysError.missing("Face ID key")
        }
        return try AttachClaim.make(
            pairing: pairing, device: device, session: session, received: received, binding: binding, challenge: challenge, build: build, at: date,
            deviceKey: try DeviceStatementSigner(deviceKey), presenceKey: Signed(text: text, signature: signature, publicKey: presenceKey))
    }

    /// The offer of the presence key that waits to be accepted on the Mac (3.2, #891), signed by the device key and by
    /// the offered key itself, asked of the session as an attach's presence signature is: under the context Face ID
    /// evaluated when this session opened, after the key was made. The text is RemoteKit's (`PresenceKeyOffer.signedText`),
    /// exactly what the engine reads, and is signed before the offer is made with that signature.
    static func offer(
        pairing: PairingID, device: DeviceID, binding: Data, challenge: Data, build: String, at date: Date, deviceKey: any DeviceKeySigning,
        presence: any PresenceSigning
    ) async throws -> PresenceKeyOffer {
        guard let offered = PublicKeys.signingKey(fromBase64URL: Base64URL.encode(try presence.presencePublicKeyDER() ?? Data())) else {
            throw KeysError.missing("Face ID key")
        }
        let text = Data(PresenceKeyOffer.signedText(pairing: pairing, device: device, binding: binding, challenge: challenge, presenceKey: offered, build: build, at: date).utf8)
        let signature = try await presence.signPresence(text)
        return try PresenceKeyOffer.make(
            pairing: pairing, device: device, binding: binding, challenge: challenge, build: build, at: date, deviceKey: try DeviceStatementSigner(deviceKey),
            offeredKey: Signed(text: text, signature: signature, publicKey: offered))
    }

    /// A signature made already, given for exactly the text it was made over.
    private struct Signed: StatementSigner {
        let text: Data
        let signature: Data
        let publicKey: P256.Signing.PublicKey

        func sign(_ data: Data) throws -> Data {
            guard data == text, let ecdsa = try? P256.Signing.ECDSASignature(rawRepresentation: signature), publicKey.isValidSignature(ecdsa, for: data) else {
                throw RemoteKitError("presence key", "the presence signature is not over this text by the presence key")
            }
            return signature
        }
    }
}

/// What reading the pairing record told the launch (#1246): a Mac is paired, none is, or it cannot be known yet.
enum PairingRead: Equatable, Sendable {
    case paired(PairingRecord)
    /// No record: nothing is paired. Or a record that does not read with the phone unlocked, as before: nothing half kept
    /// is used, and the first screen pairs it again.
    case notPaired
    /// The Keychain cannot answer now: the record is `AfterFirstUnlockThisDeviceOnly`, and the phone has not been unlocked
    /// since it started. Nothing is decided from the pairing until it can (`PhoneLink.waitForPairing`).
    case notKnownYet
}

extension PairingStore {
    /// The record, told apart from "nothing paired" and "not known yet" (#1246). The Keychain says which: an item that
    /// cannot be read before the first unlock answers `errSecInteractionNotAllowed` (`KeysError.phoneLocked`), one that is
    /// not there `errSecItemNotFound` (nil). Any answer but a record while `protectedDataAvailable` says false is "not known
    /// yet" too, a failed read or none at all: before the first unlock nothing the phone holds is to be believed gone, and
    /// an unpaired phone loses nothing by being found unpaired once it is unlocked. With the phone unlocked, a read that
    /// fails is tried once more (it may have been locked between the read and the look), then taken for none, as before.
    func read(protectedDataAvailable: () -> Bool) -> PairingRead {
        var tries = 0
        while true {
            tries += 1
            do {
                if let record = try load() { return .paired(record) }
                // Looked at after the read, so that a phone that locked during it counts as locked.
                return protectedDataAvailable() ? .notPaired : .notKnownYet
            } catch {
                if case KeysError.phoneLocked = error { return .notKnownYet }
                guard protectedDataAvailable() else { return .notKnownYet }
                if tries >= 2 { return .notPaired }
            }
        }
    }
}

/// A launch's reads of the pairing record while it waits for it (#1246), with a way out of "not known yet" (#1254).
///
/// The Keychain says `errSecInteractionNotAllowed` (`KeysError.phoneLocked`) before the phone's first unlock, and
/// `PairingStore.read` takes that for "not known yet" whatever iOS says of protected data, since a lock the phone does not
/// say yet must not be taken for "nothing paired". A Keychain that kept saying so with the phone unlocked would leave pi²
/// on an empty projects list for good. So a read made in front, with protected data available, that still cannot tell is
/// counted and logged, and read again `again` later while pi² stays in front; at `limit` such reads the person is told
/// (`stuck`), and the record is read again only as before: at the unlock and as pi² comes to the foreground. It still
/// fails closed: nothing is decided from a pairing that did not read, so nothing is cleared, removed or registered.
@MainActor
@Observable
final class PairingReads {
    /// How many reads made in front, with protected data available, may find the record not known yet before the person
    /// is told: the first as pi² comes to the front, then three more `again` apart, past any moment's lag between iOS
    /// saying the phone is unlocked and the Keychain reading.
    static let limit = 4
    /// How long after such a read the record is read again, while pi² stays in front and the limit is not reached.
    static let again: Duration = .seconds(2)

    /// The reads made in front with protected data available that could not tell, since the record last read.
    private(set) var refusedInFront = 0
    /// Whether the person is told that the pairing cannot be read: the limit was reached and the record has not read since.
    var stuck: Bool { refusedInFront >= Self.limit }

    @ObservationIgnored private let inFront: @MainActor () -> Bool
    @ObservationIgnored private let wait: Duration
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private let log = Logger(subsystem: "dev.pi2.ios", category: "link")

    #if DEBUG
    /// What became of a read made again later.
    enum Retry: Equatable {
        /// One was set to be made `again` later.
        case due
        /// It is made, now: told just before, so that one it sets in turn is told after.
        case ran
        /// It was not: a newer read came first, or pi² was not in front when it fell due.
        case dropped
    }

    /// A check's hook, told of each read made again as it is set and as it ends, so that a test waits for that rather than
    /// for a time (#1254). Nil outside the phone's tests, and not in a release build at all. A hook only records, and calls
    /// nothing back: one that started a read from inside it would replace the read it is told of, which would still run.
    @ObservationIgnored var whenRetry: (@MainActor (Retry) -> Void)?
    #endif

    init(inFront: @escaping @MainActor () -> Bool = { UIApplication.shared.applicationState == .active }, again: Duration = PairingReads.again) {
        self.inFront = inFront
        wait = again
    }

    /// Reads the record from `store`. One that cannot tell, read in front with protected data available, is counted, and
    /// `readAgain` is called `again` later while the count is below the limit, if pi² is still in front then.
    func read(_ store: any PairingStore, protectedDataAvailable: () -> Bool, readAgain: @escaping @MainActor () -> Void) -> PairingRead {
        let read = store.read(protectedDataAvailable: protectedDataAvailable)
        retry?.cancel()
        retry = nil
        guard read == .notKnownYet else {
            refusedInFront = 0
            return read
        }
        // Only what the Keychain answered while iOS said unlocked and pi² was in front, the person looking at it, counts.
        guard inFront(), protectedDataAvailable() else { return read }
        refusedInFront += 1
        let count = refusedInFront
        if count < Self.limit {
            log.error("The Keychain says the phone is locked while iOS says it is unlocked: the pairing is not read (\(count, privacy: .public) of \(Self.limit, privacy: .public)).")
            let wait = wait
            retry = Task { [weak self] in
                try? await Task.sleep(for: wait)
                guard let self else { return }
                // Only while pi² is still in front: once it has left, the next read is the one its return makes.
                guard !Task.isCancelled, self.inFront() else {
                    #if DEBUG
                    self.whenRetry?(.dropped)
                    #endif
                    return
                }
                #if DEBUG
                self.whenRetry?(.ran)
                #endif
                readAgain()
            }
            #if DEBUG
            whenRetry?(.due)
            #endif
        } else if count == Self.limit {
            log.fault("The pairing still cannot be read with the phone unlocked: the person is told. Nothing is removed.")
        }
        return read
    }
}

/// The pairing record where Keys/ keeps what the phone keeps of the Mac (3.2): `keepMacRecord`, in the Keychain beside
/// the keys, `AfterFirstUnlockThisDeviceOnly`. One place, so that `PhoneKeyring.wipe()` (an unpairing, the Mac's signed
/// revocation, pairing again) removes the record with the keys, and no record outlives its keys or keys their record.
struct KeychainPairingStore: PairingStore {
    let keys: PhoneKeys

    /// The record, nil when there is none. Throws `KeysError.phoneLocked` while the phone has not been unlocked since it
    /// started (the Keychain's `errSecInteractionNotAllowed`), which `read(protectedDataAvailable:)` tells from none.
    func load() throws -> PairingRecord? {
        guard let data = try keys.macRecord() else { return nil }
        return try PairingRecord.decoded(from: data)
    }

    /// Kept as `PairingRecord.encoded()` writes it, the form the service extension reads (`PushMacRecord`).
    func save(_ record: PairingRecord) throws {
        try keys.keepMacRecord(try record.encoded())
    }

    func delete() throws {
        try keys.keychain.delete(.macRecord)
    }
}
