import CryptoKit
import Foundation
import RemoteKit

/// What carries an Outbox item into the Mac's mailbox at the relay (docs/iphone.md 5.3), as a notification action's
/// answer goes while the Mac is away (#691, section 7 step 4): the request sealed for the Mac's record key with the
/// phone's, and signed inside by the phone's device key and by the presence key of the session the person's tap opened
/// (4.3) — the two signatures the engine takes a mailbox item on. The Mac takes it when it next connects and writes a
/// receipt either way; the Outbox's entry says where the answer stands (`inMailbox`), and how long the Mac may still
/// take it is the item's lifetime (an hour for one that widens reach, a day for any other, 4.3).
///
/// The Outbox's general relay courier is `MailboxCourier` (#1207); this one carries the answers of notification actions,
/// through `Outbox.send(through:)`, which marks what went, and marks each item it is handed as one for the mailbox alone
/// before the put (`putsInMailbox`, `OutboxItem.mailbox`): a put may be stored at the relay with its answer lost, and the
/// same item sent again on the channel, which carries no nonce, would run twice. Where nothing of the item left the phone
/// (no keys, a new Face ID key waiting, not sealed, the relay not ready, a put refused before it was sent) it answers
/// `notCarried`, so that the item is not pinned to the mailbox for nothing; `notReady` where the put found no relay
/// ready, which stops the round, so that no other item is marked and waits for the relay too (#1254). Its wait for the
/// relay is `ready`, which the Outbox's round calls before it marks each item (`readyToPut`, #1254, item 63): an item iOS
/// cuts pi² off from during that wait keeps no mark, and still goes on the channel. It keeps no state of its own.
struct PushMailbox: OutboxCourier {
    /// What one item needs, read as it is sent: the pairing's two ends and the three keys that write for them.
    struct Ends: Sendable {
        let pairing: PairingID
        let device: DeviceID
        /// The Mac's record key: what the item is sealed for.
        let macRecordKey: P256.KeyAgreement.PublicKey
        /// The phone's record key: what seals it, authenticated mode.
        let recordKey: P256.KeyAgreement.PrivateKey
        let deviceKey: any DeviceKeySigning
        /// The session's presence signatures (`PresenceSession`): throws `KeysError.sessionNotOpen` outside one.
        let presence: any PresenceSigning
    }

    private let ends: @MainActor () async -> Ends?
    /// Waits for the relay to be ready, within its limit: whether it is.
    private let ready: @MainActor () async -> Bool
    private let put: @MainActor (_ item: Data, _ id: ItemID, _ presence: Bool) async throws -> Void
    /// Whether each presence signature asks Face ID, read from the session itself (`link.keyring.session`), not through
    /// `ends`, whose key reads can fail (#1254, item 64); nil when it cannot be read, which counts as yes. Without it,
    /// read through `ends`, a failed read counting as yes too.
    private let mode: (@MainActor () -> Bool?)?

    init(
        ends: @escaping @MainActor () async -> Ends?,
        ready: @escaping @MainActor () async -> Bool = { true },
        mode: (@MainActor () -> Bool?)? = nil,
        put: @escaping @MainActor (_ item: Data, _ id: ItemID, _ presence: Bool) async throws -> Void
    ) {
        self.ends = ends
        self.ready = ready
        self.mode = mode
        self.put = put
    }

    /// Why nothing went, in words the Outbox's stopped round keeps; the item stays, to go again.
    static let unreachable = "pi²'s relay can't be reached, so your answer waits on this iPhone for now."
    /// Why nothing went while a new Face ID key waits to be accepted on the Mac.
    static let keyWaits = "Your new Face ID key waits to be accepted on your Mac, so your answer waits on this iPhone until then."

    /// What `put` throws when nothing went to the relay (it was not ready, or the request was refused before it was
    /// sent): the item is not carried, and keeps no mark. Anything else `put` throws may have reached the relay.
    struct NotSent: Error, Equatable {}

    var putsInMailbox: Bool { true }

    /// Every item, one handed to the mailbox before among them: it goes only this way, or the general courier's.
    func carries(_ item: OutboxItem) -> Bool { true }

    /// In fallback, the answer pressed and any other item just asked for are eligible in Outbox order (#1254, item 64).
    /// Read before each item and again after waiting for the relay. An unknown mode counts as asking.
    func putsAskFaceID() async -> Bool {
        if let mode { return mode() ?? true }
        return await ends()?.presence.asksFaceIDEachSignature ?? true
    }

