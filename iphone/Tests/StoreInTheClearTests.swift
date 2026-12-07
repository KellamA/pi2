import CryptoKit
import Foundation
import RemoteKit
import Testing
@testable import pi2

/// What the phone's store keeps in the clear (#1231, from the security read of #1187): nothing it was given, but the
/// manifest's reviewed keys, which hold dates and numbers. This file is the owner's (`.github/CODEOWNERS`), as the
/// store's seal (`StoreSeal.swift`) is; `PhoneStore.swift`, which decides which parts go through the seal, is not. So a
/// change there that writes what the store was given in the clear fails here, and this test cannot be loosened or its
/// lists widened without the owner's review.
///
/// It gives the store one marker through every way the store takes content — the Mac's lines (the cache: the state, a
/// conversation, and its older entries sent after it with `conversation.older`), a state from the mailbox (its lines and
/// its number), the Dashboard's watched projects and order, the Outbox (what the person wrote, and the Mac's receipt
/// saying why it was not taken), the notification extension's notices merged in as the store opens, and the relay
/// mailbox's item memory, whose ids it looks for too (#1254, item 28) — then reads everything under the store's folder,
/// while it is open and once it is closed: only the reviewed files may be there, each a plain file directly in it, and
/// no folder, whose name alone could hold what the store was given (#1254). What it cannot see: a way in that it does
/// not call (a new one is added here when it is made), a file written outside the store's folder, and the marker
/// written in a form it does not look for (it looks for UTF-8, UTF-16 and Base64).
@MainActor
struct StoreInTheClearTests {
    /// Letters and digits only, so that no JSON escaping changes it on the way in.
    static let marker = "pi2ClearMarker7Kq9Zx"
    /// The manifest's keys, as reviewed: each holds a date or a number. A new key fails this test until it is added
    /// here, in a pull request the owner reviews.
    static let manifestKeys: Set<String> = ["version", "lastHeard", "outboxChangedAt", "newestNoticeAt", "itemMemoryAt", "shownState"]
    /// The files the store may hold, as reviewed: the manifest, and the parts sealed with the cache key.
    static let storeFiles: Set<String> = ["manifest.json", "cache.sealed", "outbox.sealed", "notices.sealed", "memory.sealed"]

    private let root = FileManager.default.temporaryDirectory.appending(path: "store-in-the-clear-\(UUID())", directoryHint: .isDirectory)
    private let key = SymmetricKey(size: .bits256)
    private let pairing = "paired-device"
    private var folder: StoreFolder { StoreFolder(root.appending(path: "Store")) }
    private var inbox: PushInbox { PushInbox(folder: root.appending(path: "Push")) }

    @Test func nothingTheStoreIsGivenIsKeptInTheClear() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let marker = Self.marker
        let store = PhoneStore(folder: folder)

        // The notification extension's notices, merged in as the store opens.
        let now = Date()
        let notice = PushNotice(
            id: PushBase64URL.encode(Data(repeating: 7, count: 16)), at: Int64(now.timeIntervalSince1970 * 1_000),
            kind: .question, title: "\(marker) title", subtitle: "\(marker) project", body: "\(marker) body?", whole: true,
            need: "need-\(marker)", projectId: "p-\(marker)", conversationId: 9)
        try inbox.keep(notice, pairing: pairing)
        store.open(key: key, noticePairing: pairing, pushInbox: inbox)
        try #require(store.isOpen)

