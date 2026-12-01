import Darwin
import Dispatch
import Foundation
import RemoteKit
import pi2_remote

/// Recorded first messages replayed from new addresses (#1089's security read): a KK first message carries no time, so
/// one recorded on the network, or carried by the relay (whose first messages the home listener never saw), finds its
/// device by trial again from any address once the replay memory has let it go. An address must become known only once
/// its phone has attached, or 64 such replays push a phone's own address out of the known ones, and a flood of junk then
/// keeps the phone out again. Nor may the replays use up the phone's handshakes where it attached from (#1115): no replay
/// memory of bounded size refuses them for as long as they find their device, so the device's handshakes are counted
/// apart by whether they came from an address it attached from. And a revoked phone's addresses are forgotten at once
/// (#1103's second security read). pi² Remote in this process, its listener on 127.0.0.1, each connection taken to come
/// from an address the check names (`Remote.countedPeer`, a development build's alone).
enum Replays {
	/// Kept for the rest of the check: pi² Remote's queue and listener hold it unowned.
	nonisolated(unsafe) static var keptAlive: [(Remote, FakeEngine)] = []

	/// The addresses the next connections are taken to come from, in order: the check connects one at a time.
	final class Callers: @unchecked Sendable {
		var next: [IPAddress] = []
	}

