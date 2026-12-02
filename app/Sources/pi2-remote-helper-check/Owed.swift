import CryptoKit
import Darwin
import Foundation
import pi2_remote
import RemoteKit

// A revocation the relay has not been told of (docs/iphone.md 3.6 step 3, #1088): pi² Remote asks the relay to remove
// each device the engine names in `start` (`unremoved`) at its `ready`, and each it is told to revoke, and tells the
// engine `remote.relayRemoved` only once the relay answered; a refusal leaves it owed until the next `ready`. On a relay
// of the check's own on 127.0.0.1 (`LyingRelay`), with no relay deployed: it runs with the rest of the check.

enum Owed {
	static func run(helper: URL, home: URL) {
		removals(helper: helper, home: home)
		quiet(helper: helper, home: home)
	}

	/// The TCP ports `pid` listens on, by lsof: its listening sockets alone, never its connections.
	static func listening(_ pid: pid_t) -> [String] {
		let output = Pipe()
		let lsof = Process()
		lsof.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
		lsof.arguments = ["-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-n", "-P", "-F", "n"]
		lsof.standardOutput = output
		lsof.standardError = FileHandle.nullDevice
		try? lsof.run()
		let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
		lsof.waitUntilExit()
		return text.split(separator: "\n").filter { $0.hasPrefix("n") }.map { String($0.dropFirst()) }
	}

