import EngineKit
import Foundation
import PiModels

@MainActor
func checkTeamEventExtensions() {
    do {
        let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture/teams-event-extensions.jsonl")
        let lines = try String(contentsOf: fixture, encoding: .utf8).split(separator: "\n").map(String.init)
        let session = EngineSession<NoDraft>()
        let transport = TeamEventRecording()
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
        transport.play(#"{"event":"library","conversations":[{"id":7,"title":"No pin","updatedAt":0,"busy":false,"team":""}],"archived":[{"id":8,"title":"Archived without a pin","archivedAt":0,"subChats":0,"team":""}]}"#)
        check(session.conversations.first?.id == 7 && session.conversations.first?.team == nil &&
              session.archived.first?.id == 8 && session.archived.first?.team == nil, "empty library and archive pins stay unknown")
        transport.play(#"{"event":"activity","runs":[{"conversationId":7,"rootConversationId":7,"title":"Unpinned","status":"running","since":0,"teamId":""}]}"#)
        check(session.activity.first?.conversationId == 7 && session.activity.first?.teamId == nil, "empty activity pin stays unknown")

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
        let servers = session.mcpServers
        transport.play(#"{"event":"mcp","servers":[{"id":"s1"}],"ownData":{"s1":false}}"#)
        check(session.mcpOwnData == nil && session.mcpServers == servers &&
              session.lastError == "The engine sent something the app could not read (mcp).", "unreadable catalogue clears own data, not the legacy servers or error")
        session.lastError = nil
        transport.play(lines[4])
        transport.close()
        check(session.transport == nil && session.mcpOwnData == nil, "connection loss clears own data")
        session.connect(transport)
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
        conversations.play(lines[13])
        let live = session.open[2]?.items ?? []
        conversations.play(lines[14])
        let paged = session.open[2]?.items ?? []
        check(live.count == 3 && paged.map(\.id) == Array(1...13), "live and paged visible entries")
        check(live.first?.handoffLink?.handoff == "h1" && live.first?.handoffLink?.message == "m1", "successful result link")
        let wake = live.first { $0.id == 12 }
        check(wake?.outsideText == true && wake?.wakeLinks.map(\.message) == ["m1", "m3", "m2"], "outside bit and only valid wake links in batch order")
        let entries = wake?.teamWakeEntries ?? []
        let future = entries.first { $0.message == "z" }
        check(entries.map(\.message) == ["m1", "z", "m3", "m2"] && future?.kind == .unknown("future") && future?.from == "t-api" && future?.text == nil,
              "future kind is kept in place without a link or attributed text")
        let futureReport = wake?.wakeLinks.first { $0.message == "m3" }
        check(futureReport?.handoff == "h3" && futureReport?.outcome == .unknown("futureOutcome"), "future report outcome, not a known outcome")
        check(wake?.wakeLinks.first?.kind == .report && wake?.wakeLinks.first?.from == "t-api" &&
              wake?.wakeLinks.first?.handoff == "h1" && wake?.wakeLinks.first?.outcome == .done && wake?.wakeLinks.first?.text == nil,
              "linked report keeps outcome, not text")
        check(wake?.wakeLinks.last?.kind == .message && wake?.wakeLinks.last?.handoff == nil && wake?.wakeLinks.last?.text == "As delivered",
              "explicit null keeps the unlinked words as delivered")
        check(live.last?.loopLink?.kind == .exchange && live.last?.loopLink?.notice == "l1", "exchange notice")
        for (var entry, older) in zip(live, paged) {
            let old = try JSONEncoder().encode(older)
            let roundTrip = try JSONDecoder().decode(Item.self, from: old)
            check(roundTrip == older, "transcript metadata round-trip including required null")
            // Compare all fields other than the entry id, which is different in each stream.
            let encoded = try JSONEncoder().encode(entry)
            var fields = try JSONDecoder().decode([String: JSONValue].self, from: encoded)
            fields["id"] = .number(Double(older.id))
            entry = try JSONDecoder().decode(Item.self, from: JSONEncoder().encode(fields))
            check(entry == older, "live/paged entry reading matches")
        }
        let safe = paged.filter { (4...9).contains($0.id) }
        check(safe.allSatisfy { $0.handoffLink == nil && $0.teamWakeEntries.isEmpty && $0.teamLoopEntry == nil && $0.outsideText == nil },
              "withheld, failed or malformed entries and check notices stay line-only")
        let futureLoop = paged.first { $0.id == 10 }
        check(futureLoop?.teamLoopEntry?.kind == .unknown("futureNotice") && futureLoop?.teamLoopEntry?.notice == "l2" && futureLoop?.loopLink == nil,
              "future loop is kept without becoming an exchange link")
        check(safe.first { $0.id == 7 }?.details?["exit"] == .number(0) && safe.first { $0.id == 8 }?.details?["wake"]?["text"] == .string("Kept"),
              "general tool metadata and old wake details unchanged")

        conversations.play(lines[15])
        let work = WorkLists(session.extras["work"])
        check(work.projects["p"]?.items.first?.title == "Legacy project" && WorkLists(nil).lists == nil, "legacy work")
        check(work.lists?["pi2:t-a"]?.items.map(\.title) == ["First list"] && work.lists?["pi2:t-b"]?.items.map(\.title) == ["Second list"],
              "local numbers are scoped and invalid rows are dropped")
        check(work.lists?["empty"]?.items == [] && work.lists?["bad"] == nil, "empty vs malformed list")
        let listNotes = work.lists?["pi2:t-b"]?.items.first?.notes
        let legacyNotes = ProjectWork(session.extras["work"]?["lists"]?["pi2:t-b"]).items.first?.notes
        check(listNotes?.map(\.agentId) == ["a", nil] && listNotes?.map(\.text) == ["Done", "Thanks"] &&
              legacyNotes?.map(\.agentId) == ["a", "not-an-agent"], "validated work notes honour the author kind; legacy reading is unchanged")
        conversations.play(lines[16])
        let github = GitHubWorkLists(session.extras["github"])
        check(github.projects["p"]?.issues.map(\.authorTag) == ["outside", nil] && github.projects["p"]?.pulls.map(\.authorTag) == ["outside", nil] &&
              github.projects["p"]?.pulls.first?.author == "octocat", "tag, absence and wrong type with an independent login")
        check(github.projects["flat"]?.pulls.first?.author == "outside" && github.projects["flat"]?.pulls.first?.authorTag == nil,
              "same bytes in an old project are a login, not provenance")
        let one = github.lists?["gh:example/one"]
        let two = github.lists?["gh:example/two"]?.work
        check(one?.projectId == "p" && one?.work.troubled == true && one?.work.reading == true &&
              one?.work.error == "GitHub’s rate limit was reached." && one?.work.unknown.first?.intent == "merge:9", "keep GitHub listing state and trouble unchanged")
        check(one?.work.issues.first?.authorTag == "futureTag" && one?.work.pulls.first?.authorTag == "futureTag" && one?.work.pulls.first?.author == "example-login" &&
              two?.pulls.first?.authorTag == "outside" && two?.pulls.first?.author == "another-login" && two?.pulls.first?.partial == true,
              "raw provenance separate from the login and scoped by list")
        check(Set(github.lists?.keys.map { $0 } ?? []) == ["gh:example/one", "gh:example/two", "gh:example/optional"] &&
              github.lists?["gh:example/optional"]?.work.firstRead == true && two?.readAt == nil && GitHubWorkLists(nil).lists == nil,
              "only complete listing shapes survive, with optional error and date")
        check(session.lastError == nil, "optional extensions do not break events")
        if !failures.isEmpty { fail("team event extensions: \(failures.joined(separator: "; "))") }
    } catch { fail("team event fixtures: \(error)") }
}

@MainActor
private final class TeamEventRecording: EngineTransport {
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) { self.handler = handler }
    func send(_ data: Data) {}
    func cancel() { handler = nil }
    func play(_ line: String) { handler?(.received(Data((line + "\n").utf8))) }
    func close() { handler?(.closed("Fixture connection lost")) }
}
