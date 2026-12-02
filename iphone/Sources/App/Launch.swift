
import EngineKit
import Foundation
import UIKit

/// What the app connects to as it starts: the one place a transport is chosen (docs/iphone-app.md, "How the app
/// starts").
///
/// - A paired Mac: the lock screen, then, once Face ID opens a session, the channel (`PhoneLink`).
/// - Nothing paired: the first screen, with **Scan the code on your Mac** and **Try it without a Mac**.
/// - Not known yet (#1246): a launch before the phone's first unlock, which cannot read the pairing record. Neither of
///   the two above: the launch waits, and chooses once the record reads (`PhoneLink.waitForPairing`).
/// - The demo mode (#684): `DemoTransport`, from Try it without a Mac (`start(session, demo: true)`), and in a debug
///   build with `PI2_TRANSPORT=demo`. A debug build's replay (`PI2_TRANSPORT=replay`) stays beside it, and
///   `PI2_TRANSPORT=remote` is the paired Mac's path chosen by name, as a build with no launch value takes it.
@MainActor
enum Launch {
    /// What the app opens on.
    enum Choice: Equatable, Sendable {
        /// The paired Mac, behind Face ID.
        case remote
        /// The first screen: no Mac is paired.
        case firstRun
        case demo
        /// A debug build's recorded session.
        case replay
        /// A debug build's stated connection with no transport (`PI2_CONNECTION` alone), for a picture of the bar.
        case stated
        /// Whether a Mac is paired cannot be known yet: the phone has not been unlocked since it started (#1246).
        case notKnownYet
    }

    /// The start-up's decision: a launch value first (a debug build's only), else whether a Mac is paired, if that can
    /// be known yet (`known`).
    nonisolated static func choice(paired: Bool, known: Bool = true, transport: String? = nil, connection: String? = nil) -> Choice {
        switch transport {
        case "demo": .demo
        case "replay": .replay
        case nil where connection != nil: .stated
        default: !known ? .notKnownYet : paired ? .remote : .firstRun
        }
    }

    /// How the paths are made in this build. The simulator looks for no Mac with Bonjour: a test Mac listens on loopback
    /// and advertises nothing (docs/iphone.md 10), and a browse from the simulator would reach the Mac's own network.
    nonisolated static var routes: Routes {
        var routes = Routes()
        #if targetEnvironment(simulator)
        routes.homeFinder = nil
        #endif
        return routes
    }

    /// The app's start, in `Pi2App.init`, once the keyring and the store are made.
    static func start(_ link: PhoneLink) {
        #if DEBUG
        if DebugLaunch.isTestHost {
            // The unit tests run inside the app: it reaches for no Mac a test did not set up.
            link.startNotPaired()
            return
        }
        #endif
        start(link, read: link.readPairing())
    }

    /// What a start that waited for the pairing does once it reads, beyond choosing (#1246): what `Pi2App.init` did after
    /// `Launch.start` with a pairing it could not read. The app's own; a test gives its stand-ins.
    struct Late {
        /// Registers for pushes, or not, by the pairing known now: `RemoteNotificationRegistration.followPairing`.
        var followPairing: @MainActor (PhoneLink) -> Void = { RemoteNotificationRegistration.shared.followPairing($0) }
        /// Whether pi² is in front already, past the moment the lock screen asks for Face ID.
        var inFront: @MainActor () -> Bool = { UIApplication.shared.applicationState == .active }
    }

    /// The start for what reading the pairing found: at launch, or, after a launch before the first unlock, once the
    /// record reads (`late`), when what is decided from the pairing at launch is decided then.
    static func start(_ link: PhoneLink, read: PairingRead, late: Late? = nil, then: Late = Late()) {
        let record: PairingRecord? = if case .paired(let record) = read { record } else { nil }
        #if DEBUG
        let launch = DebugLaunch.current
        let choice = choice(paired: record != nil, known: read != .notKnownYet, transport: launch?.transport, connection: launch?.connection)
        if late == nil, let transport = launch?.transport, !["demo", "replay", "remote"].contains(transport) {
            link.session.note("PI2_TRANSPORT=\(transport) is not a transport (demo, replay, remote): started as with none.")
        }
        #else
        let choice = choice(paired: record != nil, known: read != .notKnownYet)
        #endif
        switch choice {
        case .remote:
            if let record { link.startPaired(record) }
        case .firstRun:
            link.startNotPaired()
        case .notKnownYet:
            // Nothing is decided from a pairing that cannot be read: the first screen is not shown, and nothing of the
            // Mac is cleared or taken away. Once it reads, the launch goes on from here.
            link.waitForPairing { [weak link] read in
                guard let link else { return }
                start(link, read: read, late: then)
            }
            return
        case .demo:
            link.startWithoutPairing()
            DemoMode.start(link.session)
        case .replay, .stated:
            link.startWithoutPairing()
            #if DEBUG
            DebugLaunch.current?.apply(to: link.session)
            #endif
        }
        guard let late else { return }
        late.followPairing(link)
        // Face ID is asked as the lock screen asks at launch, if pi² is already in front (it came to the foreground before
        // the record read); otherwise the lock screen asks as pi² comes to the foreground.
        if link.paired, late.inFront() {
            Task { await link.keyring.session.open() }
        }
    }

    /// Starts a session with no Mac's link: Try it without a Mac (`demo: true`), and a session an intent makes for
    /// itself while the app registered none (`IntentSessions.current`). Without the demo it opens on the debug build's
    /// launch values, or on the first screen.
    static func start(_ session: AppSession, demo: Bool = false) {
        if demo {
            DemoMode.start(session)
            return
        }
        #if DEBUG
        if let launch = DebugLaunch.current, !DebugLaunch.isTestHost {
            switch choice(paired: false, transport: launch.transport, connection: launch.connection) {
            case .demo: DemoMode.start(session)
            case .replay, .stated: launch.apply(to: session)
            case .remote, .firstRun, .notKnownYet: session.connection = .notPaired
            }
            return
        }
        #endif
        session.connection = .notPaired
    }
}
