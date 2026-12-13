import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29WorkEditor() {
    let url = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p15.json")
    let wire = try! JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    let fixture = wire["work"] as! [String: Any]
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    let sent = transport.sent.count
    func data(_ value: Any) -> Data { try! JSONSerialization.data(withJSONObject: value) }
    func play(_ event: [String: Any]) { transport.play(String(decoding: data(event), as: UTF8.self)) }
    func check(_ name: String, _ holds: Bool) {
        guard holds, transport.sent.count == sent else { fail("Teams 29 P15: \(name)") }
        print("pi2-client-check: Teams 29 P15 — \(name)")
    }
    var projectWire = (wire["projects"] as! [String: [String: Any]])["p15"]!
    var rows = projectWire["teams"] as! [[String: Any]]
    // A repeated committed id must not repeat a picker option, even if the input reports two owners.
    rows.append(rows[0].merging(["id": "t-repeat", "above": "t-releases"]) { _, new in new })
    projectWire["teams"] = rows
    play(["event": "teams", "preview": true, "projects": ["p15": projectWire]])
    play(fixture["local"] as! [String: Any])
    let github = fixture["github"] as! [String: Any]
    play(github)
    guard let project = session.teams?.visibleProject("p15"), let team = project.activeTeams.first,
          let original = project.wakeups?.first else { fail("Teams 29 P15: replay Mac events") }
    func choices() -> LeadWakeDraft.WorkDraft {
        LeadWakeDraft.WorkDraft(team: team, in: project, local: WorkLists(session.extras["work"]),
                               github: GitHubWorkLists(session.extras["github"]))
    }
    let own = "pi2:former-releases", repo = "gh:acme/releases"
    var lists = choices()
    let offered = lists.lists
    lists.selectList("pi2:t-peer")
    let noPeer = lists.list == nil
    lists.selectList(own)
    let localEvents = lists.availableEvents
    lists.setEvent(.pullOpened, selected: true)
    let noLocalPull = lists.events.isEmpty
    lists.selectList(repo)
    check("local/repo choices; no duplicates/unrelated IDs", offered.map(\.id) == [own, "pi2:t-docs", repo] &&
          offered.first?.owner.id == team.id && offered.last?.repository == "acme/releases" && noPeer && noLocalPull &&
          !lists.missingLists && localEvents == [.itemOpened] && lists.availableEvents == [.itemOpened, .pullOpened, .labelAdded])

    var add = LeadWakeDraft(team: team, work: lists)
    add.newKind = .work; add.title = "Release queue"; add.words = "A note."
    let empty = add.parameters() == nil
    add.work?.setEvent(.labelAdded, selected: true)
    add.work?.setEvent(.labelAdded, selected: true)
    let unique = add.work?.spec == .work(list: repo, events: ["labelAdded"])
    add.work?.selectList(own)
    let noRepoEventsOnLocal = add.work?.events.isEmpty == true && add.parameters() == nil
    var edit = LeadWakeDraft(team: team, original: original, work: lists)
    let prefilled = edit.work?.spec == .work(list: repo, events: ["pullOpened", "labelAdded"])
    edit.tell = "found"
    var save = LeadWakeSave.editing
    let request = save.begin(edit, live: true)
    save.finish(.success(.object(["id": .string(original.id), "asking": .null])))
    var invalid = (projectWire["wakeups"] as! [[String: Any]])[0]
    invalid["spec"] = ["list": repo, "events": ["labelAdded", "labelAdded"]]
    let duplicate = try! TeamWireAudience.mac.decoder().decode(WakeUpRow.self, from: data(invalid))
    let expected: NSDictionary = ["wakeup": ["id": "release-wake", "projectId": "p15", "team": "t-releases",
        "title": "Release queue", "words": "Keep a note of PRs and labels.", "kind": "work", "every": 15, "tell": "fired",
        "on": true, "spec": ["list": repo, "events": ["pullOpened", "labelAdded"]]] as [String: Any]]
    check("nonempty unique events, edit id/fired", empty && unique && noRepoEventsOnLocal && prefilled &&
          LeadWakeDraft(team: team, original: duplicate, work: lists).parameters() == nil &&
          request?.method == "wakeups.save" && expected == request?.params as NSDictionary? && save == .closed &&
          session.teams?.visibleProject("p15")?.wakeups?.first == original)

    var otherRepo = (github["lists"] as! [String: [String: Any]])[repo]!
    otherRepo["projectId"] = "another-project"
    play(["event": "github", "lists": [repo: otherRepo]])
    let partial = choices()
    play(["event": "github", "projects": ["p15": otherRepo]])
    play(["event": "work", "projects": ["p15": [] as [Any]]])
    let absent = choices()
    let missingEdit = LeadWakeDraft(team: team, original: original, work: absent)
    let liveEdit = LeadWakeDraft(team: team, original: original)
    add.work = nil
    play(["event": "teams", "preview": true, "projects": [:]])
    let flat = session.teams?.visibleProject("p15") == nil
    play(["event": "teams", "preview": false, "projects": ["p15": projectWire]])
    save = .editing
    check("absent excluded", partial.lists.map(\.id) == [own, "pi2:t-docs"] && partial.missingLists &&
          absent.lists.isEmpty && absent.missingLists && missingEdit.work?.list == nil && missingEdit.parameters() == nil &&
          !LeadWakeDraft.canEdit(original) && liveEdit.parameters() == nil && add.parameters() == nil && flat &&
          session.teams?.visibleProject("p15") == nil && save.begin(edit, live: false) == nil)
}
