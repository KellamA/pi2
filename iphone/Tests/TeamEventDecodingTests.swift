import EngineKit
import Foundation
import PiModels
import Testing
@testable import pi2

struct TeamEventDecodingTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    @Test func deviceCapabilityUsesOnlyPositiveSafeIntegers() throws {
        for (value, expected) in [("1", 1), ("2", 2), ("9007199254740991", 9_007_199_254_740_991),
                                  ("9007199254740992", nil), ("true", nil), ("false", nil), ("1.5", nil),
                                  ("0", nil), ("-1", nil), ("\"1\"", nil), ("null", nil), ("{}", nil)] {
            let info = try decode(TeamsCapability.self, "{\"sideChat\":7,\"teams\":\(value)}")
            #expect(info.level == expected && info.previewSwitchGone == (expected != nil), "\(value)")
        }
        let legacy = try decode(TeamsCapability.self, #"{"sideChat":3}"#)
        #expect(legacy.level == nil && !legacy.previewSwitchGone)
    }

    @MainActor @Test func deviceReadsLibraryAndActivityWithoutRetainingOwnData() throws {
        let session = AppSession().engine
        let transport = TeamEventTransport()
        session.connect(transport)
        transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)
        transport.play(#"{"event":"library","conversations":[{"id":1,"title":"Review","updatedAt":0,"busy":false,"lookOver":{"watcher":"t-watch"},"readOnly":["previewOff","lookOver","futureFence"]},{"id":2,"title":"Current","updatedAt":0,"busy":false,"lead":{"teamId":"t-live","current":true},"team":"t-live"},{"id":3,"title":"Wrong shape","updatedAt":0,"busy":false,"lead":{"teamId":"t-live"},"team":[],"readOnly":{}}],"archived":[{"id":4,"title":"Removed","archivedAt":0,"subChats":0,"lead":{"teamId":"t-old","current":false},"readOnly":["removedLead","earlierLead"]}]}"#)
        #expect(session.teams?.preview == false)
        #expect(session.conversations.map(\.id) == [1, 2, 3])
        let review = try #require(session.conversations.first)
        #expect(review.lookOver?.watcher == "t-watch" && review.lead == nil && review.team == nil)
        #expect(review.readOnly == [.previewOff, .lookOver, .unknown("futureFence")])
        #expect(session.conversations.first { $0.id == 2 }?.lead?.current == true)
        #expect(session.conversations.first { $0.id == 2 }?.team == "t-live")
        let bad = try #require(session.conversations.last)
        #expect(bad.lead == nil && bad.team == nil && bad.readOnly == nil)
        #expect(session.archived.first?.lead?.current == false && session.archived.first?.team == nil)
        #expect(session.archived.first?.readOnly == [.removedLead, .earlierLead])
        transport.play(#"{"event":"activity","runs":[{"conversationId":2,"rootConversationId":2,"title":"Current","status":"running","since":0,"teamId":"t-pinned"},{"conversationId":4,"rootConversationId":4,"title":"Old","status":"running","since":0}]}"#)
        #expect(session.activity.map(\.teamId) == ["t-pinned", nil])

        let mcp = #"{"event":"mcp","servers":[{"id":"s1","name":"Calendar","transport":"stdio","tools":[],"status":"ready"}],"ownData":{"s1":true}}"#
        let event = try decode(McpEvent.self, mcp)
        transport.play(mcp)
        #expect(event.ownData == nil && session.mcpServers == event.servers)
        #expect(!Mirror(reflecting: session).children.contains { $0.label == "_mcpOwnData" })
        #expect(session.lastError == nil)
    }

    @Test func projectedStateKeepsFencesWithoutInventingLineage() throws {
        let base = #"{"busy":false,"tools":[],"queued":[],"agent":{"access":"none"},"usage":{"cost":0,"tokens":0},"context":{"used":0},"compacting":false"#
        let state = try decode(ConversationState.self, base + #", "team":"","lookOver":{"watcher":"t-watch"},"readOnly":["previewOff","lookOver","removedLead","futureFence"]}"#)
        #expect(state.lead == nil && state.team == nil && state.lookOver?.watcher == "t-watch")
        #expect(state.readOnly == [.previewOff, .lookOver, .removedLead, .unknown("futureFence")])
        let malformed = try decode(ConversationState.self, base + #", "lookOver":{"watcher":null},"readOnly":["lookOver",{}]}"#)
        #expect(malformed.lookOver == nil && malformed.readOnly == nil)
    }

    @MainActor @Test func liveAndPagedTranscriptKeepTheSameProjectedLinksAndSafeLines() throws {
        let session = AppSession().engine
        let transport = TeamEventTransport()
        session.connect(transport)
        session.openConversation(2)
        let live = #"[{"id":12,"kind":"tool","name":"team","isError":false,"text":"Opened","details":{"handoff":"h2","message":"m2"}},{"id":13,"kind":"marker","text":"Delivered","outsideText":true,"data":{"items":[{"kind":"team","team":{"message":"m3","kind":"report","from":"t1","handoff":null,"text":"Given here","outcome":"blocked"}}]}},{"id":14,"kind":"marker","text":"These two leads have woken each other 10 times in an hour.","data":{"loop":{"kind":"exchange","notice":"l1"}}}]"#
        let state = #"{"busy":false,"tools":[],"queued":[],"agent":{"access":"none"},"usage":{"cost":0,"tokens":0},"context":{"used":0},"compacting":false}"#
        transport.play("{\"event\":\"conversation\",\"id\":2,\"reset\":true,\"earlier\":4,\"more\":true,\"items\":\(live),\"state\":\(state)}")
        let before = try #require(session.open[2]?.items)
        let older = live.replacingOccurrences(of: #""id":12"#, with: #""id":2"#)
            .replacingOccurrences(of: #""id":13"#, with: #""id":3"#)
            .replacingOccurrences(of: #""id":14"#, with: #""id":4"#)
        let withheld = #"{"id":5,"kind":"marker","text":"Visible safe line","outsideText":"true","details":{"wake":{"text":"Kept"}},"data":{"items":[{"kind":"team","team":{"message":"m4","kind":"message","from":"t1","text":"No handoff slot"}}],"loop":{"kind":"exchange","notice":false}}}"#
        transport.play("{\"event\":\"conversation.older\",\"id\":2,\"earlier\":0,\"more\":false,\"items\":\(older.dropLast()),\(withheld)]}")
        let after = try #require(session.open[2]?.items)
        #expect(after.map(\.id) == [2, 3, 4, 5, 12, 13, 14])
        #expect(before.first?.handoffLink?.handoff == "h2" && before.first?.handoffLink?.message == "m2")
        let wake = before.first { $0.id == 13 }
        #expect(wake?.outsideText == true && wake?.wakeLinks.first?.outcome == .blocked && wake?.wakeLinks.first?.text == "Given here")
        #expect(before.last?.loopLink?.notice == "l1")
        #expect(after.prefix(3).map(\.handoffLink) == before.map(\.handoffLink))
        #expect(after.prefix(3).map(\.wakeLinks) == before.map(\.wakeLinks))
        #expect(after.prefix(3).map(\.loopLink) == before.map(\.loopLink))
        let line = after.first { $0.id == 5 }
        #expect(line?.text == "Visible safe line" && line?.wakeLinks.isEmpty == true && line?.loopLink == nil && line?.outsideText == nil)
        #expect(line?.details?["wake"]?["text"] == .string("Kept"))
        #expect(session.lastError == nil)
    }

    @Test func projectedListsKeepNumbersScopedAndDoNotInventReadyRows() throws {
        let a = #"{"id":1,"title":"First list","text":"","state":"open","tier":null,"takenBy":null,"notes":[],"result":null,"filedBy":{"kind":"person"},"createdAt":1,"updatedAt":2,"closedAt":null}"#
        let b = a.replacingOccurrences(of: "First list", with: "Second list")
        let local = try decode(JSONValue.self, "{\"lists\":{\"a\":[\(a),{\"id\":2,\"title\":\"No state\"}],\"b\":[\(b)]}}")
        let work = WorkLists(local)
        #expect(work.lists?["a"]?.items.map(\.title) == ["First list"])
        #expect(work.lists?["b"]?.items.map(\.title) == ["Second list"])
        let issue = a.dropLast() + #", "authorTag":"outside"}"#
        func pull(_ number: Int, author: String, tag: String? = nil, draft: String = "false") -> String {
            let mark = tag.map { #", "authorTag":"\#($0)""# } ?? ""
            return """
                {"number":\(number),"title":"Pull","url":"https://example.com/pull/\(number)","head":"patch","base":"main",
                 "author":"\(author)","state":"open","draft":\(draft),"checks":"none","failingChecks":[],"mergeable":"unknown",
                 "findings":[],"openedBy":null,"work":null\(mark)}
                """
        }
        let legacy = pull(1, author: "outside")
        let pulls = [pull(1, author: "contributor", tag: "outside"), pull(2, author: "member"), pull(3, author: "another", tag: "futureTag")]
        let malformed = pull(1, author: "contributor", tag: "outside", draft: #""false""#)
        let github = try decode(JSONValue.self, """
            {"projects":{"legacy":{"state":"ok","reading":false,"issues":[],"pulls":[\(legacy)],"unknown":[]}},
             "lists":{"repo":{"projectId":"p","state":"unreachable","error":"GitHub could not be reached.","reading":false,"issues":[\(issue)],"pulls":[\(pulls.joined(separator: ","))],"unknown":[]},
                      "wrongReading":{"projectId":"p","state":"ok","reading":0,"issues":[],"pulls":[],"unknown":[]},
                      "missingPulls":{"projectId":"p","state":"ok","reading":false,"issues":[],"unknown":[]},
                      "badPull":{"projectId":"p","state":"ok","reading":false,"issues":[],"pulls":[\(malformed)],"unknown":[]}}}
            """)
        let reading = GitHubWorkLists(github)
        let oldPull = try #require(reading.projects["legacy"]?.pulls.first)
        #expect(oldPull.author == "outside" && oldPull.authorTag == nil)
        #expect(reading.lists?.count == 1 && reading.lists?["badPull"] == nil)
        let repo = try #require(reading.lists?["repo"])
        #expect(repo.projectId == "p")
        #expect(repo.work.error == "GitHub could not be reached.")
        #expect(repo.work.issues.first?.authorTag == "outside")
        #expect(repo.work.pulls.map(\.author) == ["contributor", "member", "another"])
        #expect(repo.work.pulls.map(\.authorTag) == ["outside", nil, "futureTag"])
    }
}

@MainActor
private final class TeamEventTransport: EngineTransport {
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) { self.handler = handler }
    func send(_ data: Data) {}
    func cancel() { handler = nil }
    func play(_ line: String) { handler?(.received(Data((line + "\n").utf8))) }
}
