
import CryptoKit
import EngineKit
import Foundation
import Network
import Observation
import RemoteKit
import Synchronization
import Testing
@testable import pi2

/// The connection after pairing (docs/iphone.md 3.4, 4.3, 5.8; #680), between the phone's `RemoteConnection` and a Mac
/// made of real RemoteKit over loopback TCP: attach with both signatures, the Mac's identity checked against what pairing
/// kept, the engine's lines carried to EngineKit's client from the recorded session, a resume on a new channel, and
/// each refusal as the contract says, the relay's words among them.
@MainActor
@Suite(.serialized)
struct ConnectionTests {
    struct PairedPhone {
        let mac: TestMac
        let keys: MemoryKeyStore
        let store: MemoryPairingStore
        let record: PairingRecord
    }

    static func paired(_ rules: TestMac.Rules = TestMac.Rules()) async throws -> PairedPhone {
        let mac = TestMac()
        let keys = MemoryKeyStore(), store = MemoryPairingStore()
        let record = try await PairingTests.pairForSetup(mac, keys: keys, store: store)
        mac.rules.withLock { $0 = rules }
        return PairedPhone(mac: mac, keys: keys, store: store, record: record)
    }

    /// The pairing tests' paths, with room in the relay client for every event an in-memory relay can bring at once
    /// (#1273). The relays of these tests (`PassingRelay` above all) pass the Mac's lines with no network between: the
    /// recorded session the test Mac sends at an attach is some 800 lines, 1.2 MB, at once. A runner busy enough that the
    /// relay path reads none of them for a while would have the client drop what passes its buffer, close the socket and
    /// open another (`RelayOptions.eventBuffer`, as it is meant to), and a test counting sockets, attaches or requests
    /// would count one more. What a dropped socket does is tested where it is meant to be (`aDropTheClientCouldNot…`).
    static func routes() -> Routes {
        var routes = PairingTests.routes()
        routes.relayOptions.eventBuffer = inMemoryRelayEvents
        return routes
    }

    static let inMemoryRelayEvents = 100_000

