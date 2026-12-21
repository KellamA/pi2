import PiModels
import SwiftUI

/// The board reads the same ordered rows as the sidebar. List and folder are effective now, not the lead's own choices.
struct TeamsTab: View {
    let model: AppModel
    let project: TeamsRow
    private var engine: EngineClient { model.engine }

    var body: some View {
        if let page = LeadPage.selected(model: model, project: project) { page } else { board }
    }

    private var board: some View {
        let rows = engine.teamOverviews(project)
        return ScrollView {
            #if PI2_DEVELOPMENT
            if let notice = LeadPage.removalNotice(model: model, projectID: model.shownProject ?? "") {
                Text(verbatim: notice).frame(maxWidth: .infinity, alignment: .leading).padding(12)
            }
            #endif
            Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 6) {
                GridRow {
                    Text("Lead").sectionLabel().frame(maxWidth: .infinity, alignment: .leading)
                    Text("Agents").sectionLabel()
                    Text("Working").sectionLabel()
                    Text("Needs you").sectionLabel()
                }
                .multilineTextAlignment(.trailing)
                .gridCellAnchor(.trailing)
                .accessibilityHidden(true)
                ForEach(rows) { row in
                    TeamBoardRow(model: model, row: row, color: engine.agent(row.team.lead)?.color,
                                 list: listName(row, in: rows), folder: row.team.folderNow.map(engine.folderName) ?? "No folder")
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            if let projectID = model.shownProject, let handoffs = project.handoffs {
                TeamsHandOffs(handoffs, projectID: projectID, leads: rows)
            }
            TeamLifecycle.allControls(model: model, project: project)
            TeamLoops.notices(model: model, project: project)
            LookOverViews.section(model: model, project: project)
            TeamsReportsToYou.section(engine: engine, project: project)
        }
        .background(Theme.window)
    }

    private func listName(_ row: TeamOverview, in rows: [TeamOverview]) -> String {
        let list = row.team.listNow
        if list.hasPrefix("gh:") { return String(list.dropFirst(3)) }
        if list == "pi2:\(row.team.projectId)" { return "Project list" }
        if list == "pi2:\(row.id)" { return "Kept by pi²" }
        if let owner = rows.first(where: { "pi2:\($0.id)" == list }) { return "\(owner.name) · kept by pi²" }
        return list
    }
}

/// The bounded reading already on the board. A lead's report is not a listing of the work.
private struct TeamsHandOffs: View {
    private let rows: [Row]
    private let omitted: Int

    init(_ part: TeamEventRows<HandoffRow>, projectID: String, leads: [TeamOverview], now: Date = .now) {
        var names = [projectID: TeamWords.orchestrator]
        for lead in leads where lead.team.projectId == projectID { names[lead.id] = lead.name }
        func listName(_ list: String) -> String {
            if list.hasPrefix("gh:") { return String(list.dropFirst(3)) }
            if list == "pi2:\(projectID)" { return "Project list" }
            if list.hasPrefix("pi2:"), let owner = names[String(list.dropFirst(4))] { return owner }
            return list
        }
        rows = part.rows.sorted { $0.createdAt > $1.createdAt }.compactMap { handoff in
            guard handoff.projectId == projectID, handoff.state == "open" || handoff.state == "blocked",
                  let from = names[handoff.from], let to = names[handoff.to] else { return nil }
            let evidence = handoff.evidence?.map { Self.observation($0, now: now, list: listName($0.ref.list)) } ?? []
            return Row(handoff: handoff, from: from, to: to, evidence: evidence)
        }
        // The bounded part includes recent closures, so this is not an open hand-off count.
        omitted = part.omitted
    }

    var body: some View {
        if !rows.isEmpty || omitted > 0 {
            VStack(alignment: .leading, spacing: 10) {
                Text("Hand-offs open").font(.headline).accessibilityAddTraits(.isHeader)
                ForEach(rows) { row in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: row.heading).fontWeight(.semibold)
                        if !row.handoff.title.isEmpty {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("in \(row.from)'s words").font(.caption).foregroundStyle(Theme.tx2)
                                Text(verbatim: "“\(row.handoff.title)”").italic()
                            }
                            .accessibilityElement(children: .combine)
                        }
                        Text("open \(Text(Self.date(row.handoff.createdAt), style: .relative))").foregroundStyle(Theme.tx2)
                        if row.handoff.state == "blocked" { Text("blocked").foregroundStyle(Theme.warn) }
                        if let report = row.report { Text(verbatim: report) }
                        let earlier = row.handoff.earlierMessages
                        if earlier == 1 { Text("1 earlier message").foregroundStyle(Theme.tx2) }
                        if earlier > 1 { Text("\(earlier) earlier messages").foregroundStyle(Theme.tx2) }
                        ForEach(row.evidence.indices, id: \.self) { index in
                            Text(verbatim: row.evidence[index]).foregroundStyle(Theme.tx2)
                        }
                    }
                }
                if omitted > 0 { Text("and \(omitted) more").foregroundStyle(Theme.tx2) }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
        }
    }

    private struct Row: Identifiable {
        let handoff: HandoffRow
        let from, to: String
        let evidence: [String]
        var id: String { handoff.id }
        var heading: String { "\(id) · \(from) → \(to)" }

        var report: String? {
            if let last = handoff.messages.last(where: { $0.kind == "report" }) {
                return last.outcome.map { "\(to) reports \($0) at \(TeamsHandOffs.time(last.at))" }
            }
            // With an incomplete thread, absence of a report in this window proves nothing about the rest.
            return handoff.earlierMessages == 0 ? "no report yet" : nil
        }
    }

    private static func observation(_ seen: HandOffEvidence, now: Date, list: String) -> String {
        guard ["open", "in_progress", "waiting", "blocked", "done", "dropped"].contains(seen.state) else {
            return "pi² has no verified listing for this item."
        }
        guard let at = seen.at, now.timeIntervalSince(date(at)) <= 24 * 60 * 60 else {
            return "pi² saw this when it was last listed"
        }
        let state = seen.state.replacingOccurrences(of: "_", with: " ")
        let pulls = seen.pulls.map { pull in
            let merge = pull.merged.map { $0 ? "merged" : "not merged" } ?? "merge unknown"
            let checks = ["passed", "failed", "pending"].contains(pull.checks) ? pull.checks : "unknown"
            return "PR #\(pull.number) \(merge); checks \(checks)"
        }
        return (["pi² saw at \(time(at)): \(list) #\(seen.ref.number) \(state)"] + pulls).joined(separator: "; ")
    }

    nonisolated private static func date(_ milliseconds: Double) -> Date {
        Date(timeIntervalSince1970: milliseconds / 1000)
    }

    nonisolated private static func time(_ milliseconds: Double) -> String {
        date(milliseconds).formatted(.dateTime.hour().minute())
    }
}

