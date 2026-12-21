import CryptoKit
import EngineKit
import Foundation
import PiModels
import RemoteKit
import SwiftUI
import Testing
@testable import pi2

/// Serialized: two of its tests install `ReadLines`, a probe of static state, and each awaits the test Mac's channel, so
/// on the main actor they would interleave and one's `watch` would clear what the other read.
@MainActor
@Suite(.serialized)
struct TeamsSeamsTests {
    #if DEBUG
    @Test func launchRoutesCarryExactPayloads() throws {
        let project = try JSONDecoder().decode(ProjectRow.self, from: Data("""
            {"id":"p-one","name":"Demo project","orchestratorId":"a-one"}
            """.utf8))
        let idWins = try JSONDecoder().decode(ProjectRow.self, from: Data("""
            {"id":"Demo project","name":"Other project","orchestratorId":"a-two"}
            """.utf8))
        let cases: [(String, Route)] = [
            ("teams:Demo project", .teams(project: "p-one")),
            ("teams:p-one", .teams(project: "p-one")),
            ("lead:Demo project#t-one", .lead(team: "t-one", project: "p-one")),
            ("team-edit:Demo project", .teamEdit(project: "p-one", team: nil, start: .make(.blank))),
            ("team-edit:p-one#blank", .teamEdit(project: "p-one", team: nil, start: .make(.blank))),
            ("team-edit:p-one#watcher", .teamEdit(project: "p-one", team: nil, start: .make(.watcher))),
            ("team-edit:p-one#lead", .teamEdit(project: "p-one", team: nil, start: .make(.lead))),
            ("wake-up-edit:t-one", .wakeUpEdit(team: "t-one", wakeUp: nil)),
            ("wake-up-edit:t-one#w-one", .wakeUpEdit(team: "t-one", wakeUp: "w-one")),
        ]
        for (value, route) in cases {
            #expect(DebugLaunch.route(value, projects: [project]) == route, "\(value)")
        }
        #expect(DebugLaunch.route("teams:Demo project", projects: [project, idWins]) == .teams(project: idWins.id))
        for rejected in [
            "teams", "teams:", "teams:unknown", ":teams:p-one",
            "lead", "lead:", "lead:p-one", "lead:p-one#", "lead:#t-one", "lead:unknown#t-one", "lead:p-one#t-one#extra",
            "team-edit", "team-edit:", "team-edit:#lead", "team-edit:unknown#lead", "team-edit:p-one#", "team-edit:p-one#new",
            "wake-up-edit", "wake-up-edit:", "wake-up-edit:#w-one", "wake-up-edit:t-one#", "wake-up-edit:t-one#w-one#extra",
            "lead:p-one# ", "wake-up-edit: ", "wake-up-edit:t-one# ",
        ] {
            #expect(DebugLaunch.route(rejected, projects: [project]) == nil, "\(rejected)")
        }
        for waiting in ["teams:p-one", "lead:p-one#t-one", "team-edit:p-one"] {
            #expect(DebugLaunch.route(waiting, projects: []) == nil, "\(waiting)")
        }
        #expect(DebugLaunch.route("wake-up-edit:t-one#w-one", projects: []) == .wakeUpEdit(team: "t-one", wakeUp: "w-one"))
    }
    #endif