    static func connection(_ paired: PairedPhone, routes: Routes = ConnectionTests.routes()) throws -> RemoteConnection {
        let connection = try RemoteConnection(record: paired.record, keys: try #require(try paired.keys.keys()), keyStore: paired.keys, store: paired.store, routes: routes)
        connection.backoff = RelayBackoff(first: 100, longest: 400)
        return connection
    }

    static func isConnected(_ connection: RemoteConnection) -> Bool {
        if case .connected = connection.connection { true } else { false }
    }

    /// What is wrong with the presence key's signatures, if anything: each must be over an attach, one for each channel
    /// whose proof the Mac sent (its challenge, which the Mac keeps before sending), and every attach the Mac read must be
    /// among them. One signature for one attempt, and one more for each attempt the phone gave up and made again on a new
    /// channel (an answer later than 3.4's ten seconds, on a runner that stalls). An attach given up on may never reach
    /// the Mac (a reset under a stall loses it, #910), so the count is not the Mac's.
    static func presenceSignedOncePerChannel(_ paired: PairedPhone) throws -> String? {
        let signed = try #require(paired.keys.software).softwarePresence.signed.withLock { $0 }
        let (challenges, attaches) = paired.mac.state.withLock { state in
            (Set(state.challenges.map(Base64URL.encode)), state.attaches.map { Data($0.statement.text.utf8) })
        }
        var seen = Set<String>()
        for text in signed {
            guard let fields = try? JSONSerialization.jsonObject(with: text) as? [String: Any], fields["kind"] as? String == "attach",
                  let challenge = fields["challenge"] as? String else { return "signed what is not an attach" }
            guard challenges.contains(challenge) else { return "signed an attach for a challenge the Mac never sent" }
            guard seen.insert(challenge).inserted else { return "signed twice for one channel" }
        }
        guard attaches.allSatisfy(signed.contains) else { return "an attach the Mac read was not signed by the presence key" }
        return nil
    }

    @Test func attachesAndCarriesTheEngine() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        let app = AppSession()
        app.start(connection.transport(), as: .connecting)
        #expect(connection.connection == .connecting)
        connection.start()
        defer { connection.stop() }

        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: false) }, "connected straight to the Mac's address; the relay is not reachable here")
        #expect(await Wait.until { !app.engine.projects.isEmpty }, "the client reads the recorded session's greeting over the channel")
        #expect(app.engine.status == .connected)
        #expect(await Wait.until { app.engine.projects.count == 2 })
        #expect(app.engine.projects.map(\.name).sorted() == ["Demo project", "Demo project 2"], "\(app.engine.projects.map(\.name))")

        // The attach the Mac checked: both signatures, this channel, its challenge, a fresh session.
        let attach = try #require(paired.mac.state.withLock { $0.attaches.first })
        #expect(attach.session == nil && attach.received == nil)
        let kept = try #require(paired.keys.software)
        let presence = try P256.Signing.ECDSASignature(rawRepresentation: attach.presence)
        #expect(kept.softwarePresence.publicKey.isValidSignature(presence, for: Data(attach.statement.text.utf8)), "the presence key signed the attach")
        #expect(try Self.presenceSignedOncePerChannel(paired) == nil, "once, and nothing else")

        // A request goes over the channel and its answer comes back, as from the engine.
        let orchestrator = try #require(app.engine.projects.first { $0.name == "Demo project" }?.conversation)
        app.engine.openConversation(orchestrator)
        #expect(await Wait.until { app.engine.open[orchestrator]?.items.isEmpty == false })
        #expect(paired.mac.state.withLock { $0.requests.contains("conversation.open") })
    }

    @Test func anAttachMadeAgainIsSignedAgain() async throws {
        // The Mac reads the first attach and closes the channel unanswered, as the phone sees an answer later than its ten
        // seconds: it attaches afresh on a new channel, and the presence key signs that attach too, once.
        let paired = try await Self.paired(TestMac.Rules(unanswered: 1))
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: false) })
        let attaches = paired.mac.state.withLock { $0.attaches }
        // Two at least: a runner that stalls may make the phone give up another.
        #expect(attaches.count >= 2 && attaches.allSatisfy { $0.session == nil }, "no session was attached before, so each is fresh")
        #expect(attaches.first?.binding != attaches.last?.binding, "the next on a new channel")
        #expect(try Self.presenceSignedOncePerChannel(paired) == nil)
        #expect((paired.keys.software?.softwarePresence.signed.withLock { $0.count } ?? 0) >= 2, "the one made again is signed again")
    }

    @Test func resumesTheSessionOnANewChannel() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        let app = AppSession()
        let transport = connection.transport()
        app.start(transport, as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { !app.engine.projects.isEmpty })
        // Every line the Mac sent has come, so that the count the resume names is the whole of it.
        #expect(await Wait.until { transport.received > 0 && Int(transport.received) == paired.mac.sentInSession })
        let had = transport.received

        paired.mac.dropChannels()
        #expect(await Wait.until { paired.mac.state.withLock { $0.attachedCount } == 2 }, "the phone attaches again on a new channel")
        let resume = try #require(paired.mac.state.withLock { $0.attaches.last })
        let first = try #require(paired.mac.state.withLock { $0.attaches.first })
        #expect(resume.session != nil, "with the session to resume")
        #expect(resume.received == had, "and the count of lines it had")
        #expect(resume.binding != first.binding && resume.challenge != first.challenge, "a new signature, over this channel and this challenge")
        #expect(await Wait.until { Self.isConnected(connection) })
        #expect(connection.transport() === transport, "the same session, so the same transport: no new greeting")
        #expect(app.engine.status == .connected)

        paired.mac.sendEvent(#"{"event":"pi2-test","n":1}"#)
        #expect(await Wait.until { transport.received == had + 1 }, "lines go on in the resumed session")
    }

    @Test func aSessionTheMacCannotResumeStartsAfresh() async throws {
        let paired = try await Self.paired(TestMac.Rules(resumes: false))
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        let first = connection.transport()
        let app = AppSession()
        app.start(first, as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { !app.engine.projects.isEmpty })
        paired.mac.dropChannels()
        #expect(await Wait.until { first.ended != nil }, "resume: false ends the session's transport, as an engine that restarted")
        let next = connection.transport()
        #expect(next !== first)
        app.start(next, as: .connecting)
        #expect(await Wait.until { next.received > 0 && app.engine.status == .connected }, "the next session's greeting comes on its own transport")
    }

    // MARK: - The phone's own lines across a drop (#939)

    /// A phone attached through `paired`'s Mac, its client reading the session: the app, the transport and the connection.
    static func attached(_ paired: PairedPhone) async throws -> (AppSession, ChannelTransport, RemoteConnection) {
        let connection = try Self.connection(paired)
        let app = AppSession()
        let transport = connection.transport()
        app.start(transport, as: .connecting)
        connection.start()
        #expect(await Wait.until { !app.engine.projects.isEmpty && app.engine.status == .connected })
        return (app, transport, connection)
    }

    /// What came of a message sent, once something has.
    @MainActor final class Outcome {
        var value: EngineSession<MessageField>.SubmitOutcome?
        func callAsFunction() -> EngineSession<MessageField>.SubmitOutcome? { value }
    }

    /// Sends `text` with `EngineSession.submit`, as the message field does, and gives back its outcome once it has one.
    static func submit(_ text: String, through app: AppSession) -> Outcome {
        let outcome = Outcome()
        Task { outcome.value = await app.engine.submit(text, to: 1, steer: false) }
        return outcome
    }

    @Test func aLineCutMidwayIsSentAgainOnTheResumedChannel() async throws {
        // The channel drops after the first part of a message too long for one transport message went: the Mac never had
        // it whole, and never counted it. The session resumes, and the message is sent again on the new channel.
        let paired = try await Self.paired(TestMac.Rules(cutLines: 1, takesMessages: true))
        defer { paired.mac.stop() }
        let (app, transport, connection) = try await Self.attached(paired)
        defer { connection.stop() }

        let outcome = Self.submit(String(repeating: "a long message ", count: 20_000), through: app)
        #expect(await Wait.until { outcome() != nil }, "the call is answered, not left waiting until the session ends")
        #expect(outcome() == .sent)
        let (cut, attached, submits) = paired.mac.state.withLock { ($0.cut, $0.attachedCount, $0.submits) }
        #expect(cut == 1, "the first copy was cut part way")
        #expect(attached == 2 && connection.transport() === transport, "and the session resumed, on the same transport")
        #expect(submits.count == 1, "the copy sent again is the one the Mac took")
        #expect(app.engine.lastError == nil)
    }

    @Test func aLineTakenWholeButNotCountedIsSentAgainAndTakenOnce() async throws {
        // The Mac took the message whole, then the channel dropped before its ack: the phone cannot know it arrived, so
        // it sends it again, with the same request id, and the engine gives it the submission it already has.
        let paired = try await Self.paired(TestMac.Rules(dropAfterTaking: 1, takesMessages: true))
        defer { paired.mac.stop() }
        let (app, transport, connection) = try await Self.attached(paired)
        defer { connection.stop() }

        let outcome = Self.submit("hello across a drop", through: app)
        #expect(await Wait.until { outcome() != nil })
        #expect(outcome() == .sent)
        let (submits, submissions) = paired.mac.state.withLock { ($0.submits, $0.submissions) }
        #expect(submits.count == 2 && Set(submits).count == 1, "sent twice, with one request id: \(submits)")
        #expect(submissions.count == 1, "and taken once")
        #expect(connection.transport() === transport)
    }

    @Test func aLineTheMacCountedIsNotSentAgain() async throws {
        // The Mac acknowledged the message before the channel dropped: its answer comes on the resumed channel, and the
        // message is not sent again.
        let paired = try await Self.paired(TestMac.Rules(dropAfterAcking: 1, takesMessages: true))
        defer { paired.mac.stop() }
        let (app, _, connection) = try await Self.attached(paired)
        defer { connection.stop() }

        let outcome = Self.submit("counted before the drop", through: app)
        #expect(await Wait.until { outcome() != nil })
        #expect(outcome() == .sent)
        #expect(paired.mac.state.withLock { ($0.submits.count, $0.attachedCount) } == (1, 2), "sent once, answered on the resumed channel")
    }

    @Test func aLineCutEveryTimeGoesBackToTheField() async throws {
        // A Mac that cuts the message every time (a line pi² Remote cuts for its budget, #908): the phone tries three
        // times, then gives up, and the message goes back to the field with why.
        let paired = try await Self.paired(TestMac.Rules(cutLines: 100, takesMessages: true))
        defer { paired.mac.stop() }
        let (app, transport, connection) = try await Self.attached(paired)
        defer { connection.stop() }

        let outcome = Self.submit(String(repeating: "too long for this Mac ", count: 20_000), through: app)
        #expect(await Wait.until { outcome() != nil })
        #expect(outcome() == .refused, "refused, so that the message field gives the text back")
        #expect(paired.mac.state.withLock { ($0.cut, $0.submits.count) } == (EngineSession<MessageField>.cutTries, 0))
        #expect(app.engine.lastError?.contains("dropped") == true, "\(app.engine.lastError ?? "no words")")
        #expect(connection.transport() === transport && app.engine.status == .connected, "the session goes on")
    }

    @Test func homeIsFoundByItsTagAlone() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var routes = ConnectionTests.routes()
        routes.homeFinder = TagFinder(endpoint: paired.mac.endpoint, advertised: HomeTag.tag(key: paired.mac.homeKey, pairing: paired.mac.pairing, date: Date()))
        // No address kept, so only the finder can reach the Mac.
        var record = paired.record
        record.addresses = []
        let connection = try RemoteConnection(record: record, keys: try #require(try paired.keys.keys()), keyStore: paired.keys, store: paired.store, routes: routes)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.home, relayReachable: false) })

        let mac = try record.mac()
        #expect(BonjourHomeFinder.recognises(version: "2", tag: HomeTag.tag(key: mac.homeKey, pairing: mac.pairing, date: Date()), homeKey: mac.homeKey, pairing: mac.pairing))
        #expect(!BonjourHomeFinder.recognises(version: "2", tag: HomeTag.tag(key: mac.homeKey, pairing: .random(), date: Date()), homeKey: mac.homeKey, pairing: mac.pairing), "another pairing's tag is another Mac")
        #expect(!BonjourHomeFinder.recognises(version: "2", tag: HomeTag.tag(key: .random(), pairing: mac.pairing, date: Date()), homeKey: mac.homeKey, pairing: mac.pairing), "a tag under another home key, as a revoked phone's, is not this Mac's")
        #expect(!BonjourHomeFinder.recognises(version: "1", tag: HomeTag.tag(key: mac.homeKey, pairing: mac.pairing, date: Date()), homeKey: mac.homeKey, pairing: mac.pairing))
        #expect(!BonjourHomeFinder.recognises(version: "2", tag: nil, homeKey: mac.homeKey, pairing: mac.pairing))
    }

    @Test func theMacsNewHomeKeyIsKeptAndNeverReachesTheEngine() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        #expect(paired.record.homeKey == Base64URL.encode(paired.mac.homeKey.rawRepresentation), "the home key from paired is kept")
        let connection = try Self.connection(paired)
        let app = AppSession()
        let transport = connection.transport()
        app.start(transport, as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { Int(transport.received) == paired.mac.sentInSession && transport.received > 0 })
        let had = transport.received
        let key = paired.mac.newHomeKey()
        #expect(await Wait.until { (try? paired.store.load())?.homeKey == Base64URL.encode(key.rawRepresentation) }, "a new key is kept in place of the old")
        #expect(transport.received == had, "and is no line of the engine's")

        // The next search on the network goes by the new key's tag.
        paired.mac.dropChannels()
        #expect(await Wait.until { paired.mac.state.withLock { $0.attachedCount } == 2 })
        let mac = try #require(try paired.store.load()).mac()
        #expect(BonjourHomeFinder.recognises(version: "2", tag: HomeTag.tag(key: key, pairing: mac.pairing, date: Date()), homeKey: mac.homeKey, pairing: mac.pairing))
    }

    @Test func aMacWithAnotherIdentityGetsNoAttach() async throws {
        let paired = try await Self.paired(TestMac.Rules(proofKey: P256.Signing.PrivateKey()))
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.problem == .macNotProved })
        #expect(!Self.isConnected(connection))
        #expect(paired.mac.state.withLock { $0.attaches.isEmpty }, "nothing signed is sent to it")
        #expect(try paired.store.load() != nil, "and nothing is forgotten")
    }

    @Test func aReplayedAttachIsRefused() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        connection.start()
        #expect(await Wait.until { Self.isConnected(connection) })
        connection.stop()
        let captured = try #require(paired.mac.state.withLock { $0.attachLines.first })

        // Whoever holds the phone's channel key (in the Keychain, not the Secure Enclave) makes a new channel and sends
        // the attach it saw before: it names another channel's binding and challenge.
        let keys = try #require(paired.keys.software)
        let mac = try paired.record.mac()
        let link = try await TCPLink.connect(to: paired.mac.endpoint, within: .seconds(10))
        let handshake = try ChannelHandshake.connection(initiator: true, pairing: mac.pairing, device: mac.device, channelKey: keys.channel, remoteChannelKey: mac.channelKey)
        let channel = try await OpenChannel.open(handshake, over: link, path: .direct)
        _ = try await channel.nextLine(within: .seconds(10))
        let refusedBefore = paired.mac.state.withLock { $0.refusedAttaches }
        try channel.send(line: captured)
        #expect(try await channel.nextLine(within: .seconds(10)) == nil, "no attached: the channel closes")
        #expect(paired.mac.state.withLock { $0.refusedAttaches } == refusedBefore + 1)
        #expect(paired.mac.state.withLock { $0.attachedCount } == 1)
    }

    @Test func aRevokedDeviceReadsNothingAndForgetsNothing() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var routes = Self.routes()
        // The relay is absent; this tests the Mac's unsigned rejection, not the wait for relay readiness.
        routes.relayWithin = .milliseconds(200)
        let connection = try Self.connection(paired, routes: routes)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { Self.isConnected(connection) })
        paired.mac.revoke(try #require(DeviceID(paired.record.device)))
        paired.mac.dropChannels()
        #expect(await Wait.until { if case .outOfReach = connection.connection { true } else { false } }, "its handshake fails: out of reach")
        try await Task.sleep(for: .seconds(1))
        #expect(paired.mac.state.withLock { $0.attachedCount } == 1, "never attached again")
        #expect(try paired.store.load() != nil && (try paired.keys.keys()) != nil, "a revocation not signed by the Mac is no revocation: nothing is forgotten")
    }

    @Test func theMacsSignedRevocationUnpairs() async throws {
        let paired = try await Self.paired(TestMac.Rules(revokeWithLine: true))
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        connection.start()
        #expect(await Wait.until { connection.connection == .notPaired })
        #expect(connection.unpaired)
        #expect(try paired.store.load() == nil, "the record is deleted")
        #expect(try paired.keys.keys() == nil, "and the keys")
    }

    @Test func aRevocationSignedByAnotherKeyIsNotBelieved() async throws {
        let paired = try await Self.paired(TestMac.Rules(revokeWithLine: true, revocationKey: P256.Signing.PrivateKey()))
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { paired.mac.state.withLock { $0.attaches.count } >= 2 }, "it tries again, as after any channel that misbehaved")
        #expect(connection.connection != .notPaired)
        #expect(try paired.store.load() != nil && (try paired.keys.keys()) != nil)
    }

    @Test(arguments: [Refusal.Reason.update, .suspended, .presence])
    func aRefusalThatTryingAgainCannotHelpStopsIt(reason: Refusal.Reason) async throws {
        let paired = try await Self.paired(TestMac.Rules(refuse: reason))
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.problem == ConnectionProblem(reason) })
        try await Task.sleep(for: .seconds(1))
        #expect(paired.mac.state.withLock { $0.attaches.count } == 1, "and it does not try again by itself")
        #expect(try paired.store.load() != nil)

        // The person's word: it tries again.
        paired.mac.rules.withLock { $0.refuse = nil }
        connection.tryAgain()
        #expect(await Wait.until { Self.isConnected(connection) })
    }

    @Test func theClockRule() async throws {
        // The Mac's clock three minutes ahead: the attach's `at`, by the phone's clock, is outside the two minutes.
        let paired = try await Self.paired(TestMac.Rules(clockAhead: 180))
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.problem == .clock })
        try await Task.sleep(for: .seconds(1))
        #expect(paired.mac.state.withLock { $0.attaches.count } == 1, "each refusal counts towards a suspension: no retry by itself")

        // Within the two minutes, it attaches.
        paired.mac.rules.withLock { $0.clockAhead = 90 }
        connection.tryAgain()
        #expect(await Wait.until { Self.isConnected(connection) })
    }

    /// A new presence key that waits to be accepted on the Mac (#891): offered, never attached with. Told it waits, the
    /// phone stops and says to accept it on the Mac, offers it again only at the person's word, and attaches under it at
    /// once when the Mac answers it accepted.
    @Test func aKeyThatWaitsIsOfferedAndNeverAttachedWith() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let software = try #require(paired.keys.software)
        software.softwarePresence.waiting.withLock { $0 = true }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.problem == .presenceKeyWaits })
        try await Task.sleep(for: .seconds(1))
        let (offers, attaches) = paired.mac.state.withLock { ($0.offers, $0.attaches) }
        #expect(offers.count == 1 && attaches.isEmpty, "one offer, no attach, and no retry by itself: \(offers.count) offers, \(attaches.count) attaches")
        let offer = try #require(offers.first)
        #expect(offer.presenceKey.derRepresentation == software.softwarePresence.publicKey.derRepresentation, "it offers the presence key the session signs with")
        #expect(software.softwarePresence.signed.withLock { $0 } == [Data(offer.statement.text.utf8)], "signed by it, under the session, over the offer's text alone")

        // The person's word: offered again, and still not attached with.
        connection.tryAgain()
        #expect(await Wait.until { paired.mac.state.withLock { $0.offers.count } == 2 })
        #expect(await Wait.until { connection.problem == .presenceKeyWaits })
        #expect(paired.mac.state.withLock { $0.attaches.isEmpty }, "no attach while the key waits")

        // Accepted on the Mac: the next offer is answered so, and the phone attaches at once, under the new key.
        paired.mac.rules.withLock { $0.offers = .accepted }
        connection.tryAgain()
        #expect(await Wait.until { Self.isConnected(connection) })
        #expect(paired.mac.state.withLock { ($0.offers.count, $0.attaches.count) } == (3, 1))
        #expect(try software.softwarePresence.presenceKeyWaits() == false, "the key no longer waits")
        // The attach after the offer carries the offered key's signature: the engine leaves uncounted only an attach the
        // waiting key signed, and here the one key the phone holds is the one it offered.
        let (lastOffer, attach) = try #require(paired.mac.state.withLock { state in state.offers.last.flatMap { offer in state.attaches.first.map { (offer, $0) } } })
        #expect(attach.isPresenceSigned(by: lastOffer.presenceKey), "the attach is signed by the key the phone offered")
    }

    @Test func aWaitingMarkThatCannotBeReadIsOfferedFirst() async throws {
        // The phone cannot tell whether its key waits: it offers before it attaches, which costs nothing if the Mac uses
        // the key already (`presenceKeyAccepted`), and attaches under that same key.
        let paired = try await Self.paired(TestMac.Rules(offers: .accepted))
        defer { paired.mac.stop() }
        let software = try #require(paired.keys.software)
        software.softwarePresence.waitingUnreadable.withLock { $0 = true }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { Self.isConnected(connection) })
        let (offers, attaches) = paired.mac.state.withLock { ($0.offers, $0.attaches) }
        #expect(offers.count == 1 && attaches.count == 1, "one offer, then one attach: \(offers.count) offers, \(attaches.count) attaches")
        let offer = try #require(offers.first), attach = try #require(attaches.first)
        #expect(attach.isPresenceSigned(by: offer.presenceKey) && offer.presenceKey.derRepresentation == software.softwarePresence.publicKey.derRepresentation)
    }

    @Test func anOfferEndedWithNoWordStopsTrying() async throws {
        // A refused offer counts towards suspending the device: one that ends with no word is not tried again by itself.
        let paired = try await Self.paired(TestMac.Rules(offers: .nothing))
        defer { paired.mac.stop() }
        try #require(paired.keys.software).softwarePresence.waiting.withLock { $0 = true }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.problem == .presenceKeyNotTaken })
        try await Task.sleep(for: .seconds(1))
        #expect(paired.mac.state.withLock { ($0.offers.count, $0.attaches.count) } == (1, 0))
        // It is how the Mac answers when another new key already waits there (the engine gives that refusal no reason):
        // that key is not this phone's, so the words say to refuse it, never to accept it.
        let words = ConnectionProblem.presenceKeyNotTaken.words
        #expect(words.contains("refuse it there") && words.contains("not this iPhone's") && !words.contains("accept"), "\(words)")
    }

    /// An answer the phone does not read, a link that drops with no answer and no `bye`, or none within ten seconds, may
    /// hide a refusal that counted: not offered again by itself. Nothing came back, so the words say only to try again,
    /// never to refuse the key the Mac shows, which may be this phone's own (#1016).
    @Test(arguments: [TestMac.OfferAnswer.unreadable, .dropped, .silent])
    func anOfferWithNoAnswerIsNotOfferedAgain(answer: TestMac.OfferAnswer) async throws {
        let paired = try await Self.paired(TestMac.Rules(offers: answer))
        defer { paired.mac.stop() }
        try #require(paired.keys.software).softwarePresence.waiting.withLock { $0 = true }
        var routes = Self.routes()
        // Silence still has to expire; unreadable answers and dropped links can use the normal guard.
        if case .silent = answer { routes.presenceOfferWithin = .seconds(1) }
        let connection = try Self.connection(paired, routes: routes)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.problem == .presenceKeyNoAnswer }, "\(String(describing: connection.problem))")
        try await Task.sleep(for: .seconds(1))
        #expect(paired.mac.state.withLock { ($0.offers.count, $0.attaches.count) } == (1, 0), "one offer, no attach, no retry")
        let words = ConnectionProblem.presenceKeyNoAnswer.words
        #expect(words.contains("nothing came back") && words.contains("Tap Try again") && !words.contains("refuse") && !words.contains("accept"), "\(words)")
    }

    /// The Mac's refusals of an offer (#891): each reason stops the phone with its own words, and it does not try again by
    /// itself. `presence` there is a key that waits, this one or another made before it.
    @Test(arguments: [(Refusal.Reason.update, ConnectionProblem.update), (.suspended, .suspended), (.clock, .clock), (.presence, .presenceKeyWaits)])
    func anOfferRefusedWithAReasonIsToldItsWords(reason: Refusal.Reason, problem: ConnectionProblem) async throws {
        let paired = try await Self.paired(TestMac.Rules(offers: .refused(reason)))
        defer { paired.mac.stop() }
        try #require(paired.keys.software).softwarePresence.waiting.withLock { $0 = true }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.problem == problem })
        #expect(connection.problem?.words.isEmpty == false)
        try await Task.sleep(for: .seconds(1))
        #expect(paired.mac.state.withLock { ($0.offers.count, $0.attaches.count) } == (1, 0), "one offer, no attach, no retry")
    }

    @Test func aKeyThatDoesNotWaitIsNeverOffered() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { Self.isConnected(connection) })
        #expect(paired.mac.state.withLock { ($0.offers.count, $0.attaches.count) } == (0, 1), "it attaches, and offers nothing")
    }

    @Test func noSessionNoAttach() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        try #require(paired.keys.software).softwarePresence.open.withLock { $0 = false }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.problem == .faceID(.sessionNotOpen) })
        #expect(paired.mac.state.withLock { $0.attaches.isEmpty }, "no attach without the presence signature")
    }

    /// With a slow link, each of the phone's sends waits first, as its writer does on a loaded runner: `stop` returns,
    /// the session's loop ends, and the Mac's lines still coming fail to open on the channel ended with `bye`, all before
    /// `sessionEnd` has gone. None of it may close the link under it (#888).
    @Test(arguments: [false, true])
    func theSessionsEndIsSaid(slowLink: Bool) async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var routes = ConnectionTests.routes()
        if slowLink { routes.dialer = SlowDialer() }
        let connection = try Self.connection(paired, routes: routes)
        connection.start()
        #expect(await Wait.until { Self.isConnected(connection) })
        connection.stop()
        #expect(await Wait.untilAsync { paired.mac.state.withLock { $0.sessionEnds } == 1 }, "sessionEnd on the channel (4.5)")
        #expect({ if case .outOfReach = connection.connection { true } else { false } }())
    }

    // MARK: - A relay that lies

    @Test(arguments: ["left", "removed", "not-listed", "deleted", "unknown-pairing"])
    func aRelaysStopIsShownAndNothingIsForgotten(word: String) async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var routes = ConnectionTests.routes()
        let relay = LyingRelay(.refuse(word))
        routes.relayConnector = relay
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let connection = try RemoteConnection(record: record, keys: try #require(try paired.keys.keys()), keyStore: paired.keys, store: paired.store, routes: routes)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.problem == .relaySaid(word) }, "the relay's word is shown")
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: false) }, "and the home path still reaches the Mac")
        #expect(try paired.store.load() != nil && (try paired.keys.keys()) != nil, "nothing is forgotten, wiped or paired again on the relay's word")
        #expect(relay.connections.withLock { $0 } == 1, "the relay is not asked again until the next start")
    }

    @Test(arguments: [#"{"anotherMac":{}}"#, #"{"held":{"device":"dev_AQEBAQEBAQEBAQEBAQEBAQ","until":1800000001000}}"#, #"{"left":{"device":"dev_AQEBAQEBAQEBAQEBAQEBAQ"}}"#])
    func aMacsNoticeSentToThePhoneIsNotBelieved(lie: String) async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var routes = ConnectionTests.routes()
        var options = RelayOptions()
        options.backoff = RelayBackoff(first: 50, longest: 100)
        routes.relayOptions = options
        let relay = LyingRelay(.readyThenSay(lie))
        routes.relayConnector = relay
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let connection = try RemoteConnection(record: record, keys: try #require(try paired.keys.keys()), keyStore: paired.keys, store: paired.store, routes: routes)
        connection.start()
        defer { connection.stop() }
        // A notice no relay sends a phone: the client takes the relay for broken and connects again, no more.
        #expect(await Wait.untilAsync { relay.connections.withLock { $0 } >= 3 })
        #expect(await Wait.until { Self.isConnected(connection) })
        #expect(connection.problem == nil)
        #expect(try paired.store.load() != nil && (try paired.keys.keys()) != nil)
    }

    // MARK: - Unpairing here: the relay told whether the Mac is reachable or not (3.6, #1087)

    /// A connection whose relay is `relay`, for unpairing, with `leaveWithin` for the leave, and the push token
    /// `pushTokens` gives (none unless given).
    static func relayed(
        _ paired: PairedPhone, relay: any RelayConnector, leaveWithin: Duration = .seconds(10), pushTokens: PushTokenSource? = nil,
        relayOptions: RelayOptions? = nil, activityTokens: ActivityTokenSource? = nil
    ) throws -> RemoteConnection {
        var routes = ConnectionTests.routes()
        routes.relayConnector = relay
        routes.leaveWithin = leaveWithin
        if let relayOptions {
            routes.relayOptions = relayOptions
            routes.relayOptions.eventBuffer = Self.inMemoryRelayEvents
        }
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        return try RemoteConnection(
            record: record, keys: try #require(try paired.keys.keys()), keyStore: paired.keys, store: paired.store, routes: routes,
            pushTokens: pushTokens ?? PushTokenSource(deviceToken: { nil }, environment: nil),
            activityTokens: activityTokens ?? ActivityTokenSource(tokens: LiveActivityTokens(), environment: nil))
    }

    /// Whether the leave the relay was given carries a notice the Mac believes: the device key's, over the leave text for
    /// this pairing, this device and the Mac's identity key (remotekit.md, "The leave notice").
    static func noticeVerifies(_ text: String, paired: PairedPhone, deviceKey: P256.Signing.PublicKey) throws -> Bool {
        let object = try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        let leave = try #require(object["leave"] as? [String: Any])
        let at = try #require((leave["at"] as? NSNumber)?.int64Value)
        let noticeText = try #require(leave["notice"] as? String)
        let notice = try #require(Base64URL.decode(noticeText))
        let mac = try paired.record.mac()
        return RelayLeft(device: mac.device, at: at, notice: notice).verified(pairing: mac.pairing, identityKey: mac.identityKey, deviceKey: deviceKey, now: at) != nil
    }

    @Test func unpairingWithNoRelayConnectionOpensOneForTheLeave() async throws {
        // The phone offline until now, or a session that never reached the relay: no relay connection is ready, and one
        // is opened for the leave alone, before the device key that signs it is deleted.
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.readyThenLeave)
        let connection = try Self.relayed(paired, relay: relay)
        let deviceKey = try #require(paired.keys.software).device.publicKey
        #expect(relay.connections.withLock { $0 } == 0, "not started: nothing reached the relay")

        let told = await connection.unpairHere()
        #expect(told, "the relay answered the leave")
        let leaves = relay.leaves.withLock { $0 }
        #expect(leaves.count == 1 && relay.connections.withLock { $0 } == 1, "one connection, one leave: \(leaves.count)")
        let leave = try #require(leaves.first)
        #expect(try Self.noticeVerifies(leave, paired: paired, deviceKey: deviceKey), "signed for the Mac by the device key")
        #expect(connection.connection == .notPaired)
        #expect(try paired.store.load() == nil && (try paired.keys.keys()) == nil, "and only then the keys and the record are deleted")
    }

    @Test func unpairingTellsTheRelayOnTheSessionsConnection() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.readyThenLeave)
        let connection = try Self.relayed(paired, relay: relay)
        let deviceKey = try #require(paired.keys.software).device.publicKey
        connection.start()
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: true) }, "the relay says it is ready")

        #expect(await connection.unpairHere())
        #expect(relay.connections.withLock { $0 } == 1, "the session's own connection carried it")
        let leaves = relay.leaves.withLock { $0 }
        #expect(leaves.count == 1)
        let leave = try #require(leaves.first)
        #expect(try Self.noticeVerifies(leave, paired: paired, deviceKey: deviceKey))
        #expect(try paired.store.load() == nil && (try paired.keys.keys()) == nil)
    }

    @Test func aLeaveTheRelayNeverAnswersIsSaidSoInTime() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.readyThenSilent)
        let connection = try Self.relayed(paired, relay: relay, leaveWithin: .seconds(1))
        connection.start()
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: true) }, "the relay says it is ready")
        let started = ContinuousClock.now
        let told = await connection.unpairHere()
        #expect(ContinuousClock.now - started < .seconds(5), "the wait is bounded: \(ContinuousClock.now - started)")
        #expect(!told, "no answer: the relay is not taken to have been told")
        #expect(relay.leaves.withLock { $0.count } == 1, "the leave went")
        #expect(connection.connection == .notPaired)
        #expect(try paired.store.load() == nil && (try paired.keys.keys()) == nil, "the person's unpairing is done all the same")
    }

    @Test func aRelayOutOfReachIsSaidSoInTime() async throws {
        // Offline: the relay's connection never opens. The leave cannot go, and the caller is told so.
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = UnreachableRelay()
        let connection = try Self.relayed(paired, relay: relay, leaveWithin: .seconds(1))
        let started = ContinuousClock.now
        let told = await connection.unpairHere()
        #expect(ContinuousClock.now - started < .seconds(5), "the wait is bounded: \(ContinuousClock.now - started)")
        #expect(!told)
        #expect(relay.connections.withLock { $0 } >= 1, "it tried")
        #expect(connection.connection == .notPaired)
        #expect(try paired.store.load() == nil && (try paired.keys.keys()) == nil)
        // Nothing reaches for the relay once it returned: the client was stopped before the keys went.
        let tries = relay.connections.withLock { $0 }
        try await Task.sleep(for: .seconds(2))
        #expect(relay.connections.withLock { $0 } == tries)
    }

    @Test func aRelayThatStoppedTheSessionsConnectionIsAskedAgainForTheLeave() async throws {
        // The relay refused the session's connection with a word: that client takes no leave, and a new one is opened.
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = RefusingOnceRelay(word: "removed")
        let connection = try Self.relayed(paired, relay: relay)
        connection.start()
        #expect(await Wait.until { connection.problem == .relaySaid("removed") })
        #expect(await connection.unpairHere())
        #expect(relay.connections.withLock { $0 } == 2, "a connection of its own for the leave")
        #expect(relay.leaving.leaves.withLock { $0.count } == 1)
    }

    /// A pairing made with the Mac's relay switch off names the engine's placeholder for its relay (#1169): no relay is
    /// reached for it, neither by the session nor at Unpair, which is not told and does not wait for one (#1188).
    @Test func aPairingWithNoRelayReachesForNoneAndUnpairsAtOnce() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = UnreachableRelay()
        var routes = ConnectionTests.routes()
        routes.relayConnector = relay
        routes.leaveWithin = .seconds(10)
        var record = paired.record
        record.relay = PairedMac.noRelay
        #expect(record.namesNoRelay && !paired.record.namesNoRelay)
        let connection = try RemoteConnection(
            record: record, keys: try #require(try paired.keys.keys()), keyStore: paired.keys, store: paired.store, routes: routes,
            pushTokens: Self.tokens(TestDeviceToken(Self.firstToken)))
        connection.start()
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: false) }, "\(connection.connection)")
        try await Task.sleep(for: .milliseconds(500))
        #expect(relay.connections.withLock { $0 } == 0, "no relay is dialled for the session")

        let started = ContinuousClock.now
        let told = await connection.unpairHere()
        #expect(ContinuousClock.now - started < .seconds(2), "no wait for a relay that does not exist: \(ContinuousClock.now - started)")
        #expect(!told, "no relay was told, as none holds this phone")
        #expect(relay.connections.withLock { $0 } == 0, "nor for the leave")
        #expect(connection.connection == .notPaired)
        #expect(try paired.store.load() == nil && (try paired.keys.keys()) == nil)
    }

    // MARK: - The push token for the relay (#1203)

    static let firstToken = Data(repeating: 0xab, count: 32)
    static let secondToken = Data((0..<32).map { UInt8($0) })

    static func tokens(_ token: TestDeviceToken, environment: RelayPushEnvironment? = .development) -> PushTokenSource {
        PushTokenSource(deviceToken: { token.data }, environment: environment)
    }

    /// The `token` messages a relay was sent, each as its fields exactly (nil for one that is not `token { apns,
    /// environment }` alone), with the connection that carried it.
    static func given(_ tokens: [(text: String, connection: Int)]) -> [(fields: [String: String]?, connection: Int)] {
        tokens.map { token in
            let object = (try? JSONSerialization.jsonObject(with: Data(token.text.utf8))) as? [String: Any]
            let fields = (object?.count == 1 ? object?["token"] : nil) as? [String: Any]
            let strings = fields?.compactMapValues { $0 as? String }
            return (strings?.count == fields?.count ? strings : nil, token.connection)
        }
    }

    static func hex(_ token: Data) -> String { token.map { String(format: "%02x", $0) }.joined() }

    @Test func thePushTokenIsTheDeviceTokenInHexWithTheBuildsEnvironment() {
        #expect(RelayPushToken(deviceToken: Data([0x00, 0x0f, 0xa0, 0xff]), environment: .production).map { [$0.apns, $0.environment.rawValue] } == ["000fa0ff", "production"])
        #expect(RelayPushToken(deviceToken: Self.firstToken, environment: nil) == nil, "a build that names no environment gives no token")
        #expect(RelayPushToken(deviceToken: nil, environment: .development) == nil)
        #expect(RelayPushToken(deviceToken: Data(), environment: .development) == nil)
        // The app's own source: the test host is not paired, so `RemoteNotificationRegistration` holds no token (#1201).
        #expect(PushTokenSource.registration.current() == nil, "unpaired, there is no token to give")
    }

    /// The build the phone names itself by (`PhoneDescription.bundleBuild`): its `CFBundleVersion` when the relay and the
    /// engine read it, else "1", which is said in the log (#1188), with the version as it was, cut, and nothing else.
    @Test func aBuildNumberThatDoesNotReadFallsBackToOneAndSaysSo() {
        var said: [String] = []
        #expect(PhoneDescription.build(of: "42", fellBack: { said.append($0) }) == "42")
        #expect(PhoneDescription.build(of: "1.2.3", fellBack: { said.append($0) }) == "1.2.3")
        #expect(said.isEmpty, "a build that reads is not logged")
        #expect(PhoneDescription.build(of: "202612021234", fellBack: { said.append($0) }) == "1", "twelve digits, as the first TestFlight build had")
        #expect(PhoneDescription.build(of: nil, fellBack: { said.append($0) }) == "1")
        #expect(PhoneDescription.build(of: String(repeating: "9", count: 100), fellBack: { said.append($0) }) == "1")
        #expect(said.count == 3, "each fall back is said")
        #expect(said.first?.contains("\"202612021234\"") == true && said[1].contains("no CFBundleVersion"))
        #expect(said.last?.contains(String(repeating: "9", count: 33)) == false, "the version is cut to 32 characters")
        #expect(RelayBuild(PhoneDescription.bundleBuild) != nil)
    }

    @Test func thePushTokenIsGivenAtEachReadyAndWhenItChanges() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let token = TestDeviceToken(Self.firstToken)
        let connection = try Self.relayed(paired, relay: relay, pushTokens: Self.tokens(token))
        connection.start()
        defer { connection.stop() }
        let first = ["apns": Self.hex(Self.firstToken), "environment": "development"]
        let second = ["apns": Self.hex(Self.secondToken), "environment": "development"]
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 1 }, "given once the relay is ready")
        #expect(Self.given(relay.tokens.withLock { $0 }).map(\.fields) == [first], "the token and the environment, and nothing else")

        // A new socket: given again on it.
        relay.dropAll()
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 2 })
        #expect(Self.given(relay.tokens.withLock { $0 }).map(\.connection) == [1, 2])
        #expect(relay.dropped.withLock { $0 } == 1 && relay.closed.withLock { $0 } == 0, "the relay's drop is not counted as the phone's close")

        // iOS gives a new token: handed on at once, on the same socket.
        token.data = Self.secondToken
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 3 })
        let given = Self.given(relay.tokens.withLock { $0 })
        #expect(given.last?.fields == second && given.last?.connection == 2)

        // The same token again is no change; a socket that stays up is not given it twice.
        token.data = Self.secondToken
        try await Task.sleep(for: .seconds(1))
        #expect(relay.tokens.withLock { $0.count } == 3)

        // The next session (after Face ID again) has a relay connection of its own, given the token as it comes ready.
        connection.stop()
        connection.start()
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 4 })
        #expect(Self.given(relay.tokens.withLock { $0 }).last.map { [$0.fields == second, $0.connection == relay.connections.withLock { $0 }] } == [true, true])
    }

    @Test func noTokenIsGivenWithoutOneOrWithoutAnEnvironment() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        // No token yet (not registered, the demo, or a pairing that ended): nothing, until iOS gives one.
        let relay = PassingRelay(.connected(paired.mac))
        let token = TestDeviceToken(nil)
        let connection = try Self.relayed(paired, relay: relay, pushTokens: Self.tokens(token))
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { if case .connected(_, relayReachable: true) = connection.connection { true } else { false } }, "\(connection.connection)")
        try await Task.sleep(for: .seconds(1))
        #expect(relay.tokens.withLock { $0.isEmpty })
        token.data = Self.firstToken
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 1 }, "given once iOS gives it")
        // The token taken away by iOS while paired: taken back at the relay (#1188), and nothing given in its place.
        token.data = nil
        #expect(await Wait.until { relay.tokenDrops.withLock { $0 } == [1] }, "taken back once")
        relay.dropAll()
        #expect(await Wait.untilAsync { relay.connections.withLock { $0 } == 2 })
        try await Task.sleep(for: .seconds(1))
        #expect(relay.tokens.withLock { $0.count } == 1)
        #expect(relay.tokenDrops.withLock { $0 } == [1], "and not again on the next socket")
        connection.stop()

        // A build that names no push environment gives none, whatever token iOS gave.
        let other = PassingRelay(.connected(paired.mac))
        let unnamed = try Self.relayed(paired, relay: other, pushTokens: Self.tokens(TestDeviceToken(Self.firstToken), environment: nil))
        unnamed.start()
        defer { unnamed.stop() }
        #expect(await Wait.until { if case .connected(_, relayReachable: true) = unnamed.connection { true } else { false } }, "\(unnamed.connection)")
        try await Task.sleep(for: .seconds(1))
        #expect(other.tokens.withLock { $0.isEmpty })
    }

    /// iOS takes the token away while the phone is paired (#1188, from #1241's read): the relay is told to drop the one it
    /// holds, once, on the first socket that takes it, whichever session's; a token given again in its place calls it off.
    /// At the end of a pairing nothing is taken back: the leave drops the token with the phone's slot.
    @Test func aTokenIOSTakesAwayIsTakenBackAtTheRelayOnce() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let token = TestDeviceToken(Self.firstToken)
        let connection = try Self.relayed(paired, relay: relay, pushTokens: Self.tokens(token))
        connection.start()
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 1 })
        token.data = nil
        #expect(await Wait.until { relay.tokenDrops.withLock { $0 } == [1] })
        // Given again, the same token, then taken away again: each once.
        token.data = Self.firstToken
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 2 })
        token.data = nil
        #expect(await Wait.until { relay.tokenDrops.withLock { $0 } == [1, 1] })
        // A new session (a relay connection of its own): the relay dropped it already, so nothing more.
        try await Task.sleep(for: .milliseconds(300))
        connection.stop()
        #expect(await Wait.until { relay.closed.withLock { $0 } == 1 }, "the first session's relay connection is closed")
        connection.start()
        #expect(await Wait.until { relay.connections.withLock { $0 } == 2 })
        #expect(await Wait.until { if case .connected(_, relayReachable: true) = connection.connection { true } else { false } }, "\(connection.connection)")
        try await Task.sleep(for: .seconds(1))
        #expect(relay.tokenDrops.withLock { $0 } == [1, 1] && relay.tokens.withLock { $0.count } == 2)
        connection.stop()

        // Taken away as the pairing ends (the registration forgets it once unpaired): no drop, the leave being enough.
        let leaving = LyingRelay(.readyThenLeave)
        let other = TestDeviceToken(Self.firstToken)
        let unpairing = try Self.relayed(paired, relay: leaving, pushTokens: Self.tokens(other))
        unpairing.start()
        #expect(await Wait.until { leaving.tokens.withLock { $0.count } == 1 })
        #expect(await unpairing.unpairHere())
        other.data = nil
        try await Task.sleep(for: .seconds(1))
        #expect(leaving.tokenDrops.withLock { $0.isEmpty }, "the leave took it off the relay")
    }

    /// The tokens' observation ends with the pairing (#1188, from #1241's read): once the phone is unpairing or revoked, a
    /// new token from iOS is not even read, rather than the observation re-arming at each change for the life of the
    /// connection.
    @Test func theTokensObservationEndsWithThePairing() async throws {
        @MainActor final class Reads { var count = 0 }
        for revoked in [false, true] {
            let paired = try await Self.paired(TestMac.Rules(revokeWithLine: revoked))
            defer { paired.mac.stop() }
            let token = TestDeviceToken(Self.firstToken)
            let reads = Reads()
            let source = PushTokenSource(deviceToken: {
                reads.count += 1
                return token.data
            }, environment: .development)
            let connection = try Self.relayed(paired, relay: LyingRelay(revoked ? .readyThenSilent : .readyThenLeave), pushTokens: source)
            connection.start()
            if revoked {
                #expect(await Wait.until { connection.connection == .notPaired })
            } else {
                #expect(await Wait.until { reads.count >= 1 })
                #expect(await connection.unpairHere())
            }
            let before = reads.count
            token.data = Self.secondToken
            try await Task.sleep(for: .milliseconds(300))
            token.data = Self.firstToken
            try await Task.sleep(for: .milliseconds(300))
            #expect(reads.count == before, "\(revoked ? "revoked" : "unpaired"): read \(reads.count - before) more time(s)")
        }
    }

    @Test func noTokenGoesOnTheLeavesConnectionWhenItComesReadyAfterTheTap() async throws {
        // Unpair tapped as the session starts, before the relay is ready: the session's connection carries the leave, and
        // its `ready`, which comes after the tap, gives no token (#1203's security read).
        //
        // The order is the test's, not the scheduler's (#1682): the relay holds its `ready` until a main-actor task enqueued
        // before the tap releases it, as for the activities' tokens (#1430). `start()` and `unpairHere()` run on the main
        // actor, and `unpairHere` tells the relay path to give none (`give(nil)`) before its first suspension, at the leave;
        // the task runs only then. Without the gate, `start()` then the tap said nothing of when the relay came ready: the
        // path's own task (connect, proof, `ready`, its giver) ran beside the main actor, and a main actor held up between
        // the two lines let the relay come ready and the token go before the tap (#1681's run), which is no send after it:
        // `noTokenIsGivenOnceThePhoneUnpairsNorForTheLeaveAlone` expects that token.
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.readyThenLeave, holdingReady: true)
        let connection = try Self.relayed(paired, relay: relay, pushTokens: Self.tokens(TestDeviceToken(Self.firstToken)))
        @MainActor final class AtRelease { var connection: AppSession.Connection?, readies: [Int]?, tokens: Int? }
        let atRelease = AtRelease()
        connection.start()
        #expect(connection.connection == .connecting, "nothing else has run on the main actor since the start")
        Task { @MainActor in
            // `.outOfReach` with no last seen is what the tap's own `stop()` leaves, after its `give(nil)`; a release that
            // ran before the tap would find `.connecting`, which the runner's first steps leave as it is.
            atRelease.connection = connection.connection
            atRelease.readies = relay.readies.withLock { $0 }
            atRelease.tokens = relay.tokens.withLock { $0.count }
            relay.releaseReady()
        }
        // Called outside `#expect`, so that nothing comes between the task above and the tap.
        let told = await connection.unpairHere()
        #expect(told, "the relay answered the leave")
        #expect(atRelease.connection == .outOfReach(lastSeen: nil), "released after the tap's withdrawal: \(String(describing: atRelease.connection))")
        #expect(atRelease.readies == [] && atRelease.tokens == 0, "no `ready` and no token before it")
        // Once the leave is answered the socket is closed, and a token sent on it after is refused before it is recorded:
        // what `tokens` holds now is all the relay will ever hold, so nothing is waited for.
        #expect(relay.readies.withLock { $0 } == [1], "one `ready`, on the session's connection, after the release")
        #expect(relay.tokens.withLock { $0.isEmpty }, "no token: \(relay.tokens.withLock { $0.map(\.connection) })")
        #expect(relay.leaves.withLock { $0.count } == 1 && relay.connections.withLock { $0 } == 1, "one connection, one leave")
    }

    @Test func noTokenGoesWhenTheLeavesConnectionDropsAndComesBack() async throws {
        // The session's connection was given the token; its socket drops as Unpair is tapped, and the leave waits for the
        // next one, whose `ready` gives no token.
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.readyThenLeave)
        let connection = try Self.relayed(paired, relay: relay, pushTokens: Self.tokens(TestDeviceToken(Self.firstToken)))
        connection.start()
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 1 })
        relay.dropAll()
        #expect(await connection.unpairHere(), "the leave answered on the next socket")
        try await Task.sleep(for: .milliseconds(500))
        #expect(relay.connections.withLock { $0 } == 2 && relay.leaves.withLock { $0.count } == 1)
        #expect(relay.tokens.withLock { $0.map(\.connection) } == [1], "the token went before the tap, and not again after it")
    }

    @Test func noTokenIsGivenOnceThePhoneUnpairsNorForTheLeaveAlone() async throws {
        // Unpairing here: the session's connection was given the token, the leave goes on it, and a token iOS gives after
        // is not handed on.
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.readyThenLeave)
        let token = TestDeviceToken(Self.firstToken)
        let connection = try Self.relayed(paired, relay: relay, pushTokens: Self.tokens(token))
        connection.start()
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 1 })
        #expect(await connection.unpairHere())
        token.data = Self.secondToken
        try await Task.sleep(for: .seconds(1))
        #expect(relay.tokens.withLock { $0.count } == 1 && relay.leaves.withLock { $0.count } == 1)
        #expect(relay.connections.withLock { $0 } == 1)

        // A connection opened for the leave alone (the phone never started one) carries the leave and no token.
        let again = try await Self.paired()
        defer { again.mac.stop() }
        let leaving = LyingRelay(.readyThenLeave)
        let unstarted = try Self.relayed(again, relay: leaving, pushTokens: Self.tokens(TestDeviceToken(Self.firstToken)))
        #expect(await unstarted.unpairHere())
        #expect(leaving.leaves.withLock { $0.count } == 1 && leaving.tokens.withLock { $0.isEmpty })
    }

    /// A relay that refuses the token: it is sent once on that connection, which goes on (the session, the leave), and
    /// again once on the next.
    @Test func aTokenTheRelayRefusesIsSentOnceOnThatConnectionAndAgainOnTheNext() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.refuseTokens("limits"))
        let connection = try Self.relayed(paired, relay: relay, pushTokens: Self.tokens(TestDeviceToken(Self.firstToken)))
        connection.start()
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 1 })
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: true) }, "\(connection.connection)")
        try await Task.sleep(for: .seconds(1))
        #expect(relay.tokens.withLock { $0.map(\.connection) } == [1], "once on that connection")
        #expect(relay.connections.withLock { $0 } == 1 && connection.problem == nil, "which the refusal does not end")
        relay.dropAll()
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 2 })
        try await Task.sleep(for: .seconds(1))
        #expect(relay.tokens.withLock { $0.map(\.connection) } == [1, 2], "and once on the next")
        #expect(Self.isConnected(connection))
        let started = ContinuousClock.now
        #expect(await connection.unpairHere(), "a leave behind it is answered")
        #expect(ContinuousClock.now - started < .seconds(5), "at once: \(ContinuousClock.now - started)")
    }

    /// A relay that never answers the token: it is sent once on that connection; the session and a leave are not held
    /// behind it; the client's own limit (`answerWithin`) takes the socket for dead, and the next is given it once.
    @Test func aTokenTheRelayNeverAnswersIsSentOnceOnEachConnectionAndHoldsNothingUp() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.neverAnswerTokens)
        var options = RelayOptions()
        options.pingEvery = 100
        options.answerWithin = 750
        options.backoff = RelayBackoff(first: 100, longest: 200)
        let connection = try Self.relayed(paired, relay: relay, pushTokens: Self.tokens(TestDeviceToken(Self.firstToken)), relayOptions: options)
        connection.start()
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 1 })
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: true) }, "the session is not held behind it: \(connection.connection)")
        #expect(await Wait.until(30) { relay.connections.withLock { $0 } >= 3 && relay.tokens.withLock { $0.count } >= 3 }, "the unanswered socket is opened again")
        let byConnection = Dictionary(grouping: relay.tokens.withLock { $0 }, by: \.connection)
        #expect(byConnection.values.allSatisfy { $0.count == 1 }, "once on each connection: \(byConnection.mapValues(\.count))")
        #expect(connection.problem == nil && Self.isConnected(connection))
        let started = ContinuousClock.now
        #expect(await connection.unpairHere(), "a leave beside a token waiting for its answer is answered")
        #expect(ContinuousClock.now - started < .seconds(5), "at once: \(ContinuousClock.now - started)")
    }

    /// After the Mac's signed revocation nothing more reaches the relay, a new token from iOS included: `unpair` tells its
    /// relay connections to give none and stops them, and an unpaired connection does not start again. The stop is what
    /// this test shows (#1254): the relay drops the session's socket after the revocation, and a relay path left running
    /// would connect again, signing a hello with the device key of a pairing that ended, and give the token it held at its
    /// `ready`. (`give(nil)` and the end of the token's observation keep the new token from going as well; the count of
    /// connections tells the stop from them.)
    @Test func noTokenIsGivenOnceTheMacRevokedThePhone() async throws {
        let relay = LyingRelay(.readyThenSilent)
        var rules = TestMac.Rules(revokeWithLine: true)
        // The revocation comes once the relay has the token: its connection is up when it does.
        rules.revokeWhen = { relay.tokens.withLock { !$0.isEmpty } }
        let paired = try await Self.paired(rules)
        defer { paired.mac.stop() }
        let token = TestDeviceToken(Self.firstToken)
        let connection = try Self.relayed(paired, relay: relay, pushTokens: Self.tokens(token))
        connection.start()
        #expect(await Wait.until { connection.connection == .notPaired })
        let before = relay.tokens.withLock { $0.count }
        let connections = relay.connections.withLock { $0 }
        #expect(before == 1 && connections == 1, "the token went on the session's connection before the revocation")
        token.data = Self.secondToken
        relay.dropAll()
        // Past the client's first wait before it connects again (a second at most).
        try await Task.sleep(for: .seconds(2))
        #expect(relay.tokens.withLock { $0.count } == before && relay.connections.withLock { $0 } == connections, "nothing more reaches the relay")
        connection.start()
        try await Task.sleep(for: .milliseconds(500))
        #expect(relay.connections.withLock { $0 } == connections, "and an unpaired connection does not start again")
    }

    // MARK: - The Live Activities' tokens for the relay (#1204)

    static let activityToken = String(repeating: "ab", count: 32)
    static let newActivityToken = String(repeating: "cd", count: 32)
    static let otherActivityToken = String(repeating: "0f", count: 40)

    static func activities(_ tokens: LiveActivityTokens, environment: RelayPushEnvironment? = .development) -> ActivityTokenSource {
        ActivityTokenSource(tokens: tokens, environment: environment)
    }

    /// What each Live Activity message a relay was sent says, exactly (`activityToken <activity> <apns> <environment>` or
    /// `dropActivity <activity>`; nil for one with any other member), with the connection that carried it.
    static func said(_ messages: [(text: String, connection: Int)]) -> [(said: String?, connection: Int)] {
        messages.map { message in
            let object = (try? JSONSerialization.jsonObject(with: Data(message.text.utf8))) as? [String: Any]
            guard object?.count == 1 else { return (nil, message.connection) }
            if let fields = object?["activityToken"] as? [String: Any], fields.count == 3, let activity = fields["activity"] as? String,
               let apns = fields["apns"] as? String, let environment = fields["environment"] as? String {
                return ("activityToken \(activity) \(apns) \(environment)", message.connection)
            }
            if let fields = object?["dropActivity"] as? [String: Any], fields.count == 1, let activity = fields["activity"] as? String {
                return ("dropActivity \(activity)", message.connection)
            }
            return (nil, message.connection)
        }
    }

    @Test func onlyAnActivitysIdAndATokenTheRelayTakesAreHandedOn() {
        let tokens = LiveActivityTokens()
        tokens.give(Self.activityToken, for: "not an id")
        tokens.give("AB" + String(Self.activityToken.dropFirst(2)), for: ItemID.random().text)
        tokens.give("abc", for: ItemID.random().text)
        #expect(tokens.tokens.isEmpty, "an id of 16 bytes, and lowercase hex of 32 to 100 bytes")
        let id = ItemID.random()
        tokens.end(id.text)
        #expect(tokens.ended.isEmpty, "an activity never given a token here has nothing to drop")
        tokens.give(Self.activityToken, for: id.text)
        tokens.end(id.text)
        tokens.give(Self.newActivityToken, for: id.text)
        #expect(tokens.tokens.isEmpty && tokens.ended == [id], "a late token of an ended activity is left out")
        for _ in 0..<(LiveActivityTokens.endedKept + 2) { tokens.drop(ItemID.random().text) }
        #expect(tokens.ended.count == LiveActivityTokens.endedKept && !tokens.ended.contains(id), "the oldest ends go first")
        // The app's own: nothing is handed on in the test host, which follows no activity.
        #expect(ActivityTokenSource.shared.current()?.tokens.isEmpty != false)
    }

    @Test func theActivitiesTokensAreGivenAtEachReadyAndTheirEndsDropped() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let tokens = LiveActivityTokens()
        let first = ItemID.random(), second = ItemID.random()
        tokens.give(Self.activityToken, for: first.text)
        let connection = try Self.relayed(paired, relay: relay, activityTokens: Self.activities(tokens))
        connection.start()
        defer { connection.stop() }
        func said() -> [(said: String?, connection: Int)] { Self.said(relay.activities.withLock { $0 }) }
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 1 }, "given once the relay is ready")
        #expect(said().map(\.said) == ["activityToken \(first.text) \(Self.activityToken) development"], "its id, its token and the environment")

        // A second activity, and a new token for the first: each handed on at once, on the same socket.
        tokens.give(Self.otherActivityToken, for: second.text)
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 2 })
        tokens.give(Self.newActivityToken, for: first.text)
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 3 })
        #expect(said().suffix(2).map(\.said) == [
            "activityToken \(second.text) \(Self.otherActivityToken) development", "activityToken \(first.text) \(Self.newActivityToken) development",
        ])
        #expect(said().allSatisfy { $0.connection == 1 })

        // A new socket: each running activity's token is given again on it.
        relay.dropAll()
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 5 })
        let again = said().suffix(2)
        #expect(Set(again.compactMap(\.said)) == [
            "activityToken \(first.text) \(Self.newActivityToken) development", "activityToken \(second.text) \(Self.otherActivityToken) development",
        ])
        #expect(again.allSatisfy { $0.connection == 2 })

        // The first ends: the relay drops it, once, and it is forgotten.
        tokens.end(first.text)
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 6 })
        #expect(said().last?.said == "dropActivity \(first.text)")
        #expect(await Wait.until { tokens.ended.isEmpty }, "forgotten once the relay took the drop")
        relay.dropAll()
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 7 })
        try await Task.sleep(for: .seconds(1))
        #expect(said().suffix(2).map(\.said) == ["dropActivity \(first.text)", "activityToken \(second.text) \(Self.otherActivityToken) development"],
                "on the next socket, the one running and nothing of the one that ended")
        #expect(relay.tokens.withLock { $0.isEmpty }, "no device token was given: none was handed in")
    }

    @Test func noActivityTokenIsGivenWithABuildThatNamesNoEnvironment() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let tokens = LiveActivityTokens()
        let id = ItemID.random()
        tokens.give(Self.activityToken, for: id.text)
        let connection = try Self.relayed(paired, relay: relay, activityTokens: Self.activities(tokens, environment: nil))
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { if case .connected(_, relayReachable: true) = connection.connection { true } else { false } }, "\(connection.connection)")
        tokens.end(id.text)
        try await Task.sleep(for: .seconds(1))
        #expect(relay.activities.withLock { $0.isEmpty }, "neither given nor dropped")
    }

    @Test func noActivityTokenGoesOnTheLeavesConnectionWhenItComesReadyAfterTheTap() async throws {
        // Unpair tapped as the session starts, before the relay is ready: the session's connection carries the leave, and
        // its `ready`, which comes after the tap, gives no activity's token and drops none.
        //
        // The relay holds its `ready` until a main-actor task enqueued before the tap releases it (#1430): that task runs
        // only once `unpairHere` suspends at the leave, after it told the relay path to give none (`give(activities: nil)`).
        // Without the gate, the relay path's own task (connect, proof, `ready`, then its giver) raced the main actor on its
        // way from `start()` to that line; when the main actor was held up, the giver had read the ended activity's drop
        // before the withdrawal, and sent it. Released before the tap instead, the gate fails this test every time.
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.readyThenLeave, holdingReady: true)
        let tokens = LiveActivityTokens()
        let running = ItemID.random(), ended = ItemID.random()
        tokens.give(Self.activityToken, for: running.text)
        tokens.give(Self.otherActivityToken, for: ended.text)
        tokens.end(ended.text)
        let connection = try Self.relayed(paired, relay: relay, activityTokens: Self.activities(tokens))
        connection.start()
        Task { @MainActor in relay.releaseReady() }
        // Called outside `#expect`, so that nothing comes between the task above and the tap.
        let told = await connection.unpairHere()
        #expect(told)
        try await Task.sleep(for: .milliseconds(500))
        #expect(relay.activities.withLock { $0.isEmpty }, "nothing: \(Self.said(relay.activities.withLock { $0 }).map(\.said))")
        #expect(relay.leaves.withLock { $0.count } == 1 && relay.connections.withLock { $0 } == 1, "one connection, one leave")
    }

    @Test func noActivityTokenGoesOnceThePhoneUnpairsNorForTheLeaveAlone() async throws {
        // The session's connection is giving two activities' tokens, one at a time, the relay answering each late; Unpair
        // is tapped while the first waits for its answer, and the leave waits on that connection for the relay's. The
        // second token, due after the first, does not go (`give(activities: nil)` in `unpairHere`, #1188 from #1248's
        // read): the leave takes them all off the relay. Nor do a new token, a new activity and an end after the tap.
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.answerLate(activities: .milliseconds(600), leave: .seconds(2)))
        let tokens = LiveActivityTokens()
        let first = ItemID.random(), second = ItemID.random()
        tokens.give(Self.activityToken, for: first.text)
        tokens.give(Self.otherActivityToken, for: second.text)
        let connection = try Self.relayed(paired, relay: relay, activityTokens: Self.activities(tokens))
        connection.start()
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 1 }, "the first token is on its way")
        let unpairing = Task { await connection.unpairHere() }
        #expect(await Wait.until { relay.leaves.withLock { $0.count } == 1 }, "the leave went while the first waits")
        tokens.give(Self.newActivityToken, for: first.text)
        tokens.give(Self.otherActivityToken, for: ItemID.random().text)
        tokens.end(first.text)
        #expect(await unpairing.value, "the relay answered the leave")
        try await Task.sleep(for: .seconds(1))
        #expect(relay.activities.withLock { $0.count } == 1, "nothing after the first: \(Self.said(relay.activities.withLock { $0 }).map(\.said))")
        #expect(relay.leaves.withLock { $0.count } == 1)

        // A connection opened for the leave alone (the phone never started one) carries the leave and nothing else.
        let again = try await Self.paired()
        defer { again.mac.stop() }
        let leaving = LyingRelay(.readyThenLeave)
        let held = LiveActivityTokens()
        held.give(Self.activityToken, for: ItemID.random().text)
        held.drop(ItemID.random().text)
        let unstarted = try Self.relayed(again, relay: leaving, activityTokens: Self.activities(held))
        #expect(await unstarted.unpairHere())
        #expect(leaving.leaves.withLock { $0.count } == 1 && leaving.activities.withLock { $0.isEmpty })
    }

    /// After the Mac's signed revocation nothing more of the Live Activities reaches the relay: `unpair` stops its relay
    /// connections, and an unpaired connection makes none. The stop is what this test shows (#1254, from #1257's read):
    /// the relay drops the session's socket after the revocation, and a relay path left running would connect again,
    /// signing a hello with the device key of a pairing that ended, and give at its `ready` whatever it still held. (A new
    /// token after the revocation is kept from going by the end of the tokens' observation and by `give(activities: nil)`
    /// as well; no count of tokens tells those from the stop, the count of connections does.)
    @Test func aRevokedConnectionStopsItsRelaySoNoActivityTokenGoes() async throws {
        let relay = LyingRelay(.readyThenLeave)
        var rules = TestMac.Rules(revokeWithLine: true)
        // The revocation comes once the relay has the running activity's token: its connection is up when it does.
        rules.revokeWhen = { relay.activities.withLock { !$0.isEmpty } }
        let paired = try await Self.paired(rules)
        defer { paired.mac.stop() }
        let tokens = LiveActivityTokens()
        let running = ItemID.random()
        tokens.give(Self.activityToken, for: running.text)
        let connection = try Self.relayed(paired, relay: relay, activityTokens: Self.activities(tokens))
        connection.start()
        #expect(await Wait.until { connection.connection == .notPaired })
        let before = relay.activities.withLock { $0.count }
        let connections = relay.connections.withLock { $0 }
        #expect(before == 1 && connections == 1, "the token went on the session's connection before the revocation")
        let id = ItemID.random()
        tokens.give(Self.newActivityToken, for: id.text)
        tokens.end(running.text)
        relay.dropAll()
        // Past the client's first wait before it connects again (a second at most).
        try await Task.sleep(for: .seconds(2))
        #expect(relay.connections.withLock { $0 } == connections, "the relay is not reached again")
        #expect(relay.activities.withLock { $0.count } == before, "nothing more reaches the relay")
    }

    /// A relay that refuses every `activityToken` and `dropActivity` (#1188, from #1248's read): each is asked once on that
    /// connection, which goes on, the session and a leave held up by none of it, and once again on the next; an ended
    /// activity's drop the relay refused is kept to ask again.
    @Test func activityRequestsTheRelayRefusesAreAskedOnceOnEachConnection() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.refuseActivities("limits"))
        let tokens = LiveActivityTokens()
        let running = ItemID.random(), ended = ItemID.random()
        tokens.give(Self.activityToken, for: running.text)
        tokens.give(Self.otherActivityToken, for: ended.text)
        tokens.end(ended.text)
        let connection = try Self.relayed(paired, relay: relay, activityTokens: Self.activities(tokens))
        connection.start()
        func said() -> [(said: String?, connection: Int)] { Self.said(relay.activities.withLock { $0 }) }
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 2 })
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: true) }, "\(connection.connection)")
        try await Task.sleep(for: .seconds(1))
        #expect(said().map(\.said) == ["dropActivity \(ended.text)", "activityToken \(running.text) \(Self.activityToken) development"], "each once")
        #expect(said().allSatisfy { $0.connection == 1 } && relay.connections.withLock { $0 } == 1 && connection.problem == nil)
        #expect(tokens.ended == [ended], "a drop the relay refused is kept to ask again")
        relay.dropAll()
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 4 })
        try await Task.sleep(for: .seconds(1))
        #expect(said().map(\.connection) == [1, 1, 2, 2], "and once each on the next")
        #expect(Self.isConnected(connection))
        let started = ContinuousClock.now
        #expect(await connection.unpairHere(), "a leave behind them is answered")
        #expect(ContinuousClock.now - started < .seconds(5), "at once: \(ContinuousClock.now - started)")
    }

    /// A relay that never answers `activityToken` or `dropActivity` (#1188, from #1248's read): the first request on a
    /// connection waits for its answer, nothing more goes on it, the session and a leave are not held behind it, and the
    /// client's own limit (`answerWithin`) takes the socket for dead, after which the next asks once again.
    @Test func activityRequestsTheRelayNeverAnswersHoldNothingUp() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = LyingRelay(.neverAnswerActivities)
        var options = RelayOptions()
        options.pingEvery = 100
        options.answerWithin = 750
        options.backoff = RelayBackoff(first: 100, longest: 200)
        let tokens = LiveActivityTokens()
        let running = ItemID.random(), ended = ItemID.random()
        tokens.give(Self.activityToken, for: running.text)
        tokens.give(Self.otherActivityToken, for: ended.text)
        tokens.end(ended.text)
        let connection = try Self.relayed(paired, relay: relay, relayOptions: options, activityTokens: Self.activities(tokens))
        connection.start()
        #expect(await Wait.until { relay.activities.withLock { $0.count } == 1 })
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: true) }, "the session is not held behind it: \(connection.connection)")
        #expect(await Wait.until(30) { relay.connections.withLock { $0 } >= 3 && relay.activities.withLock { $0.count } >= 3 }, "the unanswered socket is opened again")
        let messages = Self.said(relay.activities.withLock { $0 })
        let byConnection = Dictionary(grouping: messages, by: \.connection)
        #expect(byConnection.values.allSatisfy { $0.count == 1 }, "one request on each connection: \(byConnection.mapValues(\.count))")
        #expect(messages.allSatisfy { $0.said == "dropActivity \(ended.text)" }, "the first due, the drop, each time")
        #expect(tokens.ended == [ended] && connection.problem == nil && Self.isConnected(connection))
        let started = ContinuousClock.now
        #expect(await connection.unpairHere(), "a leave beside a request waiting for its answer is answered")
        #expect(ContinuousClock.now - started < .seconds(5), "at once: \(ContinuousClock.now - started)")
    }

    // MARK: - The Mac's addresses and the channel's life

    @Test func aDeviceEventsAddressesAreHeldToWhatACodeTakes() {
        func line(_ addresses: Any?) -> Data {
            var event: [String: Any] = ["event": "device"]
            if let addresses { event["addresses"] = addresses }
            return try! JSONSerialization.data(withJSONObject: event)
        }
        let max = PairingPayload.maxAddresses
        let many = (0..<max).map { "192.168.1.\($0 + 1):4000" }
        #expect(MacEvent.addresses(in: line(many)) == many, "as many as a code may name")
        #expect(MacEvent.addresses(in: line(many + ["192.168.2.1:4000"])) == nil, "one more is not kept")
        #expect(MacEvent.addresses(in: line(["[fd00::1]:4000", "10.0.0.2:4000"])) == ["[fd00::1]:4000", "10.0.0.2:4000"])
        #expect(MacEvent.addresses(in: line(["example.com:4000"])) == nil, "a name is no address")
        #expect(MacEvent.addresses(in: line(["10.0.0.2"])) == nil, "nor an address with no port")
        #expect(MacEvent.addresses(in: line("10.0.0.2:4000")) == nil, "nor anything but a list")
        #expect(MacEvent.addresses(in: line(nil)) == [], "no addresses: none to try")
        #expect(MacEvent.addresses(in: Data(#"{"event":"other","addresses":["10.0.0.2:4000"]}"#.utf8)) == nil)
        // Only a line that could be a `device` event is parsed (#1081), and every one that is one still is: whatever the
        // order of its keys, with its words escaped, or in another encoding the parse reads.
        #expect(MacEvent.addresses(in: Data(#"{"addresses":["10.0.0.2:4000"],"event":"device"}"#.utf8)) == ["10.0.0.2:4000"], "the event named last")
        #expect(MacEvent.addresses(in: Data(#"{"event":"d\u0065vice","addresses":["10.0.0.2:4000"]}"#.utf8)) == ["10.0.0.2:4000"], "its name escaped")
        #expect(MacEvent.addresses(in: Data(#"{"\u0065vent":"device","addresses":["10.0.0.2:4000"]}"#.utf8)) == ["10.0.0.2:4000"], "its key escaped")
        let utf16 = try! #require(#"{"event":"device","addresses":["10.0.0.2:4000"]}"#.data(using: .utf16LittleEndian))
        #expect(MacEvent.addresses(in: utf16) == ["10.0.0.2:4000"], "in UTF-16")
        #expect(MacEvent.addresses(in: Data(#"{"event":"stream","text":"a device"}"#.utf8)) == nil, "a line of the session that is not one")
    }

    @Test func tooManyAddressesFromTheMacAreNotKept() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let (_, transport, connection) = try await Self.attached(paired)
        defer { connection.stop() }
        // Every line the Mac sent has come, so that the count below is of the two lines sent next.
        #expect(await Wait.until { transport.received > 0 && Int(transport.received) == paired.mac.sentInSession })
        let kept = try #require(try paired.store.load()).addresses
        let had = transport.received
        let many = (0...PairingPayload.maxAddresses).map { "\"10.0.\($0).1:4000\"" }.joined(separator: ",")
        paired.mac.sendEvent(#"{"event":"device","addresses":["# + many + "]}")
        paired.mac.sendEvent(#"{"event":"pi2-test","n":1}"#)
        #expect(await Wait.until { transport.received == had + 2 }, "both lines are the session's, passed on")
        #expect(try paired.store.load()?.addresses == kept, "the addresses held stay")

        paired.mac.sendEvent(#"{"event":"device","addresses":["10.0.0.1:4000"]}"#)
        #expect(await Wait.until { (try? paired.store.load())?.addresses == ["10.0.0.1:4000"] }, "a list a code could hold is kept")
    }

    @Test func aChannelIsMadeAgainAtTheEndOfItsLife() async throws {
        // 5.2: a channel lasts at most its life, then is made again; the session resumes on the new one (5.8).
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        connection.channelLife = .seconds(2)
        let app = AppSession()
        let transport = connection.transport()
        app.start(transport, as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { !app.engine.projects.isEmpty })
        #expect(await Wait.until(20) { paired.mac.state.withLock { $0.attachedCount } >= 2 }, "a new channel once the first one's life ended")
        let (first, second) = try #require(paired.mac.state.withLock { state in state.attaches.count >= 2 ? (state.attaches[0], state.attaches[1]) : nil })
        #expect(second.session != nil && second.binding != first.binding, "the session resumed, on a new channel")
        #expect(paired.mac.state.withLock { $0.sessionEnds } == 0, "the session goes on")
        #expect(await Wait.until { Self.isConnected(connection) })
        #expect(connection.transport() === transport, "the same session: no new greeting")
    }

    // MARK: - Two paths: the first channel, not the first link (#898)

    /// A connection with both paths: the home path's dial through `dialer`, and a relay that is `relay`.
    static func connection(_ paired: PairedPhone, relay: any RelayConnector, dialer: any Dialer) throws -> RemoteConnection {
        var routes = ConnectionTests.routes()
        routes.relayConnector = relay
        routes.dialer = dialer
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let connection = try RemoteConnection(record: record, keys: try #require(try paired.keys.keys()), keyStore: paired.keys, store: paired.store, routes: routes)
        connection.backoff = RelayBackoff(first: 100, longest: 400)
        return connection
    }

    /// The relay is ready before the dial to the Mac at home has connected, so its link comes first, at once, at every
    /// attempt; but no answer comes through it, the Mac not being connected to it or the relay saying nothing. The home
    /// path's channel is the first to come, and the phone attaches there, once.
    @Test(arguments: ["macAway", "silent"])
    func aRelayWithNoAnswerDoesNotKeepThePhoneFromHome(relay: String) async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let connector: any RelayConnector = relay == "silent" ? LyingRelay(.readyThenSilent) : PassingRelay(.away)
        let connection = try Self.connection(paired, relay: connector, dialer: LateDialer())
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.direct, relayReachable: true) }, "\(connection.connection)")
        #expect(try Self.presenceSignedOncePerChannel(paired) == nil)
        #expect(paired.mac.state.withLock { $0.attachedCount } == 1, "one session, on the home path: the relay passes nothing to the Mac")
    }

    /// The relay passes the Mac's answer, but late: the home path's channel comes first and is attached, and the relay's,
    /// once its answer comes, is dropped with nothing signed on it. With home out of reach, the relay's is attached
    /// once its answer comes.
    @Test(arguments: [true, false])
    func aRelayThatAnswersLate(homeReachable: Bool) async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        relay.holdsAfter.withLock { $0 = 1 }
        defer { relay.release() }
        let homeTimeouts = Mutex(0)
        let unanswered = UnansweredDialer(after: .milliseconds(150), didTimeOut: { homeTimeouts.withLock { $0 += 1 } })
        let connection = try Self.connection(paired, relay: relay, dialer: homeReachable ? LateDialer() : unanswered)
        connection.start()
        defer { connection.stop() }
        let path: AppSession.Path = homeReachable ? .direct : .relay
        if homeReachable {
            #expect(await Wait.until { connection.connection == .connected(path, relayReachable: true) }, "\(connection.connection)")
            // The home attach is already done when the relay lets the Mac's handshake answer through.
            relay.release()
            if !relay.fromPhone.withLock({ $0.isEmpty }) {
                _ = await Wait.until(15) { paired.mac.state.withLock { $0.challenges.count } == 2 }
            }
            try await Task.sleep(for: .seconds(1))
        } else {
            #expect(await Wait.until { relay.fromPhone.withLock { $0 } == [1] }, "the relay path is waiting for its answer")
            // A relay answer that arrives after the home dial gave up must still win the race.
            try #require(await Wait.until { homeTimeouts.withLock { $0 } > 0 }, "the home dial timed out before the relay answered")
            relay.release()
            #expect(await Wait.until { connection.connection == .connected(path, relayReachable: true) }, "\(connection.connection)")
        }
        #expect(connection.connection == .connected(path, relayReachable: true))
        #expect(try Self.presenceSignedOncePerChannel(paired) == nil)
        #expect(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] as [Int] } == [1, 0], "one session, and none ended")
        if homeReachable {
            #expect(relay.fromPhone.withLock { $0 }.allSatisfy { $0 == 1 }, "the relay's channel carried the handshake's first message alone: no attach, no bye")
        }
    }

    @Test func homeOutOfReachAndTheRelayGood() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired, relay: PassingRelay(.connected(paired.mac)), dialer: UnansweredDialer())
        let app = AppSession()
        app.start(connection.transport(), as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        #expect(await Wait.until { !app.engine.projects.isEmpty }, "the engine's lines come through the relay")
        #expect(try Self.presenceSignedOncePerChannel(paired) == nil)
        #expect(paired.mac.state.withLock { $0.attachedCount } == 1)
    }

    /// Both paths reach the Mac: whichever channel comes first is attached, once, and the other is dropped, with no
    /// attach and nothing the Mac takes for the session's end.
    @Test func bothPathsGood() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: TCPDialer())
        let app = AppSession()
        app.start(connection.transport(), as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { if case .connected(_, relayReachable: true) = connection.connection { true } else { false } }, "\(connection.connection)")
        #expect(await Wait.until { !app.engine.projects.isEmpty })
        try await Task.sleep(for: .seconds(1))
        #expect(Self.isConnected(connection))
        #expect(try Self.presenceSignedOncePerChannel(paired) == nil)
        // When the relay's channel comes first, as on a busy runner, the session then moves to the Mac's address at once
        // (5.8): an attach that resumes the one session, not a second (#1273, which a count of attaches took for one).
        let (opened, resumed, ends) = paired.mac.state.withLock { state in
            (state.attaches.filter { $0.session == nil }.count, state.attaches.filter { $0.session != nil }.count, state.sessionEnds)
        }
        #expect(opened == 1 && ends == 0, "one session, and none ended: \(opened) opened, \(ends) ended")
        #expect(resumed <= 1, "resumed once at most, by the move: \(resumed)")
        // That resume is the move, so the session is at the Mac's address: one over the relay, after a socket dropped, is not
        // what this test lets through (#1254).
        if resumed == 1 {
            #expect(
                await Wait.until { if case .connected(.direct, _) = connection.connection { true } else { false } },
                "the one resume is the move to the Mac's address: \(connection.connection)")
            // Counted again once it is there: a resume over the relay after a drop, then the move, would be two (#1254,
            // item 103).
            let again = paired.mac.state.withLock { state in
                (opened: state.attaches.filter { $0.session == nil }.count, resumed: state.attaches.filter { $0.session != nil }.count, ends: state.sessionEnds)
            }
            #expect(again.opened == 1 && again.resumed == 1 && again.ends == 0, "one session, resumed once, by the move: \(again)")
        }
        if resumed == 0, case .connected(.direct, _) = connection.connection {
            #expect(relay.fromPhone.withLock { $0 }.allSatisfy { $0 == 1 }, "the relay's channel carried the handshake's first message alone: no attach, no bye")
        }
    }

    // MARK: - A session moving between paths (#693)

    /// The relay's channel is the one attached, and the Mac's own address answers too: the session moves there, resumed
    /// from the lines the phone has had, while the Mac is sending. The same session goes on, with every line once.
    ///
    /// The presence signature sleeps, so the move's attach is in flight for seconds while the Mac sends through it: the
    /// lines in flight are the ones the resume sends twice, and a tick of the phone's ack of the relay channel falls
    /// inside the move. The Mac here prunes its lines by acks as pi² Remote does (`EngineEnd.acknowledged`), so an ack
    /// above the count the resume names would have it send again from above that count, and the phone, dropping the
    /// lines in flight by count, would drop lines it never had: the count of lines the phone had is checked against the
    /// whole of what the Mac sent, which is that loss.
    @Test func theSessionMovesOffTheRelayToTheMacsAddress() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        // The relay answers at once, the dial to the Mac's own address late: the relay's channel is the one attached.
        let connection = try Self.connection(
            paired, relay: PassingRelay(.connected(paired.mac)), dialer: LateDialer(by: .milliseconds(400)))
        // The addresses tried again as soon as the Mac has them, rather than 30 seconds on.
        connection.moveAgain = .milliseconds(100)
        // A signature that takes longer than the phone's second of acks: the move's attach is in flight when one falls
        // due, which is what must not prune the Mac's lines past the count the resume names (`heldAcks`).
        paired.keys.software?.softwarePresence.signDelay.withLock { $0 = .milliseconds(2_500) }
        let app = AppSession()
        let transport = connection.transport()
        app.start(transport, as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        #expect(await Wait.until { !app.engine.projects.isEmpty }, "the Mac's lines come through the relay")

        // The Mac sends throughout, on a thread of its own: lines are in flight at the move, and after it.
        let sender = LineSender(paired.mac)
        defer { sender.stop() }
        #expect(await Wait.until { transport.received > 3 })
        let had = transport.received
        sender.start()

        #expect(await Wait.until(30) { connection.connection == .connected(.direct, relayReachable: true) }, "\(connection.connection)")
        try await Task.sleep(for: .milliseconds(300))
        sender.stop()
        #expect(
            await Wait.until(10) { Int(transport.received) == paired.mac.sentInSession },
            """
            every line the Mac sent came, and none twice, asserted by count: fewer lines than the Mac sent is the loss this \
            test is for, lines in flight dropped by their count that the phone never had; more is a line that came twice: \
            \(transport.received) of \(paired.mac.sentInSession)
            """)
        let resume = try #require(paired.mac.state.withLock { $0.attaches.last })
        #expect(resume.session != nil, "the session to resume, not a new one")
        #expect((resume.received ?? 0) >= had, "from the lines the phone had, counted at the attach")
        #expect(Int(resume.received ?? 0) < paired.mac.sentInSession, "with lines in flight at the move: the ones the resume sends twice")
        #expect(paired.mac.state.withLock { $0.attachedCount } == 2, "attached over the relay, and resumed at its address")
        #expect(paired.mac.state.withLock { $0.sessionEnds } == 0, "the move ends no session")
        #expect(connection.transport() === transport, "the same session, so the same transport: no new greeting")
        #expect(app.engine.status == .connected)
        #expect(try Self.presenceSignedOncePerChannel(paired) == nil)
    }

    /// No address of the Mac's is known: nothing to move to, and the session goes on over the relay path, with no
    /// session ended, the relay's channel the only one attached — and the phone acknowledging as usual between the
    /// rounds, since pi² Remote prunes its session's lines by what it acknowledges and ends a session whose lines it no
    /// longer holds when its channel drops, rather than resuming it (5.8).
    @Test func withNoAddressTheSessionStaysOnTheRelay() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var routes = ConnectionTests.routes()
        routes.relayConnector = PassingRelay(.connected(paired.mac))
        // No Bonjour finder and no address kept: only the relay can reach the Mac.
        var record = paired.record
        record.addresses = []
        record.relay = "wss://relay.example.dev/v1"
        let connection = try RemoteConnection(
            record: record, keys: try #require(try paired.keys.keys()), keyStore: paired.keys, store: paired.store, routes: routes)
        // Rounds with nothing to try end at once, so a short pause is many of them: a phone away from home, where every
        // round is one of these, and the acks that must still go between them.
        connection.moveAgain = .milliseconds(200)
        let app = AppSession()
        app.start(connection.transport(), as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        #expect(await Wait.until { !app.engine.projects.isEmpty })
        // The Mac takes an ack of the session's lines while the mover pauses between rounds, and another: a hold that
        // spanned the pauses would let it have none.
        #expect(
            await Wait.until(15) { paired.mac.ackCount >= 2 },
            "the phone goes on acknowledging between rounds: \(paired.mac.ackCount) ack(s) of the session's lines")
        try await Task.sleep(for: .seconds(1))
        #expect(connection.connection == .connected(.relay, relayReachable: true), "no address to move to: it goes on over the relay")
        #expect(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] as [Int] } == [1, 0])
        #expect(try Self.presenceSignedOncePerChannel(paired) == nil)
    }

    /// The session ends (`stop`, 4.5) the moment a move lands (5.8, #1081): the Mac has resumed it at its address, the
    /// relay channel is dropped, and the phone has not yet gone on with the new channel. The session ends at the Mac
    /// there and then, on the channel it moved to, rather than a minute later when that channel is found gone; the bar
    /// does not say connected over a session the person just ended; and nothing more is opened.
    @Test func aStopAsTheSessionMovesEndsItWhereItMoved() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: LateDialer(by: .milliseconds(400)))
        connection.moveAgain = .milliseconds(100)
        // What the Mac had at the stop, to compare with after.
        @MainActor final class AtStop { var counts: (links: Int, relayConnections: Int, acks: Int)? }
        let atStop = AtStop()
        connection.whenMoved = { [weak connection] in
            atStop.counts = (paired.mac.state.withLock { $0.links.count }, relay.connections.withLock { $0 }, paired.mac.ackCount)
            connection?.stop()
        }
        let app = AppSession()
        app.start(connection.transport(), as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        #expect(await Wait.until(30) { atStop.counts != nil }, "the session moves to the Mac's address, and is stopped as it does")
        let stopped = try #require(atStop.counts)

        #expect(
            await Wait.until(10) { paired.mac.state.withLock { $0.sessionEnds } == 1 },
            "the session ends at the Mac at once, on the channel it moved to: the relay channel it left takes nothing more")
        // Longer than a pause between attempts, and between rounds of the mover: any of them would have come by now.
        try await Task.sleep(for: .milliseconds(1_500))
        if case .outOfReach = connection.connection {} else {
            Issue.record("no round is carried once stopped: the bar says \(connection.connection) over the session the person ended")
        }
        #expect(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] as [Int] } == [2, 1], "attached, resumed at the address, and ended once")
        #expect(paired.mac.state.withLock { $0.links.count } == stopped.links, "no new connection to the Mac's address")
        #expect(relay.connections.withLock { $0 } == stopped.relayConnections, "nor to the relay")
        #expect(paired.mac.ackCount == stopped.acks, "and nothing acknowledged after the stop")
    }

    /// The session ends (`stop`, 4.5) while a move's attach waits for the Mac's answer (#1139, from #1129's read): the
    /// attach has gone, so the Mac may still resume the session on the new channel. The phone waits for the answer
    /// anyway, and ends the session there once the Mac has resumed it, rather than dropping the channel and leaving the
    /// session to the Mac's resume window. Nothing else is opened, and the bar never says connected again.
    @Test func aStopWhileAMoveWaitsForTheMacEndsTheSessionWhereItMoved() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let answer = PassingGate()
        defer { answer.open() }
        paired.mac.rules.withLock { $0.beforeAttachAnswer = { if $0 { await answer.wait() } } }
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: LateDialer(by: .milliseconds(400)))
        connection.moveAgain = .milliseconds(100)
        let app = AppSession()
        app.start(connection.transport(), as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        #expect(
            await Wait.until(30) { paired.mac.state.withLock { $0.attaches.count } == 2 },
            "the move's attach reaches the Mac at its address, which has not answered it yet")
        #expect(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] as [Int] } == [1, 0])
        let links = paired.mac.state.withLock { $0.links.count }
        let relayConnections = relay.connections.withLock { $0 }
        connection.stop()
        answer.open()

        // The relay channel's sessionEnd at the stop, then, once the Mac has resumed the session at its address, the one
        // there: without it the session would stay at the Mac for its resume window.
        #expect(
            await Wait.until(10) { paired.mac.state.withLock { $0.sessionEnds } == 2 },
            "the session is ended on the channel the Mac resumed it on: \(paired.mac.state.withLock { $0.sessionEnds }) sessionEnd(s)")
        #expect(paired.mac.state.withLock { $0.attachedCount } == 2, "attached over the relay, then resumed at the address")
        try await Task.sleep(for: .milliseconds(1_500))
        if case .outOfReach = connection.connection {} else {
            Issue.record("the bar says \(connection.connection) over the session the person ended")
        }
        #expect(paired.mac.state.withLock { $0.links.count } == links, "no new connection to the Mac's address")
        #expect(relay.connections.withLock { $0 } == relayConnections, "nor to the relay")
    }

    /// The session ends (`stop`) while a move's attach is being signed, before it goes (#1139): it never goes, so the
    /// Mac has nothing to resume on the new channel, which is dropped; the session ends over the relay alone.
    @Test func aStopBeforeAMovesAttachGoesSendsNoAttach() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: LateDialer(by: .milliseconds(400)))
        connection.moveAgain = .milliseconds(100)
        let app = AppSession()
        app.start(connection.transport(), as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        // From now on a signature takes two seconds: the move's attach is being signed when the person stops.
        let presence = try #require(paired.keys.software?.softwarePresence)
        let signed = presence.begun.withLock { $0 }
        presence.signDelay.withLock { $0 = .milliseconds(2_000) }
        #expect(
            await Wait.until(30) { presence.begun.withLock { $0 } > signed },
            "the move's attach is being signed, at the Mac's address")
        connection.stop()

        #expect(await Wait.until(10) { paired.mac.state.withLock { $0.sessionEnds } == 1 }, "the session ends over the relay")
        // Past the signature's two seconds, and the Mac's answer had one gone.
        try await Task.sleep(for: .milliseconds(3_000))
        #expect(paired.mac.state.withLock { $0.attaches.count } == 1, "no attach goes once the person stopped: only the relay's")
        #expect(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] as [Int] } == [1, 1])
        if case .outOfReach = connection.connection {} else {
            Issue.record("the bar says \(connection.connection) over the session the person ended")
        }
    }

    /// A move answered with a new session in place of the one to resume (#1169): the Mac opens one when the session
    /// named is gone, as it is when the person's stop ended it over the relay first. It is not kept, since the session
    /// goes on over the relay, and it is ended at the Mac there and then, not dropped and left for its resume window.
    @Test func aMoveAnsweredWithANewSessionEndsItThere() async throws {
        let paired = try await Self.paired(TestMac.Rules(resumes: false))
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: LateDialer(by: .milliseconds(400)))
        // One round in the time this check waits.
        connection.moveAgain = .seconds(60)
        let app = AppSession()
        let transport = connection.transport()
        app.start(transport, as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        #expect(
            await Wait.until(30) { paired.mac.state.withLock { $0.sessionEnds } == 1 },
            "the new session the move was answered with is ended at the Mac: \(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] })")
        #expect(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] as [Int] } == [2, 1], "attached over the relay, a new session at the address, ended")
        #expect(connection.connection == .connected(.relay, relayReachable: true), "the session goes on over the relay: \(connection.connection)")
        #expect(connection.transport() === transport, "the same session, so the same transport")
    }

    /// The other order of #1139's race (#1169): the person stops while a move's attach waits, and the stop's `sessionEnd`
    /// over the relay reaches the Mac first, so the Mac answers the move with a new session rather than resuming the one
    /// it ended (here, a Mac that resumes nothing). That one is ended too: both sessions end at the Mac.
    @Test func aStopWhileAMoveWaitsEndsANewSessionTheMacOpenedThere() async throws {
        let answer = PassingGate()
        defer { answer.open() }
        let paired = try await Self.paired(TestMac.Rules(resumes: false, beforeAttachAnswer: { if $0 { await answer.wait() } }))
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: LateDialer(by: .milliseconds(400)))
        connection.moveAgain = .milliseconds(100)
        let app = AppSession()
        app.start(connection.transport(), as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        #expect(
            await Wait.until(30) { paired.mac.state.withLock { $0.attaches.count } == 2 },
            "the move's attach reaches the Mac at its address, which has not answered it yet")
        connection.stop()
        answer.open()

        #expect(
            await Wait.until(10) { paired.mac.state.withLock { $0.sessionEnds } == 2 },
            "the relay's session ends at the stop, and the new one the Mac opened at the address once it answered: \(paired.mac.state.withLock { $0.sessionEnds }) sessionEnd(s)")
        #expect(paired.mac.state.withLock { $0.attachedCount } == 2)
        try await Task.sleep(for: .milliseconds(1_000))
        if case .outOfReach = connection.connection {} else {
            Issue.record("the bar says \(connection.connection) over the session the person ended")
        }
    }

    /// The session ends (`stop`, 4.5) while the connection's own first attach waits for the Mac's answer (#1169), as a
    /// move's can (#1139): the attach has gone, so the Mac may still open the session. The phone waits for the answer
    /// and ends the session there, rather than dropping the channel and leaving it to the Mac's resume window. Nothing
    /// else is opened, and the bar never says connected.
    @Test func aStopWhileTheFirstAttachWaitsEndsTheSessionAtTheMac() async throws {
        let answer = PassingGate()
        defer { answer.open() }
        let paired = try await Self.paired(TestMac.Rules(beforeAttachAnswer: { _ in await answer.wait() }))
        defer { paired.mac.stop() }
        let connection = try Self.connection(paired)
        let app = AppSession()
        app.start(connection.transport(), as: .connecting)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(30) { paired.mac.state.withLock { $0.attaches.count } == 1 }, "the attach reaches the Mac, which has not answered it yet")
        #expect(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] as [Int] } == [0, 0])
        let links = paired.mac.state.withLock { $0.links.count }
        connection.stop()
        answer.open()

        #expect(
            await Wait.until(10) { paired.mac.state.withLock { $0.sessionEnds } == 1 },
            "the session the Mac opened once it answered is ended there: \(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] })")
        #expect(paired.mac.state.withLock { $0.attachedCount } == 1)
        try await Task.sleep(for: .milliseconds(1_500))
        if case .outOfReach = connection.connection {} else {
            Issue.record("the bar says \(connection.connection) over the session the person ended")
        }
        #expect(paired.mac.state.withLock { $0.links.count } == links, "no new connection to the Mac")
    }

    /// The same over the relay (#1169, from #1182's read): away from home it is the only path, and `stop` stops the
    /// relay's connection, which the attach waits on. The connection is kept open until the Mac has answered and the
    /// session is ended there, then closed; nothing new goes on it.
    @Test func aStopWhileTheFirstAttachWaitsOverTheRelayEndsTheSessionAtTheMac() async throws {
        let answer = PassingGate()
        defer { answer.open() }
        let paired = try await Self.paired(TestMac.Rules(beforeAttachAnswer: { _ in await answer.wait() }))
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: UnansweredDialer())
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(30) { paired.mac.state.withLock { $0.attaches.count } == 1 }, "the attach reaches the Mac through the relay, which has not answered it yet")
        let sockets = relay.connections.withLock { $0 }
        let channels = relay.fromPhone.withLock { $0.count }
        connection.stop()
        answer.open()

        #expect(
            await Wait.until(10) { paired.mac.state.withLock { $0.sessionEnds } == 1 },
            "the session the Mac opened once it answered is ended there, through the relay: \(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] })")
        #expect(paired.mac.state.withLock { $0.attachedCount } == 1)
        #expect(await Wait.until(5) { relay.closed.withLock { $0 } == relay.connections.withLock { $0 } }, "and the relay's connection is closed then")
        try await Task.sleep(for: .milliseconds(1_500))
        if case .outOfReach = connection.connection {} else {
            Issue.record("the bar says \(connection.connection) over the session the person ended")
        }
        #expect(relay.connections.withLock { $0 } == sockets, "no new connection to the relay")
        #expect(relay.fromPhone.withLock { $0.count } == channels, "nor a new channel through it")
        #expect(paired.mac.state.withLock { $0.attaches.count } == 1, "nor another attach")
    }

    /// The same, the Mac never answering: the relay's connection is closed all the same, within the attach's limit of
    /// ten seconds and a second, and nothing new goes on it meanwhile.
    @Test func aStopWhileTheFirstAttachWaitsOverTheRelayIsBoundedWhenTheMacNeverAnswers() async throws {
        let paired = try await Self.paired(TestMac.Rules(attachAnswerAfter: .seconds(60)))
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: UnansweredDialer())
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(30) { paired.mac.state.withLock { $0.attaches.count } == 1 }, "the attach reaches the Mac through the relay")
        let sockets = relay.connections.withLock { $0 }
        let channels = relay.fromPhone.withLock { $0.count }
        let stoppedAt = ContinuousClock.now
        connection.stop()

        #expect(await Wait.until(20) { relay.closed.withLock { $0 } == relay.connections.withLock { $0 } }, "the relay's connection is closed")
        let took = ContinuousClock.now - stoppedAt
        #expect(took <= Attach.answerWithin + .seconds(3), "within the attach's limit: \(took)")
        #expect(relay.connections.withLock { $0 } == sockets && relay.fromPhone.withLock { $0.count } == channels, "nothing new opened through it meanwhile")
        #expect(paired.mac.state.withLock { [$0.attaches.count, $0.sessionEnds] as [Int] } == [1, 0], "no other attach, and no answer to end a session on")
        if case .outOfReach = connection.connection {} else {
            Issue.record("the bar says \(connection.connection) after the stop")
        }
    }

    /// The session ends while its first attach waits over the relay, and pi² opens again within seconds (#1188): the next
    /// session takes the same relay connection back, and its channel waits there until the stop's attach is answered and
    /// its session ended at the Mac, rather than a new channel ending the one that answer comes on, which would leave that
    /// session at the Mac for its resume window. The home path goes meanwhile.
    ///
    /// The Mac's `bye` of the stopped session's channel can still be on its way as the next channel begins, and come
    /// before that channel's answer: the phone's relay connection carries one channel at a time, and the Mac's frames on
    /// it name none. Whether the `bye` is that late is a matter of how fast the Mac runs (#1343), so the relay here holds
    /// the Mac's answer to the attach until the stop and the start have run (`holdsAfter`, `release`: the order is the
    /// test's, not the clock's), drops every message of the old channel after that answer (`quietAfter`), and `strays`
    /// puts that many in their place, ahead of the new channel's answer: they are the only ones that can come, so the count of channels says what
    /// they did, however fast the Mac and the phone ran. Up to `OpenChannel.strayBound` of them, the new channel's
    /// handshake waits past them for its answer (#1350); one more, and it fails with nothing sent but its first message,
    /// and the next round begins another, as remotekit.md says ("On the relay, a phone's slot holds one channel at a
    /// time").
    @Test(arguments: [0, 1, OpenChannel.strayBound, OpenChannel.strayBound + 1])
    func aStartRightAfterAStopEndsTheStopsSessionBeforeItsOwnChannel(strays: Int) async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        // The first channel's second message from the phone is its attach: what the Mac sends after it waits for `release`.
        relay.holdsAfter.withLock { $0 = 2 }
        defer { relay.release() }
        let connection = try Self.connection(paired, relay: relay, dialer: UnansweredDialer(after: .milliseconds(150)))
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(30) { paired.mac.state.withLock { $0.attaches.count } == 1 }, "the attach reaches the Mac through the relay")
        // The Mac's next message on this channel to reach the phone is the attach's answer, held until the stop and the
        // start have run, which the stopped session waits for; nothing of the channel comes after it.
        relay.quietAfter(1)
        if strays > 0 {
            relay.strays.withLock { $0 = 1 }
            relay.straysEach.withLock { $0 = strays }
        }
        connection.stop()
        connection.start()
        relay.release()

        // Ended at the Mac at all means the next channel waited: one begun before the answer would have ended the channel
        // it comes on, and the Mac would have had no `sessionEnd` to count.
        #expect(
            await Wait.until(15) { paired.mac.state.withLock { $0.sessionEnds } == 1 },
            "the stopped session is ended at the Mac once it answered: \(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] })")
        // A channel spoilt by late messages past the bound costs a round: the stand-in home dial gives up, then the
        // relay tries another channel.
        #expect(await Wait.until(30) { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        #expect(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] as [Int] } == [2, 1], "the new session, after the old one ended")
        #expect(relay.connections.withLock { $0 } == 1, "on the same relay connection, taken back")
        // By the count of the phone's messages on each channel, in the order they began: the stopped session's, then the
        // new session's; or, more of the old channel's messages having come first than the handshake lets pass, one that
        // ended at its handshake between them.
        let channels = relay.fromPhone.withLock { $0 }
        if strays > OpenChannel.strayBound {
            #expect(channels.count == 3 && channels[1] == 1, "one channel after the other, the one between ended at its handshake: \(channels)")
        } else {
            #expect(channels.count == 2, "one channel after the other, the old channel's messages let pass: \(channels)")
        }

        // Taken back, it is the session's again: a socket the relay drops is replaced, and the session resumes on it.
        relay.dropAll()
        #expect(await Wait.until(20) { relay.connections.withLock { $0 } == 2 && Self.isConnected(connection) }, "\(connection.connection)")
    }

    // MARK: - The channel before's messages at a handshake over the relay (#1350)

    /// A connection's two handshakes, the phone's and the Mac's, for one pairing and device.
    static func connectionHandshakes() throws -> (phone: ChannelHandshake, mac: ChannelHandshake) {
        let phoneKey = Curve25519.KeyAgreement.PrivateKey(), macKey = Curve25519.KeyAgreement.PrivateKey()
        let pairing = PairingID.random(), device = DeviceID.random()
        return (
            try ChannelHandshake.connection(initiator: true, pairing: pairing, device: device, channelKey: phoneKey, remoteChannelKey: macKey.publicKey),
            try ChannelHandshake.connection(initiator: false, pairing: pairing, device: device, channelKey: macKey, remoteChannelKey: phoneKey.publicKey))
    }

    /// What the Mac sent on a channel of the same phone before, as it comes through the relay: sealed under that channel's
    /// keys, which the next channel's handshake knows nothing of. A `bye`, an ack, a line, and one padded as the phone pads.
    static func theChannelBeforesMessages() throws -> [Data] {
        let (phone, mac) = try connectionHandshakes()
        try mac.readMessage(try phone.writeMessage())
        try phone.readMessage(try mac.writeMessage())
        let before = try mac.channel()
        let padded = try connectionHandshakes()
        try padded.mac.readMessage(try padded.phone.writeMessage())
        try padded.phone.readMessage(try padded.mac.writeMessage())
        let paddedChannel = try padded.mac.channel()
        paddedChannel.padding = Frame.paddingBlock
        // The `bye` is sealed last, since a channel seals nothing after it, and comes first: the case seen (#1343).
        let ack = try before.sealAck(7)
        let line = try before.seal(line: Data(#"{"event":"pi2-test","n":1}"#.utf8))[0]
        return [try before.sealBye(), ack, line, try paddedChannel.sealPing()]
    }

    /// Over the relay, the Mac's messages of the channel before that come ahead of its answer are let pass, up to the
    /// bound: the handshake then completes on the answer exactly as with none before it, the two ends agreeing on the
    /// channel binding and on the keys each way.
    @Test(arguments: 1...OpenChannel.strayBound)
    func overTheRelayTheChannelBeforesMessagesAreLetPassUpToTheBound(count: Int) async throws {
        let (phone, mac) = try Self.connectionHandshakes()
        let strays = Array(try Self.theChannelBeforesMessages().prefix(count))
        #expect(strays.allSatisfy { $0.count != OpenChannel.connectionAnswerLength })
        let link = AnsweringLink(mac, before: strays)
        let channel = try await OpenChannel.open(phone, over: link, path: .relay, within: .seconds(5))
        defer { channel.drop() }

        #expect(!phone.hasFailed && phone.isComplete && mac.isComplete)
        let macChannel = try mac.channel()
        #expect(channel.channel.handshakeHash == macChannel.handshakeHash, "the same channel binding at both ends")
        let fromMac = Data(#"{"event":"pi2-test","n":2}"#.utf8)
        let sealed = try macChannel.seal(line: fromMac)
        #expect(try sealed.compactMap { try channel.channel.open($0) } == [.line(fromMac)], "the Mac's key to the phone agrees")
        let fromPhone = Data(#"{"sessionEnd":{}}"#.utf8)
        let back = try channel.channel.seal(line: fromPhone)
        #expect(try back.compactMap { try macChannel.open($0) } == [.line(fromPhone)], "and the phone's to the Mac")
    }

    /// One more than the bound, and the handshake reads it as the answer and fails, as it did on the first before #1350:
    /// the link is closed, and the true answer after it is never read.
    @Test func pastTheBoundTheHandshakeFailsAsBefore() async throws {
        let (phone, mac) = try Self.connectionHandshakes()
        var strays = Array(try Self.theChannelBeforesMessages().prefix(OpenChannel.strayBound + 1))
        while strays.count < OpenChannel.strayBound + 1 { strays.append(Bytes.random(Frame.paddingBlock)) }
        let link = AnsweringLink(mac, before: strays)
        await #expect(throws: (any Error).self) { try await OpenChannel.open(phone, over: link, path: .relay, within: .seconds(5)) }
        #expect(phone.hasFailed, "the last was read, and refused")
        #expect(link.inbox.isFinished, "the link is closed")
    }

    /// On the home path and the direct one, nothing is let pass: the first message that is not the answer fails the
    /// handshake at once, the true answer behind it unread, as before #1350.
    @Test(arguments: [AppSession.Path.home, .direct])
    func onAnyOtherPathTheFirstMessageThatIsNotTheAnswerFailsTheHandshake(path: AppSession.Path) async throws {
        let (phone, mac) = try Self.connectionHandshakes()
        let link = AnsweringLink(mac, before: [try Self.theChannelBeforesMessages()[0]])
        await #expect(throws: (any Error).self) { try await OpenChannel.open(phone, over: link, path: path, within: .seconds(5)) }
        #expect(phone.hasFailed)
    }

    /// The pairing handshake lets nothing pass, over the relay too: its first channel is the phone's first, so there is
    /// no channel before to have sent anything.
    @Test func thePairingHandshakeLetsNothingPass() async throws {
        let macKey = Curve25519.KeyAgreement.PrivateKey()
        let payload = try PairingPayload(
            pairing: .random(), macName: "Test Mac", channelKey: macKey.publicKey, identityKey: P256.Signing.PrivateKey().publicKey,
            recordKey: P256.KeyAgreement.PrivateKey().publicKey, secret: Bytes.random(32), relay: "ws://127.0.0.1:9/v1", addresses: [],
            expires: 1_900_000_000)
        let phone = try ChannelHandshake.pairingInitiator(payload: payload, channelKey: Curve25519.KeyAgreement.PrivateKey())
        let mac = try ChannelHandshake.pairingResponder(pairing: payload.pairing, secret: payload.secret, channelKey: macKey)
        let link = AnsweringLink(mac, before: [Bytes.random(Frame.paddingBlock)])
        await #expect(throws: (any Error).self) { try await OpenChannel.open(phone, over: link, path: .relay, within: .seconds(5)) }
        #expect(phone.hasFailed)
    }

    /// A message of the answer's length is read as the answer, over the relay too: the handshake fails on one that is not
    /// the Mac's, as before #1350, since it cannot be told from the answer without reading it.
    @Test func aMessageOfTheAnswersLengthIsReadAsTheAnswer() async throws {
        let (phone, mac) = try Self.connectionHandshakes()
        let link = AnsweringLink(mac, before: [Bytes.random(OpenChannel.connectionAnswerLength)])
        await #expect(throws: (any Error).self) { try await OpenChannel.open(phone, over: link, path: .relay, within: .seconds(5)) }
        #expect(phone.hasFailed)
    }

    /// Letting messages pass does not lengthen the wait: with no answer after them, the handshake ends at its limit.
    @Test func theWaitKeepsItsLimitWhileMessagesAreLetPass() async throws {
        let (phone, mac) = try Self.connectionHandshakes()
        let link = AnsweringLink(mac, before: Array(try Self.theChannelBeforesMessages().prefix(2)), answers: false)
        let began = ContinuousClock.now
        await #expect(throws: LinkError.timedOut) { try await OpenChannel.open(phone, over: link, path: .relay, within: .milliseconds(500)) }
        let took = ContinuousClock.now - began
        #expect(took >= .milliseconds(500) && took < .seconds(5), "\(took)")
        #expect(!phone.hasFailed, "nothing was read")
        #expect(link.inbox.isFinished)
    }

    /// One cutoff for the whole wait, fixed when the first message has gone: strays coming one by one, the last just
    /// before it, do not move it, and the answer after it is not taken. A wait made again for each read would have
    /// taken it.
    @Test func strayMessagesOverTimeDoNotMoveTheCutoff() async throws {
        let (phone, mac) = try Self.connectionHandshakes()
        let strays = Array(try Self.theChannelBeforesMessages().prefix(3))
        let limit = Duration.seconds(1)
        let link = AnsweringLink(mac, before: strays, at: [.milliseconds(300), .milliseconds(600), .milliseconds(900), .milliseconds(1_400)])
        let began = ContinuousClock.now
        await #expect(throws: LinkError.timedOut) { try await OpenChannel.open(phone, over: link, path: .relay, within: limit) }
        let took = ContinuousClock.now - began
        #expect(took >= limit && took < .seconds(5), "at the cutoff: \(took)")
        #expect(!phone.hasFailed, "nothing was read as the answer")
        #expect(link.inbox.isFinished)
    }

    @Test(arguments: [1, 2, 3])
    func scriptedRelayReadsShareOneCutoffAndTakeTheAnswer(strays: Int) async throws {
        let (phone, mac) = try Self.connectionHandshakes()
        try mac.readMessage(try phone.writeMessage())
        let answer = try mac.writeMessage()
        let before = try Self.theChannelBeforesMessages().prefix(strays)
        let reads = zip([200, 450, 900], before).map { ($0.0, Optional($0.1)) }
        let script = RelayAnswerScript(reads + [(950, answer)])

        let selected = try await script.answer()
        let expected = [1_000, 800, 550, 100].prefix(strays + 1).map { Duration.milliseconds($0) }
        #expect(script.waits == expected)
        #expect(selected == answer)
        try phone.readMessage(selected)
        #expect(phone.isComplete)
    }

    @Test(arguments: [false, true])
    func scriptedRelayReadAfterTheCutoffTimesOut(returnsAnswer: Bool) async throws {
        let (phone, mac) = try Self.connectionHandshakes()
        try mac.readMessage(try phone.writeMessage())
        let answer = try mac.writeMessage()
        // Both outcomes are late for the handshake, but would be in time for a new one-second wait at 600 ms.
        let script = RelayAnswerScript([(600, Data([0])), (1_100, returnsAnswer ? answer : nil)])

        await #expect(throws: LinkError.timedOut) { try await script.answer() }
        #expect(script.waits.count == 2)
    }

    @Test func scriptedRelayReadReturningNilBeforeTheCutoffIsClosed() async {
        let script = RelayAnswerScript([(200, Data([0])), (450, nil)])

        await #expect(throws: LinkError.closed) { try await script.answer() }
        #expect(script.waits == [.seconds(1), .milliseconds(800)])
    }

    @Test func scriptedRelayReadTakesTheFourthStrayInsteadOfTheAnswer() async throws {
        let (phone, mac) = try Self.connectionHandshakes()
        try mac.readMessage(try phone.writeMessage())
        let answer = try mac.writeMessage()
        let strays = try Self.theChannelBeforesMessages()
        let reads = zip([200, 450, 900, 950], strays).map { ($0.0, Optional($0.1)) }
        let script = RelayAnswerScript(reads + [(975, answer)])

        let selected = try await script.answer()
        #expect(script.waits == [.seconds(1), .milliseconds(800), .milliseconds(550), .milliseconds(100)])
        #expect(selected == strays[3])
        #expect(throws: (any Error).self) { try phone.readMessage(selected) }
        #expect(phone.hasFailed)
    }

    private final class RelayAnswerScript: MessageLink {
        let inbox = Inbox<Data>()
        // The instant is just an origin. Only the script advances the clock.
        private let start = ContinuousClock.now
        private let reads: [(milliseconds: Int, message: Data?)]
        private let state = Mutex((elapsed: Duration.zero, waits: [Duration]()))

        init(_ reads: [(milliseconds: Int, message: Data?)]) { self.reads = reads }

        var waits: [Duration] { state.withLock { $0.waits } }

        func answer() async throws -> Data {
            try await OpenChannel.relayAnswer(
                over: self, cutoff: start + .seconds(1),
                now: { self.state.withLock { self.start + $0.elapsed } },
                next: { _, left in try self.read(within: left) })
        }

        private func read(within left: Duration) throws -> Data? {
            try state.withLock { state in
                let index = state.waits.count
                state.waits.append(left)
                try #require(reads.indices.contains(index), "the handshake made a read the script did not offer")
                let read = reads[index]
                state.elapsed = .milliseconds(read.milliseconds)
                return read.message
            }
        }

        func send(_ message: Data) async throws {
            Issue.record("the scripted wait must not send on the link")
            throw LinkError.closed
        }

        func close() { inbox.finish() }
    }

    /// The bound is three, as remotekit.md says: written here as the number, not read from `OpenChannel.strayBound`, so
    /// that changing it is a change someone means. Three messages that cannot be the answer are let pass, and the answer
    /// after them completes the handshake; with four, the fourth is read as the answer and fails it, the true answer left
    /// unread behind it.
    @Test func theBoundIsThree() async throws {
        let three = try Self.connectionHandshakes()
        let link = AnsweringLink(three.mac, before: Array(try Self.theChannelBeforesMessages().prefix(3)))
        let channel = try await OpenChannel.open(three.phone, over: link, path: .relay, within: .seconds(5))
        channel.drop()
        #expect(!three.phone.hasFailed && three.phone.isComplete)

        let four = try Self.connectionHandshakes()
        let strays = try Self.theChannelBeforesMessages()
        #expect(strays.count == 4)
        let failing = AnsweringLink(four.mac, before: strays)
        await #expect(throws: (any Error).self) { try await OpenChannel.open(four.phone, over: failing, path: .relay, within: .seconds(5)) }
        #expect(four.phone.hasFailed)
        #expect(failing.inbox.isFinished)
        let left = await failing.inbox.next()
        #expect(left?.count == OpenChannel.connectionAnswerLength, "the true answer is what is left: the fourth was the one read")
        #expect(await failing.inbox.next() == nil)
    }

    /// A stop, a start and a second stop within a stop's limit (#1188): each stop's hold on the relay connection is its own.
    /// The first's limit, which ends while the second session's attach still waits for the Mac's answer, does not close
    /// the connection under it; the second session is ended at the Mac once answered, and only then is the connection
    /// closed.
    @Test func aStopAStartAndASecondStopEachEndTheirSessionAtTheMac() async throws {
        // Each attach answered six seconds on: the second is sent once the first is answered, about six seconds after the
        // first stop, and answered about twelve after it, past the first stop's limit of eleven.
        let paired = try await Self.paired(TestMac.Rules(attachAnswerAfter: .seconds(6)))
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: UnansweredDialer())
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(30) { paired.mac.state.withLock { $0.attaches.count } == 1 })
        let first = ContinuousClock.now
        connection.stop()
        connection.start()
        #expect(await Wait.until(20) { paired.mac.state.withLock { $0.attaches.count } == 2 }, "the second session's attach, once the first is answered")
        #expect(paired.mac.state.withLock { $0.sessionEnds } == 1, "the first session ended at the Mac")
        connection.stop()
        #expect(ContinuousClock.now - first < Attach.answerWithin, "the second stop comes within the first's limit: \(ContinuousClock.now - first)")

        #expect(
            await Wait.until(20) { paired.mac.state.withLock { $0.sessionEnds } == 2 },
            "the second session is ended at the Mac too: \(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] })")
        #expect(ContinuousClock.now - first > Attach.answerWithin + .seconds(1), "after the first stop's limit had passed")
        #expect(await Wait.until(5) { relay.closed.withLock { $0 } == relay.connections.withLock { $0 } }, "then the relay's connection is closed")
        #expect(relay.connections.withLock { $0 } == 1)
    }

    /// A relay connection kept open for a stop's attach (#1188): when the relay drops it, it is not dialled again, with a
    /// hello the device key signs for nothing, since what it was kept for went with that socket.
    ///
    /// The session ends while its attach is being signed (#1254, from #1257's read): the stop's hold on the connection then
    /// outlasts the drop by seconds, the client's own wait before it connects again passing meanwhile, so that only the
    /// drop's own stop keeps it from a second connection. (A hold on an attach already sent ends with the attach's link,
    /// which the drop closes, and that alone would stop the connection before the client's wait has passed.)
    ///
    /// The drop's decision is held before its stop lands, past the client's wait before it dials again, as a busy runner
    /// held it (#1254, GitHub's job 156571688063, a second connection at both counts): the decision itself, not how soon
    /// the stop that follows it comes, keeps the client from dialling again. The hold ends early at a second connection.
    @Test func aRelayConnectionKeptForAStopIsNotDialledAgainWhenItDrops() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let presence = try #require(paired.keys.software?.softwarePresence)
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: UnansweredDialer())
        let decided = Mutex(false)
        connection.whenRelayDropEnds = {
            decided.withLock { $0 = true }
            await Self.holdPastTheBackoff { relay.connections.withLock { $0 } }
        }
        let signed = presence.begun.withLock { $0 }
        presence.signDelay.withLock { $0 = .seconds(4) }
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(30) { presence.begun.withLock { $0 } > signed }, "the attach over the relay is being signed")
        connection.stop()
        relay.dropAll()
        #expect(await Wait.until(10) { decided.withLock { $0 } }, "the drop decided to stop the kept connection")
        // Past the client's first wait before it connects again (a second at most), the hold still on.
        try await Task.sleep(for: .seconds(2))
        #expect(relay.connections.withLock { $0 } == 1, "not dialled again while the stop's hold lasts")
        // And once the signature is done and the attach given up, nothing more.
        try await Task.sleep(for: .seconds(4))
        #expect(relay.connections.withLock { $0 } == 1, "nor after")
        #expect(paired.mac.state.withLock { $0.attaches.count } == 0, "the attach of the stopped session never went")
        presence.signDelay.withLock { $0 = .zero }

        // The same at the relay path itself, with no session to end it: kept for this socket alone, a drop stops it.
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let held = PassingRelay(.connected(paired.mac))
        var options = RelayOptions()
        options.backoff = RelayBackoff(first: 100, longest: 200)
        let path = try RelayPath(
            mac: try record.mac(), keys: try #require(try paired.keys.keys()), build: RelayBuild("1")!, connector: held, options: options, changed: { _ in })
        let pathDecided = Mutex(false)
        path.whenDropEnds.withLock {
            $0 = {
                pathDecided.withLock { $0 = true }
                await Self.holdPastTheBackoff { held.connections.withLock { $0 } }
            }
        }
        path.start()
        #expect(await Wait.until { path.status.ready })
        path.holdThisSocketOnly()
        held.dropAll()
        #expect(await Wait.until(10) { pathDecided.withLock { $0 } }, "the drop decided to stop the kept path")
        try await Task.sleep(for: .seconds(1))
        #expect(held.connections.withLock { $0 } == 1 && path.isStopped, "stopped, not connected again")

        // Not held, the same drop is a new socket.
        let kept = PassingRelay(.connected(paired.mac))
        let session = try RelayPath(
            mac: try record.mac(), keys: try #require(try paired.keys.keys()), build: RelayBuild("1")!, connector: kept, options: options, changed: { _ in })
        session.start()
        defer { session.stop() }
        #expect(await Wait.until { session.status.ready })
        kept.dropAll()
        #expect(await Wait.until { kept.connections.withLock { $0 } == 2 && session.status.ready })
    }

    /// For a relay path's hook (`RelayPath.whenDropEnds`): holds the drop's decision for two seconds, past the client's
    /// wait before it dials again (a second at most with the default backoff), or until `connections` counts a second
    /// connection, which the decision should have kept from coming (#1254).
    nonisolated static func holdPastTheBackoff(_ connections: @Sendable () -> Int) async {
        let end = ContinuousClock.now + .seconds(2)
        while connections() < 2, ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(10)) }
    }

    /// The client drops the events its reader has not taken past `RelayOptions.eventBuffer`, closes that socket and opens
    /// another, and the drop of the socket closed is among the events dropped (remotekit.md; #1273, the failures on
    /// GitHub's runners): the relay path hears of no drop. It takes the next socket's opening for one, so that the channel
    /// on the socket that went is closed, rather than left open with nothing to carry it.
    @Test func aDropTheClientCouldNotReportClosesTheChannelOnThatSocket() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let relay = FloodingRelay(flood: 8)
        var options = RelayOptions()
        options.eventBuffer = 2
        // Half a second to a second before the next socket: the reader is free again by then.
        options.backoff = RelayBackoff(first: 1_000, longest: 1_000)
        // The reader is held at the first ready until the client has closed that socket for the events it could not hold,
        // and a little longer, so that the client's word of that drop finds its buffer still full.
        let held = Mutex(false)
        let path = try RelayPath(
            mac: try record.mac(), keys: try #require(try paired.keys.keys()), build: RelayBuild("1")!, connector: relay, options: options,
            changed: { status in
                guard status.ready, !held.withLock({ was in defer { was = true }; return was }) else { return }
                let end = Date().addingTimeInterval(10)
                while relay.closed.withLock({ $0 }) == 0, Date() < end { usleep(5_000) }
                usleep(300_000)
            })
        path.start()
        defer { path.stop() }
        #expect(await Wait.until(10) { path.status.ready })
        let link = try await path.openLink(within: .seconds(5))
        #expect(await Wait.until(10) { relay.closed.withLock { $0 } == 1 }, "the client closed the flooded socket")
        #expect(await Wait.until(10) { link.inbox.isFinished }, "the channel on the socket that went is closed")
        #expect(await Wait.until(10) { relay.connections.withLock { $0 } == 2 && path.status.ready }, "and the next socket is ready")
    }

    /// A relay connection kept for a stop's last words (#1188) whose drop the client could not report, the client's word
    /// that it opens the next socket lost too (#1254, from #1274's read). The client asks the path before it dials again
    /// (#1254, from GitHub's job 156571688063): that is taken for the drop, which stops the kept path as a reported drop
    /// does, closes the channel on it and marks it not ready, and the client is stopped there, with no next socket and
    /// no hello signed for it. (Before, the client dialled that socket, and its `ready` was the first the path heard.)
    @Test func aKeptConnectionWhoseDropWentUnreportedIsNotMadeReadyAgain() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let relay = FloodingRelay(flood: 8, held: true)
        var options = RelayOptions()
        options.eventBuffer = 2
        options.backoff = RelayBackoff(first: 100, longest: 200)
        let linkOpen = Mutex(false)
        let statuses = Mutex<[RelayPath.Status]>([])
        // The reader is held at the first ready, the test's link open, while the relay floods the client's buffer of 2
        // behind it: the client closes that socket and would open the next, and its words of both, `disconnected` and
        // `connecting`, find no room. The reader is let go once the path has said it is not ready.
        let path = try RelayPath(
            mac: try record.mac(), keys: try #require(try paired.keys.keys()), build: RelayBuild("1")!, connector: relay, options: options,
            changed: { status in
                let first = statuses.withLock { statuses in
                    statuses.append(status)
                    return statuses.count == 1
                }
                guard first else { return }
                let end = Date().addingTimeInterval(10)
                while !linkOpen.withLock({ $0 }), Date() < end { usleep(5_000) }
                relay.floodNow()
                while statuses.withLock({ $0.count }) < 2, Date() < end { usleep(5_000) }
            })
        path.holdThisSocketOnly()
        path.start()
        defer { path.stop() }
        #expect(await Wait.until(10) { path.status.ready })
        let link = try await path.openLink(within: .seconds(5))
        linkOpen.withLock { $0 = true }
        #expect(await Wait.until(10) { path.isStopped }, "the drop no one reported stopped the kept path")
        #expect(await Wait.until(10) { link.inbox.isFinished }, "and closed the channel on it")
        // Past the client's wait before it would dial again, and the reader let go.
        try await Task.sleep(for: .milliseconds(500))
        // What the path says after the drop is the drop, and its client's stop if its word found room: never a ready.
        let said = statuses.withLock { $0.map(\.ready) }
        #expect(said.count >= 2 && said.first == true && !said.dropFirst().contains(true), "ready, the drop, the stop: \(said)")
        #expect(!path.status.ready)
        #expect(relay.connections.withLock { $0 } == 1, "not dialled again: the client stopped at its next dial")
        #expect(relay.closed.withLock { $0 } == 1, "the flooded socket closed by the client")
    }

    /// A path the session's `stop()` stopped, its socket's drop reported first, then the next socket's `ready` reaching it
    /// before the client's own stop has landed (#1254, item 105, from #1278's read): it is not marked ready, and it takes
    /// no mailbox there. The reader is held at that `ready` while the path is stopped, then let go.
    @Test func aStoppedPathIsNotMadeReadyByAReadyBeforeItsClientStops() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let relay = PassingRelay(.connected(paired.mac))
        var options = RelayOptions()
        options.backoff = RelayBackoff(first: 100, longest: 200)
        let statuses = Mutex<[RelayPath.Status]>([])
        let path = try RelayPath(
            mac: try record.mac(), keys: try #require(try paired.keys.keys()), build: RelayBuild("1")!, connector: relay, options: options,
            changed: { status in statuses.withLock { $0.append(status) } })
        let hold = SecondReadyHold()
        // A reader, so that a take would begin at a `ready`; the relay in memory never answers it.
        path.read(with: NoMail())
        RelayPath.$beforeEachEvent.withValue({ await hold.before($0) }) { path.start() }
        defer { path.stop() }
        #expect(await Wait.until(10) { path.status.ready && path.takes.withLock { $0 } == 1 }, "ready, and the mailbox taken on it")
        relay.dropAll()
        #expect(await Wait.until(10) { hold.holding }, "the next socket's ready, held before the path hears it")
        #expect(statuses.withLock { $0.map(\.ready) } == [true, false], "the drop was reported: \(statuses.withLock { $0.map(\.ready) })")
        path.stop()
        hold.release()
        // What the path says after the drop is its client's stop alone.
        #expect(await Wait.until(10) { statuses.withLock { $0.count } >= 3 })
        try await Task.sleep(for: .milliseconds(300))
        #expect(
            statuses.withLock { $0.map(\.ready) } == [true, false, false],
            "ready, the drop, the stop: \(statuses.withLock { $0.map(\.ready) })")
        #expect(!path.status.ready && path.isStopped)
        #expect(path.takes.withLock { $0 } == 1, "no take on the stopped path")
    }

    /// A path stopped while it still says ready, its client's word of the stop not heard yet (#1254, item 109, from
    /// #1280's read): a reader joined then begins no take (`takeIfDue`). The reader is held before every event from the
    /// stop on, so the path stays ready. A taker started there would begin no take either, its loop checking the stop
    /// again, so it is the path's own count of the taker's starts (`takers`, a debug build's) that holds `takeIfDue`'s
    /// start check (#1254, item 121), as `givers` holds the giver's below.
    @Test func aStoppedPathThatStillSaysReadyTakesNothing() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let relay = PassingRelay(.connected(paired.mac))
        let path = try RelayPath(
            mac: try record.mac(), keys: try #require(try paired.keys.keys()), build: RelayBuild("1")!, connector: relay,
            options: RelayOptions(), changed: { _ in })
        let held = EventsHeld()
        RelayPath.$beforeEachEvent.withValue({ await held.before($0) }) { path.start() }
        defer {
            held.release()
            path.stop()
        }
        #expect(await Wait.until(10) { path.status.ready })
        held.arm()
        path.stop()
        // A reader, which owes a take.
        path.read(with: NoMail())
        try await Task.sleep(for: .milliseconds(500))
        #expect(path.status.ready && path.isStopped, "stopped, and still saying ready")
        #expect(path.takers.withLock { $0 } == 0, "no taker started on the stopped path")
        #expect(path.takes.withLock { $0 } == 0, "no take on the stopped path")
    }

    /// The same for a taker already running when the path is stopped (#1254, item 109): its take, under way, ends with
    /// the client's stop, and the take a reader joined meanwhile owes is not begun after the pause, the path stopped
    /// though it still says ready.
    @Test func aStoppedPathsRunningTakerBeginsNoOtherTake() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let relay = PassingRelay(.connected(paired.mac))
        let path = try RelayPath(
            mac: try record.mac(), keys: try #require(try paired.keys.keys()), build: RelayBuild("1")!, connector: relay,
            options: RelayOptions(), changed: { _ in })
        let held = EventsHeld()
        // A reader, so that a take begins at the `ready`; the relay in memory never answers it.
        path.read(with: NoMail())
        RelayPath.$beforeEachEvent.withValue({ await held.before($0) }) { path.start() }
        defer {
            held.release()
            path.stop()
        }
        #expect(await Wait.until(10) { path.status.ready && path.takes.withLock { $0 } == 1 }, "ready, and a take under way")
        // Another take owed, while the first runs.
        path.read(with: NoMail())
        held.arm()
        path.stop()
        // The first take ends with the stop, then the taker waits out its pause (two seconds after a take that kept
        // nothing) before it looks again.
        try await Task.sleep(for: RelayPath.takePause * 2 + .seconds(1))
        #expect(path.status.ready && path.isStopped, "stopped, and still saying ready")
        #expect(path.takes.withLock { $0 } == 1, "no take begun on the stopped path")
        #expect(path.takers.withLock { $0 } == 1, "the one taker, started at the ready, and no other")
    }

    /// The giver's own checks of a stop (`giveIfDue`, #1254, items 109 and 116), as the taker's above: a token given to a
    /// path stopped while it still says ready starts no giver. A stopped client would refuse its request before sending
    /// it, so it is the path's own count (`givers`, a debug build's) that tells.
    @Test func aStoppedPathThatStillSaysReadyStartsNoGiver() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let relay = PassingRelay(.connected(paired.mac))
        let path = try RelayPath(
            mac: try record.mac(), keys: try #require(try paired.keys.keys()), build: RelayBuild("1")!, connector: relay,
            options: RelayOptions(), changed: { _ in })
        let held = EventsHeld()
        RelayPath.$beforeEachEvent.withValue({ await held.before($0) }) { path.start() }
        defer {
            held.release()
            path.stop()
        }
        #expect(await Wait.until(10) { path.status.ready })
        #expect(path.givers.withLock { $0 } == 0, "nothing to give yet")
        held.arm()
        path.stop()
        // A token, which is due at once on a ready path.
        path.give(RelayPushToken(deviceToken: Self.firstToken, environment: .development))
        try await Task.sleep(for: .milliseconds(500))
        #expect(path.status.ready && path.isStopped, "stopped, and still saying ready")
        #expect(path.givers.withLock { $0 } == 0, "no giver started on the stopped path")
        #expect(path.gives.withLock { $0 } == 0 && relay.tokens.withLock { $0.isEmpty })
    }

    /// The same for a giver already running when the path is stopped (#1254, items 109 and 116): its request, under way
    /// and never answered, ends with the client's stop, and the next request due (a Live Activity's token) is not begun,
    /// the path stopped though it still says ready.
    @Test func aStoppedPathsRunningGiverBeginsNoOtherRequest() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        var record = paired.record
        record.relay = "wss://relay.example.dev/v1"
        let relay = LyingRelay(.neverAnswerTokens)
        let path = try RelayPath(
            mac: try record.mac(), keys: try #require(try paired.keys.keys()), build: RelayBuild("1")!, connector: relay,
            options: RelayOptions(), changed: { _ in })
        // Two requests due at the `ready`: the device token first, which the relay never answers, then an activity's.
        path.give(RelayPushToken(deviceToken: Self.firstToken, environment: .development))
        path.give(activities: RelayActivities(tokens: [ItemID.random(): RelayActivityToken(apns: Self.activityToken, environment: .development)]))
        let held = EventsHeld()
        RelayPath.$beforeEachEvent.withValue({ await held.before($0) }) { path.start() }
        defer {
            held.release()
            path.stop()
        }
        #expect(await Wait.until(10) { path.status.ready && relay.tokens.withLock { $0.count } == 1 }, "ready, and the token under way")
        #expect(path.givers.withLock { $0 } == 1 && path.gives.withLock { $0 } == 1)
        held.arm()
        path.stop()
        try await Task.sleep(for: .seconds(1))
        #expect(path.status.ready && path.isStopped, "stopped, and still saying ready")
        #expect(path.gives.withLock { $0 } == 1, "no request begun on the stopped path")
        #expect(relay.activities.withLock { $0.isEmpty })
    }

    /// The client's buffer overflows in the middle of a session over the relay, its words that the socket dropped and that
    /// it opens the next lost with the rest, as on a phone whose relay path falls behind (#1254, from #1274's read; with
    /// room for a few hundred events, not the 100,000 of `routes()`). The session goes on as after any drop of its channel
    /// (iphone-app.md, "Moving between paths mid-session"): resumed over the next socket, with every line once, and the
    /// tokens given again once on it, none twice on one socket.
    @Test func anOverflowMidSessionResumesItWithEveryLineAndTokenOnce() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let relay = PassingRelay(.connected(paired.mac))
        // Room for every event the attach brings, so that the only overflow is the one made below.
        let hold = OverflowHold(relay, room: Self.overflowRoom)
        var routes = ConnectionTests.routes()
        routes.relayConnector = hold
        routes.relayOptions.eventBuffer = Self.overflowRoom
        routes.relayOptions.backoff = RelayBackoff(first: 100, longest: 200)
        // No address and no Bonjour: the session is on the relay, and stays there.
        var record = paired.record
        record.addresses = []
        record.relay = "wss://relay.example.dev/v1"
        let token = TestDeviceToken(Self.firstToken)
        let activities = LiveActivityTokens()
        let activity = ItemID.random()
        activities.give(Self.activityToken, for: activity.text)
        let connection = try RemoteConnection(
            record: record, keys: try #require(try paired.keys.keys()), keyStore: paired.keys, store: paired.store, routes: routes,
            pushTokens: Self.tokens(token), activityTokens: Self.activities(activities))
        connection.backoff = RelayBackoff(first: 100, longest: 400)
        let app = AppSession()
        let transport = connection.transport()
        app.start(transport, as: .connecting)
        RelayPath.$beforeEachEvent.withValue({ await hold.before($0) }) { connection.start() }
        defer { connection.stop() }
        #expect(await Wait.until { connection.connection == .connected(.relay, relayReachable: true) }, "\(connection.connection)")
        #expect(await Wait.until { !app.engine.projects.isEmpty && Int(transport.received) == paired.mac.sentInSession })
        #expect(await Wait.until { relay.tokens.withLock { $0.count } == 1 && relay.activities.withLock { $0.count } == 1 })
        let before = transport.received
        #expect(hold.eventsBeforeHold < Self.overflowRoom, "all the attach brought fit in the room: \(hold.eventsBeforeHold) events")

        // The reader held, the Mac sends more than the client holds for it.
        hold.hold()
        for n in 0..<(Self.overflowRoom + 50) { paired.mac.sendEvent(#"{"event":"pi2-test","n":\#(n)}"#) }
        #expect(await Wait.until(30) { relay.connections.withLock { $0 } == 2 }, "the client gave up the flooded socket and opened the next")
        #expect(relay.closed.withLock { $0 } == 1 && relay.dropped.withLock { $0 } == 0, "closed by the client, for its buffer")
        #expect(hold.lostTheirWord, "its words of the drop and of the next socket were lost")

        // The session, resumed on the next socket.
        #expect(
            await Wait.until(30) { paired.mac.state.withLock { $0.attaches.count } == 2 && connection.connection == .connected(.relay, relayReachable: true) },
            "resumed over the relay: \(connection.connection)")
        let attaches = paired.mac.state.withLock { $0.attaches }
        #expect(attaches.map { $0.session != nil } == [false, true], "the one session, resumed")
        #expect(paired.mac.state.withLock { $0.sessionEnds } == 0)
        #expect(connection.transport() === transport, "the same session, so the same transport")
        #expect(
            await Wait.until(30) { Int(transport.received) == paired.mac.sentInSession },
            "every line the Mac sent came: \(transport.received) of \(paired.mac.sentInSession)")
        #expect(Int(transport.received - before) >= Self.overflowRoom + 50, "the lines sent in the overflow among them")

        // The tokens: once on each socket.
        #expect(await Wait.until(30) { relay.tokens.withLock { $0.count } == 2 && relay.activities.withLock { $0.count } == 2 })
        try await Task.sleep(for: .seconds(1))
        #expect(Self.given(relay.tokens.withLock { $0 }).map(\.connection) == [1, 2], "the device token once on each socket")
        #expect(Self.said(relay.activities.withLock { $0 }).map(\.connection) == [1, 2], "the activity's token once on each socket")
        #expect(Int(transport.received) == paired.mac.sentInSession, "and no line twice")
        #expect(paired.mac.state.withLock { $0.attaches.count } == 2)
        #expect(relay.connections.withLock { $0 } == 2)
        #expect(try Self.presenceSignedOncePerChannel(paired) == nil)
    }

    /// The relay client's room in `anOverflowMidSession…`: more events than the attach brings (the recorded session's
    /// lines and the channel's own), so that nothing overflows but what the test floods.
    static let overflowRoom = 2_000

    /// The relay drops a connection kept for a stop just as pi² opens again (#1254, from #1257's read): the drop has
    /// decided to stop that connection when the next session would take it back. The two are decided under one lock, so
    /// the next session is not handed a connection that is then stopped under it, which would leave it no relay until the
    /// next lock: it opens a new one, and reaches the Mac through it.
    ///
    /// The session ends while its attach is being signed, as in `aRelayConnectionKeptForAStopIsNotDialledAgainWhenItDrops`
    /// (#1254, from #1268's read): the stop's hold then outlasts the drop, and the path is still kept when pi² opens again.
    /// An attach already sent would fail as the drop closes its link, and its hold's end could stop the path first, which
    /// left the next session a new connection with the fix out too, in 8 runs of 20.
    @Test func aDropAsPiOpensAgainLeavesTheNextSessionANewRelayConnection() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let presence = try #require(paired.keys.software?.softwarePresence)
        let relay = PassingRelay(.connected(paired.mac))
        let connection = try Self.connection(paired, relay: relay, dialer: UnansweredDialer())
        // pi² opens again between the drop's decision and the stop it decided.
        let reopened = Mutex(false)
        connection.whenRelayDropEnds = { [weak connection] in
            await connection?.start()
            reopened.withLock { $0 = true }
        }
        let signed = presence.begun.withLock { $0 }
        presence.signDelay.withLock { $0 = .seconds(4) }
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(30) { presence.begun.withLock { $0 } > signed }, "the attach over the relay is being signed")
        connection.stop()
        // The next session's attach is signed at once.
        presence.signDelay.withLock { $0 = .zero }
        relay.dropAll()
        #expect(await Wait.until(10) { reopened.withLock { $0 } }, "pi² opened again as the drop ended the kept connection")
        #expect(
            await Wait.until(30) { connection.connection == .connected(.relay, relayReachable: true) },
            "the next session reaches the Mac through the relay: \(connection.connection)")
        #expect(relay.connections.withLock { $0 } == 2, "on a new connection")
    }

    /// The session ends (`stop`) while the connection's first attach is being signed, before it goes (#1169): it never
    /// goes, so the Mac opens nothing.
    @Test func aStopBeforeTheFirstAttachGoesSendsNoAttach() async throws {
        let paired = try await Self.paired()
        defer { paired.mac.stop() }
        let presence = try #require(paired.keys.software?.softwarePresence)
        let signed = presence.begun.withLock { $0 }
        presence.signDelay.withLock { $0 = .milliseconds(2_000) }
        let connection = try Self.connection(paired)
        connection.start()
        defer { connection.stop() }
        #expect(await Wait.until(30) { presence.begun.withLock { $0 } > signed }, "the attach is being signed")
        connection.stop()

        // Past the signature's two seconds, and the Mac's answer had one gone.
        try await Task.sleep(for: .milliseconds(3_000))
        #expect(paired.mac.state.withLock { $0.attaches.count } == 0, "no attach goes once the person stopped")
        #expect(paired.mac.state.withLock { [$0.attachedCount, $0.sessionEnds] as [Int] } == [0, 0])
        if case .outOfReach = connection.connection {} else {
            Issue.record("the bar says \(connection.connection) after the stop")
        }
    }

    @Test func everyProblemHasWordsOfItsOwn() {
        let problems: [ConnectionProblem] = [
            .update, .suspended, .presence, .clock, .faceID(.sessionNotOpen), .faceID(.faceIDNotPassed), .macNotProved, .presenceKeyWaits, .presenceKeyNotTaken, .presenceKeyNoAnswer,
            .relaySaid("left"), .relaySaid("update-required"), .relaySaid("new-word"),
        ]
        let words = problems.map(\.words)
        #expect(Set(words).count == words.count)
        #expect(words.allSatisfy { $0.hasSuffix(".") })
    }
}

