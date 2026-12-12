import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeams29Plans() {
    #if PI2_DEVELOPMENT || DEBUG
    let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p6.json")
    let decoder = TeamWireAudience.mac.decoder()
    guard let data = try? Data(contentsOf: fixture),
          let cases = try? decoder.decode([String: [TeamPlanChange]].self, from: data) else { fail("Teams 29: read p6 fixture") }
    let transport = Loopback()
    let session = EngineSession<NoDraft>()
    session.connect(transport)
    transport.play(#"{"event":"teams","preview":true,"projects":{}}"#)
    let sent = transport.sent.count

    typealias Line = TeamPlanChanges.Line
    typealias Direction = TeamPlanChanges.Direction
    let names = ["p": "Orchestrator", "source": "Source", "t": "Web", "t2": "Docs", "a1": "Writer", "a2": "Editor"]
    let lists = ["listA": "Project list"]
    func lines(_ key: String) -> [Line] {
        guard let changes = cases[key] else { fail("Teams 29: missing p6 \(key) fixture") }
        return changes.flatMap { TeamPlanChanges.lines($0, name: { names[$0] }, listName: { lists[$0] }) }
    }
    func check(_ title: String, _ holds: Bool) {
        guard holds else { fail("Teams 29 P6: \(title)") }
        print("pi2-client-check: Teams 29 P6 — \(title)")
    }

    let old = lines("old")
    let expected: [(String, Direction, String, String)] = [
        ("Answer its own sub-chats' questions for you", .widens, "off", "on"),
        ("Start agents", .widens, "off", "on"),
        ("File work", .narrows, "on", "off"),
        ("Close work", .widens, "off", "on"),
        ("Make and change agents", .narrows, "on", "off"),
        ("Add rules", .widens, "off", "on"),
        ("Merge pull requests", .narrows, "on", "off"),
        ("Release", .widens, "off", "on"),
        ("Go past limits", .narrows, "on", "off"),
        ("Answer its team's questions for you", .widens, "off", "on"),
        ("Folder", .widens, "none", "/work/demo"),
        ("Folder", .widens, "/work/demo", "none"),
        ("Work list", .widens, "Share the work list above", "Kept by pi²"),
        ("Work list", .widens, "Kept by pi²", "example/demo"),
        ("Its reports wake the team above at once", .widens, "off", "on"),
        ("Its reports wake the team above at once", .narrows, "on", "off"),
        ("Its reports wake the team above at once", .neutral, "none", "on"),
        ("Look-over", .widens, "you", "a turn of the team above"),
        ("Look-over", .narrows, "a turn of the team above", "you"),
        ("Start fresh by itself", .widens, "none", "each day"),
        ("Start fresh by itself", .widens, "each day", "each week"),
        ("Start fresh by itself", .narrows, "each week", "none"),
        ("Tools it may use as a watcher", .widens, "none", "reader"),
        ("Tools it may use as a watcher", .narrows, "reader", "none"),
        ("Shared files", .widens, "none", "README.md with Docs"),
        ("Shared files", .narrows, "README.md with Docs, t3", "README.md with t3"),
        ("Shared files", .narrows, "README.md with t3", "none"),
        ("Reports to", .widens, "Orchestrator", "Docs"),
        ("Lead", .widens, "Writer", "Editor"),
        ("Agents", .widens, "Writer → Web", "Writer → Docs"),
        ("Name", .widens, "Old", "New"),
        ("Tool servers", .widens, "reader", "none"),
        ("paused", .widens, "on", "off"),
        ("removedAt", .widens, Date(timeIntervalSince1970: 1893456000).formatted(date: .abbreviated, time: .shortened), "none"),
        ("depth", .widens, "3", "4"),
        ("depth", .narrows, "4", "3"),
    ]
    let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("p6-demo").path
    let homeRow = try! JSONSerialization.data(withJSONObject: ["target": "t", "field": "folder", "before": NSNull(), "after": home])
    let homeFolder = try! decoder.decode(TeamPlanChange.self, from: homeRow)
    check("old table all slots", old.count == expected.count && zip(old, expected).allSatisfy { line, want in
        (line.label, line.direction, line.before, line.after) == want
    } && old.map(\.field) == cases["old"]?.map(\.field) && old.map(\.target) == cases["old"]?.map(\.target)
        && TeamPlanChanges.lines(homeFolder, name: { _ in nil }, listName: { _ in nil }).first?.after == "~/p6-demo")

    check("mark wins; false not necessarily loss", lines("marked").map(\.direction) == [.widens, .neutral, .narrows, .neutral])
    let absent = lines("absent")
    check("unknown old field named wide, omitted not none", absent.map(\.label) == ["withoutAsking.future", "futureField", "Folder", "Folder"]
          && absent.map(\.direction) == [.widens, .widens, .neutral, .neutral]
          && absent.map(\.before) == ["not available", "not available", "none", "not sent"]
          && absent.map(\.after) == ["not available", "not available", "not sent", "/work/demo"])

    let consequences = lines("consequences")
    check("release/adoption/ended hand-off consequences", consequences.map(\.label) == ["Release", "Release", "Release", "Release", "Adoption", "Adoption", "Adoption", "Ended hand-off"]
          && consequences.allSatisfy { $0.direction == .consequence && $0.before == "none" }
          && consequences.map(\.target) == ["t", "t", "t2", "t2", "t2", "t2", "t", "t2"]
          && consequences.map(\.after) == ["Project list #7: pending", "listB #8: released", "listB #9: unknown", "listB #10: failed",
                                            "Source → Orchestrator: folder files, /source → /destination",
                                            "Source → Orchestrator: list listA, source → p",
                                            "Source → Orchestrator: schedule s1, source → p (held)", "h1"])
    transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)
    guard transport.sent.count == sent, session.teams?.preview == false else { fail("Teams 29 P6: comparison must be inert") }
    #endif
}
