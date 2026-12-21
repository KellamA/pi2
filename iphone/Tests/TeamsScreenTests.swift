
import EngineKit
import Foundation
import Observation
import PiModels
import SwiftUI
import Testing
import UIKit
@testable import pi2

/// The phone's scaffold for teams (#1405, docs/iphone-app.md "Teams"): the Teams screen drawn from a `teams` event of the
/// wire's shape (the Mac's fixture, `app/Sources/pi2-client-check/Fixture/teams.json`), the hub's More row and the
/// Settings switch, each shown only where the preview is on, and `teams.setPreview` as the switch sends it, captured
/// through a stand-in transport as `AppCallsTests` captures a screen's requests.
@MainActor
@Suite(.serialized)
struct TeamsScreenTests {
    static let ids = [
        "t-b531621d-f6d3-48d4-8ce2-183ff63edb8b", "t-d91b5e38-f644-4645-ba88-bbc1c6b9c7c4",
        "t-fd8f3912-9c17-4679-9ba0-a0e6305f851b", "t-6791e822-9150-4016-9cd5-82d8ca328523",
    ]

    /// The Mac's fixture's four teams, as the engine sent them: Web (level 1) over Interfaces (2) over Pixel (3), and
    /// API (1). Only Web's and API's leads have a current conversation.
    static let teams = [
        #"{"id":"t-b531621d-f6d3-48d4-8ce2-183ff63edb8b","projectId":"p1","lead":"web","above":"p1","conversation":21,"earlier":[22],"list":"own","withoutAsking":{"startAgents":true,"fileWork":false,"closeWork":true,"makeAgents":true,"addRules":true,"merge":true,"release":true,"passLimits":true,"answerQuestions":true},"madeBy":{"kind":"person"},"createdAt":10,"updatedAt":10,"folder":"/work/shop-web","level":1,"listNow":"pi2:t-b531621d-f6d3-48d4-8ce2-183ff63edb8b","folderNow":"/work/shop-web","effective":{"startAgents":true,"fileWork":false,"closeWork":true,"makeAgents":true,"addRules":true,"merge":false,"release":false,"passLimits":false,"answerQuestions":true},"watcher":null}"#,
        #"{"id":"t-d91b5e38-f644-4645-ba88-bbc1c6b9c7c4","projectId":"p1","lead":"ui","above":"t-b531621d-f6d3-48d4-8ce2-183ff63edb8b","conversation":null,"earlier":[],"list":"above","withoutAsking":{"startAgents":true,"fileWork":true,"closeWork":true,"makeAgents":true,"addRules":true,"merge":true,"release":true,"passLimits":true,"answerQuestions":true},"madeBy":{"kind":"person"},"createdAt":11,"updatedAt":11,"level":2,"listNow":"pi2:t-b531621d-f6d3-48d4-8ce2-183ff63edb8b","folderNow":"/work/shop-web","effective":{"startAgents":true,"fileWork":false,"closeWork":true,"makeAgents":true,"addRules":true,"merge":false,"release":false,"passLimits":false,"answerQuestions":true},"watcher":null}"#,
        #"{"id":"t-fd8f3912-9c17-4679-9ba0-a0e6305f851b","projectId":"p1","lead":"pixel","above":"t-d91b5e38-f644-4645-ba88-bbc1c6b9c7c4","conversation":null,"earlier":[],"list":{"owner":"acme","name":"pixel"},"withoutAsking":{"startAgents":true,"fileWork":true,"closeWork":true,"makeAgents":true,"addRules":true,"merge":true,"release":true,"passLimits":true,"answerQuestions":false},"madeBy":{"kind":"person"},"createdAt":12,"updatedAt":12,"level":3,"listNow":"gh:acme/pixel","folderNow":"/work/shop-web","effective":{"startAgents":true,"fileWork":false,"closeWork":true,"makeAgents":true,"addRules":true,"merge":false,"release":false,"passLimits":false,"answerQuestions":false},"watcher":null}"#,
        #"{"id":"t-6791e822-9150-4016-9cd5-82d8ca328523","projectId":"p1","lead":"api","above":"p1","conversation":40,"earlier":[],"list":"above","withoutAsking":{"startAgents":true,"fileWork":true,"closeWork":true,"makeAgents":true,"addRules":true,"merge":true,"release":true,"passLimits":true,"answerQuestions":true},"madeBy":{"kind":"person"},"createdAt":13,"updatedAt":13,"level":1,"listNow":"pi2:p1","folderNow":"/work/shop","effective":{"startAgents":true,"fileWork":true,"closeWork":true,"makeAgents":true,"addRules":true,"merge":false,"release":false,"passLimits":false,"answerQuestions":true},"watcher":null}"#,
    ]

