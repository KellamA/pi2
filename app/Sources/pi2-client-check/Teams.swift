import EngineKit
import Foundation
import Observation
import PiModels
import Synchronization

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
           && original.answered == nil && original.lookOvers == nil && original.topPaused == nil && original.removed == nil && original.releases == nil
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
    for part in ["proposals", "answered", "lookOvers"] { project[part] = [] as [String] }
    for part in ["handoffs", "reports"] { project[part] = ["rows": [] as [String], "omitted": 0] }
    let wake: [String: Any] = ["id": "u1", "projectId": "p1", "team": ids[0], "title": "Check", "words": "It fired", "kind": "future-check",
                               "every": 5, "tell": "fired", "on": false, "allowed": false, "asking": NSNull(), "revision": 1, "nextRunAt": NSNull(),
                               "lastRun": NSNull(), "failures": 0, "found": [], "pending": 1, "wokenThisHour": 0, "createdAt": 1, "updatedAt": 2,
                               "createdBy": ["kind": "person"]]
    let macCommand: [String: Any] = ["id": "u2", "kind": "command", "spec": ["command": "printf fixture", "variables": ["LABEL"], "when": "changed"]]
    project["wakeups"] = [wake, ["id": "broken"], wake.merging(macCommand) { _, field in field }]
    project["topPaused"] = false
    project["releases"] = [["id": "r1", "teamId": ids[0], "ref": ["list": "pi2:p1", "number": 7], "state": "future-state"], ["id": "broken"]]
    project["loops"] = [["id": "l1", "kind": "future-loop", "teams": [ids[0], ids[1]], "since": 50, "count": 10], ["id": "broken"]]
    project["adoptions"] = [["teamId": ids[0], "formerProject": "source", "canReverse": false], ["teamId": "broken"]]
    let amount = ["cost": 1.25, "tokens": 10] as [String: Any]
    let teamTotal = ["cost": 3.75, "tokens": 30] as [String: Any]
    let spend: [String: Any] = ["day": "2026-12-07", "agents": ["web": amount, "broken": ["tokens": 4]], "leads": ["web": amount],
                               "teams": [ids[0]: ["own": amount, "total": teamTotal], "broken": ["own": amount]], "unattributed": ["cost": 0, "tokens": 2]]
    project["spend"] = spend
    project["data"] = [ids[0]: ["notes": ["revision": 0, "items": [] as [String]]]]
    project["futurePart"] = ["ignored": true]
    projects["p1"] = project
    laterEvent["projects"] = projects
    transport.play(line(laterEvent))
    guard let later = session.teams?.projects["p1"], later != original else {
        fail("Teams: later parts did not decode as a new event")
    }
    expect(later.teams[1].madeBy.kind == "future-origin" && later.teams[1].paused?.by == "future-pause"
           && later.wakeups?.first?.kind == "future-check" && later.wakeups?.first?.spec == nil, "new kinds remain text")
    if case .command(let spec) = later.wakeups?.last?.spec {
        expect(later.wakeups?.map(\.id) == ["u1", "u2"] && spec.command == "printf fixture" && spec.variables == ["LABEL"] && spec.when == "changed",
               "Mac receive path keeps the Mac spec and both ordered siblings")
    } else { failures.append("Mac receive path needs explicit Mac context") }
    expect(later.teams[0].lookOverActive == "person" && later.teams[0].sharedWithYou?.first?.ownerTeam == ids[1]
           && later.teams[1].folderNow == nil, "later team fields and null folders")
    expect(later.handoffs?.rows == [] && later.handoffs?.omitted == 0 && later.reports?.rows == [] && later.reports?.omitted == 0
           && later.proposals == [] && later.answered == []
           && later.lookOvers == [] && later.data?[ids[0]]?.notes?.items == [] && later.data?[ids[0]]?.rules == nil, "sent-empty parts stay empty, missing rules stay absent")
    expect(later.topPaused == false && later.teams[1].paused?.at == 51 && later.removed?.first?.removedAt == 50,
           "top pause is independent of a paused child, and tombstones retain their removal timestamp")
    expect(later.releases?.map(\.id) == ["r1"] && later.releases?.first?.teamId == ids[0] && later.releases?.first?.ref.list == "pi2:p1"
           && later.releases?.first?.ref.number == 7 && later.releases?.first?.state == "future-state", "release state, reference and row isolation")
    expect(later.loops?.map(\.id) == ["l1"] && later.loops?.first?.kind == "future-loop" && later.loops?.first?.wakeup == nil
           && later.loops?.first?.teams == [ids[0], ids[1]] && later.loops?.first?.count == 10 && later.loops?.first?.since == 50,
           "an unknown loop stays typed but is not treated as a check or exchange")
    expect(later.adoptions?.map(\.id) == [ids[0]] && later.adoptions?.first?.formerProject == "source"
           && later.adoptions?.first?.canReverse == false, "adoption keeps its source and explicit reversal status")
    expect(later.spend?.day == "2026-12-07" && later.spend?.agents.keys.sorted() == ["web"] && later.spend?.leads["web"]?.cost == 1.25
           && later.spend?.teams.keys.sorted() == [ids[0]] && later.spend?.unattributed.tokens == 2,
           "spend preserves measured values and drops only broken rows")
    let teamSpend = later.spend?.teams[ids[0]]
    expect(teamSpend?.own.cost == 1.25 && teamSpend?.own.tokens == 10, "team own spend is not the total")
    expect(teamSpend?.total.cost == 3.75 && teamSpend?.total.tokens == 30, "team total spend is not its own")
    transport.play(line(["event": "usage", "models": [], "agents": [], "conversations": [], "days": [],
                         "total": amount, "today": amount, "budget": [:], "overBudget": false,
                         "teamSpend": ["p1": spend, "broken": ["day": "2026-12-07"]]]))
    expect(session.usage?.teamSpend?.keys.sorted() == ["p1"] && session.usage?.teamSpend?["p1"] == later.spend,
           "usage hands on the same spending projection and drops a broken project alone")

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

    // The event and a teams.list result share the same content, with no event tag in a result.
    var missingLead = teams[0]
    missingLead.removeValue(forKey: "lead")
    var missingConversation = teams[0]
    missingConversation.removeValue(forKey: "conversation")
    var missingOrigin = teams[0]
    missingOrigin["madeBy"] = ["kind": "joined"]
    var joined = teams[2]
    joined["madeBy"] = ["kind": "joined", "project": "source"]
    joined["ownedListId"] = "pi2:source"
    joined["sharedFiles"] = [["path": "README.md", "readers": [ids[0]]], ["path": "broken"]]
    project["teams"] = [missingLead, teams[1], missingConversation, missingOrigin, joined]
    project["removed"] = [missingLead, removed]
    project["topPaused"] = true
    let result: [String: Any] = ["preview": true, "projects": ["p1": project, "broken": ["depth": 3]]]
    transport.play(line(result.merging(["event": "teams"]) { before, _ in before }))
    let decoded = try? TeamWireAudience.mac.decoder().decode(TeamsEvent.self, from: Data(line(result).utf8))
    expect(decoded != nil && session.teams == decoded, "teams.list and the event drop only broken project and team rows")
    expect(decoded?.projects.keys.sorted() == ["p1"] && decoded?.projects["p1"]?.teams.map(\.id) == [ids[1], ids[2]],
           "missing required keys, including required nullable ones, do not remove ordered siblings")
    let listed = decoded?.projects["p1"]
    expect(listed?.topPaused == true && listed?.removed?.map(\.id) == [ids[3]], "list result carries top pause and isolated tombstones")
    expect(listed?.teams.last?.madeBy.project == "source" && listed?.teams.last?.ownedListId == "pi2:source"
           && listed?.teams.last?.sharedFiles?.map(\.path) == ["README.md"]
           && listed?.teams.last?.sharedFiles?.first?.readers == [ids[0]], "Mac row keeps adoption origin, owned list and valid outgoing shares")

    var emptyReleases = project
    emptyReleases["releases"] = [[String: Any]]()
    transport.play(line(["event": "teams", "preview": true, "projects": ["p1": emptyReleases]]))
    expect(original.releases == nil && session.teams?.projects["p1"]?.releases == [],
           "an omitted typed release collection differs from one sent empty")

    for missingKey in ["folderNow", "watcher"] {
        var middle = teams[1]
        middle.removeValue(forKey: missingKey)
        var projected = project
        projected["teams"] = [teams[0], middle, teams[2]]
        transport.play(line(["event": "teams", "preview": true, "projects": ["p1": projected]]))
        expect(session.teams?.projects["p1"]?.teams.map(\.id) == [ids[0], ids[2]],
               "omitting required nullable \(missingKey) drops only its row, not either neighbour")
    }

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

    let wakes = #"{"event":"wakes","items":[{"key":"one","conversationId":21,"kind":"team","ref":"m1","label":"Report","startedAt":51,"state":"arrived"},{"key":"two","conversationId":21,"kind":"future-kind","ref":"u1","label":"Check","startedAt":52,"state":"arrived"}],"held":[{"conversationId":21,"why":"limit","until":60},{"conversationId":21,"why":"paused"},{"conversationId":21,"why":"future-hold"}],"leadCounts":{"21":{"thisHour":0,"today":4},"40":{"thisHour":-1,"today":0},"51":{"thisHour":1,"today":0},"not-an-id":{"thisHour":0,"today":0}}}"#
    let wakeWire = WakeLoopback()
    session.connect(wakeWire)
    wakeWire.play(wakes)
    let items = session.wakes, holds = session.wakeHolds, counts = session.leadWakeCounts
    expect(items.map(\.kind) == ["team", "future-kind"] && holds.map(\.why) == ["limit", "paused", "future-hold"]
           && holds.map(\.until) == [60, nil, nil], "wake items and multiple holds keep order, time and future tags")
    expect(counts?.keys.sorted() == ["21", "51"] && counts?["21"]?.thisHour == 0
           && counts?["21"]?.today == 4 && counts?["51"]?.today == 0, "only valid counts, including explicit zero")
    for (kind, badItems, badHolds) in [("item", [["key": "bad"]], []), ("hold", [], [["conversationId": "bad"]])] {
        wakeWire.play(line(["event": "wakes", "items": badItems, "held": badHolds, "leadCounts": ["30": ["thisHour": 0, "today": 0]]]))
        expect(session.wakes == items && session.wakeHolds == holds && session.leadWakeCounts == counts,
               "malformed legacy \(kind) rejects the whole snapshot")
        wakeWire.play(wakes)
    }
    wakeWire.play(#"{"event":"wakes","items":[],"held":[],"leadCounts":{"51":{"thisHour":2,"today":4}}}"#)
    expect(session.leadWakeCounts?.keys.sorted() == ["51"] && session.leadWakeCounts?["51"]?.thisHour == 2,
           "a new non-nil map replaces all keys from the previous map")
    var replacement = try! JSONSerialization.jsonObject(with: Data(wakes.utf8)) as! [String: Any]
    replacement["leadCounts"] = "not a map"
    wakeWire.play(line(replacement))
    expect(session.wakes == items && session.wakeHolds == holds && session.leadWakeCounts == nil,
           "a malformed counts map does not prevent valid legacy fields from publishing")
    var boundary = Dictionary(uniqueKeysWithValues: (1...1_000).map { (String($0), ["thisHour": 0, "today": 0]) })
    replacement["leadCounts"] = boundary
    wakeWire.play(line(replacement))
    expect(session.leadWakeCounts?.count == 1_000, "the full count map at the cap survives")
    boundary["1001"] = ["thisHour": 0, "today": 0]
    replacement["leadCounts"] = boundary
    replacement["items"] = [] as [String]
    wakeWire.play(line(replacement))
    expect(session.wakes.isEmpty && session.wakeHolds == holds && session.leadWakeCounts == nil,
           "over the cap, discard the whole count map but publish the legacy arrays")
    wakeWire.play(wakes)
    wakeWire.play(#"{"event":"wakes","items":[],"held":[]}"#)
    expect(session.wakes.isEmpty && session.wakeHolds.isEmpty && session.leadWakeCounts == nil, "replacement without counts forgets old counts")
    wakeWire.play(wakes)
    wakeWire.close()
    expect(session.transport == nil && session.wakes == items && session.wakeHolds == holds && session.leadWakeCounts == nil,
           "connection loss clears counts before reconnecting, without clearing legacy arrays")
    let next = WakeLoopback()
    session.connect(next)
    next.play(wakes)
    session.connect(Loopback())
    expect(session.leadWakeCounts == nil, "new session does not inherit counts")
    if !failures.isEmpty { fail("Teams:\n  " + failures.joined(separator: "\n  ")) }
    print("pi2-client-check: Teams wire event, later parts, tree, names, marks, counts, and preview request and refusal")
    #if os(macOS) && (PI2_DEVELOPMENT || DEBUG)
    await checkTeams29WakeDetails()
    #endif
    checkTeamEventPreviews()
}

@MainActor
private func checkTeamEventPreviews() {
    let session = EngineSession<NoDraft>(), transport = Loopback()
    session.connect(transport)
    typealias Object = [String: Any]
    func expect(_ condition: Bool, _ what: String) {
        if !condition { fail("Teams event previews: \(what)") }
    }
    func publish(_ handoffs: Any?, _ reports: Any?) -> TeamsRow {
        var project: Object = ["depth": 3, "answerQuestions": false, "teams": [], "members": [:]]
        project["handoffs"] = handoffs
        project["reports"] = reports
        let content: Object = ["preview": true, "projects": ["p1": project]]
        let body = try! JSONSerialization.data(withJSONObject: content)
        let wire = try! JSONSerialization.data(withJSONObject: content.merging(["event": "teams"]) { _, event in event })
        transport.play(String(decoding: wire, as: UTF8.self))
        let mac = try! TeamWireAudience.mac.decoder().decode(TeamsEvent.self, from: body)
        let phone = try! TeamWireAudience.device.decoder().decode(TeamsEvent.self, from: wire)
        expect(session.teams == mac && mac == phone, "Mac event, Mac list and phone event decode the same preview fields")
        guard let row = phone.projects["p1"] else { fail("Teams event previews: the project was dropped") }
        return row
    }
    func changing(_ row: Object, _ fields: Object) -> Object { row.merging(fields) { _, value in value } }
    func without(_ row: Object, _ key: String) -> Object { row.filter { $0.key != key } }
    func part(_ rows: [Object], _ omitted: Int) -> Object { ["rows": rows, "omitted": omitted] }

    // readHandoffRows keeps the newest 20 messages; neither client reconstructs the older words from thread ids.
    let thread = (1...21).map { "m\($0)" }
    var messages: [Object] = thread.dropFirst().map { ["id": $0, "kind": "message", "text": "More work", "textBy": "agent", "at": 2, "given": NSNull()] }
    messages[19] = changing(messages[19], ["kind": "report", "text": String(repeating: "a", count: 200),
                                         "textCut": true, "outcome": "progress", "given": ["by": "read", "at": 3, "conversationId": 21]])
    let handoff: Object = ["id": "h1", "projectId": "p1", "from": "p1", "to": "t1", "title": "Check again", "titleBy": "agent",
                           "refs": [["list": "pi2:p1", "number": 7]], "state": "open", "thread": thread,
                           "createdAt": 1, "updatedAt": 2, "closedAt": NSNull(), "earlierMessages": 1, "messages": messages]
    let report: Object = ["id": "m22", "projectId": "p1", "from": ["team": "t1", "agentId": "watcher", "conversationId": 21, "callId": "call"],
                          "to": "person", "kind": "report", "handoff": NSNull(), "text": String(repeating: "b", count: 1_000),
                          "textBy": "agent", "textCut": true, "at": 4, "given": NSNull()]
    let short = changing(without(report, "textCut"), ["id": "m23", "text": "See ~/notes", "at": 3])
    let handoffs = part([handoff], 2), reports = part([report, short], 3)
    let first = publish(handoffs, reports)
    let opened = first.handoffs?.rows.first, shown = first.reports?.rows.first
    expect(first.handoffs?.omitted == 2 && first.reports?.omitted == 3, "keep both engine omission counts")
    expect(opened?.title == "Check again" && opened?.titleBy == .agent && opened?.earlierMessages == 1
           && opened?.thread == thread && opened?.messages.map(\.id) == Array(thread.dropFirst()), "keep the attributed title and ordered message window")
    expect(opened?.messages.allSatisfy { $0.textBy == .agent } == true && opened?.messages.first?.textCut == nil
           && opened?.messages.last?.textCut == true && opened?.messages.last?.text.count == 200
           && opened?.messages.last?.outcome == "progress" && opened?.messages.last?.given?.conversationId == 21, "keep message preview metadata")
    expect(first.reports?.rows.map(\.id) == ["m22", "m23"] && shown?.textBy == .agent && shown?.textCut == true
           && shown?.text.count == 1_000 && shown?.from.agentId == "watcher" && shown?.handoff == nil && shown?.given == nil
           && first.reports?.rows.last?.textCut == nil && first.reports?.rows.last?.text == "See ~/notes", "keep report previews in wire order")

    let changed = Mutex(false)
    withObservationTracking { _ = session.teams } onChange: { changed.withLock { $0 = true } }
    expect(publish(handoffs, reports) == first && !changed.withLock { $0 }, "equal events don't republish")
    expect(publish(part([handoff], 3), reports) != first && changed.withLock { $0 }, "an omission-only update publishes")
    expect(publish(part([changing(handoff, ["earlierMessages": 0])], 2), reports) != first, "the earlier count participates in equality")
    expect(publish(handoffs, part([without(report, "textCut"), short], 3)) != first, "a cut-marker-only update changes the reading")

    let last = changing(messages[19], ["outcome": "future-outcome"])
    let badMessages = [without(last, "textBy"), changing(last, ["textBy": "person"]), changing(last, ["textCut": false]),
                       changing(last, ["textCut": NSNull()]), without(last, "given")]
    let mixed = changing(handoff, ["messages": [messages[0]] + badMessages + [last]])
    let badHandoffs = [without(handoff, "messages"), without(handoff, "earlierMessages"), changing(handoff, ["earlierMessages": -1]),
                       changing(handoff, ["earlierMessages": 1.5]), without(handoff, "titleBy"), changing(handoff, ["titleBy": "person"])]
    let fullRead: Object = ["id": "m24", "at": 5, "text": "The entire report", "textBy": "agent"]
    let badReports = [fullRead, without(report, "textBy"), changing(report, ["textBy": 1]), changing(report, ["textCut": "true"]), without(report, "handoff")]
    let isolated = publish(part(badHandoffs + [mixed], 2), part([report] + badReports + [short], 3))
    expect(isolated.handoffs?.rows.map(\.id) == ["h1"] && isolated.handoffs?.omitted == 2
           && isolated.handoffs?.rows.first?.messages.map(\.id) == ["m2", "m21"]
           && isolated.handoffs?.rows.first?.messages.last?.outcome == "future-outcome", "bad hand-offs and messages drop locally; unknown outcomes survive")
    expect(isolated.reports == first.reports, "bad reports and full reads don't become previews or change the omission count")
    let noValidHandoffs = publish(part(badHandoffs, 2), part([changing(report, ["outcome": "future-outcome"])], 3))
    expect(noValidHandoffs.handoffs?.rows == [] && noValidHandoffs.handoffs?.omitted == 2
           && noValidHandoffs.reports?.rows.first?.outcome == "future-outcome", "all bad rows still leave the engine count; unknown report outcomes survive")
    let arrays = publish([handoff], [report])
    expect(arrays.handoffs == nil && arrays.reports == nil, "bare arrays aren't a wire preview collection")
    let malformedParts: [Any] = [["rows": []], ["omitted": 0], ["rows": [:], "omitted": 0],
                                 ["rows": [], "omitted": -1], ["rows": [], "omitted": 0.5], ["rows": [], "omitted": "1"],
                                 ["rows": [], "omitted": 9_007_199_254_740_992], ["rows": [], "omitted": NSNull()]]
    for malformed in malformedParts {
        let row = publish(malformed, reports)
        expect(row.handoffs == nil && row.reports == first.reports, "a malformed hand-off envelope does not erase reports")
        let other = publish(handoffs, malformed)
        expect(other.reports == nil && other.handoffs == first.handoffs, "a malformed report envelope does not erase hand-offs")
    }
    let missing = publish(nil, nil)
    let empty = publish(part([], 0), part([], 0))
    expect(missing.handoffs == nil && missing.reports == nil && missing != empty, "missing parts replace the old snapshot and differ from sent-empty")
    expect(empty.handoffs?.rows == [] && empty.reports?.rows == [], "present-empty envelopes are readable")
    print("pi2-client-check: bounded Teams hand-off and watcher report previews on both client decoders")
}

@MainActor
final class WakeLoopback: EngineTransport {
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?
    var onSend: ((Data) -> Void)?
    private(set) var sentCount = 0
    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        handler(.ready)
    }
    func send(_ data: Data) {
        sentCount += 1
        onSend?(data)
    }
    func cancel() { handler = nil }
    func play(_ line: String) { handler?(.received(Data((line + "\n").utf8))) }
    func close() { handler?(.closed("Test connection lost")) }
}
