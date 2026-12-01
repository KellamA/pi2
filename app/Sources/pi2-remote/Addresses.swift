import Darwin
import Foundation

/// An IP address, as the listener sees a peer and as the Mac's own are listed. An IPv4 address mapped into IPv6 (which a
/// dual-stack socket reports for an IPv4 peer) is read as the IPv4 address it is.
package enum IPAddress: Hashable, Sendable, CustomStringConvertible {
	case v4([UInt8])
	case v6([UInt8])

	package init?(_ address: UnsafePointer<sockaddr>) {
		switch Int32(address.pointee.sa_family) {
		case AF_INET:
			let bytes = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { withUnsafeBytes(of: $0.pointee.sin_addr) { Array($0) } }
			self = .v4(bytes)
		case AF_INET6:
			let bytes = address.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { withUnsafeBytes(of: $0.pointee.sin6_addr) { Array($0) } }
			if bytes[0 ..< 10].allSatisfy({ $0 == 0 }), bytes[10] == 0xFF, bytes[11] == 0xFF {
				self = .v4(Array(bytes[12 ..< 16]))
			} else {
				self = .v6(bytes)
			}
		default:
			return nil
		}
	}

	package init?(_ text: String) {
		var four = in_addr()
		if inet_pton(AF_INET, text, &four) == 1 {
			self = .v4(withUnsafeBytes(of: four) { Array($0) })
			return
		}
		var six = in6_addr()
		guard inet_pton(AF_INET6, text, &six) == 1 else { return nil }
		let bytes = withUnsafeBytes(of: six) { Array($0) }
		if bytes[0 ..< 10].allSatisfy({ $0 == 0 }), bytes[10] == 0xFF, bytes[11] == 0xFF {
			self = .v4(Array(bytes[12 ..< 16]))
		} else {
			self = .v6(bytes)
		}
	}

	package var description: String {
		switch self {
		case let .v4(bytes): return bytes.map(String.init).joined(separator: ".")
		case let .v6(bytes):
			var address = in6_addr()
			withUnsafeMutableBytes(of: &address) { $0.copyBytes(from: bytes) }
			var text = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
			return inet_ntop(AF_INET6, &address, &text, socklen_t(text.count)).map { String(cString: $0) } ?? "?"
		}
	}

	/// As the pairing payload and the `device` event write an address with its port: `a.b.c.d:port` or `[v6]:port`.
	package func withPort(_ port: UInt16) -> String {
		switch self {
		case .v4: "\(description):\(port)"
		case .v6: "[\(description)]:\(port)"
		}
	}

	package var isLoopback: Bool {
		switch self {
		case let .v4(b): b[0] == 127
		case let .v6(b): b[0 ..< 15].allSatisfy { $0 == 0 } && b[15] == 1
		}
	}

	package var isLinkLocal: Bool {
		switch self {
		case let .v4(b): b[0] == 169 && b[1] == 254
		case let .v6(b): b[0] == 0xFE && b[1] & 0xC0 == 0x80
		}
	}

	/// Whether a connection from this address came by the `home` path, on the Mac's own network (loopback, link-local,
	/// private and unique-local addresses), or by `direct`, from another address the phone could reach (a private
	/// network's shared range, as Tailscale's, or any address with **Direct from any address** on): the path the engine
	/// is told (docs/iphone.md 1, 5.4). The Mac cannot see how the phone found it; the address is what it has.
	package var path: String {
		if isLoopback || isLinkLocal { return "home" }
		switch self {
		case let .v4(b): return b[0] == 10 || (b[0] == 172 && b[1] & 0xF0 == 16) || (b[0] == 192 && b[1] == 168) ? "home" : "direct"
		case let .v6(b): return b[0] & 0xFE == 0xFC ? "home" : "direct"
		}
	}

	/// Whether the home listener takes a connection from this address while **Direct from any address** is off
	/// (docs/iphone.md 5.4, decision 32): link-local, private (RFC 1918), unique-local (fc00::/7), and the shared range
	/// private networks use (100.64.0.0/10, as Tailscale does); and loopback, which is this Mac.
	package var isLocalOrPrivate: Bool {
		if isLoopback || isLinkLocal { return true }
		switch self {
		case let .v4(b):
			return b[0] == 10 || (b[0] == 172 && b[1] & 0xF0 == 16) || (b[0] == 192 && b[1] == 168) || (b[0] == 100 && b[1] & 0xC0 == 64)
		case let .v6(b):
			return b[0] & 0xFE == 0xFC
		}
	}
}

