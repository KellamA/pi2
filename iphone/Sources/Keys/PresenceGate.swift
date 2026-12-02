import SwiftUI
import UIKit

extension View {
    /// Shows this view only in an open session, and the lock screen otherwise (docs/iphone.md 4.5), and keeps the
    /// session's lifecycle: Face ID is asked when pi² comes to the foreground with no open session (and at launch),
    /// and the session ends after a minute in the background and when the phone locks. `isOn` false (no Mac paired)
    /// shows the view as it is. The cover for the app switcher (3.6) is the store's `.coveredInAppSwitcher()`.
    func presenceGate(_ session: PresenceSession, isOn: Bool = true) -> some View {
        modifier(PresenceGateModifier(session: session, isOn: isOn))
    }
}

struct PresenceGateModifier: ViewModifier {
    let session: PresenceSession
    let isOn: Bool

    @Environment(\.scenePhase) private var phase
    @State private var asking = PresenceAsking()

    private var showsContent: Bool { !isOn || session.state == .open }

    func body(content: Content) -> some View {
        ZStack {
            content
                .opacity(showsContent ? 1 : 0)
                .allowsHitTesting(showsContent)
                .accessibilityHidden(!showsContent)
            if isOn, session.state != .open {
                PresenceLockScreen(session: session)
            }
        }
        .onChange(of: phase, initial: true) { _, phase in
            asking.phaseChanged(to: phase, isOn: isOn, session: session)
        }
        // A pairing that reads only after launch (#1246), or one just made: the gate turns on with pi² perhaps in front
        // already, past the moment the foreground asks.
        .onChange(of: isOn) { _, isOn in
            asking.turned(on: isOn, in: phase, session: session)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in
            if isOn { session.phoneWillLock() }
        }
    }
}

/// When the gate asks Face ID by itself: once each time pi² comes to the foreground with no open session (and at launch),
/// and once when the gate turns on (a pairing that read late, #1246, or one just made) while pi² is in front, or at the
/// next foreground if it is not. Face ID's own sheet makes the app inactive and active again, which never asks a second
/// time, after a cancel included; and whichever of the scene's phase and the gate's turning on the view hears first, the
/// ask is made once (#1254). The gate is the one place that asks at a late read: `Launch` does not.
@MainActor
struct PresenceAsking {
    /// Whether pi² was in the background, or not yet in front with the gate on, since Face ID was last asked: only then
    /// does coming to the foreground ask.
    private(set) var fromBackground = true

    /// The scene's phase changed (and at the view's first appearance), with the gate on or off.
    mutating func phaseChanged(to phase: ScenePhase, isOn: Bool, session: PresenceSession) {
        guard isOn else { return }
        switch phase {
        case .background:
            fromBackground = true
            session.movedToBackground()
        case .active:
            session.cameToForeground()
            askIfBack(session)
        default:
            break
        }
    }

    /// The gate turned on or off. On, in front: as a return to the foreground, which asks once. On, not in front: the next
    /// foreground asks.
    mutating func turned(on isOn: Bool, in phase: ScenePhase, session: PresenceSession) {
        guard isOn else { return }
        fromBackground = true
        if phase == .active { askIfBack(session) }
    }

    private mutating func askIfBack(_ session: PresenceSession) {
        guard fromBackground else { return }
        fromBackground = false
        if session.state == .locked { Task { await session.open() } }
    }
}