/// A relay in memory whose first socket, once ready, sends `flood` channel messages at once (#1273): more than a client
/// with a small event buffer holds for a reader that is busy, so that the client closes that socket and opens another.
///
/// `held` (#1254): the first socket floods only at `floodNow()`, and every later one answers its hello only once
/// `letTheNextIn()` was called, each at the test's word.
final class FloodingRelay: RelayConnector {
    let flood: Int
    let held: Bool
    let connections = Mutex(0)
    /// How many of its sockets the client closed.
    let closed = Mutex(0)
    /// With `held`: the first socket, for `floodNow`; a later one whose hello waits; and whether hellos are answered.
    fileprivate let gate = Mutex<(first: FloodingSocket?, waiting: FloodingSocket?, open: Bool)>((nil, nil, false))

    init(flood: Int, held: Bool = false) {
        self.flood = flood
        self.held = held
    }

    func connect(to url: URL, pairing: PairingID?) async throws -> any RelaySocket {
        let number = connections.withLock { count in
            count += 1
            return count
        }
        let socket = FloodingSocket(relay: self, flood: number == 1 && !held ? flood : 0, helloWaits: held && number > 1)
        if number == 1 { gate.withLock { $0.first = socket } }
        return socket
    }

    /// The first socket's flood, now (`held`).
    func floodNow() {
        gate.withLock { $0.first }?.pushFlood(flood)
    }