package enum MacAddresses {
	/// The Mac's addresses the phone may try (5.4, 5.6), each with `port`: every address of an interface that is up and
	/// not loopback, IPv4 and IPv6, but link-local IPv6, which needs a zone the pairing payload cannot carry
	/// (remotekit.md). At most 16, as the payload takes.
	package static func current(port: UInt16) -> [String] {
		var first: UnsafeMutablePointer<ifaddrs>?
		guard getifaddrs(&first) == 0, let first else { return [] }
		defer { freeifaddrs(first) }
		var found: [String] = []
		var cursor: UnsafeMutablePointer<ifaddrs>? = first
		while let entry = cursor {
			defer { cursor = entry.pointee.ifa_next }
			let flags = Int32(entry.pointee.ifa_flags)
			guard flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0, let address = entry.pointee.ifa_addr, let ip = IPAddress(UnsafePointer(address)) else { continue }
			if case .v6 = ip, ip.isLinkLocal { continue }
			let text = ip.withPort(port)
			if !found.contains(text) { found.append(text) }
		}
		return Array(found.prefix(16))
	}
}

/// How many connections the home listener holds before they authenticate, and how often a peer may send a first
/// message (5.4, 3.4; the security reads of #767 and #675). A first message costs pi² Remote eight trials of key
/// agreement before anything is authenticated, so it is limited by source and in all; a handshake that found its device
/// is limited for that device too. A source is an IPv4 address or an IPv6 /64, which one host holds whole.
///
/// A flood of first messages that find no device cannot keep a paired device out (#1089): the limit for all applies to
/// each kind of source apart (`SourceKind`), so that addresses that cost nothing (IPv6 on the Mac's own link) cannot use
/// up IPv4's; and a source a paired phone attached from is known for 30 days (`knownSourcesKept` of them), and its
/// first messages are tried whatever the others sent, within its own limit. What a flood can cost is
/// bounded all the same: at most `unknownFirstMessagesPerMinute` first messages a minute from each kind of unknown
/// source, and `firstMessagesPerSourcePerMinute` from each known one, `maxTriedPerMinute` in all, eight trials each;
/// beside a first message from an unknown source that finds its device (a phone's, or a replay, which `seen` and a
/// device's handshakes bound) and a pairing's that reads (each a try of the window's
/// three, unless its sender holds the secret).
///
/// A recorded first message cannot use up a phone's handshakes where it attached from (#1115). A KK first message holds
/// no time and nothing the Mac gave, so the Mac answers a replay of it for as long as the device stays paired, and
/// cannot tell it from the phone's own before answering: no replay memory of bounded size refuses it for that long. So on
/// the home and direct paths a device's handshakes are counted apart by where the first message came from (`Share`),
/// six a minute in each of three shares: from the very address the device last attached from (`LastAttached`), from its
/// other known sources, or from anywhere else. Only an attach makes a source known or moves the last address, and a
/// replayer cannot attach. A replay spends the share of the address it is sent from: from anywhere else (one the relay
/// carried included) the third, from another address the phone once attached from the second; only one sent from the
/// phone's last address itself spends that one. On the relay path (`oneShare`) a device has one share of six, as before:
/// a slot is the source there, only the relay sends under it, and only the slot's own device is tried, so shares would
/// keep no one out and only give the device more.
package final class Admission: @unchecked Sendable {
	package static let maxPending = 8
	package static let maxPendingPerSource = 4
	package static let firstMessagesPerSourcePerMinute = 20
	/// First messages that found no paired device, from each kind of source: eight trials cost under a millisecond, so
	/// this many a minute is cheap, and a real phone's, which find their device, are not counted in it (D1).
	package static let unknownFirstMessagesPerMinute = 600
	/// The sources a paired phone attached from, remembered by when it last did, for the device that did: tried past the
	/// limit for all (#1089), and counted in that device's own share of handshakes (#1115). Only an attach makes one
	/// known, never a first message that finds its device by trial, which a replay does too (#1089's security read). At
	/// most `knownPerDevice` for each device, the least recent of that device's going first, so that one device attaching
	/// from many addresses pushes out no other's (#1103's second security read); `knownSourcesKept` in all, which five
	/// devices never reach, the least recent of all going first past it. A real Mac's phones use a few each.
	package static let knownPerDevice = 8
	package static let knownSourcesKept = 64
	package static let knownFor: TimeInterval = 30 * 24 * 3600
	/// The most first messages tried in a minute, whatever is sent: each kind's unknown ones, and each known source's.
	package static let maxTriedPerMinute = SourceKind.allCases.count * unknownFirstMessagesPerMinute + knownSourcesKept * firstMessagesPerSourcePerMinute

	/// What the limit for all is counted by: an IPv4 address, an IPv6 address on the Mac's own link (each a source of its
	/// own, and so free to a host there, which can take as many as it likes), or any other IPv6 /64.
	package enum SourceKind: CaseIterable, Sendable { case ipv4, ownLink, elsewhere }
	/// A device's handshakes a minute in each of its shares (#1115): on the home and direct paths, three (its last
	/// address, its other known ones, everywhere else), so at most 18 a minute; on the relay path, one, so 6. With at most
	/// five devices paired (`MAX_DEVICES` in devices.ts), pi² Remote asks the engine for at most 5 × 24 = 120 challenges a
	/// minute, each kept two minutes there: 240 outstanding, under the engine's 256.
	package static let handshakesPerDevicePerMinute = 6
	package static let window: TimeInterval = 60
	/// How long a connection may take to send its first message (D1): a phone sends it at once.
	package static let firstMessageWithin: TimeInterval = 3
	/// How long a first message that found its device is remembered, so that the same one again (a replay) is closed
	/// before its trials (D1); and the most remembered. A cheap filter only: a replay older than this, or one the relay
	/// carried, is new to it, and is held off the phone's handshakes by their shares (#1115).
	package static let replayKept: TimeInterval = 600
	package static let replayMax = 1024

	package enum Admit: Equatable { case taken, sourceFull, allFull }

	private var pending: [IPAddress: Int] = [:]
	private var firstMessages: [IPAddress: [TimeInterval]] = [:]
	private var unknown: [SourceKind: [TimeInterval]] = [:]
	private var known: [Known: TimeInterval] = [:]
	private var handshakes: [Share: [TimeInterval]] = [:]
	private var last: [String: LastAttached] = [:]
	/// The relay path's: one share for each device (#1115's security read).
	private let oneShare: Bool

	/// A source a device attached from.
	private struct Known: Hashable {
		let source: IPAddress
		let device: String
	}

	/// The address a device last attached from, whole: the peer's address as the listener read it (an IPv4 address mapped
	/// into IPv6 read as the IPv4 address it is; never a port; an IPv6 address by all its 128 bits, not by the /64 the
	/// limits count it under; a link-local one without its interface), and the key its known source is under. Moved only
	/// by an attach (`found`), never by a first message.
	private struct LastAttached {
		let address: IPAddress
		let key: IPAddress
	}

	/// Which of a device's shares a handshake spends.
	private enum From: Hashable { case last, known, elsewhere, any }

	private struct Share: Hashable {
		let device: String
		let from: From
	}
	private var seen: [Data: TimeInterval] = [:]

	/// The Mac's own IPv6 prefixes, on its interfaces (an address and its prefix length), read at most every ten
	/// seconds: a host in one of them is on the Mac's own link, and is counted by its address, not by the /64 the whole
	/// network shares (#675's security read B, D1-a). Given, for the check.
	private var localPrefixes: [(IPAddress, Int)]
	private var prefixesRead: TimeInterval
	private var fixedPrefixes: Bool

	package init(localPrefixes: [(IPAddress, Int)]? = nil, oneShare: Bool = false) {
		self.oneShare = oneShare
		self.localPrefixes = localPrefixes ?? MacAddresses.prefixes()
		fixedPrefixes = localPrefixes != nil
		prefixesRead = Date().timeIntervalSince1970
	}

	/// The Mac's prefixes from now on, as if read from its interfaces: for the check, which changes them between an
	/// `admit` and its `release`.
	package func setPrefixes(_ prefixes: [(IPAddress, Int)]) {
		localPrefixes = prefixes
		fixedPrefixes = true
	}

	/// What the limits count `source` as (`IPAddress.limitKey`), with the Mac's own prefixes as they are now.
	package func sourceKey(_ source: IPAddress) -> IPAddress { counted(source).key }

	/// The kind of source `source` is, for the limit for all.
	package func kind(of source: IPAddress) -> SourceKind { counted(source).kind }

	private func counted(_ source: IPAddress) -> (key: IPAddress, kind: SourceKind) {
		let now = Date().timeIntervalSince1970
		if !fixedPrefixes, now - prefixesRead > 10 {
			localPrefixes = MacAddresses.prefixes()
			prefixesRead = now
		}
		guard case .v6 = source else { return (source, .ipv4) }
		return source.countedByItself(localPrefixes: localPrefixes) ? (source, .ownLink) : (source.limitKey(localPrefixes: localPrefixes), .elsewhere)
	}

	package var pendingCount: Int { pending.values.reduce(0, +) }

	/// A new connection from `source`, before it authenticates: taken, or which limit it is over.
	package func admit(_ source: IPAddress) -> Admit { admit(key: sourceKey(source)) }

	/// The same, for a source's key as `sourceKey` gave it: the caller keeps that key and releases by it, since the
	/// Mac's prefixes, and so a source's key, can change while the connection waits (a network joined or left, a VPN
	/// up or down; #675's security read B, D1-a2).
	package func admit(key: IPAddress) -> Admit {
		guard pending[key, default: 0] < Self.maxPendingPerSource else { return .sourceFull }
		guard pendingCount < Self.maxPending else { return .allFull }
		pending[key, default: 0] += 1
		return .taken
	}

	/// The connection admitted under `key` authenticated, or closed.
	package func release(key: IPAddress) {
		guard let count = pending[key] else { return }
		pending[key] = count > 1 ? count - 1 : nil
	}

	/// A first message from `source`, before any key agreement: allowed, or over a limit. Its source's own limit always
	/// holds; the limit for all, of its kind, only for a source not known (`found`).
	package func firstMessage(from source: IPAddress, now: TimeInterval) -> Bool {
		let (key, kind) = counted(source)
		var mine = (firstMessages[key] ?? []).filter { now - $0 < Self.window }
		guard mine.count < Self.firstMessagesPerSourcePerMinute, isKnown(key, now: now) || spent(kind, now: now) < Self.unknownFirstMessagesPerMinute else {
			// Nothing kept for a source refused with nothing this minute: a flood from new addresses holds no memory.
			firstMessages[key] = mine.isEmpty ? nil : mine
			return false
		}
		mine.append(now)
		firstMessages[key] = mine
		if firstMessages.count > 4096 { firstMessages = firstMessages.filter { !$0.value.isEmpty && now - $0.value.last! < Self.window } }
		return true
	}

	/// A first message from `source` found no paired device: it counts against the limit for all of its kind, unless its
	/// source is known (which its own limit holds).
	package func unknownFirstMessage(from source: IPAddress, now: TimeInterval) {
		let (key, kind) = counted(source)
		guard !isKnown(key, now: now) else { return }
		_ = spent(kind, now: now)
		unknown[kind, default: []].append(now)
	}

	/// A paired phone, `device`, attached from `source` (`PhoneConnection`, once the attach and its presence signature are
	/// taken): the source is known for it from now on, for `knownFor`, and `source` itself is the address it last attached
	/// from. Nothing else moves that address.
	package func found(from source: IPAddress, device: String, now: TimeInterval) {
		let key = Known(source: counted(source).key, device: device)
		known = known.filter { now - $0.value < Self.knownFor }
		known[key] = now
		let mine = known.filter { $0.key.device == device }
		if mine.count > Self.knownPerDevice, let oldest = mine.min(by: { $0.value < $1.value }) { known.removeValue(forKey: oldest.key) }
		while known.count > Self.knownSourcesKept, let oldest = known.min(by: { $0.value < $1.value }) { known.removeValue(forKey: oldest.key) }
		last[device] = LastAttached(address: source, key: key.source)
		// A last address whose known source has gone (its 30 days, or the limit for all) goes with it: at most one for each
		// device with a known source.
		last = last.filter { known[Known(source: $0.value.key, device: $0.key)] != nil }
	}

	/// The address `device` last attached from, while its source is known.
	package func lastAttached(_ device: String, now: TimeInterval) -> IPAddress? {
		guard let mine = last[device], let at = known[Known(source: mine.key, device: device)], now - at < Self.knownFor else { return nil }
		return mine.address
	}

	/// Whether a paired phone attached from `source` within `knownFor`: any device, or `device` alone.
	package func isKnown(_ source: IPAddress, for device: String? = nil, now: TimeInterval) -> Bool {
		let key = counted(source).key
		return known.contains { $0.key.source == key && (device == nil || $0.key.device == device) && now - $0.value < Self.knownFor }
	}

	/// `device` was revoked: the sources it attached from are no longer known, and its handshakes are forgotten, at once
	/// (#1103's second security read), not after `knownFor`.
	package func forget(device: String) {
		known = known.filter { $0.key.device != device }
		last.removeValue(forKey: device)
		handshakes = handshakes.filter { $0.key.device != device }
	}

	/// How many first messages of this kind found no device in the last minute, forgetting older ones.
	private func spent(_ kind: SourceKind, now: TimeInterval) -> Int {
		unknown[kind]?.removeAll { now - $0 >= Self.window }
		return unknown[kind]?.count ?? 0
	}

	/// Whether this first message was seen before, from a device, within `replayKept` (its ephemeral key, the first 32
	/// bytes, is fresh in every real handshake).
	package func replayed(_ message: Data, now: TimeInterval) -> Bool {
		guard let at = seen[Data(message.prefix(32))] else { return false }
		return now - at < Self.replayKept
	}

	/// A first message that found its device, remembered.
	package func remember(_ message: Data, now: TimeInterval) {
		seen = seen.filter { now - $0.value < Self.replayKept }
		while seen.count >= Self.replayMax, let oldest = seen.min(by: { $0.value < $1.value }) { seen.removeValue(forKey: oldest.key) }
		seen[Data(message.prefix(32))] = now
	}

	/// A handshake for `device`, whose first message came from `source`: allowed, or more than a few this minute in its
	/// share (3.4, #1115). On the home and direct paths, each first message spends exactly one share, never another when
	/// that one is spent: from the very address `device` last attached from, that address's own; from another source it
	/// attached from, the share of those; from anywhere else, the third. On the relay path, the device's one share.
	package func handshake(for device: String, from source: IPAddress, now: TimeInterval) -> Bool {
		handshakes = handshakes.filter { $0.value.contains { now - $0 < Self.window } }
		let from: From = oneShare ? .any : lastAttached(device, now: now) == source ? .last : isKnown(source, for: device, now: now) ? .known : .elsewhere
		let share = Share(device: device, from: from)
		var mine = (handshakes[share] ?? []).filter { now - $0 < Self.window }
		guard mine.count < Self.handshakesPerDevicePerMinute else {
			handshakes[share] = mine
			return false
		}
		mine.append(now)
		handshakes[share] = mine
		return true
	}
}

