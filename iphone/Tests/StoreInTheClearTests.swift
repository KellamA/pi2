import CryptoKit
import Foundation
import Testing
@testable import pi2

/// What the phone's store keeps in the clear (#1231, from the security read of #1187): nothing it was given, but the
/// manifest's reviewed keys, which hold dates and numbers. This file is the owner's (`.github/CODEOWNERS`), as the
/// store's seal (`StoreSeal.swift`) is; `PhoneStore.swift`, which decides which parts go through the seal, is not. So a
/// change there that writes what the store was given in the clear fails here, and this test cannot be loosened or its
/// lists widened without the owner's review.
///
/// It gives the store one marker through every way the store takes content — the Mac's lines (the cache: the state and
/// a conversation), a state from the mailbox (its lines and its number), the Outbox (what the person wrote, and the
/// Mac's receipt saying why it was not taken), and the notification extension's notices merged in as the store opens —
/// then reads every file under the store's folder, while it is open and once it is closed. What it cannot see: a way
/// in that it does not call (a new one is added here when it is made), a file written outside the store's folder, and
/// the marker written in a form it does not look for (it looks for UTF-8, UTF-16 and Base64).
@MainActor
struct StoreInTheClearTests {
    /// Letters and digits only, so that no JSON escaping changes it on the way in.
    static let marker = "pi2ClearMarker7Kq9Zx"
    /// The manifest's keys, as reviewed: each holds a date or a number. A new key fails this test until it is added
    /// here, in a pull request the owner reviews.
    static let manifestKeys: Set<String> = ["version", "lastHeard", "outboxChangedAt", "newestNoticeAt", "shownState"]
    /// The files the store may hold, as reviewed: the manifest, and the parts sealed with the cache key.
    static let storeFiles: Set<String> = ["manifest.json", "cache.sealed", "outbox.sealed", "notices.sealed"]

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
            "items": [["id": 1, "kind": "assistant", "text": "\(marker) entry"]], "state": ["busy": false, "queued": [Any]()],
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
        store.saveNow()

        // First, before anything reads the files (a store that opens a part it cannot read removes it).
        try expectNothingInTheClear("while the store is open")
        // The extension's own file holds the notice in the clear until it is merged, and nothing once it is.
        #expect(Self.files(under: inbox.folder).isEmpty, "the merged notice is left in the extension's file")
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
        #expect(reopened.outbox.filter { $0.params.contains(marker) }.count == 3)
        #expect(reopened.outbox.contains { $0.state == .notSent("\(marker) why") })
        #expect(reopened.notices.map(\.title) == ["\(marker) title"])
        #expect(reopened.manifest.shownState == 42)
    }

    /// Every file under the store's folder: no name and no byte holds the marker (nor the cache key), every file is one
    /// of the reviewed ones, and the manifest holds only its reviewed keys, each a number.
    private func expectNothingInTheClear(_ when: String) throws {
        let found = Self.files(under: folder.url)
        #expect(Set(found.map(\.lastPathComponent)) == Self.storeFiles, "the store's files \(when)")
        let forms = Self.forms(of: Self.marker)
        let keyBytes = key.withUnsafeBytes { Data($0) }
        for file in found {
            let name = file.lastPathComponent
            #expect(Self.storeFiles.contains(name), "\(name) is not a file of the store as reviewed (\(when))")
            #expect(!file.path.contains(Self.marker), "\(name)'s path holds the marker (\(when))")
            let data = try Data(contentsOf: file)
            for form in forms {
                #expect(data.range(of: form) == nil, "\(name) holds the marker in the clear (\(when))")
            }
            #expect(data.range(of: keyBytes) == nil, "\(name) holds the cache key (\(when))")
        }

        let manifest = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: folder.url.appending(path: "manifest.json"))) as? [String: Any])
        #expect(Set(manifest.keys).isSubset(of: Self.manifestKeys), "the manifest's keys \(manifest.keys.sorted()) are not the reviewed ones (\(when))")
        #expect(manifest["version"] != nil)
        for (name, value) in manifest {
            if let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() { continue }
            Issue.record("the manifest's \(name) is not a number (\(when))")
        }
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

    /// Every file under `url`, in folders within it too; a folder itself is listed by what it holds.
    private static func files(under url: URL) -> [URL] {
        guard let walk = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.isDirectoryKey]) else { return [] }
        return walk.compactMap { $0 as? URL }.filter { (try? $0.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) != true }
    }

    private static func line(_ object: [String: Any]) -> Data {
        var data = try! JSONSerialization.data(withJSONObject: object)
        data.append(0x0A)
        return data
    }
}
