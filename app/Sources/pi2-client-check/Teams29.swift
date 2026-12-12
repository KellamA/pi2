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

    let p2Fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p2.json")
    guard let p2Data = try? Data(contentsOf: p2Fixture),
          let p2Event = (try? JSONSerialization.jsonObject(with: p2Data)) as? [String: Any] else { fail("Teams 29: read p2 fixture") }
    play(p2Event)
    guard let p2 = session.teams?.visibleProject("p2"),
          let platform = LeadPageRoute.resolve("t-platform", in: p2), let api = LeadPageRoute.resolve("t-api", in: p2),
          let mailbox = LeadPageRoute.resolve("t-watch", in: p2), let review = LeadPageRoute.resolve("t-review", in: p2),
          let docs = LeadPageRoute.resolve("t-docs", in: p2), let index = LeadPageRoute.resolve("t-index", in: p2)
    else { fail("Teams 29: read p2 rows") }
    let apiProfile = try! JSONDecoder().decode(AgentProfile.self, from: Data(#"{"id":"api","projectId":"p2","name":"API agent","description":"","color":"blue","instructions":"Review endpoint changes.","access":"ask","delegates":[],"createdAt":0}"#.utf8))
    func profileFor(_ id: String) -> AgentProfile? { id == apiProfile.id ? apiProfile : nil }
    let editRoute = LeadPageRoute(projectID: "p2", teamID: api.id)
    var openings: [[String]] = []
    func open(_ agent: String, _ project: String) { openings.append([agent, project]) }
    LeadTeamFacts.edit(preview: true, route: editRoute, in: p2, agent: profileFor, open: open)
    LeadTeamFacts.edit(preview: false, route: editRoute, in: p2, agent: profileFor, open: open)
    LeadTeamFacts.edit(preview: true, route: editRoute, in: nil, agent: profileFor, open: open)
    LeadTeamFacts.edit(preview: true, route: editRoute, in: p2, agent: { _ in nil }, open: open)
    LeadTeamFacts.edit(preview: true, route: other, in: p2, agent: profileFor, open: open)
    guard openings == [[api.lead, "p2"]], LeadTeamFacts.job(team: api, lead: apiProfile) == "Review endpoint changes.",
          LeadTeamFacts.job(team: platform, lead: apiProfile) == nil, transport.sent.count == sent
    else { fail("Teams 29: Edit no save") }

    func name(_ id: String) -> String? { ["api": "API agent", "tester": "Test agent", "review": "Review agent"][id] }
    func facts(_ team: TeamRow, in project: TeamsRow = p2) -> [String] {
        LeadTeamFacts.rows(team: team, project: project, name: name)
    }
    guard facts(api)[1] == "Work list: Platform · kept by pi² (Platform's)",
          facts(platform)[1] == "Work list: Kept by pi² (Platform's)",
          facts(docs)[1] == "Work list: acme/docs (Docs's)", facts(index)[1] == "Work list: acme/docs (Docs's)",
          facts(mailbox)[1] == "Work list: Project list (Orchestrator's)"
    else { fail("Teams 29: grandparent/carried list owner") }

    var p2Wire = (p2Event["projects"] as! [String: [String: Any]])["p2"]!
    let newRows = p2Wire["teams"] as! [[String: Any]]
    func replay(_ rows: [[String: Any]], members: [String: String] = p2.members) -> TeamsRow {
        p2Wire["teams"] = rows
        p2Wire["members"] = members
        play(p2Event.merging(["projects": ["p2": p2Wire]]) { _, new in new })
        guard let project = session.teams?.visibleProject("p2") else { fail("Teams 29: replay p2 wire") }
        return project
    }
    var oldRows = newRows
    oldRows[0].removeValue(forKey: "ownedListId")
    oldRows[2].removeValue(forKey: "sharedWithYou")
    // The same id on an unrelated row is not evidence that it owns this team's list.
    let unrelated = newRows[0].merging(["id": "t-other-list", "confirmedName": "Unrelated"]) { _, new in new }
    let old = replay(oldRows + [unrelated])
    guard let oldAPI = LeadPageRoute.resolve(api.id, in: old),
          facts(oldAPI, in: old)[1] == "Work list: Kept by pi² (owner unavailable)"
    else { fail("Teams 29: grandparent/carried list owner (missing ownership)") }
    for i in 0...2 { oldRows[i]["listNow"] = "pi2:t-platform" }
    let local = replay(oldRows)
    guard let localAPI = LeadPageRoute.resolve(api.id, in: local), facts(localAPI, in: local)[1] == facts(api)[1]
    else { fail("Teams 29: grandparent/carried list owner (ordinary older local list)") }

    let noisyWatcher = replay(newRows, members: p2.members.merging(["tester": mailbox.id]) { _, new in new })
    let formatted = LeadTeamFacts.lines(team: api, project: p2, name: name, folderName: { "~" + $0 })
    guard facts(platform)[0] == "Folder: /work/shop", facts(api)[0] == "Folder: /work/shop (the folder above)",
          facts(mailbox, in: noisyWatcher)[0] == "Folder: No folder", formatted[0].text == "Folder: ~/work/shop (the folder above)",
          facts(mailbox, in: noisyWatcher)[2] == "A watcher has no agents.", facts(api)[2] == "Agents: Test agent",
          facts(review)[2] == "Agents: none yet", formatted[2].parts == [.plain("Agents: "), .agentName("Test agent")],
          formatted[2].spoken == "Agents: in Test agent's words, Test agent"
    else { fail("Teams 29: inherited/no folder; no watcher agents") }
    guard facts(api).dropFirst(3) == ["Shared files: api.md with Reviews, Docs", "platform.md, shared by Platform"],
          facts(oldAPI, in: old).dropFirst(3) == ["Shared files: api.md with Reviews, Docs", "Incoming shared files are not available."],
          facts(index).count == 3, transport.sent.count == sent
    else { fail("Teams 29: incoming share absent/named") }
    play(["event": "teams", "preview": true, "projects": [:]])
    guard session.teams?.visibleProject("p2") == nil, transport.sent.count == sent else { fail("Teams 29: P2 flat and zero sends") }
    print("pi2-client-check: Teams 29 P2 — Edit no save; grandparent/carried list owner; inherited/no folder; no watcher agents; incoming share absent/named")
    checkTeams29Plans()
    checkTeams29WakeUps()
    checkTeams29WithoutAsking()
    checkTeams29Conversation()
    checkTeams29Today()
    checkTeams29Editor()
    checkTeams29Schedules()
    checkTeams29Review()
    checkTeams29ToolEditor()
    checkTeams29WorkEditor()
    checkTeams29Route()
}