extension IPAddress {
	/// What the listener's limits count as one source: an IPv4 address; an IPv6 address on the Mac's own link
	/// (link-local, unique-local, or in a prefix the Mac has on an interface) by itself, since every host on that link
	/// shares its /64 and fe80::/64 with the phone; any other IPv6 address by its /64, which one host holds whole.
	package func limitKey(localPrefixes: [(IPAddress, Int)]) -> IPAddress {
		guard case let .v6(bytes) = self, !countedByItself(localPrefixes: localPrefixes) else { return self }
		return .v6(Array(bytes[0 ..< 8]) + Array(repeating: 0, count: 8))
	}

	/// Whether the listener's limits count this address by itself: IPv4, and IPv6 on the Mac's own link (link-local,
	/// unique-local, loopback, or in a prefix the Mac has on an interface).
	package func countedByItself(localPrefixes: [(IPAddress, Int)]) -> Bool {
		guard case let .v6(bytes) = self else { return true }
		if isLinkLocal || bytes[0] & 0xFE == 0xFC || isLoopback { return true }
		return localPrefixes.contains { contains(self, in: $0.0, length: $0.1) }
	}

	/// 100.64.0.0/10, RFC 6598's shared address space: carrier-grade NAT's, and the range private networks such as
	/// Tailscale number their devices in.
	package var isSharedAddressSpace: Bool {
		if case let .v4(b) = self { return b[0] == 100 && b[1] & 0xC0 == 64 }
		return false
	}