        // The Mac's lines: the state, and a conversation.
        store.take(lines: Self.line(["event": "projects", "projects": [["id": "p-1", "name": "\(marker) project"]]]))
        store.take(lines: Self.line([
            "event": "conversation", "id": 9, "reset": true,
            "items": [["id": 10, "kind": "assistant", "text": "\(marker) entry"]], "state": ["busy": false, "queued": [Any]()],
        ]))
        // Its older entries, sent after it.
        store.take(lines: Self.line([
            "event": "conversation.older", "id": 9, "earlier": 0,
            "items": [["id": 5, "kind": "user", "text": "\(marker) older entry"]],
        ]))
        // A state from the mailbox: its lines, then its number.
        store.take(lines: Self.line([
            "event": "needs",
            "items": [["id": "need-1", "kind": "question", "projectId": "p-1", "conversationId": 9, "title": "\(marker) need", "question": "\(marker) question?"]],
        ]))
        #expect(store.takeState(number: 42))
        // The Outbox: what the person wrote, and the Mac's receipt for one it did not take, with why.
        let outbox = Outbox(store: store)
        try outbox.add("submit", ["id": 9, "text": "\(marker) message"])
        try outbox.add("inbox.answer", ["id": "need-1", "text": "\(marker) answer"])
        let refused = try outbox.add("needs.answer", ["id": "need-2", "answer": ["text": "\(marker) other answer"]])
        outbox.receipt(for: refused.id, taken: false, why: "\(marker) why")
        // The relay mailbox's item memory: the ids of the Mac's items taken and kept.
        let taken = RelayMailItem(from: .mac, id: .random(), item: Data(), presence: false)
        var memory = RelayItemMemory()
        let remembered = memory.remember(taken, at: Int64(now.timeIntervalSince1970 * 1_000))
        #expect(remembered)
        try store.setItemMemory(memory)
        // The Dashboard's watched projects and their order (#1415), kept inside the cache's seal.
        let dashboard = DashboardProjectChoice(chosen: ["p-\(marker)"], order: ["p-\(marker)", "p-1"])
        store.editDashboardProjects(for: pairing, generation: store.dashboardGeneration) { $0 = dashboard }
        store.saveNow()

        // First, before anything reads the files (a store that opens a part it cannot read removes it).
        try expectNothingInTheClear("while the store is open")
        try expectNoFileHolds(taken.id.text)
        // The extension's own file holds the notice in the clear until it is merged, and nothing once it is.
        #expect(((FileManager.default.enumerator(atPath: inbox.folder.path)?.allObjects) ?? []).isEmpty, "the merged notice is left in the extension's file")
        store.close()
        try expectNothingInTheClear("once the store is closed")

