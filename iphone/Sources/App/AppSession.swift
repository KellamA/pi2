import EngineKit
import Foundation
import Observation
import os
import PiModels

/// What the whole app shares (docs/iphone-app.md): EngineKit's client, `engine`, over whatever `EngineTransport` carries
/// the engine's lines (docs/iphone.md section 8), and the state of the connection that the connection bar draws. Every
/// screen reads the engine's state from `engine` (its projects, needs, conversations and the rest, as on the Mac) and
/// sends its requests through it; none holds a transport or a client of its own.
///
/// `connection` is set from outside: by `PhoneLink`, which mirrors the paired Mac's connection into it, by the demo mode
/// (#684), and by a debug build's launch values; they also choose the transport (`Launch`).
@MainActor
@Observable
final class AppSession: EngineSessionHost {
    /// How the phone reaches its Mac while connected (docs/design/iphone.md, "On any network").
    enum Path: String, CaseIterable, Sendable {
        /// Over the home network, straight to the Mac ("At home").
        case home
        /// Through pi²'s relay ("Through pi²'s relay").
        case relay
        /// Straight to the Mac from another network ("Direct").
        case direct
    }

    /// What the connection bar says (docs/design/iphone.md, "The projects list" and "The phone when the Mac is asleep or
    /// out of reach").
    enum Connection: Equatable, Sendable {
        /// No Mac paired, and not in the demo mode: the app shows its first screen.
        case notPaired
        /// The demo mode: canned data, no Mac, no network (docs/iphone.md 9.4).
        case demo
        /// Paired, and reaching for the Mac.
        case connecting
        /// Connected, by this path. `relayReachable` false is "Relay unreachable · at home only".
        case connected(Path, relayReachable: Bool = true)
        /// Paired, and the Mac cannot be reached: asleep, off, or no path. `lastSeen` is when the phone last heard from
        /// it, if ever ("Mac asleep since 23:10").
        case outOfReach(lastSeen: Date?)
    }

    var connection: Connection
    /// The paired Mac's name, for the bar; nil when none is paired or its name is not known yet.
    var macName: String?
    /// The pairing was made with the Mac's **Reach through pi²'s relay** off (#1169): no relay is reached for it, so the
    /// bar says "at home only" rather than that the relay cannot be reached (#1188). False when none is paired.
    var pairedWithoutRelay = false
    /// The engine's client: what the Mac's engine has sent, read into the shared models, and its requests.
    let engine = EngineSession<MessageField>()

    @ObservationIgnored private let log = Logger(subsystem: "dev.pi2.ios", category: "session")
    /// Called when the client's transport is ready (the greeting comes next): `PhoneLink` sends the Outbox then.
    @ObservationIgnored var onConnected: (() -> Void)?
    /// Called when the client let its transport go (it closed or failed): `PhoneLink` connects it to the next one.
    @ObservationIgnored var onLost: (() -> Void)?
    /// Who follows a conversation's presentations (`conversation.presented`, #1213): the conversation's screen.
    @ObservationIgnored let presentedEvents = ConversationPresentedEvents()

    init(connection: Connection = .notPaired) {
        self.connection = connection
        engine.host = self
    }

    /// Connects the client over `transport`, and says how the bar is to describe it. `live` only for the paired Mac's
    /// channel (`PhoneLink`'s two starts of `RecordingTransport(connection.transport(), …)`): what comes on it is the
    /// Mac's now, so its `teams` event can be this connection's (`EngineSession.teamsThisConnection`, 38.3). Every other
    /// transport (the kept copy, the locked stand-in, the demo, a debug build's replay, a test's) is not. Each start, the
    /// same transport's again included, begins with nothing of this connection's until it is ready and says it anew.
    func start(_ transport: any EngineTransport, as connection: Connection, live: Bool = false) {
        self.connection = connection
        // The client lets an old transport go only when it closes; one replaced while it runs is let go here.
        if let old = engine.transport, old !== transport { old.cancel() }
        engine.connect(transport, live: live)
    }

    // MARK: - EngineSessionHost

    func note(_ message: String) {
        log.notice("\(message, privacy: .public)")
    }

    func sessionConnected() {
        onConnected?()
    }

    func sessionLost() {
        onLost?()
    }

    /// The events EngineKit leaves to its host: of them the phone reads only what agents presented (docs/iphone.md 5.7),
    /// which the Mac sends only for a conversation the phone has open.
    func handle(_ event: String, _ line: Data, decoder: JSONDecoder) throws {
        if event == "conversation.presented" { presentedEvents.take(line) }
    }
}

/// What the client keeps of a conversation's message field while the phone shows it: its unsent text. The
/// conversation's screen (#687) reads and writes `text`; the client keeps a field with text when the conversation closes.
@MainActor
@Observable
final class MessageField: MessageDraft {
    var text = ""

    init() {}

    var hasInput: Bool { !text.isEmpty }

    func discard() {
        text = ""
    }
}
