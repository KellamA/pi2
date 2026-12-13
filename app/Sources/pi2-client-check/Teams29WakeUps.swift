import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29WakeUps() {
    let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p9.json")
    guard let data = try? Data(contentsOf: fixture),
          var event = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          var wire = (event["projects"] as? [String: [String: Any]])?["p9"],
          var wakes = wire["wakeups"] as? [[String: Any]] else { fail("Teams 29 P9: read fixture") }
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    func play() {
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self))
    }
    func wake(_ wire: [String: Any], audience: TeamWireAudience = .mac) -> WakeUpRow {
        try! audience.decoder().decode(WakeUpRow.self, from: JSONSerialization.data(withJSONObject: wire))
    }
    play()
    guard let project = session.teams?.visibleProject("p9"), project.activeTeams.count == 3 else { fail("Teams 29 P9: read leads") }
    let (lead, watcher, paused) = (project.activeTeams[0], project.activeTeams[1], project.activeTeams[2])
    let leadRows = LeadWakeWords.rows(in: project, team: lead)
    let watcherRows = LeadWakeWords.rows(in: project, team: watcher)
    guard leadRows.map(\.id) == ["build", "deploy", "work"], watcherRows.map(\.id) == ["mail", "labels", "alerts"],
          LeadWakeWords.rows(in: project, team: paused).isEmpty else { fail("Teams 29 P9: each kind/standing, reason first (row scope and order)") }
    let (build, deploy, work, mail) = (leadRows[0], leadRows[1], leadRows[2], watcherRows[0])
    let reason = "Off: It failed three times in a row: The command timed out."
    var stillOn = wakes[1]
    stillOn["on"] = true
    stillOn["allowed"] = true
    stillOn["asking"] = "n-stale"
    var wrongProject = wakes[0]
    wrongProject["projectId"] = "elsewhere"
    wire["wakeups"] = wakes + [wrongProject]
    event["projects"] = ["p9": wire]
    play()
    guard let mixed = session.teams?.visibleProject("p9"), LeadWakeWords.rows(in: mixed, team: lead) == leadRows,
          (leadRows + watcherRows).map(LeadWakeWords.kind) == ["command check", "command check", "work-list wake-up", "tool check", "tool check", "tool check"],
          (leadRows + watcherRows).map(LeadWakeWords.standing) == ["On", reason, "On", "Waits for your Allow under Needs you",
                                                                  "Not allowed: turn it off and on to be asked again", "Off"],
          LeadWakeWords.standing(wake(stillOn)) == reason,
          LeadWakeWords.tell(build) == "says only that it fired", LeadWakeWords.tell(mail) == "passes what it found", LeadWakeWords.tell(work) == nil,
          LeadWakeWords.every(build) == "1 minute", LeadWakeWords.every(deploy) == "5 minutes",
          LeadWakeWords.builtIn(above: "Orchestrator") == "Built in: a message from you or from Orchestrator, a report from a lead under it, the answer to its own question.",
          LeadWakeWords.builtIn(above: nil) == "Built in: a message from you, a report from a lead under it, the answer to its own question.",
          LeadWakeWords.cost == "pi² runs checks itself, without the model: a look that finds nothing uses no model. A tool's own service may still count the call.",
          LeadWakeWords.detail(build, folder: lead.folderNow, name: { _ in nil }) == "Runs “printf fixture” in /work/web, with LABEL, REGION, when its output is not empty",
          LeadWakeWords.detail(deploy, folder: lead.folderNow, name: { _ in nil }) == "Runs “printf fixture” in /work/web, with no variables, when its output changes",
          LeadWakeWords.detail(work, folder: nil, name: { $0 == "gh:example/web" ? "example/web" : nil }) ==
              "Wakes it when an issue is opened, a pull request is opened, a label is added on example/web"
    else { fail("Teams 29 P9: each kind/standing, reason first") }

    let utc = TimeZone(secondsFromGMT: 0)!
    guard deploy.failures == 3, LeadWakeWords.standing(deploy) == reason,
          LeadWakeWords.lastLook(build, timeZone: utc) == "Last looked 08:05: nothing new",
          LeadWakeWords.lastLook(deploy, timeZone: utc) == "Last looked 08:06: failed: The command timed out.",
          LeadWakeWords.lastLook(work, timeZone: utc) == "Last looked 08:07: found something",
          LeadWakeWords.lastLook(mail, timeZone: utc) == nil,
          LeadWakeWords.hour(work) == "woke it 3 times this hour", LeadWakeWords.hour(build) == "woke it 0 times this hour",
          LeadWakeWords.pending(work, lead: "Web platform") == "2 finds wait for Web platform",
          LeadWakeWords.pending(build, lead: "Web platform") == nil else { fail("Teams 29 P9: third failure/pending/hour") }

    var injected = wakes[3]
    var spec = injected["spec"] as! [String: Any]
    let sentinel = "DO NOT DRAW THIS ARGUMENT"
    spec["arguments"] = [sentinel: sentinel]
    injected["spec"] = spec
    let detail = LeadWakeWords.detail(wake(injected), folder: nil, name: { $0 == "Mail" ? "Inbox server" : nil })
    // The Mac's event omits both check specs but still carries the ordered rows.
    for index in wakes.indices where wakes[index]["kind"] as? String != "work" { wakes[index]["spec"] = nil }
    wire["wakeups"] = wakes
    event["projects"] = ["p9": wire]
    play()
    guard let summary = session.teams?.visibleProject("p9"),
          LeadWakeWords.rows(in: summary, team: lead).map(\.id) == ["build", "deploy", "work"],
          LeadWakeWords.rows(in: summary, team: watcher).map(\.id) == ["mail", "labels", "alerts"],
          summary.wakeups?.filter(LeadWakeWords.isCheck).allSatisfy({ $0.spec == nil }) == true,
          LeadWakeWords.rows(in: summary, team: lead).last == work,
          detail == "Calls Inbox server › list with 2 arguments", detail?.contains(sentinel) == false,
          LeadWakeWords.detail(wake(wakes[3], audience: .device), folder: nil, name: { _ in "Inbox server" }) == nil,
          LeadWakeWords.detail(wake(wakes[0], audience: .device), folder: lead.folderNow, name: { _ in nil }) == nil,
          LeadWakeWords.detail(build, folder: nil, name: { _ in nil }) == nil
    else { fail("Teams 29 P9: count not arg sentinel, absent spec") }

    wire["wakeups"] = nil // Older event, before any wake-up data.
    event["projects"] = ["p9": wire]
    play()
    guard let old = session.teams?.visibleProject("p9"), old.wakeups == nil,
          LeadWakeWords.rows(in: old, team: lead).isEmpty, session.teams?.visibleProject("flat") == nil else {
        fail("Teams 29 P9: absent wake-ups / flat")
    }
    transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)
    guard session.teams?.visibleProject("p9") == nil, transport.sent.count == sent else { fail("Teams 29 P9: preview off / zero sends") }
    print("pi2-client-check: Teams 29 P9 — each kind/standing, reason first; third failure/pending/hour; count not arg sentinel, absent spec")
    checkTeams29WakeControls()
}

