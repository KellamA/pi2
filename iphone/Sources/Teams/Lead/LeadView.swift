import SwiftUI

/// A lead's page (36).
struct LeadView: View {
    let teamID: String
    let projectID: String

    var body: some View {
        TeamEntryPlaceholder(screen: "Lead", issue: 1406)
        LeadPageEditing(teamID: teamID, projectID: projectID)
    }
}
