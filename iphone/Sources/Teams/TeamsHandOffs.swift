import PiModels
import SwiftUI

/// 35.5 / 28.7: draw the bounded event already shown by Teams. A lead's report is not a listing of the work.
struct TeamsHandOffs: View {
    typealias Reading = TeamHandoffReading
    let reading: Reading

    var body: some View {
        Section("Hand-offs open") {
            ForEach(reading.rows) { row in
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: row.heading).font(.headline)
                    if !row.title.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("in \(row.from)'s words").font(.caption).foregroundStyle(.secondary)
                            Text(verbatim: "“\(row.title)”").italic()
                        }
                        .accessibilityElement(children: .combine)
                    }
                    Text("open \(Text(row.opened, style: .relative))").foregroundStyle(.secondary)
                    if row.blocked { Text("blocked").foregroundStyle(.secondary) }
                    if let report = row.report { Text(verbatim: report) }
                    if let earlier = row.earlier { Text(verbatim: earlier).foregroundStyle(.secondary) }
                    ForEach(row.evidence.indices, id: \.self) { index in
                        Text(verbatim: row.evidence[index]).foregroundStyle(.secondary)
                    }
                }
            }
            if let more = reading.more { Text(verbatim: more).foregroundStyle(.secondary) }
        }
    }
}

extension TeamHandoffReading {
    init?(_ project: TeamsRow, projectID: String, now: Date = .now, agentName: (String) -> String?) {
        guard let part = project.handoffs else { return nil }
        var names: [String: String] = [:]
        // Name only the visible leads of this project; the shared reading supplies its synthetic top.
        for team in project.activeTeams where team.projectId == projectID && team.id != projectID {
            names[team.id] = TeamWords.name(of: team, leadName: agentName(team.lead))
        }
        self.init(part, projectID: projectID, projectNames: names, now: now)
    }
}