	/// With no phone paired, a pi² Remote the engine starts only for revocations owed to the relay (#1116): its `start`
	/// says `listen: false`, and it opens no listener, home or direct, whatever the switches say, advertises nothing (it
	/// has no listener to advertise), and still asks the relay to remove what is owed and tells the engine, and what the
	/// engine names later (`owed`) at once. Then the one the engine starts for a pairing, listening, pairs a phone on the
	/// home path as before.
	static func quiet(helper: URL, home: URL) {
		Check.section("with no phone paired, pi² Remote run for owed revocations alone listens on no port, and still tells the relay (#1116)")
		guard let relay = LyingRelay() else { return Check.expect(false, "a relay of the check's own listens on 127.0.0.1") }
		defer { relay.stop() }
		for file in ["remote-devices.json", "remote-keys.json"] { try? FileManager.default.removeItem(at: home.appendingPathComponent(file)) }
		let (kit, lee, sam) = (DeviceID.random(), DeviceID.random(), DeviceID.random())
		relay.fillsList = false
		relay.alsoListed = [kit, sam]
		relay.answersRemove = { _ in true }
		let everything = JSONValue.object([("on", .bool(true)), ("relay", .bool(true)), ("home", .bool(true)), ("direct", .bool(true)), ("preview", .bool(true))])
		var pairing: String?
		// What this section's pi² Remote writes to remote.log, after what the checks before it wrote there.
		let logFile = home.appendingPathComponent("remote.log")
		let logBefore = (try? Data(contentsOf: logFile))?.count ?? 0
		do {
			let (child, engine) = Starts.start(helper: helper, home: home)
			defer { child.stop() }
			engine.answersStates = true
			engine.event("start", [
				("relay", .string(relay.url.absoluteString)), ("switches", Flows.switches), ("pairing", .null), ("devices", .array([])),
				("unremoved", .array([kit, lee].map { .string($0.text) })), ("listen", .bool(false)), ("minimumBuild", .string("1")),
			])
			guard let hello = engine.request("remote.hello") else { return Check.expect(false, "pi² Remote said hello") }
			Check.expect(hello.params["addresses"] == .array([]), "started quiet, it tells the engine no address to reach: no listener", JSON.text(hello.params["addresses"] ?? .null))
			engine.answer(hello.id)
			engine.event("register")
			guard engine.relayState("ready") != nil else { return Check.expect(false, "pi² Remote registered at the relay and is ready there", JSON.text(.array(engine.states))) }
			let told = engine.relayRemovals(from: 0, count: 2)
			Check.expect(Set(told) == [kit.text, lee.text], "what start named owed is asked of the relay at its ready, and the engine told, as when it listens", told.joined(separator: ", "))
			engine.event("owed", [("devices", .array([.string(sam.text)]))])
			let more = engine.relayRemovals(from: 2, count: 1)
			Check.expect(more == [sam.text], "one more the engine names (owed): asked of the relay at once, and the engine told", more.joined(separator: ", "))
			engine.event("settings", [("relay", .string(relay.url.absoluteString)), ("switches", everything)])
			usleep(500_000)
			let open = listening(child.pid)
			Check.expect(child.running && open.isEmpty, "no TCP port listens, by lsof, with Find on this network and Direct from any address on", open.joined(separator: ", "))
			let addresses = engine.states.compactMap { $0["addresses"] }
			Check.expect(addresses.allSatisfy { $0 == .array([]) }, "and the engine is told no address", addresses.map(JSON.text).joined(separator: "; "))
			let log = String(decoding: ((try? Data(contentsOf: logFile)) ?? Data()).dropFirst(logBefore), as: UTF8.self)
			Check.expect(log.contains("started quiet, for what is owed to the relay") && !log.contains("listening on"), "its log says it started quiet, and never that it listens")
			pairing = engine.states.compactMap { $0["pairing"]?.stringValue }.last
		}
		guard let pairing else { return Check.expect(false, "the quiet pi² Remote registered a pairing at the relay") }

		// A pairing opened: the engine stops the quiet one and starts one that listens, which pairs a phone as before.
		let (child, engine) = Starts.start(helper: helper, home: home)
		defer { child.stop() }
		engine.answersStates = true
		engine.event("start", [
			("relay", .string(relay.url.absoluteString)), ("switches", Flows.switches), ("pairing", .string(pairing)), ("devices", .array([])),
			("unremoved", .array([])), ("listen", .bool(true)), ("minimumBuild", .string("1")),
		])
		guard let hello = engine.request("remote.hello") else { return Check.expect(false, "the pi² Remote that listens said hello") }
		engine.answer(hello.id)
		let keys = hello.params["macKeys"]
		guard let pairingID = PairingID(pairing), let identity = keys?["identity"]?.stringValue.flatMap(PublicKeys.signingKey), let channel = keys?["channel"]?.stringValue.flatMap(PublicKeys.channelKey),
		      let record = keys?["record"]?.stringValue.flatMap(PublicKeys.agreementKey), case let .array(items)? = hello.params["addresses"], items.count == 1,
		      let address = items[0].stringValue, address.hasPrefix("127.0.0.1:"), let port = UInt16(address.dropFirst("127.0.0.1:".count))
		else { return Check.expect(false, "started to listen, it tells the engine its address on 127.0.0.1", JSON.text(hello.params)) }
		let open = listening(child.pid)
		Check.expect(open == ["127.0.0.1:\(port)"], "and listens there, by lsof", open.joined(separator: ", "))
		let mac = Flows.Mac(pairing: pairingID, port: port, identity: identity, channel: channel, record: record)
		let device = Flows.pair(engine, mac: mac, keys: PhoneKeys(), claim: "c_after_quiet")
		Check.expect(device != nil && Flows.listed(home) == [device?.text ?? ""], "a phone pairs on the home path, as before #1116")
	}

