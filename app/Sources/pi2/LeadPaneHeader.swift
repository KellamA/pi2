import PiModels
import SwiftUI

struct LeadPaneHeader: View {
    let model: AppModel
    let project: TeamsRow
    let team: TeamRow
    let conversation: Int

    // Until the pane knows a lead's standing, use today's header.
    static func header(model: AppModel, project: ProjectRow, conversation: Int) -> LeadPaneHeader? { nil }

    var body: some View {
        TeamLifecycle.leadControls(model: model, project: project, team: team)
    }
}
