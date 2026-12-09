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
        let state = try decode(ConversationState.self, base + #", "lookOver":{"watcher":"t-watch"},"readOnly":["previewOff","lookOver","removedLead","futureFence"]}"#)
        #expect(state.lead == nil && state.team == nil && state.lookOver?.watcher == "t-watch")
        #expect(state.readOnly == [.previewOff, .lookOver, .removedLead, .unknown("futureFence")])
        let malformed = try decode(ConversationState.self, base + #", "lookOver":{"watcher":null},"readOnly":["lookOver",{}]}"#)
        #expect(malformed.lookOver == nil && malformed.readOnly == nil)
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
