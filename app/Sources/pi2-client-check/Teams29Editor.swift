import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29Editor() {
    let url = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p13.json")
    let wire = try! JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    var projectWire = (wire["projects"] as! [String: [String: Any]])["p13"]!
    let wakeWire = (projectWire["wakeups"] as! [[String: Any]])[0]
    func play(_ project: [String: Any], preview: Bool = true) {
        let event: [String: Any] = ["event": "teams", "preview": preview, "projects": ["p13": project]]
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self))
    }
    func profile(_ key: String, overrideNames: [String]? = nil) -> AgentProfile {
        var agent = wire[key] as! [String: Any]
        if let overrideNames { agent["variables"] = overrideNames.map { ["name": $0, "set": false] } }
        return try! JSONDecoder().decode(AgentProfile.self, from: JSONSerialization.data(withJSONObject: agent))
    }
    play(projectWire)
    guard let project = session.teams?.visibleProject("p13"), let team = LeadPageRoute.resolve("t-release", in: project),
          let original = project.wakeups?.first else { fail("Teams 29 P13: read Mac fixture") }
    let lead = profile("lead")
    var add = LeadWakeDraft(team: team, lead: lead)
    let bounds = "default/bounds"
    guard add.kind == .command, add.tell == "fired", add.when == "nonempty", add.variables.isEmpty,
          add.parameters() == nil else { fail("Teams 29 P13: \(bounds) (Add defaults)") }
    add.title = "x"; add.words = "Notify."; add.command = "printf preview"
    guard add.parameters() != nil else { fail("Teams 29 P13: \(bounds) (lower bound)") }
    add.title = String(repeating: "🙂", count: 100)
    add.words = String(repeating: "x", count: 20_000)
    add.command = add.words
    add.minutes = "10080"
    add.refreshVariables(profile("lead", overrideNames: (1...33).map { "V\($0)" }))
    add.variables = Set(add.variableNames!.prefix(32))
    guard add.parameters() != nil else { fail("Teams 29 P13: \(bounds) (upper bounds)") }
    func rejects(_ change: (inout LeadWakeDraft) -> Void) {
        var tooMuch = add
        change(&tooMuch)
        guard tooMuch.parameters() == nil else { fail("Teams 29 P13: \(bounds) (outside bounds)") }
    }
    for minutes in ["0", "10081", "1.5"] { rejects { $0.minutes = minutes } }
    rejects { $0.title += "x" }; rejects { $0.words += "x" }; rejects { $0.command += "x" }
    rejects { $0.title = "" }; rejects { $0.words = "" }; rejects { $0.command = "" }
    rejects { $0.variables = Set($0.variableNames!) }
    rejects { $0.newKind = .tool }; rejects { $0.newKind = .work }
    print("pi2-client-check: Teams 29 P13 — \(bounds)")

    let variables = "lead incl unset names/no values/ancestor, edit preselected"
    var edit = LeadWakeDraft(team: team, original: original, lead: lead)
    edit.newKind = .tool
    let unread = LeadWakeDraft(team: team, original: original)
    guard edit.kind == .command, edit.command == "printf preview", edit.when == "changed", edit.tell == "found",
          edit.variables == ["REGION"], edit.variableNames == ["REGION", "RELEASE"],
          LeadWakeDraft(team: team, original: original, lead: profile("above")).variableNames == nil,
          unread.variables == ["REGION", "REMOVED"], unread.parameters() == nil else { fail("Teams 29 P13: \(variables)") }
    edit.variables.insert("ANCESTOR")
    guard edit.parameters() == nil else { fail("Teams 29 P13: \(variables) (reject injected name)") }
    edit.variables.remove("ANCESTOR")
    var old = wakeWire
    old.removeValue(forKey: "spec")
    projectWire["wakeups"] = [old]
    play(projectWire)
    guard let summary = session.teams?.visibleProject("p13")?.wakeups?.first, summary.id == original.id,
          summary.spec == nil, !LeadWakeDraft.canEdit(summary) else { fail("Teams 29 P13: summary stands without an editable Mac spec") }
    var projected = wakeWire
    projected["spec"] = ["when": "changed", "variableCount": 2]
    let narrow = try! TeamWireAudience.device.decoder().decode(WakeUpRow.self, from: JSONSerialization.data(withJSONObject: projected))
    guard !LeadWakeDraft.canEdit(narrow), LeadWakeDraft(team: team, original: narrow, lead: lead).parameters() == nil else {
        fail("Teams 29 P13: projected command is not editable on the Mac")
    }
    print("pi2-client-check: Teams 29 P13 — \(variables)")

    let save = "exact save, refusal leaves sheet, asking closes, zero cancel"
    let expected = #"{"wakeup":{"id":"queue","projectId":"p13","team":"t-release","title":"Release queue","words":"Look at the release queue.","every":15,"tell":"found","on":true,"kind":"command","spec":{"command":"printf preview","variables":["REGION"],"when":"changed"}}}"#
    var phase = LeadWakeSave.editing
    func exact(_ request: (method: String, params: [String: Any])?, _ expected: [String: Any]) -> Bool {
        request.map { $0.method == "wakeups.save" && NSDictionary(dictionary: $0.params).isEqual(to: expected) } ?? false
    }
    let replacement = try! JSONSerialization.jsonObject(with: Data(expected.utf8)) as! [String: Any]
    var creation = replacement["wakeup"] as! [String: Any]
    creation.removeValue(forKey: "id")
    var new = LeadWakeDraft(team: team, lead: lead)
    (new.title, new.words, new.minutes, new.tell, new.command, new.when, new.variables) =
        (edit.title, edit.words, edit.minutes, edit.tell, edit.command, edit.when, edit.variables)
    var createPhase = LeadWakeSave.editing
    guard exact(createPhase.begin(new, live: true), ["wakeup": creation]),
          exact(phase.begin(edit, live: true), replacement), phase.begin(edit, live: true) == nil else {
        fail("Teams 29 P13: \(save) (request)")
    }
    let refusal = (wire["result"] as! [String: String])["error"]!
    phase.finish(.failure(EngineError(message: refusal)))
    guard phase == .refusal(refusal), exact(phase.begin(edit, live: true), replacement) else {
        fail("Teams 29 P13: \(save) (refusal/retry)")
    }
    let asking = try! JSONDecoder().decode(JSONValue.self, from: JSONSerialization.data(withJSONObject: wire["asking"]!))
    phase.finish(.success(asking))
    projectWire["wakeups"] = [wakeWire.merging(["asking": "n-check"]) { _, new in new }]
    play(projectWire)
    guard phase == .closed, let waiting = session.teams?.visibleProject("p13")?.wakeups?.first,
          LeadWakeWords.standing(waiting) == "Waits for your Allow under Needs you" else {
        fail("Teams 29 P13: \(save) (asking)")
    }
    phase = .editing
    phase.cancel()
    guard phase == .closed, phase.begin(edit, live: true) == nil else { fail("Teams 29 P13: \(save) (cancel)") }
    play(projectWire, preview: false)
    phase = .editing
    guard phase.begin(edit, live: session.teams?.visibleProject("p13") != nil) == nil,
          session.teams?.visibleProject("flat") == nil, transport.sent.count == sent else {
        fail("Teams 29 P13: \(save) (off/flat)")
    }
    print("pi2-client-check: Teams 29 P13 — \(save)")
}
