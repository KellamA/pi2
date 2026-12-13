#if PI2_DEVELOPMENT
import PiModels
import SwiftUI

@MainActor
struct LeadPageWithoutAsking: View {
    let model: AppModel
    let project: TeamsRow
    let team: TeamRow

    var body: some View {
        if model.engine.session.teams?.preview == true {
            let top = model.engine.project(team.projectId)?.settings?.withoutAsking ?? [:]
            VStack(alignment: .leading, spacing: 6) {
                Text("Without asking").font(.headline).accessibilityAddTraits(.isHeader)
                ForEach(TeamSwitches.lines(team: team, in: project, top: top), id: \.text) { line in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: line.text)
                        if let detail = line.detail {
                            Text(verbatim: detail).font(.callout).foregroundStyle(Theme.tx2)
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(line.spoken)
                }
            }
        }
    }
}
#endif
