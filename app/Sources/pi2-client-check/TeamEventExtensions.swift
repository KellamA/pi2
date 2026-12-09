import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeamEventExtensions() {
    do {
        let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-event-extensions.jsonl")
        let lines = try String(contentsOf: fixture, encoding: .utf8).split(separator: "\n").map(String.init)
        let session = EngineSession<NoDraft>()
        let transport = Recording()
        session.connect(transport)
        var failures: [String] = []
        func check(_ condition: @autoclosure () -> Bool, _ message: String) {
            if !condition() { failures.append(message) }
        }
        transport.play(lines[0])
        let rows = session.conversations
        check(rows.map(\.id) == [1, 2, 3], "library rows")
        check(rows.first?.lead == nil && rows.first?.team == nil && rows.first?.readOnly == nil, "old flat conversation")
        check(rows.first(where: { $0.id == 2 })?.lead?.current == true && rows.first(where: { $0.id == 2 })?.team == "t-web", "current lead and pin")
        check(rows.last?.lead?.current == false && rows.last?.readOnly == [.earlierLead, .outsideText], "earlier lead")
        let removed = session.archived.first
        check(removed?.lead?.teamId == "t-old" && removed?.lead?.current == false && removed?.team == "t-old" &&
              removed?.readOnly == [.removedLead, .earlierLead], "removed archive standing")
        transport.play(lines[1])
        transport.play(lines[2])
        let review = session.conversations.first
        check(session.teams?.preview == false && review?.lookOver?.watcher == "t-watch" && review?.team == nil &&
              review?.readOnly == [.previewOff, .lookOver, .frozen, .watcher, .unknown("futureFence")], "off standing and future reason")
        let malformed = session.conversations.last
        check(malformed?.title == "Safe row" && malformed?.lead == nil && malformed?.team == nil &&
              malformed?.lookOver == nil && malformed?.readOnly == nil, "malformed standing does not erase library rows or become a complete array")
        transport.play(lines[3])
        check(session.activity.map(\.teamId) == ["t-start", nil, nil], "pinned activity, old run and wrong type")

        transport.play(lines[4])
        check(session.mcpServers.map(\.id) == ["s1", "s2"] && session.mcpOwnData == ["s1": true, "s2": false], "Mac own-data snapshot")
        transport.play(lines[5])
        check(session.mcpOwnData == nil && session.mcpServers.isEmpty, "old MCP event clears own data")
        transport.play(lines[6])
        check(session.mcpOwnData == [:], "empty catalogue's declaration snapshot is present")
        for line in lines[7...8] {
            transport.play(lines[4])
            transport.play(line)
            check(session.mcpOwnData == nil && session.mcpServers.map(\.id) == ["s1"], "unreadable or incomplete MCP map")
        }
        transport.play(lines[4])
        session.connect(Recording())
        check(session.mcpOwnData == nil, "replacement clears own data")

        for (json, level) in [("{}", nil), (#"{"teams":1,"sideChat":false}"#, 1), (#"{"teams":9007199254740991}"#, 9_007_199_254_740_991),
                              (#"{"teams":9007199254740992}"#, nil), (#"{"teams":true}"#, nil), (#"{"teams":1.5}"#, nil),
                              (#"{"teams":-1}"#, nil), (#"{"teams":0}"#, nil), (#"{"teams":"1"}"#, nil)] {
            let capability = try JSONDecoder().decode(TeamsCapability.self, from: Data(json.utf8))
            check(capability.level == level && capability.previewSwitchGone == (level != nil), "teams capability \(json)")
        }
        let conversations = Recording()
        session.connect(conversations)
        session.openConversation(2)
        conversations.play(lines[9])
        let current = session.open[2]?.state
        check(current?.lead?.teamId == "t-web" && current?.lead?.current == true && current?.team == "t-web" &&
              current?.readOnly == [.frozen], "frozen current lead in state")
        conversations.play(lines[10])
        let earlier = session.open[2]?.state
        check(earlier?.lead?.current == false && earlier?.team == nil && earlier?.lookOver?.watcher == "t-watch" &&
              earlier?.readOnly == [.previewOff, .lookOver, .earlierLead, .unknown("futureFence")], "off state keeps standing without pin")
        conversations.play(lines[11])
        let badState = session.open[2]?.state
        check(badState?.busy == true && badState?.lead == nil && badState?.team == nil &&
              badState?.lookOver == nil && badState?.readOnly == nil, "wrong types do not discard or complete state")
        conversations.play(lines[12])
        let legacy = session.open[2]?.state
        check(legacy?.busy == false && legacy?.lead == nil && legacy?.team == nil && legacy?.readOnly == nil, "old state without Teams fields")
        check(session.lastError == nil, "optional extensions do not break events")
        if !failures.isEmpty { fail("team event extensions: \(failures.joined(separator: "; "))") }
    } catch { fail("team event fixtures: \(error)") }
}
