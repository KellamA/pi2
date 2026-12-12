import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29() {
    let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p1.json")
    guard let data = try? Data(contentsOf: fixture),
          var event = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { fail("Teams 29: read p1 fixture") }
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    func play(_ event: [String: Any]) {
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self))
    }
    play(event)
    guard let project = session.teams?.visibleProject("p1"), project.activeTeams.count == 3 else { fail("Teams 29: read lead rows") }
    let (first, watcher, paused) = (project.activeTeams[0], project.activeTeams[1], project.activeTeams[2])
    let web = LeadPageRoute(projectID: "p1", teamID: first.id)
    let watch = LeadPageRoute(projectID: "p1", teamID: watcher.id)
    let other = LeadPageRoute(projectID: "p2", teamID: watcher.id)
    guard first.confirmedName == watcher.confirmedName, LeadPageRoute.resolve(watcher.id, in: project) == watcher,
          LeadPageRoute.resolve("Web platform", in: project) == nil,
          other.destination(preview: true, in: project) == .teams(removal: nil),
          web.destination(preview: true, in: project) == .page(first),
          web.destination(preview: true, in: session.teams?.visibleProject("flat")) == .teams(removal: nil)
    else { fail("Teams 29: same name exact id") }

    var wire = (event["projects"] as! [String: [String: Any]])["p1"]!
    let rows = wire["teams"] as! [[String: Any]]
    var tombstone = rows[0]
    tombstone["removedAt"] = 1796659200000
    wire["teams"] = Array(rows.dropFirst()) + [tombstone]
    wire["removed"] = [tombstone]
    event["projects"] = ["p1": wire]
    play(event)
    guard let after = session.teams?.visibleProject("p1") else { fail("Teams 29: off/back/removal (board vanished with siblings)") }
    let notice = "Web platform was removed. Restore it from the Archive."
    guard web.back(from: web) == nil, web.back(from: other) == other, web.back(from: watch) == watch,
          LeadPageRoute.resolve(first.id, in: after) == nil,
          web.destination(preview: true, in: after) == .teams(removal: notice),
          watch.destination(preview: true, in: after) == .page(watcher) else { fail("Teams 29: off/back/removal (Back and siblings)") }
    wire["teams"] = [] as [[String: Any]]
    event["projects"] = ["p1": wire]
    play(event)
    guard session.teams?.visibleProject("p1") == nil,
          web.destination(preview: true, in: session.teams?.projects["p1"]) == .teams(removal: notice)
    else { fail("Teams 29: off/back/removal (last team)") }
    event["preview"] = false
    play(event)
    guard web.destination(preview: session.teams?.preview == true, in: project) == .now,
          web.conversation(preview: false, in: project) == nil else { fail("Teams 29: off/back/removal (off beats a stale row)") }
    transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)
    guard web.destination(preview: session.teams?.preview == true, in: session.teams?.projects["p1"]) == .now else {
        fail("Teams 29: off/back/removal (off with no rows)")
    }

    let profile = try! JSONDecoder().decode(AgentProfile.self, from: Data(#"{"id":"web","name":"Web agent","description":"","color":"blue","model":{"provider":"demo","modelId":"demo-1"},"instructions":"","access":"ask","delegates":[],"createdAt":0}"#.utf8))
    func header(_ team: TeamRow, lead: AgentProfile? = nil, names: Bool = true) -> LeadPageHeader {
        LeadPageHeader(team: team, in: project, lead: lead, modelName: { names && $0 == profile.model ? "Demo model" : nil },
                       agentName: { names && $0 == profile.id ? profile.name : nil },
                       projectName: { names && $0 == "release-source" ? "Releases" : nil })
    }
    let lead = header(first, lead: profile)
    let watching = header(watcher, lead: profile)
    let held = header(paused)
    let joined = LeadPageRoute(projectID: "p1", teamID: paused.id)
    guard lead.model == "Demo model", header(first, lead: profile, names: false).model == "demo-1", header(first).model == nil,
          lead.spoken == "Web platform, Level 1, reports to Orchestrator",
          lead.origin?.prefix == "made by", lead.origin?.name == "you", lead.origin?.agentWords == false,
          lead.origin?.date.timeIntervalSince1970 == 1796572800,
          watching.level == "Level 2", watching.reportsTo == "Web platform", watching.model == nil,
          watching.marks == ["watcher"], watching.origin?.prefix == "made by a proposal of",
          watching.origin?.name == "Web agent", watching.origin?.agentWords == true, header(watcher, names: false).origin == nil,
          held.marks == ["paused"], held.origin?.prefix == "made by joining", held.origin?.name == "Releases",
          header(paused, names: false).origin == nil,
          web.conversation(preview: true, in: project) == 21, web.conversation(preview: true, in: after) == nil,
          watch.conversation(preview: true, in: project) == nil, joined.conversation(preview: true, in: project) == 40,
          !web.canReverse(in: project), !watch.canReverse(in: project), joined.canReverse(in: project),
          transport.sent.count == sent else { fail("Teams 29: model/level/origin; Open needs conversation (zero new sends)") }
    print("pi2-client-check: Teams 29 P1 — same name exact id; off/back/removal; model/level/origin; Open needs conversation")
    checkTeams29WakeUps()
}
