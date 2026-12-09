import PiModels
import SwiftUI

struct LeadPage: View {
    let model: AppModel
    let project: TeamsRow
    let team: TeamRow

    // Until the board can select a lead, keep its existing Teams tab content.
    static func selected(model: AppModel, project: TeamsRow) -> LeadPage? { nil }

    var body: some View {
        TeamLifecycle.leadControls(model: model, project: project, team: team)
        TeamRemoval.controls(model: model, project: project, team: team)
        LeadPageEditing.controls(model: model, project: project, team: team)
        TeamJoin.makeProjectAgain(model: model, project: project, team: team)
        TeamRulesNotes.summary(model: model, project: project, team: team)
        TeamLoops.notices(model: model, project: project, team: team)
        TeamsReportsToYou.section(engine: model.engine, project: project, team: team)
    }
}
