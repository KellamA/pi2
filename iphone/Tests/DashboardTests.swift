import Foundation
import PiModels
import Testing
@testable import pi2

@MainActor
struct DashboardTests {
    @Test func stopAllCountsOnlyWatchedAgentRunsAndStopsParentsFirst() throws {
        let runs = try [
            run(3, parent: 2), run(2, parent: 1), run(1), run(4, chat: true),
            run(5, project: "hidden"), run(6, project: nil), run(7, project: "second"),
        ]
        #expect(DashboardReading.stoppingIDs(runs, in: ["p-1", "second"]) == [1, 2, 3, 7])
        #expect(DashboardReading.stoppingIDs(runs, in: []).isEmpty)
        #expect(DashboardReading.needsCount(["p-1", "second"], needProjects: [nil, "p-1", "hidden", "second"]) == 2)
    }

    @Test func actionsSendOnlyExistingDeviceRequestsAndDoNotUseAnOfflineTransport() async throws {
        let transport = HubRecordingTransport(refusal: nil)
        let session = AppSession()
        session.start(transport, as: .demo)
        let deadline = ContinuousClock.now + .seconds(30)
        while session.engine.status != .connected, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(session.engine.status == .connected)
        #expect(await DashboardActions.stop([1, 2], in: session, on: transport) == nil)
        #expect(await DashboardActions.dismiss(.limit("one-window"), in: session, on: transport) == nil)
        try transport.emit(["event": "recovery", "recovery": ["at": 5, "conversations": []]])
        try #require(session.engine.recovery?.at == 5)
        #expect(await DashboardActions.dismiss(.recovery(4), in: session, on: transport) == nil)
        #expect(await DashboardActions.dismiss(.recovery(5), in: session, on: transport) == nil)
        #expect(transport.sent.map(\.method) == ["abort", "abort", "limits.dismiss", "recovery.dismiss"])
        #expect(transport.sent.compactMap { $0.params["id"] as? Int } == [1, 2])
        #expect(transport.sent.compactMap { $0.params["id"] as? String } == ["one-window"])
        #expect(transport.sent.last?.params.isEmpty == true)
        transport.refusal = "Not permitted for this test."
        #expect(await DashboardActions.stop([3, 4], in: session, on: transport)?.contains("Not permitted for this test.") == true)
        #expect(transport.sent.suffix(2).compactMap { $0.params["id"] as? Int } == [3, 4])
        let sent = transport.sent.count
        session.connection = .outOfReach(lastSeen: nil)
        #expect(await DashboardActions.stop([1, 2], in: session, on: transport) != nil)
        #expect(await DashboardActions.dismiss(.limit("one-window"), in: session, on: transport) != nil)
        #expect(transport.sent.count == sent)
    }

