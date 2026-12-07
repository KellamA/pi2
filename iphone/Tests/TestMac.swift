
import CryptoKit
import EngineKit
import Foundation
import Network
import RemoteKit
import Synchronization
@testable import pi2

/// A Mac for the phone's tests, made of real RemoteKit with test keys (#680): pi² Remote's side of pairing and of every
/// connection, as `pi2-remote-check` and `pi2-relay-check` play it, over loopback TCP (a listener on 127.0.0.1 only)
/// and through a relay (the local relay, started by `relay/`'s own scripts). Once a phone is attached it answers the
/// engine's lines from the recorded session `pi2-client-check` replays (the app's `ReplayTransport`, as the engine).
///
/// What the test makes it do is in `rules`: the digits the person types, a proof signed by another key, a refusal, a
/// clock, a revocation.
final class TestMac: @unchecked Sendable {
    let identity = P256.Signing.PrivateKey()
    let channelKey = Curve25519.KeyAgreement.PrivateKey()
    let recordKey = P256.KeyAgreement.PrivateKey()
    let relayKey = P256.Signing.PrivateKey()
    let name = "Test Mac"
    let secret = Bytes.random(32)

    struct Rules {
        /// What the person types on the Mac, given the digits the phone showed.
        var type: @Sendable (String) -> String = { $0 }
        /// Signs its proofs with this key, not its identity key: another Mac, or a copy without its Secure Enclave.
        var proofKey: P256.Signing.PrivateKey?
        /// Refuses every attach with this reason.
        var refuse: Refusal.Reason?
        /// Answers a claim, once the digits are typed, with `pairRefused` and this word (or the line as given) in place of `paired`.
        var refusePairing: PairRefusal.Why?
        var refusePairingLine: Data?
        /// Its clock, ahead of the phone's by this much.
        var clockAhead: TimeInterval = 0
        /// Answers an attach with its signed `revoked` line, signed by this key (its own identity key if nil).
        var revokeWithLine = false
        var revocationKey: P256.Signing.PrivateKey?
        /// Holds that `revoked` line until this holds, looked at every 10 ms for ten seconds at most: a revocation that
        /// comes only once the phone has done something else first, as over any path slower than this loopback (#1192).
        var revokeWhen: (@Sendable () -> Bool)?
        /// Takes resumes; false answers every resume `resume: false`.
        var resumes = true
        /// Waits this long before answering an attach that names a session to resume, once it has read and checked it: a
        /// move whose answer is still to come when the phone stops (#1139).
        var resumeAnswerAfter: Duration = .zero
        /// The same for an attach that names no session: the connection's first attach, whose answer is still to come when
        /// the phone stops (#1169).
        var attachAnswerAfter: Duration = .zero
        /// Holds the attach answer until the test opens its gate; the argument says whether this is a resume.
        var beforeAttachAnswer: (@Sendable (Bool) async -> Void)?
        /// Leaves this many attaches unanswered, the first ones: it reads and checks each, then closes the channel, as the
        /// phone sees a Mac whose answer did not come within its ten seconds (3.4).
        var unanswered = 0
        /// Cuts this many of the phone's lines longer than one transport message, the first ones: once the first part of
        /// one has come, the link closes under the phone, as a network that drops mid-line (or pi² Remote cutting a line,
        /// #908). What came of it is not passed on, and not counted in an ack.
        var cutLines = 0
        /// Closes the link under the phone right after taking this many `submit` lines whole, the first ones, before
        /// answering or acknowledging them: the line arrived, but the phone cannot know it. The answer is kept in the
        /// session, for a resume.
        var dropAfterTaking = 0
        /// The same, but after acknowledging the line at once: the phone knows the Mac had it.
        var dropAfterAcking = 0
        /// Answers `submit` as the engine does, once for each request id; the recording refuses it otherwise.
        var takesMessages = false
        /// How it answers an offer of a new presence key (#891), as pi² Remote passes on the engine's answer.
        var offers = OfferAnswer.waiting
        /// Answers the engine's answer requests (`needs.answer`, `inbox.decide`, `inbox.answer`) as the engine takes
        /// them: `{ "id": id, "result": {} }`, once for each request id. The recording alone refuses them.
        var answersNeeds = false
        /// What it does with `devices.forgetSelf`. The recording alone answers it with an error.
        var forgetSelf = ForgetSelf.recording
    }

