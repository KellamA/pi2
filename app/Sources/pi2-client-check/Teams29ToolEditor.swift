import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29ToolEditor() {
    let url = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p14.json")
    let wire = try! JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    let fixture = wire["tool"] as! [String: Any]
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    func data(_ value: Any) -> Data { try! JSONSerialization.data(withJSONObject: value) }
    func play(_ event: [String: Any]) { transport.play(String(decoding: data(event), as: UTF8.self)) }
    func check(_ name: String, _ holds: Bool) {
        guard holds, transport.sent.count == sent else { fail("Teams 29 P14: \(name)") }
        print("pi2-client-check: Teams 29 P14 — \(name)")
    }
    play(wire)
    play(["event": "agents", "agents": [wire["lead"]!]])
    play(["event": "mcp", "servers": fixture["servers"]!])
    guard let project = session.teams?.visibleProject("p14"), let team = project.activeTeams.first,
          let original = project.wakeups?.first, let lead = session.allAgents.first else { fail("Teams 29 P14: replay Mac events") }
    let server = "release-feed", recent = "release_feed_recent", tags = "release_feed_tags"
    func reply(_ tool: String) throws -> ToolDefinitionReply {
        let definitions = fixture["definitions"] as! [String: [String: Any]]
        return try ToolDefinitionReply.decode(from: data(definitions[server]![tool]!), audience: .mac)
    }
    var edit = LeadWakeDraft(team: team, original: original, lead: lead, servers: session.mcpServers,
                            toolDefinition: { _, tool in try reply(tool) })
    var picker = edit.tool!
    let startsBlank = picker.arguments.isEmpty && picker.wakeForExisting && picker.spec == nil
    let noReadOnOpen = picker.choice == nil && picker.definition == nil && picker.serverId == server
    picker.selectServer("other")
    let rejectsUnconfigured = picker.serverId == nil && picker.choice == nil
    picker.selectServer("offline")
    picker.selectTool("offline_stale")
    let ignoresStaleCatalogue = picker.tools.isEmpty && picker.choice == nil
    picker.selectServer(server)
    picker.selectTool("recent")
    let onlyExactName = picker.choice == nil
    picker.selectTool(recent)
    let early = picker.choice!
    check("tool selection read only, no phone selectors",
          noReadOnOpen && rejectsUnconfigured && ignoresStaleCatalogue && onlyExactName &&
          picker.servers.map(\.id) == [server, "offline"] && picker.tools.map(\.toolName) == [recent, tags] &&
          early.serverId == server && early.tool == recent && picker.reading(for: early) != nil && picker.definition == nil)

    picker.selectTool(tags)
    let middle = picker.choice!
    picker.selectTool(recent)
    let latest = picker.choice!
    picker.receive(.success(try! reply(recent)), for: early)
    let ignored = picker.definition == nil && picker.reading(for: middle) == nil
    picker.receive(.success(try! reply(recent)), for: latest)
    picker.receive(.success(try! reply(tags)), for: middle)
    let definition = picker.definition
    picker.selectTool(tags)
    let help = try! ToolDefinitionReply.decode(from: data(fixture["deviceReply"]!), audience: .device)
    picker.receive(.success(help), for: picker.choice!)
    let noDeviceDefinition = picker.definition == nil && picker.spec == nil
    check("whole definition/stale ignored", ignored && noDeviceDefinition && definition?.description == "Lists recent releases." &&
          definition?.readOnly == true && definition?.inputSchema["properties"]?["tag"]?["examples"] == .array([.string("stable")]))

    picker.selectTool(recent)
    picker.receive(.success(try! reply(recent)), for: picker.choice!)
    let stillBlank = picker.arguments.isEmpty && picker.spec == nil
    func depth(_ levels: Int) -> String {
        #"{"tags":"# + String(repeating: "[", count: levels) + "0" + String(repeating: "]", count: levels) + "}"
    }
    func size(_ suffix: String) -> String { #"{"tag":""# + String(repeating: "é", count: 8_187) + suffix + #""}"# }
    let rejected = ["[]", "null", "{", "{} {}", #"{"tag":[1,]}"#, depth(8), size("éx")].allSatisfy { text in
        picker.arguments = text
        return picker.spec == nil && picker.argumentRefusal != nil
    }
    let accepted = ["{}", #"{"tag":"\",]}"}"#, depth(7), size(""), " \n" + size("") + " "].allSatisfy { text in
        picker.arguments = text
        return picker.spec != nil && picker.argumentRefusal == nil
    }
    picker.arguments = #"{"tag":"stable","extra":[false,null,2]}"#
    picker.wakeForExisting = false
    edit.tool = picker
    let expected: LeadWakeDraft.ToolDraft.Spec = .tool(serverId: server, tool: recent,
        arguments: ["tag": .string("stable"), "extra": .array([.bool(false), .null, .number(2)])], wakeForExisting: false)
    let replacement = edit.parameters()?["wakeup"] as? [String: Any]
    let spec = replacement?["spec"] as? [String: Any]
    check("blank edit/object bounds/exact replacement", startsBlank && stillBlank && rejected && accepted && picker.spec == expected &&
          replacement?["id"] as? String == original.id && replacement?["tell"] as? String == "found" &&
          (spec as NSDictionary?)?.isEqual(to: ["serverId": server, "tool": recent,
              "arguments": ["tag": "stable", "extra": [false, NSNull(), 2] as [Any]], "wakeForExisting": false]) == true)

    var absent = LeadWakeDraft(team: team, lead: lead, servers: session.mcpServers)
    absent.newKind = .tool; absent.title = "Release queue"; absent.words = "Look for releases."
    let disabledEdit = LeadWakeDraft(team: team, original: original, lead: lead, servers: session.mcpServers)
    var oldProject = (wire["projects"] as! [String: [String: Any]])["p14"]!
    var oldRow = (oldProject["wakeups"] as! [[String: Any]])[0]
    oldRow.removeValue(forKey: "spec")
    oldProject["wakeups"] = [oldRow]
    play(["event": "teams", "preview": true, "projects": ["p14": oldProject]])
    let summary = session.teams?.visibleProject("p14")?.wakeups?.first
    let missingSpec = summary.map { $0.id == original.id && $0.spec == nil && !LeadWakeDraft.canEdit($0, toolEnabled: true) } == true
    oldRow["spec"] = ["server": "Release Feed", "tool": recent, "argumentCount": 2, "wakeForExisting": true]
    let projected = try! TeamWireAudience.device.decoder().decode(WakeUpRow.self, from: data(oldRow))
    play(["event": "teams", "preview": false, "projects": [:]])
    var save = LeadWakeSave.editing
    check("no closure: common fields only, no request", missingSpec && !LeadWakeDraft.canEdit(projected, toolEnabled: true) &&
          absent.tool == nil && absent.parameters() == nil &&
          disabledEdit.tool == nil && disabledEdit.parameters() == nil && !LeadWakeDraft.canEdit(original) &&
          session.teams?.visibleProject("p14") == nil && save.begin(edit, live: false) == nil)
}
