import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams(fixture: URL) async {
    // Captured from feature.greeting() in engine/test/teams.ts, in the event test before any later part registers.
    guard let today = try? String(contentsOf: fixture, encoding: .utf8) else { fail("Teams: cannot read the recorded event") }
    let session = EngineSession<NoDraft>()
    let transport = Loopback()
    session.connect(transport)
    transport.play(today.components(separatedBy: .newlines).joined())
    guard let event = session.teams, event.preview, let original = event.projects["p1"] else {
        fail("Teams: the recorded engine event did not reach the session")
    }

    var failures: [String] = []
    func expect(_ condition: Bool, _ what: String) {
        if !condition { failures.append(what) }
    }
    let ids = original.teams.map(\.id)
    expect(original.depth == 3 && !original.answerQuestions && ids.count == 4, "recorded project's core fields")
    guard ids.count == 4 else { fail("Teams: four recorded rows required") }
    expect(original.teams.map(\.above) == ["p1", ids[0], ids[1], "p1"], "each row's above id")
    expect(original.teams.map(\.conversation) == [21, nil, nil, 40], "null conversations are not selectable")
    expect(original.teams[0].effective["fileWork"] == false && original.teams[0].folderNow == "/work/shop-web"
           && original.teams[0].listNow == "pi2:\(ids[0])", "effective switch, list and folder read from the engine")
    expect(original.teams[0].list == .named("own") && original.teams[1].list == .named("above"), "named list choices")
    if case .repository(let list) = original.teams[2].list {
        expect(list.owner == "acme" && list.name == "pixel", "repository list choice")
    } else { failures.append("repository list choice missing") }
    expect(original.teams.allSatisfy { $0.watcher == nil && $0.confirmedName == nil && $0.paused == nil && $0.lookOverActive == nil && $0.sharedWithYou == nil }, "absent or null team fields stay absent")
    expect(original.handoffs == nil && original.reports == nil && original.wakeups == nil && original.proposals == nil
           && original.answered == nil && original.lookOvers == nil && original.removed == nil && original.releases == nil
           && original.loops == nil && original.spend == nil && original.data == nil && original.adoptions == nil,
           "absent later parts stay absent")

    // The same rows, plus later pieces' optional parts, an unfamiliar kind, and fields this app needn't read.
    func line(_ object: [String: Any]) -> String { String(decoding: try! JSONSerialization.data(withJSONObject: object), as: UTF8.self) }
    var laterEvent = try! JSONSerialization.jsonObject(with: Data(today.utf8)) as! [String: Any]
    var projects = laterEvent["projects"] as! [String: [String: Any]]
    var project = projects["p1"]!
    var teams = project["teams"] as! [[String: Any]]
    teams[0]["confirmedName"] = "Web platform"
    teams[0]["watcher"] = ["why": ["it has the tool server Mail"]]
    teams[0]["lookOverActive"] = "person"
    teams[0]["sharedWithYou"] = [["ownerTeam": ids[1], "path": "README.md"]]
    teams[1]["paused"] = ["at": 51, "by": "future-pause"]
    teams[1]["madeBy"] = ["kind": "future-origin", "other": true]
    teams[1]["other"] = ["new": true]
    teams[1]["folderNow"] = NSNull()
    var removed = teams.removeLast()
    removed["removedAt"] = 50
    project["removed"] = [removed]
    // The wire normally excludes removed rows from `teams`. Check the sidebar excludes one even if received here.
    project["teams"] = teams + [removed]
    for part in ["handoffs", "reports", "proposals", "answered", "lookOvers", "releases", "loops", "adoptions"] { project[part] = [] as [String] }
    project["wakeups"] = [["kind": "future-check", "pending": 1]]
    project["spend"] = ["anything": 1]
    project["data"] = [ids[0]: ["notes": ["note"]]]
    project["futurePart"] = ["ignored": true]
    projects["p1"] = project
    laterEvent["projects"] = projects
    transport.play(line(laterEvent))
    guard let later = session.teams?.projects["p1"], later != original else {
        fail("Teams: later parts did not decode as a new event")
    }
    expect(later.teams[1].madeBy.kind == "future-origin" && later.teams[1].paused?.by == "future-pause"
           && later.wakeups?.first?["kind"] == .string("future-check"), "new kinds remain text")
    expect(later.teams[0].lookOverActive == "person" && later.teams[0].sharedWithYou?.first?.ownerTeam == ids[1]
           && later.teams[1].folderNow == nil, "later team fields and null folders")
    expect(later.handoffs == [] && later.reports == [] && later.proposals == [] && later.answered == []
           && later.lookOvers == [] && later.releases == [] && later.loops == [] && later.adoptions == []
           && later.spend?["anything"] == .number(1) && later.data?[ids[0]]?["notes"] == .array([.string("note")])
           && later.removed?.first?.removedAt == 50, "present later parts keep empty and nonempty payloads")

    transport.play(#"{"event":"activity","runs":[{"conversationId":21,"rootConversationId":21,"title":"","status":"working","since":1},{"conversationId":40,"rootConversationId":40,"title":"","status":"waiting","since":2},{"conversationId":51,"rootConversationId":21,"title":"","status":"working","since":3}]}"#)
    transport.play(#"{"event":"needs","items":[{"id":"n1","kind":"question","conversationId":21,"rootConversationId":21,"title":"","rootTitle":"","blocking":false,"createdAt":1},{"id":"n2","kind":"decision","conversationId":21,"rootConversationId":21,"title":"","rootTitle":"","blocking":false,"createdAt":2},{"id":"n3","kind":"question","conversationId":51,"rootConversationId":21,"title":"","rootTitle":"","blocking":true,"createdAt":3}]}"#)
    let names = ["web": "Web", "ui": "Interfaces", "pixel": "Pixel", "api": "API"]
    func rows(_ row: TeamsRow) -> [TeamOverview] {
        TeamOverview.rows(row, agentName: { names[$0] }, activity: session.activity, needs: session.needs)
    }
    let tree = rows(later)
    expect(rows(original).map(\.id) == ids && rows(original).map(\.indentLevel) == [1, 2, 3, 1], "tree order and indentation match the sent above/level")
    expect(tree.map(\.id) == Array(ids.prefix(3)) && later.currentConversations == [21], "removed teams do not appear or get selection tags")
    expect(tree.map(\.name) == ["Web platform", "Interfaces", "Pixel"] && tree.first?.leadName == "Web", "confirmed name first, then the lead's agent name")
    let noProfiles = TeamOverview.rows(later, agentName: { _ in nil }, activity: [], needs: [])
    expect(noProfiles.map(\.name) == ["Web platform", "t-d91b5e", "t-fd8f39"],
           "without a lead profile, keep the confirmed name or use t- and the first six characters of the team id")
    expect(tree.map(\.isWatcher) == [true, false, false] && tree.map(\.isPaused) == [false, true, false], "watcher and paused marks")
    expect(tree.map(\.agentCount) == [1, 2, 1], "direct agents by membership, including the lead")
    expect(tree.map(\.working) == [1, 0, 0] && tree.map(\.needs) == [2, 0, 0] && rows(original).last?.working == 0,
           "working and needs-you counts match the current conversation, not a sub-chat or a waiting run")

    // Without visible teams the lead rows and their selection exclusions both go away, leaving the ordinary rows.
    let ordinary = [21, 30, 40]
    func sidebarConversations(_ project: String) -> [Int] {
        let teams = session.teams?.visibleProject(project)
        return (teams?.activeTeams.compactMap(\.conversation) ?? []) + ordinary.filter { teams?.currentConversations.contains($0) != true }
    }
    expect(session.teams?.visibleProject("p1") != nil && sidebarConversations("p1") == [21, 30, 40], "visible tree doesn't duplicate the lead's ordinary row")
    expect(session.teams?.visibleProject("flat") == nil && sidebarConversations("flat") == ordinary, "no team record: unchanged sidebar and no Teams tab")
    laterEvent["preview"] = false  // even if a peer includes projects in an off event, nothing shows
    transport.play(line(laterEvent))
    expect(session.teams?.visibleProject("p1") == nil && sidebarConversations("p1") == ordinary, "preview off: unchanged sidebar and no Teams tab")
    transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)
    expect(session.teams?.projects.isEmpty == true, "the next event replaces the whole snapshot")

    // The Settings binding uses this exact request and reads only session.teams.preview back. The reply alone is not
    // a snapshot. Test success and refusal through the session's real request/answer path.
    func change(_ on: Bool, refusal: String? = nil) async {
        let sentBefore = transport.sent.count
        let request = Task { await session.setTeamsPreview(on) }
        let deadline = ContinuousClock.now + .seconds(5)
        while transport.sent.count == sentBefore && ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(5)) }
        guard transport.sent.count > sentBefore, let bytes = transport.sent.last,
              let sent = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any], let id = sent["id"] as? Int else {
            failures.append("Settings: no preview request sent")
            return
        }
        let params = sent["params"] as? [String: Bool]
        expect(sent["method"] as? String == "teams.setPreview" && params == ["on": on], "Settings: request is teams.setPreview { on: \(on) }")
        expect(session.teamsPreviewChanging && session.teams?.preview == !on, "Settings: while pending, switch still reads the last event")
        if let refusal { transport.play(line(["id": id, "error": refusal])) }
        else { transport.play(line(["id": id, "result": [String: Bool]()])) }
        await request.value
        expect(!session.teamsPreviewChanging && session.teamsPreviewProblem == refusal && session.teams?.preview == !on,
               "Settings: reply alone doesn't flip the switch; refusal is shown as sent")
        if refusal == nil {
            transport.play(line(["event": "teams", "preview": on, "projects": [String: Bool]()]))
            expect(session.teams?.preview == on, "Settings: a subsequent event changes the switch")
        }
    }
    await change(true)
    await change(false, refusal: "Leads cannot be put away in this version, so the teams preview stays on while this Mac has any.")
    await change(false)
    if !failures.isEmpty { fail("Teams:\n  " + failures.joined(separator: "\n  ")) }
    print("pi2-client-check: Teams wire event, later parts, tree, names, marks, counts, and preview request and refusal")
}