    /// Stop All and a notice's Dismiss ask the connection's own word as each request is sent, not the session's copy of
    /// it, which follows a turn later (#1358, #1425).
    @Test func stopAndDismissAskTheConnectionsOwnWordAsEachRequestIsSent() async throws {
        let transport = HubRecordingTransport(refusal: nil)
        let session = AppSession()
        session.start(transport, as: .demo)
        let deadline = ContinuousClock.now + .seconds(30)
        while session.engine.status != .connected, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        try #require(session.engine.status == .connected)
        try transport.emit(["event": "recovery", "recovery": ["at": 5, "conversations": []]])
        try #require(session.engine.recovery?.at == 5)

        // The Mac has just gone: the session's copy still says it is there, and nothing may be sent.
        #expect(await DashboardActions.stop([1, 2], in: session, on: transport, attachedNow: { false })
            == "2 stops were not sent. The connection changed.")
        #expect(await DashboardActions.dismiss(.limit("one-window"), in: session, on: transport, attachedNow: { false })
            == DashboardActions.offline)
        #expect(await DashboardActions.dismiss(.recovery(5), in: session, on: transport, attachedNow: { false })
            == DashboardActions.offline)
        #expect(transport.sent.isEmpty)

        // Asked before every stop, not only the first: the one after the word changes is not sent.
        let word = AttachedForTheFirstAnswer()
        #expect(await DashboardActions.stop([1, 2], in: session, on: transport, attachedNow: { word.attached })
            == "1 stop was not sent. The connection changed.")
        #expect(transport.sent.map(\.method) == ["abort"])
        #expect(transport.sent.compactMap { $0.params["id"] as? Int } == [1])

        // A word that says the Mac is there, and no word at all (the demo, a test's stand-in), send as before.
        #expect(await DashboardActions.stop([3], in: session, on: transport, attachedNow: { true }) == nil)
        #expect(await DashboardActions.dismiss(.limit("one-window"), in: session, on: transport, attachedNow: { true }) == nil)
        #expect(await DashboardActions.dismiss(.recovery(5), in: session, on: transport, attachedNow: { true }) == nil)
        #expect(await DashboardActions.stop([4], in: session, on: transport) == nil)
        #expect(await DashboardActions.dismiss(.limit("two-window"), in: session, on: transport) == nil)
        #expect(transport.sent.map(\.method) == ["abort", "abort", "limits.dismiss", "recovery.dismiss", "abort", "limits.dismiss"])
        #expect(transport.sent.compactMap { $0.params["id"] as? Int } == [1, 3, 4])
    }

    @Test func spendingUsesMacTotalAndProjectLimit() throws {
        var projectJSON = HubRecordingTransport.projectJSON(conversation: 9)
        projectJSON["settings"] = ["wakeOnReports": false, "limits": ["dailySpend": 4.0]]
        let project = try JSONDecoder().decode(ProjectRow.self, from: JSONSerialization.data(withJSONObject: projectJSON))
        let usage = try decode(UsageSummary.self, """
            {"models":[],"agents":[],"conversations":[],"projects":[{"id":"p-1","today":{"cost":3,"tokens":20}}],
            "total":{"cost":20,"tokens":50},"today":{"cost":9,"tokens":20},"days":[],"budget":{},"overBudget":false}
            """)
        let reading = UsageReading(usage: usage, providers: [], models: [], agents: [], projects: [project])
        #expect(DashboardReading.spending(reading) == "\(Formats.cost(9)) today")
        #expect(DashboardReading.spending(reading, project: project) == "\(Formats.cost(3)) of \(Formats.cost(4)) today")
    }

    @Test func planWindowsKeepEveryCurrentWindowAndSkipResetsAlreadyPassed() throws {
        let provider = try decode(PlanLimits.Provider.self, """
            {"id":"one","name":"Subscription","reports":"usage","windows":[
            {"id":"a","label":"Past","usedPercent":100,"resetsAt":1000},
            {"id":"b","label":"5-hour window","usedPercent":95,"resetsAt":3000},
            {"id":"c","label":"Week","usedPercent":27}]}
            """)
        let now = Date(timeIntervalSince1970: 2)
        let notice = try decode(PlanLimits.Notice.self, """
            {"id":"n","provider":"one","name":"Subscription","label":"5-hour window","at":1000,"stage":"reached","runs":[]}
            """)
        let plans = DashboardReading.plans([provider], notices: [notice], runs: [], now: now)
        let plan = try #require(plans.first)
        #expect(plan.title == "Subscription")
        #expect(plan.refusal == "Refuses for its limit")
        let windows = plan.windows
        #expect(windows.map(\.label) == ["5-hour window", "Week"])
        #expect(windows.map(\.used) == [95, 27])
        #expect(windows.first?.level == .high)
    }

    @Test func toMergeIsTheMacsOpenListIncludingDraftsAndFailingChecks() throws {
        let event = try decode(JSONValue.self, """
            {"projects":{"p-1":{"pulls":[
              {"number":2,"title":"Draft","state":"open","draft":true},
              {"number":3,"title":"Closed","state":"closed"},
              {"number":5,"title":"Failing","state":"open","checks":"failing"},
              {"number":1,"title":"Ready","state":"open","checks":"passing"}]}}}
            """)
        let pulls = DashboardReading.pulls(.github(event, project: "p-1", repository: "example/demo"))
        #expect(pulls.map(\.number) == [5, 2, 1])
        #expect(pulls.first?.checks == "failing")
        #expect(pulls.contains { $0.draft })
        #expect(DashboardReading.pulls(.kept(nil, project: "p-1")).isEmpty)
    }

    @Test func customOrderKeepsSelectionAndDoesNotChangeWhichProjectsAreWatched() throws {
        let projects = try ["a", "b", "c", "d"].map { id in
            var json = HubRecordingTransport.projectJSON(conversation: nil)
            json["id"] = id
            return try JSONDecoder().decode(ProjectRow.self, from: JSONSerialization.data(withJSONObject: json))
        }
        let watched = DashboardWatched()
        let listed = Array(projects.prefix(3))
        watched.move(from: [2], to: 0, listed: listed)
        #expect(watched.watched(listed).map(\.id) == ["c", "a", "b"])
        #expect(watched.watched(projects).map(\.id) == ["c", "a", "b", "d"])
        #expect(DashboardWatched.opening("b", in: watched.watched(listed)) == "b")
        watched.toggle("a", listed: listed)
        #expect(watched.watched(listed).map(\.id) == ["c", "b"])
        watched.move(from: [1], to: 0, listed: listed)
        watched.toggle("a", listed: listed)
        #expect(watched.watched(listed).map(\.id) == ["b", "a", "c"])
    }

    /// A stand-in for the connection's own word: attached when first asked, gone from then on.
    @MainActor private final class AttachedForTheFirstAnswer {
        private var asked = false

        var attached: Bool {
            defer { asked = true }
            return !asked
        }
    }

    private func run(_ id: Int, parent: Int? = nil, project: String? = "p-1", chat: Bool = false) throws -> ActivityRun {
        let json: [String: Any] = ["conversationId": id, "rootConversationId": 1, "title": "Run", "status": "working",
                                    "since": 0, "chat": chat, "projectId": project as Any, "parent": parent as Any]
        return try JSONDecoder().decode(ActivityRun.self, from: JSONSerialization.data(withJSONObject: json))
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }
}