@MainActor
private func checkTeams29WakeControls() {
    let data = try! Data(contentsOf: URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p10.json"))
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    var wire = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    func play() { transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: wire), as: UTF8.self)) }
    play()
    guard let project = session.teams?.visibleProject("p10"), let rows = project.wakeups, rows.count == 7 else {
        fail("Teams 29 P10: read fixture")
    }
    let (build, command, work, asking, unallowed, tool, review) = (rows[0], rows[1], rows[2], rows[3], rows[4], rows[5], rows[6])
    func exact(_ actual: [String: Any]?, _ expected: String) -> Bool {
        guard let actual, let expected = try? JSONSerialization.jsonObject(with: Data(expected.utf8)) as? [String: Any]
        else { return false }
        return NSDictionary(dictionary: actual).isEqual(to: expected)
    }
    let on = LeadWakeActions.Intent.toggle(true)
    let run = LeadWakeActions.Intent.run(confirmLimit: nil)
    let cmd = on.request(for: command, paused: nil)
    let tls = on.request(for: tool, paused: nil)
    guard cmd?.method == "wakeups.save", tls?.method == "wakeups.save",
          exact(cmd?.params, #"{"wakeup":{"id":"deploy","on":true}}"#),
          exact(tls?.params, #"{"wakeup":{"id":"alerts","on":true}}"#), on.request(for: build, paused: nil) == nil
    else { fail("Teams 29 P10: both short shapes/fresh card (request)") }
    var p10 = (wire["projects"] as! [String: [String: Any]])["p10"]!
    var wakes = p10["wakeups"] as! [[String: Any]]
    for (index, card) in [(1, "n-command"), (5, "n-tool")] {
        wakes[index].merge(["on": true, "asking": card, "revision": 2, "offBecause": NSNull()]) { _, new in new }
    }
    p10["wakeups"] = wakes
    wire["projects"] = ["p10": p10]
    play()
    for (index, card) in [(1, "n-command"), (5, "n-tool")] {
        guard let fresh = session.teams?.visibleProject("p10")?.wakeups?[index], fresh.asking == card,
              !fresh.allowed, LeadWakeWords.standing(fresh) == "Waits for your Allow under Needs you",
              run.request(for: fresh, paused: nil) == nil else { fail("Teams 29 P10: both short shapes/fresh card (committed event)") }
    }
    print("pi2-client-check: Teams 29 P10 — both short shapes/fresh card")

    let old = on.request(for: command, paused: nil, shortSave: false)
    guard old?.method == "wakeups.save", exact(old?.params,
        #"{"wakeup":{"id":"deploy","projectId":"p10","team":"t-web","title":"Deploy status","words":"Look at the deploy.","kind":"command","spec":{"command":"printf fixture","variables":[],"when":"changed"},"every":5,"tell":"fired","on":true}}"#),
        LeadWakeActions.needsToolEditor(tool, shortSave: false), !LeadWakeActions.needsToolEditor(tool, shortSave: true),
        on.request(for: tool, paused: nil, shortSave: false) == nil
    else { fail("Teams 29 P10: old full command vs tool opens with no save") }
    print("pi2-client-check: Teams 29 P10 — old full command vs tool opens with no save")

    let saved = on.request(for: work, paused: nil)
    guard saved?.method == "wakeups.save", exact(saved?.params,
        #"{"wakeup":{"id":"work","projectId":"p10","team":"t-web","title":"Review changes","words":"A note for the person.","kind":"work","spec":{"list":"gh:example/web","events":["itemOpened","pullOpened","labelAdded"]},"every":5,"tell":"fired","on":true}}"#)
    else { fail("Teams 29 P10: work exact spec") }
    print("pi2-client-check: Teams 29 P10 — work exact spec")

    let deleting = LeadWakeActions.Intent.delete(confirmed: true).request(for: work, paused: nil)
    let off = LeadWakeActions.Intent.toggle(false).request(for: asking, paused: nil)
    let name = project.activeTeams.first { $0.id == review.team && $0.paused != nil }?.confirmedName
    let test = "delete cancel; off/asking/unallowed/paused no run; exact confirmLimit retry/error"
    guard LeadWakeActions.Intent.delete(confirmed: false).request(for: work, paused: nil) == nil,
          deleting?.method == "wakeups.delete", exact(deleting?.params, #"{"id":"work"}"#),
          off?.method == "wakeups.turnOff", exact(off?.params, #"{"id":"mail"}"#),
          [command, asking, unallowed].allSatisfy({ run.request(for: $0, paused: nil) == nil }),
          name == "Release review", run.request(for: review, paused: name) == nil,
          LeadWakeActions.runHelp(review, paused: name) == "Release review is paused: resume it first.",
          LeadWakeActions.runHelp(command, paused: nil) == "Turn it on and allow it first.",
          LeadWakeActions.runHelp(asking, paused: nil) == "Allow it under Needs you first."
    else { fail("Teams 29 P10: \(test) (action gates)") }
    let error = EngineError(message: "Past the project's limit: Today’s spending.", data: ["limit": .object([
        "id": .string("limit-1"), "limit": .string("dailySpend"), "reason": .string("Today’s spending")])])
    let limit = run.limit(after: error)
    let retry = LeadWakeActions.Intent.run(confirmLimit: limit?.id)
    let first = run.request(for: build, paused: nil)
    let second = retry.request(for: build, paused: nil)
    let refusal = EngineError(message: "This wake-up is running now.")
    transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)
    guard first?.method == "wakeups.runNow", exact(first?.params, #"{"id":"build"}"#),
          second?.method == first?.method, exact(second?.params, #"{"id":"build","confirmLimit":"limit-1"}"#),
          limit?.reason == "Today’s spending", retry.limit(after: error) == nil, run.limit(after: refusal) == nil,
          retry.request(for: asking, paused: nil) == nil, session.teams?.visibleProject("p10") == nil,
          session.teams?.visibleProject("flat") == nil, transport.sent.count == sent
    else { fail("Teams 29 P10: \(test) (limit and refusal)") }
    print("pi2-client-check: Teams 29 P10 — \(test)")
}

#if os(macOS) && (PI2_DEVELOPMENT || DEBUG)
@MainActor
func checkTeams29WakeDetails() async {
    let data = try! Data(contentsOf: URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p12.json"))
    let fixture = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    let summary = fixture["summary"] as! [String: Any]
    let result = fixture["reply"]!
    let transport = WakeLoopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sentCount
    let route = LeadPageRoute(projectID: "p12", teamID: "t-web")
    func play(_ event: [String: Any]) {
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self))
    }
    func input(_ route: LeadPageRoute, selected: Bool = true) -> LeadWakeDetailRead.Input? {
        LeadWakeDetailRead.Input(route: route, event: session.teams, arrival: session.teamsArrival,
                                 connection: session.transport.map(ObjectIdentifier.init), selected: selected)
    }
    func watch() -> LeadWakeDetailRead { LeadWakeDetailRead(watching: { input(route) }, onChange: {}) }

    play(summary)
    let snapshot = session.teams
    checkWakeSummaryDecoders(summary, live: snapshot)
    let read = watch()
    play(summary)
    guard session.teams == snapshot, !read.accepts(read.input), !read.accepts(input(route)) else {
        fail("Teams 29 P12: equal event must invalidate the previous reading")
    }
    let nextRead = watch()
    play(summary)
    guard session.teams == snapshot, !nextRead.accepts(nextRead.input), !nextRead.accepts(input(route)) else {
        fail("Teams 29 P12: observation must re-arm for the next equal event")
    }
    let replyRead = watch()
    let arrival = session.teamsArrival
    play(["event": "teams", "preview": "not a boolean", "projects": [:]])
    guard session.teams == snapshot, session.teamsArrival == arrival, replyRead.accepts(input(route)),
          transport.sentCount == sent else { fail("Teams 29 P12: malformed event neither publishes nor requests") }

    transport.onSend = { [weak transport] data in
        guard let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              request["method"] as? String == "teams.list", let id = request["id"] as? Int,
              (request["params"] as? [String: Any])?.isEmpty == true else { fail("Teams 29 P12: exact list request") }
        let line = try! JSONSerialization.data(withJSONObject: ["id": id, "result": result])
        transport?.play(String(decoding: line, as: UTF8.self))
    }
    guard let reply = try? await session.call(LeadWakeDetailRead.method, LeadWakeDetailRead.params),
          transport.sentCount == sent + 1, session.teams == snapshot, session.teamsArrival == arrival,
          replyRead.accepts(input(route)) else { fail("Teams 29 P12: a list reply must not trigger another refresh") }
    let rows = LeadWakeDetailRead.decode(reply, for: route)
    let utc = TimeZone(secondsFromGMT: 0)!
    guard let source = session.teams?.visibleProject("p12"), let summaryRows = source.wakeups,
          summaryRows.map(\.id) == ["work", "command", "tool"], summaryRows.filter(LeadWakeWords.isCheck).allSatisfy({ $0.spec == nil }),
          watch().accepts(input(route)), rows.map(\.id) == ["command", "tool"],
          LeadWakeWords.detail(rows[0], folder: "/work/web", name: { _ in nil }) == "Runs “printf fixture” in /work/web, with REGION, when its output changes",
          LeadWakeWords.standing(rows[0]) == "Off: It failed three times in a row: The command timed out.",
          LeadWakeWords.lastLook(rows[0], timeZone: utc) == "Last looked 00:00: failed: The command timed out.",
          LeadWakeWords.detail(rows[1], folder: nil, name: { _ in nil }) == "Calls Service › list with 2 arguments",
          LeadWakeDetailRead.decode(.null, for: route).isEmpty,
          LeadWakeDetailRead.decode(reply, for: LeadPageRoute(projectID: "p12", teamID: "t-other")).isEmpty
    else { fail("Teams 29 P12: spec-free summaries and fresh detail reads on equal events") }
    print("pi2-client-check: Teams 29 P12 — spec-free summaries and fresh detail reads on equal events")

    let removed: [String: Any] = ["event": "teams", "preview": true, "projects": [:]]
    let off: [String: Any] = ["event": "teams", "preview": false, "projects": summary["projects"]!]
    var changed = summary
    var projects = summary["projects"] as! [String: [String: Any]]
    projects["p12"]?["depth"] = 4
    changed["projects"] = projects
    for event in [changed, off, removed] {
        let old = watch()
        play(event)
        let rejects = !old.accepts(input(route))
        play(summary)
        guard rejects, !old.accepts(input(route)), watch().accepts(input(route)) else {
            fail("Teams 29 P12: stale/off/removal dropped")
        }
    }
    let beforeReconnect = watch()
    session.connect(Loopback())
    guard !read.accepts(input(route, selected: false)), !beforeReconnect.accepts(input(route)),
          watch().accepts(input(route)) else { fail("Teams 29 P12: stale/off/removal dropped (selection/session)") }
    print("pi2-client-check: Teams 29 P12 — stale/off/removal dropped")

    let flat = LeadPageRoute(projectID: "flat", teamID: "t-web")
    guard LeadWakeDetailRead.method == "teams.list", LeadWakeDetailRead.params.isEmpty,
          input(flat) == nil, transport.sentCount == sent + 1 else { fail("Teams 29 P12: no args / one reply without a refresh loop") }
    print("pi2-client-check: Teams 29 P12 — exact list request; reply does not trigger a refresh")
}

private func checkWakeSummaryDecoders(_ summary: [String: Any], live: TeamsEvent?) {
    func read(_ event: [String: Any], with decoder: JSONDecoder) -> TeamsEvent {
        try! decoder.decode(TeamsEvent.self, from: JSONSerialization.data(withJSONObject: event))
    }
    let macSummary = TeamWireAudience.macSummaryDecoder()
    let macDetail = TeamWireAudience.mac.decoder()
    guard read(summary, with: macSummary) == live,
          read(summary, with: macDetail).visibleProject("p12")?.wakeups?.map(\.id) == ["work"] else {
        fail("Teams Q2: board fixture matches live; Mac detail requires command and tool specs")
    }

    var projects = summary["projects"] as! [String: [String: Any]]
    var project = projects["p12"]!
    let rows = project["wakeups"] as! [[String: Any]]
    func row(_ index: Int, _ id: String, _ spec: Any?, kind: String? = nil) -> [String: Any] {
        var row = rows[index]
        row["id"] = id
        row["spec"] = spec
        if let kind { row["kind"] = kind }
        return row
    }
    project["wakeups"] = rows + [
        row(1, "null-spec", NSNull()), row(2, "bad-spec", ["serverId": 1]), row(0, "missing-work", nil),
        row(1, "future", ["futureField": true], kind: "future"), row(1, "device-command", ["when": "changed", "variableCount": 1]),
        row(2, "device-tool", ["server": "Service", "tool": "list", "argumentCount": 2, "wakeForExisting": false])
    ]
    projects["p12"] = project
    let mixed = summary.merging(["projects": projects]) { _, new in new }
    let expected = ["work", "command", "tool", "future"]
    let macRows = read(mixed, with: macSummary).visibleProject("p12")?.wakeups
    let deviceRows = read(mixed, with: TeamWireAudience.device.decoder()).visibleProject("p12")?.wakeups
    guard macRows?.map(\.id) == expected, macRows?.last?.spec == nil,
          deviceRows?.map(\.id) == expected + ["device-command", "device-tool"], deviceRows?[1].spec == nil, deviceRows?[2].spec == nil,
          case .deviceCommand(let command) = deviceRows?[4].spec, command.variableCount == 1,
          case .deviceTool(let tool) = deviceRows?[5].spec, tool.server == "Service", tool.argumentCount == 2 else {
        fail("Teams Q2: only absent check specs are accepted; unknown, work and device rows retain their rules")
    }
    print("pi2-client-check: Teams Q2 — Mac summary and detail differ only on missing check specs; device and malformed rows unchanged")
}
#endif
