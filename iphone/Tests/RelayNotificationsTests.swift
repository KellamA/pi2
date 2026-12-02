import CryptoKit
import EngineKit
import Foundation
import PiModels
import RemoteKit
import Testing
@testable import pi2

/// A notification button's answer against the relay itself (#691; docs/iphone.md 10, 7): the phone pairs through the
/// local relay (the same way `RelayPairingTests` does), attaches, and a button's answer reaches the Mac over it; then,
/// the Mac still connected but the answer sent while the Mac's session is closed, what the phone put in the Mac's
/// mailbox is taken there and opens and verifies, with the device key's and the session's presence signatures — the
/// check the engine makes of a mailbox item (4.3). Run only when `PI2_RELAY` names the local relay
/// (`TEST_RUNNER_PI2_RELAY=ws://127.0.0.1:<port>/v1` for xcodebuild).
@MainActor
@Suite(.serialized, .enabled(if: TestPlaces.relay != nil, "PI2_RELAY names no local relay"))
struct RelayNotificationsTests {
    static var relay: URL? { TestPlaces.relay }

    private static func routes() -> Routes {
        var routes = Routes()
        routes.homeFinder = nil
        var options = RelayOptions()
        options.backoff = RelayBackoff(first: 200, longest: 2_000)
        options.answerWithin = 20_000
        routes.relayOptions = options
        return routes
    }

    /// Pairs the phone with a test Mac through the local relay, with no address but the relay's.
    private func paired() async throws -> (TestMac, PairingRecord, MemoryKeyStore, MemoryPairingStore) {
        let url = try #require(Self.relay)
        let mac = TestMac(rules: TestMac.Rules(answersNeeds: true))
        try await mac.joinRelay(url)
        let keys = MemoryKeyStore(), store = MemoryPairingStore()
        let payload = try mac.payload(relay: url.absoluteString, addresses: [])
        let typed = mac.typed
        let record = try await PairingExchange(payload: payload, keyStore: keys, attester: StandInAttester(), store: store, phone: .test, routes: Self.routes())
            .run(showDigits: { typed.push($0) }, reaching: { _ in })
        return (mac, record, keys, store)
    }

    @Test func aButtonsAnswerGoesOverTheRelayAndToTheMailbox() async throws {
        let (mac, record, keys, store) = try await paired()
        defer { mac.stop() }
        let device = try #require(mac.state.withLock { $0.paired.first })
        let phoneKeys = try #require(try keys.keys())

        // Attached over the relay, the engine's cards in front of the phone.
        let connection = try RemoteConnection(record: record, keys: phoneKeys, keyStore: keys, store: store, routes: Self.routes())
        connection.backoff = RelayBackoff(first: 100, longest: 500)
        let session = AppSession()
        session.start(connection.transport(), as: .connecting)
        connection.start()
        #expect(await Wait.until(90) { connection.connection == .connected(.relay, relayReachable: true) })
        #expect(await Wait.until(90) { !session.engine.needs.isEmpty && session.engine.needs.first { $0.kind == "approval" } != nil })

        // **Deny** on the recorded approval's notification: the answer over the relay, the engine's, taken.
        let approval = try #require(session.engine.needs.first { $0.kind == "approval" })
        var taken: Set<String> = []
        // The notice as the service extension recorded it when it verified the push (#1084).
        let records = PushNoticeMemory()
        let token = try #require(PushNoticeToken.make())
        let pairing = PushNoticePairing.of(pairing: record.pairing, device: record.device)
        try records.keep(
            PushNoticeRecord(pairing: pairing, item: "item", need: approval.id, kind: "approval", whole: true, projectId: approval.projectId,
                             conversationId: approval.conversationId, kept: Date()),
            as: token)
        await PushActions.run(
            PushResponse(
                action: PushCategories.Action.deny.rawValue,
                userInfo: [PushUserInfo.need: approval.id, PushUserInfo.kind: "approval", PushUserInfo.notice: token,
                           PushUserInfo.projectId: approval.projectId ?? "", PushUserInfo.conversationId: approval.conversationId],
                reply: nil),
            session: session, isOpen: { true }, outbox: nil, mailbox: nil, records: records, pairing: { pairing }, takeAway: { taken = $0 },
            faceIDWithin: .seconds(2), cardWithin: .seconds(30))
        #expect(mac.state.withLock { $0.requests.contains("inbox.decide") || $0.requests.contains("needs.answer") },
                "the answer reached the engine over the relay")
        #expect(taken == [approval.id])

