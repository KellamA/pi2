
import AppIntents
import CryptoKit
import EngineKit
import Foundation
import PiModels
import Testing
@testable import pi2

/// The intents for Shortcuts and Siri (#701, `Intents/`): each one's `perform()` and what it says in each state, against
/// the recorded session and against stand-ins for a Mac that answers and for the Outbox while the Mac is out of reach.
/// The Shortcuts app itself cannot be driven from a test; these call what it calls.
@MainActor
@Suite(.serialized)
struct IntentsTests {
    private static let demo = "p-bae6908c-84e6-4971-94f5-3a00f06625da"

    /// Waits for `condition`, polling, for at most `seconds`.
    private func eventually(_ seconds: Double = 30, _ condition: () -> Bool) async throws -> Bool {
        let end = Date(timeIntervalSinceNow: seconds)
        while !condition() {
            if Date() > end { return false }
            try await Task.sleep(for: .milliseconds(20))
        }
        return true
    }

    /// A session over `transport`, registered for the intents, with its projects in.
    private func session(_ transport: any EngineTransport, as connection: AppSession.Connection, isOpen: (@MainActor () -> Bool)? = nil) async throws -> AppSession {
        let session = AppSession()
        session.start(transport, as: connection)
        IntentSessions.register(session, isOpen: isOpen)
        IntentSessions.prompts = IntentSessions.Prompts(confirm: { _ in }, foreground: { _ in })
        IntentRun.lastProject = nil
        #expect(try await eventually { session.engine.projects.count == 2 && session.engine.hasLoadedLibrary })
        return session
    }

    private func project(_ session: AppSession, _ name: String = "Demo project") throws -> ProjectRowForTest {
        let row = try #require(session.engine.projects.first { $0.name == name })
        return ProjectRowForTest(row: row, entity: IntentProject(row))
    }

    struct ProjectRowForTest {
        let row: ProjectRow
        let entity: IntentProject
    }

    // MARK: - Every intent

    @Test func everyIntentNeedsAnUnlockedPhone() {
        #expect(AskOrchestratorIntent.authenticationPolicy == .requiresAuthentication)
        #expect(WhatNeedsMeIntent.authenticationPolicy == .requiresAuthentication)
        #expect(StopProjectIntent.authenticationPolicy == .requiresAuthentication)
        #expect(PiShortcuts.appShortcuts.count == 3)
    }

    /// Words App Store Connect refuses in what Siri reads of an intent (#1149). It accepts the upload, then refuses the
    /// build in processing with 90626 "Invalid Siri Support … cannot contain "mac"", and the build never reaches TestFlight.
    /// Its check is case-insensitive and reads a word anywhere in the text, so "machine" fails as "Mac" does: so does this.
    /// "mac" refused this app's first build (three descriptions said "your Mac"); "siri" refused another app's sample
    /// phrase under the same error; "iphone", "ipad" and "apple" are Apple's names of the same kind, not yet seen refused.
    /// What an intent says when it runs (dialogs, snippets) is not checked by Apple, and may say "Mac".
    static let wordsAppleRefuses = ["mac", "siri", "iphone", "ipad", "apple"]

