import Dispatch
import Foundation
import RemoteKit

/// A phone's connection on the relay path, as `PhoneConnection` sees it (docs/iphone.md 5.1, 5.3): the Noise messages
/// that came under one slot of the relay's, each one binary WebSocket message, and the Mac's to it, which `RelayEnd`
/// sends in order on its one socket. It reads nothing of what it carries: every check is `PhoneConnection`'s, as on
/// TCP. The slot is the relay's word until the channel's handshake proves the device (its prologue names it).
///
/// What a phone sends while phones are paused (the engine's backlog, #675's security read B, M2) is held here, as TCP's
/// buffer holds it on the home path, up to `heldLimit`; past it the channel ends, and its session keeps what a resume
/// needs.
///
/// Its owner is `RelayEnd`, which sends what it queues and hears when it closes; pi2-remote-fuzz gives one of its own,
/// and runs the very code that reads what comes under a slot (#1089).
package final class RelayLink: PhoneLink, @unchecked Sendable {
	private unowned let relay: any RelayLinkOwner
	/// The slot its messages come under, and its own go to: the joined phone's until the Mac adds it under the engine's
	/// id (`moved`), which the relay then carries the same socket under.
	package private(set) var slot: DeviceID
	private var firstDone = false
	private var paused = false
	private var held: [Data] = []
	package private(set) var heldBytes = 0
	private var lastProgress = ContinuousClock.now
	package private(set) var pending = 0
	package private(set) var isClosed = false

	/// The most held while paused: what a TCP connection's buffers hold, about.
	package static let heldLimit = 4 * 1024 * 1024
	/// This link's: `heldLimit`, but for the fuzzer, which reaches it with smaller messages.
	package let heldLimit: Int

	package var onMessage: (Data) -> Void = { _ in }
	package var acceptsFirst: (Int) -> Bool = { _ in false }
	package var onBroken: () -> Void = {}
	package var onClose: () -> Void = {}

	package init(relay: any RelayLinkOwner, slot: DeviceID, heldLimit: Int = RelayLink.heldLimit) {
		self.relay = relay
		self.slot = slot
		self.heldLimit = heldLimit
	}

	package func start() {}

	/// A message the relay passed on under this link's slot.
	package func received(_ message: Data) {
		guard !isClosed else { return }
		if !firstDone {
			firstDone = true
			guard acceptsFirst(message.count) else { return onBroken() }
			return onMessage(message)
		}
		if paused {
			guard heldBytes + message.count <= heldLimit else {
				log("a phone on the relay sent more than \(heldLimit / 1024 / 1024) MB while phones were held back; its channel is closed")
				return onBroken()
			}
			held.append(message)
			heldBytes += message.count
			return
		}
		onMessage(message)
	}

	package func send(_ message: Data) {
		guard !isClosed else { return }
		if pending == 0 { lastProgress = .now }
		pending += message.count
		relay.send(message, from: self)
	}

	/// What `send` queued went to the relay's socket (or was let go with the socket).
	package func sent(_ count: Int) {
		pending = max(0, pending - count)
		lastProgress = .now
	}

	package var stalledFor: Duration { pending == 0 ? .zero : ContinuousClock.now - lastProgress }

	package func pauseReading() { paused = true }

	package func resumeReading() {
		guard paused else { return }
		paused = false
		while !paused, !isClosed, !held.isEmpty {
			let next = held.removeFirst()
			heldBytes -= next.count
			onMessage(next)
		}
	}

	/// The Mac ends the channel: what it queued (its `bye` among it) still goes, in order; nothing more does.
	package func finish() { close() }

	/// The link is gone: the relay's socket dropped, a new channel came under the same slot, or the channel ended. What
	/// the Mac queued and was not yet handed to the socket still goes in order if the socket lasts, and is let go if not.
	package func close() {
		guard !isClosed else { return }
		isClosed = true
		held.removeAll()
		heldBytes = 0
		relay.closed(self)
		let closing = onClose
		onClose = {}
		onMessage = { _ in }
		closing()
	}

	/// The Mac added the joined phone under the engine's id: the same socket at the relay, now under `device`.
	func moved(to device: DeviceID) { slot = device }
}

/// What a `RelayLink` sends through and tells when it closes: `RelayEnd`, the relay's one socket.
package protocol RelayLinkOwner: AnyObject {
	/// One Noise message to the phone under the link's slot, after what the Mac queued before it.
	func send(_ message: Data, from link: RelayLink)
	/// The link ended: its slot has no channel.
	func closed(_ link: RelayLink)
}