    /// The relay not ready within `ready`'s wait: the round stops before the mark, with the words `notReady` gives.
    func readyToPut() async -> String? {
        await ready() ? nil : Self.unreachable
    }

    func deliver(_ item: OutboxItem) async -> OutboxDelivery { await deliver(item, faceIDUntil: nil) }

    func deliver(_ item: OutboxItem, faceIDUntil: ContinuousClock.Instant?) async -> OutboxDelivery {
        guard let ends = await ends() else { return .notCarried(Self.unreachable) }
        // A presence key made after Face ID was enrolled again signs nothing the Mac takes until the person accepts it
        // there (3.2, #891). Put in the mailbox, the item would be marked as there and its notification taken away, and
        // the Mac would refuse it unseen: it stays here instead, to go once the key is accepted (#1077). A key that
        // cannot be read counts as waiting, as for an attach.
        if (try? ends.presence.presenceKeyWaits()) != false { return .notCarried(Self.keyWaits) }
        let sealed: Data
        let id: ItemID
        do {
            // The item's id is its nonce (OutboxItem.make made it once, 16 bytes base64url): the engine takes the
            // request once, however many times the item is put or handed over.
            guard let itemID = ItemID(item.id), let params = try? JSON.parse(Data(item.params.utf8)) else {
                return .notCarried(Self.unreachable)
            }
            id = itemID
            // The presence signature is asked of the session, which signs asynchronously (4.3): the item is made
            // twice from the same fields, first with throwaway keys for the exact text, then with the device key's
            // signature and the session's (`PresenceSignatures.attach`'s way) — the same `at`, so that the two
            // statements are the same text.
            let at = Date()
            let throwaway = P256.Signing.PrivateKey()
            let draft = try RequestItem.make(
                method: item.method, params: params, pairing: ends.pairing, device: ends.device, id: id, at: at,
                deviceKey: throwaway, presenceKey: throwaway)
            let text = Data(draft.statement.text.utf8)
            let prompt = faceIDUntil.map { PresencePromptPermission.mailbox(until: $0) } ?? .none
            let signature = try await ends.presence.signPresence(text, prompt: prompt)
            let signed = try RequestItem.make(
                method: item.method, params: params, pairing: ends.pairing, device: ends.device, id: id, at: at,
                deviceKey: DeviceStatementSigner(ends.deviceKey),
                presenceKey: Presigned(text: text, signature: signature, publicKey: try presenceKey(ends.presence)))
            // Padded to one of the mailbox's sizes (#1254), and sealed for the Mac's record key, authenticated by the
            // phone's (5.3).
            sealed = try SealedItem.seal(
                MailboxPadding.padded(signed.plaintext), to: ItemAddress(pairing: ends.pairing, reader: .mac, id: id),
                readerKey: ends.macRecordKey, writerKey: ends.recordKey)
        } catch {
            // Not signed or not sealed: nothing left the phone.
            return .notCarried(Self.unreachable)
        }
        do {
            try await put(sealed, id, item.widens)
            return .inMailbox
        } catch is NotSent {
            // The relay not ready at the put (gone since `ready`), or none: no other item would go now (#1254). The round
            // stops here, and the item's mark is taken back.
            return .notReady(Self.unreachable)
        } catch {
            // It may be stored at the relay, its answer lost: it stays marked for the mailbox alone.
            return .unreachable(Self.unreachable)
        }
    }

    private func presenceKey(_ presence: any PresenceSigning) throws -> P256.Signing.PublicKey {
        guard let der = try presence.presencePublicKeyDER(),
              let key = PublicKeys.signingKey(fromBase64URL: Base64URL.encode(der)) else {
            throw KeysError.missing("Face ID key")
        }
        return key
    }
}

/// A presence signature made already, given for exactly the text it was made over, as `RequestItem.make` asks.
struct Presigned: StatementSigner {
    let text: Data
    let signature: Data
    let publicKey: P256.Signing.PublicKey

    func sign(_ data: Data) throws -> Data {
        guard data == text, let ecdsa = try? P256.Signing.ECDSASignature(rawRepresentation: signature),
              publicKey.isValidSignature(ecdsa, for: data) else {
            throw RemoteKitError("presence key", "the presence signature is not over this text by the presence key")
        }
        return signature
    }
}
