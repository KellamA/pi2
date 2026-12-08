
import SwiftUI

/// The hub's More tab's row "Teams" (35.2), opening the Teams screen: only while the preview is on and the project has a
/// live team, as the Mac's board shows its Teams tab in the scaffold (`TeamsEvent.visibleProject`).
struct TeamsMoreRow: View {
    let projectID: String

    @Environment(AppSession.self) private var session

    var body: some View {
        if Self.shows(projectID, in: session) {
            NavigationLink(value: Route.teams(project: projectID)) {
                Label {
                    Text(TeamsPhoneWords.title)
                } icon: {
                    Image(systemName: "person.3").foregroundStyle(Color.pi2Accent)
                }
            }
        }
    }

    @MainActor
    static func shows(_ projectID: String, in session: AppSession, development: Bool = TeamsShown.development) -> Bool {
        TeamsShown.project(projectID, in: session, development: development) != nil
    }
}