	/// The local address `descriptor` is bound to (for an accepted connection, the one the peer reached).
	package static func local(of descriptor: Int32) -> IPAddress? {
		var address = sockaddr_storage()
		var length = socklen_t(MemoryLayout<sockaddr_storage>.size)
		let named = withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(descriptor, $0, &length) } }
		guard named == 0 else { return nil }
		return withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { IPAddress($0) } }
	}
}

/// Whether `address` is in the prefix `prefix`/`length`, of the same family.
package func contains(_ address: IPAddress, in prefix: IPAddress, length: Int) -> Bool {
	let (a, p): ([UInt8], [UInt8])
	switch (address, prefix) {
	case let (.v4(x), .v4(y)), let (.v6(x), .v6(y)): (a, p) = (x, y)
	default: return false
	}
	var bits = max(0, min(length, a.count * 8))
	var index = 0
	while bits >= 8 {
		if a[index] != p[index] { return false }
		index += 1
		bits -= 8
	}
	guard bits > 0 else { return true }
	let mask = UInt8(0xFF << (8 - bits) & 0xFF)
	return a[index] & mask == p[index] & mask
}

extension MacAddresses {
	/// The Mac's own IPv6 prefixes: each IPv6 address of an interface that is up, with its prefix length.
	package static func prefixes() -> [(IPAddress, Int)] {
		var first: UnsafeMutablePointer<ifaddrs>?
		guard getifaddrs(&first) == 0, let first else { return [] }
		defer { freeifaddrs(first) }
		var found: [(IPAddress, Int)] = []
		var cursor: UnsafeMutablePointer<ifaddrs>? = first
		while let entry = cursor {
			defer { cursor = entry.pointee.ifa_next }
			guard let raw = entry.pointee.ifa_addr, let mask = entry.pointee.ifa_netmask, case .v6? = IPAddress(UnsafePointer(raw)),
			      let address = IPAddress(UnsafePointer(raw)), case let .v6(bits)? = IPAddress(UnsafePointer(mask)) else { continue }
			found.append((address, bits.reduce(0) { $0 + $1.nonzeroBitCount }))
		}
		return found
	}

