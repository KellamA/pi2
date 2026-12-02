
import Darwin
import Foundation
import RemoteKit
import pi2_remote

/// A first pairing left unfinished, whose pending pairing the relay deleted (#1199), through a real engine and the relay
/// on this computer. The relay deletes a pending pairing, one no phone was ever added to, 15 minutes after it was
/// registered (`PENDING_FOR`, relay/src/pairing.ts). The check does not wait 15 minutes, and the relay has no switch for
/// it: holding the Mac's relay key from the development build's key file, it asks the relay itself to delete the pairing
/// (`deletePairing`), which runs the very deletion the relay's alarm runs at 15 minutes (`Pairing.deletePairing`).
///
/// - In one run of the engine: a pairing registered, its code cancelled with no phone, the pairing deleted at the relay.
///   The next code's pi² Remote connects as that pairing's Mac and the relay refuses it, `unknown-pairing`; a code named
///   for it is closed and the page told the next code makes a new pairing (or, if the relay's word came first, the code
///   names a new pairing at once); a phone's join with the dead pairing is refused `unknown-pairing`; and the next code
///   names a new pairing, registered at the relay.
/// - At the next launch, the owner's case: the same, deleted while the engine was stopped. The first code after the
///   launch waits for the relay's answer, registers a new pairing, and a phone joins and pairs through the relay with it.
/// - With that phone paired: the pairing deleted at the relay (the relay switch off meanwhile, so that pi² Remote is not
///   connected as its Mac). Nothing is forgotten on the relay's word: the page is told the person must start again, no
///   code opens, and starting again unpairs the phone and registers a new pairing at the next code.
///
/// It registers four pairings, and the relay takes five an hour from one address, which the checks before it use up
/// from 127.0.0.1: so it reaches the relay through a front of its own (`RecordingFront`) that tells the relay its
/// connections come from a documentation address (`CF-Connecting-IP`, which the local runtime keeps when given).
enum UnknownPairing {
	static func run(engineMain: String, helper: URL, root: URL, relay local: URL) {
		Check.section("through a real engine and the relay on this computer: a pending pairing the relay deleted, then a new code (#1199)")
		guard let front = RecordingFront(to: local, connectingIP: "192.0.2.199") else { return Check.expect(false, "a front for the relay, on 127.0.0.1") }
		defer { front.stop() }
		let relay = front.url
		guard let started = RealEngine.startEngine(engineMain: engineMain, helper: helper, root: root, name: "up") else { return }
		var (engine, app) = (started.0, started.1)
		let home = started.2
		defer { engine.stop() }

		func watch() -> JSONValue? {
			guard case let .success(event) = app.call("devices.watch") else { return nil }
			return event
		}
		func until(_ what: String, within seconds: Double = 60, _ holds: (JSONValue) -> Bool) -> JSONValue? {
			let deadline = Date().addingTimeInterval(seconds)
			var last: JSONValue?
			while Date() < deadline {
				if let event = watch() {
					last = event
					if holds(event) { return event }
				}
				usleep(200_000)
			}
			Check.expect(false, what, last.map { JSON.text($0).suffix(1500).description } ?? "nothing")
			return nil
		}
		func opened(_ what: String) -> PairingPayload? {
			guard case let .success(window) = app.call("devices.pairStart", within: 180), let text = window["payload"]?.stringValue, let payload = try? PairingPayload.parse(text) else {
				Check.expect(false, "a pairing code: \(what)", engine.stderrText.suffix(2000).description)
				return nil
			}
			return payload
		}
		func stoppedHelper(_ what: String) -> Bool {
			until("pi² Remote stops with no phone paired and no code open: \(what)", within: 30) { $0["helper"]?["running"]?.boolValue == false } != nil
		}
		/// A phone's join with `payload`, as pi² for iPhone makes it: the relay's word when it refuses.
		func joinRefusal(_ payload: PairingPayload) -> String? {
			let attestKey = AttestKeyID(bytes: Bytes.random(32))!
			let keys = PhoneKeys()
			let joined = blocking(within: 30) {
				let attest: @Sendable (Data) async throws -> RelayAttestation = { hash in RelayAttestation(attestation: hash + Data(base64Encoded: attestKey.text)!, keyId: attestKey) }
				return try await RelayClient.join(relay: relay, pairing: payload.pairing, build: Relayed.phoneBuild, deviceKey: keys.device.publicKey,
				                                  token: PairingSecrets.joinToken(secret: payload.secret, pairing: payload.pairing), attest: attest)
			}
			switch joined {
			case let .success(link):
				_ = blocking(within: 10) { await link.close() }
				return nil
			case let .failure(RelayClientError.refused(word)): return word.word
			case let .failure(error): return "\(error)"
			}
		}
		/// A phone joins the relay's window with `payload`, pairs, and is told `paired`.
		func pairsThroughRelay(_ payload: PairingPayload) -> DeviceID? {
			let keys = PhoneKeys()
			guard let link = Relayed.join(relay, pairing: payload.pairing, secret: payload.secret, keys: keys) else { return nil }
			let wire = RelayWire(link: link)
			defer { wire.close() }
			let phone = Phone(relay: wire)
			guard let paired = phone.pair(payload: payload, keys: keys, team: RealEngine.team) else { return nil }
			var confirmed: Result<JSONValue, Refused> = .failure(Refused("not tried"))
			for _ in 0 ..< 300 {
				confirmed = app.call("devices.pairConfirm", .object([("digits", .string(PairingSecrets.digits(secret: payload.secret, binding: paired.binding)))]))
				if case let .failure(why) = confirmed, why.description.contains("No phone is waiting") { usleep(200_000) } else { break }
			}
			guard case let .success(answer) = confirmed, let id = answer["device"]?.stringValue.flatMap(DeviceID.init), let line = phone.line(), case .paired? = try? ControlLine.parse(line) else { return nil }
			return id
		}

		guard case .success = app.call("devices.set", .object([("on", .bool(true)), ("preview", .bool(true)), ("relay", .bool(true)), ("relayAddress", .string(relay.absoluteString))])) else {
			return Check.expect(false, "remote access and the relay turned on")
		}

		// ---- In one run of the engine.
		guard let first = opened("the first, registering a pairing") else { return }
		Check.expect(Relayed.kept(home)?.registration == RelayRegistration(pairing: first.pairing, relay: relay.absoluteString), "a pairing registered at the relay, as a first pairing is")
		_ = app.call("devices.pairCancel")
		guard stoppedHelper("the first code cancelled") else { return }
		Check.expect(deleteAtRelay(relay, home: home, pairing: first.pairing), "the pending pairing deleted at the relay, as its 15 minutes would")
		Check.expect(joinRefusal(first) == "unknown-pairing", "a phone's join with the first code is refused, unknown-pairing")

		guard let second = opened("after the relay deleted the pending pairing, in the same run") else { return }
		if second.pairing == first.pairing {
			// pi² Remote connects as the dead pairing's Mac a moment after the code is made: the relay's word closes it.
			let told = until("the relay path stopped on the relay's word, unknown-pairing, and the page told the next code makes a new pairing", within: 60) {
				$0["unknownAtRelay"]?["word"]?.stringValue == "unknown-pairing" && $0["unknownAtRelay"]?["renews"]?.boolValue == true && $0["pairingWindow"] == .null
			}
			Check.expect(told?["helper"]?["relay"]?["refused"]?.stringValue == "unknown-pairing" && told?["helper"]?["relay"]?["state"]?.stringValue == "stopped", "pi² Remote connected as the pairing's Mac and was told unknown-pairing", told.map { JSON.text($0["helper"] ?? .null) } ?? "")
			Check.expect(told?["closed"]?["why"]?.stringValue?.contains("no longer knows this Mac's pairing") == true, "the code's window closed, saying to pair again", told.map { JSON.text($0["closed"] ?? .null) } ?? "")
			guard let third = opened("after the relay's word, in the same run") else { return }
			Check.expect(third.pairing != first.pairing && third.relay == relay.absoluteString, "the next code names a new pairing at the relay")
			_ = app.call("devices.pairCancel")
		} else {
			Check.expect(true, "the relay's word came before the code: it names a new pairing at once")
			_ = app.call("devices.pairCancel")
		}
		let renewed = Relayed.kept(home)?.registration
		Check.expect(renewed != nil && renewed?.pairing != first.pairing && renewed?.relay == relay.absoluteString, "pi² Remote forgot the dead pairing and keeps the new one with the relay's address", "\(String(describing: renewed))")

		// ---- At the next launch: the owner's case.
		guard let dying = renewed?.pairing, stoppedHelper("the code cancelled") else { return }
		Check.expect(deleteAtRelay(relay, home: home, pairing: dying), "the next pending pairing deleted at the relay too")
		engine.stop()
		guard let (again, againApp, _) = RealEngine.startEngine(engineMain: engineMain, helper: helper, root: root, name: "up") else { return }
		(engine, app) = (again, againApp)
		Check.expect(watch()?["pairing"]?.stringValue == dying.text, "after the launch, the Mac still holds the pairing the relay deleted")
		guard let afterLaunch = opened("the first after the launch") else { return }
		Check.expect(afterLaunch.pairing != dying && afterLaunch.relay == relay.absoluteString, "Pair an iPhone after the launch: the relay's answer awaited, and the code names a new pairing at the relay")
		Check.expect(Relayed.kept(home)?.registration == RelayRegistration(pairing: afterLaunch.pairing, relay: relay.absoluteString), "registered at the relay and kept with its address")
		guard let device = pairsThroughRelay(afterLaunch) else { return Check.expect(false, "a phone joins the relay's window with the new code and pairs through the relay") }
		Check.expect(true, "a phone joins the relay's window with the new code and pairs through the relay")
		_ = until("the relay path ready for the new pairing, with the phone paired", within: 60) { $0["helper"]?["relay"]?["state"]?.stringValue == "ready" }

		// ---- With a phone paired: the relay's word forgets nothing.
		guard case .success = app.call("devices.set", .object([("relay", .bool(false))])) else { return Check.expect(false, "the relay switch turned off") }
		_ = until("pi² Remote's relay path off", within: 30) { $0["helper"]?["relay"]?["state"]?.stringValue == "off" }
		usleep(1_000_000)
		Check.expect(deleteAtRelay(relay, home: home, pairing: afterLaunch.pairing), "the pairing with a phone deleted at the relay, as a relay that lost it would")
		guard case .success = app.call("devices.set", .object([("relay", .bool(true))])) else { return Check.expect(false, "the relay switch turned on") }
		let unknown = until("the page told the relay does not know the pairing, and that the person must start again", within: 60) {
			$0["unknownAtRelay"]?["word"]?.stringValue == "unknown-pairing" && $0["unknownAtRelay"]?["renews"]?.boolValue == false
		}
		let devices: [JSONValue]
		if case let .array(listed)? = unknown?["devices"] { devices = listed } else { devices = [] }
		Check.expect(unknown?["pairing"]?.stringValue == afterLaunch.pairing.text && devices.contains { $0["id"]?.stringValue == device.text && $0["revokedAt"] == .null }, "nothing is forgotten on the relay's word: the pairing and the phone are kept")
		switch app.call("devices.pairStart", within: 180) {
		case let .failure(why): Check.expect(why.description.contains("does not know this Mac's pairing. Start again at this relay first"), "no code while the relay does not know the pairing", why.description)
		case .success:
			Check.expect(false, "no code while the relay does not know the pairing")
			_ = app.call("devices.pairCancel")
		}
		guard case let .success(answer) = app.call("devices.startAgain", within: 120), case let .array(revoked)? = answer["revoked"] else {
			return Check.expect(false, "the person starts again at this relay")
		}
		Check.expect(revoked.compactMap(\.stringValue) == [device.text] && watch()?["pairing"] == .null, "starting again unpairs the phone and forgets the pairing, on the person's word")
		guard let atLast = opened("after starting again") else { return }
		Check.expect(atLast.pairing != afterLaunch.pairing && Relayed.kept(home)?.registration == RelayRegistration(pairing: atLast.pairing, relay: relay.absoluteString), "the next code names a new pairing, registered at the relay")
		Check.expect(pairsThroughRelay(atLast) != nil, "and a phone pairs through the relay with it")
		_ = app.call("devices.set", .object([("on", .bool(false))]))
	}

	/// Deletes `pairing` at the relay as the relay's own alarm does for a pending pairing at 15 minutes: the check proves
	/// itself the pairing's Mac with the relay key from the development build's key file in `home`, and asks the relay to
	/// delete it (`deletePairing`). pi² Remote must not be connected as the Mac meanwhile (the relay would refuse a second).
	static func deleteAtRelay(_ relay: URL, home: URL, pairing: PairingID) -> Bool {
		guard let key = try? KeyFiles(folder: home).relayKey(for: relay.absoluteString),
		      let client = try? RelayClient(relay: relay, role: .mac(pairing), build: RelayBuild("100")!, signer: RelaySigner(key))
		else { return false }
		let deleted = blocking(within: 60) { () async throws -> Bool in
			await client.start()
			for await event in client.events {
				switch event {
				case .macReady:
					try await client.deletePairing()
					return true
				case .stopped: return false
				default: continue
				}
			}
			return false
		}
		_ = blocking(within: 10) { await client.stop() }
		if case .success(true) = deleted { return true }
		return false
	}
}