    enum ForgetSelf: Sendable {
        /// As the recorded session answers what it does not know: an error.
        case recording
        /// As the engine does (`engine/src/devices.ts`, `revoke`): the device revoked, pi² Remote sends the phone its
        /// signed `revoked` line and ends the channel, and the session closes, so the request's `{}` reaches no one.
        case revokes
        /// Taken and never answered, the channel left open: a Mac whose answer never comes (#1087).
        case silent
    }

    enum OfferAnswer: Sendable {
        /// `refused` `presence`: the key waits to be accepted on the Mac.
        case waiting
        /// `presenceKeyAccepted`: the person accepted it; attaches are checked against it from then on.
        case accepted
        /// `bye` alone, as for a refusal the engine gives no word for.
        case nothing
        /// `refused` with this reason, as pi² Remote passes on the engine's refusal of an offer.
        case refused(Refusal.Reason)
        /// A line the phone does not read as an answer to an offer (`attached`), then the close.
        case unreadable
        /// The link closed with no answer and no `bye`, as a network or a relay that drops it (#1016).
        case dropped
        /// No answer at all, the channel left open: the phone's ten seconds run out (#1016).
        case silent
    }

    struct Device {
        let id: DeviceID
        let channelKey: Curve25519.KeyAgreement.PublicKey
        let deviceKey: P256.Signing.PublicKey
        var presenceKey: P256.Signing.PublicKey
    }

    struct State {
        var pairing: PairingID
        var devices: [Device] = []
        var revoked: Set<DeviceID> = []
        var claims: [PairClaim] = []
        var attaches: [AttachClaim] = []
        var attachLines: [Data] = []
        /// Every offer of a new presence key it read (#891).
        var offers: [PresenceKeyOffer] = []
        var challenges: [Data] = []
        var refusedAttaches = 0
        var unansweredAttaches = 0
        var attachedCount = 0
        var current: SessionID?
        var links: [any MessageLink] = []
        var relayLinks: [DeviceID: MacRelayLink] = [:]
        var channels: [MacChannel] = []
        var joined: [RelayJoinNotice] = []
        var paired: [DeviceID] = []
        var sessionEnds = 0
        var requests: [String] = []
        /// The phone's lines cut part way, by `cutLines`.
        var cut = 0
        /// Every `submit` the engine was sent, by request id, and the submission each was given: one for each request id,
        /// as the engine takes a message sent again with its request id once (engine/src/main.ts, `submit`).
        var submits: [String] = []
        var submissions: [String: Int] = [:]
        /// The home tag's key, sent in `paired` and after every `attached`.
        var homeKey = HomeKey.random()
    }

    let rules: Mutex<Rules>
    let state: Mutex<State>
    /// The digits the person types, as the test hands them in after reading them off the phone.
    let typed = Inbox<String>()
    /// The Mac's mailbox items taken (`takeMailbox`), in the order the takes brought them.
    let mailItems = Mutex<[RelayMailItem]>([])
    private var listener: NWListener?
    private(set) var port: UInt16 = 0
    private var relayClient: RelayClient?
    /// Each channel's outgoing lines to the phone, by session, so that a resume can serve what the phone missed.
    private let engines = Mutex<[SessionID: EngineEnd]>([:])

    init(pairing: PairingID = .random(), rules: Rules = Rules()) {
        self.rules = Mutex(rules)
        state = Mutex(State(pairing: pairing))
    }

    var pairing: PairingID { state.withLock { $0.pairing } }

    func payload(relay: String, addresses: [String], expires: Int64? = nil) throws -> PairingPayload {
        try PairingPayload(
            pairing: pairing, macName: name, channelKey: channelKey.publicKey, identityKey: identity.publicKey, recordKey: recordKey.publicKey,
            secret: secret, relay: relay, addresses: addresses, expires: expires ?? Int64(Date().timeIntervalSince1970) + 300)
    }

    // MARK: - Loopback TCP