	static func removals(helper: URL, home: URL) {
		Check.section("revocations the relay was not told of (#1088): removed at its ready, and the engine told once the relay answered")
		guard let relay = LyingRelay() else { return Check.expect(false, "a relay of the check's own listens on 127.0.0.1") }
		defer { relay.stop() }
		// pi² Remote anew on this data folder, with Robin's device on its own list, as a pairing would leave it.
		for file in ["remote-devices.json", "remote-keys.json"] { try? FileManager.default.removeItem(at: home.appendingPathComponent(file)) }
		let robin = PhoneKeys()
		let robinID = DeviceID.random()
		guard let listed = ListedDevice(json: robin.paired(id: robinID)),
		      (try? PrivateFile.write(home.appendingPathComponent("remote-devices.json"), KeptDevices(devices: [listed], homeKey: HomeKey.random()).data)) != nil
		else { return Check.expect(false, "Robin's device kept on pi² Remote's own list") }
		// Kit was revoked while pi² Remote was not running, and the relay still lists it; Lee's slot is gone already, and
		// the relay answers its removal as removed, as an honest relay answers one it does not list.
		let (kit, lee) = (DeviceID.random(), DeviceID.random())
		relay.fillsList = false
		relay.alsoListed = [kit, robinID]
		// Both left too, the relay says, keeping each notice until the Mac removes the device (#1085): owed and listed as
		// left, each is asked once, as what is owed, never again as a leave (#1098's read).
		relay.leftInReady = [kit, lee]
		let kitTries = Locked(0)
		relay.answersRemove = { device in
			// Kit's first removal is refused, as a relay that is busy refuses: it stays owed.
			if device == kit { return kitTries.update { tries in tries += 1; return tries > 1 } }
			return true
		}
		let (child, engine) = Starts.start(helper: helper, home: home)
		defer { child.stop() }
		engine.answersStates = true
		let devices = JSONValue.array([.object([("id", .string(robinID.text))])])
		// Robin is named as owed too, by a fault: a device the engine lists as paired is never removed at the relay.
		let unremoved = JSONValue.array([kit, lee, robinID].map { .string($0.text) })
		engine.event("start", [("relay", .string(relay.url.absoluteString)), ("switches", Flows.switches), ("pairing", .null), ("devices", devices), ("unremoved", unremoved), ("minimumBuild", .string("1"))])
		guard let hello = engine.request("remote.hello") else { return Check.expect(false, "pi² Remote said hello") }
		engine.answer(hello.id)
		engine.event("register")
		guard engine.relayState("ready") != nil else { return Check.expect(false, "pi² Remote registered at the relay and is ready there", JSON.text(.array(engine.states))) }

		let first = engine.relayRemovals(from: 0, count: 1)
		Check.expect(first == [lee.text], "Lee's removal, which the relay answered, is told to the engine: remote.relayRemoved { device }", first.joined(separator: ", "))
		Check.expect(engine.relayRemovals(from: 0, count: 2, within: 2) == [lee.text] && engine.quiet(for: 0.1), "Kit's, which the relay refused, is not, and nothing else is sent")
		let asked = relay.removesAsked
		Check.expect(asked.map(\.device) == [kit.text, lee.text] && asked.map(\.ok) == [false, true], "at the relay's ready: removeDevice for Kit (refused) and Lee (removed), each once, though its ready also says both left", asked.map { "\($0.device) \($0.ok)" }.joined(separator: ", "))
		Check.expect(!asked.contains { $0.device == robinID.text }, "and never for Robin, on pi² Remote's own list, whatever start named")

		// The relay goes away and comes back: what it refused is asked again at its next ready.
		relay.dropMac()
		let second = engine.relayRemovals(from: 1, count: 1, within: 60)
		Check.expect(second == [kit.text], "Kit's removal, asked again at the next ready and answered, is told to the engine", second.joined(separator: ", "))
		let again = relay.removesAsked.dropFirst(asked.count)
		Check.expect(again.map(\.device) == [kit.text], "and at that ready only Kit's is asked: Lee's is owed no longer", again.map(\.device).joined(separator: ", "))

		// A revocation while pi² Remote runs: removed at once, and the engine told.
		engine.event("revoke", [("device", .string(robinID.text))])
		let third = engine.relayRemovals(from: 2, count: 1)
		Check.expect(third == [robinID.text], "Robin's revocation while pi² Remote runs: removed at the relay, and the engine told", third.joined(separator: ", "))
		Check.expect(engine.relayRemovals(from: 2, count: 2, within: 2) == [robinID.text] && engine.quiet(for: 0.1), "and nothing more")
	}
}