        // While the Mac's session is closed, an answer waits sealed in the Mac's mailbox at the relay, and opens and
        // verifies there with both signatures (4.3) — the session's own presence key, as on the channel.
        let presence = try #require(try keys.software?.softwarePresence, "the pairing's presence key")
        let phoneRecord = P256.KeyAgreement.PrivateKey()
        let ends = PushMailbox.Ends(
            pairing: try #require(PairingID(record.pairing)), device: device, macRecordKey: mac.recordKey.publicKey, recordKey: phoneRecord,
            deviceKey: phoneKeys.device, presence: presence)
        guard case .success(let item) = OutboxItem.make("inbox.decide", ["id": "n-1", "decision": "once"], at: Date()) else {
            throw TestError("the Outbox did not take the answer")
        }
        let courier = PushMailbox(ends: { ends }, put: { sealed, id, presenceMark in
            guard let answer = await connection.putInMailbox(sealed, id: id, presence: presenceMark, within: .seconds(20)), answer else {
                throw RemoteKitError("mailbox", "the relay would not take it")
            }
        })
        await #expect(courier.deliver(item) == .inMailbox)
        try await mac.takeMailbox()
        let handed = try #require(mac.mailItems.withLock { $0 }.first(where: { $0.id.text == item.id }))
        #expect(handed.presence == item.widens)
        let opened = try SealedItem.openRequest(
            handed.item, at: ItemAddress(pairing: try #require(PairingID(record.pairing)), reader: .mac, id: handed.id),
            readerKey: mac.recordKey, writer: device, writerRecordKey: phoneRecord.publicKey,
            deviceKey: try #require(PublicKeys.signingKey(fromBase64URL: Base64URL.encode(phoneKeys.device.publicKeyDER))),
            presenceKey: presence.key.publicKey)
        #expect(opened.method == "inbox.decide")
        #expect(opened.params["decision"]?.stringValue == "once")
        #expect(opened.params["id"]?.stringValue == "n-1")
    }