    /// Listens on 127.0.0.1 only (never another interface, which could ask the firewall), on a port of the system's.
    func listen() async throws -> String {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: parameters)
        let queue = DispatchQueue(label: "test-mac.listener")
        listener.newConnectionHandler = { [weak self] connection in
            connection.start(queue: queue)
            let link = TCPLink(ready: connection)
            self?.state.withLock { $0.links.append(link) }
            Task { await self?.serve(link) }
        }
        let ready = Inbox<UInt16>()
        listener.stateUpdateHandler = { state in
            if case .ready = state, let port = listener.port?.rawValue { ready.push(port) }
            if case .failed = state { ready.finish() }
        }
        listener.start(queue: queue)
        self.listener = listener
        guard let port = try await ready.next(within: .seconds(20)) else { throw LinkError.closed }
        self.port = port
        return "127.0.0.1:\(port)"
    }

    var endpoint: NWEndpoint { .hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: port)!) }

    // MARK: - The relay

    /// Registers a pairing at the relay, connects as its Mac, and opens the join window for this secret.
    func joinRelay(_ url: URL) async throws {
        let build = RelayBuild("200")!
        let pairing = try await RelayClient.register(relay: url, build: build, relayKey: RelaySigner(relayKey))
        state.withLock { $0.pairing = pairing }
        let client = try RelayClient(relay: url, role: .mac(pairing), build: build, signer: RelaySigner(relayKey))
        relayClient = client
        let ready = Inbox<Bool>()
        Task {
            await client.start()
            for await event in client.events {
                switch event {
                case .macReady: ready.push(true)
                case let .phoneJoined(notice): self.state.withLock { $0.joined.append(notice) }
                case let .data(from?, bytes): self.relayData(bytes, from: from, client: client)
                case let .offline(device): self.state.withLock { $0.relayLinks.removeValue(forKey: device) }?.close()
                case let .disconnected(drop, _): print("test Mac: relay connection dropped: \(drop)")
                default: break
                }
            }
        }
        guard try await ready.next(within: .seconds(30)) != nil else { throw LinkError.closed }
        let token = PairingSecrets.joinToken(secret: secret, pairing: pairing)
        try await client.openJoin(tokenHash: PairingSecrets.joinTokenHash(token), expires: Int64(Date().timeIntervalSince1970 * 1000) + 300_000)
    }

    /// A phone's bytes under its slot or its id. A message of a handshake's first length begins a new channel: the
    /// phone pads every frame, so none of its transport messages is that short.
    private func relayData(_ bytes: Data, from device: DeviceID, client: RelayClient) {
        let (link, fresh): (MacRelayLink, Bool) = state.withLock { state in
            if bytes.count != 48, bytes.count != 96, let link = state.relayLinks[device] { return (link, false) }
            state.relayLinks[device]?.close()
            let link = MacRelayLink(client: client, to: device)
            state.relayLinks[device] = link
            state.links.append(link)
            return (link, true)
        }
        link.inbox.push(bytes)
        if fresh { Task { await self.serve(link) } }
    }

    // MARK: - What the test does to it

    /// Ends every channel at once: a TCP connection is closed under the phone, as a network that drops; a channel
    /// through the relay, whose socket the test cannot pull, ends with `bye`.
    func dropChannels() {
        let (links, channels) = state.withLock { state in
            defer { state.links = []; state.relayLinks = [:]; state.channels = [] }
            return (state.links, state.channels)
        }
        for channel in channels where channel.link is MacRelayLink { channel.close() }
        for link in links where !(link is MacRelayLink) { link.close() }
    }

    func revoke(_ device: DeviceID) {
        state.withLock { _ = $0.revoked.insert(device) }
    }

    /// A new home key, as after a revocation; sent to the phones attached now, and to the others at their next attach.
    func newHomeKey() -> HomeKey {
        let key = HomeKey.random()
        let channels = state.withLock { state in
            state.homeKey = key
            return state.channels
        }
        for channel in channels { try? channel.send(.homeKey(key)) }
        return key
    }

    var homeKey: HomeKey { state.withLock { $0.homeKey } }

    /// Sends one more of the engine's lines in the current session, as an event the engine sent.
    /// How many of the engine's lines the current session has sent.
    var sentInSession: Int {
        state.withLock { $0.current }.flatMap { session in engines.withLock { $0[session] } }?.sentCount ?? 0
    }

    /// How many acks of the session's lines the Mac has taken, of the session it attached last.
    var ackCount: Int {
        let session = state.withLock { $0.current }
        guard let session, let end = engines.withLock({ $0[session] }) else { return 0 }
        return end.ackCount
    }

    func sendEvent(_ line: String) {
        let end = state.withLock { $0.current }.flatMap { session in engines.withLock { $0[session] } }
        end?.send(Data(line.utf8))
    }

    func stop() {
        listener?.cancel()
        if let relayClient { Task { await relayClient.stop() } }
        dropChannels()
    }

    /// Asks the relay for a push to one of its devices, as pi² Remote does (#935): the relay's answer.
    func push(_ push: RelayPush) async throws -> RelayPushAnswer {
        guard let client = relayClient else { throw LinkError.closed }
        return try await client.push(push)
    }

    /// Takes the Mac's mailbox at the relay, keeping what is there (`mailItems`). The Mac's keys open what a phone
    /// put there.
    func takeMailbox() async throws {
        guard let client = relayClient else { throw LinkError.closed }
        let add: @Sendable ([RelayMailItem]) -> Void = { items in
            self.mailItems.withLock { $0.append(contentsOf: items) }
        }
        _ = try await client.take { taken in
            add(taken.items)
            return Set(taken.items.map(\.id))
        }
    }

    // MARK: - Serving a channel

    func serve(_ link: any MessageLink) async {
        guard let first = await link.inbox.next() else { return }
        do {
            switch first.count {
            case 96: try await pair(link, first)
            case ChannelHandshake.connectionFirstMessageLength: try await connect(link, first)
            default: link.close()
            }
        } catch {
            link.close()
        }
    }

    private func pair(_ link: any MessageLink, _ first: Data) async throws {
        let pairing = pairing
        let handshake = try ChannelHandshake.pairingResponder(pairing: pairing, secret: secret, channelKey: channelKey)
        try handshake.readMessage(first)
        try await link.send(try handshake.writeMessage())
        let channel = MacChannel(try handshake.channel(), link)
        let binding = channel.channel.handshakeHash
        let challenge = Bytes.random(32)
        let rules = rules.withLock { $0 }
        try channel.send(.mac(MacProof.make(challenge: challenge, pairing: pairing, binding: binding, identity: rules.proofKey ?? identity)))

        guard let line = try await channel.nextLine(), case let .pair(claim) = try ControlLine.parse(line) else { return channel.close() }
        try claim.verify(pairing: pairing, binding: binding, handshakeChannelKey: channel.channel.remoteChannelKey)
        state.withLock { $0.claims.append(claim) }
        // The stand-in attestation must be over the client data hash the engine works out (3.3 step 4).
        if let attestation = claim.attestation, let keyId = claim.keyId {
            let expected = PairingSecrets.attestationClientDataHash(challenge: challenge, deviceKey: claim.device.deviceKey, binding: binding) + Data(base64Encoded: keyId)!
            guard attestation == expected else { return channel.close() }
        }
        let expected = PairingSecrets.digits(secret: secret, binding: binding)
        guard let shown = try await typed.next(within: .seconds(60)), PairingSecrets.digitsMatch(rules.type(shown), expected) else {
            return channel.close()
        }
        if let why = rules.refusePairing {
            return try channel.refusePairing(why)
        }
        if let line = rules.refusePairingLine {
            try channel.send(line: line)
            return channel.close()
        }
        let device = DeviceID.random()
        if let relayClient, let link = link as? MacRelayLink {
            // The key and the App Attest key id from the claim the engine verified, never from the relay's notice.
            try await relayClient.addDevice(device, deviceKey: claim.device.deviceKey, attestKeyId: AttestKeyID(claim.keyId ?? "") ?? AttestKeyID(bytes: Bytes.random(32))!)
            try await relayClient.closeJoin()
            link.target.withLock { $0 = device }
        }
        state.withLock { state in
            state.devices.append(Device(id: device, channelKey: claim.device.channelKey, deviceKey: claim.device.deviceKey, presenceKey: claim.device.presenceKey))
            state.paired.append(device)
        }
        try channel.send(.paired(try Paired(device: device, pairing: pairing, name: name, addresses: port > 0 ? ["127.0.0.1:\(port)"] : [], homeKey: state.withLock { $0.homeKey })))
        if link is MacRelayLink {
            // Through the relay the pairing channel now goes to the device's id, which the phone's own connection will
            // use next: a late `bye` of this channel would land in the next one and fail it. So no bye: the phone
            // closes its join link once paired.
            channel.finish()
        } else {
            _ = try? await channel.nextLine(within: .seconds(5))
            channel.close()
        }
    }

    /// An offer of a new presence key in place of an attach (#891), checked as pi² Remote and the engine check it, and
    /// answered as `rules.offers` says; the channel ends after the answer, with no session.
    private func offered(_ offer: PresenceKeyOffer, on channel: MacChannel, device: Device, pairing: PairingID, binding: Data, challenge: Data, rules: Rules) throws {
        state.withLock { $0.offers.append(offer) }
        do {
            try offer.verify(deviceKey: device.deviceKey, pairing: pairing, device: device.id, binding: binding, challenge: challenge, now: Date().addingTimeInterval(rules.clockAhead))
        } catch {
            return channel.close()
        }
        switch rules.offers {
        case .waiting: try channel.refuse(.presence)
        case .accepted:
            state.withLock { state in
                if let index = state.devices.firstIndex(where: { $0.id == device.id }) { state.devices[index].presenceKey = offer.presenceKey }
            }
            try channel.presenceKeyAccepted()
        case .nothing: channel.close()
        case let .refused(reason): try channel.refuse(reason)
        case .unreadable:
            try channel.send(.attached(Attached(session: SessionID("s_offer")!, resume: false)))
            channel.close()
        case .dropped: channel.finish()
        case .silent: break
        }
    }

    private func connect(_ link: any MessageLink, _ first: Data) async throws {
        let (pairing, devices) = state.withLock { state in
            (state.pairing, state.devices.filter { !state.revoked.contains($0.id) })
        }
        // A revoked device's key is no longer on the list: its handshake fails, and it reads nothing.
        let (id, handshake) = try ChannelHandshake.respond(toFirstMessage: first, pairing: pairing, channelKey: channelKey, devices: devices.map { ($0.id, $0.channelKey) })
        guard let device = devices.first(where: { $0.id == id }) else { return link.close() }
        try await link.send(try handshake.writeMessage())
        let channel = MacChannel(try handshake.channel(), link)
        let binding = channel.channel.handshakeHash
        let challenge = Bytes.random(32)
        let rules = rules.withLock { $0 }
        state.withLock { state in
            state.challenges.append(challenge)
            state.channels.append(channel)
        }
        try channel.send(.mac(MacProof.make(challenge: challenge, pairing: pairing, binding: binding, identity: rules.proofKey ?? identity)))

        guard let line = try await channel.nextLine() else { return channel.close() }
        state.withLock { $0.attachLines.append(line) }
        let first = try ControlLine.parse(line)
        if case let .presenceKey(offer) = first { return try offered(offer, on: channel, device: device, pairing: pairing, binding: binding, challenge: challenge, rules: rules) }
        guard case let .attach(claim) = first else { return channel.close() }
        state.withLock { $0.attaches.append(claim) }
        // pi² Remote's own check first: an attach not signed by this device's key is closed with bye alone.
        do {
            try claim.verifyDevice(deviceKey: device.deviceKey, pairing: pairing, device: id, binding: binding)
        } catch {
            state.withLock { $0.refusedAttaches += 1 }
            return channel.close()
        }
        do {
            try claim.verify(
                deviceKey: device.deviceKey, presenceKey: device.presenceKey, pairing: pairing, device: id, binding: binding, challenge: challenge,
                now: Date().addingTimeInterval(rules.clockAhead))
        } catch let error as RemoteKitError where error.reason.contains("two minutes") {
            state.withLock { $0.refusedAttaches += 1 }
            return try channel.refuse(.clock)
        } catch {
            state.withLock { $0.refusedAttaches += 1 }
            return channel.close()
        }
        if rules.revokeWithLine {
            if let when = rules.revokeWhen {
                let end = ContinuousClock.now + .seconds(10)
                while !when(), ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(10)) }
            }
            let revocation = try Revocation.make(pairing: pairing, device: id, identity: rules.revocationKey ?? identity)
            try channel.send(.revoked(revocation))
            return channel.close()
        }
        if let reason = rules.refuse {
            state.withLock { $0.refusedAttaches += 1 }
            return try channel.refuse(reason)
        }

        let resumed: (SessionID, UInt64)? = {
            guard rules.resumes, let session = claim.session, let received = claim.received, engines.withLock({ $0[session] }) != nil else { return nil }
            return (session, received)
        }()
        let session = resumed?.0 ?? SessionID("s\(Int.random(in: 1...999_999))")!
        let unanswered = state.withLock { state in
            guard state.unansweredAttaches < rules.unanswered else { return false }
            state.unansweredAttaches += 1
            return true
        }
        if unanswered { return channel.close() }
        await rules.beforeAttachAnswer?(claim.session != nil)
        if claim.session != nil, rules.resumeAnswerAfter > .zero { try? await Task.sleep(for: rules.resumeAnswerAfter) }
        if claim.session == nil, rules.attachAnswerAfter > .zero { try? await Task.sleep(for: rules.attachAnswerAfter) }
        state.withLock { state in
            state.attachedCount += 1
            state.current = session
        }
        try channel.send(.attached(Attached(session: session, resume: resumed != nil)))
        // The home key on every attach (remotekit.md, "The home key").
        try channel.send(.homeKey(state.withLock { $0.homeKey }))
        channel.channel.maxLineLength = Lines.defaultMaxLength

        let end: EngineEnd
        if let resumed, let kept = engines.withLock({ $0[session] }) {
            end = kept
            end.resume(on: channel, from: resumed.1)
        } else {
            end = EngineEnd(session: session, mac: self)
            engines.withLock { $0[session] = end }
            await end.begin(on: channel)
        }
        // The phone's acks on this channel prune the session's lines, as pi² Remote's session does (5.8).
        channel.takesAcks { [weak end, weak channel] count in
            guard let channel else { return }
            end?.acknowledged(count, on: channel)
        }
        // The phone's lines, to the engine, until the channel ends, each counted in an ack a second after the first one
        // not yet counted, as pi² Remote acknowledges them (5.8).
        let cut: @Sendable () -> Bool = { [weak self] in
            guard let self else { return false }
            let rules = self.rules.withLock { $0 }
            return self.state.withLock { state in
                guard state.cut < rules.cutLines else { return false }
                state.cut += 1
                return true
            }
        }
        let counter = AckCounter()
        while let line = try? await channel.nextLine(cutting: cut) {
            if case .sessionEnd? = try? ControlLine.parse(line) {
                state.withLock { $0.sessionEnds += 1 }
                break
            }
            if self.rules.withLock({ $0.forgetSelf }) == .revokes,
               (try? JSONSerialization.jsonObject(with: line) as? [String: Any])?["method"] as? String == "devices.forgetSelf" {
                // As `revoke` in the engine and pi² Remote: the device revoked, the signed line, the channel ended, and the
                // session gone before the request's answer, which no one gets.
                requested("devices.forgetSelf")
                revoke(id)
                try channel.send(.revoked(try Revocation.make(pairing: pairing, device: id, identity: identity)))
                engines.withLock { _ = $0.removeValue(forKey: session) }
                return channel.close()
            }
            let schedule = counter.state.withLock { counter in
                counter.received += 1
                defer { counter.scheduled = true }
                return !counter.scheduled
            }
            let drop = dropsAfter(line)
            if drop == .taking {
                link.close()
                await end.request(line)
                break
            }
            if drop == .acking {
                // The ack goes, then the link closes, with no `bye`; the answer, after, only to the session.
                try? channel.sendAck(counter.state.withLock { $0.received })
                channel.finish()
                await end.request(line)
                break
            }
            if schedule {
                Task {
                    try? await Task.sleep(for: .seconds(1))
                    let count = counter.state.withLock { counter in
                        counter.scheduled = false
                        return counter.received
                    }
                    try? channel.sendAck(count)
                }
            }
            await end.request(line)
        }
        channel.close()
    }

    private enum Drop { case taking, acking }

    /// Whether the rules drop the channel after `line`, a `submit`, and how.
    private func dropsAfter(_ line: Data) -> Drop? {
        guard (try? JSONSerialization.jsonObject(with: line) as? [String: Any])?["method"] as? String == "submit" else { return nil }
        return rules.withLock { rules in
            if rules.dropAfterTaking > 0 {
                rules.dropAfterTaking -= 1
                return .taking
            }
            if rules.dropAfterAcking > 0 {
                rules.dropAfterAcking -= 1
                return .acking
            }
            return nil
        }
    }

    /// A `submit` taken: the submission for its request id, a new one the first time it is seen.
    fileprivate func submitted(_ requestId: String) -> Int {
        state.withLock { state in
            state.submits.append(requestId)
            if let known = state.submissions[requestId] { return known }
            let next = state.submissions.count + 1
            state.submissions[requestId] = next
            return next
        }
    }

    fileprivate func requested(_ method: String) {
        state.withLock { $0.requests.append(method) }
    }
}