    @Test func noIntentTextHoldsAWordAppleRefuses() throws {
        var texts: [(place: String, text: String)] = []
        func add(_ place: String, _ resource: LocalizedStringResource?) {
            if let resource { texts.append((place, String(localized: resource))) }
        }
        func add(_ place: String, _ description: IntentDescription) {
            add("\(place).description", description.descriptionText)
            add("\(place).description category", description.categoryName)
            for keyword in description.searchKeywords { add("\(place).description keyword", keyword) }
        }

        // Read from the types at run time: each intent's title and description, and each parameter's title.
        add("AskOrchestratorIntent.title", AskOrchestratorIntent.title)
        add("AskOrchestratorIntent", AskOrchestratorIntent.description)
        add("AskOrchestratorIntent.message title", AskOrchestratorIntent().$message.title)
        add("AskOrchestratorIntent.project title", AskOrchestratorIntent().$project.title)
        add("WhatNeedsMeIntent.title", WhatNeedsMeIntent.title)
        add("WhatNeedsMeIntent", WhatNeedsMeIntent.description)
        add("WhatNeedsMeIntent.project title", WhatNeedsMeIntent().$project.title)
        add("StopProjectIntent.title", StopProjectIntent.title)
        add("StopProjectIntent", StopProjectIntent.description)
        add("StopProjectIntent.project title", StopProjectIntent().$project.title)
        add("IntentProject type", IntentProject.typeDisplayRepresentation.name)
        #expect(texts.count >= 14)

        // Read from the source files as text, since AppIntents keeps them private: a parameter's description, and each
        // App Shortcut's phrases and short title (every literal in PiShortcuts.swift but its symbols' names), with the
        // tokens (`\(.applicationName)`, `\(\.$project)`) taken out, as Siri reads the phrase with the app's or the
        // project's name there.
        let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../Sources/Intents")
        let literal = try Regex(#""((?:[^"\\]|\\.)*)""#)
        let described = try Regex(#"description: "((?:[^"\\]|\\.)*)""#)
        let token = try Regex(#"\\\([^)]*\)"#)
        var fromSource = 0
        for name in try FileManager.default.contentsOfDirectory(atPath: folder.path) where name.hasSuffix(".swift") {
            let source = try String(contentsOf: folder.appending(path: name), encoding: .utf8)
            for line in source.split(separator: "\n") {
                let found: [Substring]
                if name == "PiShortcuts.swift" {
                    guard !line.contains("systemImageName:") else { continue }
                    found = line.matches(of: literal).compactMap { $0[1].substring }
                } else if line.contains("@Parameter(") {
                    found = line.matches(of: described).compactMap { $0[1].substring }
                } else {
                    continue
                }
                for text in found {
                    texts.append(("\(name): \(text)", String(text.replacing(token, with: ""))))
                    fromSource += 1
                }
            }
        }
        // 11 phrases, 3 short titles, 2 parameter descriptions: fewer means the files moved and nothing was read.
        #expect(fromSource >= 16)

        for (place, text) in texts {
            for word in Self.wordsAppleRefuses where text.lowercased().contains(word) {
                Issue.record("\(place) holds “\(word)”, which App Store Connect refuses there: “\(text)”")
            }
        }
    }

    @Test func theProjectQueryReadsTheSessionsProjects() async throws {
        let session = try await session(try #require(ReplayTransport.recording()), as: .connected(.home))
        let query = IntentProjectQuery()
        #expect(try await query.suggestedEntities().map(\.name).sorted() == ["Demo project", "Demo project 2"])
        #expect(try await query.entities(matching: "project 2").map(\.name) == ["Demo project 2"])
        #expect(try await query.entities(for: [Self.demo, "p-gone"]).map(\.name) == ["Demo project"])
        _ = session
    }

    // MARK: - Against the recorded session: reads answer, writes are refused

    @Test func whatNeedsMeReadsTheRecordedNeeds() async throws {
        let session = try await session(try #require(ReplayTransport.recording()), as: .connected(.home))
        let all = WhatNeedsMe.list(session: session, project: nil, reach: .connected(outOfReach: false))
        #expect(all.lines.count == 6)
        #expect(all.dialog.hasPrefix("6 things need you. Orchestrator asks: Who should join the Friday walkthrough? Orchestrator asks: Which preview layout should we show? Beacon asks for approval: /usr/bin/true."))
        #expect(all.dialog.hasSuffix("And 3 more in pi²."))
        #expect(all.lines.first?.place.hasPrefix("in Demo project") == true)

        let demo = try project(session)
        let one = WhatNeedsMe.list(session: session, project: demo.row, reach: .connected(outOfReach: false))
        #expect(one.lines.count == 3)
        #expect(one.dialog.hasPrefix("3 things need you in Demo project."))

        // The intent itself, as Shortcuts runs it.
        _ = try await WhatNeedsMeIntent(project: demo.entity).perform()
        _ = try await WhatNeedsMeIntent(project: nil).perform()
    }

    @Test func askSaysTheRecordingRefusedTheMessage() async throws {
        let session = try await session(try #require(ReplayTransport.recording()), as: .connected(.home))
        let demo = try project(session)
        let reply = await AskOrchestrator.ask("Who is on call?", of: demo.row, session: session, courier: IntentEngineCourier(session: session))
        #expect(reply.outcome == .notSent)
        #expect(reply.dialog == "Not sent to Demo project’s orchestrator: The recorded session (PI2_TRANSPORT=replay) does not answer submit.")
        _ = try await AskOrchestratorIntent(message: "Who is on call?", project: demo.entity).perform()
    }

    @Test func stopSaysTheRecordingRefusedEachStop() async throws {
        let session = try await session(try #require(ReplayTransport.recording()), as: .connected(.home))
        let demo = try project(session)
        let runs = StopProject.runs(in: demo.row, session: session)
        #expect(runs.map(\.conversationId) == [17, 23, 29])
        #expect(StopProject.question(runs, in: demo.row, session: session).hasPrefix("Stop 3 runs in Demo project?"))
        let reply = await StopProject.stop(runs, in: demo.row, session: session, courier: IntentEngineCourier(session: session))
        #expect(reply.refused == 3 && reply.stopped == 0)
        #expect(reply.dialog == "Couldn’t stop the runs in Demo project: The recorded session (PI2_TRANSPORT=replay) does not answer abort.")

        var asked: [String] = []
        IntentSessions.prompts = IntentSessions.Prompts(confirm: { asked.append($0) }, foreground: { _ in })
        _ = try await StopProjectIntent(project: demo.entity).perform()
        #expect(asked.count == 1)
        #expect(asked.first?.hasPrefix("Stop 3 runs in Demo project?") == true)
    }

    @Test func aProjectIsAskedForWhenSeveralCouldBeMeant() async throws {
        _ = try await session(try #require(ReplayTransport.recording()), as: .connected(.home))
        await #expect(throws: (any Error).self) { _ = try await StopProjectIntent(project: nil).perform() }
        await #expect(throws: (any Error).self) { _ = try await AskOrchestratorIntent(message: "Hello", project: nil).perform() }
    }

    // MARK: - A Mac that answers

    @Test func askGivesTheOrchestratorsAnswer() async throws {
        let mac = StandInMac(answer: "Dana is on call this week.")
        let session = try await session(mac, as: .connected(.relay))
        let demo = try project(session)
        let reply = await AskOrchestrator.ask("Who is on call?", of: demo.row, session: session, courier: IntentEngineCourier(session: session))
        #expect(reply.outcome == .answered)
        #expect(reply.answer == "Dana is on call this week.")
        #expect(reply.dialog == "Dana is on call this week.")
        #expect(mac.sent.contains { $0.method == "submit" && $0.params["id"] as? Int == 9 && $0.params["mode"] as? String == "queue" })
        // The last one asked is asked again when none is named.
        #expect(IntentRun.lastProject == Self.demo)
        if case .project(let row) = IntentRun.project(nil, in: session, orLast: true) { #expect(row.id == Self.demo) } else { Issue.record("no project") }
    }

    @Test func askSaysTheAnswerWillBeInPiWhenItIsLate() async throws {
        let mac = StandInMac(answer: nil)
        let session = try await session(mac, as: .connected(.home))
        let demo = try project(session)
        AskOrchestrator.answerWait = .milliseconds(300)
        defer { AskOrchestrator.answerWait = .seconds(20) }
        let reply = await AskOrchestrator.ask("Who is on call?", of: demo.row, session: session, courier: IntentEngineCourier(session: session))
        #expect(reply.outcome == .stillWorking)
        #expect(reply.dialog == "Sent to Demo project’s orchestrator. It’s still working on the answer, which will be in pi².")
    }

    @Test func stopSendsAbortForEachRunTopsFirst() async throws {
        let mac = StandInMac(answer: nil)
        let session = try await session(mac, as: .connected(.home))
        let demo = try project(session)
        let reply = await StopProject.stop(StopProject.runs(in: demo.row, session: session), in: demo.row, session: session, courier: IntentEngineCourier(session: session))
        #expect(reply.stopped == 3)
        #expect(reply.dialog == "Stopped 3 runs in Demo project. Each conversation stays as it is and can be continued.")
        #expect(mac.sent.filter { $0.method == "abort" }.compactMap { $0.params["id"] as? Int } == [17, 23, 29])
    }

    // MARK: - The demo mode

    @Test func theDemoAnswersEachIntent() async throws {
        // The demo's transport as `DemoMode.start` makes it, without the shared `DemoMode`, which DemoTests use beside these.
        let transport = try #require(DemoTransport.recorded())
        let session = AppSession()
        session.start(transport, as: .demo)
        defer { transport.close() }
        IntentSessions.register(session)
        IntentSessions.prompts = IntentSessions.Prompts(confirm: { _ in }, foreground: { _ in })
        #expect(try await eventually { !session.engine.projects.isEmpty && session.engine.hasLoadedLibrary })
        #expect(await IntentSessions.reach(session) == .connected(outOfReach: false))
        let row = try #require(IntentProject.all(in: session).first { $0.conversation != nil })

        let ask = await AskOrchestrator.ask("Who is on call?", of: row, session: session, courier: IntentEngineCourier(session: session))
        #expect(ask.outcome == .answered)
        #expect(ask.answer?.hasPrefix("You said: \"Who is on call?\". I am the demo model") == true)

        let needs = WhatNeedsMe.list(session: session, project: nil, reach: .connected(outOfReach: false))
        // The demo has a card of every kind (#684), more than the snippet shows: the rest are counted.
        #expect(needs.lines.count == min(session.engine.needs.count, WhatNeedsMe.shown))
        #expect(needs.lines.count + needs.more == session.engine.needs.count)
        #expect(!needs.lines.isEmpty)

        let runs = StopProject.runs(in: row, session: session)
        let stop = await StopProject.stop(runs, in: row, session: session, courier: IntentEngineCourier(session: session))
        #expect(stop.refused == 0)
        #expect(stop.stopped == runs.count)

        _ = try await AskOrchestratorIntent(message: "Hello", project: IntentProject(row)).perform()
        _ = try await WhatNeedsMeIntent(project: nil).perform()
        _ = try await StopProjectIntent(project: IntentProject(row)).perform()
    }

    // MARK: - Not paired, out of reach, locked

    @Test func notPairedSaysSo() async throws {
        let session = AppSession(connection: .notPaired)
        IntentSessions.register(session)
        #expect(await IntentSessions.reach(session) == .notPaired)
        _ = try await WhatNeedsMeIntent(project: nil).perform()
        #expect(IntentRun.words(for: .notPaired, unreachable: "") == IntentWords.notPaired)
    }

    @Test func outOfReachWithNothingToKeepItSaysNothingWasSent() async throws {
        let session = AppSession(connection: .outOfReach(lastSeen: nil))
        IntentSessions.register(session)
        #expect(await IntentSessions.reach(session) == .unreachable)
        let reply = await IntentEngineCourier(session: session).request("abort", ["id": 17])
        #expect(reply == .unreachable(IntentWords.unreachableNotSent))
        _ = try await AskOrchestratorIntent(message: "Hello", project: IntentProject(id: Self.demo, name: "Demo project")).perform()
    }

    @Test func outOfReachTheMessageAndTheStopWaitInTheMailbox() async throws {
        let lastSeen = Date(timeIntervalSinceNow: -40 * 60)
        let (cache, outbox, folder) = try phonesCache()
        defer { try? folder.remove() }
        let session = try await session(cache, as: .outOfReach(lastSeen: lastSeen))
        #expect(await IntentSessions.reach(session) == .connected(outOfReach: true))
        let demo = try project(session)
        let away = IntentWords.away(lastSeen)
        #expect(away.hasPrefix("Your Mac has been asleep or out of reach since "))

        let ask = await AskOrchestrator.ask("Who is on call?", of: demo.row, session: session, courier: IntentEngineCourier(session: session))
        #expect(ask.outcome == .kept)
        #expect(ask.dialog == "\(away), so your message to Demo project’s orchestrator waits in the mailbox and goes to it when your Mac wakes. The answer will come later, in pi².")

        let stop = await StopProject.stop(StopProject.runs(in: demo.row, session: session), in: demo.row, session: session, courier: IntentEngineCourier(session: session))
        #expect(stop.kept == 3)
        #expect(stop.dialog == "\(away), so the stop for 3 runs waits in the mailbox and reaches it when it wakes.")
        #expect(outbox.items.map(\.method) == ["submit", "abort", "abort", "abort"])

        let needs = WhatNeedsMe.list(session: session, project: demo.row, reach: .connected(outOfReach: true))
        #expect(needs.dialog.hasPrefix("\(away). When it was last heard from, 3 things need you in Demo project."))
        #expect(needs.asOf == "\(away). This is what it last sent.")
    }

    /// **Only the phone's own cache keeps** (#1254, item 126, as item 118 has it for cards, notifications and messages):
    /// a transport that is not `CachedTransport`, the Mac's channel among them, answering `{ "outbox": <id> }` as the
    /// cache does has not kept anything in the Outbox, so the intent does not say it waits there. The connection's state
    /// says out of reach meanwhile, which once made the message kept too.
    @Test func anOutboxAnswerFromAnythingButThePhonesCacheIsNotKept() async throws {
        let notTheCache = StandInOutbox()
        let session = try await session(notTheCache, as: .outOfReach(lastSeen: Date(timeIntervalSinceNow: -40 * 60)))
        #expect(await IntentEngineCourier(session: session).request("abort", ["id": 17]) == .taken)
        #expect(await IntentEngineCourier(session: session).message("Hello", to: 9, steer: false) == .taken)
        #expect(notTheCache.kept.map(\.method) == ["abort", "submit"], "each answered as the cache answers")
    }

    @Test(arguments: [false, true])
    func aSubmitReplyIsNotAttributedToAReplacementTransport(_ onThePhone: Bool) async throws {
        let (cache, outbox, folder) = try phonesCache()
        defer { try? folder.remove() }
        let mac = StandInMac(answer: nil)
        let away = AppSession.Connection.outOfReach(lastSeen: nil)
        let session = if onThePhone {
            try await session(cache, as: away)
        } else {
            try await session(mac, as: .connected(.home))
        }
        session.engine.probe = SwitchAfterSubmit.self
        SwitchAfterSubmit.afterReply = {
            if onThePhone { session.start(mac, as: .connected(.home)) }
            else { session.start(cache, as: away) }
        }
        defer { SwitchAfterSubmit.afterReply = nil }

        let reply = await IntentEngineCourier(session: session).message("Hello", to: 9, steer: false)
        #expect(SwitchAfterSubmit.afterReply == nil, "the transport switched before the courier used the reply")
        #expect(outbox.items.count == (onThePhone ? 1 : 0))
        #expect(mac.sent.filter { $0.method == "submit" }.count == (onThePhone ? 0 : 1))
        #expect(reply == .unreachable("The connection changed, so pi² can’t tell whether your Mac got the message or it was kept on this iPhone. Look at the conversation in pi² before sending it again."))
    }

    /// Change the transport in the same actor turn as the reply, after `call`'s continuation was resumed but before it runs.
    private enum SwitchAfterSubmit: EngineProbe {
        static var afterReply: (() -> Void)?
        private static var request: Int?

        static func now() -> Double { 0 }
        static func sent(_ id: Int, _ method: String) { if method == "submit" { request = id } }
        static func answered(_ id: Int) -> String? { id == request ? "submit" : nil }
        static func event(_ kind: String, bytes: Int, since start: Double) {
            guard kind == "reply submit" else { return }
            let change = afterReply
            afterReply = nil
            request = nil
            change?()
        }
        static func opening(_ id: Int, _ step: String, rest: Bool) {}
        static func note(_ text: String) {}
    }

    /// The phone's cache standing in for an out-of-reach Mac, as `PhoneLink` runs it: the recording's state, kept in a
    /// store as the Mac's lines are, and what is written kept in that store's Outbox.
    private func phonesCache() throws -> (CachedTransport, Outbox, StoreFolder) {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        let store = PhoneStore(folder: folder)
        store.open(key: SymmetricKey(size: .bits256))
        let url = try #require(Bundle.main.url(forResource: "session", withExtension: "jsonl"))
        store.take(lines: try Data(contentsOf: url))
        let outbox = Outbox(store: store)
        return (CachedTransport(store.cache, outbox: outbox), outbox, folder)
    }

    /// The app's own session, as Pi2App.init registers it, on a phone paired with the test Mac (#901): closed, an intent
    /// opens pi² for Face ID first, then sends on the channel; with the Mac out of reach, the session runs the store's last
    /// state and the message waits in the Outbox.
    @Test func onThePairedPhonesOwnSessionAnIntentAsksFaceIDThenSendsOrKeeps() async throws {
        let phone = try await AppStartTests.pairedPhone()
        defer { phone.mac.stop() }
        phone.link.didPair(phone.record)
        #expect(try await eventually(60) { phone.link.steps.contains(.outboxSent) && phone.session.engine.projects.count == 2 })
        let project = try #require(phone.session.engine.projects.first { $0.conversation != nil })
        phone.keyring.session.end(.lockButton)
        #expect(!phone.link.isOpenForIntents, "paired, and no session Face ID opened")
        // The session's end settled: said to the Mac, the client let go (as AppStartTests waits before Face ID again).
        #expect(try await eventually(60) {
            phone.mac.state.withLock { $0.sessionEnds } == 1 && phone.session.engine.status != .connected
                && { if case .outOfReach = phone.session.connection { true } else { false } }()
        })

        IntentSessions.register(phone.session, isOpen: { phone.link.isOpenForIntents }, settling: { phone.link.isSettlingForIntents })
        var asked: [String] = []
        IntentSessions.prompts = IntentSessions.Prompts(confirm: { _ in }, foreground: { why in
            asked.append(why)
            await phone.keyring.session.open()
        })
        IntentRun.lastProject = nil
        let before = phone.mac.state.withLock { $0.requests.filter { $0 == "submit" }.count }
        _ = try await AskOrchestratorIntent(message: "From Siri", project: IntentProject(project)).perform()
        #expect(asked == [IntentWords.unlock], "pi² opened for Face ID before anything was sent")
        #expect(phone.link.carrier == .live)
        #expect(phone.mac.state.withLock { $0.requests.filter { $0 == "submit" }.count } == before + 1, "the message reached the Mac on the channel")

        // The Mac goes out of reach: the session shows the store's last state, and the message waits in the Outbox.
        phone.mac.stop()
        #expect(try await eventually(90) { phone.link.carrier == .cached && phone.session.engine.status == .connected })
        let waiting = phone.link.outbox.items.count
        let reply = await AskOrchestrator.ask("While away", of: project, session: phone.session, courier: IntentEngineCourier(session: phone.session))
        #expect(reply.outcome == .kept)
        #expect(phone.link.outbox.items.count == waiting + 1)
        #expect(phone.link.outbox.items.last?.method == "submit")
    }

    @Test func lockedOpensPiForFaceIDFirst() async throws {
        var open = false
        let session = try await session(try #require(ReplayTransport.recording()), as: .connected(.home), isOpen: { open })
        var asked: [String] = []
        IntentSessions.prompts = IntentSessions.Prompts(confirm: { _ in }, foreground: { asked.append($0); open = true })
        _ = try await WhatNeedsMeIntent(project: nil).perform()
        #expect(asked == [IntentWords.unlock])

        // Unlocked already: nothing is asked.
        _ = try await WhatNeedsMeIntent(project: nil).perform()
        #expect(asked.count == 1)
        _ = session
    }
}

// MARK: - Stand-ins

/// A Mac that answers: the recording's state, then `submit` taken and, when `answer` is given, the orchestrator's
/// answer arriving as the engine sends a conversation's new entries; `abort` taken.
@MainActor
final class StandInMac: EngineTransport {
    struct Sent {
        let method: String
        let params: [String: Any]
    }

    private let replay = ReplayTransport.recording()!
    private let answer: String?
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?
    private(set) var sent: [Sent] = []

    init(answer: String?) {
        self.answer = answer
    }

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        replay.start(handler)
    }

    func send(_ data: Data) {
        guard let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let id = request["id"] as? Int, let method = request["method"] as? String else { return }
        let params = request["params"] as? [String: Any] ?? [:]
        sent.append(Sent(method: method, params: params))
        switch method {
        case "submit":
            var reply = line(["id": id, "result": ["submissionId": 1]])
            if let answer, let conversation = params["id"] as? Int, let text = params["text"] as? String,
               let entries = entries(conversation, { [["id": $0 + 1, "kind": "user", "text": text], ["id": $0 + 2, "kind": "assistant", "text": answer, "stop": "stop"]] }) {
                reply.append(entries)
            }
            Task { @MainActor [weak self] in self?.handler?(.received(reply)) }
        case "abort":
            let reply = line(["id": id, "result": [String: Any]()])
            Task { @MainActor [weak self] in self?.handler?(.received(reply)) }
        default:
            replay.send(data)
        }
    }

    func cancel() {
        handler = nil
        replay.cancel()
    }

    /// The conversation's last recorded event, as an update adding the entries `items` makes after the newest entry
    /// recorded, its run over.
    private func entries(_ conversation: Int, _ items: (_ after: Int) -> [[String: Any]]) -> Data? {
        guard let url = Bundle.main.url(forResource: "session", withExtension: "jsonl"),
              let text = try? String(contentsOf: url, encoding: .utf8) else { return nil }
        var last: [String: Any]?
        var newest = 0
        for raw in text.split(separator: "\n") {
            guard let event = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any],
                  event["event"] as? String == "conversation", event["id"] as? Int == conversation else { continue }
            last = event
            for item in event["items"] as? [[String: Any]] ?? [] { newest = max(newest, item["id"] as? Int ?? 0) }
        }
        guard var event = last, var state = event["state"] as? [String: Any] else { return nil }
        state["busy"] = false
        event["state"] = state
        event["reset"] = false
        event["items"] = items(newest)
        return line(event)
    }

    private func line(_ object: [String: Any]) -> Data {
        var data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
        data.append(0x0A)
        return data
    }
}

/// A transport that answers as the phone's cache does (#692's `CachedTransport`) without being it, as the Mac's channel
/// could: the last state (here the recording's), and every write answered `{ "outbox": <id> }`, kept nowhere but
/// `kept` (#1254, item 126).
@MainActor
final class StandInOutbox: EngineTransport {
    private let replay = ReplayTransport.recording()!
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?
    private(set) var kept: [StandInMac.Sent] = []

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        replay.start(handler)
    }

    func send(_ data: Data) {
        guard let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let id = request["id"] as? Int, let method = request["method"] as? String else { return }
        switch method {
        case "submit", "abort":
            kept.append(StandInMac.Sent(method: method, params: request["params"] as? [String: Any] ?? [:]))
            var reply = (try? JSONSerialization.data(withJSONObject: ["id": id, "result": ["outbox": "item-\(kept.count)"]])) ?? Data()
            reply.append(0x0A)
            Task { @MainActor [weak self] in self?.handler?(.received(reply)) }
        default:
            replay.send(data)
        }
    }

    func cancel() {
        handler = nil
        replay.cancel()
    }
}