    /// Answers the hello of a later socket, now or as it comes (`held`).
    func letTheNextIn() {
        let waiting = gate.withLock { gate in
            gate.open = true
            defer { gate.waiting = nil }
            return gate.waiting
        }
        waiting?.challenge()
    }
}

final class FloodingSocket: RelaySocket {
    private let relay: FloodingRelay
    private let flood: Int
    private let helloWaits: Bool
    private let frames = Inbox<RelayFrame>()

    init(relay: FloodingRelay, flood: Int, helloWaits: Bool = false) {
        self.relay = relay
        self.flood = flood
        self.helloWaits = helloWaits
    }

    fileprivate func challenge() {
        frames.push(.text(JSON.text(.object([("challenge", .string(Base64URL.encode(Bytes.random(32))))]))))
    }

    fileprivate func pushFlood(_ count: Int) {
        for index in 0..<count { frames.push(.binary(Data([UInt8(index), 1, 2, 3]))) }
    }

    func send(_ frame: RelayFrame) async throws {
        guard !frames.isFinished else { throw RelaySocketClosed() }
        guard case let .text(text) = frame else { return }
        if text.hasPrefix(#"{"hello""#) {
            let now = !helloWaits || relay.gate.withLock { gate in
                if !gate.open { gate.waiting = self }
                return gate.open
            }
            if now { challenge() }
        } else if text.hasPrefix(#"{"proof""#) {
            frames.push(.text(JSON.text(.object([("ready", .object([("mac", .bool(true)), ("mail", .integer(0))]))]))))
            pushFlood(flood)
        } else if text.hasPrefix(#"{"ping""#) {
            frames.push(.text(JSON.text(.object([("pong", .object([]))]))))
        }
    }

