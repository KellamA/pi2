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
              items[0].choices?.first?.id == "c1", items[1].teamPayload?.isWhole == false,
              items[2...9].allSatisfy({ $0.teamPayload?.isWhole == true }),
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
        try checkTeamCompleteness(mac, cards: lines[0])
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
    let help = try read(ToolArgumentHelp.self, #"{"description":"Read","arguments":[{"name":"one","type":"any","required":true},{"name":"bad","type":"future","required":true},{"name":"null","type":"null","required":false,"description":null},{"name":"two","type":"null","required":false}]}"#)
    guard case .properties(let args) = help.arguments, args.map(\.name) == ["one", "two"],
          (try? read(TeamReply.Depth.self, #"{"depth":11}"#)) == nil,
          try read(WakeVariableNamesReply.self, #"{"names":["B"]}"#).chosen == nil,
          (try? read(TeamReply.SaveWake.self, #"{"id":"u"}"#)) == nil,
          (try? read(TeamReply.RunWake.self, #"{"ran":false,"found":0}"#)) == nil else { fail("reply fabricated a field or success") }
}

private func checkTeamCompleteness(_ dec: JSONDecoder, cards: Data) throws {
    typealias Row = [String: Any]
    let source = try JSONSerialization.jsonObject(with: cards) as? [String: [Row]]
    let rows = Dictionary(uniqueKeysWithValues: (source?["items"] ?? []).compactMap { row in (row["id"] as? String).map { ($0, row) } })
    func card(_ id: String, _ edit: (inout Row) -> Void) throws -> NeedItem {
        guard var row = rows[id] else { fail("missing fixture card \(id)") }
        edit(&row)
        return try dec.decode(NeedItem.self, from: JSONSerialization.data(withJSONObject: row))
    }
    for (id, key, value): (String, String, Any?) in [
        ("command", "every", 0), ("command", "every", 10_081), ("command", "every", 1.5), ("command", "tell", "future"),
        ("work", "tell", "found"), ("work", "spec", ["list": "web", "events": ["future"]]),
        ("work", "spec", ["list": "web", "events": ["itemOpened", "itemOpened"]]),
        ("tool", "definition", ["readOnly": true, "inputSchema": [:]]), ("tool", "spec", nil),
        ("item", "change", ["target": "web", "field": "wakeAbove", "after": true]),
        ("settings", "fields", ["lookOver": "future"]), ("settings", "fields", ["startsFresh": ["every": "future"]])
    ] {
        guard try card(id, { $0[key] = value }).teamPayload?.isWhole == false else { fail("\(id).\(key) was not retained as partial") }
    }
    for spec: Row in [["when": "future", "variables": []], ["when": "changed", "variables": ["A", "A"]],
                      ["when": "changed", "variables": (0..<33).map { "V\($0)" }]] {
        guard try card("command", { $0["spec"] = spec.merging(["command": "echo example"]) { a, _ in a } }).teamPayload?.isWhole == false
        else { fail("invalid command spec was whole") }
    }
    for id in ["tool", "work"] {
        let wrong = try card(id) { $0["wakeupTitle"] = 7 }
        let titleOnly = try card(id) { $0.removeValue(forKey: "wakeupTitle") }
        let withheld = try card(id) {
            $0["partHidden"] = true
            for key in ["wakeupTitle", "definition", "spec", "server"] { $0.removeValue(forKey: key) }
        }
        guard wrong.teamPayload == nil, titleOnly.teamPayload == nil, withheld.teamPayload?.isWhole == false,
              withheld.title == "Conversation" else { fail("check confused frame title and wake-up title") }
        switch withheld.teamPayload?.details {
        case .toolCheck(let check, nil, nil, nil), .workWake(let check, nil):
            guard check.wakeupTitle == nil else { fail("withheld check title was inferred") }
        default: fail("withheld check spec was inferred")
        }
    }
    let futureSlot = try card("lead") { row in
        var draft = row["input"] as! Row
        var slots = draft["wakeups"] as! [Row]
        slots[1]["kind"] = "future"
        draft["wakeups"] = slots
        row["input"] = draft
    }
    guard case .teamLead(let draft?, _) = futureSlot.teamPayload?.details, draft.wakeups?.map({ $0?.kind }) == ["command", nil, "work"]
    else { fail("future draft slot was interpreted or shifted") }
    for (key, value): (String, Any) in [("template", "future"), ("workers", [["role": "future", "name": "N", "job": "J"]])] {
        let result = try card("lead") { row in
            var input = row["input"] as! Row
            input.removeValue(forKey: "wakeups")
            input[key] = value
            row["input"] = input
        }
        guard result.teamPayload?.isWhole == false else { fail("future draft \(key) was whole") }
    }
    let change: Row = ["target": "t", "field": "name", "before": NSNull(), "after": "New"]
    let item: Row = ["key": "item", "need": "n1", "state": "allowed"]
    let plan: Row = ["plan": "pl", "revision": 0, "action": "set", "projectId": "p", "target": "t", "expiresAt": 1,
                     "ready": true, "changes": [change], "items": [item]]
    let move: Row = ["switches": ["merge": false], "folder": NSNull(), "list": "t", "read": [], "file": [], "note": [], "ownerActions": []]
    func ready(_ edit: Row) throws -> Bool {
        let data = try JSONSerialization.data(withJSONObject: plan.merging(edit) { _, new in new })
        let result = try dec.decode(TeamPlanRow.self, from: data)
        return result.ready
    }
    let allSwitches = ["startAgents", "fileWork", "closeWork", "makeAgents", "addRules", "merge", "release", "passLimits", "answerQuestions"]
    let fullMove = move.merging(["switches": Dictionary(uniqueKeysWithValues: allSwitches.map { ($0, false) })]) { _, new in new }
    guard try ready([:]), try ready(["changes": [["target": "t", "field": "move", "before": NSNull(), "after": fullMove]]])
    else { fail("whole approved plan not ready") }
    let incomplete: [Row] = [["changes": [change.filter { $0.key != "before" }]], ["changes": [NSNull()]],
        ["changes": [["target": "t", "field": "future", "before": NSNull(), "after": NSNull()]]],
        ["changes": [["target": "t", "field": "move", "before": NSNull(), "after": move]]],
        ["changes": [["target": "t", "field": "endedHandoff", "before": NSNull(), "after": "h", "widens": true]]],
        ["items": [NSNull()]], ["items": [item.merging(["state": "future"]) { _, new in new }]],
        ["ready": false], ["partHidden": true], ["action": "future"]]
    for edit in incomplete where try ready(edit) { fail("incomplete plan was ready: \(edit)") }
    try checkAskedInPresence(rows)
}

/// `askedIn` is read whole, or kept only as the evidence that it was sent (#1405): absent, unreadable (null, the wrong
/// type, a field missing or mistyped) and whole, on an ordinary card and on a team's, each between two ordinary cards
/// that must read exactly as they do alone. Nothing of an unreadable value may be kept, and nothing else of its card change.
private func checkAskedInPresence(_ rows: [String: [String: Any]]) throws {
    typealias Row = [String: Any]
    guard var ordinary = rows["decision"], let settings = rows["settings"], settings["askedIn"] == nil else {
        fail("missing fixture cards for askedIn")
    }
    let marker = "Unread askedIn marker"
    ordinary["id"] = "ordinary"
    ordinary.removeValue(forKey: "askedIn")
    var approval = ordinary
    approval["id"] = "approval"
    approval["kind"] = "approval"
    approval["blocking"] = true
    approval["tool"] = "bash"
    approval["arguments"] = ["command": "/usr/bin/true"]
    for key in ["question", "choices", "words", "forPerson"] { approval.removeValue(forKey: key) }
    let unread: [(String, Any)] = [
        ("null", NSNull()), ("text", marker), ("number", 7), ("bool", true), ("list", [marker]), ("empty", Row()),
        ("no team", ["line": marker, "watcher": false]), ("no line", ["team": marker, "watcher": false]),
        ("no watcher", ["team": marker, "line": marker]), ("team of a number", ["team": 7, "line": marker, "watcher": false]),
        ("null line", ["team": marker, "line": NSNull(), "watcher": false]),
        ("watcher of text", ["team": marker, "line": marker, "watcher": "true"])
    ]
    let whole: Row = ["team": "web", "line": "Web › Forge", "watcher": true, "extra": marker]
    for audience in [TeamWireAudience.mac, .device] {
        func read(_ items: [Row]) throws -> [NeedItem] { try needItems(items, audience) }
        let alone = try read([ordinary, approval])
        guard alone.map(\.id) == ["ordinary", "approval"], alone.allSatisfy({ $0.askedIn == nil && !$0.askedInPresent }),
              alone[0].question == "Choose", alone[1].tool == "bash" else { fail("an ordinary card without askedIn changed") }
        for base in [ordinary, approval, settings] {
            let kind = base["kind"] as? String ?? "?"
            var without = base
            without["id"] = "asks"
            let reference = try read([without])
            guard reference.count == 1 else { fail("\(kind) without askedIn was not read") }
            func between(_ value: Any) throws -> NeedItem {
                var asks = without
                asks["askedIn"] = value
                let items = try read([ordinary, asks, approval])
                guard items.map(\.id) == ["ordinary", "asks", "approval"], items[0] == alone[0], items[2] == alone[1] else {
                    fail("a card's askedIn changed or dropped its neighbours (\(kind))")
                }
                return items[1]
            }
            for (name, value) in unread {
                let item = try between(value)
                // The flag is the only difference from the same card sent with no askedIn: no team, name or path.
                let same = Dump.text(item).replacingOccurrences(of: "askedInPresent: true", with: "askedInPresent: false")
                guard item.askedIn == nil, item.askedInPresent, !Dump.text(item).contains(marker),
                      same == Dump.text(reference[0]) else { fail("unreadable askedIn (\(name)) on \(kind) was kept or lost") }
            }
            let asked = try between(whole)
            guard asked.askedIn?.team == "web", asked.askedIn?.line == "Web › Forge", asked.askedIn?.watcher == true,
                  asked.askedInPresent, !Dump.text(asked).contains(marker), asked.agentName == reference[0].agentName,
                  asked.teamPayload == reference[0].teamPayload else { fail("whole askedIn on \(kind) was not read as sent") }
        }
    }
}

private func needItems(_ items: [[String: Any]], _ audience: TeamWireAudience) throws -> [NeedItem] {
    let data = try JSONSerialization.data(withJSONObject: ["items": items])
    return try audience.decoder().decode(NeedItemsEvent.self, from: data).items
}