/// The engine behind the test Mac for one session: the recorded session's events, then answers as the replay gives
/// them. Every line it sends is kept, so that a resume serves what the phone had not had.
final class EngineEnd: @unchecked Sendable {
    let session: SessionID
    private weak var mac: TestMac?
    /// The channel the session is on, and the lines it keeps to send again: changed together, so that a resume's lines and
    /// new ones are sealed in order. `sent` counts every line the session sent, and `acked` the last of them the phone
    /// acknowledged on its present channel, which a resume sends on from, as pi² Remote's session does
    /// (`PhoneConnection.swift`, `acknowledged`, `resume`): a phone's ack prunes the lines it has had.
    private let state = Mutex<(channel: MacChannel?, lines: [(index: UInt64, line: Data)], sent: UInt64, acked: UInt64, acks: Int)>((nil, [], 0, 0, 0))
    @MainActor private var replay: ReplayTransport?

    init(session: SessionID, mac: TestMac) {
        self.session = session
        self.mac = mac
    }

    func begin(on channel: MacChannel) async {
        state.withLock { $0.channel = channel }
        await MainActor.run {
            let replay = ReplayTransport.recording()!
            self.replay = replay
            replay.start { [weak self] event in
                guard case let .received(data) = event else { return }
                for line in data.split(separator: 0x0A) where !line.isEmpty { self?.send(Data(line)) }
            }
        }
    }