    func receive() async throws -> RelayFrame {
        if let frame = await frames.next() { return frame }
        throw RelaySocketClosed(code: 1000, reason: nil)
    }

    func close() {
        if !frames.isFinished { relay.closed.withLock { $0 += 1 } }
        frames.finish()
    }
}

/// The relay in memory, with the relay path's reader held from `hold()` on (`RelayPath.beforeEachEvent`), as a busy
/// phone's can be (#1254): at the client's next event, until the client has given up that socket and asks for the next;
/// and that next socket opened only once the reader has come to every event the client's buffer (`room`) held. So the
/// client's words that the socket dropped and that it opens the next one find no room, and the next socket's `ready` does.
final class OverflowHold: RelayConnector {
    let relay: PassingRelay
    let room: Int
    /// The events the reader came to before `hold()`; from it on, how many, and whether the client asked for a socket
    /// and said it dropped one or opens one.
    private let state = Mutex((holding: false, before: 0, seen: 0, asked: false, heard: false))

    init(_ relay: PassingRelay, room: Int) {
        self.relay = relay
        self.room = room
    }

    func hold() {
        state.withLock { $0.holding = true }
    }

    var eventsBeforeHold: Int { state.withLock { $0.before } }
    /// Whether the reader came to neither the client's `disconnected` nor its `connecting` from `hold()` on.
    var lostTheirWord: Bool { state.withLock { !$0.heard } }

