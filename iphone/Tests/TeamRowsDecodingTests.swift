import EngineKit
import Foundation
import Observation
import PiModels
import Synchronization
import Testing
@testable import pi2

struct TeamRowsDecodingTests {
    private func event(_ parts: String) -> String {
        #"{"preview":true,"projects":{"p":{"depth":3,"answerQuestions":false,"members":{},"teams":[]"# + parts + "}}}"
    }

    private func row(_ parts: String, audience: TeamWireAudience = .device) throws -> TeamsRow {
        try #require(audience.decoder().decode(TeamsEvent.self, from: Data(event(parts).utf8)).projects["p"])
    }

    @MainActor @Test func wakeSpecsUseTheReceiveAudienceAndNeverFillAWithheldSpec() async throws {
        let common = #"""
            "projectId":"p","team":"t","title":"Check","words":"It fired","every":5,"tell":"fired","on":false,"allowed":false,
            "asking":null,"nextRunAt":null,"lastRun":null,"revision":2,"failures":0,"found":[],"pending":0,"wokenThisHour":0,
            "createdAt":1,"updatedAt":2,"createdBy":{"kind":"proposal","need":"n1"}
            """#
        func wake(_ fields: String) -> String { "{" + common + "," + fields + "}" }
        let parts = #", "wakeups":["# + [
            wake(#""id":"u1","kind":"command","spec":{"when":"changed","variableCount":0,"command":"not kept","variables":["LABEL"]}"#),
            wake(#""id":"u2","kind":"command","spec":{"when":"changed","command":"printf fixture","variables":["LABEL"]}"#),
            wake(#""id":"u3","kind":"tool","offBecause":"It failed.","spec":{"server":"Calendar","tool":"lookup","argumentCount":1,"wakeForExisting":false,"arguments":{"unused":1}}"#)
                .replacingOccurrences(of: #""lastRun":null"#, with: #""lastRun":{"at":3,"outcome":"future-run","why":"The tool call failed."}"#),
            wake(#""id":"u4","kind":"tool","spec":{"serverId":"server-id","tool":"lookup","argumentCount":1,"wakeForExisting":true}"#),
            wake(#""id":"u5","kind":"command""#),
            wake(#""id":"u6","kind":"future-check","spec":{"list":"pi2:p","events":["itemOpened"]}"#),
            wake(#""id":"u7","kind":"work","spec":{"list":"pi2:p","events":["itemOpened","future-event"]}"#),
            wake(#""id":"u8","kind":"tool""#).replacingOccurrences(of: #""asking":null,"#, with: ""),
            wake(#""id":"u9","kind":"tool""#).replacingOccurrences(of: #","need":"n1""#, with: ""),
            wake(#""id":"u10","kind":"command","spec":{"when":"changed","variableCount":33}"#),
            wake(#""id":"u11","kind":"tool""#),
            wake(#""id":"u12","kind":"command","spec":null"#),
            wake(#""id":"u13","kind":"tool","spec":null"#),
            wake(#""id":"u14","kind":"work""#),
        ].joined(separator: ",") + "]"
        let line = (#"{"event":"teams","# + event(parts).dropFirst()).components(separatedBy: .newlines).joined()
        let (session, _) = try await TeamsScreenTests.session(line)
        let device = try row(parts)
        let wakes = try #require(device.wakeups)
        let received = try #require(session.engine.teams?.projects["p"])
        #expect(received == device)
        #expect(wakes.map(\.id) == ["u1", "u3", "u5", "u6", "u7", "u11"])
        let omittedTool = wakes.first { $0.id == "u11" }
        #expect(omittedTool?.kind == "tool" && omittedTool?.spec == nil, "a device tool row can omit its spec")
        #expect(!wakes.contains { $0.id == "u12" || $0.id == "u13" }, "a null command/tool spec is not omission")
        #expect(!wakes.contains { $0.id == "u14" }, "a work row cannot omit its spec")
        if case .deviceCommand(let command) = wakes.first?.spec {
            #expect(command.when == "changed" && command.variableCount == 0)
        } else { Issue.record("Expected the projected command spec") }
        if case .deviceTool(let tool) = wakes.first(where: { $0.id == "u3" })?.spec {
            #expect(tool.server == "Calendar" && tool.tool == "lookup" && tool.argumentCount == 1 && !tool.wakeForExisting)
        } else { Issue.record("Expected the projected tool spec") }
        let toolWake = wakes.first { $0.id == "u3" }
        #expect(toolWake?.lastRun?.outcome == "future-run" && toolWake?.lastRun?.why == "The tool call failed." && toolWake?.offBecause == "It failed.")
        #expect(wakes.first { $0.id == "u5" }?.spec == nil)
        let future = try #require(wakes.first { $0.id == "u6" })
        #expect(future.kind == "future-check" && future.spec == nil && future.pending == 0 && !future.allowed && future.createdBy.need == "n1")
        #expect(future.asking == nil && future.nextRunAt == nil && future.lastRun == nil)
        if case .work(let work) = wakes.first(where: { $0.id == "u7" })?.spec {
            #expect(work.list == "pi2:p" && work.events == ["itemOpened", "future-event"])
        } else { Issue.record("Expected the common work spec") }
        let mac = try #require(row(parts, audience: .mac).wakeups)
        #expect(mac.map(\.id) == ["u1", "u2", "u4", "u6", "u7"])
        if case .tool(let tool) = mac.first(where: { $0.id == "u4" })?.spec {
            #expect(tool.serverId == "server-id" && tool.tool == "lookup" && tool.argumentCount == 1 && tool.wakeForExisting)
        } else { Issue.record("Expected the Mac tool spec") }
        #expect(try JSONDecoder().decode(TeamsEvent.self, from: Data(event(parts).utf8)).projects["p"]?.wakeups?.map(\.id) == ["u6"])

        let wakesLine = #"{"event":"wakes","items":[{"key":"delegate:1","conversationId":21,"kind":"subchat","ref":"22","label":"Worker","startedAt":51,"state":"arrived"}],"held":[{"conversationId":21,"why":"cap","until":60}]}"#
        var cache = StateCache()
        for event in [line, wakesLine] {
            let kept = cache.take(Data(event.utf8), at: Date())
            #expect(kept)
        }
        let transports: [(any EngineTransport, AppSession.Connection)] = [
            (CachedTransport(cache), .outOfReach(lastSeen: nil)),
            (DemoTransport(recording: line + "\n" + wakesLine + "\n"), .demo),
        ]
        for (transport, connection) in transports {
            let replay = AppSession()
            replay.start(transport, as: connection)
            #expect(await Wait.until { replay.engine.teams != nil && !replay.engine.wakes.isEmpty })
            #expect(replay.engine.teams?.projects["p"] == device, "replay uses the device projection")
            #expect(replay.engine.wakes.map(\.key) == ["delegate:1"] && replay.engine.wakeHolds.map(\.why) == ["cap"])
        }
    }

    @Test func aMalformedOptionalCollectionDoesNotHideTheRestOfItsRow() throws {
        let reading = try row(#"""
            ,"handoffs":{"rows":[{"id":"h1","projectId":"p","from":"p","to":"t","title":"Ship","titleBy":"agent","refs":[],"state":"open",
            "thread":[],"createdAt":1,"updatedAt":2,"closedAt":null,"earlierMessages":0,"messages":[],"evidence":{}}],"omitted":0},
            "data":{"withNotes":{"rules":{"items":[]},"notes":{"revision":5,"items":[]}},
            "withRules":{"rules":{"revision":4,"items":[]},"notes":{"revision":5,"items":{}}}}
            """#)
        #expect(reading.handoffs?.rows.map(\.id) == ["h1"] && reading.handoffs?.rows.first?.evidence == nil)
        #expect(reading.data?["withNotes"]?.rules == nil && reading.data?["withNotes"]?.notes?.revision == 5)
        #expect(reading.data?["withRules"]?.notes == nil && reading.data?["withRules"]?.rules?.revision == 4)
    }

    @Test func laterRowsKeepClaimsSeparateFromEvidenceAndNamesAtClaim() throws {
        let reading = try row(#"""
            ,"handoffs":{"rows":[{"id":"h1","projectId":"p","from":"p","to":"t","title":"Ship","titleBy":"agent","refs":[{"list":"pi2:p","number":7}],
            "state":"future-state","thread":["m2","m1"],"createdAt":1,"updatedAt":2,"closedAt":null,"earlierMessages":0,"messages":[
            {"id":"m2","kind":"report","text":"Lead's words","textBy":"agent","outcome":"done","at":2,"given":null},
            {"id":"bad","kind":"ask","text":"","textBy":"agent","at":2},
            {"id":"m1","kind":"future-message","text":"Later","textBy":"agent","at":3,"given":{"by":"read","at":4,"conversationId":21}}],
            "evidence":[{"ref":{"list":"pi2:p","number":7},"state":"unknown","pulls":[{"list":"gh:acme/code","number":8,"merged":null,"checks":"future-checks"},{"list":"x","number":9,"checks":"passed"}],"at":null}]}],"omitted":2},
            "reports":{"rows":[{"id":"m3","projectId":"p","from":{"team":"t","agentId":"a","conversationId":21,"callId":"call"},"to":"person","kind":"report","handoff":null,"text":"Watcher's words","textBy":"agent","at":2,"given":null}],"omitted":1},
            "proposals":[{"id":"q1","projectId":"p","watcher":"t","agentId":"a","conversationId":21,"callId":"call","list":"pi2:p","title":"File","text":"Watcher's proposal","sameAs":7,
            "at":2,"state":"future-decision","review":{"above":"p","need":"n1","revision":3,"turn":4},"decision":{"by":"turn","at":5,"ref":{"list":"pi2:p","number":8},"intent":"i1"}}],
            "answered":[{"need":"n1","kind":"decision","question":"Ship?","askedBy":"a","lead":"l","team":"t","confirmedName":"Claim name","answer":"Yes","at":2},
            {"need":"n2","kind":"future-answer","question":"When?","askedBy":"a","lead":"l","answer":"Now","at":3}],
            "lookOvers":[{"watcher":"t","conversation":31,"proposals":["q2","q1"],"state":"future-review","at":2}]
            """#)
        let handoff = try #require(reading.handoffs?.rows.first)
        #expect(reading.handoffs?.omitted == 2 && handoff.earlierMessages == 0 && handoff.titleBy == .agent)
        #expect(handoff.state == "future-state" && handoff.closedAt == nil && handoff.refs.first?.number == 7)
        #expect(handoff.thread == ["m2", "m1"] && handoff.messages.map(\.id) == handoff.thread)
        #expect(handoff.messages.first?.outcome == "done" && handoff.messages.first?.text == "Lead's words" && handoff.messages.first?.given == nil)
        #expect(handoff.messages.last?.kind == "future-message" && handoff.messages.last?.given?.conversationId == 21)
        let evidence = try #require(handoff.evidence?.first)
        #expect(evidence.ref == handoff.refs.first && evidence.state == "unknown" && evidence.at == nil)
        #expect(evidence.pulls.map(\.number) == [8] && evidence.pulls.first?.merged == nil && evidence.pulls.first?.checks == "future-checks")
        let report = try #require(reading.reports?.rows.first)
        #expect(reading.reports?.omitted == 1 && report.textBy == .agent && report.textCut == nil)
        #expect(report.to == "person" && report.from.team == "t" && report.from.agentId == "a" && report.from.callId == "call" && report.from.conversationId == 21)
        #expect(report.handoff == nil && report.given == nil && report.text == "Watcher's words")
        let proposal = try #require(reading.proposals?.first)
        #expect(proposal.sameAs == 7 && proposal.state == "future-decision" && proposal.review?.turn == 4 && proposal.review?.revision == 3)
        #expect(proposal.decision?.ref?.number == 8 && proposal.decision?.ref?.list == "pi2:p" && proposal.decision?.intent == "i1" && proposal.decision?.reason == nil)
        #expect(reading.answered?.map(\.confirmedName) == ["Claim name", nil] && reading.answered?.map(\.answer) == ["Yes", "Now"])
        #expect(reading.answered?.last?.kind == "future-answer" && reading.answered?.last?.team == nil)
        #expect(reading.lookOvers?.first?.state == "future-review" && reading.lookOvers?.first?.conversation == 31 && reading.lookOvers?.first?.proposals == ["q2", "q1"])
    }

    @MainActor @Test func reportPreviewUpdatesThePhoneOnlyWhenItsReadingChanges() async throws {
        let parts = #"""
            ,"reports":{"rows":[{"id":"m3","projectId":"p","from":{"team":"t","agentId":"a","conversationId":21,"callId":"call"},
            "to":"person","kind":"report","handoff":null,"text":"See ~/notes","textBy":"agent","textCut":true,"at":2,"given":null}],"omitted":1}
            """#
        func line(_ parts: String) -> String {
            (#"{"event":"teams","# + event(parts).dropFirst()).components(separatedBy: .newlines).joined()
        }
        let (session, wire) = try await TeamsScreenTests.session(line(parts))
        let first = try #require(session.engine.teams?.projects["p"])
        #expect(try first == row(parts))
        #expect(first.reports?.rows.first?.textCut == true && first.reports?.rows.first?.text == "See ~/notes")
        let changed = Mutex(false)
        withObservationTracking { _ = session.engine.teams } onChange: { changed.withLock { $0 = true } }
        wire.play(line(parts))
        #expect(!changed.withLock { $0 })
        wire.play(line(parts.replacingOccurrences(of: #""omitted":1"#, with: #""omitted":2"#)))
        #expect(changed.withLock { $0 })
        #expect(session.engine.teams?.projects["p"]?.reports?.omitted == 2)
        wire.play(line(""))
        #expect(session.engine.teams?.projects["p"] != nil && session.engine.teams?.projects["p"]?.reports == nil)
    }

    @Test func teamDataKeepsOwnRevisionsBindingsAndNullableAuthorship() throws {
        let own = try #require(row(#"""
            ,"data":{"t":{"rules":{"revision":4,"items":[
            {"id":"r2","text":"Only Web","binds":{"agentId":"a"},"addedBy":{"kind":"proposal","agentId":"a","conversationId":21,"need":"n1"},"createdAt":2,"updatedAt":3},
            {"id":"bad","text":"Wrong binding","binds":"everyone","addedBy":{"kind":"person"},"createdAt":1,"updatedAt":1},
            {"id":"r1","text":"Team words","binds":"team","addedBy":{"kind":"person"},"createdAt":1,"updatedAt":1}]},"notes":{"revision":5,"items":[
            {"id":"n2","text":"Own team","createdAt":2,"conversation":null,"agentId":null,"audience":null},
            {"id":"bad","text":"Missing audience","createdAt":2,"conversation":null,"agentId":null},
            {"id":"n1","text":"Carried","createdAt":1,"conversation":null,"agentId":"old","audience":"a","carriedFrom":{"agentId":"old","agentName":"Old name","id":"n8"}}]}},
            "empty":{"rules":{"revision":0,"items":[]}},"broken":42}
            """#).data)
        #expect(own.keys.sorted() == ["empty", "t"] && own["empty"]?.rules?.items == [] && own["empty"]?.notes == nil)
        let rules = try #require(own["t"]?.rules)
        #expect(rules.revision == 4 && rules.items.map(\.id) == ["r2", "r1"] && rules.items.map(\.binds) == [.agent("a"), .team])
        #expect(rules.items.first?.addedBy.need == "n1" && rules.items.first?.addedBy.conversationId == 21 && rules.items.first?.updatedAt == 3)
        let notes = try #require(own["t"]?.notes)
        #expect(notes.revision == 5 && notes.items.map(\.id) == ["n2", "n1"] && notes.items.map(\.audience) == [nil, "a"])
        #expect(notes.items.first?.conversation == nil && notes.items.first?.agentId == nil && notes.items.first?.carriedFrom == nil)
        #expect(notes.items.last?.carriedFrom?.agentName == "Old name" && notes.items.last?.carriedFrom?.id == "n8")
        #expect(try row("").data == nil && row(#", "data":{}"#).data == [:])
    }
}
