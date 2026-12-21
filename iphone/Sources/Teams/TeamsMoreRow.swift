
import SwiftUI

/// The hub's More tab's row "Teams" (35.2), for a visible project while the development preview is on (T46).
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
        TeamsShown.screen(projectID, in: session, development: development) != nil
    }
}
