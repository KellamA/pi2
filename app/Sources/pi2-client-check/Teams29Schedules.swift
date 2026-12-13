import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29Schedules() {
    let data = try! Data(contentsOf: URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p11.json"))
    let fixture = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    func play(_ wire: Any) {
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: wire), as: UTF8.self))
    }
    func rows(_ team: TeamRow) -> [Schedule] {
        LeadScheduleRows.forLead(team.lead, schedules: session.schedules, runsAs: { $0.projectAgentId ?? $0.agentId })
    }
    play(fixture["teams"]!)
    guard let project = session.teams?.visibleProject("p11"), project.activeTeams.count == 2 else { fail("Teams 29 P11: read teams") }
    let (lead, paused) = (project.activeTeams[0], project.activeTeams[1])
    let scope = "carried schedule included, other agent excluded"
    guard rows(lead).isEmpty else { fail("Teams 29 P11: \(scope) (absent schedules event)") }
    play(["event": "schedules", "schedules": fixture["schedules"]!])
    let scheduleRows = rows(lead)
    guard scheduleRows.map(\.id) == ["morning", "held", "off"], rows(paused).map(\.id) == ["review"],
          session.teams?.visibleProject("flat") == nil else { fail("Teams 29 P11: \(scope)") }
    // The caller can resolve a missing carried copy back to the original; no inference from either stored id here.
    guard LeadScheduleRows.forLead("template", schedules: scheduleRows, runsAs: \.agentId).map(\.id) == ["morning", "held"]
    else { fail("Teams 29 P11: \(scope) (original agent after fallback)") }
    print("pi2-client-check: Teams 29 P11 — \(scope)")

    let (morning, held, off) = (scheduleRows[0], scheduleRows[1], scheduleRows[2])
    let edit = "held original Edit, no run"
    let review = rows(paused)[0]
    let name = paused.paused.map { _ in TeamWords.confirmedName(of: paused) }
    guard let original = LeadScheduleRows.originalForEdit(held.id, in: scheduleRows), original == held,
          original.agentId == "template", original.projectAgentId == "web",
          NSDictionary(dictionary: original.payload(isNew: false)).isEqual(to: [
            "id": "held", "title": "Release notes", "agentId": "template", "prompt": "Gather changes for the release notes.",
            "repeat": ["kind": "weekly", "weekday": 5, "hour": 14, "minute": 30], "enabled": true
          ]),
          LeadScheduleRows.originalForEdit("away", in: scheduleRows) == nil,
          LeadScheduleRows.runHelp(held, paused: nil) == held.holdReason,
          LeadScheduleRows.runHelp(review, paused: name) == "Release review is paused: resume it first.",
          LeadScheduleRows.run(held, paused: nil, confirmLimit: nil) == nil,
          LeadScheduleRows.run(held, paused: nil, confirmLimit: "limit-1") == nil,
          LeadScheduleRows.run(review, paused: name, confirmLimit: nil) == nil,
          LeadScheduleRows.run(off, paused: nil, confirmLimit: nil) == nil, transport.sent.count == sent
    else { fail("Teams 29 P11: \(edit)") }
    print("pi2-client-check: Teams 29 P11 — \(edit)")

    let run = "exact schedule method/id/confirmed retry"
    let error = EngineError(message: "Past the project's limit", data: ["limit": .object([
        "id": .string("limit-1"), "limit": .string("dailySpend"), "reason": .string("The project has spent $5 today")])])
    let limit = LeadWakeActions.Intent.run(confirmLimit: nil).limit(after: error)
    let first = LeadScheduleRows.run(morning, paused: nil, confirmLimit: nil)
    let retry = LeadScheduleRows.run(morning, paused: nil, confirmLimit: limit?.id)
    play(["event": "teams", "preview": false, "projects": [:]])
    guard limit?.reason == "The project has spent $5 today",
          first?.method == "schedules.runNow", first?.params as? [String: String] == ["id": "morning"],
          retry?.method == first?.method, retry?.params as? [String: String] == ["id": "morning", "confirmLimit": "limit-1"],
          LeadWakeActions.Intent.run(confirmLimit: limit?.id).limit(after: error) == nil,
          session.teams?.visibleProject("p11") == nil, session.schedules.map(\.id) == ["morning", "held", "off", "review", "away"],
          transport.sent.count == sent else { fail("Teams 29 P11: \(run)") }
    print("pi2-client-check: Teams 29 P11 — \(run)")
}