    func resume(on channel: MacChannel, from received: UInt64) {
        state.withLock { state in
            state.channel = channel
            // From the later of what the phone named and what it acknowledged: an ack pruned the lines up to its count,
            // as pi² Remote's does, and a line gone from here cannot be sent again.
            let from = max(received, state.acked)
            for (index, line) in state.lines where index > from { try? channel.send(line: line) }
        }
    }

    var sentCount: Int { state.withLock { Int($0.sent) } }

    /// How many of the phone's acks the session took: what prunes its lines, as pi² Remote's session does.
    var ackCount: Int { state.withLock { $0.acks } }

    /// The phone's ack on `channel`, as pi² Remote's session takes it: only from the session's own channel, and up to
    /// what it sent, the lines it names dropped from the buffer.
    func acknowledged(_ count: UInt64, on channel: MacChannel) {
        state.withLock { state in
            guard state.channel === channel, count <= state.sent, count > state.acked else { return }
            state.acked = count
            state.acks += 1
            state.lines.removeAll { $0.index <= count }
        }
    }

    func send(_ line: Data) {
        state.withLock { state in
            state.sent += 1
            state.lines.append((state.sent, line))
            try? state.channel?.send(line: line)
        }
    }

    func request(_ line: Data) async {
        let request = try? JSONSerialization.jsonObject(with: line) as? [String: Any]
        if let method = request?["method"] as? String { mac?.requested(method) }
        // The answers of a phone's cards, taken as the engine takes them (`rules.answersNeeds`), once for each request id.
        if mac?.rules.withLock({ $0.answersNeeds }) == true, let request, let id = request["id"] as? Int,
           ["needs.answer", "inbox.decide", "inbox.answer"].contains(request["method"] as? String) {
            if let data = try? JSONSerialization.data(withJSONObject: ["id": id, "result": [String: Any]()]) { send(data) }
            return
        }
        if request?["method"] as? String == "devices.forgetSelf", mac?.rules.withLock({ $0.forgetSelf }) == .silent { return }
        // The recording answers no `submit`: answered here when the rules say, as the engine does, once for each request id.
        if request?["method"] as? String == "submit", mac?.rules.withLock({ $0.takesMessages }) == true, let id = request?["id"] as? Int,
           let requestId = (request?["params"] as? [String: Any])?["requestId"] as? String, let mac {
            let answer = ["id": id, "result": ["submissionId": mac.submitted(requestId)]] as [String: Any]
            if let data = try? JSONSerialization.data(withJSONObject: answer) { send(data) }
            return
        }
        await MainActor.run { replay?.send(line + Data([0x0A])) }
    }
}

