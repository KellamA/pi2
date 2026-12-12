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
    checkTeams29MixedPlans(decoder: decoder)
    transport.play(#"{"event":"teams","preview":false,"projects":{}}"#)
    guard transport.sent.count == sent, session.teams?.preview == false else { fail("Teams 29 P6/P7: comparison must be inert") }
    #endif
}

#if PI2_DEVELOPMENT || DEBUG
private func checkTeams29MixedPlans(decoder: JSONDecoder) {
    let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-29/p7.json")
    guard let data = try? Data(contentsOf: fixture),
          let cases = try? decoder.decode([String: [TeamPlanChange]].self, from: data) else { fail("Teams 29: read p7 fixture") }
    let names = ["t": "Web", "t2": "Docs", "t3": "Test", "t4": "Reviews"]
    let lists = ["listA": "Project list", "listB": "Docs · kept by pi²"]
    typealias Line = TeamPlanChanges.Line
    typealias Row = (String, TeamPlanChanges.Direction, String, String)
    func lines(_ key: String) -> [Line] {
        guard let changes = cases[key] else { fail("Teams 29: missing p7 \(key) fixture") }
        return changes.flatMap { TeamPlanChanges.lines($0, name: { names[$0] }, listName: { lists[$0] }) }
    }
    func matches(_ lines: [Line], _ expected: [Row]) -> Bool {
        lines.elementsEqual(expected) { ($0.label, $0.direction, $0.before, $0.after) == $1 }
    }
    func check(_ title: String, _ holds: Bool) {
        guard holds else { fail("Teams 29 P7: \(title)") }
        print("pi2-client-check: Teams 29 P7 — \(title)")
    }

    let mixed = lines("mixed")
    check("shared-file reader gain and loss", matches(mixed, [
        ("Shared files", .widens, "none", "README.md with Reviews, new.md with Reviews"),
        ("Shared files", .narrows, "README.md with Docs, old.md with Docs", "none"),
        ("Tools it may use as a watcher", .widens, "none", "new"),
        ("Tools it may use as a watcher", .narrows, "old", "none"),
        ("Tool servers", .widens, "none", "new"),
        ("Tool servers", .narrows, "old", "none"),
        ("Tools it may use as a watcher", .neutral, "none", "new"),
        ("Tools it may use as a watcher", .narrows, "old", "none"),
        ("Shared files", .neutral, "not sent", "README.md with Docs"),
    ]) && mixed.allSatisfy { $0.target == "t" } && mixed.prefix(2).allSatisfy { $0.field == "sharedFiles" })

    let move = lines("move")
    check("two principals, including ancestor gaining owner action", matches(move, [
        ("Answer its team's questions for you", .widens, "off", "on"),
        ("Start agents", .narrows, "on", "off"),
        ("Folder", .widens, "/work/web", "none"),
        ("Work list", .widens, "Project list", "Docs · kept by pi²"),
        ("Read", .widens, "none", "Docs · kept by pi²"),
        ("Read", .narrows, "Project list", "none"),
        ("Owner's actions", .widens, "none", "Docs · kept by pi²"),
    ]) && move.map(\.target) == ["t", "t", "t", "t", "t", "t", "t2"] && move.allSatisfy { $0.field == "move" })

    let absent = lines("absent")
    check("read/file/note distinct; no invented delta", matches(lines("lists"), [
        ("Read", .widens, "none", "listC"),
        ("File on", .narrows, "Docs · kept by pi²", "none"),
        ("Note on", .widens, "none", "Docs · kept by pi²"),
        ("Merge pull requests", .narrows, "on", "off"),
    ]) && matches(absent, [
        ("File work", .neutral, "not sent", "on"),
        ("Folder", .neutral, "not sent", "none"),
        ("Work list", .neutral, "not sent", "Project list"),
        ("Read", .neutral, "not sent", "Project list"),
        ("File on", .neutral, "not sent", "none"),
        ("Note on", .neutral, "not sent", "none"),
        ("Owner's actions", .neutral, "not sent", "none"),
        ("File work", .neutral, "on", "not sent"),
        ("move", .neutral, "none", "not sent"),
    ]))
}
#endif
