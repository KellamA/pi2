import PiModels
import SwiftUI

#if PI2_DEVELOPMENT
@MainActor
struct LeadPageOutside: View {
    enum Section { case outside, today }

    let model: AppModel
    let project: TeamsRow
    let team: TeamRow
    let section: Section
    @State private var pictureCounts: [String: LeadWakeCounts]?

    init(model: AppModel, project: TeamsRow, team: TeamRow, section: Section) {
        self.model = model
        self.project = project
        self.team = team
        self.section = section
    }

    var body: some View {
        if model.engine.session.teams?.preview == true {
            TimelineView(.everyMinute) { context in
                let calendar = Calendar.current
                if let day = calendar.dateInterval(of: .day, for: context.date) {
                    Group {
                        switch section {
                        case .outside:
                            if let outside = LeadPageToday.outside(team: team, project: project) {
                                outsideSection(outside, day: day)
                            }
                        case .today:
                            todaySection(day: day, localDay: context.date.formatted(Date.ISO8601FormatStyle(timeZone: calendar.timeZone)
                                .year().month().day().dateSeparator(.dash)))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .onAppear {
                // The existing Teams picture fixture does not replay the separate wakes event.
                guard case .today = section, Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-1399-") == true,
                      let data = try? Data(contentsOf: model.engine.dataFolder.appendingPathComponent("lead-page-p5-wakes.json"))
                else { return }
                pictureCounts = (try? JSONDecoder().decode(WakesEvent.self, from: data))?.leadCounts
            }
        }
    }

    private func outsideSection(_ outside: LeadPageToday.Outside, day: DateInterval) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            heading("Text from outside")
            Text("\(outside.name) is a watcher: it reads text written by people outside the project. pi² decides this from its settings. It stops being one only when its sources are gone and its conversation starts fresh:")
            ForEach(outside.reasons.indices, id: \.self) { i in
                let reason = outside.reasons[i]
                HStack(alignment: .firstTextBaseline) {
                    Text(verbatim: reason).italic().fixedSize(horizontal: false, vertical: true)
                    Tag(TeamWords.outsideText, .neutral)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(outside.spokenReason(reason))
            }
            heading("So it cannot")
            Text("run commands, read or change files, use the web or the browser, hand work to other agents, keep notes, or put anything on the list itself.")
            heading("It can only")
            if let owner = outside.listOwner {
                Text("use the reading tools you allowed (\(outside.tools)), list and show \(owner)'s work list, propose new items, report to you, and ask you.")
            } else {
                Text("use the reading tools you allowed (\(outside.tools)), list and show its work list (owner unavailable), propose new items, report to you, and ask you.")
            }
            heading("Where its words go")
            if let above = outside.above {
                Text("\(above) is told only that it proposed, reported or asked. Each proposal is looked over by you or by a separate turn of \(above) that can only file it, edit and file it, drop it or leave it for you. What is filed is labelled from \(outside.name), and the agents it is given to read it, as anyone's issue is read.")
            } else {
                Text("The team above is not available.")
            }
            ForEach(outside.lookOver, id: \.self) { Text(verbatim: $0) }
            if let line = LeadPageToday.lookOverLine(project: project, team: team, day: day) { Text(verbatim: line) }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func todaySection(day: DateInterval, localDay: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            heading("Today")
            if let spending = LeadPageToday.spending(project: project, team: team, localDay: localDay) {
                if let lead = spending.lead { Text("Lead’s own: \(lead.costText)") }
                if let total = spending.team { Text("Team total: \(total.costText)") }
                ForEach(spending.agents.keys.sorted(), id: \.self) { id in
                    if let amount = spending.agents[id] {
                        if let name = model.engine.agent(id)?.name {
                            Text("\(Text(verbatim: name).italic()) \(amount.costText)")
                                .accessibilityLabel("in \(name)'s words, \(name) \(amount.costText)")
                        } else {
                            Text("\(id) (agent name unavailable) \(amount.costText)")
                        }
                    }
                }
                if spending.lead == nil || spending.team == nil { Text("Some spending is not available.") }
            } else {
                Text("Spending is not available.")
            }
            ForEach(LeadPageToday.proposalLines(project: project, team: team, day: day), id: \.self) { Text(verbatim: $0) }
            if let line = LeadPageToday.wakeLine(team: team, counts: pictureCounts ?? model.engine.session.leadWakeCounts) {
                Text(verbatim: line)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func heading(_ words: String) -> some View {
        Text(verbatim: words).font(.headline).accessibilityAddTraits(.isHeader)
    }
}
#endif
