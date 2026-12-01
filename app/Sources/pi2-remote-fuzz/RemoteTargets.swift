import Foundation
import RemoteKit
import pi2_remote

/// pi² Remote's own parsers (#1089, iphone.md 5.2): what reads the bytes a phone sends before and around RemoteKit's.
/// `JSONScan`, which reads every line an attached phone sends, against RemoteKit's reader; what a session's line becomes
/// (`PhoneLine`) and the line the engine is sent for it; the TCP path's reading of the first message and the messages
/// after it (`TCPReading`, the very code `TCPLink` runs); and the relay path's link, which takes the first message under
/// a slot and holds what comes while phones are paused (`RelayLink`). Each is the code pi² Remote runs, reached through
/// `pi2-remote` itself; a debug build checks every buffer access, so a read past the end traps here (Crash.swift).
extension Targets {
	static func remote(_ world: World) -> [Target] {
		// What pi² Remote would log (a relay link past its limit, thousands of times a second) goes nowhere.
		Log.shared.discard()
		return [jsonScan(world), phoneLine(world), tcpReading(), relayLink()]
	}

	/// Lines a phone sends in a session: engine requests, and the channel's own lines, which must not reach the engine.
	static func sessionLineSeeds(_ world: World) -> [[UInt8]] {
		words([
			#"{"id":1,"method":"submit","params":{"text":"é \u00e9 \ud83d\ude00","a":[1,-2.5e3,true,false,null,{}]}}"#,
			#"{"id":"r1","method":"engine.info","params":{}}"#, #"{"sessionEnd":{}}"#, #"{"\u0073essionEnd":{}}"#, "{}",
			#"{"id":2,"method":"x","params":{"challenge":"AAAA"}}"#, #"{"challenge":"x","mac":{}}"#, #"{"refused":{"reason":"update"}}"#,
			String(repeating: #"{"a":"#, count: 31) + "[1]" + String(repeating: "}", count: 31),
			#"{"n":12345678901234567890123456789012345678901234567890}"#,
		]) + controlLineSeeds(world)
	}

	/// How deep `value`'s containers go: an object or array is one level, and each one inside it one more.
	static func depth(_ value: JSONValue) -> Int {
		switch value {
		case let .object(members): 1 + (members.map { depth($0.1) }.max() ?? 0)
		case let .array(items): 1 + (items.map { depth($0) }.max() ?? 0)
		default: 0
		}
	}

	// MARK: A session's lines

	/// `JSONScan` against RemoteKit's own reader, which reads the same grammar as strictly: whatever one takes as an
	/// object the other takes, with the same members' names in the same order. RemoteKit's reader alone refuses a
	/// number longer than 40 characters, and a name twice in an object inside the line, whose names JSONScan does not
	/// keep so that a line costs only itself (#675's security read B, M2; the engine reads them); it alone takes a 33rd
	/// level; JSONScan alone refuses more than 64 members.
	static func jsonScan(_ world: World) -> Target {
		let name = "remote-json-scan"
		let dictionary = words(["{", "}", "[", "]", ",", ":", "\"", "\\u", "\\ud800", "\\udc00", "\\ud83d\\ude00", "true", "null", "-", "e+", ".", " ", "\n", "\u{212A}", "\u{0}", "\u{7F}", "\u{10FFFF}"])
		return Target(name: name, seeds: sessionLineSeeds(world), dictionary: dictionary) { input in
			let names = JSONScan.object(Data(input))
			var parsed: JSONValue?
			var refusal: RemoteKitError?
			do {
				parsed = try JSON.parse(input)
			} catch let error as RemoteKitError {
				refusal = error
			} catch {
				Fuzz.violation(name, "RemoteKit's reader threw \(type(of: error))", input)
			}
			if let names {
				if names.count > JSONScan.maxMembers || Set(names.map { Array($0.utf8) }).count != names.count {
					Fuzz.violation(name, "took more members than it keeps, or a name twice", input)
				}
				guard case let .object(members)? = parsed else {
					if refusal?.reason == "a number too long" || refusal?.reason == "a key twice in one object" { return true }
					Fuzz.violation(name, "took as one object what RemoteKit's reader refuses (\(refusal?.description ?? "not an object"))", input)
				}
				if members.map({ Array($0.0.utf8) }) != names.map({ Array($0.utf8) }) {
					Fuzz.violation(name, "read other members' names than RemoteKit's reader", input)
				}
				if depth(.object(members)) > JSONScan.maxDepth { Fuzz.violation(name, "took more than \(JSONScan.maxDepth) levels", input) }
				return true
			}
			if case let .object(members)? = parsed, members.count <= JSONScan.maxMembers, depth(.object(members)) <= JSONScan.maxDepth {
				Fuzz.violation(name, "refused an object RemoteKit's reader takes", input)
			}
			return false
		}
	}

	/// What pi² Remote does with a line in a session (`PhoneLine.read`), and the engine's line it makes of it: a line
	/// that goes to the engine is one JSON object and none of the channel's own lines, and the line the engine is sent
	/// (`EngineLink.sessionLine`) is one line holding exactly `session`, as given, and `message`, the line as it came.
	/// Lines come from RemoteKit's `LineAssembler`, which refuses an empty one and a line break, so only those are read.
	static func phoneLine(_ world: World) -> Target {
		let name = "remote-phone-line"
		let session = SessionID("s_fuzz-1")!
		return Target(name: name, seeds: sessionLineSeeds(world), dictionary: words(["{", "}", "\"", ":", ",", "\\u0073", "sessionEnd", "challenge", "attach", "homeKey", "{}"])) { input in
			guard !input.isEmpty, !input.contains(0x0A), !input.contains(0x0D) else { return false }
			let line = Data(input)
			let read = PhoneLine.read(line)
			let names = JSONScan.object(line)
			switch read {
			case .notObject:
				if names != nil { Fuzz.violation(name, "called one JSON object not one", input) }
				return false
			case .sessionEnd:
				guard case .sessionEnd? = try? ControlLine.parse(line, from: .phone) else { Fuzz.violation(name, "ended a session on a line that is not sessionEnd", input) }
				return true
			case .channelLine:
				if names == nil { Fuzz.violation(name, "read as the channel's own line what is not one JSON object", input) }
				return false
			case .engine:
				guard let names else { Fuzz.violation(name, "passed on what is not one JSON object", input) }
				if (try? ControlLine.parse(line, from: .phone)) != nil || (try? ControlLine.parse(line, from: .mac)) != nil {
					Fuzz.violation(name, "passed one of the channel's own lines to the engine", input)
				}
				if names.contains(where: { $0.utf8.elementsEqual("challenge".utf8) }) { Fuzz.violation(name, "passed a line naming challenge to the engine", input) }
				let wrapped = EngineLink.sessionLine(session: session, message: line)
				guard wrapped.last == 0x0A, !wrapped.dropLast().contains(0x0A), !wrapped.contains(0x0D) else {
					Fuzz.violation(name, "made the engine's line hold a line break of its own", input)
				}
				// Read back as the engine reads it: one object of exactly these two members, the message the line. RemoteKit's
				// reader stands in for the engine's, where it can: not for a number longer than it takes, nor for a line 32
				// levels deep, whose innermost values are one level past it once wrapped.
				guard let message = try? JSON.parse(line), depth(message) < JSON.maxDepth else { return true }
				guard let back = try? JSON.parse(wrapped.dropLast()), back.keys == ["session", "message"], back["session"]?.stringValue == session.text, back["message"] == message else {
					Fuzz.violation(name, "made a line the engine reads as other than its session and the line", input)
				}
				return true
			}
		}
	}

	// MARK: The TCP path

	/// The TCP path's reading (`TCPReading`, `TCPLink`'s own), its bytes arriving in reads of sizes the input's first
	/// byte chooses, which also says whether a pairing window is open. Held to a reading of the same bytes worked out
	/// here apart, read for read: the first message's length judged once two bytes have come, and refused unless it is
	/// 48 bytes, or 96 with a window open; that message whole at the end of a read, with nothing after it; then messages
	/// of 16 bytes or more, each preceded by its length; and nothing taken once it refused.
	static func tcpReading() -> Target {
		let name = "remote-tcp-reading"
		func framed(_ count: Int, _ byte: UInt8) -> [UInt8] { Array(try! LengthFraming.encode(Data(repeating: byte, count: count))) }
		let seeds: [[UInt8]] = [
			[0x00] + framed(48, 1),
			[0x01] + framed(96, 2) + framed(16, 3),
			[0x21] + framed(48, 4) + framed(300, 5) + framed(16, 6),
			[0x03] + framed(96, 7),
			[0x40] + [0x00, 0x30] + [UInt8](repeating: 8, count: 49),
			[0x02] + framed(48, 9) + [0x00, 0x0F] + [UInt8](repeating: 1, count: 15),
		]
		return Target(name: name, seeds: seeds, maxLength: 70_000) { input in
			guard let flags = input.first else { return false }
			let windowOpen = flags & 1 == 1
			let accepts: (Int) -> Bool = { $0 == ChannelHandshake.connectionFirstMessageLength || ($0 == 96 && windowOpen) }
			let stream = Array(input.dropFirst())
			var sizes = SplitMix64(state: UInt64(flags))
			var reads: [Range<Int>] = []
			var at = 0
			while at < stream.count {
				let size = flags & 0x80 == 0 ? Int.random(in: 1 ... 64, using: &sizes) : Int.random(in: 1 ... 4096, using: &sizes)
				reads.append(at ..< min(stream.count, at + size))
				at += size
			}
			// The code.
			var reading = TCPReading()
			var got: [Data] = []
			var brokeAt: Int?
			for (index, read) in reads.enumerated() {
				guard let messages = reading.take(Data(stream[read]), acceptsFirst: accepts) else {
					brokeAt = index
					break
				}
				got += messages
			}
			if brokeAt != nil, reading.take(Data([0x00, 0x30] + [UInt8](repeating: 0, count: 48)), acceptsFirst: { _ in true }) != nil {
				Fuzz.violation(name, "took bytes after it refused", input)
			}
			// The same bytes read apart.
			let (want, wantBrokeAt) = expectedReading(stream, reads: reads, accepts: accepts)
			if got != want || brokeAt != wantBrokeAt {
				Fuzz.violation(name, "read \(got.count) message(s)\(brokeAt.map { ", refused at read \($0)" } ?? ""); expected \(want.count)\(wantBrokeAt.map { ", refused at read \($0)" } ?? "")", input)
			}
			if let first = got.first, !accepts(first.count) { Fuzz.violation(name, "gave a first message of a length it does not take", input) }
			if got.dropFirst().contains(where: { $0.count < LengthFraming.minLength }) { Fuzz.violation(name, "gave a message shorter than a tag", input) }
			return brokeAt == nil && !got.isEmpty
		}
	}

	/// What the TCP path must make of `stream` arriving in `reads`: its messages, and the read at which it refuses, if any.
	static func expectedReading(_ stream: [UInt8], reads: [Range<Int>], accepts: (Int) -> Bool) -> ([Data], Int?) {
		func readHolding(_ index: Int) -> Int? { reads.firstIndex { $0.contains(index) } }
		guard stream.count >= 2, let lengthRead = readHolding(1) else { return ([], nil) }
		let length = Int(stream[0]) << 8 | Int(stream[1])
		guard accepts(length) else { return ([], lengthRead) }
		let end = 2 + length
		guard stream.count >= end, let lastRead = readHolding(end - 1) else { return ([], nil) }
		guard reads[lastRead].upperBound == end else { return ([], lastRead) }
		var messages = [Data(stream[2 ..< end])]
		var position = end
		for index in (lastRead + 1) ..< reads.count {
			let upTo = reads[index].upperBound
			var found: [Data] = []
			while upTo - position >= 2 {
				let next = Int(stream[position]) << 8 | Int(stream[position + 1])
				guard next >= LengthFraming.minLength else { return (messages, index) }
				guard upTo - position >= 2 + next else { break }
				found.append(Data(stream[(position + 2) ..< (position + 2 + next)]))
				position += 2 + next
			}
			messages += found
		}
		return (messages, nil)
	}

	// MARK: The relay path

	/// The relay's link as a phone's connection reads it (`RelayLink`), driven by a program the input spells: messages
	/// of lengths it chooses under one slot (the first among them 48 or 96 bytes now and then), pauses and resumes of the
	/// phones' reading, and a close. The connection reading it ends the link when told the link is broken, as
	/// `PhoneConnection` does, and now and then pauses or ends it from inside a message (as a held line that fills the
	/// engine's backlog pauses every phone), a held one during a resume among them. Held to the same program worked
	/// out here apart: the first message taken only at a length the connection takes, and refused otherwise; every later
	/// message given exactly once, in order, never while paused; what is held while paused never past the link's limit,
	/// and a message that would pass it refused; nothing given once it closed, and its owner told once.
	static func relayLink() -> Target {
		let name = "remote-relay-link"
		let heldLimit = 600
		let seeds: [[UInt8]] = [
			[0x00, 0x03, 48 - 0, 0x03, 40, 0x00, 0x03, 200, 0x01],
			[0x01, 0x03, 96, 0x03, 33, 0x23, 9],
			[0x00, 0x03, 48, 0x00, 0x03, 250, 0x03, 250, 0x03, 250, 0x01],
			[0x00, 0x03, 47],
			[0x00, 0x03, 48, 0x03, 20, 0x00, 0x03, 30, 0x13, 9, 0x01, 0x01, 0x02, 0x03, 9],
			// Paused from inside a message during a resume, with more held behind it.
			[0x00, 0x03, 48, 0x00, 0x13, 20, 0x03, 30, 0x03, 40, 0x01, 0x01],
		]
		final class Owner: RelayLinkOwner {
			var sent = 0
			var closed = 0
			func send(_ message: Data, from link: RelayLink) { sent += 1 }
			func closed(_ link: RelayLink) { closed += 1 }
		}
		return Target(name: name, seeds: seeds, maxLength: 1024) { input in
			guard let flags = input.first else { return false }
			let windowOpen = flags & 1 == 1
			let accepts: (Int) -> Bool = { $0 == ChannelHandshake.connectionFirstMessageLength || ($0 == 96 && windowOpen) }
			let owner = Owner()
			let link = RelayLink(relay: owner, slot: DeviceID("dev_AAAAAAAAAAAAAAAAAAAAAA")!, heldLimit: heldLimit)
			var given: [Data] = []
			var closes = 0
			var broken = 0
			link.acceptsFirst = accepts
			link.onBroken = { [unowned link] in
				broken += 1
				link.close()
			}
			link.onClose = { closes += 1 }
			// A message whose first byte is 0xEE ends the link from inside the connection's handling; 0xDD pauses it.
			link.onMessage = { [unowned link] message in
				given.append(message)
				if message.first == 0xEE { link.close() }
				if message.first == 0xDD { link.pauseReading() }
			}
			// The same program, worked out apart.
			var want: [Data] = []
			var closed = false
			var first = true
			var paused = false
			var held: [Data] = []
			var wantBroken = 0
			func deliver(_ message: Data) {
				want.append(message)
				if message.first == 0xEE {
					closed = true
					held = []
				}
				if message.first == 0xDD { paused = true }
			}
			var at = 1
			var counter: UInt8 = 0
			while at < input.count {
				let op = input[at]
				at += 1
				switch op % 4 {
				case 0:
					link.pauseReading()
					paused = true
				case 1:
					link.resumeReading()
					if paused {
						paused = false
						while !paused, !closed, !held.isEmpty { deliver(held.removeFirst()) }
					}
				case 2 where op & 0x40 != 0:
					link.close()
					if !closed {
						closed = true
						held = []
					}
				default:
					guard at < input.count else { break }
					let length = Int(input[at])
					at += 1
					counter &+= 1
					// Its first byte says what the connection does with it, as the op's spare bits choose: 0xDD pauses the link
					// from inside its handling, 0xEE ends it; else a count. Taken from the op itself, so that a message that
					// pauses can be held with more behind it, and the resume that gives it stops there (#1089's security read).
					let lead: UInt8 = switch op & 0x30 {
					case 0x10: 0xDD
					case 0x20: 0xEE
					default: counter
					}
					let message = Data([lead] + [UInt8](repeating: counter, count: max(0, length - 1)))
					link.received(message.prefix(length))
					let sent = message.prefix(length)
					guard !closed else { break }
					if first {
						first = false
						if !accepts(sent.count) {
							wantBroken += 1
							closed = true
							held = []
						} else {
							deliver(sent)
						}
					} else if paused {
						if held.reduce(0, { $0 + $1.count }) + sent.count > heldLimit {
							wantBroken += 1
							closed = true
							held = []
						} else {
							held.append(sent)
						}
					} else {
						deliver(sent)
					}
				}
				if link.heldBytes > heldLimit { Fuzz.violation(name, "held \(link.heldBytes) bytes, past its limit of \(heldLimit)", input) }
				if link.isClosed != closed { Fuzz.violation(name, link.isClosed ? "closed when it should not have" : "did not close when it should have", input) }
			}
			if given != want { Fuzz.violation(name, "gave \(given.count) message(s), not the \(want.count) expected, in order", input) }
			if broken != wantBroken { Fuzz.violation(name, "said it was broken \(broken) time(s), not \(wantBroken)", input) }
			if closes != (closed ? 1 : 0) || owner.closed != (closed ? 1 : 0) { Fuzz.violation(name, "told its close \(closes) time(s), its owner \(owner.closed)", input) }
			return !given.isEmpty
		}
	}
}
