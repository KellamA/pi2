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
		Check.expect(asked.map(\.device) == [kit.text, lee.text] && asked.map(\.ok) == [false, true], "at the relay's ready: removeDevice for Kit (refused) and Lee (removed), each once", asked.map { "\($0.device) \($0.ok)" }.joined(separator: ", "))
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
