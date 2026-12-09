import EngineKit
import PiModels
import SwiftUI

/// One project's page on the Dashboard: what needs the person, who is working and what finished today (the hub's Now,
/// without its switch), then what the orchestrator last said, and a button to the project's hub.
struct DashboardPage: View {
    let project: ProjectRow
    let overview: DashboardOverview

    @Environment(AppSession.self) private var session
    @Environment(\.openRoute) private var openRoute

    var body: some View {
        ScrollViewReader { scroller in
            List {
                overview
                projectSummary
                TeamsDashboardLine(projectID: project.id)
                HubProjectSections(project: project, showsEmptyFinished: false)
                DashboardPulls(project: project)
                Section {
                    DashboardLastWords(project: project)
                        .id("words")
                } header: {
                    HubSectionHeader(title: "The orchestrator said")
                }
                Section {
                    Button {
                        openRoute(.project(project.id))
                    } label: {
                        Label("Open \(project.name)’s hub", systemImage: "rectangle.stack")
                    }
                }
            }
            .listStyle(.insetGrouped)
            #if DEBUG
            .task { await HubDebugScroll.scroll(scroller) }
            .task {
                if let section = DashboardSample.scroll {
                    await HubDebugAct.whenLive(session)
                    if !Task.isCancelled { scroller.scrollTo(section, anchor: .top) }
                }
            }
            #endif
        }
    }

    private var projectSummary: some View {
        let engine = session.engine
        let needs = engine.hubNeeds(project.id).count
        let runs = engine.hubRuns(project.id)
        let reports = engine.hubReports(project.id)
        let unread = reports.count { $0.deliveredBy == nil }
        let spending = DashboardReading.spending(UsageReading(engine), project: project)
        let wait = runs.compactMap(\.limit).map(\.until).max()
        return Section {
            Button {
                openRoute(.project(project.id, tab: .now))
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    Text("\(needs) \(needs == 1 ? "needs" : "need") you · \(runs.count) working")
                    if let wait {
                        Text("\(runs.count { $0.limit != nil }) on a limit until \(LimitsFormat.date(wait).formatted(date: .omitted, time: .shortened))")
                            .foregroundStyle(.orange)
                    }
                    Text("\(reports.count) finished today\(unread == 0 ? "" : ", \(unread) unread")")
                }
                .multilineTextAlignment(.leading)
            }
            .accessibilityHint("Opens the project’s Now tab")
            .id("project")
            if let spending {
                Button { openRoute(.projectSettings(project.id)) } label: { Label(spending, systemImage: "chart.bar") }
                    .accessibilityLabel("\(project.name): \(spending)")
                    .accessibilityHint("Opens the project’s settings and limits")
            }
        } header: {
            Text(project.name)
        }
    }
}

/// The orchestrator's last words, as the Mac's strip under a Dashboard column shows them, with how long ago; or that it
/// is answering now.
struct DashboardLastWords: View {
    let project: ProjectRow

    @Environment(AppSession.self) private var session

    var body: some View {
        let busy = session.engine.hubOrchestratorBusy(project)
        VStack(alignment: .leading, spacing: 6) {
            if let words = project.lastWords {
                Text(words.text)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .padding(.leading, 10)
                    .overlay(alignment: .leading) {
                        Rectangle().fill(.tint).frame(width: 2)
                    }
                    .textSelection(.enabled)
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    Text(Date(timeIntervalSince1970: words.at / 1000), format: .relative(presentation: .named))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            } else {
                HubQuietLine(text: busy ? "The orchestrator is answering." : "The orchestrator has not answered yet.")
            }
            if busy, project.lastWords != nil {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("Answering now")
                }
                .font(.footnote)
                .foregroundStyle(.tint)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