/// The phone's lines one channel received, and whether an ack of them is on its way.
final class AckCounter: Sendable {
    let state = Mutex((received: UInt64(0), scheduled: false))
}

/// The Mac's end of one channel: sealing and writing in order, through one writer, and reading lines.
final class MacChannel: Sendable {
    let channel: Channel
    let link: any MessageLink
    private let order = Mutex(())
    private let outgoing = Inbox<Data>()
    /// What the phone acknowledged on this channel, as pi² Remote's session takes it (5.8).
    private let acks = Mutex<(@Sendable (UInt64) -> Void)?>(nil)

    init(_ channel: Channel, _ link: any MessageLink) {
        self.channel = channel
        self.link = link
        let outgoing = outgoing
        // The relay closes an end past 100 messages a second with `busy` (relay/src/limits.ts), and each of the
        // engine's lines is a transport message of its own: through the relay this Mac keeps under 70 a second.
        let paced = link is MacRelayLink
        Task {
            while let message = await outgoing.next() {
                guard (try? await link.send(message)) != nil else { break }
                if paced { try? await Task.sleep(for: .milliseconds(15)) }
            }
            try? await Task.sleep(for: .milliseconds(100))
            link.close()
        }
    }

    func send(_ line: ControlLine) throws {
        try send(line: line.line)
    }

