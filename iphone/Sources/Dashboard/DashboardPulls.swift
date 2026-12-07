import PiModels
import SwiftUI

/// Like the Mac's To merge section: up to five open pull requests and a way to open the rest on Work.
struct DashboardPulls: View {
    let project: ProjectRow

    @Environment(AppSession.self) private var session
    @Environment(\.openRoute) private var openRoute

    var body: some View {
        if project.repository != nil {
            let listing = session.engine.workListing(project)
            let pulls = DashboardReading.pulls(listing)
            if !pulls.isEmpty || listing.troubled {
                Section {
                    if let trouble = listing.troubleWords() {
                        Label(trouble, systemImage: "exclamationmark.triangle")
                            .font(.subheadline).foregroundStyle(.secondary)
                    }
                    ForEach(pulls.prefix(5)) { pull in
                        Button {
                            openRoute(.pullRequest(project: project.id, number: pull.number))
                        } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Text("#\(pull.number)  \(pull.title)").font(.body.weight(.medium))
                                Text(status(pull)).font(.footnote).foregroundStyle(.secondary)
                            }
                            .multilineTextAlignment(.leading)
                        }
                        .accessibilityLabel("Pull request \(pull.number), \(pull.title), \(status(pull))")
                        .accessibilityHint("Opens this pull request")
                        .id(pull.number == pulls.first?.number ? "to-merge" : "pull-\(pull.number)")
                    }
                    if pulls.count > 5 {
                        Button("\(pulls.count - 5) more on the Work tab") {
                            openRoute(.project(project.id, tab: .work))
                        }
                        .accessibilityHint("Opens the project’s Work tab")
                    }
                } header: {
                    HubSectionHeader(title: "To merge", count: pulls.count)
                } footer: {
                    if let readAt = listing.readAt {
                        TimelineView(.periodic(from: .now, by: 30)) { context in
                            Text("Read \(WorkTime.ago(readAt, now: context.date))")
                        }
                    }
                }
            }
        }
    }

    private func status(_ pull: GitHubPull) -> String {
        let review = pull.newestFinding.map { "\($0.agentName) \(GitHubPull.verdictWords($0.verdict))" } ?? "not reviewed"
        let marks = (pull.draft ? ["draft"] : []) + [pull.checksWords, review]
        return marks.joined(separator: " · ")
    }
}
