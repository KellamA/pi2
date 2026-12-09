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
        let data = Data(#"{"description":"Read","arguments":[{"name":"page","type":"integer","required":false,"default":1},{"name":"bad-type","type":"future","required":false},{"name":"bad-description","type":"string","required":true,"description":null},{"name":"last","type":"any","required":true}]}"#.utf8)
        guard case .device(let help) = try ToolDefinitionReply.decode(from: data, audience: .device),
              case .properties(let args) = help.arguments else { Issue.record("missing device help"); return }
        #expect(args.map(\.name) == ["page", "last"] && args.first?.description == nil && args.first?.required == false)
        #expect(throws: DecodingError.self) { try ToolDefinitionReply.decode(from: data, audience: .mac) }
        for depth in [0, 11] {
            #expect(throws: DecodingError.self) { try device.decode(TeamReply.Depth.self, from: Data("{\"depth\":\(depth)}".utf8)) }
        }
        #expect(try device.decode(TeamReply.Depth.self, from: Data(#"{"depth":10}"#.utf8)).depth == 10)
    }

    private var frame: String {
        #""projectId":"p","agentId":null,"agentName":null,"conversationId":1,"rootConversationId":1,"title":"Conversation","rootTitle":"Root","blocking":false,"createdAt":1"#
    }

    @Test func toolAndWorkTitlesAndRequiredSpecs() throws {
        for (kind, spec) in [("toolCheck", #""server":"S","definition":{"description":"Read","readOnly":true,"inputSchema":{}},"spec":{"serverId":"s","tool":"read","arguments":{},"wakeForExisting":false}"#),
                             ("workWake", #""spec":{"list":"t","events":["itemOpened"]}"#)] {
            let base = #""teamId":"t","lead":"a","wakeupId":"u","words":"Words","every":10,"tell":"fired""#
            func row(_ id: String, _ suffix: String) -> String {
                "{\"id\":\"\(id)\",\"kind\":\"\(kind)\",\"revision\":1,\(frame),\(base)\(suffix)}"
            }
            let rows = [row("first", ",\(spec),\"wakeupTitle\":\"Wake\""), row("partial", ",\"partHidden\":true"),
                        row("wrong-type", ",\(spec),\"wakeupTitle\":3"), row("title-only", ",\(spec)"),
                        row("missing-spec", kind == "toolCheck" ? ",\"wakeupTitle\":\"Wake\",\"server\":\"S\"" : ",\"wakeupTitle\":\"Wake\""),
                        row("last", ",\(spec),\"wakeupTitle\":\"Wake\"")]
            let cards = try device.decode(NeedItemsEvent.self, from: Data("{\"items\":[\(rows.joined(separator: ","))]}".utf8)).items
            #expect(cards.map(\.id) == ["first", "partial", "wrong-type", "title-only", "missing-spec", "last"])
            #expect(cards.first?.teamPayload?.isWhole == true && cards.last?.teamPayload?.isWhole == true)
            #expect(cards[2].teamPayload == nil && cards[3].teamPayload == nil && cards[4].teamPayload?.isWhole == false)
            #expect(cards[1].title == "Conversation" && cards[1].teamPayload?.isWhole == false)
            switch cards[1].teamPayload?.details {
            case .toolCheck(let check, nil, nil, nil), .workWake(let check, nil): #expect(check.wakeupTitle == nil)
            default: Issue.record("withheld tool/work title or spec was synthesized")
            }
        }
    }

    @Test func malformedNestedDraftAndCheckValuesAreNotWhole() throws {
        func whole(_ kind: String, _ suffix: String) throws -> Bool? {
            try device.decode(NeedItem.self, from: Data("{\"id\":\"n\",\"kind\":\"\(kind)\",\"revision\":1,\(frame),\(suffix)}".utf8)).teamPayload?.isWhole
        }
        let wake = #"{"kind":"future","title":"W","words":"W","tell":"fired","on":true,"every":1}"#
        let draft = #""projectId":"p","above":"t","lead":{"agentId":"a"}"#
        for invalid in [#""template":"future""#, #""template":"blank","workers":[{"role":"future","name":"W","job":"J"}]"#,
                        "\"template\":\"blank\",\"wakeups\":[\(wake)]"] {
            #expect(try whole("teamLead", "\"input\":{\(draft),\(invalid)}") == false)
        }
        for fields in [#"{"lookOver":"future"}"#, #"{"startsFresh":{"every":"month"}}"#] {
            #expect(try whole("teamSettings", "\"teamId\":\"t\",\"fields\":\(fields)") == false)
        }
        #expect(try whole("teamPlanItem", #""teamId":"t","change":{"target":"t","field":"name","before":null}"#) == false)
        let base = #""teamId":"t","lead":"a","wakeupId":"u","wakeupTitle":"Wake","words":"Words""#
        let command = #""folder":"/demo","spec":{"command":"echo example","when":"changed","variables":[]}"#
        for invalid in ["\"every\":0,\"tell\":\"fired\",\(command)", "\"every\":5,\"tell\":\"future\",\(command)",
                        #""every":5,"tell":"fired","folder":"/demo","spec":{"command":"echo example","when":"future","variables":[]}"#,
                        #""every":5,"tell":"fired","folder":"/demo","spec":{"command":"echo example","when":"changed","variables":["A","A"]}"#] {
            #expect(try whole("commandCheck", "\(base),\(invalid)") == false)
        }
        for (tell, events) in [("found", #""itemOpened""#), ("fired", #""future""#), ("fired", #""itemOpened","itemOpened""#)] {
            #expect(try whole("workWake", "\(base),\"every\":1,\"tell\":\"\(tell)\",\"spec\":{\"list\":\"t\",\"events\":[\(events)]}") == false)
        }
    }

    @Test func readyPlanRequiresKnownCompleteComparison() throws {
        func ready(_ field: String, _ after: String, mark: String = "") throws -> Bool {
            try device.decode(TeamPlanRow.self, from: Data("""
                {"plan":"pl","action":"set","projectId":"p","target":"t","revision":1,"expiresAt":1,"ready":true,
                 "changes":[{"target":"t","field":"\(field)","before":null,"after":\(after)\(mark)}],"items":[]}
                """.utf8)).ready
        }
        #expect(try ready("folder", #""/demo""#))
        #expect(try !ready("future", "null"))
        #expect(try !ready("move", #"{"switches":{"merge":false},"folder":null,"list":"t","read":[],"file":[],"note":[],"ownerActions":[]}"#))
        #expect(try !ready("release", "null", mark: #", "widens":true"#))
    }

    @Test func malformedLegacyNeedDoesNotEraseReachRuleOrLimit() throws {
        let rows = [#""id":"reach","kind":"reach","change":{"summary":"More reach"}"#,
                    #""id":"bad","kind":"rule","binds":7"#,
                    #""id":"rule","kind":"rule","binds":"everyone","text":"Rule","why":"Reason""#,
                    #""id":"limit","kind":"limit","start":{"title":"Run","task":"Build"},"limit":{"reason":"Daily limit"}"#]
        let items = try device.decode(NeedItemsEvent.self, from: Data("{\"event\":\"needs\",\"items\":[\(rows.map { "{\(frame),\($0)}" }.joined(separator: ","))]}".utf8)).items
        #expect(items.map(\.id) == ["reach", "rule", "limit"])
        #expect(items[0].change?.summary == "More reach" && items[0].short == "More reach")
        #expect(items[1].binds == .everyone && items[1].text == "Rule" && items[1].why == "Reason")
        #expect(items[2].limit?.reason == "Daily limit" && items[2].short == "Held back by the limit: Run: Build")
        #expect(items.allSatisfy { $0.teamPayload == nil })
    }
}
