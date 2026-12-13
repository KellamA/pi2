import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29Today() {
    let watcherCheck = "watcher only, attributed reasons, inactive turn"
    let proposalCheck = "old proposal decided today"
    let spendCheck = "spend absent, never project/unattributed"
    let wakeCheck = "zero vs absent wakes"
    func expect(_ condition: Bool, _ name: String) {
        if !condition { fail("Teams 29 P5: \(name)") }
    }
    let transport = Loopback(), session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent
    let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p5.json")
    guard let data = try? Data(contentsOf: fixture),
          let event = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let wire = (event["projects"] as? [String: [String: Any]])?["p5"] else { fail("Teams 29 P5: read fixture") }
    func play(_ wire: [String: Any]) -> TeamsRow {
        let packet = event.merging(["projects": ["p5": wire]]) { _, new in new }
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: packet), as: UTF8.self))
        guard let row = session.teams?.visibleProject("p5") else { fail("Teams 29 P5: decoded fixture") }
        return row
    }
    let project = play(wire)
    guard let team = LeadPageRoute.resolve("t-feedback", in: project),
          let lead = LeadPageRoute.resolve("t-reviews", in: project),
          let rows = project.proposals else { fail("Teams 29 P5: decoded leads and proposals") }
    let day = DateInterval(start: Date(timeIntervalSince1970: 1796601600), duration: 86400)
    let why = "The Mail server brings in outside text."
    let outside = LeadPageToday.outside(team: team, project: project)
    expect(LeadPageToday.outside(team: lead, project: project) == nil && outside?.reasons.first == why &&
           outside?.spokenReason(why) == "from outside, in Feedback's words: \(why)" &&
           outside?.tools == "Mail › Search" && outside?.listOwner == "Reviews" && outside?.lookOver == [
            "Look-over: you",
            "A turn of Reviews was chosen, but it is not in force: change the look-over on Edit Team to allow it."
           ], watcherCheck)
    func changingWatcher(_ changes: ([String: Any]) -> [String: Any]) -> TeamRow {
        var teams = wire["teams"] as! [[String: Any]]
        teams[1] = changes(teams[1])
        return play(wire.merging(["teams": teams]) { _, new in new }).activeTeams[1]
    }
    let active = changingWatcher { $0.merging(["lookOverActive": "turn"]) { _, new in new } }
    let oldWatcher = changingWatcher { $0.filter { !["lookOverActive", "watcherTools"].contains($0.key) } }
    expect(LeadPageToday.outside(team: active, project: project)?.lookOver == ["Look-over: a turn of Reviews"] &&
           LeadPageToday.outside(team: oldWatcher, project: project)?.lookOver == ["Look-over is not available."], watcherCheck)

    let old = play(wire.filter { !["spend", "proposals", "lookOvers"].contains($0.key) })
    let waiting = (wire["proposals"] as! [[String: Any]])[1].filter { $0.key != "decision" }
        .merging(["state": "waiting"]) { _, new in new }
    let beforeDecisions = play(wire.filter { $0.key != "lookOvers" }.merging(["proposals": [waiting]]) { _, new in new })
    expect(LeadPageToday.proposalCounts(rows + rows, watcher: team.id, day: day) == ["proposed": 1, "filed": 1, "dropped": 1, "left": 0] &&
           LeadPageToday.proposalLines(project: project, team: team, day: day) == ["Proposed 1 · filed 1 · dropped 1 · left for you 0"] &&
           LeadPageToday.proposalLines(project: project, team: lead, day: day).isEmpty &&
           LeadPageToday.proposalLines(project: old, team: team, day: day) == ["Proposals are not available."] &&
           LeadPageToday.proposalLines(project: beforeDecisions, team: team, day: day) == ["Proposed 1", "Proposal decisions are not available."] &&
           LeadPageToday.lookOverLine(project: project, team: team, day: day) == "Look-over turns today: 1 · filed 1, dropped 0, left 0",
           proposalCheck)

    var partialSpend = wire["spend"] as! [String: Any]
    partialSpend["leads"] = [:] as [String: Any]
    partialSpend["teams"] = (partialSpend["teams"] as! [String: Any]).filter { $0.key == "p5" }
    let partial = play(wire.merging(["spend": partialSpend]) { _, new in new })
    partialSpend["teams"] = [:] as [String: Any]
    let unattributed = play(wire.merging(["spend": partialSpend]) { _, new in new })
    let present = LeadPageToday.spending(project: project, team: lead, localDay: "2026-12-07")
    let notAttributed = LeadPageToday.spending(project: partial, team: lead, localDay: "2026-12-07")
    expect(present?.lead?.costText == "$0.90" && present?.team?.costText == "$2.20" && present?.agents.mapValues(\.costText) == ["editor": "$1.00"] &&
           notAttributed?.lead == nil && notAttributed?.team == nil && notAttributed?.agents.keys.sorted() == ["editor"] &&
           LeadPageToday.spending(project: unattributed, team: lead, localDay: "2026-12-07")?.team == nil &&
           LeadPageToday.spending(project: old, team: lead, localDay: "2026-12-07") == nil &&
           LeadPageToday.spending(project: project, team: lead, localDay: "2026-12-08") == nil, spendCheck)

    transport.play(#"{"event":"wakes","items":[],"held":[],"leadCounts":{"51":{"thisHour":0,"today":0},"49":{"thisHour":3,"today":4}}}"#)
    expect(LeadPageToday.wakeLine(team: team, counts: session.leadWakeCounts) == "0 wakes this hour · 0 today" &&
           LeadPageToday.wakeLine(team: lead, counts: session.leadWakeCounts) == nil, wakeCheck)
    transport.play(#"{"event":"wakes","items":[],"held":[],"leadCounts":{"49":{"thisHour":3,"today":4}}}"#)
    expect(LeadPageToday.wakeLine(team: team, counts: session.leadWakeCounts) == nil, wakeCheck)
    transport.play(#"{"event":"wakes","items":[],"held":[]}"#)
    expect(session.leadWakeCounts == nil && LeadPageToday.wakeLine(team: team, counts: session.leadWakeCounts) == nil, wakeCheck)
    transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)
    expect(session.teams?.visibleProject("p5") == nil && transport.sent == sent, "preview off; zero sends")
    print("pi2-client-check: Teams 29 P5 — \(watcherCheck); \(proposalCheck); \(spendCheck); \(wakeCheck)")
}
