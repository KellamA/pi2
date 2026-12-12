import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29WithoutAsking() {
    let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p3.json")
    guard let data = try? Data(contentsOf: fixture),
          var event = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          var wire = (event["projects"] as? [String: [String: Any]])?["p3"],
          let rows = wire["teams"] as? [[String: Any]],
          let expected = event["expectedDetails"] as? [String: String],
          let topDetail = expected["top"], let intermediateDetail = expected["intermediate"],
          let unknownBlocker = expected["unknownBlocker"], let unknownEffective = expected["unknownEffective"]
    else { fail("Teams 29: read p3 fixture") }
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    func play(_ event: [String: Any]) {
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self))
    }
    func replay(_ rows: [[String: Any]], preview: Bool = true) {
        wire["teams"] = rows
        event["projects"] = ["p3": wire]
        event["preview"] = preview
        play(event)
    }
    func page(_ id: String, projectID: String = "p3") -> (TeamRow, TeamsRow)? {
        let route = LeadPageRoute(projectID: projectID, teamID: id)
        guard let project = session.teams?.visibleProject(projectID),
              case .page(let team) = route.destination(preview: session.teams?.preview == true, in: project) else { return nil }
        return (team, project)
    }
    // Top's ordinary switches are a separate event; TeamsRow.answerQuestions belongs to the Orchestrator alone.
    transport.play(#"{"event":"projects","projects":[{"id":"p3","name":"Shop","orchestratorId":"orch","settings":{"withoutAsking":{"merge":false},"wakeOnReports":false,"limits":{}}}]}"#)
    guard let top = session.projects.first(where: { $0.id == "p3" })?.settings?.withoutAsking else { fail("Teams 29: read p3 top switches") }
    func blocker(_ key: String, _ team: TeamRow, _ project: TeamsRow, top: [String: Bool]) -> String? {
        TeamSwitches.blocker(for: key, team: team, in: project, top: top)
    }
    func lines(_ team: TeamRow, _ project: TeamsRow, top: [String: Bool]) -> [TeamSwitches.Line] {
        TeamSwitches.lines(team: team, in: project, top: top)
    }
    replay(rows)
    guard let (web, project) = page("t-web"), let (catalog, _) = page("t-catalog"),
          let (api, _) = page("t-api"), let (watcher, _) = page("t-watch") else { fail("Teams 29: read p3 rows") }
    let direct = lines(web, project, top: top)
    let nested = lines(catalog, project, top: top)
    let merge = "Merge pull requests: on"
    let answer = "Answer its team's questions for you: on"
    func line(_ title: String, _ lines: [TeamSwitches.Line]) -> TeamSwitches.Line? { lines.first { $0.text == title } }
    guard blocker("merge", web, project, top: top) == "the Orchestrator",
          line(merge, direct)?.detail == topDetail,
          line(merge, direct)?.spoken == "Merge pull requests, on, does not hold: the Orchestrator's is off",
          blocker("merge", catalog, project, top: top) == "API", // API is nearer than the Orchestrator.
          line(merge, nested)?.detail == intermediateDetail,
          blocker("merge", api, project, top: top) == nil,
          line("Merge pull requests: off", lines(api, project, top: top))?.spoken == "Merge pull requests, off"
    else { fail("Teams 29: top blocks merge") }
    let questions = top.merging(["answerQuestions": project.answerQuestions]) { _, new in new }
    guard blocker("answerQuestions", catalog, project, top: questions) == "API",
          line(answer, nested)?.detail == intermediateDetail,
          line(answer, nested)?.spoken == "Answer its team's questions for you, on, does not hold: API's is off"
    else { fail("Teams 29: intermediate blocks answerQuestions") }

    // Even an inconsistent effective value must never be explained by the Orchestrator's question switch.
    var mismatched = rows
    var effective = web.effective
    effective["answerQuestions"] = false
    mismatched[0]["effective"] = effective
    replay(mismatched)
    guard let (old, oldProject) = page(web.id), !project.answerQuestions,
          line(answer, direct)?.spoken == "Answer its team's questions for you, on", line(answer, direct)?.detail == nil,
          blocker("answerQuestions", old, oldProject, top: questions) == nil
    else { fail("Teams 29: top answerQuestions ignored") }

    guard lines(watcher, project, top: top).map(\.text) == ["Ask you a question: always", "A watcher's reports go to you and wake nobody."],
          direct.map(\.text) == ["Start agents: on", "File work: on", "Close work: off", "Make and change agents: off",
                                 "Add rules: off", merge, "Release: off", "Go past limits: off", answer,
                                 "Its reports wake Orchestrator at once: on",
                                 "A report still waits for the project's limits, as any input to a lead does.",
                                 "Never more than Orchestrator's: a switch off there is off here."],
          catalog.paused != nil, nested.suffix(3).map(\.text) == ["Its reports wake API at once: off",
              "A report still waits for the project's limits, as any input to a lead does.",
              "Never more than API's: a switch off there is off here."]
    else { fail("Teams 29: watcher lines/default report on") }

    var sparse = rows
    sparse[0]["withoutAsking"] = web.withoutAsking.filter { $0.key != "release" }
    sparse[0]["effective"] = web.effective.filter { $0.key != "startAgents" }
    sparse.remove(at: 1)
    replay(sparse)
    guard let (sparseWeb, sparseProject) = page(web.id), let (orphan, _) = page(catalog.id),
          line(merge, lines(sparseWeb, sparseProject, top: [:]))?.detail == unknownBlocker,
          line("Start agents: on", lines(sparseWeb, sparseProject, top: top))?.detail == unknownEffective,
          line("Release: not available", lines(sparseWeb, sparseProject, top: top)) != nil,
          blocker("merge", orphan, sparseProject, top: top) == nil,
          lines(orphan, sparseProject, top: top).last?.text == "The name of the lead above is not available."
    else { fail("Teams 29: missing switch readings and above") }

    replay(rows, preview: false)
    guard page(web.id) == nil, page(web.id, projectID: "flat") == nil else { fail("Teams 29: P3 preview off") }
    replay(rows)
    guard page(web.id, projectID: "flat") == nil else { fail("Teams 29: P3 flat with preview on") }
    play(["event": "teams", "preview": true, "projects": [:]])
    guard page(web.id) == nil, transport.sent.count == sent else { fail("Teams 29: P3 flat and zero sends") }
    print("pi2-client-check: Teams 29 P3 — top blocks merge; intermediate blocks answerQuestions; top answerQuestions ignored; watcher lines/default report on")
}
