
import EngineKit
import PiModels
import SwiftUI

/// The Teams screen (35.3, the scaffold; docs/iphone-app.md, "Teams"): a row per lead in the wire's tree order, one step
/// in per level, each opening its lead's current conversation. Drawn only while the preview is on and the project has a
/// live team; otherwise it draws nothing and goes back, as the Mac's board leaves its Teams tab. Not yet: the
/// Orchestrator's row, a row's menu and New Lead, whose place holds the scaffold's line.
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
                TeamsList(
                    rows: TeamsScreenRow.rows(project, engine: session.engine), projectID: projectID,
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

/// The rows and the line under them, apart from the session so that a test or a picture can draw them from a fixture.
struct TeamsList: View {
    let rows: [TeamsScreenRow]
    var projectID: String? = nil
    var handoffs: TeamsHandOffs.Reading? = nil

    var body: some View {
        List {
            Section {
                ForEach(rows) { row in
                    if let conversation = row.conversation {
                        NavigationLink(value: Route.conversation(conversation)) { TeamsRowLabel(row: row) }
                    } else {
                        TeamsRowLabel(row: row)
                    }
                }
            } footer: {
                Text(TeamsPhoneWords.beingBuilt)
            }
            if let handoffs { TeamsHandOffs(reading: handoffs) }
            if let projectID {
                TeamsLeftForYou(projectID: projectID)
                TeamsReportsToYou(projectID: projectID)
                TeamsPauseAll(projectID: projectID)
                TeamsLoopNotices(projectID: projectID)
            }
        }
        .listStyle(.insetGrouped)
    }
}

/// A lead's row: its mark and name with its marks, then its state, then today's spending ("—" until `spend` is sent),
/// and the needs-you count in a badge at the end.
struct TeamsRowLabel: View {
    let row: TeamsScreenRow
    /// One step in, the same at every text size: at the largest, the words need the width more.
    private static let step: CGFloat = 16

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
                Text(row.activity).font(.subheadline).foregroundStyle(.secondary)
                Text(row.spend).font(.subheadline).foregroundStyle(.tertiary)
            }
        }
        .padding(.leading, CGFloat(row.indent) * Self.step)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(row.spoken)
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
