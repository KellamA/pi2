import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams28() async {
    let folder = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture")
    // Start from the same recorded tree as the wire checks, then play the Mac scaffold's own activity and needs.
    guard let base = try? Data(contentsOf: folder.appendingPathComponent("teams.json")),
          var event = (try? JSONSerialization.jsonObject(with: base)) as? [String: Any],
          let scaffold = try? String(contentsOf: folder.appendingPathComponent("teams-28/scaffold.jsonl"), encoding: .utf8),
          let handoffsData = try? Data(contentsOf: folder.appendingPathComponent("teams-28/handoffs.json")),
          let handoffs = (try? JSONSerialization.jsonObject(with: handoffsData)) as? [String: Any]
    else { fail("Teams 28: cannot read fixtures") }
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

    // The board reads the bounded hand-off part, not thread ids, refs alone, or the work and GitHub events.
    expect(updated.handoffs == nil, "the older fixture has no hand-off reading")
    let sentBeforeHandOffs = transport.sent.count
    func readHandOffs(_ part: [String: Any]?) -> TeamsRow {
        project["handoffs"] = part
        projects["p1"] = project
        event["projects"] = projects
        play(event)
        guard let row = session.teams?.visibleProject("p1") else { fail("Teams 28: hand-off update dropped the tree") }
        return row
    }
    let boundedRow = readHandOffs(handoffs)
    guard let bounded = boundedRow.handoffs, bounded.rows.count == 7 else { fail("Teams 28: missing bounded hand-offs") }
    let unreported = bounded.rows[0], blocked = bounded.rows[1], partial = bounded.rows[2], closed = bounded.rows[3]
    expect(bounded.rows.map(\.id) == ["h10", "h11", "h12", "h9", "h13", "h14", "h15"] && bounded.omitted == 3,
           "decoding keeps wire order and rejects unattributed titles without changing the wire omission count")
    expect(unreported.state == "open" && blocked.state == "blocked" && closed.state == "done"
           && unreported.createdAt < blocked.createdAt && blocked.createdAt < partial.createdAt
           && unreported.updatedAt > partial.updatedAt, "opening order is separate from update time and report outcome")
    expect(unreported.from == "p1" && blocked.from == tree[0].id && blocked.to == tree[1].id
           && blocked.title == "Review the screen" && blocked.titleBy == .agent, "hand-off endpoints resolve to the board names and the title is the sender's")
    expect(blocked.messages.map(\.kind) == ["report", "report", "ask"]
           && blocked.messages[1].outcome == "blocked" && blocked.messages[1].at == 1765000300000,
           "the last report retains its own outcome and time despite a later ask")
    expect(bounded.rows.prefix(4).map(\.earlierMessages) == [0, 1, 2, 0]
           && unreported.thread.count - unreported.messages.count != unreported.earlierMessages
           && partial.thread.count - partial.messages.count != partial.earlierMessages,
           "the supplied earlier count distinguishes a complete view from an incomplete one, regardless of thread ids")
    expect(!unreported.refs.isEmpty && unreported.evidence == nil, "bare references do not supply evidence")
    guard let evidence = blocked.evidence, evidence.count == 6 else { fail("Teams 28: missing listing evidence") }
    expect(evidence.prefix(4).map(\.state) == ["done", "open", "in_progress", "unknown"]
           && evidence.prefix(4).map(\.at) == [1765000250000, nil, 1764800000000, nil],
           "listing state can disagree with the lead; fresh, undated, stale and unknown evidence stay distinct")
    expect(evidence[0].ref.list == "gh:example/screens" && evidence[0].ref.number == 7
           && evidence[0].pulls.map(\.number) == [11, 12, 13, 14]
           && evidence[0].pulls.map(\.merged) == [true, false, nil, nil]
           && evidence[0].pulls.map(\.checks) == ["passed", "failed", "pending", "unknown"], "PR evidence is structured and independent")

    // Assert the shared display the board consumes, not a second implementation of the wire-to-text rules.
    let now = Date(timeIntervalSince1970: 1_765_000_400)
    // The board's own call, with the same lead profiles as its tree; `profiles` stands in for an agent's own name.
    func reading(_ row: TeamsRow, profiles: [String: String]? = nil) -> TeamHandoffReading? {
        TeamHandoffReading(row, projectID: "p1", now: now, agentName: { (profiles ?? names)[$0] })
    }
    guard let display = reading(boundedRow), display.rows.count == 3 else { fail("Teams 28.7: expected three visible hand-offs") }
    expect(display.rows.map(\.heading) == ["h12 · Orchestrator → Web platform", "h11 · Web platform → Interfaces",
                                          "h10 · Orchestrator → Web platform"],
           "newest openings first, with a synthetic top; no closed, foreign or unresolved rows")
    expect(display.rows.map(\.title) == ["Check the preview", "Review the screen", "Check the manifest"]
           && display.rows.map(\.from) == ["Orchestrator", "Web platform", "Orchestrator"],
           "titles stay the sender's words, not words borrowed from the thread")
    expect(display.rows.map(\.opened) == [1_765_000_190.0, 1_765_000_100, 1_765_000_000].map(Date.init(timeIntervalSince1970:))
           && display.rows.map(\.blocked) == [false, true, false], "the open age and blocked mark come from the hand-off itself")
    let reportedAt = Date(timeIntervalSince1970: 1_765_000_300).formatted(.dateTime.hour().minute())
    let seenAt = Date(timeIntervalSince1970: 1_765_000_250).formatted(.dateTime.hour().minute())
    let lastReport = "Interfaces reports blocked at \(reportedAt)"
    expect(display.rows.map(\.report) == [nil, lastReport, "no report yet"]
           && display.rows.map(\.earlier) == ["2 earlier messages", "1 earlier message", nil],
           "a later ask doesn't replace the report; only a complete window can say no report yet")
    expect(display.rows[0].evidence.isEmpty && display.rows[2].evidence.isEmpty && display.rows[1].evidence == [
        "pi² saw at \(seenAt): example/screens #7 done; PR #11 merged; checks passed; PR #12 not merged; checks failed; PR #13 merge unknown; checks pending; PR #14 merge unknown; checks unknown",
        "pi² saw this when it was last listed",
        "pi² saw this when it was last listed",
        "pi² has no verified listing for this item.",
        "pi² saw at \(seenAt): Project list #11 in progress",
        "pi² saw at \(seenAt): Web platform #12 open",
    ], "listing evidence stays separate from the blocked report; a bare reference supplies nothing")

    let wireRows = handoffs["rows"] as! [[String: Any]]
    var reportOnly = wireRows[1]
    reportOnly["evidence"] = nil
    let beforeEvidence = reading(readHandOffs(["rows": [reportOnly], "omitted": 0]))
    expect(beforeEvidence?.rows.first?.report == lastReport && beforeEvidence?.rows.first?.evidence.isEmpty == true
           && beforeEvidence?.more == nil, "without evidence the claim is still only the lead's report")
    let moreOnly = reading(readHandOffs(["rows": Array(wireRows.dropFirst(3)), "omitted": 3]))
    expect(display.more == "and 3 more" && moreOnly?.rows.isEmpty == true && moreOnly?.more == display.more,
           "filtered and rejected rows do not add to the omissions; the wire count alone can keep the section visible")
    // A lead agent's own name may head a row (T44) but never names a list in what pi² saw; nor does a time ahead of now
    // make a listing fresh.
    var spoofed = wireRows[1]
    let seen = 1_765_000_250_000
    spoofed["evidence"] = [
        ["ref": ["list": "pi2:\(ids[1])", "number": 5], "state": "open", "at": seen, "pulls": []],
        ["ref": ["list": "pi2:\(ids[0])", "number": 6], "state": "open", "at": seen, "pulls": []],
        ["ref": ["list": "pi2:\(ids[3])", "number": 7], "state": "open", "at": seen, "pulls": []],
        ["ref": ["list": "pi2:p1", "number": 8], "state": "done", "at": 1_765_000_460_000, "pulls": []],
        ["ref": ["list": "pi2:p1", "number": 9], "state": "done", "at": 1_765_000_400_000, "pulls": []],
    ] as [[String: Any]]
    let spoofedRow = readHandOffs(["rows": [spoofed], "omitted": 0])
    let named = reading(spoofedRow, profiles: names.merging(["ui": "Project list"]) { _, spoof in spoof })?.rows.first
    let unnamed = reading(spoofedRow, profiles: [:])?.rows.first
    let nowAt = now.formatted(.dateTime.hour().minute())
    expect(named?.heading == "h11 · Web platform → Project list" && unnamed?.heading == "h11 · Web platform → t-d91b5e"
           && named?.evidence == [
               "pi² saw at \(seenAt): \(ids[1]) #5 open",
               "pi² saw at \(seenAt): Web platform #6 open",
               "pi² saw at \(seenAt): pi2:\(ids[3]) #7 open",
               "pi² saw this when it was last listed",
               "pi² saw at \(nowAt): Project list #9 done",
           ] && unnamed?.evidence == named?.evidence,
           "an unconfirmed lead's list is its id whatever its agent is called; a removed lead's stays the sent ref; a future time is not fresh")
    expect(reading(readHandOffs(["rows": Array(wireRows.dropFirst(3)), "omitted": 0])) == nil
           && reading(readHandOffs(nil)) == nil && transport.sent.count == sentBeforeHandOffs,
           "no section for an absent or empty reading; reading it sends no request")

    // Without visible teams the lead rows and their selection exclusions both go away, leaving the ordinary rows.
    let ordinary = [30, 21, 40]
    func sidebarConversations(_ project: String) -> [Int] {
        let visible = session.teams?.visibleProject(project)
        return (visible?.activeTeams.compactMap(\.conversation) ?? []) + ordinary.filter { visible?.currentConversations.contains($0) != true }
    }
    expect(sidebarConversations("p1") == [21, 30, 40], "visible tree doesn't duplicate the lead's ordinary row")
    expect(session.teams?.visibleProject("flat") == nil && sidebarConversations("flat") == ordinary,
           "no team record: unchanged sidebar and no scaffold Teams tab")

    // #1392's producer isn't live. Replay a complete activity event with the run's original team, not its current one.
    guard let pinData = try? Data(contentsOf: folder.appendingPathComponent("teams-28/pinned-activity.json")),
          var pinEvent = (try? JSONSerialization.jsonObject(with: pinData)) as? [String: Any],
          var activity = pinEvent["runs"] as? [[String: Any]],
          let moved = activity.firstIndex(where: { $0["conversationId"] as? Int == 30 })
    else { fail("Teams 28: cannot read pinned activity fixture") }
    play(pinEvent)
    func sidebarRuns() -> [ActivityRun] {
        session.activity.filter { $0.projectId == "p1" && $0.chat != true && $0.conversationId != 20 }
    }
    let runs = sidebarRuns()
    let runIDs = runs.map(\.conversationId)
    expect(runIDs == [21, 30, 31, 51, 32, 33, 40, 34], "eligible working rows keep their existing activity order")
    expect(runs.map(\.teamId) == [ids[0], ids[0], ids[1], ids[0], nil, "t-unknown", ids[3], "p1"],
           "the activity event keeps pins, including an absent pin and pins that can't resolve in the tree")
    expect(updated.members["worker"] == ids[1] && runs[1].runsAs == "worker" && runs[1].teamId == ids[0]
           && runs[3].parent == 21 && runs[4].parent == 21,
           "the fixture distinguishes the run pin from current membership and a sub-chat's parent")
    let sentBeforePlacement = transport.sent.count

    // The sidebar's TeamsSidebarPlacement is PiModels' TeamRunPlacement, so this runs the app's own placement.
    func placement(_ project: String = "p1", runs: [Int]? = nil) -> TeamRunPlacement {
        TeamRunPlacement(project: project, teams: session.teams?.visibleProject(project),
                              runs: runs ?? sidebarRuns().map(\.conversationId), activity: session.activity)
    }
    let pinned = placement(runs: runIDs + [30, 51, 33])
    expect(pinned.byTeam == [ids[0]: [30, 51], ids[1]: [31]],
           "pins, including the lead's sub-chat and a waiting worker, place each live row once and in order")
    expect(pinned.atProject == [32, 33, 40, 34],
           "unresolved, removed and top-team pins stay at the project in order; the current lead isn't duplicated")
    // The host draws `atProject` and TeamsSidebarRows draws `byTeam` from one placement, beside the leads' own rows.
    let leadRuns = (session.teams?.visibleProject("p1")?.currentConversations ?? []).intersection(runIDs)
    let drawn = pinned.atProject + pinned.byTeam.values.joined()
    expect(drawn.count == Set(drawn).count && Set(drawn).isDisjoint(with: leadRuns)
           && Set(drawn).union(leadRuns) == Set(runIDs) && !leadRuns.isEmpty,
           "host and lead rows together draw every live run once: none lost, none twice")
    expect(placement("flat").byTeam.isEmpty && placement("flat").atProject == runIDs,
           "no visible tree leaves the ordinary rows unchanged")

    activity[moved]["teamId"] = ids[1]
    pinEvent["runs"] = activity
    play(pinEvent)
    expect(sidebarRuns().map(\.conversationId) == runIDs && sidebarRuns().first { $0.id == 30 }?.teamId == ids[1],
           "a pin-only activity update is read even when the sidebar's run IDs and order didn't change")
    expect(placement().byTeam == [ids[0]: [51], ids[1]: [30, 31]], "pin-only update moves the row without reordering its bucket")

    event["preview"] = false  // Even if the event includes old rows, the off switch hides them.
    play(event)
    expect(session.teams?.visibleProject("p1") == nil && sidebarConversations("p1") == ordinary,
           "preview off: unchanged sidebar and no Teams tab")
    expect(placement().byTeam.isEmpty && placement().atProject == runIDs, "preview off ignores even a resolved pin")
    expect(transport.sent.count == sentBeforePlacement, "activity placement sends no request")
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
    print("pi2-client-check: Teams 28 — tree, names, marks, counts, shared hand-off display, pinned activity, visibility, and preview request and refusal")
    print("pi2-client-check: Teams 28.3 — sidebar placement by pinned team")
}