	/// The interface of the route back to `peer`: the one the Mac would send to it by, which a UDP socket connected to
	/// it names in its local address (nothing is sent). Unlike the local address a connection reached, which macOS takes
	/// on any interface (its weak host model), this is where the peer is (#675's security read B, D2).
	package static func routeInterface(to peer: IPAddress) -> String? {
		let probe: Int32
		var connected: Int32
		switch peer {
		case let .v4(bytes):
			probe = socket(AF_INET, SOCK_DGRAM, 0)
			var target = sockaddr_in()
			target.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
			target.sin_family = sa_family_t(AF_INET)
			target.sin_port = UInt16(9).bigEndian
			withUnsafeMutableBytes(of: &target.sin_addr) { $0.copyBytes(from: bytes) }
			connected = withUnsafePointer(to: &target) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(probe, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
		case let .v6(bytes):
			probe = socket(AF_INET6, SOCK_DGRAM, 0)
			var target = sockaddr_in6()
			target.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
			target.sin6_family = sa_family_t(AF_INET6)
			target.sin6_port = UInt16(9).bigEndian
			withUnsafeMutableBytes(of: &target.sin6_addr) { $0.copyBytes(from: bytes) }
			connected = withUnsafePointer(to: &target) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(probe, $0, socklen_t(MemoryLayout<sockaddr_in6>.size)) } }
		}
		guard probe >= 0 else { return nil }
		defer { close(probe) }
		guard connected == 0, let local = IPAddress.local(of: probe) else { return nil }
		return interface(of: local)
	}

	/// The name of the interface that has `address`, or nil.
	package static func interface(of address: IPAddress) -> String? {
		var first: UnsafeMutablePointer<ifaddrs>?
		guard getifaddrs(&first) == 0, let first else { return nil }
		defer { freeifaddrs(first) }
		var cursor: UnsafeMutablePointer<ifaddrs>? = first
		while let entry = cursor {
			defer { cursor = entry.pointee.ifa_next }
			if let raw = entry.pointee.ifa_addr, IPAddress(UnsafePointer(raw)) == address { return String(cString: entry.pointee.ifa_name) }
		}
		return nil
	}
}

