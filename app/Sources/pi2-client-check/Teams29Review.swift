import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29Review() {
    #if PI2_DEVELOPMENT || DEBUG
    typealias Reading = TeamPlanReadiness
    typealias Row = [String: Any]
    let url = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p8.json")
    let fixture = try! JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! Row
    let wire = fixture["plan"] as! Row
    let needs = fixture["needs"] as! Row
    let cardRow = (needs["items"] as! [Row])[0]
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    func play(_ rows: [Row]) {
        let event = needs.merging(["items": rows]) { _, new in new }
        transport.play(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self))
    }
    func plan(_ edit: Row = [:]) -> TeamPlanRow {
        let data = try! JSONSerialization.data(withJSONObject: wire.merging(edit) { _, new in new })
        return try! TeamWireAudience.mac.decoder().decode(TeamPlanRow.self, from: data)
    }
    let allLabels = "Teams 29 P8: all action labels"
    for (action, name, title, button) in [
        ("make", "API", "Make API", "Make Lead"), ("set", "API", "Change API", "Apply"),
        ("remove", "API", "Remove API", "Remove"), ("removeTeam", "API", "Remove API and every lead under it", "Remove"),
        ("restore", "API", "Restore API", "Restore"), ("join", "Web to Shop", "Join Web to Shop as a team", "Join"),
        ("makeProjectAgain", "API", "Make API a project again", "Make a Project Again")
    ] {
        guard let words = Reading.words(for: plan(["action": action]).knownAction),
              words.prefix + name + words.suffix == title, words.apply == button else { fail(allLabels) }
    }
    guard Reading.words(for: plan(["action": "future"]).knownAction) == nil,
          Reading.Control.cancel.rawValue == "Cancel", Reading.Control.reviewAgain.rawValue == "Review Again"
    else { fail(allLabels) }
    print("pi2-client-check: \(allLabels)")

    let disabled = "Teams 29 P8: missing/denied despite ready; waiting/expired/hidden disabled"
    let ready = plan(), now = Date(timeIntervalSince1970: 1796572800)
    func can(_ plan: TeamPlanRow, now: Date = now) -> Bool { Reading.canApply(plan, needs: session.needs, now: now) }
    func itemState(_ state: String) -> TeamPlanRow {
        let row = (wire["items"] as! [Row])[0].merging(["state": state]) { _, new in new }
        return plan(["items": [row]])
    }
    play([])
    guard ready.ready, !can(ready), Reading.missingItem == "An item of this plan is not here: review it again."
    else { fail(disabled) }
    play([cardRow])
    let incomplete = [["target": "t-api", "field": "folder", "before": "/shop/web"]]
    guard can(ready), !can(itemState("denied")), !can(itemState("waiting")), !can(ready, now: Reading.expiry(ready)),
          !can(plan(["ready": false])), !can(plan(["partHidden": true])), !can(plan(["changes": incomplete]))
    else { fail(disabled) }
    let old = (wire["changes"] as! [Row]).map { $0.filter { $0.key != "widens" } }
    guard can(plan(["changes": old])), can(plan(["items": [] as [Row]])) else { fail(disabled) }
    play([cardRow.merging(["partHidden": true]) { _, new in new }])
    guard session.needs.first?.isPartlyHidden == true, !can(ready) else { fail(disabled) }
    print("pi2-client-check: \(disabled)")

    let exact = "Teams 29 P8: live revision, exact apply, zero cancel"
    play([cardRow])
    let item = ready.items[0]
    let shown = Reading.card(for: item, in: session.needs)
    let revised = cardRow.merging(["revision": 42]) { _, new in new }
    play([cardRow.merging(["id": "other-item"]) { _, new in new }, revised])
    guard shown?.revision == 41, Reading.card(for: item, in: session.needs)?.revision == 42 else { fail(exact) }
    var applies: [String] = [], revisions: [Int] = [], cancellations = 0, reopened: [String] = []
    let draft = ["above": "t-platform"]
    func press(_ control: Reading.Control, _ plan: TeamPlanRow = ready, refusal: String? = nil) {
        control.perform(plan, needs: session.needs, now: now, refusal: refusal, apply: {
            applies.append($0); revisions.append($1)
        }, reviewAgain: { reopened.append(draft["above"]!) }, cancel: { cancellations += 1 })
    }
    press(.apply)
    press(.cancel)
    press(.apply, plan(["expiresAt": 0]))
    guard applies == ["review-p8"], revisions == [17], cancellations == 1, reopened.isEmpty,
          transport.sent.count == sent else { fail(exact) }
    print("pi2-client-check: \(exact)")

    let stale = "Teams 29 P8: stale error/Review Again"
    press(.reviewAgain, refusal: "This move changed. Look at it again.")
    guard reopened.isEmpty else { fail(stale) }
    for refusal in ["This plan changed. Review it again.", "This plan is no longer available."] {
        press(.apply, refusal: refusal)
        press(.reviewAgain, refusal: refusal)
    }
    press(.reviewAgain, itemState("denied"))
    press(.reviewAgain, plan(["expiresAt": 0]))
    play([])
    press(.reviewAgain)
    guard reopened == Array(repeating: "t-platform", count: 5), applies == ["review-p8"], revisions == [17],
          cancellations == 1, transport.sent.count == sent else { fail(stale) }
    print("pi2-client-check: \(stale)")
    #endif
}
