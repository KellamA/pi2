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
          {"at":2000,"device":"dev_a","path":"relay","method":"conversation.export","summary":"Exported","presence":true,"outcome":"refused","why":"Unknown conversation.","count":3,"lastAt":2500},
          {"at":1000,"device":"dev_a","path":"home","method":"pair","summary":"Paired","presence":false,"outcome":"done"},
          {"at":900,"device":"dev_a","path":"relay","method":"github.merge","summary":"Merged #4 (Demo site)","presence":true,"outcome":"done","widens":true}
        ]}
        """#)
        #expect(page.map(\.method) == ["conversation.export", "pair", "github.merge"])
        #expect(page[0].why == "Unknown conversation." && page[0].count == 3 && page[0].lastAt == 2500)
        #expect(page[1].why == nil && page[1].count == nil && !page[1].presence)
        #expect(page[2].widens == true)
        #expect(Set(page.map(\.id)).count == 3)
        #expect(try entries(#"{}"#).isEmpty, "an answer with no entries is an empty page")
    }

    @Test func eachEntryIsSaidAsTheMacSaysIt() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let at = now.timeIntervalSince1970 * 1000 - 60_000
        let refused = PhoneLogEntry(at: at, path: "relay", method: "conversation.export", summary: "Exported", presence: true, outcome: "refused",
                                    why: "Unknown conversation.", count: 3, lastAt: at + 20_000, widens: nil)
        #expect(PhoneLogWords.outcome(refused) == "Refused: Unknown conversation.")
        #expect(PhoneLogWords.what(refused, now: now).hasPrefix("Exported · 3 times, the last at "))
        #expect(PhoneLogWords.detail(refused, now: now).hasSuffix(" · through pi²’s relay · under Face ID"))
        let failed = PhoneLogEntry(at: at, path: "mailbox", method: "submit", summary: "Sent a message", presence: false, outcome: "failed",
                                   why: nil, count: nil, lastAt: nil, widens: nil)
        #expect(PhoneLogWords.outcome(failed) == "Failed", "an entry shown without the Mac's reason says only how it ended")
        #expect(PhoneLogWords.what(failed, now: now) == "Sent a message")
        #expect(PhoneLogWords.detail(failed, now: now).hasSuffix(" · from the relay’s mailbox"))
        let merged = PhoneLogEntry(at: at, path: "home", method: "github.merge", summary: "Merged #4", presence: true, outcome: "done",
                                   why: nil, count: 1, lastAt: nil, widens: true)
        #expect(PhoneLogWords.outcome(merged) == "Done")
        #expect(PhoneLogWords.what(merged, now: now) == "Merged #4", "a count of one is not said")
        #expect(PhoneLogWords.detail(merged, now: now).hasSuffix(" · at home · under Face ID · your Mac told you"))
        #expect(PhoneLogWords.path("direct") == "direct" && PhoneLogWords.path("elsewhere") == nil)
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
        #expect(book.problem == "Open pi² with Face ID.")
        #expect(book.entries.count == 3, "what was read stays shown")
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
        #expect(Set(book.entries.map(\.outcome)) == ["done", "refused", "failed"])
        #expect(book.entries.contains { $0.method == "pair" && $0.summary == "Paired" })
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
            ["at": at, "device": "dev_a", "path": "relay", "method": "submit", "summary": "Sent a message", "presence": true, "outcome": "done"]
        }
        reply(["id": id, "result": ["entries": Array(page)]])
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