/// Whether the home listener takes, or keeps, a connection from `peer` (5.4, decision 32; #675's security read B, M4
/// and D2). A development build's listener is on 127.0.0.1 alone, so anything that reaches it is taken. A release
/// build's takes anything with **Direct from any address** on; with it off, link-local, private (RFC 1918) and
/// unique-local addresses, and loopback; and from 100.64.0.0/10 only a connection that came by a tunnel interface
/// (`utun…`, as Tailscale's), since the same range is carrier-grade NAT's, whose other customers a Mac numbered in it
/// would take otherwise. The interface is the route back to the peer's (`MacAddresses.routeInterface`), not the one
/// whose address it reached.
package func admits(peer: IPAddress, arrivedOn interface: String?, kind: BuildKind, direct: Bool) -> Bool {
	guard kind == .release, !direct else { return true }
	if peer.isSharedAddressSpace { return interface?.hasPrefix("utun") == true }
	return peer.isLocalOrPrivate
}

/// The home path's TCP listener (5.4): in loopback mode on 127.0.0.1 alone; otherwise on every address, IPv4 and IPv6,
/// with a peer outside the local and private ranges refused unless **Direct from any address** is on. Plain BSD
/// sockets: in loopback mode nothing here can ask macOS for the Local Network privilege, and nothing is advertised.
package final class Listener: @unchecked Sendable {
	package let loopbackOnly: Bool
	package private(set) var port: UInt16 = 0
	private let descriptor: Int32
	private let queue: DispatchQueue
	private var source: DispatchSourceRead?

	/// A connection accepted, with its peer's address. The callee owns the descriptor.
	package var onAccept: (Int32, IPAddress) -> Void = { descriptor, _ in close(descriptor) }

	package init(loopbackOnly: Bool, queue: DispatchQueue) throws {
		self.loopbackOnly = loopbackOnly
		self.queue = queue
		let family = loopbackOnly ? AF_INET : AF_INET6
		descriptor = socket(family, SOCK_STREAM, 0)
		guard descriptor >= 0 else { throw Refused("the home listener could not be made") }
		_ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
		var bound: Int32
		if loopbackOnly {
			var address = sockaddr_in()
			address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
			address.sin_family = sa_family_t(AF_INET)
			address.sin_port = 0
			address.sin_addr.s_addr = inet_addr("127.0.0.1")
			bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
		} else {
			var dual: Int32 = 0
			_ = setsockopt(descriptor, IPPROTO_IPV6, IPV6_V6ONLY, &dual, socklen_t(MemoryLayout<Int32>.size))
			var address = sockaddr_in6()
			address.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
			address.sin6_family = sa_family_t(AF_INET6)
			address.sin6_port = 0
			address.sin6_addr = in6addr_any
			bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in6>.size)) } }
		}
		guard bound == 0, listen(descriptor, 16) == 0 else {
			close(descriptor)
			throw Refused("the home listener could not listen (\(String(cString: strerror(errno))))")
		}
		var address = sockaddr_storage()
		var length = socklen_t(MemoryLayout<sockaddr_storage>.size)
		_ = withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(descriptor, $0, &length) } }
		port = withUnsafePointer(to: &address) { pointer in
			loopbackOnly
				? pointer.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt16(bigEndian: $0.pointee.sin_port) }
				: pointer.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { UInt16(bigEndian: $0.pointee.sin6_port) }
		}
		_ = fcntl(descriptor, F_SETFL, fcntl(descriptor, F_GETFL) | O_NONBLOCK)
	}

	package func start() {
		let source = DispatchSource.makeReadSource(fileDescriptor: descriptor, queue: queue)
		source.setEventHandler { self.acceptAll() }
		let descriptor = self.descriptor
		source.setCancelHandler { close(descriptor) }
		self.source = source
		source.resume()
	}

	private func acceptAll() {
		while true {
			var address = sockaddr_storage()
			var length = socklen_t(MemoryLayout<sockaddr_storage>.size)
			let connection = withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { accept(descriptor, $0, &length) } }
			guard connection >= 0 else { return }
			let peer = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { IPAddress($0) } }
			guard let peer else {
				close(connection)
				continue
			}
			onAccept(connection, peer)
		}
	}

	package func stop() {
		if let source {
			source.cancel()
		} else {
			close(descriptor)
		}
		source = nil
	}

	/// The addresses a phone may try for this listener.
	package var addresses: [String] {
		loopbackOnly ? [IPAddress.v4([127, 0, 0, 1]).withPort(port)] : MacAddresses.current(port: port)
	}
}
