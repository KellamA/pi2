

import SwiftUI

/// pi² for iPhone (docs/iphone.md; how the app is put together: docs/iphone-app.md, "How the app starts"). The keys
/// first, before anything reads one; the store, swept; one `AppSession` for the whole app and the `PhoneLink` that
/// joins it to the paired Mac, started by `Launch`; what the extensions show kept in step with it (`PhoneSurfaces`);
/// the session registered for Shortcuts; and one navigation root, `RootView`.
@main
struct Pi2App: App {
    /// For the APNs callbacks and background pushes, which only an app delegate is handed.
    @UIApplicationDelegateAdaptor(Pi2AppDelegate.self) private var appDelegate
    @State private var session: AppSession
    @State private var link: PhoneLink
    @State private var surfaces: PhoneSurfaces

    init() {
        // Clears an earlier installation's Keychain items at the first launch: before anything reads a key (3.2).
        let live = PhoneKeyring.live()
        let registration = RemoteNotificationRegistration.shared
        let faceID = PairingNotificationFaceID(notifications: registration)
        let keyring = PhoneKeyring(keys: live.keys, faceID: faceID, attester: live.attester)
        faceID.isOpening = { [weak keyring] in keyring?.session.state == .opening }
        let store = PhoneStore()
        let swept = store.sweep()
        let session = AppSession()
        let link = PhoneLink(session: session, keyring: keyring, store: store)
        let surfaces = PhoneSurfaces(link: link)
        // A launch while the phone is locked cannot read the store: it is read, and swept, once it is unlocked (#1240).
        store.sweepWhenUnlocked { [surfaces] in surfaces.swept($0) }
        surfaces.swept(swept)
        // The same sweep in the background, for a phone not opened again: registered before the launch ends (#1208).
        BackgroundSweep(store: store, swept: { [surfaces] in surfaces.swept($0) }).register()
        link.onEnded = { [surfaces] _ in
            registration.pairingEnded()
            surfaces.pairingEnded()
        }
        // Section 7's categories before the first push, and a notification's tap to its card's screen.
        AppNotifications.shared.surfaces = surfaces
        AppNotifications.shared.install()
        Launch.start(link)
        registration.followPairing(link)
        // App Intents run in this process, which iOS may start for one with no scene: they use this session, and open
        // pi² for Face ID first while no session Face ID opened is open (#701).
        IntentSessions.register(session, isOpen: { [link] in link.isOpenForIntents }, settling: { [link] in link.isSettlingForIntents })
        #if DEBUG
        // PI2_LIVE_ACTIVITY: a Live Activity started, pushed or ended as the relay's pushes would (docs/iphone-app.md).
        Task { try? await ProjectActivityDebug.apply() }
        #endif
        _session = State(initialValue: session)
        _link = State(initialValue: link)
        _surfaces = State(initialValue: surfaces)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(session)
                .environment(link)
                .environment(surfaces)
                .safeAreaInset(edge: .bottom) {
                    if RemoteNotificationRegistration.shared.askingPermission {
                        Text("Notifications let you know when an agent on your Mac needs you.")
                            .font(.footnote)
                            .multilineTextAlignment(.center)
                            .padding()
                    }
                }
        }
    }
}
