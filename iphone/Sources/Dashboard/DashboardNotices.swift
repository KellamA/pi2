import PiModels
import SwiftUI

/// The Mac's plan notice, including the nearly-used and carrying-on stages of the same notice.
struct DashboardLimitNotice: View {
    let notice: PlanLimits.Notice
    let sample: Bool

    @Environment(\.openRoute) private var openRoute

    var body: some View {
        let title = notice.notification?.title ?? "\(notice.subject)\(notice.usedPercent.map { ": \(LimitsFormat.percent($0))% used" } ?? "")"
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: notice.currentStage == "carried_on" ? "checkmark.circle" : "hourglass")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            if let text = notice.notification?.body {
                Text(text).font(.subheadline).foregroundStyle(.secondary)
            }
            DisclosureGroup("Details") {
                VStack(alignment: .leading, spacing: 8) {
                    if notice.currentStage == "nearly" {
                        if let reset = notice.resetsAt {
                            Text("It resets \(LimitsFormat.exact(LimitsFormat.date(reset))).")
                        }
                        Text("If \(notice.name) refuses a request before then, that run waits for the reset and carries on by itself.")
                    }
                    ForEach(notice.runs, id: \.conversationId) { run in
                        Button {
                            openRoute(.conversation(run.rootConversationId))
                        } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(run.title.isEmpty ? "New conversation" : run.title)
                                Text([run.agentName, run.subChat ? "sub-chat" : nil].compactMap { $0 }.joined(separator: " · "))
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityHint("Opens the conversation")
                    }
                    if let more = notice.more, more > 0 { Text("and \(more) more") }
                    if !notice.history.isEmpty { Text(notice.history) }
                    Text(notice.currentStage == "reached" ? "Nothing needs doing. Stop on a run ends its wait." : "Nothing needs doing.")
                }
                .font(.subheadline)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 6)
            }
            DashboardNoticeButtons(notice: .limit(notice.id), subject: notice.subject, showUsage: true, sample: sample)
        }
        .buttonStyle(.borderless)
        .padding(.vertical, 3)
    }
}

/// The Mac's recovery headline and counts, with details and Dismiss. Unlike a plan notice it is not about Usage.
struct DashboardRecoveryNotice: View {
    let recovery: RecoveryReport
    let sample: Bool

    @Environment(\.openRoute) private var openRoute

    var body: some View {
        let background = recovery.background ?? []
        let setups = recovery.setups ?? []
        let details = !recovery.conversations.isEmpty || !background.isEmpty || !setups.isEmpty
        VStack(alignment: .leading, spacing: 8) {
            Label("The engine restarted after stopping unexpectedly", systemImage: "arrow.clockwise.circle.fill")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            Text(LimitsFormat.exact(LimitsFormat.date(recovery.at)))
                .font(.footnote).foregroundStyle(.secondary)
            if details {
                Text(DashboardReading.recoveryCounts(recovery)).font(.subheadline).foregroundStyle(.secondary)
                DisclosureGroup("Details") {
                    VStack(alignment: .leading, spacing: 8) {
                        if !recovery.conversations.isEmpty {
                            Text("These conversations were picked up where they stopped. A model request that was cut off is sent again; a shell command is not run again, and its agent is told.")
                            ForEach(recovery.conversations) { chat in
                                conversation(chat.title, id: chat.id)
                            }
                        }
                        if !background.isEmpty { Text("Background commands are not started again.") }
                        ForEach(background) { command in
                            leftRow(command.title, id: command.conversationId, command: command.command,
                                    outcome: command.outcome, group: command.group, background: true)
                        }
                        if !setups.isEmpty { Text("Worktree set-up commands are not run again.") }
                        ForEach(setups) { setup in
                            leftRow(setup.title, id: setup.conversationId, command: setup.command,
                                    outcome: setup.outcome, group: setup.group, background: false)
                        }
                    }
                    .font(.subheadline)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 6)
                }
            } else {
                Text("Nothing was running at the time; everything is as it was.").font(.subheadline)
            }
            DashboardNoticeButtons(notice: .recovery(recovery.at), subject: "engine restart", showUsage: false, sample: sample)
        }
        .buttonStyle(.borderless)
        .padding(.vertical, 3)
    }

    private func conversation(_ title: String, id: Int) -> some View {
        Button(title.isEmpty ? "New conversation" : title) { openRoute(.conversation(id)) }
            .accessibilityHint("Opens the conversation")
    }

    private func leftRow(_ title: String, id: Int, command: String, outcome: String, group: Int?, background: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            conversation(title, id: id)
            Text(command).font(.footnote.monospaced()).foregroundStyle(.secondary)
            Text(DashboardReading.recoveryOutcome(outcome, group: group, background: background))
        }
    }
}

private struct DashboardNoticeButtons: View {
    let notice: DashboardActions.Notice
    let subject: String
    let showUsage: Bool
    let sample: Bool

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @Environment(\.openRoute) private var openRoute
    @State private var dismissing = false
    @State private var problem: String?

    var body: some View {
        let live = DashboardActions.channel(in: session) != nil
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) { buttons(live: live) }
                .fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 6) { buttons(live: live) }
        }
        if !live { Text(DashboardActions.offline).font(.footnote).foregroundStyle(.secondary) }
        if let problem { HubProblem(text: problem) }
    }

    @ViewBuilder
    private func buttons(live: Bool) -> some View {
        if showUsage {
            Button("Show Usage") { openRoute(.usage) }
                .accessibilityHint("Opens Usage without dismissing this notice")
        }
        Button("Dismiss", action: dismiss)
            .disabled(!live || dismissing || sample)
            .accessibilityLabel("Dismiss \(subject) notice")
            .accessibilityHint(live ? "Puts this notice away on your Mac too." : DashboardActions.offline)
    }

    private func dismiss() {
        guard !sample, !dismissing, let channel = DashboardActions.channel(in: session) else { return }
        dismissing = true
        problem = nil
        Task {
            problem = await DashboardActions.dismiss(notice, in: session, on: channel,
                                                      attachedNow: ConversationMenuRequests.attachedNow(link))
            dismissing = false
        }
    }
}
