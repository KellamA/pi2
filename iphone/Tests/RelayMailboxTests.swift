
import CryptoKit
import Foundation
import RemoteKit
import Testing
@testable import pi2

/// The relay's mailbox both ways against the local relay itself (#1207; docs/iphone.md 5.3, 10): the phone pairs through
/// the relay, the Mac leaves it, and what the person writes then goes sealed into the Mac's mailbox; the Mac comes back,
/// takes it, opens it with the device key's and the session's presence signatures as the engine checks them, and leaves
/// its receipt in the phone's mailbox, which the phone takes, keeps and acknowledges, and the Outbox is settled. Run only
/// when `PI2_RELAY` names the local relay (`TEST_RUNNER_PI2_RELAY=ws://127.0.0.1:<port>/v1` for xcodebuild).
@MainActor
@Suite(.serialized, .enabled(if: TestPlaces.relay != nil, "PI2_RELAY names no local relay"))
struct RelayMailboxTests {
    private static func routes() -> Routes {
        var routes = Routes()
        routes.homeFinder = nil
        var options = RelayOptions()
        options.backoff = RelayBackoff(first: 200, longest: 2_000)
        options.answerWithin = 20_000
        routes.relayOptions = options
        return routes
    }

    @Test func theOutboxGoesThroughTheMailboxAndItsReceiptComesBack() async throws {
        let url = try #require(TestPlaces.relay)
        let mac = TestMac()
        try await mac.joinRelay(url)
        defer { mac.stop() }
        let keys = MemoryKeyStore(), pairingStore = MemoryPairingStore()
        let typed = mac.typed
        let record = try await PairingExchange(
            payload: try mac.payload(relay: url.absoluteString, addresses: []), keyStore: keys, attester: StandInAttester(), store: pairingStore,
            phone: .test, routes: Self.routes()
        ).run(showDigits: { typed.push($0) }, reaching: { _ in })
        let pairing = try #require(PairingID(record.pairing)), device = try #require(DeviceID(record.device))
        let software = try #require(keys.software)

        // The Mac leaves the relay: what the phone writes now waits for it in its mailbox.
        mac.stop()
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        defer { try? folder.remove() }
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        let outbox = Outbox(store: store)
        let written = try outbox.add("submit", ["id": 9, "text": "This waits in the mailbox"])

        let connection = try RemoteConnection(record: record, keys: try #require(try keys.keys()), keyStore: keys, store: pairingStore, routes: Self.routes())
        connection.backoff = RelayBackoff(first: 100, longest: 500)
        connection.mailboxSettle = .milliseconds(100)
        connection.mailboxRetry = .seconds(1)
        let mailbox = PhoneMailbox(store: store, outbox: outbox, recordKey: { software.record })
        connection.mailbox = mailbox
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(90) { if case .inMailbox = outbox.items.first?.state { true } else { false } }, "\(connection.connection)")

        // The Mac comes back, as pi² Remote does: takes its mailbox, opens what the phone left, leaves its receipt.
        let client = try RelayClient(relay: url, role: .mac(pairing), build: RelayBuild("200")!, signer: RelaySigner(mac.relayKey))
        let ready = Inbox<Bool>()
        Task {
            await client.start()
            for await event in client.events {
                if case .macReady = event { ready.push(true) }
            }
        }
        defer { Task { await client.stop() } }
        #expect(try await ready.next(within: .seconds(30)) == true)
        let taken = try await client.take { Set($0.items.map(\.id)) }
        let handed = try #require(taken.items.first { $0.id.text == written.id })
        #expect(handed.presence == false)
        let opened = try SealedItem.openRequest(
            handed.item, at: ItemAddress(pairing: pairing, reader: .mac, id: handed.id), readerKey: mac.recordKey, writer: device,
            writerRecordKey: software.record.publicKey, deviceKey: software.device.publicKey, presenceKey: software.softwarePresence.key.publicKey)
        #expect(opened.method == "submit" && opened.params["text"]?.stringValue == "This waits in the mailbox")

        let receiptID = ItemID.random()
        let receipt = try MacItem.make(
            kind: "receipt", body: .object([("nonce", .string(written.id)), ("method", .string("submit")), ("outcome", .string("done"))]),
            pairing: pairing, device: device, id: receiptID, identity: mac.identity)
        let sealed = try SealedItem.seal(
            receipt.plaintext, to: ItemAddress(pairing: pairing, reader: .device(device), id: receiptID), readerKey: software.record.publicKey,
            writerKey: mac.recordKey)
        #expect(try await client.put(sealed, id: receiptID, to: .device(device)) == .stored)

        // The phone takes it on the relay's `mail`, keeps it, and the Outbox is settled.
        #expect(await Wait.until(60) { outbox.items.isEmpty })
        #expect(mailbox.counts.receipts == 1 && mailbox.counts.dropped == 0)
        // Acknowledged: a second take by the Mac finds its own mailbox empty, and the phone's is taken again empty.
        #expect(try await client.take { Set($0.items.map(\.id)) }.items.isEmpty)
    }
}