private struct TeamBoardRow: View {
    let model: AppModel
    let row: TeamOverview
    let color: String?
    let list: String
    let folder: String
    @ScaledMetric(relativeTo: .body) private var nameSize = 13.0
    @ScaledMetric(relativeTo: .caption) private var detailSize = 11.0

    var body: some View {
        let name = Text(row.name).font(.system(size: nameSize, weight: .semibold))
        #if PI2_DEVELOPMENT
        let route = LeadPageRoute(projectID: row.team.projectId, teamID: row.id)
        let openConversation = { _ = LeadPage.follow(.row, model: model, route: route) }
        #endif
        func rowArea<V: View>(_ view: V) -> some View {
            #if PI2_DEVELOPMENT
            view.contentShape(.rect).onTapGesture(perform: openConversation)
            #else
            view
            #endif
        }
        func rowDetail<V: View>(_ view: V) -> some View {
            #if PI2_DEVELOPMENT
            // The name control already speaks these details; the click targets remain separate.
            rowArea(view).accessibilityHidden(true)
            #else
            view
            #endif
        }
        return Group {
            GridRow(alignment: .top) {
                HStack(alignment: .top, spacing: 6) {
                    #if PI2_DEVELOPMENT
                    Button(action: openConversation) { ProjectMark(name: row.name, color: color, size: 16) }
                        .buttonStyle(.plain)
                        .disabled(row.team.conversation == nil)
                        .accessibilityLabel("Open Conversation")
                        .help("Open Conversation")
                    #else
                    ProjectMark(name: row.name, color: color, size: 16)
                    #endif
                    VStack(alignment: .leading, spacing: 2) {
                        #if PI2_DEVELOPMENT
                        HStack(spacing: 0) {
                            Button { LeadPage.follow(.name, model: model, route: route) } label: { name }
                                .buttonStyle(.link)
                                .help("Open \(row.name)'s Page")
                                .accessibilityValue("\(row.stateWords), \(row.agentCount) agents" + (row.leadName == row.name ? "" : ", Lead: \(row.leadName)"))
                            rowArea(Spacer(minLength: 0))
                        }
                        #else
                        name
                        #endif
                        rowDetail(VStack(alignment: .leading, spacing: 2) {
                            if row.leadName != row.name { Text(row.leadName).foregroundStyle(Theme.tx2) }
                            Text("Level \(row.team.level)").foregroundStyle(Theme.tx3)
                            if !row.markWords.isEmpty { Text(row.markWords).foregroundStyle(Theme.tx2) }
                        }.frame(maxWidth: .infinity, alignment: .leading))
                    }
                    .font(.system(size: detailSize))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .gridCellAnchor(.leading)
                rowDetail(number(row.agentCount))
                rowDetail(number(row.working, color: row.working > 0 ? Theme.acc : Theme.tx2))
                rowDetail(number(row.needs, color: row.needs > 0 ? Theme.warn : Theme.tx2))
            }
            .gridCellAnchor(.trailing)
            #if !PI2_DEVELOPMENT
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(row.name)
            .accessibilityValue("\(row.stateWords), \(row.agentCount) agents" + (row.leadName == row.name ? "" : ", Lead: \(row.leadName)"))
            #endif
            rowArea(VStack(alignment: .leading, spacing: 3) {
                detail("List", list)
                detail("Folder", folder)
                if !row.team.effective.isEmpty {
                    detail("Switches", switchWords)
                }
            }
            .font(.system(size: detailSize))
            .foregroundStyle(Theme.tx2)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading))
            .gridCellColumns(4)
            Divider().padding(.vertical, 4)
        }
    }

    private var switchWords: String {
        row.team.effective.keys.sorted().map { key in
            "\(Self.switchNames[key] ?? key): \(row.team.effective[key] == true ? "on" : "off")"
        }.joined(separator: " · ")
    }

    private static let switchNames = [
        "addRules": "Add rules", "answerQuestions": "Answer questions", "closeWork": "Close work",
        "fileWork": "File work", "makeAgents": "Make agents", "merge": "Merge", "passLimits": "Pass limits",
        "release": "Release", "startAgents": "Start agents",
    ]

    private func number(_ value: Int, color: Color = Theme.tx2) -> some View {
        Text("\(value)").monospacedDigit().foregroundStyle(color)
    }

    private func detail(_ label: String, _ value: String) -> some View {
        Text("\(label): \(value)")
    }
}
