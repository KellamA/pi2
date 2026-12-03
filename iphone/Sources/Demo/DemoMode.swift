
import Foundation
import Observation

/// Going into the demo mode and out of it (docs/iphone.md 9.4). Starting it connects the session to a `DemoTransport` on
/// the recording, with the connection bar saying **Demo**; leaving it lets the transport go with everything it changed,
/// takes away the demo's notifications, and goes back to the first screen. The demo writes nothing to disk, so there is
/// nothing else to delete.
@MainActor
@Observable
final class DemoMode {
    static let shared = DemoMode()

    /// The demo's transport while the demo is on.
    private(set) var transport: DemoTransport?
    /// The session the demo is on, for a notification button's answer (`PushActions`): the demo's own engine, whose
    /// script answers what a card's buttons send.
    private(set) weak var session: AppSession?
    /// A screen a notification's button asked for, which the Demo bar opens and clears.
    var asked: Route?

    /// Starts the demo on `session`: `Launch.start(session, demo: true)` and Try it without a Mac.
    static func start(_ session: AppSession) {
        guard let transport = DemoTransport.recorded() else {
            session.note("The demo's recording (demo-session.jsonl) is not in this build's bundle.")
            session.connection = .notPaired
            return
        }
        shared.transport?.close()
        shared.transport = transport
        shared.session = session
        session.macName = DemoTransport.macName
        DemoNotifications.shared.install()
        transport.world.showAnswerNotice = { [weak transport] notice in
            Task {
                await DemoNotifications.shared.showAnswer(notice) {
                    guard let transport else { return false }
                    return shared.transport === transport
                }
            }
        }
        session.start(transport, as: .demo)
        #if DEBUG
        showNotificationsAtLaunch(session)
        answerPresentationAtLaunch(session, transport: transport)
        #endif
    }

    #if DEBUG
    /// A simulator cannot dismiss the answer sheet with a tap. With the conversation itself as `PI2_SHOW`, send
    /// its `PI2_NEEDS_PRESS` answer through Needs you without opening the sheet, so the answered card can be pictured.
    private static func answerPresentationAtLaunch(_ session: AppSession, transport: DemoTransport) {
        guard let press = NeedsSamples.press, press.hasPrefix("\(DemoPresentation.needID):"),
              let show = DebugLaunch.current?.show, show.hasPrefix("conversation:"), NeedsSamples.open == nil else { return }
        Task { @MainActor [weak transport] in
            let deadline = Date(timeIntervalSinceNow: 30)
            while let transport, shared.transport === transport, Date() < deadline {
                if let need = session.engine.needs.first(where: { $0.id == DemoPresentation.needID }) {
                    guard show == "conversation:\(need.conversationId)", !NeedsSamples.pressed,
                          let reply = NeedsSamples.reply(press, to: need, held: false) else { return }
                    NeedsSamples.pressed = true
                    if let problem = await NeedAnswering.send(reply, to: need.id, through: session.engine) { session.note(problem) }
                    return
                }
                try? await Task.sleep(for: .milliseconds(50))
            }
        }
    }

    /// `PI2_DEMO_NOTIFY=1` in a debug build's environment shows the demo's notifications as it starts, as the bell does,
    /// so that they (and iOS's question before the first) can be pictured in the simulator without a tap. Not in a
    /// release build.
    private static func showNotificationsAtLaunch(_ session: AppSession) {
        guard ProcessInfo.processInfo.environment["PI2_DEMO_NOTIFY"] == "1" else { return }
        Task {
            for _ in 0..<200 where session.engine.needs.isEmpty { try? await Task.sleep(for: .milliseconds(50)) }
            let problem = await DemoNotifications.shared.showEveryKind(needs: session.engine.needs, projects: session.engine.projects)
            if let problem { session.note(problem) }
        }
    }
    #endif

    /// Leaves the demo: forgets what it showed and changed, and goes back to the first screen.
    static func leave(_ session: AppSession) {
        shared.transport?.close()
        shared.transport = nil
        shared.session = nil
        shared.asked = nil
        session.engine.forgetConversations()
        session.macName = nil
        session.connection = .notPaired
        Task { await DemoNotifications.shared.clear() }
    }
}