        // The marker went in, and comes back out with the key: the store was given it, so finding none on disk proves
        // something.
        let reopened = PhoneStore(folder: folder)
        #expect(reopened.open(key: key, noticePairing: pairing).unreadable.isEmpty)
        defer { reopened.close() }
        #expect(String(decoding: reopened.cache.stateLines, as: UTF8.self).contains("\(marker) project"))
        #expect(String(decoding: reopened.cache.stateLines, as: UTF8.self).contains("\(marker) question?"))
        #expect(String(decoding: reopened.cache.conversationLine(9) ?? Data(), as: UTF8.self).contains("\(marker) entry"))
        #expect(String(decoding: reopened.cache.conversationLine(9) ?? Data(), as: UTF8.self).contains("\(marker) older entry"))
        #expect(reopened.outbox.filter { $0.params.contains(marker) }.count == 3)
        #expect(reopened.outbox.contains { $0.state == .notSent("\(marker) why") })
        #expect(reopened.notices.map(\.title) == ["\(marker) title"])
        #expect(reopened.manifest.shownState == 42)
        #expect(reopened.itemMemory == memory)
        #expect(reopened.dashboardProjects(for: pairing) == dashboard)
    }

    /// No file of the store holds `text` in UTF-8.
    private func expectNoFileHolds(_ text: String) throws {
        for name in try FileManager.default.contentsOfDirectory(atPath: folder.url.path) {
            let data = try Data(contentsOf: folder.url.appending(path: name))
            #expect(data.range(of: Data(text.utf8)) == nil, "\(name) holds an item's id in the clear")
        }
    }

    /// The store holds all its reviewed files, and nothing in the clear (`findings`).
    private func expectNothingInTheClear(_ when: String) throws {
        let names = try FileManager.default.contentsOfDirectory(atPath: folder.url.path)
        #expect(Set(names) == Self.storeFiles, "the store's files \(when)")
        for finding in Self.findings(in: folder.url, key: key) {
            Issue.record("\(finding) (\(when))")
        }
    }

    /// What a store's folder holds that it may not, one line each, none when it holds nothing in the clear: everything
    /// under it, folders and links too, must be a plain file directly in it with a reviewed name (a folder, empty or not,
    /// is refused, its name being one more place to keep what the store was given, #1254); no name and no byte holds the
    /// marker (nor the cache key); and the manifest holds only its reviewed keys, each a number, its version among them.
    static func findings(in url: URL, key: SymmetricKey) -> [String] {
        var findings: [String] = []
        let shapes = Self.forms(of: marker)
        let keyBytes = key.withUnsafeBytes { Data($0) }
        let manager = FileManager.default
        let everything = (manager.enumerator(atPath: url.path)?.allObjects as? [String]) ?? []
        for path in everything {
            if path.contains(marker) { findings.append("\(path)'s name holds the marker") }
            let type = (try? manager.attributesOfItem(atPath: url.appending(path: path).path))?[.type] as? FileAttributeType
            guard type == .typeRegular, !path.contains("/"), storeFiles.contains(path) else {
                findings.append("\(path) is not a file of the store as reviewed (\(type?.rawValue ?? "unknown"))")
                continue
            }
            guard let data = try? Data(contentsOf: url.appending(path: path)) else {
                findings.append("\(path) does not read")
                continue
            }
            if shapes.contains(where: { data.range(of: $0) != nil }) { findings.append("\(path) holds the marker in the clear") }
            if data.range(of: keyBytes) != nil { findings.append("\(path) holds the cache key") }
        }

        guard let data = try? Data(contentsOf: url.appending(path: "manifest.json")),
              let manifest = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return findings + ["no manifest that reads as one"]
        }
        if !Set(manifest.keys).isSubset(of: manifestKeys) {
            findings.append("the manifest's keys \(manifest.keys.sorted()) are not the reviewed ones")
        }
        if manifest["version"] == nil { findings.append("the manifest has no version") }
        for (name, value) in manifest {
            if let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() { continue }
            findings.append("the manifest's \(name) is not a number")
        }
        return findings
    }

    /// What `findings` refuses beside the marker (#1254): a folder in the store, empty, under a reviewed file's name or
    /// one holding what the store was given, and a reviewed file's name inside a folder.
    @Test func aFolderInTheStoreIsFound() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let manager = FileManager.default
        let url = folder.url
        try manager.createDirectory(at: url, withIntermediateDirectories: true)
        try Data(#"{"version":2,"lastHeard":1790000000000}"#.utf8).write(to: url.appending(path: "manifest.json"))
        #expect(Self.findings(in: url, key: key).isEmpty)

        try manager.createDirectory(at: url.appending(path: "cache.sealed"), withIntermediateDirectories: false)
        #expect(Self.findings(in: url, key: key) == ["cache.sealed is not a file of the store as reviewed (NSFileTypeDirectory)"])
        try manager.removeItem(at: url.appending(path: "cache.sealed"))

        try manager.createDirectory(at: url.appending(path: "\(Self.marker) project"), withIntermediateDirectories: false)
        #expect(Self.findings(in: url, key: key).contains("\(Self.marker) project's name holds the marker"))
        try manager.removeItem(at: url.appending(path: "\(Self.marker) project"))

        try manager.createDirectory(at: url.appending(path: "inner"), withIntermediateDirectories: false)
        try Data().write(to: url.appending(path: "inner/outbox.sealed"))
        #expect(Set(Self.findings(in: url, key: key)) == [
            "inner is not a file of the store as reviewed (NSFileTypeDirectory)",
            "inner/outbox.sealed is not a file of the store as reviewed (NSFileTypeRegular)",
        ])
    }

    /// The marker as UTF-8, UTF-16 either way round, and Base64 at each of the three offsets it can start at.
    private static func forms(of marker: String) -> [Data] {
        var forms = [Data(marker.utf8)]
        forms.append(marker.data(using: .utf16LittleEndian)!)
        forms.append(marker.data(using: .utf16BigEndian)!)
        let bytes = Array(marker.utf8)
        for start in 0..<3 {
            // The groups of three bytes wholly inside the marker encode the same whatever is around it, so each of
            // the three ways it can fall on the groups has a run of Base64 of its own.
            let part = bytes.dropFirst(start)
            forms.append(Data(Data(part.prefix(part.count / 3 * 3)).base64EncodedString().utf8))
        }
        return forms
    }

    private static func line(_ object: [String: Any]) -> Data {
        var data = try! JSONSerialization.data(withJSONObject: object)
        data.append(0x0A)
        return data
    }
}
