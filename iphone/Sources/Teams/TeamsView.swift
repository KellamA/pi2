
import EngineKit
import PiModels
import SwiftUI

/// The Teams screen (35.3–5, docs/iphone-app.md, "Teams"): the Orchestrator, then the leads in the wire's tree order,
/// one step in per level. Rows with a current conversation open it. The interim gate still requires the preview and
/// a live team; otherwise the screen draws nothing and goes back. New Lead's place still holds the scaffold's line.
struct TeamsView: View {
    let projectID: String

    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss

    init(projectID: String) {
        self.projectID = projectID
    }

    var body: some View {
        let project = TeamsShown.project(projectID, in: session)
        Group {
            if let project {
                let work = TeamsWorkReading.read(projectID, tree: project, engine: session.engine)
                TeamsList(
                    orchestrator: TeamsOrchestratorRow.read(projectID, tree: project, engine: session.engine, work: work),
                    rows: TeamsScreenRow.rows(project, engine: session.engine, work: work), projectID: projectID,
                    handoffs: TeamsHandOffs.Reading(project, projectID: projectID, agentName: { session.engine.agent($0)?.name })
                )
            } else {
                Color.clear
            }
        }
        .navigationTitle(TeamsPhoneWords.title)
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: project == nil, initial: true) { _, gone in
            if gone { dismiss() }
        }
    }
}

private struct TeamsList: View {
    let orchestrator: TeamsOrchestratorRow?
    let rows: [TeamsScreenRow]
    let projectID: String
    let handoffs: TeamsHandOffs.Reading?

    var body: some View {
        List {
            Section {
                if let orchestrator {
                    if let route = orchestrator.route {
                        NavigationLink(value: route) { TeamsRowLabel(row: orchestrator) }
                    } else {
                        TeamsRowLabel(row: orchestrator)
                    }
                }
                ForEach(rows) { row in
                    TeamsLeadRow(row: row, projectID: projectID)
                }
            } footer: {
                Text(TeamsPhoneWords.beingBuilt)
            }
            if let handoffs { TeamsHandOffs(reading: handoffs) }
            TeamsLeftForYou(projectID: projectID)
            TeamsReportsToYou(projectID: projectID)
            TeamsPauseAll(projectID: projectID)
            TeamsLoopNotices(projectID: projectID)
        }
        .listStyle(.insetGrouped)
    }
}

private struct TeamsLeadRow: View {
    let row: TeamsScreenRow
    let projectID: String

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @Environment(\.openRoute) private var openRoute
    @State private var stopping = false
    @State private var problem: String?

    var body: some View {
        let commands = TeamsRowCommands(row: row, projectID: projectID, session: session,
                                       attachedNow: ConversationMenuRequests.parityAttachedNow(link))
        if let route = commands.openConversation {
            let stop = commands.stopOffer
            NavigationLink(value: route) { TeamsRowLabel(row: row) }
                .contextMenu {
                    Button("Open Conversation", systemImage: "bubble.left") {
                        if commands.openConversation == route { openRoute(route) }
                    }
                    if let stop { stopButton(stop, commands: commands) }
                }
                .accessibilityActions {
                    if let stop { stopButton(stop, commands: commands) }
                }
            if let problem { HubProblem(text: problem) }
        } else {
            TeamsRowLabel(row: row)
        }
    }

    private func stopButton(_ offer: TeamsRowCommands.Stop, commands: TeamsRowCommands) -> some View {
        Button("Stop", systemImage: "stop.fill", role: .destructive) {
            guard !stopping else { return }
            stopping = true
            problem = nil
            Task {
                problem = await commands.stop(offer)
                stopping = false
            }
        }
        .disabled(stopping)
    }
}

/// A row's mark and name with its marks, then its state and its work, then today's spending (currently "—"),
/// and the needs-you count in a badge at the end.
struct TeamsRowLabel<Row: TeamsRowPresentation>: View {
    let row: Row
    /// One step in, the same at every text size: at the largest, the words need the width more.
    private static var step: CGFloat { 16 }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            AgentMark(name: row.name, color: row.color, size: 28)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    // The marks beside the name while they fit, under it at the largest text sizes.
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) { name; marks }
                        VStack(alignment: .leading, spacing: 2) {
                            name
                            HStack(spacing: 6) { marks }
                        }
                    }
                    Spacer(minLength: 4)
                    if let badge = row.badge {
                        Text("\(badge)")
                            .font(.footnote.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.black)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 1)
                            .background(.orange, in: Capsule())
                    }
                }
                Text(row.activityLine).font(.subheadline).foregroundStyle(.secondary)
                Text(row.spend).font(.subheadline).foregroundStyle(.tertiary)
            }
        }
        .padding(.leading, CGFloat(row.indent) * Self.step)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(row.spokenLine)
    }

    private var name: some View {
        Text(row.name).font(.body.weight(.semibold))
    }

    private var marks: some View {
        ForEach(row.marks, id: \.self) { mark in
            Text(mark)
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 5)
                .background(.quaternary, in: Capsule())
        }
    }
}
