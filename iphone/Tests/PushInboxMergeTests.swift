import CryptoKit
import Foundation
import Testing
@testable import pi2

@MainActor
struct PushInboxMergeTests {
    @MainActor
    private struct Files {
        let root = FileManager.default.temporaryDirectory.appending(path: "push-inbox-merge-\(UUID())", directoryHint: .isDirectory)
        let date = Date(timeIntervalSince1970: 2_000_000)
        let key = SymmetricKey(size: .bits256)
        let pairing = "paired-device"
        var folder: StoreFolder { StoreFolder(root.appending(path: "Store")) }
        var inbox: PushInbox { PushInbox(folder: root.appending(path: "Push")) }

        func store(at date: Date? = nil) -> PhoneStore {
            PhoneStore(folder: folder, now: { date ?? self.date })
        }

        func notice(_ number: Int, at date: Date? = nil) -> PushNotice {
            let bytes = [UInt8(number >> 8), UInt8(number & 255)] + Array(repeating: 0, count: 14)
            return PushNotice(
                id: PushBase64URL.encode(Data(bytes)), at: Int64((date ?? self.date).timeIntervalSince1970 * 1_000),
                kind: .question, title: "A question", subtitle: "A project", body: "Question \(number)?", whole: true,
                need: "need-\(number)", projectId: "p-1", conversationId: number)
        }

        func has(_ notice: PushNotice) -> Bool {
            FileManager.default.fileExists(atPath: inbox.folder.appending(path: "\(notice.id).json").path)
        }

        func cleanUp() {
            try? FileManager.default.removeItem(at: root)
        }
    }

