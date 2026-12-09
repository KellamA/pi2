import EngineKit
import Foundation
import PiModels
import Testing
@testable import pi2

/// This iPhone's own log (#1363, Settings › This iPhone › What It Did…): `devices.selfLog` asked a page at a time, with
/// nothing naming a device; the entries read as the engine sends them; the words the screen says, the Mac's in the
/// iPhone's width; and the demo's answer.
@MainActor
struct PhoneLogTests {
    private func entries(_ text: String) throws -> [PhoneLogEntry] {
        try PhoneLogBook.page(try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)))
    }

    private func eventually(_ condition: () -> Bool) async throws -> Bool {
        let end = Date(timeIntervalSinceNow: 30)
        while !condition() {
            if Date() > end { return false }
            try await Task.sleep(for: .milliseconds(20))
        }
        return true
    }

    @Test func entriesAreReadAsTheEngineSendsThem() throws {
        let page = try entries(#"""
        {"entries":[
          {"at":2000,"device":"dev_a","path":"relay","method":"conversation.export","summary":"conversation.export","presence":true,"outcome":"refused","why":"Unknown conversation.","count":3,"lastAt":2500},
          {"at":1000,"device":"dev_a","path":"home","method":"pair","summary":"Paired","presence":false,"outcome":"done"},
          {"at":900,"device":"dev_a","path":"relay","method":"github.merge","summary":"github.merge","presence":true,"outcome":"done","widens":true}
        ]}
        """#)
        #expect(page.map(\.method) == ["conversation.export", "pair", "github.merge"])
        #expect(page[0].why == "Unknown conversation." && page[0].count == 3 && page[0].lastAt == 2500)
        #expect(page[1].why == nil && page[1].count == nil && !page[1].presence)
        #expect(page[2].widens == true)
        #expect(try entries(#"{}"#).isEmpty, "an answer with no entries is an empty page")
    }

    @Test func newRowsReadTheActionAndSeparateLabelsInWireOrder() throws {
        let page = try entries(#"""
        {"entries":[
          {"at":5000,"path":"relay","method":"conversation.export","summary":"conversation.export","presence":true,"outcome":"refused",
           "logFormat":1,"action":"Exported","why":"Unknown conversation."},
          {"at":4000,"path":"relay","method":"submit","summary":"submit","presence":true,"outcome":"done",
           "logFormat":1,"action":"Asked the side chat in project p-6f0c1a","labels":[{"kind":"projectName","value":"**Harbor**"}]},
          {"at":3000,"path":"home","method":"conversation.configure","summary":"conversation.configure","presence":true,"outcome":"done",
           "logFormat":1,"action":"Changed settings for conversation #42","labels":[{"kind":"model","value":"demo/small"},{"kind":"thinking","value":"off"},{"kind":"conversationTitle","value":"Weekly notes"},{"kind":"requestedTitle","value":"New notes"}]},
          {"at":2000,"path":"home","method":"files.preview","summary":"files.preview","presence":true,"outcome":"done",
           "logFormat":1,"action":"Showed a file in conversation #42","labels":[{"kind":"future","value":"Unknown kind"},{"kind":"filePath","value":"[notes](https://example.com)"}]}
        ]}
        """#)
        try #require(page.count == 4)
        #expect(PhoneLogWords.what(page[0]) == "Exported")
        #expect(PhoneLogWords.labels(page[0]).isEmpty)
        #expect(PhoneLogWords.what(page[1]) == "Asked the side chat in project p-6f0c1a")
        #expect(PhoneLogWords.labels(page[1]) == ["Project's own name at the time: **Harbor**"])
        #expect(PhoneLogWords.what(page[2]) == "Changed settings for conversation #42")
        #expect(PhoneLogWords.labels(page[2]) == ["Model sent by the phone: demo/small", "Thinking level sent by the phone: off",
                                                 "Conversation title at the time: Weekly notes", "Title sent by the phone: New notes"])
        #expect(PhoneLogWords.what(page[3]) == "Showed a file in conversation #42")
        #expect(PhoneLogWords.labels(page[3]) == ["File path sent by the phone: [notes](https://example.com)"])
    }

    @Test func onlyMarkedRowsCanUseAnActionOrLabels() throws {
        let page = try entries(#"""
        {"entries":[
          {"at":2000,"path":"home","method":"conversation.archive","summary":"Supplied summary","presence":true,"outcome":"done",
           "action":"Unmarked action","labels":[{"kind":"conversationTitle","value":"Not shown"}]},
          {"at":1000,"path":"home","method":"pair","summary":"Paired","presence":false,"outcome":"done"}
        ]}
        """#)
        #expect(page.map { PhoneLogWords.what($0) } == ["Archived a conversation", "Paired"])
        #expect(page.allSatisfy { PhoneLogWords.labels($0).isEmpty })
    }

    @Test func aStringFormatMarkerDoesNotLoseThePage() throws {
        let page = try entries(#"""
        {"entries":[
          {"at":3000,"path":"home","method":"submit","presence":true,"outcome":"done","logFormat":1,"action":"Sent a message to conversation #42"},
          {"at":2000,"path":"home","method":"conversation.archive","presence":true,"outcome":"done",
           "logFormat":"1","action":"Unrecognised action","labels":[{"kind":"conversationTitle","value":"Not shown"}]},
          {"at":1000,"path":"home","method":"pair","presence":false,"outcome":"done"}
        ]}
        """#)
        #expect(page.map(\.at) == [3000, 2000, 1000])
        #expect(page.map { PhoneLogWords.what($0) } == ["Sent a message to conversation #42", "Archived a conversation", "Paired"])
        #expect(page.allSatisfy { PhoneLogWords.labels($0).isEmpty })
    }

    @Test func unfinishedOutcomesUseOnlyFixedWords() throws {
        let page = try entries(#"""
        {"entries":[
          {"at":9000,"path":"home","method":"agents.save","presence":true,"outcome":"asked"},
          {"at":8000,"path":"home","method":"agents.save","presence":true,"outcome":"asked","why":"Supplied name"},
          {"at":7000,"path":"home","method":"agents.save","presence":true,"outcome":"unknown","why":"Not known: the Mac stopped."},
          {"at":6000,"path":"home","method":"agents.save","presence":true,"outcome":"unknown","why":"Not known: the Mac could not save the outcome."},
          {"at":5000,"path":"home","method":"agents.save","presence":true,"outcome":"unknown"},
          {"at":4000,"path":"home","method":"agents.save","presence":true,"outcome":"unknown","why":"Supplied name"},
          {"at":3000,"path":"home","method":"agents.save","presence":true,"outcome":"unknown","why":" Not known: the Mac stopped."},
          {"at":2000,"path":"home","method":"agents.save","presence":true,"outcome":"future"},
          {"at":1000,"path":"home","method":"agents.save","presence":true,"outcome":"future","why":"Not known: the Mac stopped."}
        ]}
        """#)
        #expect(page.map { PhoneLogWords.outcome($0) } == [
            "Waiting for the Mac to finish.", "Waiting for the Mac to finish.",
            "Not known: the Mac stopped.", "Not known: the Mac could not save the outcome.",
            "Not known.", "Not known.", "Not known.", "Not known.", "Not known.",
        ])
        #expect(page.flatMap {
            [PhoneLogWords.what($0), PhoneLogWords.detail($0), PhoneLogWords.outcome($0)] + PhoneLogWords.labels($0)
        }.allSatisfy { !$0.contains("Supplied name") })
    }

    @Test func eachEntryIsSaidAsTheMacSaysIt() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let at = now.timeIntervalSince1970 * 1000 - 60_000
        let refused = PhoneLogEntry(at: at, path: "relay", method: "conversation.export", presence: true, outcome: "refused",
                                    why: "Unknown conversation.", count: 3, lastAt: at + 20_000, widens: nil, logFormat: nil, action: nil, labels: nil)
        #expect(PhoneLogWords.outcome(refused) == "Refused: Unknown conversation.")
        #expect(PhoneLogWords.what(refused, now: now).hasPrefix("Exported a conversation · 3 times, the last at "))
        #expect(PhoneLogWords.detail(refused, now: now).hasSuffix(" · through pi²’s relay · under Face ID"))
        let failed = PhoneLogEntry(at: at, path: "mailbox", method: "submit", presence: false, outcome: "failed",
                                   why: nil, count: nil, lastAt: nil, widens: nil, logFormat: nil, action: nil, labels: nil)
        #expect(PhoneLogWords.outcome(failed) == "Failed", "an entry shown without the Mac's reason says only how it ended")
        #expect(PhoneLogWords.what(failed, now: now) == "Sent a message")
        #expect(PhoneLogWords.detail(failed, now: now).hasSuffix(" · from the relay’s mailbox"))
        let merged = PhoneLogEntry(at: at, path: "home", method: "github.merge", presence: true, outcome: "done",
                                   why: nil, count: 1, lastAt: nil, widens: true, logFormat: .v1, action: "Merged pull request #4", labels: nil)
        #expect(PhoneLogWords.outcome(merged) == "Done")
        #expect(PhoneLogWords.what(merged, now: now) == "Merged pull request #4", "a count of one is not said")
        #expect(PhoneLogWords.detail(merged, now: now).hasSuffix(" · at home · under Face ID · your Mac told you"))
        #expect(PhoneLogWords.path("direct") == "direct" && PhoneLogWords.path("elsewhere") == nil)
        let unnamed = PhoneLogEntry(at: at, path: "relay", method: "memory.add", presence: true, outcome: "done",
                                    why: nil, count: nil, lastAt: nil, widens: nil, logFormat: nil, action: nil, labels: nil)
        #expect(PhoneLogWords.what(unnamed) == "memory.add")
        let yesterday = PhoneLogWords.when(at - 86_400_000, now: now)
        #expect(yesterday != PhoneLogWords.when(at, now: now), "another day says its day")
        #expect(PhoneLogWords.footer.contains("never another device’s") && PhoneLogWords.footer.contains("adds nothing"))
    }

    /// The first page asks with nothing at all, an older one only `before`, the oldest time read: never a device, which the
    /// engine takes from the session. An empty page says there is nothing older; a refusal is kept to show.
    @Test func theLogIsAskedAPageAtATimeNamingNoDevice() async throws {
        let transport = PhoneLogTransport()
        let session = AppSession()
        session.start(transport, as: .connected(.home))
        #expect(try await eventually { session.engine.status == .connected })
        let book = PhoneLogBook()
        await book.load(session.engine)
        #expect(book.loaded && book.more && book.entries.map(\.at) == [3000, 2000])
        await book.load(session.engine, older: true)
        #expect(book.entries.map(\.at) == [3000, 2000, 1000] && book.more)
        await book.load(session.engine, older: true)
        #expect(book.entries.map(\.at) == [3000, 2000, 1000] && !book.more, "an empty page: nothing older")
        #expect(transport.asked.map(\.method) == ["devices.selfLog", "devices.selfLog", "devices.selfLog"])
        #expect(transport.asked.map { $0.params.keys.sorted() } == [[], ["before"], ["before"]])
        #expect(transport.asked.map { $0.params["before"] as? Double } == [nil, 2000, 1000])
        transport.refusal = "Open pi² with Face ID."
        await book.load(session.engine)
        #expect(book.problem == "Your Mac did not send this iPhone’s log: Open pi² with Face ID.")
        #expect(book.entries.count == 3, "what was read stays shown")
        #expect(book.state(ready: true, outOfReach: false) == .entries, "under the words of the read that failed")
    }

    /// Found in the demo's picture (#1363): the screen opened before its session answered showed the client's "The engine
    /// is not running yet." and "Reading it from your Mac…" together, and read no more. A read that fails shows its words
    /// alone, with Try again; the next read clears them as it starts, and the first page then shows.
    @Test func aFailedReadShowsWhyAloneAndTheNextReadClearsIt() async throws {
        let transport = PhoneLogTransport()
        let session = AppSession()
        session.start(transport, as: .connected(.home))
        #expect(try await eventually { session.engine.status == .connected })
        let book = PhoneLogBook()
        transport.refusal = "Unknown method: devices.selfLog"
        await book.load(session.engine)
        let words = "Your Mac did not send this iPhone’s log: Unknown method: devices.selfLog"
        #expect(book.problem == words)
        #expect(book.state(ready: true, outOfReach: false) == .failed(words), "the refusal, and no Reading… with it")
        transport.refusal = nil
        transport.holding = true
        let again = Task { await book.load(session.engine) }
        #expect(try await eventually { book.loading })
        #expect(book.problem == nil, "the old words go as the next read starts")
        #expect(book.state(ready: true, outOfReach: false) == .reading)
        transport.release()
        await again.value
        #expect(book.problem == nil && book.state(ready: true, outOfReach: false) == .entries)
        #expect(book.entries.map(\.at) == [3000, 2000])
    }

    /// A read the Mac never answered (a client not connected yet, a connection gone) is said as the pull request page
    /// says the Mac cannot be reached, never in the client's own words; before any read, the screen waits, or says so.
    @Test func aReadNeverAnsweredIsSaidAsTheOtherScreensSayIt() async {
        let book = PhoneLogBook()
        #expect(book.state(ready: false, outOfReach: false) == .waiting)
        #expect(book.state(ready: false, outOfReach: true) == .unreachable)
        #expect(book.state(ready: true, outOfReach: false) == .reading)
        // A session never started: its client refuses every call, unanswered.
        await book.load(AppSession().engine)
        #expect(book.problem == PhoneLogWords.unreachable)
        #expect(book.problem?.contains("engine") == false)
        #expect(book.state(ready: false, outOfReach: false) == .failed(PhoneLogWords.unreachable))
        #expect(PhoneLogWords.unreachable == "Your Mac can't be reached: this iPhone’s log shows once it is.")
    }

    /// The demo's answer, as the engine answers a phone: its own entries, newest first, every kind the screen draws, and an
    /// older page empty; a device named is refused.
    @Test func theDemoAnswersItsOwnLog() async throws {
        let transport = try #require(DemoTransport.recorded())
        transport.world.pace = 0.02
        let session = AppSession()
        session.start(transport, as: .demo)
        #expect(try await eventually { session.engine.status == .connected })
        let book = PhoneLogBook()
        await book.load(session.engine)
        #expect(book.problem == nil && book.entries.count > 5)
        #expect(book.entries.map(\.at) == book.entries.map(\.at).sorted(by: >), "newest first")
        #expect(Set(book.entries.map(\.outcome)) == ["done", "refused", "failed", "unknown"])
        let recovered = try #require(book.entries.first { $0.outcome == "unknown" })
        #expect(recovered.widens == true && recovered.logFormat == .v1 && PhoneLogWords.labels(recovered).isEmpty)
        #expect(PhoneLogWords.outcome(recovered) == "Not known: the Mac stopped.")
        #expect(book.entries.contains { $0.method == "pair" && $0.logFormat == nil && PhoneLogWords.what($0) == "Paired" })
        #expect(book.entries.contains { ($0.count ?? 1) > 1 } && book.entries.contains { $0.widens == true })
        await book.load(session.engine, older: true)
        #expect(!book.more)
        await #expect(throws: (any Error).self) { try await session.engine.call("devices.selfLog", ["device": "dev_other"]) }
        #expect(transport.world.unanswered.isEmpty)
    }

    /// The row opens in Settings once a Mac is paired, or in the demo, never before pairing.
    @Test func theLogIsOfferedOnceThereIsAMac() {
        #expect(!SettingsPhoneSection.hasLog(.notPaired))
        #expect(SettingsPhoneSection.hasLog(.demo))
        #expect(SettingsPhoneSection.hasLog(.connecting))
        #expect(SettingsPhoneSection.hasLog(.outOfReach(lastSeen: nil)))
    }
}

/// A stand-in for a Mac that answers `devices.selfLog` from three entries, a page of two at a time by `before`, as the
/// engine pages, and keeps what was asked; or refuses every request with `refusal`.
@MainActor
final class PhoneLogTransport: EngineTransport {
    var refusal: String?
    /// Keeps the answers to `devices.selfLog` until `release`, to look at a read under way.
    var holding = false
    private var held: [[String: Any]] = []
    private(set) var asked: [(method: String, params: [String: Any])] = []
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?
    private let log: [Double] = [3000, 2000, 1000]

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        Task { @MainActor [weak self] in self?.handler?(.ready) }
    }

    func send(_ data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? Int, let method = object["method"] as? String else { return }
        guard method == "devices.selfLog" else {
            reply(["id": id, "result": [String: Any]()])
            return
        }
        let params = object["params"] as? [String: Any] ?? [:]
        asked.append((method, params))
        if let refusal {
            reply(["id": id, "error": refusal])
            return
        }
        let before = params["before"] as? Double ?? .infinity
        let page = log.filter { $0 < before }.prefix(2).map { at -> [String: Any] in
            ["at": at, "device": "dev_a", "path": "relay", "method": "submit", "summary": "submit", "presence": true, "outcome": "done"]
        }
        let answer: [String: Any] = ["id": id, "result": ["entries": Array(page)]]
        if holding { held.append(answer) } else { reply(answer) }
    }

    func release() {
        holding = false
        for answer in held { reply(answer) }
        held = []
    }

    private func reply(_ answer: [String: Any]) {
        var line = (try? JSONSerialization.data(withJSONObject: answer)) ?? Data()
        line.append(0x0A)
        Task { @MainActor [weak self] in self?.handler?(.received(line)) }
    }

    func cancel() {
        handler = nil
    }
}
