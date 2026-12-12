import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29Route() {
    let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p16.json")
    let transport = Loopback(), session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    var event = try! JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as! [String: Any]
    let id = "p16"
    var project = (event["projects"] as! [String: [String: Any]])[id]!
    let rows = project["teams"] as! [[String: Any]]
    func play(_ teams: [[String: Any]], preview: Bool = true, removed: [[String: Any]]? = nil) {
        project["teams"] = teams
        project["removed"] = removed
        event["projects"] = [id: project]
        event["preview"] = preview
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self))
    }
    let build = LeadPageRoute(projectID: id, teamID: "t-route1")
    let inbox = LeadPageRoute(projectID: id, teamID: "t-route2")
    play(rows)
    let visible = session.teams?.visibleProject(id)
    guard build.target(.name, preview: true, in: visible) == .page,
          build.target(.menu, preview: true, in: visible) == .page,
          build.target(.row, preview: true, in: visible) == .conversation(21),
          inbox.target(.row, preview: true, in: visible) == nil,
          inbox.target(.menu, preview: true, in: visible) == .page,
          build.target(.row, preview: false, in: visible) == nil,
          build.target(.name, preview: true, in: nil) == nil else { fail("Teams 29 P16: menu/name vs row") }

    func choose(_ name: String, in project: TeamsRow?, preview: Bool = true) -> LeadPageRoute.NameChoice {
        LeadPageRoute.named(name, projectID: id, preview: preview, in: project, agentName: { $0 == "release" ? "Release agent" : nil })
    }
    var older = rows
    older[2].removeValue(forKey: "confirmedName")
    play(older)
    let old = session.teams?.visibleProject(id)
    older[1]["confirmedName"] = "BUILD"
    play(older)
    guard choose("build", in: visible) == .page(build), choose("Build", in: visible, preview: false) == .missing,
          choose("Build", in: session.teams?.visibleProject(id)) == .ambiguous,
          choose("Release agent", in: old) == .page(LeadPageRoute(projectID: id, teamID: "t-route3")),
          choose("Unknown", in: visible) == .missing,
          !build.isDrawn(nil, preview: true, in: visible), !build.isDrawn(inbox, preview: true, in: visible),
          build.isDrawn(build, preview: true, in: visible), !build.isDrawn(build, preview: false, in: visible)
    else { fail("Teams 29 P16: copy selects/draws, refuses ambiguous") }

    var tombstone = rows[0]
    tombstone["removedAt"] = 1796659200000
    let notice = "Build was removed. Restore it from the Archive."
    func landing() -> LeadPageRoute.Return? {
        let state = session.teams
        return build.returnFromPage(preview: state?.preview == true, visible: state?.visibleProject(id), record: state?.projects[id])
    }
    play(Array(rows.dropFirst()), removed: [tombstone])
    guard build.back(from: build) == nil, build.back(from: inbox) == inbox,
          landing()?.toNow == false, landing()?.notice == notice else { fail("Teams 29 P16: last removal/back, off to Now (siblings)") }
    play([], removed: [tombstone])
    guard landing()?.toNow == true, landing()?.notice == notice,
          !build.isDrawn(build, preview: true, in: session.teams?.visibleProject(id))
    else { fail("Teams 29 P16: last removal/back, off to Now (last tombstone)") }
    transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)
    guard landing()?.toNow == true, landing()?.notice == nil, transport.sent.count == sent
    else { fail("Teams 29 P16: last removal/back, off to Now (off and zero sends)") }
    print("pi2-client-check: Teams 29 P16 — menu/name vs row; copy selects/draws, refuses ambiguous; last removal/back, off to Now")
}