    func connect(to url: URL, pairing: PairingID?) async throws -> any RelaySocket {
        let holding = state.withLock { state in
            if state.holding { state.asked = true }
            return state.holding
        }
        if holding {
            // The event the reader was held at, then every one the buffer held, at most `room`.
            _ = await Wait.untilAsync(30) { self.state.withLock { $0.seen > self.room } }
        }
        return try await relay.connect(to: url, pairing: pairing)
    }

    /// The relay path's hook: holds the reader at the first event from `hold()` on.
    func before(_ event: RelayEvent) async {
        let first = state.withLock { state in
            guard state.holding else {
                state.before += 1
                return false
            }
            state.seen += 1
            switch event {
            case .disconnected, .connecting: state.heard = true
            default: break
            }
            return state.seen == 1
        }
        guard first else { return }
        _ = await Wait.untilAsync(30) { self.state.withLock { $0.asked } }
    }
}

/// The relay path's hook (`RelayPath.beforeEachEvent`) that holds its reader at the second `ready`, until `release()`.
final class SecondReadyHold: Sendable {
    private let state = Mutex((readies: 0, holding: false, released: false))

    var holding: Bool { state.withLock { $0.holding } }

    func release() {
        state.withLock { $0.released = true }
    }

    func before(_ event: RelayEvent) async {
        let hold = state.withLock { state in
            guard case .deviceReady = event else { return false }
            state.readies += 1
            state.holding = state.readies == 2
            return state.holding
        }
        guard hold else { return }
        _ = await Wait.untilAsync(30) { self.state.withLock { $0.released } }
    }
}

