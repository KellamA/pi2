import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams28() async {
    let folder = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture")
    // Start from the same recorded tree as the wire checks, then play the Mac scaffold's own activity and needs.
    guard let base = try? Data(contentsOf: folder.appendingPathComponent("teams.json")),
          var event = (try? JSONSerialization.jsonObject(with: base)) as? [String: Any],
          let scaffold = try? String(contentsOf: folder.appendingPathComponent("teams-28/scaffold.jsonl"), encoding: .utf8)
    else { fail("Teams 28: cannot read scaffold fixtures") }
    let session = EngineSession<NoDraft>()
    let transport = Loopback()
    session.connect(transport)
    func play(_ event: [String: Any]) {
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self))
    }
    func expect(_ condition: Bool, _ what: String) {
        if !condition { fail("Teams 28: \(what)") }
    }
    play(event)
    for line in scaffold.split(separator: "\n") { transport.play(String(line)) }
    guard let original = session.teams?.visibleProject("p1"), original.teams.count == 4,
          var projects = event["projects"] as? [String: [String: Any]], var project = projects["p1"],
          var teams = project["teams"] as? [[String: Any]], teams.count == 4
    else { fail("Teams 28: expected four fixture teams") }
    let ids = original.teams.map(\.id)
    let names = ["web": "Web", "ui": "Interfaces", "pixel": "Pixel", "api": "API"]
    func rows(_ project: TeamsRow) -> [TeamOverview] {
        TeamOverview.rows(project, agentName: { names[$0] }, activity: session.activity, needs: session.needs)
    }
    let initial = rows(original)
    expect(initial.map(\.id) == ids && initial.map(\.indentLevel) == [1, 2, 3, 1], "tree order and indentation match the sent above/level")
    expect(initial.map(\.working) == [1, 0, 0, 0] && initial.map(\.needs) == [2, 0, 0, 0],
           "scaffold counts the current conversation, not a sub-chat or a waiting run")

    teams[0]["confirmedName"] = "Web platform"
    teams[0]["watcher"] = ["why": ["it has the tool server Mail"]]
    teams[1]["paused"] = ["at": 51, "by": "person"]
    teams[3]["removedAt"] = 50
    // The wire normally excludes tombstones from `teams`; neither the board nor the sidebar may show one there.
    project["teams"] = teams
    project["removed"] = [teams[3]]
    projects["p1"] = project
    event["projects"] = projects
    play(event)
    guard let updated = session.teams?.visibleProject("p1") else { fail("Teams 28: updated tree is missing") }
    let tree = rows(updated)
    expect(tree.map(\.id) == Array(ids.prefix(3)) && updated.currentConversations == [21], "removed teams do not appear or get selection tags")
    expect(tree.map(\.name) == ["Web platform", "Interfaces", "Pixel"] && tree.first?.leadName == "Web", "confirmed name first, then the lead's agent name")
    let noProfiles = TeamOverview.rows(updated, agentName: { _ in nil }, activity: [], needs: [])
    expect(noProfiles.map(\.name) == ["Web platform", "t-d91b5e", "t-fd8f39"],
           "without a lead profile, keep the confirmed name or use t- and the first six characters of the team id")
    expect(tree.map(\.isWatcher) == [true, false, false] && tree.map(\.isPaused) == [false, true, false], "watcher and paused marks")
    expect(tree.map(\.working) == [1, 0, 0] && tree.map(\.needs) == [2, 0, 0],
           "the watcher still shows one working and two need you in the updated tree")
    expect(tree.map(\.agentCount) == [1, 2, 1], "direct agents by membership, including the lead")

    // Without visible teams the lead rows and their selection exclusions both go away, leaving the ordinary rows.
    let ordinary = [30, 21, 40]
    func sidebarConversations(_ project: String) -> [Int] {
        let visible = session.teams?.visibleProject(project)
        return (visible?.activeTeams.compactMap(\.conversation) ?? []) + ordinary.filter { visible?.currentConversations.contains($0) != true }
    }
    expect(sidebarConversations("p1") == [21, 30, 40], "visible tree doesn't duplicate the lead's ordinary row")
    expect(session.teams?.visibleProject("flat") == nil && sidebarConversations("flat") == ordinary,
           "no team record: unchanged sidebar and no scaffold Teams tab")
    event["preview"] = false  // Even if the event includes old rows, the off switch hides them.
    play(event)
    expect(session.teams?.visibleProject("p1") == nil && sidebarConversations("p1") == ordinary,
           "preview off: unchanged sidebar and no Teams tab")
    transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)

    // The Settings binding uses this exact request and reads only session.teams.preview back. The reply alone is not
    // a snapshot. Test success and refusal through the session's real request/answer path.
    func change(_ on: Bool, refusal: String? = nil) async {
        let sentBefore = transport.sent.count
        let request = Task { await session.setTeamsPreview(on) }
        let deadline = ContinuousClock.now + .seconds(5)
        while transport.sent.count == sentBefore && ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(5)) }
        guard transport.sent.count > sentBefore, let bytes = transport.sent.last,
              let sent = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any], let id = sent["id"] as? Int else {
            fail("Teams 28 Settings: no preview request sent")
        }
        let params = sent["params"] as? [String: Bool]
        expect(sent["method"] as? String == "teams.setPreview" && params == ["on": on], "Settings: request is teams.setPreview { on: \(on) }")
        expect(session.teamsPreviewChanging && session.teams?.preview == !on, "Settings: while pending, switch still reads the last event")
        if let refusal { play(["id": id, "error": refusal]) }
        else { play(["id": id, "result": [String: Bool]()]) }
        await request.value
        expect(!session.teamsPreviewChanging && session.teamsPreviewProblem == refusal && session.teams?.preview == !on,
               "Settings: reply alone doesn't flip the switch; refusal is shown as sent")
        if refusal == nil {
            play(["event": "teams", "preview": on, "projects": [String: Bool]()])
            expect(session.teams?.preview == on, "Settings: a subsequent event changes the switch")
        }
    }
    await change(true)
    await change(false, refusal: "Leads cannot be put away in this version, so the teams preview stays on while this Mac has any.")
    await change(false)
    print("pi2-client-check: Teams 28 scaffold — tree, names, marks, counts, visibility, and preview request and refusal")
}
