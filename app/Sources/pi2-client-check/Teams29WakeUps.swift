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
    // Model both spec-free projections without switching the production Mac receive path's audience.
    for index in wakes.indices where wakes[index]["kind"] as? String != "work" { wakes[index]["spec"] = nil }
    wire["wakeups"] = wakes
    event["projects"] = ["p9": wire]
    play()
    guard let summary = session.teams?.visibleProject("p9"),
          LeadWakeWords.rows(in: summary, team: lead) == [work], LeadWakeWords.rows(in: summary, team: watcher).isEmpty,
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
}