/// The relay path's hook (`RelayPath.beforeEachEvent`) that, once armed, holds its reader before every event until
/// `release()`: a path stopped then still says ready, its client's word of the stop not heard.
final class EventsHeld: Sendable {
    private let state = Mutex((armed: false, released: false))

    func arm() {
        state.withLock { $0.armed = true }
    }

    func release() {
        state.withLock { $0.released = true }
    }

    func before(_ event: RelayEvent) async {
        guard state.withLock({ $0.armed && !$0.released }) else { return }
        _ = await Wait.untilAsync(30) { self.state.withLock { $0.released } }
    }
}

/// A mailbox reader that keeps nothing: for a take to begin.
struct NoMail: MailboxReading {
    func keep(_ taken: RelayTaken) async throws -> MailboxKept { MailboxKept() }
    func remembered(_ memory: RelayItemMemory) async {}
}

/// TCP links whose sends each wait first: a phone whose writer gets its turn late.
struct SlowDialer: Dialer {
    func dial(_ endpoint: NWEndpoint, within limit: Duration) async throws -> any MessageLink {
        SlowLink(try await TCPDialer().dial(endpoint, within: limit))
    }
}

final class SlowLink: MessageLink {
    let link: any MessageLink
    var inbox: Inbox<Data> { link.inbox }