	static func run() {
		Check.section("a replayed first message makes no address known, nor uses up the phone's handshakes where it attached from, and a phone's own stays known through a flood (#1089's security read, #1115)")
		let folder = temporaryFolder("p2rr")
		defer { try? FileManager.default.removeItem(at: folder) }
		Log.shared.open(folder: folder)
		let home = Flows.home
		Flows.home = folder
		defer { Flows.home = home }
		let queue = DispatchQueue(label: "check-replays")
		let (mine, theirs) = socketPair()
		let link = EngineLink(io: SocketIO(descriptor: theirs, queue: queue))
		guard let vault = try? KeyVaults.forBuild(.development, folder: folder), let keys = try? vault.macKeys(),
		      let remote = try? Remote(kind: .development, keys: keys, vault: vault, engine: link, queue: queue, advertiser: nil)
		else { return Check.expect(false, "pi² Remote starts in this process") }
		let engine = FakeEngine(descriptor: mine)
		keptAlive.append((remote, engine))
		let callers = Callers()
		queue.sync {
			remote.countedPeer = { peer in callers.next.isEmpty ? peer : callers.next.removeFirst() }
			link.start()
		}
		guard let mac = Flows.hello(engine, pairing: PairingID.random()) else { return Check.expect(false, "pi² Remote in this process says hello") }
		func from(_ address: IPAddress) { queue.sync { callers.next.append(address) } }
		func known(_ address: IPAddress) -> Bool { queue.sync { remote.admission.isKnown(address, now: Date().timeIntervalSince1970) } }
		/// Replays each of `recorded` from a new address of the replayer's; how many were answered, and the engine asked for
		/// a challenge.
		func replay(_ recorded: [Data], from replayer: (Int) -> IPAddress) -> Int {
			for (n, message) in recorded.enumerated() {
				from(replayer(n))
				guard let caller = Phone(port: mac.port) else { return -1 }
				caller.send(message)
				_ = caller.message(within: 3)
				caller.end()
			}
			var begun = 0
			while engine.request("remote.attachBegin", within: 3) != nil { begun += 1 }
			return begun
		}
		/// A first message as `keys`' phone makes it, for `device`.
		func firstMessage(_ device: DeviceID, _ keys: PhoneKeys) -> Data {
			try! ChannelHandshake.connection(initiator: true, pairing: mac.pairing, device: device, channelKey: keys.channel, remoteChannelKey: mac.channel).writeMessage()
		}

		let phone = (DeviceID.random(), PhoneKeys()), other = (DeviceID.random(), PhoneKeys())
		for (id, keys) in [phone, other] { engine.event("paired", [("device", keys.paired(id: id))]) }
		let deadline = Date().addingTimeInterval(10)
		while queue.sync(execute: { remote.devices.count }) < 2, Date() < deadline { usleep(5000) }

		// The phone attaches from its own address.
		let own = IPAddress("10.77.0.1")!
		from(own)
		guard Flows.attach(engine, mac: mac, device: phone.0, keys: phone.1, session: "r_own") != nil else { return Check.expect(false, "the phone attaches from its own address") }
		Check.expect(known(own), "a phone that attached: its address is known")

		// Another device's first messages, made as its phone makes them and recorded (carried by the relay, or seen on the
		// network): never sent here before. Each replayed from a new address of the replayer's. The first six find their
		// device and are answered (its handshakes for the minute), the rest are closed; none goes further.
		let replays = 70
		func replayer(_ n: Int) -> IPAddress { .v4([10, 88, UInt8(n >> 8), UInt8(n & 0xFF)]) }
		let begun = replay((0 ..< replays).map { _ in firstMessage(other.0, other.1) }, from: replayer)
		Check.expect(begun == Admission.handshakesPerDevicePerMinute, "\(replays) recorded first messages replayed from new addresses: the first \(Admission.handshakesPerDevicePerMinute) find their device and are answered", "\(begun)")
		let replayersKnown = (0 ..< replays).filter { known(replayer($0)) }.count
		Check.expect(replayersKnown == 0, "but none of the replayers' addresses becomes known: finding a device by trial proves nothing of the sender", "\(replayersKnown) known")
		Check.expect(known(own), "and the phone's own address is still known (before the fix, 64 replays pushed it out)")

		// The phone's own first messages, recorded as someone on the network sees them (48 clear bytes to the Mac's port),
		// or as the relay carried them, never sent here before, replayed past its handshakes for the minute from new
		// addresses (#1115). The phone attached once from a new address this minute, so five more are answered there.
		func stranger(_ n: Int) -> IPAddress { .v4([10, 89, UInt8(n >> 8), UInt8(n & 0xFF)]) }
		let spent = replay((0 ..< replays).map { _ in firstMessage(phone.0, phone.1) }, from: stranger)
		Check.expect(spent == Admission.handshakesPerDevicePerMinute - 1, "\(replays) of the phone's own recorded first messages replayed from new addresses: the rest of its \(Admission.handshakesPerDevicePerMinute) a minute from addresses it did not attach from are answered", "\(spent)")
		from(own)
		Check.expect(Flows.attach(engine, mac: mac, device: phone.0, keys: phone.1, session: "r_after") != nil, "the phone's own next first message, from the address it attached from, is still tried, and it attaches (before #1115, the replays had used up its handshakes)")
		from(.v4([10, 66, 0, 9]))
		let away = Phone(port: mac.port)!
		away.send(firstMessage(phone.0, phone.1))
		Check.expect(away.message(within: 3) == nil && away.closesWithin(3), "what replays can still do: the phone's first message from an address it never attached from is closed while they last")

		// A flood of junk first messages from new addresses of the phone's kind, as the listener counts them.
		queue.sync {
			for n in 0 ..< Admission.unknownFirstMessagesPerMinute { remote.admission.unknownFirstMessage(from: .v4([10, 99, UInt8(n >> 8), UInt8(n & 0xFF)]), now: Date().timeIntervalSince1970) }
		}
		from(.v4([10, 66, 0, 1]))
		let elsewhere = Phone(port: mac.port)!
		elsewhere.send(try! ChannelHandshake.connection(initiator: true, pairing: mac.pairing, device: phone.0, channelKey: phone.1.channel, remoteChannelKey: mac.channel).writeMessage())
		Check.expect(elsewhere.message(within: 3) == nil && elsewhere.closesWithin(3), "while the flood lasts, the phone's own first message from a new address is closed unanswered")
		from(own)
		Check.expect(Flows.attach(engine, mac: mac, device: phone.0, keys: phone.1, session: "r_again") != nil, "and from the address it attached from, it attaches")
		Check.expect(engine.quiet(for: 1), "with nothing else asked of the engine")

		// The phone is revoked: the addresses it attached from are known no longer, at once (#1103's second security read).
		engine.event("revoke", [("device", .string(phone.0.text))])
		let revoked = Date().addingTimeInterval(10)
		while queue.sync(execute: { remote.devices.count }) > 1, Date() < revoked { usleep(5000) }
		Check.expect(!known(own), "a revoked phone's address is forgotten at the revocation, not after \(Int(Admission.knownFor / 86_400)) days")
	}
}