    @Test func entryPlaceholdersOnlyDrawWithPreview() async throws {
        let session = AppSession()
        let wire = SeamsTransport()
        session.start(wire, as: .connected(.home))
        try #require(session.engine.status == .connected)
        let before = wire.sent
        let entries: [(Route, String, Int)] = [
            (.lead(team: "untrusted", project: "untrusted"), "Lead", 1406),
            (.teamEdit(project: "untrusted", team: "untrusted", start: .proposal("need-one")), "Team Editor", 1407),
            (.wakeUpEdit(team: "untrusted", wakeUp: "untrusted"), "Wake-up Editor", 1407),
        ]
        for (route, _, _) in entries {
            #expect(pixels(RouteView(route, placement: .inline), in: session) == pixels(EmptyView(), in: session))
        }
        for preview in [false, true, false] {
            wire.emit("""
                {"event":"teams","preview":\(preview),"projects":{}}
                """)
            let deadline = ContinuousClock.now + .seconds(10)
            while session.engine.teams?.preview != preview, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            try #require(session.engine.teams?.preview == preview)
            for (route, title, issue) in entries {
                let actual = pixels(RouteView(route, placement: .inline), in: session)
                if preview {
                    let expected = try #require(pixels(FeaturePlaceholder(screen: title, issue: issue), in: session))
                    #expect(actual == expected, "\(route) draws only the fixed placeholder")
                    var appeared = false
                    let screen = RouteView(route).onAppear { appeared = true }
                    #expect(try await DemoTests().draws(screen, session: session, waitingFor: { appeared }))
                } else {
                    #expect(actual == pixels(EmptyView(), in: session), "\(route) draws nothing")
                }
            }
            #expect(pixels(TeamEntryPlaceholder(screen: "Lead", issue: 1406, development: false), in: session)
                    == pixels(EmptyView(), in: session))
        }
        #expect(wire.sent == before)
    }

    @Test func guestsHaveNoViewsOrReadings() throws {
        let session = AppSession()
        let need = try JSONDecoder().decode(NeedItem.self, from: Data("""
            {"id":"n","projectId":"p","kind":"question","conversationId":1,"rootConversationId":1,"title":"t","rootTitle":"t",
             "agentId":null,"agentName":"Agent","blocking":true,"createdAt":0}
            """.utf8))
        func empty<V: View>(_ guest: V, source: SourceLocation = #_sourceLocation) {
            #expect(type(of: guest.body) == EmptyView.self, sourceLocation: source)
        }
        empty(LeadConversationHeader(conversationID: 1))
        empty(LeadPageEditing(teamID: "t", projectID: "p"))
        empty(MakeLeadButton(agentID: "a", projectID: "p"))
        empty(ProjectTeamsSettings(projectID: "p"))
        empty(TeamsLeftForYou(projectID: "p"))
        empty(TeamsReportsToYou(projectID: "p"))
        empty(TeamCards(need: need, item: nil, opened: false))
        empty(TeamsWorkLists(projectID: "p"))
        empty(TeamsBranches(projectID: "p"))
        empty(TeamsPauseAll(projectID: "p"))
        empty(TeamsLoopNotices(projectID: "p"))
        empty(TeamReleases(projectID: "p", itemID: nil))
        empty(TeamRulesNotes(projectID: "p", collection: .rules))
        empty(TeamRulesNotes(projectID: "p", collection: .notes))
        empty(TeamsDashboardLine(projectID: "p"))
        empty(TeamsUsage(engine: session.engine))
        let teams = try JSONDecoder().decode(TeamsEvent.self, from: Data(#"{"preview":true,"projects":{}}"#.utf8))
        #expect(TeamsSearchEntries.matching("team", projects: [], teams: teams).isEmpty)
        #expect(LeadSearchEntries.matching("lead", projects: [], teams: teams, agents: []).isEmpty)
        let reading = ConversationMenuReading(conversationID: 1, live: true)
        #expect(LeadConversationActions.override(reading, in: session) == nil)
        let archive = ArchiveListing(archivedProjects: [], deletedProjects: [], conversations: [], autoArchiveDays: nil)
        #expect(LeadArchive.override(archive, archived: [], projects: [], agents: []) == nil)
    }

    // MARK: - This connection's `teams` (38.3's prerequisite, #1405)

    private static let shown = #"{"event":"teams","preview":true,"projects":{}}"#
    /// The same event in other bytes: an equal arrival.
    private static let shownAgain = #"{"event":"teams","projects":{},"preview":true}"#
    private static let hidden = #"{"event":"teams","preview":false,"projects":{}}"#
    /// A `teams` line that does not read: its `preview` is no Bool.
    private static let invalid = #"{"event":"teams","preview":"yes","projects":{}}"#

    private static func read(_ line: String) throws -> TeamsEvent {
        try TeamWireAudience.device.decoder().decode(TeamsEvent.self, from: Data(line.utf8))
    }

    /// The real client on a live stand-in for the Mac's channel, line by line: nothing before the connection is ready,
    /// each reading arrival held and counted (an equal one too), one that does not read, or a line that does not, clears
    /// it, a line in pieces holds only once whole, and the kept `teams` stays through all of it.
    @Test func thisConnectionHoldsOnlyWhatTheLiveConnectionSaid() throws {
        let session = AppSession()
        let engine = session.engine
        let wire = TeamsLiveWire()
        engine.connect(wire, live: true)
        let shown = try Self.read(Self.shown), hidden = try Self.read(Self.hidden)

        wire.play(Self.shown)
        #expect(engine.teams == shown && engine.teamsThisConnection == nil && engine.teamsArrival == 1, "before ready")
        wire.ready()
        #expect(engine.status == .connected && engine.teamsThisConnection == nil, "ready alone says nothing of teams")
        wire.play(Self.shown)
        #expect(engine.teamsThisConnection == shown && engine.teamsArrival == 2)
        wire.play(Self.shownAgain)
        #expect(engine.teamsThisConnection == shown && engine.teamsArrival == 3, "an equal arrival counts")

        wire.play(Self.invalid)
        #expect(engine.teamsThisConnection == nil && engine.teams == shown && engine.teamsArrival == 3, "an invalid one clears")
        #expect(engine.lastError != nil)
        wire.play(Self.shown)
        #expect(engine.teamsThisConnection == shown && engine.teamsArrival == 4)
        wire.play(#"{"event":"teams","preview":true"#)
        #expect(engine.teamsThisConnection == nil && engine.teams == shown && engine.teamsArrival == 4, "a malformed line clears")
        wire.play(#"{"event":7}"#)
        #expect(engine.teamsThisConnection == nil)
        wire.play(Self.hidden)
        #expect(engine.teamsThisConnection == hidden && engine.teamsArrival == 5)

        let (head, tail) = (String(Self.shown.prefix(20)), String(Self.shown.dropFirst(20)))
        wire.piece(head)
        #expect(engine.teamsThisConnection == hidden && engine.teamsArrival == 5, "a line in pieces is no line yet")
        wire.piece(tail + "\n")
        #expect(engine.teamsThisConnection == shown && engine.teamsArrival == 6)

        // Another event between leaves it as it was.
        wire.play(#"{"event":"wakes","items":[],"held":[]}"#)
        #expect(engine.teamsThisConnection == shown && engine.teamsArrival == 6)
        // So does a malformed event of another kind the client knows: its envelope reads, and it is no `teams` line.
        wire.play(#"{"event":"wakes","items":"none"}"#)
        #expect(engine.teamsThisConnection == shown && engine.teams == shown && engine.teamsArrival == 6)
    }

    /// Replaced, closed, failed and connected again: each clears it at once, nothing the transport before says afterwards is
    /// read, a line cut by the replacement is no line on the next, and the next holds only once ready and told.
    @Test func thisConnectionGoesWithItsConnection() throws {
        let session = AppSession()
        let engine = session.engine
        let first = TeamsLiveWire()
        engine.connect(first, live: true)
        first.ready()
        first.play(Self.shown)
        let shown = try Self.read(Self.shown), hidden = try Self.read(Self.hidden)
        #expect(engine.teamsThisConnection == shown)

        // Replaced with half a line on its way: the rest, on the next connection, does not join it.
        first.piece(String(Self.hidden.prefix(25)))
        let second = TeamsLiveWire()
        engine.connect(second, live: true)
        #expect(engine.teamsThisConnection == nil && engine.teams == shown, "replaced: cleared at once")
        first.play(Self.shown)
        #expect(engine.teamsThisConnection == nil && engine.teamsArrival == 1, "a stale line of the transport before")
        second.ready()
        second.piece(String(Self.hidden.dropFirst(25)) + "\n")
        #expect(engine.teamsThisConnection == nil && engine.teams == shown && engine.teamsArrival == 1, "no line is joined across")
        second.play(Self.hidden)
        #expect(engine.teamsThisConnection == hidden && engine.teamsArrival == 2)

        // Closed: cleared; the client lets it go; a line after that is not read.
        second.close()
        #expect(engine.teamsThisConnection == nil && engine.teams == hidden && engine.transport == nil && engine.status == .restarting)
        second.play(Self.shown)
        #expect(engine.teamsThisConnection == nil && engine.teams == hidden && engine.teamsArrival == 2)

        // Connected again: nothing until ready and told; failed: cleared.
        let third = TeamsLiveWire()
        engine.connect(third, live: true)
        third.play(Self.shown)
        #expect(engine.teamsThisConnection == nil && engine.teams == shown && engine.teamsArrival == 3)
        third.ready()
        third.play(Self.shown)
        #expect(engine.teamsThisConnection == shown && engine.teamsArrival == 4)
        third.fail()
        #expect(engine.teamsThisConnection == nil && engine.teams == shown && engine.transport == nil)
        third.play(Self.hidden)
        #expect(engine.teamsThisConnection == nil && engine.teams == shown && engine.teamsArrival == 4)

        // Retried: a resumed channel (`cut`) keeps the session, and what it said of teams.
        let fourth = TeamsLiveWire()
        engine.connect(fourth, live: true)
        fourth.ready()
        fourth.play(Self.hidden)
        fourth.cut()
        #expect(engine.teamsThisConnection == hidden && engine.status == .connected)
    }

    /// What the phone kept, the demo, a debug build's replay and the locked stand-in, each started as `AppSession.start`
    /// starts it, and a stand-in connected as the app connects every transport but the Mac's channel (not live): each
    /// `teams` it plays is read, kept and counted, and never this connection's, ready or not, after a live one, before one,
    /// or arriving after it was replaced by one.
    @Test func keptDemoAndReplayedTeamsAreNeverThisConnections() async throws {
        let shown = try Self.read(Self.shown), hidden = try Self.read(Self.hidden)
        var cache = StateCache()
        let kept = cache.take(Data(Self.hidden.utf8), at: Date())
        #expect(kept, "the ordinary teams cache keeps the line")

        let session = AppSession()
        let engine = session.engine
        let live = TeamsLiveWire()
        engine.connect(live, live: true)
        live.ready()
        live.play(Self.shown)
        #expect(engine.teamsThisConnection == shown && engine.teamsArrival == 1)

        // The Mac out of reach: the kept copy, ready at once, then its lines.
        session.start(CachedTransport(cache), as: .outOfReach(lastSeen: nil))
        #expect(engine.teamsThisConnection == nil && engine.teams == shown, "cleared as the kept copy comes in")
        #expect(await Wait.until { engine.teams == hidden })
        #expect(engine.status == .connected && engine.teamsThisConnection == nil && engine.teamsArrival == 2)

        // A transport that is not live, then the live channel in its place: a line the one before plays after it was
        // replaced is not read.
        let late = TeamsLiveWire()
        session.start(late, as: .outOfReach(lastSeen: nil))
        late.ready()
        late.play(Self.hidden)
        let back = TeamsLiveWire()
        engine.connect(back, live: true)
        late.play(Self.shown)
        #expect(engine.teamsThisConnection == nil && engine.teams == hidden && engine.teamsArrival == 3)
        back.ready()
        back.play(Self.shown)
        #expect(engine.teamsThisConnection == shown && engine.teamsArrival == 4)

        // Locked: the stand-in clears it as it comes in, and closes.
        session.start(LockedTransport(), as: .outOfReach(lastSeen: nil))
        #expect(engine.teamsThisConnection == nil && engine.teams == shown)
        #expect(await Wait.until { engine.transport == nil })
        #expect(engine.teamsThisConnection == nil && engine.teamsArrival == 4)

        // The demo.
        session.start(DemoTransport(recording: Self.hidden + "\n"), as: .demo)
        #expect(engine.teamsThisConnection == nil)
        #expect(await Wait.until { engine.teams == hidden })
        #expect(engine.status == .connected && engine.teamsThisConnection == nil && engine.teamsArrival == 5)

        #if DEBUG
        // A debug build's replay, which the bar may say is connected.
        session.start(ReplayTransport(recording: Self.shown + "\n"), as: .connected(.home))
        #expect(await Wait.until { engine.teams == shown })
        #expect(engine.status == .connected && engine.teamsThisConnection == nil && engine.teamsArrival == 6)
        #endif

        // Any transport `AppSession.start` connects, the bar saying connected: not live until connected as live.
        let unsaid = TeamsLiveWire()
        session.start(unsaid, as: .connected(.home))
        let before = engine.teamsArrival
        unsaid.ready()
        unsaid.play(Self.hidden)
        unsaid.play(Self.hidden)
        #expect(TeamsShown.reachesTheMac(session) && engine.teams == hidden && engine.teamsThisConnection == nil)
        #expect(engine.teamsArrival == before + 2)
    }

    /// The app's own path, paired with a test Mac: `PhoneLink` connects the Mac's channel as live, so what the Mac says of
    /// teams on it is this connection's, an equal event counted again. A lock lets it go at once; Face ID again connects
    /// a new session, with nothing of the one before until the Mac says it anew; and the kept copy, once the Mac is out
    /// of reach, plays the last kept `teams` into `teams` but never into this connection's.
    @Test func onlyThePairedMacsChannelGivesThisConnection() async throws {
        let phone = try await AppStartTests.pairedPhone()
        defer { phone.stop() }
        let engine = phone.session.engine
        let shown = try Self.read(Self.shown), hidden = try Self.read(Self.hidden)
        phone.link.didPair(phone.record)
        #expect(await Wait.until { phone.link.steps.contains(.outboxSent) && engine.projects.count == 2 })
        try #require(phone.link.carrier == .live && engine.status == .connected)
        #expect(engine.teamsThisConnection == nil, "the greeting says nothing of teams")

        phone.mac.sendEvent(Self.shown)
        #expect(await Wait.until { engine.teamsThisConnection == shown })
        let arrival = engine.teamsArrival
        phone.mac.sendEvent(Self.shownAgain)
        #expect(await Wait.until { engine.teamsArrival == arrival + 1 })
        #expect(engine.teamsThisConnection == shown, "an equal event holds anew")
        phone.mac.sendEvent(Self.invalid)
        phone.mac.sendEvent(Self.hidden)
        #expect(await Wait.until { engine.teamsThisConnection == hidden && engine.teamsArrival == arrival + 2 })

        // Locked: the locked stand-in in its place at once.
        phone.keyring.session.end(.lockButton)
        #expect(await Wait.until { phone.link.carrier == .none })
        #expect(engine.teamsThisConnection == nil && engine.teams == hidden)
        #expect(await Wait.until { phone.mac.state.withLock { $0.sessionEnds } == 1 && engine.status != .connected })
        #expect(engine.teamsThisConnection == nil)

        // Face ID again: a new session on the channel, live, with nothing of this connection's until the Mac says it.
        await phone.keyring.session.open()
        #expect(await Wait.until { phone.mac.state.withLock { $0.attachedCount } == 2 })
        #expect(await Wait.until { engine.status == .connected && phone.link.carrier == .live })
        #expect(engine.teamsThisConnection == nil && engine.teams == hidden, "nothing of the session before")
        phone.mac.sendEvent(Self.shown)
        #expect(await Wait.until { engine.teamsThisConnection == shown })

        // The Mac out of reach: the kept copy replays the kept `teams`, which is never this connection's.
        let beforeKept = engine.teamsArrival
        phone.mac.stop()
        #expect(await Wait.until(90) { phone.link.carrier == .cached && engine.status == .connected })
        #expect(await Wait.until { engine.teamsArrival > beforeKept }, "the kept copy's teams is read")
        #expect(engine.teams == shown && engine.teamsThisConnection == nil)
    }

    /// `PhoneLink`'s other live start (`clientLost`): the Mac cannot resume the session, so the channel's transport lets the
    /// client go while the link stays on the channel, and the link connects the client to the next transport, live, a new
    /// session at the engine. Nothing of the session before is this connection's until the Mac says it on the new one.
    @Test func aSessionTheMacCannotResumeIsLiveOnceTheMacSaysItAgain() async throws {
        let phone = try await AppStartTests.pairedPhone()
        defer { phone.stop() }
        let engine = phone.session.engine
        let shown = try Self.read(Self.shown)
        phone.link.didPair(phone.record)
        #expect(await Wait.until { phone.link.steps.contains(.outboxSent) && engine.projects.count == 2 })
        try #require(phone.link.carrier == .live && engine.status == .connected)
        phone.mac.sendEvent(Self.shown)
        #expect(await Wait.until { engine.teamsThisConnection == shown })
        let first = try #require(engine.transport)
        let firstSession = phone.mac.state.withLock { $0.current }

        phone.mac.rules.withLock { $0.resumes = false }
        phone.mac.dropChannels()
        // The carrier never leaves the channel, so `follow` starts nothing: the next transport is `clientLost`'s.
        #expect(await Wait.until { engine.transport != nil && engine.transport !== first && engine.status == .connected })
        #expect(phone.link.carrier == .live)
        #expect(phone.mac.state.withLock { $0.current } != firstSession, "a new session, not a resumed one")
        #expect(engine.teamsThisConnection == nil && engine.teams == shown, "nothing of the session before")
        phone.mac.sendEvent(Self.shown)
        #expect(await Wait.until { engine.teamsThisConnection == shown }, "the next transport is connected as live")
    }

    /// #1730's T1, on the app's own path with the test Mac: live, then the kept copy while the Mac is out of reach, then
    /// live again on the same session, resumed. Connecting the client clears this connection's `teams` each time
    /// (`EngineSession.connect`), and a resumed session has no greeting; the engine sends a session a `teams` line only when
    /// it differs from the last one that session was sent, but once it has answered a resume it sends that session the
    /// line made now (`EngineTeamsLines`, which plays remote.ts's rule). So once back on the channel, the switch has this
    /// connection's teams again before the Mac's change, and nothing kept is taken for this connection's.
    @Test func aSessionResumedAfterTheKeptCopyHearsTeamsAgainBeforeTheyChange() async throws {
        let phone = try await AppStartTests.pairedPhone()
        defer { phone.stop() }
        let engine = phone.session.engine
        let shown = try Self.read(Self.shown), hidden = try Self.read(Self.hidden)
        let teamsLines = EngineTeamsLines(phone.mac)
        phone.link.didPair(phone.record)
        #expect(await Wait.until { phone.link.steps.contains(.outboxSent) && engine.projects.count == 2 })
        let connection = try #require(phone.link.connection)
        connection.backoff = RelayBackoff(first: 100, longest: 200)
        try #require(phone.link.carrier == .live && engine.status == .connected)
        #expect(teamsLines.send(Self.shown))
        #expect(await Wait.until { engine.teamsThisConnection == shown })
        let channel = connection.transport()
        let session = try #require(phone.mac.state.withLock { $0.current })
        let attached = phone.mac.state.withLock { $0.attachedCount }

        // Out of reach: the channel drops, and every attempt meets a Mac that does not prove itself, so nothing attaches
        // and the session waits at the Mac; the phone shows its kept copy.
        phone.mac.rules.withLock { $0.proofKey = P256.Signing.PrivateKey() }
        phone.mac.dropChannels()
        #expect(await Wait.until(30) { phone.link.carrier == .cached })
        #expect(engine.teamsThisConnection == nil && engine.teams == shown, "the kept copy is never this connection's")

        // Reached again: the same session, resumed on the same transport, connected as live.
        phone.mac.rules.withLock { $0.proofKey = nil }
        #expect(await Wait.until(30) {
            phone.link.carrier == .live && engine.status == .connected && phone.mac.state.withLock { $0.attachedCount } == attached + 1
        })
        try #require(phone.mac.state.withLock { $0.current } == session, "resumed, not a new session")
        try #require(connection.transport() === channel, "the same transport: the Mac resumed the session")

        // The Mac's teams have not changed, and the engine sent the resumed session the line made now, after its answer: the
        // line the phone had before is not served again (it had it), so this connection's teams are that line's.
        #expect(await Wait.until { teamsLines.resends == 1 })
        #expect(await Wait.until { channel.received == UInt64(phone.mac.sentInSession) }, "every line the session sent has reached the client")
        #expect(engine.teamsThisConnection == shown, "T1: after the kept copy, a resumed session hears teams again before they change")
        #expect(!teamsLines.send(Self.shown), "the engine's rule: an equal line is not sent to this session again")

        // A change is sent, and read as this connection's.
        #expect(teamsLines.send(Self.hidden))
        #expect(await Wait.until { engine.teamsThisConnection == hidden })
    }

    private static let needs = #"{"event":"needs","items":[{"id":"n","projectId":"p","kind":"question","conversationId":1,"rootConversationId":1,"title":"t","rootTitle":"t","agentId":null,"agentName":"Agent","blocking":true,"createdAt":0}]}"#
    private static let inbox = #"{"event":"inbox","items":[{"id":"n","kind":"question","conversationId":1,"callId":"c-1","tool":"ask_user","arguments":{},"question":"Now?","title":"t","agentName":"Agent","rootConversationId":1}]}"#
    private static func needs(_ id: String) -> String { needs.replacingOccurrences(of: #""id":"n""#, with: #""id":"\#(id)""#) }
    private static func inbox(_ id: String) -> String { inbox.replacingOccurrences(of: #""id":"n""#, with: #""id":"\#(id)""#) }

    /// #1408's engine half (remote.ts's `readingsAgain`), on the same loopback path: a resume has no greeting, and the
    /// engine sends a session a `needs` or `inbox` line only when it changes, so once the Mac has answered a resume it
    /// sends that session both lines, made now, right after the answer (`EngineReadingsLines`). The proof is the lines the
    /// client reads on the resumed connection (`ReadLines`), never the lists the kept copy left on screen, which hold the
    /// same cards whether anything was sent or not. Unchanged: one `needs` and one `inbox` line on the resumed connection.
    /// Changed while the phone showed the kept copy: the lines that waited for the session, then the lines made now, and
    /// the old card gone from both lists.
    @Test func aSessionResumedAfterTheKeptCopyHearsNeedsAndInboxAgain() async throws {
        let phone = try await AppStartTests.pairedPhone()
        defer { phone.stop() }
        let engine = phone.session.engine
        defer { ReadLines.stop() }
        let lines = EngineReadingsLines(phone.mac)
        phone.link.didPair(phone.record)
        #expect(await Wait.until { phone.link.steps.contains(.outboxSent) && engine.projects.count == 2 })
        let connection = try #require(phone.link.connection)
        connection.backoff = RelayBackoff(first: 100, longest: 200)
        try #require(phone.link.carrier == .live && engine.status == .connected)
        #expect(lines.send(needs: Self.needs("a"), inbox: Self.inbox("a")) == 2)
        #expect(await Wait.until { engine.needs.map(\.id) == ["a"] && engine.inbox.map(\.id) == ["a"] })
        #expect(await Wait.until { connection.transport().received == UInt64(phone.mac.sentInSession) }, "the phone has had them, so a resume serves neither again")
        let channel = connection.transport()
        let session = try #require(phone.mac.state.withLock { $0.current })

        /// Out of reach, showing the kept copy, while `away` runs; then the same session resumed on the same transport.
        func outOfReach(while away: () -> Void) async throws {
            let attached = phone.mac.state.withLock { $0.attachedCount }
            ReadLines.watch(engine)
            phone.mac.rules.withLock { $0.proofKey = P256.Signing.PrivateKey() }
            phone.mac.dropChannels()
            #expect(await Wait.until(30) { phone.link.carrier == .cached && engine.status == .connected })
            #expect(engine.needs.map(\.id) == ["a"] && engine.inbox.map(\.id) == ["a"], "the kept copy still shows what it kept")
            away()
            phone.mac.rules.withLock { $0.proofKey = nil }
            #expect(await Wait.until(30) {
                phone.link.carrier == .live && engine.status == .connected && phone.mac.state.withLock { $0.attachedCount } == attached + 1
            })
            try #require(phone.mac.state.withLock { $0.current } == session, "resumed, not a new session")
            try #require(connection.transport() === channel, "the same transport: the Mac resumed the session")
        }
        /// What the client read on the resumed connection alone, the kept copy's replay apart.
        func resumedKinds() throws -> [String] {
            let resumed = try #require(engine.transport.map { ObjectIdentifier($0) })
            return ReadLines.kinds(on: resumed)
        }

        // Unchanged: nothing of either is owed by the session's buffer, so only the lines made now can say them.
        try await outOfReach {}
        #expect(await Wait.until { lines.resends == 1 })
        #expect(await Wait.until { channel.received == UInt64(phone.mac.sentInSession) }, "every line the session sent has reached the client")
        // One `needs` line and one `inbox` line, in that order. Anything else is an answer to the client's own request,
        // never an event: the client asks `conversations.shown` at every ready (`sendShown`), and the Mac's answer may come
        // before or after them.
        let read = try resumedKinds()
        #expect(read.filter { $0 == "needs" || $0 == "inbox" } == ["needs", "inbox"], "\(read)")
        #expect(read.filter { $0 != "needs" && $0 != "inbox" }.allSatisfy { $0.hasPrefix("reply ") }, "\(read)")
        #expect(engine.needs.map(\.id) == ["a"] && engine.inbox.map(\.id) == ["a"])
        #expect(lines.send(needs: Self.needs("a"), inbox: Self.inbox("a")) == 0, "the engine's rule: an equal line is not sent again")

        // Changed while the kept copy shows the old card: the Mac sends the session its new lists, which wait for it.
        try await outOfReach {
            #expect(lines.send(needs: Self.needs("b"), inbox: Self.inbox("b")) == 2)
        }
        #expect(await Wait.until { lines.resends == 2 })
        #expect(await Wait.until { channel.received == UInt64(phone.mac.sentInSession) })
        let changed = try resumedKinds()
        #expect(changed.filter { $0 == "needs" || $0 == "inbox" } == ["needs", "inbox", "needs", "inbox"],
                "the lines that waited, then the lines made now: \(changed)")
        #expect(engine.needs.map(\.id) == ["b"] && engine.inbox.map(\.id) == ["b"], "the kept card is gone")

        // Live again, a change gets through at once.
        #expect(lines.send(needs: Self.needs("c"), inbox: Self.inbox("c")) == 2)
        #expect(await Wait.until { engine.needs.map(\.id) == ["c"] && engine.inbox.map(\.id) == ["c"] })
    }

    private static func wakes(_ thisHour: Int, _ today: Int) -> String {
        #"{"event":"wakes","items":[],"held":[],"leadCounts":{"7":{"thisHour":\#(thisHour),"today":\#(today)}}}"#
    }

    /// #1730's lead wake counts, on the same loopback path (#1754): the client forgets them at every connection
    /// (`EngineSession.connect`) and takes them from a `wakes` line, which the engine sends a session only when it changes.
    /// With the device's wake-up views published, once the Mac has answered a resume the engine sends the session its
    /// `teams` line and its `wakes` line made now (`EngineReadingsLines` with those kinds, remote.ts's `teamsAgain`). So a
    /// session resumed after the kept copy reads one `wakes` line on the resumed connection, and its counts are the Mac's
    /// now: the same when unchanged, the new ones when they changed while the phone showed what it kept.
    @Test func aSessionResumedAfterTheKeptCopyHearsLeadWakeCountsAgain() async throws {
        let phone = try await AppStartTests.pairedPhone()
        defer { phone.stop() }
        let engine = phone.session.engine
        defer { ReadLines.stop() }
        let shown = try Self.read(Self.shown)
        let lines = EngineReadingsLines(phone.mac, kinds: ["teams", "wakes"])
        func counts() -> [Int]? { engine.leadWakeCounts?["7"].map { [$0.thisHour, $0.today] } }
        phone.link.didPair(phone.record)
        #expect(await Wait.until { phone.link.steps.contains(.outboxSent) && engine.projects.count == 2 })
        let connection = try #require(phone.link.connection)
        connection.backoff = RelayBackoff(first: 100, longest: 200)
        try #require(phone.link.carrier == .live && engine.status == .connected)
        #expect(lines.send([Self.shown, Self.wakes(1, 3)]) == 2)
        #expect(await Wait.until { engine.teamsThisConnection == shown && counts() == [1, 3] })
        #expect(await Wait.until { connection.transport().received == UInt64(phone.mac.sentInSession) }, "the phone has had them, so a resume serves neither again")
        let channel = connection.transport()
        let session = try #require(phone.mac.state.withLock { $0.current })

        /// Out of reach, showing the kept copy, while `away` runs; then the same session resumed on the same transport.
        func outOfReach(while away: () -> Void) async throws {
            let attached = phone.mac.state.withLock { $0.attachedCount }
            ReadLines.watch(engine)
            phone.mac.rules.withLock { $0.proofKey = P256.Signing.PrivateKey() }
            phone.mac.dropChannels()
            #expect(await Wait.until(30) { phone.link.carrier == .cached && engine.status == .connected })
            #expect(await Wait.until { counts() == [1, 3] }, "the kept copy shows the counts it kept")
            away()
            phone.mac.rules.withLock { $0.proofKey = nil }
            #expect(await Wait.until(30) {
                phone.link.carrier == .live && engine.status == .connected && phone.mac.state.withLock { $0.attachedCount } == attached + 1
            })
            try #require(phone.mac.state.withLock { $0.current } == session, "resumed, not a new session")
            try #require(connection.transport() === channel, "the same transport: the Mac resumed the session")
        }
        /// The kinds read on the resumed connection alone, the kept copy's replay apart.
        func resumedKinds(_ kind: String) throws -> [String] {
            let resumed = try #require(engine.transport.map { ObjectIdentifier($0) })
            return ReadLines.kinds(on: resumed).filter { $0 == kind }
        }

        // Unchanged: the session's buffer owes neither line, so only the lines made now can say them.
        try await outOfReach {}
        #expect(await Wait.until { lines.resends == 1 })
        #expect(await Wait.until { channel.received == UInt64(phone.mac.sentInSession) }, "every line the session sent has reached the client")
        #expect(try resumedKinds("wakes") == ["wakes"] && resumedKinds("teams") == ["teams"], "one of each, made now")
        #expect(counts() == [1, 3] && engine.teamsThisConnection == shown, "the same counts, read on this connection")
        #expect(lines.send([Self.shown, Self.wakes(1, 3)]) == 0, "the engine's rule: an equal line is not sent again")

        // Changed while the kept copy shows the old counts: the Mac sends the session its new `wakes` line, which waits.
        try await outOfReach {
            #expect(lines.send([Self.shown, Self.wakes(2, 5)]) == 1)
        }
        #expect(await Wait.until { lines.resends == 2 })
        #expect(await Wait.until { channel.received == UInt64(phone.mac.sentInSession) })
        #expect(try resumedKinds("wakes") == ["wakes", "wakes"], "the line that waited, then the line made now")
        #expect(try resumedKinds("teams") == ["teams"])
        #expect(counts() == [2, 5], "the Mac's counts now, not the kept ones")

        // Live again, a change gets through at once.
        #expect(lines.send([Self.shown, Self.wakes(3, 6)]) == 1)
        #expect(await Wait.until { counts() == [3, 6] })
    }

    private func pixels(_ view: some View, in session: AppSession) -> Data? {
        let renderer = ImageRenderer(content: view.environment(session).environment(\.placement, .inline))
        renderer.proposedSize = ProposedViewSize(width: 320, height: nil)
        return renderer.uiImage?.pngData()
    }
}

@MainActor
private final class SeamsTransport: EngineTransport {
    private var handler: (@MainActor @Sendable (EngineTransportEvent) -> Void)?
    private(set) var sent: [Data] = []

    func start(_ handler: @escaping @MainActor @Sendable (EngineTransportEvent) -> Void) {
        self.handler = handler
        handler(.ready)
    }
    func send(_ data: Data) { sent.append(data) }
    func cancel() { handler = nil }
    func emit(_ line: String) { handler?(.received(Data((line + "\n").utf8))) }
}

/// The engine's rule for a phone's `teams` lines, played over the test Mac, which sends every line it is given
/// (engine/src/remote.ts, `deviceWire` and `teamsAgain`): a session is not sent a `teams` line equal, byte for byte, to the
/// last one it was sent; a resumed session is the same session (`remote.attach`), and once the Mac has answered its resume
/// it is sent the line made now, whatever it was sent before (#1730). The engine writes the same state in the same bytes,
/// so an unchanged state is the same line, and the line made now is the last one the Mac's teams were given as.
@MainActor
private final class EngineTeamsLines {
    private let mac: TestMac
    private var last: [SessionID: String] = [:]
    /// The Mac's teams now, as the engine would write them: the last line `send` was given.
    private var now: String?
    /// How many resumes were sent their line again.
    private(set) var resends = 0

    init(_ mac: TestMac) {
        self.mac = mac
        // As the engine does, once the attach that resumes is answered: the Mac counts it as attached before it answers.
        mac.rules.withLock {
            $0.beforeAttachAnswer = { [self] resume in
                guard resume else { return }
                let answered = mac.state.withLock { $0.attachedCount } + 1
                Task { @MainActor in
                    guard await Wait.until(30, { mac.state.withLock { $0.attachedCount } >= answered }) else { return }
                    self.resumed()
                }
            }
        }
    }

    /// Sends `line` in the Mac's current session as the engine would, and says whether it went.
    @discardableResult
    func send(_ line: String) -> Bool {
        now = line
        guard let session = mac.state.withLock({ $0.current }), last[session] != line else { return false }
        last[session] = line
        mac.sendEvent(line)
        return true
    }

    /// The current session, just resumed, sent the line made now, though it may equal the last one it was sent.
    private func resumed() {
        guard let now, let session = mac.state.withLock({ $0.current }) else { return }
        last[session] = now
        resends += 1
        mac.sendEvent(now)
    }
}

/// The engine's rule for a phone's lines of `kinds` that a resume owes again, played over the test Mac
/// (engine/src/remote.ts): `needs` and `inbox` (`readingsAgain`, #1408), or `teams` and, with the device's wake-up views
/// published, `wakes` (`teamsAgain`, #1730). None is sent to a session again while unchanged, and once the Mac has
/// answered a resume the session is sent each, made now, in that order after the answer, whatever it was sent before.
@MainActor
private final class EngineReadingsLines {
    private let mac: TestMac
    private let kinds: [String]
    private var last: [SessionID: [String: String]] = [:]
    /// The Mac's state now, as the engine would write it: the last lines `send` was given, in `kinds`' order.
    private var now: [String]?
    /// How many resumes were sent their lines again.
    private(set) var resends = 0

    init(_ mac: TestMac, kinds: [String] = ["needs", "inbox"]) {
        self.mac = mac
        self.kinds = kinds
        mac.rules.withLock {
            $0.beforeAttachAnswer = { [self] resume in
                guard resume else { return }
                let answered = mac.state.withLock { $0.attachedCount } + 1
                Task { @MainActor in
                    guard await Wait.until(30, { mac.state.withLock { $0.attachedCount } >= answered }) else { return }
                    self.resumed()
                }
            }
        }
    }

    /// Sends each line that differs from the last of its kind the current session was sent, and says how many went.
    @discardableResult
    func send(needs: String, inbox: String) -> Int { send([needs, inbox]) }

    /// The same, of one line for each of `kinds`, in their order.
    @discardableResult
    func send(_ lines: [String]) -> Int {
        precondition(lines.count == kinds.count)
        now = lines
        guard let session = mac.state.withLock({ $0.current }) else { return 0 }
        var went = 0
        for (kind, line) in zip(kinds, lines) where last[session]?[kind] != line {
            last[session, default: [:]][kind] = line
            mac.sendEvent(line)
            went += 1
        }
        return went
    }

    private func resumed() {
        guard let now, let session = mac.state.withLock({ $0.current }) else { return }
        last[session] = Dictionary(uniqueKeysWithValues: zip(kinds, now))
        resends += 1
        for line in now { mac.sendEvent(line) }
    }
}

/// Every line the client reads, by kind, with the transport it was read from (`EngineSession.probe`, told of each line
/// once read): a reply named by the method it answers, as `reply <method>`.
@MainActor
private enum ReadLines: EngineProbe {
    private static var transport: () -> ObjectIdentifier? = { nil }
    private static var read: [(kind: String, transport: ObjectIdentifier?)] = []
    private static var methods: [Int: String] = [:]
    /// The engine watched, and how to give it back the probe it had before.
    private static var watched: (engine: ObjectIdentifier, release: () -> Void)?

    /// From now on, `engine`'s lines, and nothing read before. An engine watched before, if another, is given back its
    /// own probe first, so that no two engines feed the one record.
    static func watch<Draft>(_ engine: EngineSession<Draft>) {
        if let watched, watched.engine != ObjectIdentifier(engine) { stop() }
        if watched == nil {
            let before = engine.probe
            watched = (ObjectIdentifier(engine), { [weak engine] in engine?.probe = before })
        }
        transport = { [weak engine] in engine?.transport.map { ObjectIdentifier($0) } }
        read = []
        methods = [:]
        engine.probe = ReadLines.self
    }

    /// Gives the watched engine back its own probe and forgets everything read.
    static func stop() {
        watched?.release()
        watched = nil
        transport = { nil }
        read = []
        methods = [:]
    }

    static func kinds(on transport: ObjectIdentifier) -> [String] { read.filter { $0.transport == transport }.map(\.kind) }

    static func now() -> Double { 0 }
    static func sent(_ id: Int, _ method: String) { methods[id] = method }
    static func answered(_ id: Int) -> String? { methods[id] }
    static func event(_ kind: String, bytes: Int, since start: Double) {
        read.append((kind, transport()))
    }
    static func opening(_ id: Int, _ step: String, rest: Bool) {}
    static func note(_ text: String) {}
}

/// A stand-in for the Mac's channel that does each thing only when the test says, in its order. It keeps its handler when
/// cancelled, so that a line it plays after it was replaced reaches the client, as a late one could.
@MainActor
private final class TeamsLiveWire: EngineTransport {
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) { self.handler = handler }
    func send(_ data: Data) {}
    func cancel() {}

    func ready() { handler?(.ready) }
    func play(_ line: String) { piece(line + "\n") }
    func piece(_ text: String) { handler?(.received(Data(text.utf8))) }
    func close() { handler?(.closed("The channel closed.")) }
    func fail() { handler?(.failed("The channel failed.")) }
    func cut() { handler?(.cut([])) }
}
