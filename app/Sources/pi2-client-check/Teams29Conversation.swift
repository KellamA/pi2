import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29Conversation() {
    #if DEBUG || PI2_DEVELOPMENT
    let url = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p4.json")
    let data = try! Data(contentsOf: url)
    let event = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    let wire = (event["projects"] as! [String: [String: Any]])["p4"]!
    let rows = wire["teams"] as! [[String: Any]]
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let baseline = transport.sent.count
    let route = LeadPageRoute(projectID: "p4", teamID: "t-web")
    func replay(_ rows: [[String: Any]], preview: Bool = true) -> TeamsRow? {
        let project = wire.merging(["teams": rows]) { _, new in new }
        let event: [String: Any] = ["event": "teams", "preview": preview, "projects": preview ? ["p4": project] : [:]]
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self))
        return session.teams?.visibleProject("p4")
    }
    func resolve(_ project: TeamsRow?) -> TeamRow? {
        guard case .page(let team) = route.destination(preview: session.teams?.preview == true, in: project) else { return nil }
        return team
    }
    guard let teams = replay(rows)?.activeTeams, teams.count == 3 else { fail("Teams 29 P4: read fixture") }
    let (web, paused, missing) = (teams[0], teams[1], teams[2])
    let exact = "Teams 29 P4: exact captured triple and stale refusal"
    guard let captured = LeadFreshConfirmation(team: web) else { fail(exact) }
    let refusals = event["refusals"] as! [String]
    // In both races, the event has changed before confirmation. The engine, not the app, checks the old ids.
    for (change, words) in zip([["lead": "replacement"], ["conversation": 22]], refusals) {
        let updated = resolve(replay([rows[0].merging(change) { _, new in new }]))
        guard let updated, updated.lead != web.lead || updated.conversation != web.conversation,
              let request = LeadFreshConfirmation.request(captured, in: updated), request.method == "teams.startFresh",
              request.parameters.count == 3, request.parameters["teamId"] as? String == "t-web",
              request.parameters["lead"] as? String == "web", request.parameters["conversation"] as? Int == 21,
              captured.refusal(words, in: updated) == words else { fail(exact) }
    }
    guard captured.refusal(refusals[0], in: resolve(replay(rows, preview: false))) == nil,
          captured.refusal(refusals[0], in: resolve(replay(Array(rows.dropFirst())))) == nil else { fail(exact) }
    print("pi2-client-check: \(exact)")

    let zero = "Teams 29 P4: paused/cancel/no current sends zero"
    let nowPaused = resolve(replay([rows[0].merging(["paused": rows[1]["paused"]!]) { _, new in new }]))
    let noCurrent = resolve(replay([rows[0].merging(["conversation": NSNull()]) { _, new in new }]))
    guard nowPaused?.paused != nil, noCurrent?.id == captured.teamId,
          LeadFreshConfirmation(team: paused) == nil, LeadFreshConfirmation(team: missing) == nil,
          LeadFreshConfirmation.request(captured, in: nowPaused) == nil,
          LeadFreshConfirmation.request(captured, in: noCurrent) == nil,
          LeadFreshConfirmation.request(captured, in: paused) == nil,
          LeadFreshConfirmation.request(nil, in: web) == nil,
          LeadFreshConfirmation.request(captured, in: resolve(replay([]))) == nil,
          transport.sent.count == baseline else { fail(zero) }
    print("pi2-client-check: \(zero)")

    let history = "Teams 29 P4: earlier read-only, missing state no tokens, daily/weekly/off"
    var opened: [String] = []
    func open(_ id: Int, _ project: String) { opened.append("\(project)#\(id)") }
    LeadConversationFacts.openEarlier(19, in: web, open: open)
    LeadConversationFacts.openEarlier(39, in: paused, open: open)
    LeadConversationFacts.openEarlier(21, in: web, open: open)
    LeadConversationFacts.openEarlier(39, in: web, open: open)
    LeadConversationFacts.openEarlier(19, in: nil, open: open)
    let context = try! JSONDecoder().decode(ContextSize.self, from: JSONSerialization.data(withJSONObject: event["context"]!))
    guard opened == ["p4#19", "p4#39"], transport.sent.count == baseline,
          LeadConversationFacts.earlierLabel(web) == "2 earlier conversations ›",
          LeadConversationFacts.earlierLabel(paused) == "1 earlier conversation ›",
          LeadConversationFacts.earlierLabel(missing) == "No earlier conversations",
          LeadConversationFacts.tokens(team: web, context: { $0 == 21 ? context : nil }) == "\(12480.formatted()) tokens",
          LeadConversationFacts.tokens(team: web, context: { _ in nil }) == nil,
          LeadConversationFacts.tokens(team: missing, context: { _ in context }) == nil,
          [web, paused, missing].map(LeadConversationFacts.timing) == ["Start fresh by itself: each day at 04:00",
              "Start fresh by itself: each Monday at 04:00", "Start fresh by itself: off"] else { fail(history) }
    print("pi2-client-check: \(history)")
    #endif
}
