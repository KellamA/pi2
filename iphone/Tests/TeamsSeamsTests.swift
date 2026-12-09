import EngineKit
import Foundation
import PiModels
import SwiftUI
import Testing
@testable import pi2

@MainActor
struct TeamsSeamsTests {
    #if DEBUG
    @Test func launchRoutesCarryExactPayloads() throws {
        let project = try JSONDecoder().decode(ProjectRow.self, from: Data("""
            {"id":"p-one","name":"Demo project","orchestratorId":"a-one"}
            """.utf8))
        let idWins = try JSONDecoder().decode(ProjectRow.self, from: Data("""
            {"id":"Demo project","name":"Other project","orchestratorId":"a-two"}
            """.utf8))
        let cases: [(String, Route)] = [
            ("teams:Demo project", .teams(project: "p-one")),
            ("teams:p-one", .teams(project: "p-one")),
            ("lead:Demo project#t-one", .lead(team: "t-one", project: "p-one")),
            ("team-edit:Demo project", .teamEdit(project: "p-one", team: nil, start: .make(.blank))),
            ("team-edit:p-one#blank", .teamEdit(project: "p-one", team: nil, start: .make(.blank))),
            ("team-edit:p-one#watcher", .teamEdit(project: "p-one", team: nil, start: .make(.watcher))),
            ("team-edit:p-one#lead", .teamEdit(project: "p-one", team: nil, start: .make(.lead))),
            ("wake-up-edit:t-one", .wakeUpEdit(team: "t-one", wakeUp: nil)),
            ("wake-up-edit:t-one#w-one", .wakeUpEdit(team: "t-one", wakeUp: "w-one")),
        ]
        for (value, route) in cases {
            #expect(DebugLaunch.route(value, projects: [project]) == route, "\(value)")
        }
        #expect(DebugLaunch.route("teams:Demo project", projects: [project, idWins]) == .teams(project: idWins.id))
        for rejected in [
            "teams", "teams:", "teams:unknown", ":teams:p-one",
            "lead", "lead:", "lead:p-one", "lead:p-one#", "lead:#t-one", "lead:unknown#t-one", "lead:p-one#t-one#extra",
            "team-edit", "team-edit:", "team-edit:#lead", "team-edit:unknown#lead", "team-edit:p-one#", "team-edit:p-one#new",
            "wake-up-edit", "wake-up-edit:", "wake-up-edit:#w-one", "wake-up-edit:t-one#", "wake-up-edit:t-one#w-one#extra",
            "lead:p-one# ", "wake-up-edit: ", "wake-up-edit:t-one# ",
        ] {
            #expect(DebugLaunch.route(rejected, projects: [project]) == nil, "\(rejected)")
        }
        for waiting in ["teams:p-one", "lead:p-one#t-one", "team-edit:p-one"] {
            #expect(DebugLaunch.route(waiting, projects: []) == nil, "\(waiting)")
        }
        #expect(DebugLaunch.route("wake-up-edit:t-one#w-one", projects: []) == .wakeUpEdit(team: "t-one", wakeUp: "w-one"))
    }
    #endif