    func send(line: Data) throws {
        try order.withLock { _ in
            for message in try channel.seal(line: line) { outgoing.push(message) }
        }
    }

    /// The `pairRefused` line and `bye`, then the link closes.
    func refusePairing(_ why: PairRefusal.Why) throws {
        try order.withLock { _ in
            for message in try channel.sealPairRefusal(PairRefusal(why)) { outgoing.push(message) }
        }
        outgoing.finish()
    }

    /// The `presenceKeyAccepted` line and `bye`, then the link closes.
    func presenceKeyAccepted() throws {
        try order.withLock { _ in
            for message in try channel.sealPresenceKeyAccepted() { outgoing.push(message) }
        }
        outgoing.finish()
    }

    /// The `refused` line and `bye`, then the link closes.
    func refuse(_ reason: Refusal.Reason) throws {
        try order.withLock { _ in
            for message in try channel.sealRefusal(Refusal(reason)) { outgoing.push(message) }
        }
        outgoing.finish()
    }

    func sendAck(_ count: UInt64) throws {
        try order.withLock { _ in outgoing.push(try channel.sealAck(count)) }
    }

    /// Of the session's lines, the count the phone acknowledged: the session's to prune by, as pi² Remote's does.
    func takesAcks(_ handler: @escaping @Sendable (UInt64) -> Void) {
        acks.withLock { $0 = handler }
    }