    init(_ link: any MessageLink) {
        self.link = link
    }

    func send(_ message: Data) async throws {
        try? await Task.sleep(for: .milliseconds(300))
        try await link.send(message)
    }

    func close() { link.close() }
}

/// The Mac's engine sending lines on a thread of its own, until `stop`: an answer streaming while a session moves (#693).
/// A link to a Mac's handshake in memory (#1350): the phone's first message is read by `mac`, and `before` comes back
/// ahead of its answer, as messages of the channel before come through the relay; with `answers` false, no answer.
/// With `at`, each comes that long after the first message went, the answer last: one by one, over time.
final class AnsweringLink: MessageLink {
    let inbox = Inbox<Data>()
    private let mac: ChannelHandshake
    private let before: [Data]
    private let answers: Bool
    private let at: [Duration]?

    init(_ mac: ChannelHandshake, before: [Data], answers: Bool = true, at: [Duration]? = nil) {
        self.mac = mac
        self.before = before
        self.answers = answers
        self.at = at
    }

    func send(_ message: Data) async throws {
        guard !inbox.isFinished else { throw LinkError.closed }
        guard !mac.isComplete else { return }
        try mac.readMessage(message)
        let messages = before + (answers ? [try mac.writeMessage()] : [])
        guard let at else {
            for message in messages { inbox.push(message) }
            return
        }
        let sent = ContinuousClock.now
        let inbox = inbox
        Task {
            for (message, after) in zip(messages, at) {
                try? await Task.sleep(until: sent + after)
                inbox.push(message)
            }
        }
    }

    func close() { inbox.finish() }
}

final class LineSender: @unchecked Sendable {
    private let mac: TestMac
    private let every: useconds_t
    private let state = Mutex((running: false, number: 0))
    private var thread: Thread?

    /// One line every `every` microseconds, numbered on from the first.
    init(_ mac: TestMac, every: useconds_t = 10_000) {
        self.mac = mac
        self.every = every
    }

    func start() {
        state.withLock { $0.running = true }
        let thread = Thread {
            while self.state.withLock({ $0.running }) {
                let n = self.state.withLock { state in
                    state.number += 1
                    return state.number
                }
                self.mac.sendEvent(#"{"event":"pi2-test","n":\#(n)}"#)
                usleep(self.every)
            }
        }
        self.thread = thread
        thread.start()
    }

    /// Stops it, waiting for its last line.
    func stop() {
        state.withLock { $0.running = false }
        while thread?.isFinished == false { usleep(1_000) }
        thread = nil
    }
}

/// TCP links that connect late: a dial to the Mac at home that takes longer than the relay takes to be ready (#898).
struct LateDialer: Dialer {
    var by: Duration = .milliseconds(300)

    func dial(_ endpoint: NWEndpoint, within limit: Duration) async throws -> any MessageLink {
        try await Task.sleep(for: by)
        return try await TCPDialer().dial(endpoint, within: limit)
    }
}

/// A home path whose dial nothing answers: it waits its limit unless the test gives a shorter one.
struct UnansweredDialer: Dialer {
    var after: Duration? = nil
    var didTimeOut: (@Sendable () -> Void)? = nil

    func dial(_ endpoint: NWEndpoint, within limit: Duration) async throws -> any MessageLink {
        try await Task.sleep(for: min(after ?? limit, limit))
        defer { didTimeOut?() }
        throw LinkError.timedOut
    }
}

/// Bonjour as the test plays it: one service, with the TXT record pi² Remote would give it, found only if its tag is
/// this pairing's.
struct TagFinder: HomeFinder {
    let endpoint: NWEndpoint
    let advertised: String

    func find(homeKey: HomeKey, pairing: PairingID) -> Inbox<NWEndpoint> {
        let found = Inbox<NWEndpoint>()
        if BonjourHomeFinder.recognises(version: "2", tag: advertised, homeKey: homeKey, pairing: pairing) { found.push(endpoint) }
        return found
    }
}

/// A device token as iOS gives it, which a test changes as iOS would (#1203).
@MainActor
@Observable
final class TestDeviceToken {
    var data: Data?

    init(_ data: Data?) {
        self.data = data
    }
}