    @Test func entryPlaceholdersOnlyDrawWithPreview() async throws {
        let session = AppSession()
        let wire = SeamsTransport()
        session.start(wire, as: .connected(.home))
        try #require(session.engine.status == .connected)
        let before = wire.sent
        let entries: [(Route, String, Int)] = [
            (.lead(team: "untrusted", project: "untrusted"), "Lead", 1406),
            (.teamEdit(project: "untrusted", team: "untrusted", start: .proposal("need-one")), "Team Editor", 1407),
            (.wakeUpEdit(team: "untrusted", wakeUp: "untrusted"), "Wake-up Editor", 1407),
        ]
        for (route, _, _) in entries {
            #expect(pixels(RouteView(route, placement: .inline), in: session) == pixels(EmptyView(), in: session))
        }
        for preview in [false, true, false] {
            wire.emit("""
                {"event":"teams","preview":\(preview),"projects":{}}
                """)
            let deadline = ContinuousClock.now + .seconds(10)
            while session.engine.teams?.preview != preview, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            try #require(session.engine.teams?.preview == preview)
            for (route, title, issue) in entries {
                let actual = pixels(RouteView(route, placement: .inline), in: session)
                if preview {
                    let expected = try #require(pixels(FeaturePlaceholder(screen: title, issue: issue), in: session))
                    #expect(actual == expected, "\(route) draws only the fixed placeholder")
                    var appeared = false
                    let screen = RouteView(route).onAppear { appeared = true }
                    #expect(try await DemoTests().draws(screen, session: session, waitingFor: { appeared }))
                } else {
                    #expect(actual == pixels(EmptyView(), in: session), "\(route) draws nothing")
                }
            }
            #expect(pixels(TeamEntryPlaceholder(screen: "Lead", issue: 1406, development: false), in: session)
                    == pixels(EmptyView(), in: session))
        }
        #expect(wire.sent == before)
    }

    @Test func guestsHaveNoViewsOrReadings() throws {
        let session = AppSession()
        let need = try JSONDecoder().decode(NeedItem.self, from: Data("""
            {"id":"n","projectId":"p","kind":"question","conversationId":1,"rootConversationId":1,"title":"t","rootTitle":"t",
             "agentId":null,"agentName":"Agent","blocking":true,"createdAt":0}
            """.utf8))
        func empty<V: View>(_ guest: V, source: SourceLocation = #_sourceLocation) {
            #expect(type(of: guest.body) == EmptyView.self, sourceLocation: source)
        }
        empty(TeamsNow(projectID: "p"))
        empty(LeadConversationHeader(conversationID: 1))
        empty(LeadPageEditing(teamID: "t", projectID: "p"))
        empty(MakeLeadButton(agentID: "a", projectID: "p"))
        empty(ProjectTeamsSettings(projectID: "p"))
        empty(TeamsLeftForYou(projectID: "p"))
        empty(TeamsReportsToYou(projectID: "p"))
        empty(TeamCards(need: need, item: nil, opened: false))
        empty(TeamsWorkLists(projectID: "p"))
        empty(TeamsBranches(projectID: "p"))
        empty(TeamsPauseAll(projectID: "p"))
        empty(TeamsLoopNotices(projectID: "p"))
        empty(TeamReleases(projectID: "p", itemID: nil))
        empty(TeamRulesNotes(projectID: "p", collection: .rules))
        empty(TeamRulesNotes(projectID: "p", collection: .notes))
        empty(TeamsDashboardLine(projectID: "p"))
        empty(TeamsUsage(engine: session.engine))
        let teams = try JSONDecoder().decode(TeamsEvent.self, from: Data(#"{"preview":true,"projects":{}}"#.utf8))
        #expect(TeamsSearchEntries.matching("team", projects: [], teams: teams).isEmpty)
        #expect(LeadSearchEntries.matching("lead", projects: [], teams: teams, agents: []).isEmpty)
        let reading = ConversationMenuReading(conversationID: 1, live: true)
        #expect(LeadConversationActions.override(reading, in: session) == nil)
        let archive = ArchiveListing(archivedProjects: [], deletedProjects: [], conversations: [], autoArchiveDays: nil)
        #expect(LeadArchive.override(archive, archived: [], projects: [], agents: []) == nil)
    }

    private func pixels(_ view: some View, in session: AppSession) -> Data? {
        let renderer = ImageRenderer(content: view.environment(session).environment(\.placement, .inline))
        renderer.proposedSize = ProposedViewSize(width: 320, height: nil)
        return renderer.uiImage?.pngData()
    }
}

@MainActor
private final class SeamsTransport: EngineTransport {
    private var handler: (@MainActor @Sendable (EngineTransportEvent) -> Void)?
    private(set) var sent: [Data] = []

    func start(_ handler: @escaping @MainActor @Sendable (EngineTransportEvent) -> Void) {
        self.handler = handler
        handler(.ready)
    }
    func send(_ data: Data) { sent.append(data) }
    func cancel() { handler = nil }
    func emit(_ line: String) { handler?(.received(Data((line + "\n").utf8))) }
}