    @Test func openingMergesAndSealsNoticesThenReopeningReadsThemOnce() throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        let notice = files.notice(1)
        let entry = PushInbox.Entry(notice, pairing: files.pairing)
        try files.inbox.keep(notice, pairing: files.pairing)
        #expect(store.notices.isEmpty && files.has(notice))
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices == [entry] && !files.has(notice))
        let sealed = try #require(files.folder.read(PhoneStore.noticesFile))
        #expect((try? PhoneStore.decoder.decode([PushInbox.Entry].self, from: sealed)) == nil)
        store.close()
        #expect(store.notices.isEmpty, "locking forgets the opened notices")

        let reopened = files.store()
        reopened.open(key: files.key, noticePairing: files.pairing)
        #expect(reopened.notices == [entry], "the sealed store alone gives back the notice")
        reopened.close()

        // The store may have saved before an interruption stopped the inbox cleanup.
        try files.inbox.keep(notice, pairing: files.pairing)
        reopened.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(reopened.notices == [entry] && !files.has(notice))
        #expect(files.folder.read(PhoneStore.noticesFile) == sealed, "a duplicate does not rewrite the seal")
    }

    @Test func failedWriteLeavesTheInboxForTheNextOpenToTakeOnce() throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        let notice = files.notice(1)
        let entry = PushInbox.Entry(notice, pairing: files.pairing)
        try files.inbox.keep(notice, pairing: files.pairing)
        // Put a file where the store needs a directory: no write to the store can succeed.
        try Data().write(to: files.folder.url)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.isEmpty)
        #expect(files.has(notice), "a failed store write must leave the source file alone")
        store.close()
        try FileManager.default.removeItem(at: files.folder.url)

        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices == [entry] && !files.has(notice), "the retry takes the notice exactly once")
        store.close()
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices == [entry])
    }

    @Test func onlyTheNewestTwoHundredAreKeptAcrossBatches() throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        for number in 0..<200 {
            let notice = files.notice(number, at: files.date.addingTimeInterval(Double(number - 200)))
            try files.inbox.keep(notice, pairing: files.pairing)
        }
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.count == 200)
        store.close()
        let newest = files.notice(200)
        try files.inbox.keep(newest, pairing: files.pairing)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.map(\.item) == (1...200).map { files.notice($0).id })
        #expect(!files.has(newest))
    }

    @Test func oldNoticesAreNotImportedAndTheSealedFileExpiresWithoutTheKey() throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        let interval: TimeInterval = 7 * 86_400
        let fresh = files.notice(1)
        let old = files.notice(2, at: files.date.addingTimeInterval(-interval - 1))
        try files.inbox.keep(fresh, pairing: files.pairing)
        try files.inbox.keep(old, pairing: files.pairing)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.map(\.item) == [fresh.id], "do not import a notice already past its retention")
        store.close()
        let before = files.store(at: files.date.addingTimeInterval(interval - 1))
        #expect(before.sweep().isEmpty && files.folder.has(PhoneStore.noticesFile))
        let after = files.store(at: files.date.addingTimeInterval(interval + 1))
        #expect(after.sweep() == [.notices], "sweep notices without Face ID")
        #expect(!files.folder.has(PhoneStore.noticesFile))
    }

    @Test func openingWithTheWrongKeyDoesNotLoadNotices() throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        try files.inbox.keep(files.notice(1), pairing: files.pairing)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        try #require(files.folder.has(PhoneStore.noticesFile))
        store.close()
        let otherKey = SymmetricKey(size: .bits256)
        let opened = files.store()
        #expect(opened.open(key: otherKey, noticePairing: files.pairing).unreadable == [.notices])
        #expect(opened.notices.isEmpty && !files.folder.has(PhoneStore.noticesFile))
    }

    @Test func revocationWipesNoticesFromMemoryAndDisk() throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        try files.inbox.keep(files.notice(1), pairing: files.pairing)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        try #require(store.notices.count == 1 && files.folder.has(PhoneStore.noticesFile))
        store.wipe(.revoked)
        #expect(!store.isOpen && store.notices.isEmpty)
        #expect(!files.folder.exists)
    }

    @Test func anotherPairingsNoticeIsLeftAloneUntilTheCurrentPairingIsKnown() throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        let other = files.notice(1)
        let current = files.notice(2)
        try files.inbox.keep(other, pairing: "ended-pairing")
        store.open(key: files.key, pushInbox: files.inbox)
        #expect(store.notices.isEmpty && files.has(other), "with no known pairing, do not touch the inbox")
        store.close()

        // Once the pairing is known, take only its own entries and remove the ended pairing's unshown (#1128).
        try files.inbox.keep(current, pairing: files.pairing)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.map(\.item) == [current.id])
        #expect(!files.has(other))
        store.close()
        files.store().open(key: files.key, noticePairing: "new-pairing")
        #expect(!files.folder.has(PhoneStore.noticesFile), "a previous pairing's sealed notice is not carried over")
    }

    @Test func mergingDoesNotMoveLastSeen() throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        let heard = files.date.addingTimeInterval(-60)
        store.open(key: files.key)
        store.heard(at: heard)
        store.close()
        try files.inbox.keep(files.notice(1), pairing: files.pairing)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        try #require(store.notices.count == 1)
        #expect(store.lastHeard == heard, "a push is not an engine line")
        store.close()
        #expect(files.store().lastHeard == heard)
    }

    @Test func aMergedNoticeDoesNotLetItsButtonAnswerWithoutTheTrustedRecord() async throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        let notice = files.notice(9)
        try files.inbox.keep(notice, pairing: files.pairing)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        try #require(store.notices == [PushInbox.Entry(notice, pairing: files.pairing)])
        store.take(lines: Data(#"{"event":"needs","items":[{"id":"need-9","kind":"question","projectId":"p-1","conversationId":9,"rootConversationId":9,"title":"A question","rootTitle":"A question","agentName":"Forge","blocking":false,"createdAt":0,"question":"Question 9?"}]}"#.utf8))
        defer { store.close() }
        let outbox = Outbox(store: store)
        let session = AppSession()
        session.start(CachedTransport(store.cache, outbox: outbox), as: .outOfReach(lastSeen: store.lastHeard))
        try #require(await Wait.until { session.engine.needs.contains { $0.id == notice.need } })
        let records = PushNoticeMemory()
        let response = PushResponse(
            action: PushCategories.Action.reply.rawValue,
            userInfo: [PushUserInfo.notice: notice.id, PushUserInfo.need: "need-9", PushUserInfo.kind: "question"],
            reply: "A reply")
        func press() async {
            await PushActions.run(
                response, session: session, isOpen: { store.isOpen }, outbox: outbox, mailbox: nil,
                records: records, pairing: { files.pairing }, takeAway: { _ in }, now: files.date)
        }
        await press()
        #expect(outbox.items.isEmpty, "a merged entry is not a trusted notification record")

        // The same button on the same cached card can answer once it has a trusted record.
        try records.keep(PushNoticeRecord(notice, pairing: files.pairing, kept: files.date), as: notice.id)
        await press()
        #expect(outbox.items.count == 1 && outbox.items.first?.parameters["id"] as? String == notice.need)
        #expect(try records.read(notice.id) == nil)
    }
}
