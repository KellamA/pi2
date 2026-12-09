import Foundation
import PiModels
import Testing

struct TeamPlanDecodingTests {
    private let device = TeamWireAudience.device.decoder()

    @Test func deviceCardSeparatesCheckTitleFromConversation() throws {
        let frame = #""kind":"commandCheck","projectId":"p","conversationId":1,"rootConversationId":1,"title":"Conversation","rootTitle":"Root","agentId":null,"agentName":null,"blocking":false,"createdAt":1,"revision":0"#
        let check = #""teamId":"t","lead":"a","wakeupId":"u","words":"Check words","every":5,"tell":"fired","folder":"/example","spec":{"command":"echo example","variables":[],"when":"nonempty"}"#
        let data = Data("""
            {"items":[{"id":"whole",\(frame),\(check),"wakeupTitle":"Wake"},
            {"id":"bad","kind":"toolCheck"}, {"id":"missing",\(frame),\(check)},
            {"id":"partial",\(frame),"partHidden":true,"words":"Visible"}, {"id":"status",\(frame)}]}
            """.utf8)
        let cards = try device.decode(NeedItemsEvent.self, from: data).items
        #expect(cards.map(\.id) == ["whole", "missing", "partial", "status"])
        let whole = try #require(cards.first)
        guard case .commandCheck(let card, "/example", let spec?) = whole.teamPayload?.details else {
            Issue.record("whole check did not decode"); return
        }
        #expect(whole.title == "Conversation" && whole.rootTitle == "Root" && whole.words == nil)
        #expect(whole.teamPayload?.isWhole == true && whole.revision == 0 && card.wakeupTitle == "Wake" && spec.command == "echo example")
        #expect(cards.first { $0.id == "missing" }?.teamPayload == nil && cards.first { $0.id == "status" }?.teamPayload == nil)
        let partial = try #require(cards.first { $0.id == "partial" }?.teamPayload)
        guard case .commandCheck(let visible, nil, nil) = partial.details else { Issue.record("partial promoted to whole"); return }
        #expect(!partial.isWhole && visible.wakeupTitle == nil && visible.words == "Visible")
    }

    @Test func planKeepsTypedMoveAndDoesNotInferReadiness() throws {
        let data = Data(#"""
            {"plan":"pl","action":"set","projectId":"p","target":"t","revision":2,"expiresAt":1,"ready":true,"partHidden":true,
             "changes":[{"target":"t","field":"move","before":null,
                         "after":{"switches":{"merge":false},"folder":null,"list":"l","read":["l"],"file":[],"note":[],"ownerActions":[]}},
                        {"target":"t","field":"move","before":null,
                         "after":{"switches":{},"list":"l","read":[],"file":[],"note":[],"ownerActions":[]}},
                        {"target":"t","field":"adoption","after":{"sourceProject":"src","destinationProject":"p","kind":"schedule","id":"s","from":"a","to":"b","held":true}},
                        {"target":"t","field":"release","before":null,"after":{"id":"r","teamId":"t","ref":{"list":"l","number":1},"state":"pending"}}],"items":[]}
            """#.utf8)
        let plan = try device.decode(TeamPlanRow.self, from: data)
        #expect(!plan.ready && plan.knownAction == .set && plan.changes.map(\.field) == ["move", "adoption", "release"])
        guard case .value(.move(let move)) = plan.changes.first?.after,
              case .value(.adoption(let adoption)) = plan.changes.dropFirst().first?.after,
              case .value(.release(let release)) = plan.changes.last?.after else { Issue.record("lost a typed comparison"); return }
        #expect(move.folder == nil && move.switches["merge"] == false && move.read == ["l"])
        #expect(adoption.held == true && adoption.from == "a" && release.ref.number == 1)
    }

    @Test func selectorNeverFallsBackToDefinition() throws {
        let definition = Data(#"{"description":"Read","readOnly":true,"inputSchema":{"default":"not help"}}"#.utf8)
        #expect(throws: DecodingError.self) { try ToolDefinitionReply.decode(from: definition, audience: .device) }
        let data = Data(#"{"description":"Read","arguments":[{"name":"page","type":"integer","required":false,"default":1}]}"#.utf8)
        guard case .device(let help) = try ToolDefinitionReply.decode(from: data, audience: .device),
              case .properties(let args) = help.arguments else { Issue.record("missing device help"); return }
        #expect(args.map(\.name) == ["page"] && args.first?.description == nil && args.first?.required == false)
        #expect(throws: DecodingError.self) { try ToolDefinitionReply.decode(from: data, audience: .mac) }
    }
}
