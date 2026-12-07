import EngineKit
import PiModels
import SwiftUI

/// Scrolls with the project page, so the totals and notices never crowd out its contents at large text sizes.
struct DashboardOverview: View {
    let pages: [ProjectRow]
    let askToStop: () -> Void
    let stopping: Bool
    let problem: String?

    @Environment(AppSession.self) private var session
    @Environment(\.openRoute) private var openRoute

    var body: some View {
        let engine = session.engine
        let projects = Set(pages.map(\.id))
        let first = engine.needs.first { $0.projectId.map(projects.contains) == true }
        let needs = DashboardReading.needsCount(projects, needProjects: engine.needs.map(\.projectId))
        let working = DashboardReading.stoppingIDs(engine.activity, in: projects).count
        let usage = UsageReading(engine)
        #if DEBUG
        let sample = DashboardSample.enabled && session.connection == .demo
        let sampleLimits = sample ? DashboardSample.limits : nil
        let recovery = (sample ? DashboardSample.recovery : nil) ?? engine.recovery
        #else
        let sample = false
        let sampleLimits: PlanLimits? = nil
        let recovery = engine.recovery
        #endif
        let notices = (sampleLimits ?? PlanLimits(engine.extras["limits"]))?.notices ?? []
        let live = DashboardActions.channel(in: session) != nil
        Section("Across the Dashboard") {
            VStack(alignment: .leading, spacing: 10) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) { activity(needs: needs, working: working, first: first) }
                        .fixedSize(horizontal: true, vertical: false)
                    VStack(alignment: .leading, spacing: 8) { activity(needs: needs, working: working, first: first) }
                }
                if let spend = DashboardReading.spending(usage) {
                    Button { openRoute(.usage) } label: { Label(spend, systemImage: "chart.bar") }
                        .accessibilityLabel("\(spend), across your Mac")
                        .accessibilityHint("Opens Usage")
                }
                DashboardPlanWindows(providers: sampleLimits?.providers ?? usage.providers, notices: notices, runs: engine.activity)
                if sample {
                    Text("Sample plan windows and notices, not from your Mac.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            .buttonStyle(.borderless)
            if working > 0 || stopping || !live {
                Button("Stop All", systemImage: "stop.fill", role: .destructive, action: askToStop)
                    .disabled(!live || stopping || working == 0)
                    .accessibilityHint(live ? "Asks before stopping runs in the projects shown here." : DashboardActions.offline)
                if !live { Text(DashboardActions.offline).font(.footnote).foregroundStyle(.secondary) }
            }
            if let problem { HubProblem(text: problem) }
        }
        if recovery != nil || !notices.isEmpty {
            Section("Notices") {
                if let recovery {
                    DashboardRecoveryNotice(recovery: recovery, sample: sample).id(recovery.at)
                        .id("restart")
                }
                ForEach(notices) { notice in
                    DashboardLimitNotice(notice: notice, sample: sample)
                        .id(notice.id == notices.first?.id ? "plan-limit" : "limit-\(notice.id)")
                }
            }
        }
    }

    @ViewBuilder
    private func activity(needs: Int, working: Int, first: NeedItem?) -> some View {
        let title = needs == 1 ? "1 needs you" : "\(needs) need you"
        if let first {
            Button { openRoute(.needs(project: first.projectId, need: first.id)) } label: {
                Label(title, systemImage: "bell")
            }
            .accessibilityHint("Opens the first thing that needs you")
        } else {
            Label(title, systemImage: "bell").foregroundStyle(.secondary)
        }
        Label("\(working) working", systemImage: "bolt").foregroundStyle(.secondary)
    }
}

private struct DashboardPlanWindows: View {
    let providers: [PlanLimits.Provider]
    let notices: [PlanLimits.Notice]
    let runs: [ActivityRun]

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            let plans = DashboardReading.plans(providers, notices: notices, runs: runs, now: context.date)
            if !plans.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Plan windows").font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
                    ForEach(plans) { plan in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(plan.title).font(.subheadline.weight(.medium))
                            if let refusal = plan.refusal {
                                Label(refusal, systemImage: "exclamationmark.triangle")
                                    .foregroundStyle(.orange)
                            }
                            ForEach(Array(plan.windows.enumerated()), id: \.offset) { _, window in
                                Text("\(window.label): \(window.percentText)\(window.resetText.isEmpty ? "" : " · \(window.resetText)")")
                                    .foregroundStyle(window.level == .normal ? Color.secondary : Color.orange)
                                    .accessibilityLabel(window.spoken)
                            }
                        }
                        .font(.subheadline)
                    }
                }
                .padding(.vertical, 3)
            }
        }
    }
}