    /// The phone's push token through the relay itself (#1203; docs/iphone.md 5.3, 7): the connection gives it as the
    /// relay comes ready, and a push the Mac asks for this phone is then sent to it. With the relay's stand-in for Apple's
    /// service on (`PUSH_STAND_IN=on`, as `scripts/relay-protocol-test --remote` starts it), the push comes out of it to
    /// this phone's token and environment, sealed, and opens with this phone's keys; without it, the relay has no push key
    /// and answers `unavailable`, which it says only once it holds a token. Once the phone unpairs here, the relay has
    /// dropped the token with its slot, and no push goes.
    @Test func thePhonesTokenReachesTheRelayAndTheMacsPushGoesToIt() async throws {
        let (mac, record, keys, store) = try await paired()
        defer { mac.stop() }
        let device = try #require(mac.state.withLock { $0.paired.first })
        let phoneKeys = try #require(try keys.keys())
        let software = try #require(keys.software)
        let pairing = try #require(PairingID(record.pairing))
        let deviceToken = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        let token = TestDeviceToken(deviceToken)
        let apple = StandInApple(relay: try #require(Self.relay))
        let before = await apple.taken()

        let connection = try RemoteConnection(
            record: record, keys: phoneKeys, keyStore: keys, store: store, routes: Self.routes(),
            pushTokens: PushTokenSource(deviceToken: { token.data }, environment: .development))
        connection.backoff = RelayBackoff(first: 100, longest: 500)
        connection.start()
        #expect(await Wait.until(90) { connection.connection == .connected(.relay, relayReachable: true) })

        // An alert as pi² Remote seals it for this device, with the collapse id it works out.
        let body = try JSON.parse(#"{"v":1,"type":"need","category":"pi2.approval","title":"Forge needs approval","body":"bash: npm test","whole":true}"#)
        let sealed = try PushSealing.seal(
            body, kind: .alert, pairing: pairing, device: device, deviceRecordKey: software.record.publicKey, recordKey: mac.recordKey,
            identity: mac.identity)
        let collapse = try PushSealing.collapse("need:n-1", pairing: pairing, device: device, recordKey: mac.recordKey, deviceRecordKey: software.record.publicKey)
        let push = RelayPush.sealed(device: device, kind: .alert, sealed: sealed, collapse: collapse)
        // The token goes as the relay comes ready, a moment after the connection says so: asked until it holds one.
        var answer: RelayPushAnswer?
        let noToken = RelayPushAnswer.refused(try #require(RelayWhy(word: "no-token")))
        for _ in 0..<100 {
            answer = try await mac.push(push)
            if answer != noToken { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        if let before {
            #expect(answer == .sent, "the relay sends it to the phone's token: \(String(describing: answer))")
            let taken = await apple.taken() ?? []
            #expect(taken.count == before.count + 1, "one push reaches Apple's stand-in")
            let last = try #require(taken.last)
            #expect(last.token == ConnectionTests.hex(deviceToken) && last.environment == "development", "to the token and the environment the phone gave")
            let opened = try PushSealing.open(
                try #require(last.sealed), pairing: pairing, device: device, recordKey: software.record, macRecordKey: mac.recordKey.publicKey,
                identityKey: mac.identity.publicKey)
            #expect(opened.kind == .alert && opened.body == body, "sealed for this phone, and it opens as the Mac wrote it")
        } else {
            #expect(answer == .refused(.unavailable), "with no push key, the relay holds the token and has no way to send: \(String(describing: answer))")
        }

        // iOS takes the token away while paired (#1188): the relay is told to drop it (`dropToken`), and the Mac's push
        // finds none; given again, it goes to it again.
        token.data = nil
        var dropped: RelayPushAnswer?
        for _ in 0..<100 {
            dropped = try await mac.push(push)
            if dropped == noToken { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        #expect(dropped == noToken, "the relay dropped the token: \(String(describing: dropped))")
        token.data = deviceToken
        var again: RelayPushAnswer?
        for _ in 0..<100 {
            again = try await mac.push(push)
            if again != noToken { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        #expect(again == answer, "and holds it again once given: \(String(describing: again))")

        // Unpaired here: the leave removes the phone's slot at the relay, its token with it.
        #expect(await connection.unpairHere())
        let after = await apple.taken()
        let gone = try await mac.push(push)
        #expect(gone != .sent && gone != .refused(.unavailable), "no token for a phone that left: \(gone)")
        #expect(await apple.taken()?.count == after?.count, "and nothing reaches Apple's stand-in")
    }

    /// A Live Activity's token through the relay itself (#1204; docs/iphone.md 7, relay/README.md "Live Activities"): the
    /// connection gives it as the relay comes ready, under the activity's id, and the Mac's push of the activity's numbers
    /// is then sent to it: with the stand-in for Apple's service on, it comes out of it at the activity's token and
    /// environment, as a Live Activity push with the numbers alone; without, the relay has no push key and answers
    /// `unavailable`. Once the activity ends here, the relay drops its token, and the Mac's next push finds none.
    @Test func anActivitysTokenReachesTheRelayAndTheMacsActivityPushGoesToIt() async throws {
        let (mac, record, keys, store) = try await paired()
        defer { mac.stop() }
        let device = try #require(mac.state.withLock { $0.paired.first })
        let phoneKeys = try #require(try keys.keys())
        let activity = ItemID.random()
        let apns = ConnectionTests.hex(Data((0..<32).map { _ in UInt8.random(in: 0...255) }))
        let tokens = LiveActivityTokens()
        tokens.give(apns, for: activity.text)
        let apple = StandInApple(relay: try #require(Self.relay))
        let before = await apple.taken()

        let connection = try RemoteConnection(
            record: record, keys: phoneKeys, keyStore: keys, store: store, routes: Self.routes(),
            pushTokens: PushTokenSource(deviceToken: { nil }, environment: .development),
            activityTokens: ActivityTokenSource(tokens: tokens, environment: .development))
        connection.backoff = RelayBackoff(first: 100, longest: 500)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(90) { connection.connection == .connected(.relay, relayReachable: true) })

        // The numbers as the engine counts them, and pi² Remote passes them on.
        let numbers = try #require(ActivityNumbers(working: 2, needs: 1, finished: 3, at: Int64((Date().timeIntervalSince1970 * 1000).rounded())))
        let push = RelayPush.activity(device: device, activity: activity, event: .update, numbers: numbers)
        let noToken = RelayPushAnswer.refused(try #require(RelayWhy(word: "no-token")))
        // The token goes as the relay comes ready, a moment after the connection says so: asked until it holds one.
        var answer: RelayPushAnswer?
        for _ in 0..<100 {
            answer = try await mac.push(push)
            if answer != noToken { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        if let before {
            #expect(answer == .sent, "the relay sends it to the activity's token: \(String(describing: answer))")
            let taken = await apple.taken() ?? []
            #expect(taken.count == before.count + 1, "one push reaches Apple's stand-in")
            let last = try #require(taken.last)
            #expect(last.token == apns && last.environment == "development", "to the token and the environment the phone gave for the activity")
            #expect(last.pushType == "liveactivity" && last.topic?.hasSuffix(".push-type.liveactivity") == true, "as a Live Activity push: \(String(describing: last.topic))")
            #expect(last.numbers == [2, 1, 3, numbers.at], "the numbers alone")
        } else {
            #expect(answer == .refused(.unavailable), "with no push key, the relay holds the token and has no way to send: \(String(describing: answer))")
        }

        // The activity ends: the relay drops its token, and the Mac's next push finds none.
        tokens.end(activity.text)
        #expect(await Wait.until(30) { tokens.ended.isEmpty }, "the relay took the drop")
        let after = await apple.taken()
        let gone = try await mac.push(push)
        #expect(gone == noToken, "no token for an activity that ended: \(gone)")
        #expect(await apple.taken()?.count == after?.count, "and nothing reaches Apple's stand-in")
    }
}

/// The local relay's stand-in for Apple's service (`relay/test/protocol/worker.ts`), read at `/pushes`: only with
/// `PUSH_STAND_IN=on`; nil from a relay without it.
struct StandInApple {
    struct Taken {
        let environment: String
        let token: String
        let sealed: Data?
        /// `apns-topic` and `apns-push-type`, as posted.
        var topic: String? = nil
        var pushType: String? = nil
        /// A Live Activity push's `content-state`: working, needs, finished and at, in that order, if it holds exactly those.
        var numbers: [Int64]? = nil
    }

    let base: URL

    init(relay: URL) {
        var parts = URLComponents(url: relay, resolvingAgainstBaseURL: false)!
        parts.scheme = "http"
        parts.path = "/pushes"
        base = parts.url!
    }

    func taken() async -> [Taken]? {
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        guard let (data, response) = try? await session.data(from: base), (response as? HTTPURLResponse)?.statusCode == 200,
              case let .array(items)? = try? JSON.parse(data) else { return nil }
        return items.map { item in
            let payload = item["payload"]?.stringValue.flatMap { try? JSON.parse(Data($0.utf8)) }
            let state = payload?["aps"]?["content-state"]
            let numbers = ["working", "needs", "finished", "at"].compactMap { state?[$0]?.integerValue }
            return Taken(
                environment: item["environment"]?.stringValue ?? "", token: item["token"]?.stringValue ?? "",
                sealed: payload?["sealed"]?.stringValue.flatMap { Base64URL.decode($0) },
                topic: item["headers"]?["apns-topic"]?.stringValue, pushType: item["headers"]?["apns-push-type"]?.stringValue,
                numbers: state?.keys?.count == 4 && numbers.count == 4 ? numbers : nil)
        }
    }
}

/// A test's own failure.
private struct TestError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}
