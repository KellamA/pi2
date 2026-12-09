import Foundation
import PiModels
import Testing

/// The shared models are decoded on iOS as the engine sends them (docs/iphone.md section 8): a conversation's summary,
/// as `conversations` and `conversation.created` carry it, with a value of every JSON kind in `JSONValue`.
struct PiModelsOnIOSTests {
    @Test func conversationSummaryDecodes() throws {
        let json = Data("""
            {"id": 42, "title": "Sidebar badges", "updatedAt": 1763740800000, "busy": true, "agentId": "orchestrator",
             "createdAt": 1763737200000, "parent": 7, "projectId": "pi2", "orchestrator": "current", "someLaterField": [1, 2]}
            """.utf8)
        let summary = try JSONDecoder().decode(ConversationSummary.self, from: json)
        #expect(summary.id == 42)
        #expect(summary.title == "Sidebar badges")
        #expect(summary.updatedAt == 1_763_740_800_000)
        #expect(summary.busy)
        #expect(summary.agentId == "orchestrator")
        #expect(summary.parent == 7)
        #expect(summary.projectId == "pi2")
        #expect(summary.orchestrator == "current")
        #expect(summary.chat == nil)
    }

    @Test func projectedTeamsDoNotFillInWithheldParts() throws {
        let payload = Data(#"""
            {"preview":true,"projects":{"p":{"depth":3,"answerQuestions":false,"members":{},"topPaused":false,
            "teams":[{"id":"t-b531621d-f6d3-48d4-8ce2-183ff63edb8b","projectId":"p","lead":"a","above":"p","conversation":null,"earlier":[],
            "list":"future-list","withoutAsking":{},"effective":{},"madeBy":{"kind":"future-origin","project":"not-a-join"},
            "createdAt":1,"updatedAt":1,"level":1,"listNow":"pi2:p","folderNow":null,"watcher":null}]}}}
            """#.utf8)
        let project = try #require(JSONDecoder().decode(TeamsEvent.self, from: payload).projects["p"])
        let team = try #require(project.teams.first)
        #expect(project.topPaused == false)
        #expect(project.removed == nil && project.loops == nil && project.releases == nil && project.spend == nil && project.adoptions == nil)
        #expect(team.conversation == nil && team.folderNow == nil && team.watcher == nil)
        #expect(team.sharedFiles == nil && team.sharedWithYou == nil && team.ownedListId == nil)
        #expect(team.list == .named("future-list") && team.madeBy.kind == "future-origin" && team.madeBy.project == nil)
        #expect(TeamWords.name(of: team, leadName: "Profile") == "Profile")
        #expect(TeamWords.confirmedName(of: team) == "t-b531621d-f6d3-48d4-8ce2-183ff63edb8b")
    }

    @Test func teamWordsFollowTheCommonStateOrder() throws {
        func hold(_ reason: String, until: Int? = nil) throws -> String? {
            let json = Data("{\"conversationId\":1,\"why\":\"\(reason)\",\"until\":\(until.map(String.init) ?? "null")}".utf8)
            return TeamWords.hold(try JSONDecoder().decode(WakeHold.self, from: json)) { $0 == 50 ? "15:30" : "unexpected" }
        }
        let limit = try hold("limit", until: 50)
        #expect(limit == "held: the project's limit until 15:30")
        #expect(try hold("cap", until: 50) == "held: woken 30 times this hour, until 15:30")
        #expect(try hold("budget") == "held: today's budget")
        #expect(try hold("stopped") == "held: you stopped it")
        #expect(try hold("paused") == nil && hold("future-hold") == nil && hold("limit") == nil)
        #expect(TeamWords.state(pausedBy: "preview", working: true, needs: true, held: limit, watcher: true) == "paused while teams were off")
        #expect(TeamWords.state(pausedBy: "future-pause", working: true, needs: true) == "paused")
        #expect(TeamWords.state(working: true, needs: true, held: limit, watcher: true) == "working")
        #expect(TeamWords.state(working: false, needs: true, held: limit, watcher: true) == "needs you")
        #expect(TeamWords.state(working: false, needs: false, held: limit, watcher: true) == limit)
        #expect(TeamWords.state(working: false, needs: false, watcher: true) == "asleep")
        #expect(TeamWords.state(working: false, needs: false) == "idle")
        #expect(TeamWords.switchTitle("makeAgents") == "Make and change agents")
        #expect(TeamWords.switchTitle("answerQuestions", top: true) == "Answer its own sub-chats' questions for you")
        #expect(TeamWords.switchTitle("future-switch") == "future-switch")
    }

    @Test func jsonValueKeepsEveryKind() throws {
        let json = Data(#"{"s": "π²", "n": 1.5, "b": false, "z": null, "a": [1, "two"], "o": {"k": true}}"#.utf8)
        let value = try JSONDecoder().decode(JSONValue.self, from: json)
        let again = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
        #expect(value == again)
    }
}