    /// The next whole line. `cutting`, asked at the first part of a line longer than one message, closes the link there
    /// when it says so: the rest of the line never comes.
    func nextLine(within limit: Duration = .seconds(3600), cutting: (@Sendable () -> Bool)? = nil) async throws -> Data? {
        var inLine = false
        while let message = try await link.inbox.next(within: limit) {
            switch try channel.open(message) {
            case let .line(line)?: return line
            case let .ack(count)?:
                acks.withLock { $0 }?(count)
                continue
            case .bye?: return nil
            case nil:
                // A part of a longer line.
                if !inLine, let cutting, cutting() {
                    link.close()
                    return nil
                }
                inLine = true
            default: continue
            }
        }
        return nil
    }

    /// What is queued goes, then the link closes, with no `bye`.
    func finish() {
        outgoing.finish()
    }

    /// `bye`, then the link closes once it has gone.
    func close() {
        order.withLock { _ in
            if let bye = try? channel.sealBye() { outgoing.push(bye) }
        }
        outgoing.finish()
    }
}

/// The Mac's link to one device through the relay.
final class MacRelayLink: MessageLink {
    let inbox = Inbox<Data>()
    let target: Mutex<DeviceID>
    private let client: RelayClient

    init(client: RelayClient, to device: DeviceID) {
        self.client = client
        target = Mutex(device)
    }

    func send(_ message: Data) async throws {
        guard !inbox.isFinished else { throw LinkError.closed }
        try await client.send(message, to: target.withLock { $0 })
    }

    func close() { inbox.finish() }
}
