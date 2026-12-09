import Foundation
import PiModels

func checkTeamPlans() {
    do {
        let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-plans.jsonl")
        let lines = try String(contentsOf: fixture, encoding: .utf8).split(separator: "\n").map { Data($0.utf8) }
        let mac = TeamWireAudience.mac.decoder()
        let items = try mac.decode(NeedItemsEvent.self, from: lines[0]).items
        guard items.map(\.id) == ["decision", "lead", "settings", "item", "command", "tool", "work", "look", "removal", "rule", "partial", "status", "future"],
              items[0].words == true, items[0].forPerson == true, items[0].askedIn?.line == "Web › Forge",
              items[0].choices?.first?.id == "c1", items[1...9].allSatisfy({ $0.teamPayload?.isWhole == true }),
              case .teamLead(let draft?, nil) = items[1].teamPayload?.details,
              case .new(name: "New", job: "Review", model: let model?) = draft.lead, model.modelId == "demo-1",
              draft.fields?.folder == .some(.null), draft.fields?.startsFresh == .some(.null), draft.fields?.watcherTools == [],
              draft.workers?.first?.role == "reviewer", draft.wakeups?.map({ $0?.kind }) == ["command", nil, "work"],
              draft.wakeups?[0]?.spec == nil, draft.wakeups?[2]?.spec?.events == ["itemOpened"],
              case .teamSettings("web", let fields?, nil) = items[2].teamPayload?.details,
              fields.folder == .omitted, fields.startsFresh == .omitted, fields.watcherTools == nil,
              fields.withoutAsking?["merge"] == false, fields.sharedFiles?.first?.readers == ["ui"],
              case .teamPlanItem("web", let change?) = items[3].teamPayload?.details,
              change.after == .value(.flag(true)), change.widens == true, items[3].change == nil,
              case .commandCheck(let command, "/demo", let commandSpec?) = items[4].teamPayload?.details,
              items[4].title == "Conversation", command.wakeupTitle == "Check", command.words == "Check words",
              items[4].words == nil, commandSpec.variables == ["EXAMPLE"], commandSpec.when == "changed",
              case .toolCheck(let tool, "Server", let definition?, let toolSpec?) = items[5].teamPayload?.details,
              tool.wakeupTitle == "Tool", definition.inputSchema["type"] == .string("object"), toolSpec.arguments["page"] == .number(1),
              case .workWake(let work, let workSpec?) = items[6].teamPayload?.details, work.wakeupTitle == "Work", workSpec.list == "web",
              case .lookOver("q", "feedback", 8, "web", let ref?, "Report", "Outside text") = items[7].teamPayload?.details,
              ref.number == 9, case .teamRemoval("web", "Reason") = items[8].teamPayload?.details,
              case .teamRule("web", 9, "Rule", nil) = items[9].teamPayload?.details, items[9].revision == 4,
              case .commandCheck(let partial, nil, nil) = items[10].teamPayload?.details,
              partial.words == "Safe words", partial.wakeupTitle == nil, items[10].teamPayload?.isWhole == false,
              items[11].revision == 6, items[11].teamPayload == nil,
              items[12].kind == "futureCheck", items[12].teamPayload == nil, items[12].forPerson == nil
        else { fail("team cards must keep variant, frame, omitted fields and ordered valid neighbours") }

        let plan = try mac.decode(TeamPlanRow.self, from: lines[1])
        guard plan.action == "future", plan.knownAction == nil, !plan.ready,
              plan.changes.map(\.field) == ["folder", "withoutAsking.future", "endedHandoff", "depth"],
              plan.changes[0].before == .null, plan.changes[0].after == .omitted, plan.changes[0].widens == nil,
              plan.changes[1].after == .value(.unrecognized), plan.changes[2].after == .value(.text("h1")),
              plan.changes[2].widens == nil, plan.changes[3].after == .value(.depth(4)), plan.changes[3].widens == false,
              plan.items.map(\.state) == ["waiting", "future"] else { fail("team plan comparison, order or future tag changed") }
        guard case .mac(let definition) = try ToolDefinitionReply.decode(from: lines[2], audience: .mac), definition.readOnly,
              case .device(let help) = try ToolDefinitionReply.decode(from: lines[2], audience: .device), help.arguments == .noHelp
        else { fail("tool selector must use the explicit audience with both sets of keys present") }
        let servers = try mac.decode(TeamToolServersReply.self, from: lines[3]).servers
        guard servers.map(\.id) == ["s1", "s2"], servers[0].tools.map(\.toolName) == ["actual", "other"], servers[1].tools.isEmpty
        else { fail("selector lost ordered servers or tools") }
        try checkTeamReplies(mac)
    } catch { fail("team plan fixtures: \(error)") }
}

private func checkTeamReplies(_ dec: JSONDecoder) throws {
    func read<T: Decodable>(_ type: T.Type, _ json: String) throws -> T { try dec.decode(type, from: Data(json.utf8)) }
    func reply<T: Decodable, V: Equatable>(_ type: T.Type, _ json: String, _ path: KeyPath<T, V>, _ expected: V) throws {
        guard try read(type, json)[keyPath: path] == expected, (try? read(type, "{}")) == nil else { fail("wrong success shape for \(type)") }
    }
    try reply(TeamReply.StartFresh.self, #"{"conversation":1}"#, \.conversation, 1)
    try reply(TeamReply.Make.self, #"{"conversation":1,"teamId":"t","lead":"a"}"#, \.lead, "a")
    try reply(TeamReply.Set.self, #"{"teamId":"t"}"#, \.teamId, "t")
    try reply(TeamReply.Depth.self, #"{"depth":4}"#, \.depth, 4)
    try reply(TeamReply.PauseOrResume.self, #"{"teams":["t","s"]}"#, \.teams, ["t", "s"])
    try reply(TeamReply.Remove.self, #"{"removed":["t"],"releases":[null,{"id":"r","teamId":"t","ref":{"list":"l","number":1},"state":"pending"}]}"#, \.releases.count, 1)
    try reply(TeamReply.Restore.self, #"{"conversation":1,"teamId":"t"}"#, \.conversation, 1)
    try reply(TeamReply.Adoption.self, #"{"conversation":1,"teamId":"t","projectId":"p"}"#, \.projectId, "p")
    try reply(TeamReply.CollectionEdit.self, #"{"revision":3,"id":"r"}"#, \.revision, 3)
    try reply(TeamReply.SaveWake.self, #"{"id":"u","asking":null}"#, \.asking, nil)
    try reply(TeamReply.RunWake.self, #"{"ran":true,"found":0}"#, \.found, 0)
    try reply(TeamReply.RunSchedule.self, #"{"conversationId":3}"#, \.conversationId, 3)
    try reply(WakeVariableNamesReply.self, #"{"names":["B"],"chosen":[]}"#, \.chosen, [])
    guard try read(WakeVariableNamesReply.self, #"{"names":["B"]}"#).chosen == nil,
          (try? read(TeamReply.SaveWake.self, #"{"id":"u"}"#)) == nil,
          (try? read(TeamReply.RunWake.self, #"{"ran":false,"found":0}"#)) == nil else { fail("reply fabricated a field or success") }
}