    static func object(_ json: String) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]) ?? [:]
    }

    static func line(_ object: [String: Any]) -> String {
        String(decoding: (try? JSONSerialization.data(withJSONObject: object)) ?? Data(), as: UTF8.self)
    }

    /// A `teams` event: project p1 with `teams` (each changed by `change`, by its index), and p2 with only a removed one.
    static func event(preview: Bool = true, teams: [Int] = [0, 1, 2, 3], topPaused: Bool? = nil,
                      change: (Int, inout [String: Any]) -> Void = { _, _ in }) -> String {
        guard preview else { return #"{"event":"teams","preview":false,"projects":{}}"# }
        let rows: [[String: Any]] = teams.map { index in
            var row = object(Self.teams[index])
            change(index, &row)
            return row
        }
        var removed = object(Self.teams[3])
        removed["projectId"] = "p2"
        removed["removedAt"] = 50
        let members = Dictionary(uniqueKeysWithValues: rows.map { ($0["lead"] as? String ?? "", $0["id"] as? String ?? "") })
        var project: [String: Any] = ["depth": 3, "answerQuestions": false, "teams": rows, "members": members]
        project["topPaused"] = topPaused
        return line([
            "event": "teams", "preview": true,
            "projects": [
                "p1": project,
                "p2": ["depth": 3, "answerQuestions": false, "teams": [removed], "members": [String: String](), "removed": [removed]],
            ],
        ])
    }

    /// The leads' agents, with no profile for Pixel's: its row is named by its id.
    static let agents = line(["event": "agents", "agents": [
        ["web", "Web", "blue"], ["ui", "Interfaces", "teal"], ["api", "API", "orange"],
    ].map { ["id": $0[0], "name": $0[1], "color": $0[2], "description": "", "instructions": "", "access": "ask", "delegates": [String](), "createdAt": 1, "projectId": "p1"] }])

    /// Web's lead works, a sub-chat of it too, and API's waits; two things need the person in Web's conversation, one in
    /// API's, and one in a sub-chat, which is not counted on the lead's row.
    static let activity = #"{"event":"activity","runs":[{"conversationId":21,"rootConversationId":21,"title":"","status":"working","since":1},{"conversationId":40,"rootConversationId":40,"title":"","status":"waiting","since":2},{"conversationId":51,"rootConversationId":21,"title":"","status":"working","since":3}]}"#
    static let needs = #"{"event":"needs","items":[{"id":"n1","kind":"question","conversationId":21,"rootConversationId":21,"title":"","rootTitle":"","blocking":false,"createdAt":1},{"id":"n2","kind":"decision","conversationId":21,"rootConversationId":21,"title":"","rootTitle":"","blocking":false,"createdAt":2},{"id":"n3","kind":"question","conversationId":40,"rootConversationId":40,"title":"","rootTitle":"","blocking":false,"createdAt":3},{"id":"n4","kind":"question","conversationId":51,"rootConversationId":21,"title":"","rootTitle":"","blocking":true,"createdAt":4}]}"#

    /// A session on the stand-in Mac, connected at home as `PhoneLink` connects the Mac's channel (live), once `lines`
    /// have been taken in.
    static func session(_ lines: String...) async throws -> (AppSession, TeamsWire) {
        let wire = TeamsWire()
        let session = AppSession()
        session.start(wire, as: .connected(.home), live: true)
        #expect(await Wait.until { session.engine.status == .connected })
        for line in lines { wire.play(line) }
        return (session, wire)
    }

    // MARK: - The Teams screen

    @Test func theScreenDrawsTheTreeAsTheEngineSentIt() async throws {
        let (session, _) = try await Self.session(Self.projectEvent(9), Self.agents, Self.activity, Self.needs, Self.event { index, row in
            if index == 1 { row["paused"] = ["at": 51, "by": "person"] }
            if index == 2 { row["watcher"] = ["why": ["it has the tool server Mail"]] }
        })
        let rows = try #require(TeamsScreenReading("p1", in: session)).leads

        // The wire's order and levels, never sorted or worked out again: one step in for each level under the top.
        #expect(rows.map(\.id) == Self.ids)
        #expect(rows.map(\.indent) == [0, 1, 2, 0])
        // The lead agent's name, else the id cut to "t-" and six characters; never "Lead".
        #expect(rows.map(\.name) == ["Web", "Interfaces", "t-fd8f39", "API"])
        #expect(!rows.contains { $0.name == "Lead" })
        #expect(rows.map(\.marks) == [[], ["paused"], ["watcher"], []])
        // Before pins and frames, the exact live conversation still proves activity, but no team count.
        #expect(rows.map(\.state) == ["working", "paused", "asleep", "working"])
        #expect(rows.map(\.activity) == ["working", "paused", "asleep", "working"])
        #expect(rows.allSatisfy { $0.badge == nil })
        // A Mac without the `spend` field still shows a dash.
        #expect(rows.allSatisfy { $0.spend == "—" })
        // A row with a conversation opens it; one without has nothing to open.
        #expect(rows.map(\.conversation) == [21, nil, nil, 40])
        #expect(rows.map(\.spokenLine) == [
            "Web, Level 1, working, 0 need you, 1 agents, Lead: Web, 0 working, today —",
            "Interfaces, Level 2, paused, 0 need you, 1 agents, Lead: Interfaces, 0 working, shares Web's work list, today —",
            "t-fd8f39, Level 3, asleep, 0 need you, 1 agents, 0 working, watcher, acme/pixel, today —",
            "API, Level 1, working, 0 need you, 1 agents, Lead: API, 0 working, shares Orchestrator's work list, today —",
        ])

        // A confirmed name goes first; a pause says who paused it; an idle lead with nothing waiting is idle.
        let named = try await Self.session(Self.projectEvent(9), Self.agents, Self.event(teams: [0, 1, 3]) { index, row in
            if index == 0 { row["confirmedName"] = "Web platform" }
            if index == 1 { row["paused"] = ["at": 51, "by": "all"] }
        }).0
        let other = try #require(TeamsScreenReading("p1", in: named)).leads
        #expect(other.map(\.name) == ["Web platform", "Interfaces", "API"])
        #expect(other.map(\.state) == ["idle", "paused with all leads", "idle"])

        // Drawn, in the hub's navigation stack.
        #expect(try await Self.draws(NavigationStack { TeamsView(projectID: "p1") }, session: session))
    }

    @Test func pausedWatcherKeepsItsAttributedBadgeAndReadsOnlyItsNextLook() async throws {
        let id = Self.ids[0]
        let tree = Self.event(teams: [0]) { _, row in
            row["confirmedName"] = "Feedback"
            row["watcher"] = ["why": ["reads outside text"]]
        }
        let at = 1_765_000_900_000.0
        let wake: [String: Any] = ["id": "look", "projectId": "p1", "team": id, "title": "Outside title", "words": "Outside text",
                                   "kind": "work", "spec": ["list": "pi2:p1", "events": ["issueOpened"]], "every": 10,
                                   "tell": "fired", "on": true, "allowed": true, "asking": NSNull(), "revision": 1,
                                   "nextRunAt": at, "lastRun": NSNull(), "failures": 0, "found": [], "pending": 0,
                                   "wokenThisHour": 0, "createdAt": 1, "updatedAt": 1, "createdBy": ["kind": "person"]]
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents, tree)
        func playTree(paused: Bool, wakeups: Bool = true) throws {
            var event = Self.object(tree)
            var projects = try #require(event["projects"] as? [String: [String: Any]])
            var rows = try #require(projects["p1"]?["teams"] as? [[String: Any]])
            if paused { rows[0]["paused"] = ["at": 51, "by": "all"] }
            projects["p1"]?["teams"] = rows
            if wakeups {
                let other: [[String: Any]] = [
                    ["id": "later", "nextRunAt": at + 60_000], ["id": "off", "nextRunAt": at - 60_000, "on": false],
                    ["id": "foreign", "nextRunAt": at - 60_000, "projectId": "p2"],
                    ["id": "unseen", "nextRunAt": at - 60_000, "team": Self.ids[1]],
                    ["id": "unknown", "nextRunAt": NSNull()], ["id": "invalid", "nextRunAt": 0],
                ]
                projects["p1"]?["wakeups"] = other.map { wake.merging($0) { _, new in new } } + [wake]
            }
            event["projects"] = projects
            wire.play(Self.line(event))
        }
        func row() throws -> TeamsScreenRow {
            try #require(TeamsScreenReading("p1", in: session)?.leads.first)
        }
        let before = wire.requests.count
        let run = Self.nowRun(51, team: id)
        var waitingLead = Self.nowRun(21, status: "waiting")
        waitingLead["projectId"] = nil // The old exact conversation is evidence of state, but is not a pinned Working row.
        wire.play(Self.nowActivity([waitingLead, run, run, Self.nowRun(50),
                                   Self.nowRun(52, team: "t-unseen"), Self.nowRun(55, team: id, project: "p2"),
                                   Self.nowRun(56, team: id, chat: true)]))
        let need = Self.orchestratorNeed("worker", conversation: 51, askedIn: id)
        wire.play(Self.line(["event": "needs", "items": [need, need, Self.orchestratorNeed("unframed", conversation: 21),
            Self.orchestratorNeed("other", conversation: 21, projectID: "p2", askedIn: id),
            Self.orchestratorNeed("unknown", conversation: 21, askedIn: "t-unseen"),
        ]]))
        wire.play(#"{"event":"wakes","items":[],"held":[{"conversationId":21,"why":"paused"},{"conversationId":21,"why":"stopped"}],"leadCounts":{"21":{"thisHour":0,"today":3}}}"#)
        #expect(try row().state == "working")
        #expect(try row().status.nextLook == nil)
        #expect(Self.nowReading(session)?.groups.first?.spoken == "Feedback, watcher, working")

        try playTree(paused: true)
        let when = Date(timeIntervalSince1970: at / 1000).formatted(.dateTime.hour().minute())
        let paused = try row()
        #expect(paused.marks == ["watcher", "paused"] && paused.badge == 1)
        #expect(paused.activityLine == "paused with all leads · 1 working · 0 wakes this hour · 3 today")
        #expect(paused.status.nextLook == "next look \(when)")
        #expect(paused.spokenLine == "Feedback, Level 1, paused with all leads, 1 need you, 1 agents, Lead: Web, 1 working, watcher, 0 wakes this hour · 3 today, next look \(when), today —")
        #expect(Self.nowReading(session)?.groups.first?.spoken == "Feedback, watcher, paused with all leads, next look \(when)")
        session.connection = .outOfReach(lastSeen: nil)
        #expect(try row() == paused)
        #expect(try await Self.draws(NavigationStack { TeamsView(projectID: "p1") }, session: session))

        try playTree(paused: false)
        wire.play(Self.nowActivity([run]))
        #expect(try row().activity == "needs you · 1 working", "a worker's pin counts but doesn't make the lead live")
        #expect(Self.nowReading(session)?.groups.first?.state == "needs you")
        wire.play(#"{"event":"needs","items":[]}"#)
        #expect(try row().activity == "held: you stopped it · 1 working")
        #expect(Self.nowReading(session)?.groups.first?.spoken == "Feedback, watcher, held: you stopped it, next look \(when)")
        wire.play(#"{"event":"activity","runs":[]}"#)
        wire.play(#"{"event":"wakes","items":[],"held":[{"conversationId":21,"why":"paused"},{"conversationId":22,"why":"budget"}]}"#)
        #expect(try row().state == "asleep" && row().badge == nil && row().status.nextLook == "next look \(when)")
        try playTree(paused: false, wakeups: false)
        #expect(try row().status.nextLook == nil)
        #expect(Self.nowReading(session) == nil)
        #expect(wire.requests.count == before)
    }

    @Test func theOrchestratorUsesItsOwnCurrentConversationAndRole() async throws {
        var agents = Self.object(Self.agents)
        var profiles = try #require(agents["agents"] as? [[String: Any]])
        profiles.append(profiles[0].merging(["id": "orchestrator-1", "name": "Another name", "color": "teal"]) { _, new in new })
        agents["agents"] = profiles
        let work = Self.nowRun(9, team: "p1")
        let activity = Self.nowActivity([work, work, Self.nowRun(21, team: Self.ids[0]), Self.nowRun(51)])
        // The top's own cards come with no `askedIn` (15.10): only unmarked ones of its current conversation count.
        let need = Self.orchestratorNeed("n1", conversation: 9)
        let needs = Self.line(["event": "needs", "items": [
            need, need, Self.orchestratorNeed("n2", conversation: 51, askedIn: "p1"),
            Self.orchestratorNeed("unframed", conversation: 9), Self.orchestratorNeed("child", conversation: 51),
            Self.orchestratorNeed("other project", conversation: 9, projectID: "p2", askedIn: "p1"),
            Self.orchestratorNeed("team card", conversation: 9, askedIn: Self.ids[0]),
        ]])
        let (session, wire) = try await Self.session(Self.line(agents), Self.projectEvent(9), activity, needs, Self.event())
        let row = try #require(Self.orchestratorRow(session))
        #expect(row.name == "Orchestrator" && row.color == "teal" && row.indent == 0)
        #expect(row.route == .conversation(9))
        #expect(row.marks.isEmpty && row.state == "working" && row.activity == "1 working")
        #expect(row.status.working == 1 && row.badge == 2)
        #expect(row.spend == "—" && row.spokenLine == "Orchestrator, Level 0, working, 2 need you, 1 agents, Lead: Another name, 1 working, today —")

        session.connection = .outOfReach(lastSeen: nil)
        #expect(Self.orchestratorRow(session) == row)
        let before = wire.requests.count
        #expect(try await Self.draws(NavigationStack { TeamsView(projectID: "p1") }, session: session))
        #expect(wire.requests.count == before)

        wire.play(Self.projectEvent(30))
        let replacement = try #require(Self.orchestratorRow(session))
        #expect(replacement.route == .conversation(30))
        #expect(replacement.state == "idle" && replacement.badge == nil && replacement.status.working == 1,
                "a replacement conversation changes the state and its unmarked needs, not the team's pinned runs")
    }

    /// As an engine sends it before any pin: the Orchestrator's own conversation working beside an unpinned worker of
    /// its tree. The live conversation makes the top row's state, but neither run has a pin, so neither counts on any
    /// team (Counted once): the top's tally is 0, no lead takes the worker, and Now stays flat.
    @Test func anUnpinnedWorkingOrchestratorIsLiveWithoutATeamCount() async throws {
        let worker = Self.nowRun(52).merging(["rootConversationId": 9]) { _, new in new }
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.event(), Self.nowActivity([Self.nowRun(9), worker]))
        #expect(session.engine.activity.count == 2 && session.engine.activity.allSatisfy { $0.teamId == nil && $0.status == "working" })
        let reading = try #require(TeamsScreenReading("p1", in: session))
        let top = reading.orchestrator
        #expect(top.state == "working" && top.activity == "working" && top.status.working == 0)
        #expect(top.badge == nil && top.marks.isEmpty)
        #expect(top.spokenLine == "Orchestrator, Level 0, working, 0 need you, 1 agents, 0 working, today —")
        #expect(!reading.leads.isEmpty && reading.leads.allSatisfy { $0.status.working == 0 && $0.state != "working" })
        #expect(Self.nowReading(session) == nil, "no pin, so Now's Working stays flat")

        wire.play(Self.projectEvent(30))
        let replacement = try #require(Self.orchestratorRow(session))
        #expect(replacement.route == .conversation(30))
        #expect(replacement.state == "idle" && replacement.activity == "idle" && replacement.status.working == 0)
    }

    @Test func theOrchestratorsStateUsesCommittedPauseThenOwnWorkNeedsAndHold() async throws {
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.event { index, row in
            if index == 0 { row["paused"] = ["at": 51, "by": "all"] }
        })
        let otherRuns = [
            Self.nowRun(21, team: Self.ids[0]), Self.nowRun(50), Self.nowRun(51, team: "t-unseen"),
            Self.nowRun(9, project: "p2"), Self.nowRun(9, chat: true),
        ]
        wire.play(Self.nowActivity(otherRuns))
        wire.play(#"{"event":"wakes","items":[],"held":[{"conversationId":21,"why":"budget"},{"conversationId":9,"why":"paused"},{"conversationId":9,"why":"stopped"}]}"#)
        #expect(Self.orchestratorRow(session)?.state == "held: you stopped it")
        #expect(Self.orchestratorRow(session)?.marks == [], "a child pause and a wake hold are not the top's pause")
        #expect(Self.orchestratorRow(session)?.status.working == 0)

        wire.play(Self.line(["event": "needs", "items": [Self.orchestratorNeed("ask", conversation: 9)]]))
        #expect(Self.orchestratorRow(session)?.state == "needs you")
        wire.play(Self.nowActivity([Self.nowRun(9, status: "waiting")]))
        #expect(Self.orchestratorRow(session)?.activity == "working", "the waiting conversation is live but does not add to the tally")
        wire.play(Self.nowActivity([Self.nowRun(9, team: "p1")]))
        wire.play(Self.event(topPaused: true))
        #expect(Self.orchestratorRow(session)?.marks == ["paused"])
        #expect(Self.orchestratorRow(session)?.activity == "paused · 1 working")
        #expect(Self.orchestratorRow(session)?.badge == 1)
        wire.play(Self.event(topPaused: false))
        #expect(Self.orchestratorRow(session)?.state == "working" && Self.orchestratorRow(session)?.marks == [])
    }

    /// An item of a team under the top carries `askedIn` (15.10); only the top's come without it. One that carried it
    /// but does not read whole (null, the wrong type, a field missing or mistyped) is a team's all the same, in the
    /// Orchestrator's current conversation too, so it never counts on the top row. Each case is a raw `needs` event,
    /// read by the session's own decoder, beside the same card sent with no `askedIn`, which counts.
    @Test func aNeedThatCarriedAnyAskedInIsNotTheOrchestrators() async throws {
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.event())
        func play(_ items: String...) { wire.play(#"{"event":"needs","items":["# + items.joined(separator: ",") + "]}") }

        // The control: the same card with no `askedIn` key is the top's, alone and beside a second one.
        play(Self.rawNeed("plain"))
        let control = try #require(session.engine.needs.first)
        #expect(session.engine.needs.count == 1 && control.askedIn == nil && !control.askedInPresent)
        #expect(Self.orchestratorRow(session)?.status.needs == 1 && Self.orchestratorRow(session)?.state == "needs you")
        play(Self.rawNeed("plain"), Self.rawNeed("other"))
        #expect(Self.orchestratorRow(session)?.status.needs == 2 && Self.orchestratorRow(session)?.badge == 2)

        let unread = [
            "null", "\"Web\"", "7", "true", "[]", #"["Web"]"#, "{}",
            #"{"line":"Web","watcher":false}"#, #"{"team":"\#(Self.ids[0])","watcher":false}"#,
            #"{"team":"\#(Self.ids[0])","line":"Web"}"#, #"{"team":7,"line":"Web","watcher":false}"#,
            #"{"team":null,"line":"Web","watcher":false}"#, #"{"team":"\#(Self.ids[0])","line":null,"watcher":false}"#,
            #"{"team":"\#(Self.ids[0])","line":"Web","watcher":"false"}"#,
        ]
        for value in unread {
            play(Self.rawNeed("plain"), Self.rawNeed("asks", askedIn: value))
            let items = session.engine.needs
            #expect(items.map(\.id) == ["plain", "asks"], "the card is kept, as the decoder keeps it: \(value)")
            #expect(items.last?.askedIn == nil && items.last?.askedInPresent == true, "read as unreadable: \(value)")
            #expect(items.last?.conversationId == 9 && items.last?.projectId == "p1")
            let row = try #require(Self.orchestratorRow(session))
            #expect(row.status.needs == 1 && row.badge == 1, "only the unmarked card counts: \(value)")

            // Alone, it leaves the top with nothing waiting.
            play(Self.rawNeed("asks", askedIn: value))
            let alone = try #require(Self.orchestratorRow(session))
            #expect(alone.status.needs == 0 && alone.badge == nil && alone.state == "idle", "\(value)")
            #expect(alone.spokenLine == "Orchestrator, Level 0, idle, 0 need you, 1 agents, 0 working, today —")

            // A repeated id counts by neither copy, in either order, while one of them carried `askedIn`.
            play(Self.rawNeed("plain"), Self.rawNeed("plain", askedIn: value))
            #expect(session.engine.needs.count == 2 && Self.orchestratorRow(session)?.status.needs == 0, "\(value)")
            play(Self.rawNeed("plain", askedIn: value), Self.rawNeed("plain"))
            #expect(session.engine.needs.count == 2 && Self.orchestratorRow(session)?.status.needs == 0, "\(value)")
            play(Self.rawNeed("plain"), Self.rawNeed("plain", askedIn: value, conversation: 21))
            #expect(Self.orchestratorRow(session)?.status.needs == 0, "its marked copy elsewhere: \(value)")
        }

        // A whole `askedIn` is a team's as before; the unmarked repeated id still counts once.
        play(Self.rawNeed("plain"), Self.rawNeed("asks", askedIn: #"{"team":"\#(Self.ids[0])","line":"Web","watcher":false}"#))
        #expect(session.engine.needs.last?.askedIn?.team == Self.ids[0] && session.engine.needs.last?.askedInPresent == true)
        #expect(Self.orchestratorRow(session)?.status.needs == 1)
        play(Self.rawNeed("plain"), Self.rawNeed("plain"))
        #expect(Self.orchestratorRow(session)?.status.needs == 1)
    }

    /// A question in project p1, as the engine sends it, with `askedIn` given as raw JSON or left out.
    private static func rawNeed(_ id: String, askedIn: String? = nil, conversation: Int = 9) -> String {
        let asked = askedIn.map { #","askedIn":"# + $0 } ?? ""
        return #"{"id":"\#(id)","kind":"question","projectId":"p1","conversationId":\#(conversation),"rootConversationId":9,"title":"","rootTitle":"","blocking":false,"createdAt":1,"question":"Which build?""# + asked + "}"
    }

    @Test func beforeTheFirstLeadMoreOpensTheOrchestratorWithoutMakingATree() async throws {
        let noTree = #"{"event":"teams","preview":true,"projects":{}}"#
        let work = Self.line(["event": "work", "projects": ["p1": [Self.workItem(1, "open")]]])
        let (session, wire) = try await Self.session(Self.projectEvent(9), work, noTree)
        let before = wire.requests.count
        let route = Route.teams(project: "p1")
        #expect(TeamsMoreRow.shows("p1", in: session))
        let reading = try #require(TeamsScreenReading("p1", in: session))
        #expect(reading.tree == nil && reading.leads.isEmpty)
        #expect(reading.orchestrator.name == "Orchestrator" && reading.orchestrator.route == .conversation(9))
        #expect(reading.orchestrator.activityLine == "idle · 1 open · 0 in progress · 0 blocked")
        #expect(try await Self.draws(NavigationStack { RouteView(route) }, session: session))

        wire.play(Self.event())
        #expect(TeamsScreenReading("p1", in: session)?.leads.map(\.id) == Self.ids)
        wire.play(Self.event(teams: [], topPaused: true))
        #expect(TeamsMoreRow.shows("p1", in: session))
        #expect(TeamsScreenReading("p1", in: session)?.leads.isEmpty == true)
        #expect(Self.orchestratorRow(session)?.marks == ["paused"], "read the real top pause even with no leads")

        // An entry with a removed lead is not a live tree. The kept project still has its Teams page.
        wire.play(Self.projectEvent(nil, id: "p2"))
        session.connection = .outOfReach(lastSeen: nil)
        #expect(TeamsMoreRow.shows("p2", in: session))
        let removed = try #require(TeamsScreenReading("p2", in: session))
        #expect(removed.tree == nil && removed.leads.isEmpty)
        #expect(removed.orchestrator.route == nil && removed.orchestrator.state == "idle")
        #expect(TeamsShown.project("p2", in: session) == nil)
        #expect(wire.requests.count == before)
    }

    private static func orchestratorRow(_ session: AppSession) -> TeamsOrchestratorRow? {
        TeamsScreenReading("p1", in: session)?.orchestrator
    }

    fileprivate static func projectEvent(_ conversation: Int?, id: String = "p1", deleted: Bool = false,
                                         repository: [String: String]? = nil) -> String {
        var project = HubRecordingTransport.projectJSON(conversation: conversation)
        project["id"] = id
        if deleted { project["deletedAt"] = 50 }
        if let repository { project["repository"] = repository }
        return line(["event": "projects", "projects": [project]])
    }

    private static func orchestratorNeed(_ id: String, conversation: Int, projectID: String = "p1",
                                         askedIn: String? = nil) -> [String: Any] {
        var need: [String: Any] = ["id": id, "kind": "question", "projectId": projectID, "conversationId": conversation,
                                   "rootConversationId": 9, "title": "", "rootTitle": "", "createdAt": 1, "blocking": false]
        if let askedIn { need["askedIn"] = ["team": askedIn, "line": "Web", "watcher": false] }
        return need
    }

    @Test func moreAndTheDestinationBothRequireAVisibleProjectInDevelopmentPreview() async throws {
        let (session, wire) = try await Self.session(Self.event())
        func expectHidden(_ session: AppSession, development: Bool = true) {
            #expect(!TeamsMoreRow.shows("p1", in: session, development: development))
            #expect(TeamsScreenReading("p1", in: session, development: development) == nil)
        }
        expectHidden(session) // A teams tree alone doesn't establish project visibility.
        wire.play(Self.projectEvent(9, deleted: true))
        expectHidden(session)
        wire.play(Self.projectEvent(9))
        #expect(TeamsMoreRow.shows("p1", in: session) && TeamsScreenReading("p1", in: session) != nil)
        #expect(TeamsPreviewSwitch(session: session).shown)

        expectHidden(session, development: false)
        #expect(!TeamsPreviewSwitch(session: session, development: false).shown)
        #expect(TeamsShown.event(in: session, development: false) == nil)

        // The preview off: the switch stays, off, and nothing else.
        wire.play(Self.event(preview: false))
        expectHidden(session)
        #expect(TeamsShown.project("p1", in: session) == nil)
        #expect(TeamsPreviewSwitch(session: session).shown && !TeamsPreviewSwitch(session: session).isOn)
        var off = Self.object(Self.event())
        off["preview"] = false
        wire.play(Self.line(off))
        expectHidden(session)

        let (older, _) = try await Self.session(Self.projectEvent(9))
        #expect(!TeamsPreviewSwitch(session: older).shown)
        expectHidden(older)
    }

    @Test func theDemoShowsNothingOfTeams() async throws {
        let transport = try #require(DemoTransport.recorded())
        transport.world.pace = 0.02
        let session = AppSession()
        session.start(transport, as: .demo)
        #expect(await Wait.until { !session.engine.projects.isEmpty && !session.engine.needs.isEmpty })
        // T68: it starts with teams off; its teams come with piece 41's recording.
        #expect(TeamsShown.event(in: session) == nil)
        #expect(!TeamsPreviewSwitch(session: session).shown)
        for project in session.engine.projects {
            #expect(!TeamsMoreRow.shows(project.id, in: session))
        }
    }

    // MARK: - Home search

    @Test func homeSearchFindsTeamsForVisibleProjectsWithOrWithoutLeads() async throws {
        func project(_ id: String, _ name: String, archived: Bool = false, deleted: Bool = false) -> [String: Any] {
            var row = HubRecordingTransport.projectJSON(conversation: nil, archived: archived)
            row["id"] = id
            row["name"] = name
            if deleted { row["deletedAt"] = 50 }
            return row
        }
        let projects = Self.line(["event": "projects", "projects": [
            project("p1", "Demo Shop"), project("p2", "Demo Studio"), project("p3", "Demo Site"),
            project("archived", "Demo Old", archived: true), project("deleted", "Demo Gone", deleted: true),
        ]])
        let (session, wire) = try await Self.session(projects, Self.agents)
        let search = HomeActingCommands(watched: DashboardWatched(chosen: []))
        let before = wire.requests.count
        #expect(search.matching("teams", in: session).isEmpty, "a Mac without the event offers no Teams commands")
        wire.play(Self.event { index, lead in
            if index == 0 { lead["confirmedName"] = "Web platform" }
        })
        let teams = try #require(session.engine.teams)
        #expect(teams.visibleProject("p1")?.activeTeams.count == 4)
        #expect(teams.projects["p2"] != nil && teams.visibleProject("p2") == nil)
        #expect(teams.projects["p3"] == nil)

        let commands = search.matching("  TEAMS demo\n", in: session)
        #expect(commands.map(\.id) == ["project-p1-teams", "project-p2-teams", "project-p3-teams"])
        #expect(commands.map(\.title) == ["Demo Shop › Teams", "Demo Studio › Teams", "Demo Site › Teams"])
        #expect(commands.map(\.action) == [.open(.teams(project: "p1")), .open(.teams(project: "p2")), .open(.teams(project: "p3"))])
        #expect(search.matching("site tea", in: session).map(\.id) == ["project-p3-teams"])
        #expect(search.matching(" \n", in: session).allSatisfy { !$0.id.hasSuffix("-teams") })
        #expect(search.matching("web platform", in: session).isEmpty, "piece 36 owns lead destinations")
        #expect(search.matching("interfaces page", in: session).isEmpty, "no link to an unavailable lead page")
        #expect(TeamsSearchEntries.matching("teams", projects: session.engine.projects, teams: teams).map(\.id) == commands.map(\.id))
        #expect(TeamsSearchEntries.matching("teams", projects: session.engine.projects, teams: teams, development: false).isEmpty)
        #expect(wire.requests.count == before)
    }

    @Test func aTeamsSearchCommandRechecksItsDestinationBeforeOpening() async throws {
        let active = Self.projectEvent(9)
        let (session, wire) = try await Self.session(active, Self.event())
        let search = HomeActingCommands(watched: DashboardWatched(chosen: []))
        let before = wire.requests.count
        let command = try #require(search.matching("teams", in: session).first)
        let actions = HomeActions()
        var opened: [Route] = []
        func choose() async {
            await command.action.run(in: session, using: actions, open: OpenRoute { opened.append($0) }, newChat: {
                Issue.record("Teams search opened a chat")
            }, act: { _ in Issue.record("Teams search ran another command") })
        }

        session.connection = .outOfReach(lastSeen: nil)
        #expect(search.matching("teams", in: session).map(\.id) == [command.id])
        #expect(command.enabled(reachesMac: false, makingChat: false))
        await choose()
        #expect(opened == [.teams(project: "p1")])
        opened.removeAll()

        var archived = HubRecordingTransport.projectJSON(conversation: 9, archived: true)
        archived["id"] = "p1"
        for changedProjects in [
            #"{"event":"projects","projects":[]}"#,
            Self.projectEvent(9, deleted: true),
            Self.line(["event": "projects", "projects": [archived]]),
        ] {
            wire.play(changedProjects)
            #expect(search.matching("teams", in: session).isEmpty)
            await choose()
            #expect(opened.isEmpty)
        }
        wire.play(active)
        var off = Self.object(Self.event())
        off["preview"] = false
        wire.play(Self.line(off))
        #expect(search.matching("teams", in: session).isEmpty)
        await choose()
        #expect(opened.isEmpty)
        #expect(wire.requests.count == before, "matching and opening never need a request")
    }

    // MARK: - Today's spending

    @Test func spendingPairsTheLeadAndTeamTotalButShowsOnlyTheWatchersOwn() async throws {
        let now = try Self.spendDayStart()
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.spendingEvent(Self.dailySpend))
        let before = wire.requests.count
        let reading = try #require(TeamsScreenReading("p1", in: session, now: now))
        let lead = try #require(reading.leads.first)
        let watcher = try #require(reading.leads.last)
        #expect(reading.orchestrator.spend == "$0.00 · $4.56 today")
        #expect(reading.orchestrator.spokenLine.hasSuffix(", today $0.00, team $4.56"))
        #expect(lead.spend == "< $0.01 · $2.20 today")
        #expect(lead.spokenLine.hasSuffix(", today < $0.01, team $2.20"))
        #expect(watcher.spend == "$0.90 today")
        #expect(watcher.spokenLine.hasSuffix(", watcher, today $0.90"))
        let tree = try #require(reading.tree)
        let mac = try #require(LeadPageToday.spending(project: tree, team: lead.team, localDay: "2026-12-07"))
        let macOwn = try #require(mac.lead)
        let macTotal = try #require(mac.team)
        #expect(lead.spend == "\(macOwn.costText) · \(macTotal.costText) today")

        session.connection = .outOfReach(lastSeen: nil)
        let kept = try #require(TeamsScreenReading("p1", in: session, now: now))
        #expect(kept.orchestrator == reading.orchestrator && kept.leads == reading.leads)
        #expect(try await Self.draws(VStack {
            TeamsRowLabel(row: reading.orchestrator)
            TeamsRowLabel(row: lead)
            TeamsRowLabel(row: watcher)
        }, session: session))
        #expect(wire.requests.count == before)
        #expect(TeamsScreenReading("p1", in: session, development: false, now: now) == nil)
    }

    @Test func spendingKeepsPartialAmountsAndExpiresAtLocalMidnight() async throws {
        let start = try Self.spendDayStart()
        let next = try #require(Calendar.current.date(byAdding: .day, value: 1, to: start))
        let (session, wire) = try await Self.session(Self.projectEvent(9))
        var spend = Self.dailySpend
        spend["leads"] = ["ui": Self.amount(0), "web": ["tokens": 100]] // Web's lead amount did not decode.
        wire.play(try Self.spendingEvent(spend))
        let reading = try #require(TeamsScreenReading("p1", in: session, now: next.addingTimeInterval(-1)))
        #expect(reading.leads.map(\.spend) == ["— · $2.20 today", "$0.00 · — today", "—", "—"])
        #expect(reading.leads[0].spokenLine.hasSuffix(", today —, team $2.20"))
        #expect(reading.leads[1].spokenLine.hasSuffix(", today $0.00, team —"))
        #expect(reading.orchestrator.spend == "— · $4.56 today")

        func expectNoSpend(at date: Date) throws {
            let reading = try #require(TeamsScreenReading("p1", in: session, now: date))
            #expect(reading.orchestrator.spend == "—" && reading.leads.allSatisfy { $0.spend == "—" })
        }
        session.connection = .outOfReach(lastSeen: nil)
        try expectNoSpend(at: next)
        try expectNoSpend(at: start.addingTimeInterval(-1)) // Future-dated is not today either.
        wire.play(try Self.spendingEvent(nil))
        try expectNoSpend(at: start)
    }

    @Test func theTopUsesOnlyItsProjectsSpendEvenWithoutLiveLeads() async throws {
        let now = try Self.spendDayStart()
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.spendingEvent(Self.dailySpend, leads: []))
        let topOnly = try #require(TeamsScreenReading("p1", in: session, now: now))
        #expect(topOnly.tree == nil && topOnly.leads.isEmpty)
        #expect(topOnly.orchestrator.spend == "$0.00 · $4.56 today")

        // Mismatched project, project-wide Usage, and Usage's separate team projection are not this screen's source.
        wire.play(try Self.spendingEvent(Self.dailySpend, project: "p2"))
        let amount = Self.amount(8)
        wire.play(Self.line(["event": "usage", "models": [], "agents": [], "conversations": [], "days": [],
                             "today": amount, "total": amount, "budget": [:], "overBudget": false,
                             "projects": [["id": "p1", "today": amount, "total": amount]], "teamSpend": ["p1": Self.dailySpend]]))
        #expect(session.engine.usage?.teamSpend?["p1"] != nil)
        let unrelated = try #require(TeamsScreenReading("p1", in: session, now: now))
        #expect(unrelated.orchestrator.spend == "—" && unrelated.leads.allSatisfy { $0.spend == "—" })
    }

    private static func spendDayStart() throws -> Date {
        try #require(Calendar(identifier: .gregorian).date(from: DateComponents(timeZone: .current, year: 2026, month: 12, day: 7)))
    }

    private static func amount(_ cost: Double) -> [String: Any] { ["cost": cost, "tokens": 100] }

    private static var dailySpend: [String: Any] {
        ["day": "2026-12-07", "unattributed": amount(8),
         "leads": ["orchestrator-1": amount(0), "web": amount(0.004), "api": amount(0.90)],
         "agents": ["orchestrator-1": amount(5), "web": amount(6), "api": amount(7)],
         "teams": ["p1": ["own": amount(1.23), "total": amount(4.56)],
                   ids[0]: ["own": amount(1.11), "total": amount(2.20)],
                   ids[3]: ["own": amount(0.90), "total": amount(1.99)]]]
    }

    private static func spendingEvent(_ spend: [String: Any]?, project: String = "p1", leads: [Int] = [0, 1, 2, 3]) throws -> String {
        var frame = object(event(teams: leads) { index, row in
            if index == 3 { row["watcher"] = ["why": ["reads outside text"]] }
        })
        var projects = try #require(frame["projects"] as? [String: [String: Any]])
        projects[project]?["spend"] = spend
        frame["projects"] = projects
        return line(frame)
    }

    // MARK: - Its work

    @Test func workCountsOnceAtTheLocalOwnersAndUsesTheThreeExactStates() async throws {
        let list = "pi2:\(Self.ids[0])"
        let rows = ["open", "in_progress", "blocked", "waiting", "done", "dropped"].enumerated().map {
            Self.workItem($0.offset + 1, $0.element)
        }
        let work = Self.line(["event": "work", "projects": ["p1": rows], "lists": [list: [Self.workItem(1, "blocked")]]])
        let (session, wire) = try await Self.session(Self.agents, Self.projectEvent(9), work, Self.event { index, row in
            if index == 0 { row["confirmedName"] = "Web platform" }
            if index == 2 { row["list"] = "above"; row["listNow"] = list }
        })
        let reading = try #require(TeamsScreenReading("p1", in: session))
        let top = reading.orchestrator
        let leads = reading.leads
        #expect(top.activityLine == "idle · 1 open · 1 in progress · 1 blocked")
        #expect(top.spokenLine == "Orchestrator, Level 0, idle, 0 need you, 1 agents, 0 working, 1 open · 1 in progress · 1 blocked, today —")
        #expect(leads.map(\.itsWork) == [
            "0 open · 0 in progress · 1 blocked", "shares Web platform's work list",
            "shares Web platform's work list", "shares Orchestrator's work list",
        ])
        #expect(leads[1].activityLine == "idle · shares Web platform's work list")
        #expect(leads[1].spokenLine.hasSuffix(", shares Web platform's work list, today —"))
        #expect(top.spend == "—" && leads.allSatisfy { $0.spend == "—" })

        session.connection = .outOfReach(lastSeen: nil)
        let kept = try #require(TeamsScreenReading("p1", in: session))
        #expect(kept.orchestrator == top && kept.leads == leads)
        let before = wire.requests.count
        #expect(try await Self.draws(NavigationStack { TeamsView(projectID: "p1") }, session: session))
        #expect(wire.requests.count == before)
        #expect(TeamsScreenReading("p1", in: session, development: false) == nil)
        wire.play(Self.event(teams: []))
        let noLeads = try #require(TeamsScreenReading("p1", in: session))
        #expect(noLeads.orchestrator.route == top.route && noLeads.orchestrator.activityLine == top.activityLine)
        #expect(noLeads.orchestrator.agentCount == 4, "without team memberships the project profiles belong to the top")
        #expect(noLeads.leads.isEmpty)
        wire.play(Self.event(preview: false))
        #expect(TeamsScreenReading("p1", in: session) == nil)
    }

    @Test func wakeTotalsUseOnlyTheRowsCurrentConversation() async throws {
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.event())
        func screen() -> TeamsScreenReading? { TeamsScreenReading("p1", in: session) }
        #expect(screen()?.orchestrator.activityLine == "idle")
        #expect(screen()?.leads.allSatisfy { $0.wakeLine == nil } == true)
        wire.play(#"{"event":"wakes","items":[],"held":[],"leadCounts":{"9":{"thisHour":2,"today":3},"21":{"thisHour":0,"today":0},"22":{"thisHour":3,"today":9}}}"#)
        #expect(screen()?.orchestrator.activityLine == "idle · 2 wakes this hour · 3 today")
        #expect(screen()?.leads.map(\.wakeLine) == ["0 wakes this hour · 0 today", nil, nil, nil])
        #expect(screen()?.leads.first?.spokenLine.hasSuffix(", 0 wakes this hour · 0 today, today —") == true)
        wire.play(Self.event { if $0 == 0 { $1["conversation"] = 41 } })
        wire.play(Self.projectEvent(30))
        #expect(screen()?.orchestrator.wakeLine == nil && screen()?.leads.first?.wakeLine == nil)
        wire.play(Self.event())
        wire.play(#"{"event":"wakes","items":[],"held":[]}"#)
        #expect(screen()?.leads.first?.activityLine == "idle")
    }

    @Test func absentMalformedAndExplicitlyEmptyWorkListsStayDifferent() async throws {
        let list = "pi2:\(Self.ids[0])"
        let (session, wire) = try await Self.session(Self.projectEvent(nil), Self.event())
        #expect(Self.workReading(session)?.top == nil && Self.workReading(session)?[Self.ids[0]] == nil)
        #expect(Self.workReading(session)?[Self.ids[3]] == "shares Orchestrator's work list", "ownership does not need item counts")
        wire.play(Self.line(["event": "work", "projects": ["elsewhere": []], "lists": ["pi2:elsewhere": []]]))
        #expect(Self.workReading(session)?.top == nil && Self.workReading(session)?[Self.ids[0]] == nil)
        wire.play(Self.line(["event": "work", "projects": ["p1": [["id": 1, "title": "Unknown state"]]],
                             "lists": [list: [Self.workItem(1, "future-state")]]]))
        #expect(Self.workReading(session)?.top == nil && Self.workReading(session)?[Self.ids[0]] == nil)
        let unsafe = [["id": 1e30, "title": "Bad ID", "state": "open"]]
        wire.play(Self.line(["event": "work", "projects": ["p1": unsafe], "lists": [list: []]]))
        #expect(Self.workReading(session)?.top == nil)
        #expect(Self.workReading(session)?[Self.ids[0]] == "0 open · 0 in progress · 0 blocked")
        wire.play(Self.line(["event": "work", "projects": ["p1": [], "elsewhere": unsafe], "lists": [list: []]]))
        #expect(Self.workReading(session)?.top == "0 open · 0 in progress · 0 blocked")
        #expect(Self.workReading(session)?[Self.ids[0]] == "0 open · 0 in progress · 0 blocked")
    }

    @Test func ownershipIsNotFilledInFromAnIDOrAHiddenOrUnrelatedTeam() async throws {
        let list = "pi2:p-former"
        let work = Self.line(["event": "work", "lists": [list: [Self.workItem(1, "open")]]])
        let (session, wire) = try await Self.session(Self.projectEvent(9), work)
        for carries in [true, false] {
            wire.play(Self.event { index, row in
                if index == 0 {
                    if carries { row["ownedListId"] = list }
                    row["listNow"] = list
                }
                if index == 1 || index == 3 { row["listNow"] = list }
            })
            #expect(Self.workReading(session)?[Self.ids[0]] == (carries ? "1 open · 0 in progress · 0 blocked" : nil))
            #expect(Self.workReading(session)?[Self.ids[1]] == (carries ? "shares t-b53162's work list" : nil))
            #expect(Self.workReading(session)?[Self.ids[3]] == nil, "same list ID off the owner's path proves nothing")
        }
        wire.play(Self.event { index, row in
            if index == 0 { row["removedAt"] = 50 }
        })
        #expect(Self.workReading(session)?[Self.ids[1]] == nil)
        wire.play(Self.event { index, row in
            let otherList = "pi2:\(Self.ids[2])"
            if index < 2 { row["list"] = "above"; row["listNow"] = otherList }
            if index == 0 { row["above"] = Self.ids[1] }
            if index == 2 { row["list"] = "own"; row["listNow"] = otherList; row["above"] = "p1" }
        })
        #expect(Self.workReading(session)?[Self.ids[1]] == nil, "an owner outside a cyclic path is not a fallback")
        wire.play(#"{"event":"projects","projects":[]}"#)
        #expect(Self.workReading(session) == nil)
    }

    @Test func repositoryCountsNeedTheExactListingAndAnActualRead() async throws {
        let projectRepo = ["owner": "Acme", "name": "shop"]
        let list = "gh:acme/pixel"
        let (session, wire) = try await Self.session(Self.projectEvent(9, repository: projectRepo), Self.event { index, row in
            if index == 3 { row["listNow"] = "gh:acme/Shop" }
        })
        let issues = [Self.workItem(1, "open"), Self.workItem(2, "waiting"), Self.workItem(3, "in_progress")]
        let pulls = [Self.pull(4, "open", draft: true), Self.pull(5, "merged"), Self.pull(6, "closed")]
        var top: [String: Any] = ["state": "ok", "reading": true, "readAt": 1000, "repository": projectRepo,
                                  "issues": issues, "pulls": pulls, "unknown": [[String: Any]]()]
        var team = top
        team["repository"] = nil
        team["projectId"] = "p1"
        team["issues"] = [Self.workItem(1, "blocked")]
        func play(_ teamKey: String = "gh:acme/pixel") {
            wire.play(Self.line(["event": "github", "projects": ["p1": top], "lists": [teamKey: team]]))
        }
        play()
        #expect(Self.workReading(session)?.top == "1 open · 1 in progress · 0 blocked · 1 PR")
        #expect(Self.workReading(session)?[Self.ids[2]] == "0 open · 0 in progress · 1 blocked · 1 PR")
        #expect(Self.workReading(session)?[Self.ids[3]] == "shares Orchestrator's work list")
        play("gh:Acme/pixel")
        #expect(Self.workReading(session)?[Self.ids[2]] == nil, "the listing key is exact even though repo identity folds case")
        team["projectId"] = "other"
        top["readAt"] = NSNull()
        play()
        #expect(Self.workReading(session)?.top == nil && Self.workReading(session)?[Self.ids[2]] == nil)
        team["projectId"] = "p1"
        team["pulls"] = nil
        top["readAt"] = 1000
        top["repository"] = ["owner": "acme", "name": "old"]
        play()
        #expect(Self.workReading(session)?.top == nil && Self.workReading(session)?[Self.ids[2]] == nil)
        top["repository"] = projectRepo
        top["state"] = "unreachable"
        play()
        #expect(Self.workReading(session)?.top == nil, "a troubled read is not silently reported as a current total")
        top["state"] = "ok"
        top["pulls"] = [["number": 1e30, "title": "Bad ID", "state": "open"]]
        team["pulls"] = []
        play()
        #expect(Self.workReading(session)?.top == nil)
        #expect(Self.workReading(session)?[Self.ids[2]] == "0 open · 0 in progress · 1 blocked · 0 PR")
        wire.play(Self.projectEvent(9, repository: ["owner": "acme", "name": "pixel"]))
        #expect(Self.workReading(session)?[Self.ids[2]] == nil, "a conflicting claim at the top must not count twice")
    }

    @Test func repeatedWorkIDsCountOnceAndConflictingStatesHideTheTotal() async throws {
        let list = "pi2:\(Self.ids[0])"
        let repo = ["owner": "acme", "name": "shop"]
        let (session, wire) = try await Self.session(Self.projectEvent(9, repository: repo), Self.event())
        func screen() -> TeamsScreenReading? { TeamsScreenReading("p1", in: session) }
        func local(_ rows: [[String: Any]]) {
            wire.play(Self.line(["event": "work", "lists": [list: rows]]))
        }
        func github(issues: [[String: Any]], pulls: [[String: Any]], readAt: Int = 1000) {
            wire.play(Self.line(["event": "github", "projects": ["p1": ["state": "ok", "readAt": readAt, "repository": repo,
                                                                        "issues": issues, "pulls": pulls]]]))
        }
        let open = Self.workItem(1, "open"), blocked = Self.workItem(1, "blocked")
        let pull = Self.pull(1, "open"), closed = Self.pull(1, "closed")
        local([open, open])
        github(issues: [blocked, blocked], pulls: [pull, pull])
        #expect(screen()?.leads.first?.activityLine == "idle · 1 open · 0 in progress · 0 blocked")
        #expect(screen()?.orchestrator.activityLine == "idle · 0 open · 0 in progress · 1 blocked · 1 PR")
        local([blocked, open])
        #expect(screen()?.leads.first?.activityLine == "idle")
        github(issues: [open, blocked], pulls: [pull])
        #expect(screen()?.orchestrator.activityLine == "idle")
        github(issues: [open], pulls: [pull, closed])
        #expect(screen()?.orchestrator.activityLine == "idle")
        github(issues: [], pulls: [], readAt: 0)
        #expect(screen()?.orchestrator.activityLine == "idle")
    }

    @Test func watcherCountsOnlyVisiblePersonFacingProposalsAndDoesNotAssertZero() async throws {
        let watcher = Self.ids[3]
        func proposal(_ id: String, _ state: String, project: String = "p1", by: String = Self.ids[3]) -> [String: Any] {
            ["id": id, "state": state, "projectId": project, "watcher": by, "agentId": "api", "conversationId": 40,
             "callId": "call-\(id)", "list": "pi2:p1", "title": "Outside title", "text": "", "sameAs": NSNull(), "at": 1]
        }
        let waiting = proposal("p1", "waiting")
        let proposals = [waiting, waiting, proposal("p2", "left"), proposal("p2", "left"), proposal("p3", "filed"),
                         proposal("p4", "waiting", project: "other"), proposal("p5", "left", by: Self.ids[0]),
                         proposal("p6", "future-state")]
        let (session, wire) = try await Self.session(Self.projectEvent(9))
        func play(_ route: String?, _ rows: [[String: Any]]?) throws {
            var frame = Self.object(Self.event { index, row in
                if index == 3 {
                    row["watcher"] = ["why": ["reads outside text"]]
                    row["lookOver"] = "person"
                    row["lookOverActive"] = route
                }
            })
            var projects = try #require(frame["projects"] as? [String: [String: Any]])
            projects["p1"]?["proposals"] = rows
            frame["projects"] = projects
            wire.play(Self.line(frame))
        }
        func row() throws -> TeamsScreenRow {
            try #require(TeamsScreenReading("p1", in: session)?.leads.first { $0.id == watcher })
        }
        try play("person", proposals)
        #expect(try row().activityLine == "asleep · 2 left for you")
        #expect(try row().spokenLine.hasSuffix("watcher, 2 left for you, today —"))
        session.connection = .outOfReach(lastSeen: nil)
        #expect(try row().itsWork == "2 left for you")
        try play("turn", proposals)
        #expect(try row().activityLine == "asleep · 1 left for you")
        try play(nil, [waiting])
        #expect(try row().activityLine == "asleep", "the configured route isn't the effective route")
        try play("person", [waiting])
        #expect(try row().activityLine == "asleep · 1 left for you", "a waiting-only preview can prove a visible row")
        try play("person", [])
        #expect(try row().activityLine == "asleep", "an empty preview doesn't prove a total of zero")
        try play("person", nil)
        #expect(try row().activityLine == "asleep")
    }

    private static func workReading(_ session: AppSession) -> TeamsWorkReading? {
        guard let (project, teams) = TeamsShown.screen("p1", in: session) else { return nil }
        return TeamsWorkReading(project: project, tree: teams.visibleProject(project.id), engine: session.engine)
    }

    private static func workItem(_ id: Int, _ state: String) -> [String: Any] {
        ["id": id, "state": state, "title": "Work item \(id)", "text": "", "tier": NSNull(), "takenBy": NSNull(),
         "notes": [[String: Any]](), "result": NSNull(), "filedBy": ["kind": "person"],
         "createdAt": 1, "updatedAt": 2, "closedAt": NSNull()]
    }

    private static func pull(_ number: Int, _ state: String, draft: Bool = false) -> [String: Any] {
        ["number": number, "state": state, "title": "Pull \(number)", "url": "https://example.com/pull/\(number)",
         "head": "patch", "base": "main", "author": "sample", "draft": draft, "checks": "none", "mergeable": "unknown",
         "failingChecks": [[String: Any]](), "findings": [[String: Any]](), "openedBy": NSNull(), "work": NSNull()]
    }

    // MARK: - Lead row commands

    @Test func rowCommandsOpenOnlyACurrentConversationAndStopOnlyItsOwnWork() async throws {
        let activity = Self.nowActivity([
            Self.nowRun(21, team: Self.ids[0]), Self.nowRun(51, team: Self.ids[0]),
            Self.nowRun(22, team: Self.ids[0]), // Web's earlier conversation.
            Self.nowRun(40, team: Self.ids[3], status: "waiting"), Self.nowRun(42, team: Self.ids[3]),
        ])
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents, activity, Self.event())
        let rows = try #require(TeamsScreenReading("p1", in: session)).leads
        let commands = rows.map { TeamsRowCommands(row: $0, projectID: "p1", session: session) }
        #expect(commands.map(\.openConversation) == [.conversation(21), nil, nil, .conversation(40)])
        #expect(commands.map { $0.stopOffer?.conversation } == [21, nil, nil, nil])
        let before = wire.requests.count
        #expect(try await Self.draws(NavigationStack { TeamsView(projectID: "p1") }, session: session))
        #expect(wire.requests.count == before, "drawing the rows must not send a request")

        let stop = try #require(commands[0].stopOffer)
        #expect(await commands[0].stop(stop) == nil)
        let request = try #require(wire.requests.dropFirst(before).first)
        #expect(wire.requests.count == before + 1)
        #expect(request.method == "abort")
        #expect(request.params.keys.sorted() == ["id"] && request.params["id"] as? Int == 21)

        let refusal = "This conversation cannot be stopped."
        wire.refusals["abort"] = refusal
        #expect(await commands[0].stop(stop) == refusal)

        wire.play(Self.nowActivity([Self.nowRun(51, team: Self.ids[0]), Self.nowRun(22, team: Self.ids[0])]))
        #expect(commands[0].openConversation == .conversation(21), "an idle lead still opens")
        #expect(commands[0].stopOffer == nil, "neither a sub-chat nor an earlier conversation enables Stop")
        _ = await commands[0].stop(stop)
        #expect(wire.sent("abort").count == 2)
    }

    @Test func aStaleMenuCannotActOnAReplacedConversationOrHiddenLead() async throws {
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents, Self.activity, Self.event())
        let row = try #require(TeamsScreenReading("p1", in: session)?.leads.first)
        let commands = TeamsRowCommands(row: row, projectID: "p1", session: session)
        let stop = try #require(commands.stopOffer)

        wire.play(Self.nowActivity([Self.nowRun(40), Self.nowRun(21)]))
        #expect(commands.stopOffer?.conversation == 21, "the same conversation has a later run")
        _ = await commands.stop(stop)
        #expect(wire.sent("abort").isEmpty, "the old menu cannot stop the later run")
        wire.play(Self.activity)

        for event in [
            Self.event { if $0 == 0 { $1["conversation"] = 41 } },
            Self.event { if $0 == 0 { $1["removedAt"] = 50 } },
            Self.event(teams: []),
            Self.event(preview: false),
        ] {
            wire.play(event)
            #expect(commands.openConversation == nil)
            #expect(commands.stopOffer == nil)
            _ = await commands.stop(stop)
        }
        wire.play(Self.event())
        wire.play(#"{"event":"projects","projects":[]}"#)
        #expect(!TeamsMoreRow.shows("p1", in: session) && TeamsScreenReading("p1", in: session) == nil)
        #expect(commands.openConversation == nil && commands.stopOffer == nil, "a stale teams event cannot keep the menu alive")
        _ = await commands.stop(stop)
        wire.play(Self.projectEvent(9))
        let release = TeamsRowCommands(row: row, projectID: "p1", session: session, development: false)
        #expect(release.openConversation == nil && release.stopOffer == nil)
        _ = await release.stop(stop)
        #expect(wire.sent("abort").isEmpty)
    }

    @Test func stopIsBoundToTheLiveChannelButTheKeptConversationStillOpens() async throws {
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents, Self.activity, Self.event())
        let row = try #require(TeamsScreenReading("p1", in: session)?.leads.first)
        let commands = TeamsRowCommands(row: row, projectID: "p1", session: session)
        let stop = try #require(commands.stopOffer)

        session.connection = .outOfReach(lastSeen: nil)
        #expect(commands.openConversation == .conversation(21))
        #expect(commands.stopOffer == nil)
        #expect(await commands.stop(stop) == ConversationMenuRequests.notOnItsConnection)
        session.connection = .connected(.home)

        let detached = TeamsRowCommands(row: row, projectID: "p1", session: session, attachedNow: { false })
        #expect(detached.stopOffer == nil, "the phone link can lose the Mac before the session reflects it")
        #expect(await detached.stop(stop) == ConversationMenuRequests.notOnItsConnection)

        let replacement = TeamsWire()
        session.start(replacement, as: .connected(.home))
        #expect(await Wait.until { session.engine.status == .connected })
        replacement.play(Self.projectEvent(9))
        replacement.play(Self.event())
        replacement.play(Self.activity)
        #expect(commands.stopOffer != nil, "a new menu can Stop on the replacement channel")
        #expect(await commands.stop(stop) == ConversationMenuRequests.notOnItsConnection)
        #expect(wire.sent("abort").isEmpty && replacement.sent("abort").isEmpty)
    }

    /// `abort { id }` names only the conversation, and the Mac stops whatever it runs when the request arrives: the phone
    /// alone checks that it is the lead and the run it drew. Each case keeps the conversation, and the run's start, as
    /// they were when Stop was offered, so only the lead or the kind of run differs.
    @Test func stopNeedsTheSameLeadAndAWorkingRunOfItsOwnKind() async throws {
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents, Self.activity, Self.event())
        let row = try Self.webRow(session)
        let commands = TeamsRowCommands(row: row, projectID: "p1", session: session)
        let stop = try #require(commands.stopOffer)
        #expect(stop.conversation == 21 && stop.since == 1)

        // Another lead now holds the same team and the same conversation: the menu drawn for Web's lead does neither.
        wire.play(Self.event { if $0 == 0 { $1["lead"] = "web-2" } })
        let changed = try Self.webRow(session)
        #expect(changed.id == row.id && changed.conversation == 21 && changed.team.lead == "web-2")
        #expect(session.engine.activity.contains { $0.conversationId == 21 && $0.status == "working" && $0.since == stop.since })
        #expect(commands.openConversation == nil && commands.stopOffer == nil)
        _ = await commands.stop(stop)
        #expect(wire.sent("abort").isEmpty, "the earlier offer cannot stop the new lead's conversation")
        wire.play(Self.event())

        // In the lead's own conversation, at the same start: a chat answering, a wait for a provider's limit, a run of
        // another project.
        let limit: [String: Any] = ["kind": "rate_limit", "since": 1, "until": 2, "told": false, "refusals": 1, "provider": "Anthropic"]
        let runs: [(run: [String: Any], read: (ActivityRun) -> Bool)] = [
            (Self.nowRun(21, chat: true), { $0.chat == true }),
            (Self.nowRun(21).merging(["limit": limit]) { _, new in new }, { $0.limit != nil }),
            (Self.nowRun(21, project: "p2"), { $0.projectId == "p2" }),
        ]
        for (run, read) in runs {
            wire.play(Self.nowActivity([run]))
            let seen = try #require(session.engine.activity.first)
            #expect(session.engine.activity.count == 1 && seen.conversationId == 21 && seen.status == "working")
            #expect(seen.since == stop.since && read(seen), "the run as the case means it, not an event left unread")
            #expect(commands.openConversation == .conversation(21))
            #expect(commands.stopOffer == nil)
            _ = await commands.stop(stop)
        }
        #expect(wire.sent("abort").isEmpty)

        // The same run of the lead's own kind offers Stop again, with the same start: only the kind differed above.
        wire.play(Self.nowActivity([Self.nowRun(21)]))
        #expect(commands.stopOffer?.conversation == 21 && commands.stopOffer?.since == stop.since)
        #expect(wire.sent("abort").isEmpty)
    }

    @Test func aPausedLeadOffersNoStopAndAnEarlierOfferSendsNothing() async throws {
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents, Self.activity, Self.event())
        let row = try Self.webRow(session)
        let commands = TeamsRowCommands(row: row, projectID: "p1", session: session)
        let stop = try #require(commands.stopOffer)

        for by in ["person", "all"] {
            wire.play(Self.event { if $0 == 0 { $1["paused"] = ["at": 51, "by": by] } })
            let paused = try Self.webRow(session)
            #expect(paused.marks == ["paused"] && paused.conversation == 21)
            #expect(session.engine.activity.contains { $0.conversationId == 21 && $0.status == "working" && $0.since == stop.since },
                    "its run is still reported working")
            #expect(commands.openConversation == .conversation(21), "a paused lead still opens")
            #expect(commands.stopOffer == nil)
            #expect(TeamsRowCommands(row: paused, projectID: "p1", session: session).stopOffer == nil, "nor does a menu drawn now")
            _ = await commands.stop(stop)
        }
        #expect(wire.sent("abort").isEmpty)

        wire.play(Self.event())
        #expect(commands.stopOffer?.conversation == 21, "resumed, the same run offers Stop again")
        #expect(wire.sent("abort").isEmpty)
    }

    /// Web's row, the first in the visible tree as it is now.
    private static func webRow(_ session: AppSession) throws -> TeamsScreenRow {
        _ = try #require(TeamsShown.project("p1", in: session))
        return try #require(TeamsScreenReading("p1", in: session)?.leads.first)
    }

    // MARK: - Hand-offs open

    @Test func handoffsShowOnlyOpenRowsAndTheSuppliedCounts() async throws {
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents)
        let rows = [
            Self.handoff("h1", at: 1000),
            Self.handoff("h2", at: 2000, state: "blocked", earlier: 7),
            Self.handoff("h10", at: 2000),
            Self.handoff("h3", at: 3000, state: "done"),
            Self.handoff("h4", at: 4000, state: "future-state"),
            Self.handoff("h5", at: 5000, to: "unresolved"),
        ]
        wire.play(Self.handoffEvent(rows, omitted: 31))
        let reading = try #require(Self.handoffReading(session))
        #expect(reading.rows.map(\.id) == ["h2", "h10", "h1"], "keep the wire's order at equal opening times")
        #expect(reading.rows.map(\.heading) == ["h2 · Orchestrator → Web", "h10 · Orchestrator → Web", "h1 · Orchestrator → Web"])
        #expect(reading.rows.map(\.blocked) == [true, false, false])
        #expect(reading.rows.map(\.earlier) == ["7 earlier messages", nil, nil], "not inferred from thread ids or filtered rows")
        #expect(reading.rows.map(\.report) == [nil, "no report yet", "no report yet"], "an incomplete preview cannot prove no report")
        #expect(reading.more == "and 31 more")

        session.connection = .outOfReach(lastSeen: nil)
        #expect(Self.handoffReading(session)?.more == "and 31 more")
        let requestsBeforeDrawing = wire.requests.map(\.method)
        #expect(try await Self.draws(NavigationStack { TeamsView(projectID: "p1") }, session: session))
        #expect(wire.requests.map(\.method) == requestsBeforeDrawing)
        #expect(Self.handoffReading(session, development: false) == nil)

        let filtered = Array(rows.suffix(3))
        wire.play(Self.handoffEvent(filtered, omitted: 31))
        let omissionsOnly = try #require(Self.handoffReading(session))
        #expect(omissionsOnly.rows.isEmpty && omissionsOnly.more == "and 31 more")
        wire.play(Self.handoffEvent(filtered, omitted: 0))
        #expect(Self.handoffReading(session) == nil, "filtered rows are not omissions from the wire part")
        wire.play(Self.event()) // A Mac from before the bounded part was sent.
        #expect(Self.handoffReading(session) == nil)
        var off = Self.object(Self.handoffEvent(rows, omitted: 31))
        off["preview"] = false
        wire.play(Self.line(off))
        #expect(Self.handoffReading(session) == nil)
    }

    @Test func anAttributedHandoffClaimDoesNotBecomeEvidence() async throws {
        var handoff = Self.handoff("h8", at: 2000)
        handoff["thread"] = ["m0", "m1", "m2", "m3"]
        handoff["messages"] = [
            Self.object(#"{"id":"m0","kind":"message","text":"Check the build","textBy":"agent","at":2000,"given":null}"#),
            Self.object(#"{"id":"m1","kind":"report","text":"First report","textBy":"agent","outcome":"blocked","at":3000,"given":null}"#),
            Self.object(#"{"id":"m2","kind":"report","text":"Second report","textBy":"agent","outcome":"progress","at":3000,"given":null}"#),
            Self.object(#"{"id":"m3","kind":"ask","text":"How is it going?","textBy":"agent","at":4000,"given":null}"#),
        ]
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents, Self.handoffEvent([handoff], omitted: 0))
        let preview = try #require(Self.handoffReading(session)?.rows.first)
        let when = Date(timeIntervalSince1970: 3).formatted(.dateTime.hour().minute())
        #expect(preview.title == "Check the build" && preview.from == "Orchestrator")
        #expect(preview.opened == Date(timeIntervalSince1970: 2))
        #expect(preview.report == "Web reports progress at \(when)", "the last report in thread order wins even at equal times")
        #expect(preview.earlier == nil)
        #expect(preview.evidence.isEmpty, "no observations before piece 22")

        handoff["evidence"] = [
            Self.object(#"{"ref":{"list":"gh:acme/code","number":7},"state":"open","pulls":[{"list":"gh:acme/code","number":9,"merged":false,"checks":"failed"}],"at":5000}"#),
            Self.object(#"{"ref":{"list":"pi2:p1","number":8},"state":"done","pulls":[],"at":null}"#),
            Self.object(#"{"ref":{"list":"pi2:p1","number":9},"state":"unknown","pulls":[],"at":null}"#),
        ]
        wire.play(Self.handoffEvent([handoff], omitted: 0))
        let observed = try #require(Self.handoffReading(session)?.rows.first)
        let seenAt = Date(timeIntervalSince1970: 5).formatted(.dateTime.hour().minute())
        #expect(observed.report == preview.report)
        #expect(observed.evidence == [
            "pi² saw at \(seenAt): acme/code #7 open; PR #9 not merged; checks failed",
            "pi² saw this when it was last listed",
            "pi² has no verified listing for this item.",
        ])
        let stale = try #require(Self.handoffReading(session, now: Date(timeIntervalSince1970: 86_406))?.rows.first)
        #expect(stale.evidence.first == "pi² saw this when it was last listed")
    }

    @Test func handoffsNameLocalEvidenceFromTheProjectAndTeamLists() async throws {
        let now = Date(timeIntervalSince1970: 90_000)
        let dayAgo = 3_600_000
        let fresh = 89_940_000
        let ahead = 90_060_000
        func time(_ milliseconds: Int) -> String {
            Date(timeIntervalSince1970: Double(milliseconds) / 1000).formatted(.dateTime.hour().minute())
        }
        let projectList = "pi2:p1"
        let teamList = "pi2:\(Self.ids[0])"
        let refs: [[String: Any]] = [
            ["list": projectList, "number": 7], ["list": teamList, "number": 7],
            ["list": teamList, "number": 8], ["list": projectList, "number": 9],
        ]
        var handoff = Self.handoff("h11", at: 2000, state: "blocked")
        handoff["refs"] = refs
        handoff["evidence"] = [
            ["ref": refs[0], "state": "done", "pulls": [], "at": dayAgo],
            ["ref": refs[1], "state": "in_progress", "pulls": [], "at": fresh],
            ["ref": refs[2], "state": "waiting", "pulls": [], "at": ahead],
            ["ref": refs[3], "state": "blocked", "pulls": [], "at": dayAgo - 1],
        ] as [[String: Any]]
        let tree = Self.event(teams: [0, 1, 3]) { index, row in
            if index == 0 { row["confirmedName"] = "Web platform" }
        }
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents,
                                                    Self.handoffEvent([handoff], omitted: 0, tree: tree))
        let row = try #require(Self.handoffReading(session, now: now)?.rows.first)
        #expect(row.heading == "h11 · Orchestrator → Web platform")
        #expect(row.blocked && row.report == "no report yet", "item state is not the hand-off's state or a lead's report")
        let expected = [
            "pi² saw at \(time(dayAgo)): Project list #7 done",
            "pi² saw at \(time(fresh)): Web platform #7 in progress",
            // A time ahead of this clock proves no fresh listing, on the Mac as here.
            "pi² saw this when it was last listed",
            "pi² saw this when it was last listed",
        ]
        #expect(row.evidence == expected)
        session.connection = .outOfReach(lastSeen: nil)
        #expect(Self.handoffReading(session, now: now)?.rows.first?.evidence == expected)
        #expect(wire.sent("teams.list").isEmpty)
    }

    @Test func anAgentsOwnNameHeadsARowButNeverNamesAListPiSaw() async throws {
        let now = Date(timeIntervalSince1970: 90_000)
        let refs: [[String: Any]] = [["list": "pi2:\(Self.ids[0])", "number": 7], ["list": "pi2:\(Self.ids[3])", "number": 8]]
        var handoff = Self.handoff("h11", at: 2000)
        handoff["refs"] = refs
        handoff["evidence"] = [
            ["ref": refs[0], "state": "open", "pulls": [], "at": 89_940_000],
            ["ref": refs[1], "state": "done", "pulls": [], "at": 90_000_000],
        ] as [[String: Any]]
        // Web's lead agent calls itself what pi² calls the project's own list; Web has no confirmed name.
        let spoof = Self.line(["event": "agents", "agents": [
            ["id": "web", "name": "Project list", "color": "blue", "description": "", "instructions": "", "access": "ask",
             "delegates": [String](), "createdAt": 1, "projectId": "p1"],
        ]])
        let (session, wire) = try await Self.session(Self.projectEvent(9), spoof, Self.handoffEvent([handoff], omitted: 0))
        let named = try #require(Self.handoffReading(session, now: now)?.rows.first)
        let at = Date(timeIntervalSince1970: 89_940).formatted(.dateTime.hour().minute())
        let seenNow = now.formatted(.dateTime.hour().minute())
        let expected = ["pi² saw at \(at): \(Self.ids[0]) #7 open", "pi² saw at \(seenNow): API #8 done"]
        #expect(named.heading == "h11 · Orchestrator → Project list", "the heading's fallback is unchanged")
        #expect(named.evidence == ["pi² saw at \(at): \(Self.ids[0]) #7 open", "pi² saw at \(seenNow): pi2:\(Self.ids[3]) #8 done"],
                "a lead not on the board keeps the sent ref")

        wire.play(Self.handoffEvent([handoff], omitted: 0, tree: Self.event { index, row in
            if index == 3 { row["confirmedName"] = "API" }
        }))
        wire.play(Self.line(["event": "agents", "agents": [[String: Any]]()]))
        let unnamed = try #require(Self.handoffReading(session, now: now)?.rows.first)
        #expect(unnamed.heading == "h11 · Orchestrator → t-b53162")
        #expect(unnamed.evidence == expected, "a confirmed name, else the id; never a profile name")
        #expect(wire.sent("teams.list").isEmpty)
    }

    @Test func handoffsDoNotUseLeadsOutsideTheProjectsBoard() async throws {
        let tree = Self.event(teams: [0, 1, 3]) { index, row in
            if index == 1 { row["projectId"] = "p2" }
            if index == 3 { row["removedAt"] = 50 }
        }
        var foreignProject = Self.handoff("h4", at: 4000)
        foreignProject["projectId"] = "p2" // Both endpoints would otherwise resolve.
        var foreignSender = Self.handoff("h5", at: 5000)
        foreignSender["from"] = Self.ids[1]
        let rows = [Self.handoff("h1", at: 1000), Self.handoff("h2", at: 2000, to: Self.ids[1]),
                    Self.handoff("h3", at: 3000, to: Self.ids[3]), foreignProject, foreignSender]
        let (session, _) = try await Self.session(Self.projectEvent(9), Self.agents,
                                                 Self.handoffEvent(rows, omitted: 2, tree: tree))
        let reading = try #require(Self.handoffReading(session))
        #expect(reading.rows.map(\.heading) == ["h1 · Orchestrator → Web"])
        #expect(reading.more == "and 2 more")
    }

    @Test func aBoundedThreadDoesNotSupplyMissingWordsOrObservations() async throws {
        var handoff = Self.handoff("h12", at: 1000, earlier: 1)
        handoff["title"] = ""
        let refs: [[String: Any]] = [["list": "pi2:p1", "number": 7]]
        handoff["refs"] = refs
        handoff["thread"] = (1...21).map { "m\($0)" }
        handoff["messages"] = (2...21).map { index -> [String: Any] in
            ["id": "m\(index)", "kind": "ask", "text": "How is it going?", "textBy": "agent", "at": index * 1000, "given": NSNull()]
        }
        let listing = Self.line(["event": "work", "projects": ["p1": [Self.workItem(7, "done")]]])
        let (session, _) = try await Self.session(Self.projectEvent(9), Self.agents, listing,
                                                 Self.handoffEvent([handoff], omitted: 0))
        let row = try #require(Self.handoffReading(session)?.rows.first)
        #expect(row.earlier == "1 earlier message")
        #expect(row.title.isEmpty && row.report == nil && row.evidence.isEmpty,
                "neither the thread preview nor today's work list supplies the missing title, report or evidence")
        #expect(Self.handoffReading(session)?.more == nil)
    }

    private static func handoff(_ id: String, at: Int, state: String = "open", to: String = ids[0], earlier: Int = 0) -> [String: Any] {
        ["id": id, "projectId": "p1", "from": "p1", "to": to, "title": "Check the build", "titleBy": "agent",
         "refs": [[String: Any]](), "state": state, "thread": ["m5"], "createdAt": at, "updatedAt": at,
         "closedAt": state == "done" ? at as Any : NSNull(), "earlierMessages": earlier, "messages": [[String: Any]]()]
    }

    private static func handoffEvent(_ rows: [[String: Any]], omitted: Int, tree: String? = nil) -> String {
        var frame = object(tree ?? event(teams: [0]))
        var projects = frame["projects"] as? [String: [String: Any]] ?? [:]
        projects["p1"]?["handoffs"] = ["rows": rows, "omitted": omitted]
        frame["projects"] = projects
        return line(frame)
    }

    private static func handoffReading(_ session: AppSession, development: Bool = TeamsShown.development,
                                       now: Date = Date(timeIntervalSince1970: 100)) -> TeamHandoffReading? {
        TeamsShown.project("p1", in: session, development: development).flatMap { project in
            TeamHandoffReading(project, projectID: "p1", now: now, agentName: { session.engine.agent($0)?.name })
        }
    }

    // MARK: - Now by team

    @Test func nowGroupsPinnedRunsInTreeOrderWithoutMovingUnresolvedRuns() async throws {
        let activity = Self.nowActivity([
            Self.nowRun(40, team: Self.ids[3], status: "waiting"),
            Self.nowRun(50), // The lead's sub-chat, with no pin. Neither its root nor its agent places it.
            Self.nowRun(21, team: Self.ids[0]),
            Self.nowRun(51, team: Self.ids[0]),
            Self.nowRun(52, team: "t-unseen"),
            Self.nowRun(53, team: Self.ids[2]), // Removed team.
            Self.nowRun(54, team: "p1"), // Pinned to the top, still at project level.
            Self.nowRun(55, team: Self.ids[0], project: "p2"),
            Self.nowRun(56, team: Self.ids[0], chat: true),
            Self.nowRun(57, team: Self.ids[1]),
        ])
        let need = #"{"event":"needs","items":[{"id":"n1","kind":"question","projectId":"p1","conversationId":40,"rootConversationId":40,"title":"","rootTitle":"","blocking":false,"createdAt":1,"question":"Which build?","askedIn":{"team":"\#(Self.ids[3])","line":"API","watcher":false}}]}"#
        var projectJSON = HubRecordingTransport.projectJSON(conversation: 9)
        projectJSON["id"] = "p1"
        let projects = Self.line(["event": "projects", "projects": [projectJSON]])
        let (session, wire) = try await Self.session(Self.agents, projects, activity, need, Self.event { index, row in
            if index == 0 { row["confirmedName"] = "Web platform" }
            if index == 1 { row["paused"] = ["at": 51, "by": "team"] }
            if index == 2 { row["removedAt"] = 50 }
        })
        let reading = try #require(Self.nowReading(session))
        #expect(reading.projectRuns.map(\.id) == [50, 52, 53, 54])
        #expect(reading.groups.map(\.id) == [Self.ids[0], Self.ids[1], Self.ids[3]])
        #expect(reading.groups.map(\.name) == ["Web platform", "Interfaces", "API"])
        #expect(reading.groups.map(\.state) == ["working", "paused with its team", "working"])
        #expect(reading.groups.map(\.spoken) == ["Web platform, working", "Interfaces, paused with its team", "API, working"])
        #expect(reading.groups.map { $0.runs.map(\.id) } == [[21, 51], [57], [40]])
        #expect(reading.groups[0].runs.last?.runsAs == "api", "the pin wins over today's membership and agent")
        #expect(reading.groups.last?.runs.first?.status == "waiting", "the existing waiting row is retained")

        session.connection = .outOfReach(lastSeen: nil)
        #expect(Self.nowReading(session)?.groups.map(\.id) == reading.groups.map(\.id))
        let requests = wire.requests.map(\.method)
        let project = try #require(session.engine.hubProject("p1"))
        #expect(try await Self.draws(List { HubProjectSections(project: project, showsWakeSwitch: true) }, session: session))
        #expect(wire.requests.map(\.method) == requests, "drawing the groups sends nothing")
    }

    @Test func nowStaysFlatWithoutVisibleTeamPinsOrOutsideThePreview() async throws {
        let oldActivity = Self.nowActivity([Self.nowRun(50), Self.nowRun(21)])
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.agents, oldActivity)
        #expect(Self.nowReading(session) == nil)
        wire.play(Self.event())
        #expect(Self.nowReading(session) == nil, "an older Mac sends no pin, even for the lead itself")
        #expect(session.engine.hubRuns("p1").map(\.id) == [50, 21])

        wire.play(Self.nowActivity([Self.nowRun(50), Self.nowRun(21, team: Self.ids[0])]))
        #expect(Self.nowReading(session)?.groups.first?.name == "Web")
        #expect(Self.nowReading(session, development: false) == nil)
        var off = Self.object(Self.event())
        off["preview"] = false
        wire.play(Self.line(off))
        #expect(Self.nowReading(session) == nil, "even an off event that still carries rows is ignored")
        wire.play(Self.event(teams: [1, 2, 3]))
        #expect(Self.nowReading(session) == nil, "a pin that no longer resolves is back at the project level")
        #expect(session.engine.hubRuns("p1").map(\.id) == [50, 21])
    }

    private static func nowRun(_ id: Int, team: String? = nil, project: String = "p1", status: String = "working",
                               chat: Bool = false) -> [String: Any] {
        var run: [String: Any] = ["conversationId": id, "rootConversationId": id == 50 || id == 51 ? 21 : id,
                                  "projectId": project, "title": "Run \(id)", "runsAs": id == 51 ? "api" : "web",
                                  "status": status, "chat": chat]
        run["teamId"] = team
        return run
    }

    private static func nowActivity(_ runs: [[String: Any]]) -> String {
        line(["event": "activity", "runs": runs.enumerated().map { index, run in
            run.merging(["since": index + 1]) { _, since in since }
        }])
    }

    private static func nowReading(_ session: AppSession, development: Bool = TeamsShown.development) -> TeamsNowReading? {
        TeamsNowReading("p1", session: session, runs: session.engine.hubRuns("p1"), needs: session.engine.hubNeeds("p1"),
                        development: development)
    }

    // MARK: - The Settings switch

    @Test func settingsCopyStaysExactThroughThePhoneAlias() {
        #expect(TeamsPhoneWords.downgrade == "Do not open this data folder in a version from before teams. It cannot enforce watcher isolation; removing a watcher does not erase its retained history.")
        #expect(TeamsPhoneWords.beingBuilt == "Leads and teams are being built. You cannot make a lead or a team yet.")
        #expect(TeamsPhoneWords.turnOffMessage(leads: 1) == "1 lead is paused, its turns and checks stop, and nothing of teams is shown until you turn this on again. It comes back paused.")
    }

    @Test func theSwitchSendsOnlyAfterItsConfirmationAndReadsTheEvent() async throws {
        let (session, wire) = try await Self.session(Self.event(preview: false))
        let control = TeamsPreviewSwitch(session: session)
        #expect(control.shown && !control.isOn && control.available)
        // Turning it on widens from a phone: T58's line is under it.
        #expect(control.widens)

        // Turned on: 28's confirmation, and nothing sent until it is confirmed.
        let onOffer = try #require(control.offer(true))
        let ask = try #require(onOffer.ask)
        #expect(ask == .turnOn)
        #expect(ask.title == "Turn On Teams?" && ask.button == "Turn On")
        #expect(ask.message == "Each project's Orchestrator is offered the team tool, to propose a lead to you. Nothing else changes until you make a lead. Do not open this data folder in a version from before teams: it cannot enforce watcher isolation.")
        try await Task.sleep(for: .milliseconds(100))
        #expect(wire.sent("teams.setPreview").isEmpty)

        await control.send(onOffer)
        await control.send(onOffer) // The same confirmation cannot be used twice, even before the event changes.
        let sent = wire.sent("teams.setPreview")
        #expect(sent.count == 1)
        #expect(sent.first?.keys.sorted() == ["on"] && sent.first?["on"] as? Bool == true, "exactly { on: true }")
        // The reply alone changes nothing: the switch reads the event.
        #expect(!TeamsPreviewSwitch(session: session).isOn)
        wire.play(Self.event())
        #expect(TeamsPreviewSwitch(session: session).isOn)
        #expect(!TeamsPreviewSwitch(session: session).widens)

        // Turned off while leads exist: the count of every lead, and nothing sent until confirmed.
        let offOffer = try #require(TeamsPreviewSwitch(session: session).offer(false))
        let off = try #require(offOffer.ask)
        #expect(off == .turnOff(leads: 4))
        #expect(off.title == "Turn Off Teams?" && off.button == "Turn Off")
        #expect(off.message == "4 leads are paused, their turns and checks stop, and nothing of teams is shown until you turn this on again. They come back paused.")
        try await Task.sleep(for: .milliseconds(100))
        #expect(wire.sent("teams.setPreview").count == 1)
        await TeamsPreviewSwitch(session: session).send(offOffer)
        #expect(wire.sent("teams.setPreview").last?.keys.sorted() == ["on"] && wire.sent("teams.setPreview").last?["on"] as? Bool == false)
        #expect(TeamsPreviewSwitch(session: session).isOn, "still on until the event says otherwise")

        // Off with no lead: no question; send the same request.
        wire.play(Self.event(teams: []))
        let withoutLeads = try #require(control.offer(false))
        #expect(withoutLeads.ask == nil)
        await control.send(withoutLeads)
        #expect(wire.sent("teams.setPreview").count == 3)
        #expect(wire.sent("teams.setPreview").last?["on"] as? Bool == false)
    }

    @Test func previewOffersCannotCrossToAReplacementChannel() async throws {
        for leads in [[0], []] {
            let event = Self.event(teams: leads)
            let (session, original) = try await Self.session(event)
            let control = TeamsPreviewSwitch(session: session)
            let old = try #require(control.offer(false))
            #expect(old.ask == (leads.isEmpty ? nil : .turnOff(leads: 1)))

            let replacement = TeamsWire()
            session.start(replacement, as: .connected(.home), live: true)
            // EngineKit announces its open conversations on connection; the preview must add nothing to that.
            #expect(await Wait.until { replacement.sent("conversations.shown").count == 1 })
            replacement.play(event)
            await control.send(old)
            #expect(original.sent("teams.setPreview").isEmpty)
            #expect(replacement.requests.map(\.method) == ["conversations.shown"])

            let fresh = try #require(control.offer(false))
            replacement.play(event) // An identical frame does not change the committed reading.
            await control.send(fresh)
            #expect(replacement.requests.map(\.method) == ["conversations.shown", "teams.setPreview"])
        }
    }

    /// #1405: a new tap on a replacement connection is offered only once that connection, ready and live, has sent its own
    /// `teams` event. Until then the switch shows the reading kept from before, a line played before ready or on a
    /// transport that is not live among them, and offers nothing, though the channel's own gates already pass.
    @Test func aNewTapOnAReplacementWaitsForThatConnectionsOwnTeamsEvent() async throws {
        for leads in [[0], []] {
            let event = Self.event(teams: leads)
            let (session, original) = try await Self.session(event)
            let control = TeamsPreviewSwitch(session: session)
            // Positive control: on the first connection, once its own event came, a tap is offered.
            #expect(control.available && control.offer(false) != nil)

            // A transport not connected as live (the kept copy's, the demo's, a replay's, a stand-in's) never gives one.
            let notLive = TeamsWire()
            session.start(notLive, as: .connected(.home))
            #expect(await Wait.until { notLive.sent("conversations.shown").count == 1 })
            notLive.play(event)
            #expect(ConversationMenuRequests.channel(in: session) === notLive && TeamsShown.reachesTheMac(session))
            #expect(control.shown && control.isOn && !control.reachable && !control.available && control.offer(false) == nil)

            let replacement = TeamsWire()
            session.start(replacement, as: .connected(.home), live: true)
            replacement.play(event) // Before ready: no connection's own line.
            #expect(await Wait.until { replacement.sent("conversations.shown").count == 1 })
            // The channel's gates alone would pass, and the switch shows the kept reading.
            #expect(ConversationMenuRequests.channel(in: session) === replacement && TeamsShown.reachesTheMac(session))
            #expect(session.engine.teams != nil && session.engine.teamsThisConnection == nil)
            #expect(control.shown && control.isOn && !control.widens)
            #expect(!control.reachable && !control.available && control.offer(false) == nil)

            // Positive control: its own event, ready and live, and the same tap is offered and sent there alone.
            replacement.play(event)
            let fresh = try #require(control.offer(false))
            #expect(fresh.ask == (leads.isEmpty ? nil : .turnOff(leads: 1)))
            #expect(control.reachable && control.available)
            await control.send(fresh)
            #expect(original.sent("teams.setPreview").isEmpty && notLive.sent("teams.setPreview").isEmpty)
            #expect(replacement.requests.map(\.method) == ["conversations.shown", "teams.setPreview"])

            // A Release build offers nothing, on fresh evidence too.
            replacement.play(Self.event(teams: leads))
            #expect(TeamsPreviewSwitch(session: session, development: false).offer(false) == nil)
        }
    }

    /// #1405: a pending tap, with a confirmation or without, ends when this connection's `teams` stops reading (a
    /// malformed `teams` event, or a line that is no envelope at all), even if the same valid event comes again before it
    /// is spent; the switch then shows the kept reading and offers nothing until the event reads again. A malformed event
    /// of another kind is no `teams` line, and leaves both as they were.
    @Test func aPendingOfferEndsWhenThisConnectionsTeamsStopsReading() async throws {
        let unreadable = [#"{"event":"teams","preview":"yes","projects":{}}"#, #"{"event":"teams","#, "not a line of the engine"]
        for leads in [[0], []] {
            let event = Self.event(teams: leads)
            for line in unreadable {
                let (session, wire) = try await Self.session(event)
                let control = TeamsPreviewSwitch(session: session)
                let pending = try #require(control.offer(false))
                #expect(pending.ask == (leads.isEmpty ? nil : .turnOff(leads: 1)))
                wire.play(line)
                #expect(session.engine.teams != nil && session.engine.teamsThisConnection == nil)
                #expect(control.shown && control.isOn && !control.available && control.offer(false) == nil)
                wire.play(event) // The same valid value again.
                #expect(session.engine.teamsThisConnection != nil && session.engine.teamsThisConnection == session.engine.teams)
                await control.send(pending)
                #expect(wire.sent("teams.setPreview").isEmpty, "pending across an unreadable line: \(line)")

                // Positive control: a new tap on the event as it reads again is sent, once.
                let again = try #require(control.offer(false))
                await control.send(again)
                #expect(wire.sent("teams.setPreview").count == 1)
            }

            // Control: a malformed event of another kind the client knows leaves this connection's reading and the tap.
            let (session, wire) = try await Self.session(event)
            let control = TeamsPreviewSwitch(session: session)
            let pending = try #require(control.offer(false))
            let reading = session.engine.teamsThisConnection
            wire.play(#"{"event":"wakes","items":"none"}"#)
            #expect(reading != nil && session.engine.teamsThisConnection == reading && control.available)
            await control.send(pending)
            #expect(wire.sent("teams.setPreview").count == 1, "a malformed wakes event is not a teams line")
        }
    }

    @Test func previewOffersExpireWhenTheEventChanges() async throws {
        let (session, wire) = try await Self.session(Self.event(teams: [0]))
        let control = TeamsPreviewSwitch(session: session)
        #expect(control.offer(true) == nil, "already on")

        // Same count but a different lead, a different count, no leads, or already off.
        for changed in [Self.event(teams: [1]), Self.event(teams: [0, 1]), Self.event(teams: []), Self.event(preview: false)] {
            wire.play(Self.event(teams: [0]))
            let offer = try #require(control.offer(false))
            wire.play(changed)
            await control.send(offer)
        }

        let turnOn = try #require(control.offer(true))
        wire.play(Self.event())
        wire.play(Self.event(preview: false))
        await control.send(turnOn)

        wire.play(Self.event(teams: []))
        let immediate = try #require(control.offer(false))
        #expect(immediate.ask == nil)
        wire.play(Self.event(teams: [0]))
        await control.send(immediate)
        #expect(wire.sent("teams.setPreview").isEmpty, "off now needs a confirmation")
    }

    @Test func previewOffersExpireOnCancellationOrADropBeforeTheSessionFollows() async throws {
        let (session, wire) = try await Self.session(Self.event(preview: false))
        let attachment = PreviewAttachment()
        let control = TeamsPreviewSwitch(session: session, attachedNow: { attachment.attached })
        let dismissed = try #require(control.offer(true))
        dismissed.cancel()
        await control.send(dismissed)

        let queued = try #require(control.offer(true))
        let task = Task { await control.send(queued) }
        task.cancel()
        await task.value
        await control.send(queued) // A cancelled task cannot leave behind a reusable offer.

        let disconnected = try #require(control.offer(true))
        attachment.attached = false
        #expect(!control.reachable && control.offer(true) == nil)
        attachment.attached = true
        await control.send(disconnected)
        #expect(wire.sent("teams.setPreview").isEmpty, "an offer cannot survive a drop even if the same transport resumes")
    }

    @Observable fileprivate final class PreviewAttachment {
        var attached = true
    }

    @Test func aRefusalIsShownAsTheEngineWordedIt() async throws {
        let (session, wire) = try await Self.session(Self.event())
        let refusal = "Leads cannot be put away in this version, so the teams preview stays on while this Mac has any."
        wire.refusals["teams.setPreview"] = refusal
        let control = TeamsPreviewSwitch(session: session)
        await control.send(try #require(control.offer(false)))
        #expect(TeamsPreviewSwitch(session: session).problem == refusal)
        #expect(TeamsPreviewSwitch(session: session).isOn)
    }

    @Test func outOfReachTheSwitchNeedsTheMac() async throws {
        let (session, wire) = try await Self.session(Self.projectEvent(9), Self.event(preview: false))
        let control = TeamsPreviewSwitch(session: session)
        for connection: AppSession.Connection in [.outOfReach(lastSeen: nil), .connecting] {
            let offer = try #require(control.offer(true))
            session.connection = connection
            // Shown from the kept copy, as it was, and unavailable: a request teams add goes only on the live channel.
            #expect(control.shown && !control.reachable && !control.available && control.offer(true) == nil)
            await control.send(offer)
            session.connection = .connected(.home)
            await control.send(offer)
        }
        #expect(wire.sent("teams.setPreview").isEmpty)
        session.connection = .outOfReach(lastSeen: nil)

        // The kept copy's tree still reads, as every screen reads it out of reach.
        wire.play(Self.event())
        #expect(TeamsMoreRow.shows("p1", in: session))
    }

    // MARK: - Drawing

    /// Draws `view` in a window of a phone's size, and says whether it drew anything: more than one colour.
    static func draws(_ view: some View, session: AppSession) async throws -> Bool {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        window.rootViewController = UIHostingController(rootView: view.environment(session))
        window.isHidden = false
        defer { window.isHidden = true }
        window.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(150))
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        guard let data = image.cgImage?.dataProvider?.data as Data? else { return false }
        return Set(stride(from: 0, to: data.count, by: 4 * 97).map { data[$0..<min($0 + 3, data.count)] }).count > 1
    }
}

/// Pictures of the scaffold for the owner (#1405), into the folder `PI2_SHOTS` names (`TEST_RUNNER_PI2_SHOTS=<folder>`),
/// drawn with `PairingShots.shoot`: the Teams screen with three leads, one paused and one a watcher; the Settings switch
/// with its line; both confirmations; and the switch out of reach.
@MainActor
@Suite(.serialized, .enabled(if: TestPlaces.shots != nil, "PI2_SHOTS names no folder"))
struct TeamsScreenShots {
    @Test func theScaffold() async throws {
        let (session, _) = try await TeamsScreenTests.session(
            TeamsScreenTests.projectEvent(9), TeamsScreenTests.agents, TeamsScreenTests.activity, TeamsScreenTests.needs,
            TeamsScreenTests.event(teams: [0, 1, 2]) { index, row in
                if index == 1 { row["paused"] = ["at": 51, "by": "person"] }
                if index == 2 {
                    row["watcher"] = ["why": ["it has the tool server Mail"]]
                    row["confirmedName"] = "Feedback"
                }
            })
        try await PairingShots.shoot("teams-screen") {
            NavigationStack { TeamsView(projectID: "p1") }.environment(session)
        }

        let (settings, _) = try await TeamsScreenTests.session(TeamsScreenTests.event(preview: false))
        try await PairingShots.shoot("teams-switch", [.light, .dark]) { Form { TeamsPreviewSection() }.environment(settings) }
        try await PairingShots.shoot("teams-turn-on", [.light]) { Form { TeamsPreviewSection(asking: .turnOn) }.environment(settings) }
        try await PairingShots.shoot("teams-turn-off", [.light]) { Form { TeamsPreviewSection(asking: .turnOff(leads: 3)) }.environment(settings) }

        let (refused, wire) = try await TeamsScreenTests.session(TeamsScreenTests.event())
        wire.refusals["teams.setPreview"] = "Leads cannot be put away in this version, so the teams preview stays on while this Mac has any."
        let control = TeamsPreviewSwitch(session: refused)
        await control.send(try #require(control.offer(false)))
        try await PairingShots.shoot("teams-switch-refused", [.light]) { Form { TeamsPreviewSection() }.environment(refused) }

        settings.connection = .outOfReach(lastSeen: Date(timeIntervalSinceNow: -40 * 60))
        try await PairingShots.shoot("teams-switch-out-of-reach", [.light]) { Form { TeamsPreviewSection() }.environment(settings) }
    }
}

/// A stand-in for the Mac: keeps every request a screen sends, answers each with `refusals[method]` as the engine's
/// error or an empty result, and hands the client the lines a test plays as if the engine had sent them.
@MainActor
final class TeamsWire: EngineTransport {
    var refusals: [String: String] = [:]
    private(set) var requests: [(method: String, params: [String: Any])] = []
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?

    func sent(_ method: String) -> [[String: Any]] {
        requests.filter { $0.method == method }.map(\.params)
    }

    func play(_ line: String) {
        handler?(.received(Data((line + "\n").utf8)))
    }

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        Task { @MainActor [weak self] in self?.handler?(.ready) }
    }

    func send(_ data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? Int, let method = object["method"] as? String else { return }
        requests.append((method, object["params"] as? [String: Any] ?? [:]))
        let answer: [String: Any] = refusals[method].map { ["id": id, "error": $0] } ?? ["id": id, "result": [String: Any]()]
        let line = String(decoding: (try? JSONSerialization.data(withJSONObject: answer)) ?? Data(), as: UTF8.self)
        Task { @MainActor [weak self] in self?.play(line) }
    }

    func cancel() { handler = nil }
}
