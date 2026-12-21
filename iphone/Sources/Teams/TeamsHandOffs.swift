import PiModels
import SwiftUI

/// 35.5 / 28.7: read the bounded event already shown by Teams. A lead's report is not a listing of the work.
struct TeamsHandOffs: View {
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

    struct Reading {
        let rows: [Row]
        let more: String?

        init?(_ project: TeamsRow, projectID: String, now: Date = .now, agentName: (String) -> String?) {
            guard let part = project.handoffs else { return nil }
            var names = [projectID: TeamWords.orchestrator]
            // Like the Mac board, resolve names only from this project's leads and its synthetic top row.
            for team in project.activeTeams where team.projectId == projectID && team.id != projectID {
                names[team.id] = TeamWords.name(of: team, leadName: agentName(team.lead))
            }
            rows = part.rows.sorted { $0.createdAt > $1.createdAt }.compactMap { handoff in
                guard handoff.projectId == projectID, handoff.state == "open" || handoff.state == "blocked",
                      let from = names[handoff.from], let to = names[handoff.to] else { return nil }
                return Row(handoff, from: from, to: to, now: now) { list in
                    if list.hasPrefix("gh:") { return String(list.dropFirst(3)) }
                    if list == "pi2:\(projectID)" { return "Project list" }
                    if list.hasPrefix("pi2:"), let owner = names[String(list.dropFirst(4))] { return owner }
                    return list
                }
            }
            // This counts omissions from the bounded wire part, not rows filtered out by this screen.
            more = part.omitted > 0 ? "and \(part.omitted) more" : nil
            if rows.isEmpty && more == nil { return nil }
        }
    }

    struct Row: Identifiable {
        let id, heading, title, from: String
        let opened: Date
        let blocked: Bool
        let report, earlier: String?
        let evidence: [String]

        init(_ handoff: HandoffRow, from: String, to: String, now: Date, listName: (String) -> String) {
            id = handoff.id
            heading = "\(id) · \(from) → \(to)"
            // The shared decoder accepts only an agent-attributed title. Never substitute text from the thread.
            title = handoff.title
            self.from = from
            opened = Self.date(handoff.createdAt)
            blocked = handoff.state == "blocked"
            let count = handoff.earlierMessages
            earlier = count == 1 ? "1 earlier message" : count > 1 ? "\(count) earlier messages" : nil
            if let last = handoff.messages.last(where: { $0.kind == "report" }) {
                report = last.outcome.map { "\(to) reports \($0) at \(Self.time(last.at))" }
            } else {
                // With an incomplete thread, do not claim a report was never made.
                report = count == 0 ? "no report yet" : nil
            }
            evidence = handoff.evidence?.map { Self.observation($0, now: now, list: listName($0.ref.list)) } ?? []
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

        private static func date(_ milliseconds: Double) -> Date {
            Date(timeIntervalSince1970: milliseconds / 1000)
        }

        private static func time(_ milliseconds: Double) -> String {
            date(milliseconds).formatted(.dateTime.hour().minute())
        }
    }
}
