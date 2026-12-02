import EngineKit
import Foundation
import PiModels

/// What the demo mode gives the two things pi² draws outside its own screens, the widgets and a project's Live Activity
/// (docs/iphone-app.md, "The demo mode", "The widgets", "The Live Activity"; #1210): with no Mac there is nothing of a
/// Mac for them, and `App/PhoneSurfaces.swift` asks here instead, so that the demo shows them with the demo's numbers
/// (docs/iphone.md 9.4: "the Live Activity and widgets with demo numbers").
///
/// The numbers are the client's, not the recording's as it was read: the demo's own engine answers its requests, so a
/// card answered in the demo leaves Needs you, and the widgets count it gone before the app writes them again.
@MainActor
enum DemoSurfaces {
    /// The widgets' snapshot of the demo: the recording's needs, agents at work, usage and plan windows, named by the Mac
    /// the demo stands in for, and dated now. Nil until the recording's library has come, as for the Mac's own.
    static func widgets(_ engine: EngineSession<MessageField>, macName: String?) -> WidgetsSnapshot? {
        guard engine.hasLoadedLibrary else { return nil }
        return WidgetsSnapshot(
            needs: engine.needs, activity: engine.activity, projects: engine.projects, agents: engine.allAgents,
            usage: engine.usage, limits: engine.extras["limits"], heardAt: Date(), macName: macName ?? DemoTransport.macName
        )
    }

    /// When the demo's numbers were counted: always now, since the demo's state is the demo's own and nothing of the Mac's
    /// is being waited for. `ProjectActivityFollowing` counts a project's activity from it as it counts the Mac's
    /// (`numbers(of:finished:)`): given no time, it answers nil, and a project's Live Activity in the demo shows nothing.
    static var numbersAt: Date { Date() }
}
