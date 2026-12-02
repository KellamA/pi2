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

    @Test func theSealedFileIsWrittenBeforeItsDateAndAMissingDateIsWrittenAtTheNextOpen() throws {
        let files = Files()
        defer { files.cleanUp() }
        let store = files.store()
        let first = files.notice(1, at: files.date.addingTimeInterval(-60))
        let second = files.notice(2)
        try files.inbox.keep(first, pairing: files.pairing)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        store.close()
        let firstDate = try #require(StoreManifest.read(files.folder)?.newestNoticeAt)
        let sealed = try #require(files.folder.read(PhoneStore.noticesFile))

        // A folder where the manifest goes: the manifest cannot be written, and the sealed file is written first.
        try FileManager.default.removeItem(at: files.folder.url.appending(path: StoreManifest.file))
        try FileManager.default.createDirectory(at: files.folder.url.appending(path: StoreManifest.file), withIntermediateDirectories: false)
        try files.inbox.keep(second, pairing: files.pairing)
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(files.folder.read(PhoneStore.noticesFile) != sealed, "the sealed file is written before its date")
        #expect(files.has(second), "the inbox keeps what the store could not finish keeping")
        store.close()

        try FileManager.default.removeItem(at: files.folder.url.appending(path: StoreManifest.file))
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.map(\.item) == [first.id, second.id] && !files.has(second))
        let written = try #require(StoreManifest.read(files.folder)?.newestNoticeAt)
        #expect(written > firstDate && abs(written.timeIntervalSince(files.date)) < 0.01, "the next open writes the newest notice's date")
    }

    /// A phone locked or unlocked, for a store whose reader fails as a locked phone's does (the simulator enforces no
    /// file protection, #1240).
    private final class Lock: @unchecked Sendable {
        private let lock = NSLock()
        private var on = false
        var locked: Bool {
            get { lock.withLock { on } }
            set { lock.withLock { on = newValue } }
        }
    }

    @Test func aStoreThatDidNotOpenOrReadItsNoticesTakesNothingFromTheInbox() throws {
        let files = Files()
        defer { files.cleanUp() }
        let phone = Lock()
        let folder = StoreFolder(files.folder.url, reader: { url in
            if phone.locked { throw CocoaError(.fileReadNoPermission, userInfo: [NSUnderlyingErrorKey: POSIXError(.EPERM)]) }
            return try Data(contentsOf: url)
        })
        func launch() -> PhoneStore { PhoneStore(folder: folder, now: { files.date }, protectedDataAvailable: { !phone.locked }) }
        let first = files.notice(1)
        try files.inbox.keep(first, pairing: files.pairing)
        let store = launch()
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        store.close()

        // A launch while locked: the store is unread and does not open, and the notice stays in the extension's file.
        let second = files.notice(2)
        try files.inbox.keep(second, pairing: files.pairing)
        phone.locked = true
        let lockedLaunch = launch()
        lockedLaunch.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(!lockedLaunch.isOpen && files.has(second))

        // Read, then locked again before Face ID: the sealed notices cannot be read, so the inbox is not taken either.
        phone.locked = false
        let read = launch()
        #expect(read.isRead)
        phone.locked = true
        read.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(read.notices.isEmpty && files.has(second))
        read.close()

        // Unlocked: taken once, kept with the first.
        phone.locked = false
        read.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(read.notices.map(\.item) == [first.id, second.id] && !files.has(second))
        read.close()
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

    @Test func aNoticeAppearsWholeAndAHalfWrittenOneIsLeftUntilItIsStale() throws {
        let files = Files()
        defer { files.cleanUp() }
        let notice = files.notice(1)
        try files.inbox.keep(notice, pairing: files.pairing)
        try files.inbox.keep(notice, pairing: "another-pairing")
        let names = try FileManager.default.contentsOfDirectory(atPath: files.inbox.folder.path)
        #expect(names == ["\(notice.id).json"], "written beside, renamed whole, and the first kept")

        // One an extension is writing now is not read, nor removed; one left far longer than an extension runs is.
        let writing = files.inbox.folder.appending(path: ".\(files.notice(2).id).\(UUID())\(PushInbox.writingSuffix)")
        let stale = files.inbox.folder.appending(path: ".\(files.notice(3).id).\(UUID())\(PushInbox.writingSuffix)")
        try Data("{\"pairing\":".utf8).write(to: writing)
        try Data("{\"pairing\":".utf8).write(to: stale)
        let now = Date()
        try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-PushInbox.writingFor - 1)], ofItemAtPath: stale.path)
        #expect(try files.inbox.take(pairing: files.pairing, now: now).map(\.item) == [notice.id])
        #expect(FileManager.default.fileExists(atPath: writing.path))
        #expect(!FileManager.default.fileExists(atPath: stale.path))

        // A notice larger than a notice can be is not kept.
        let large = PushNotice(
            id: files.notice(4).id, at: notice.at, kind: .question, title: String(repeating: "x", count: PushInbox.largestNotice),
            subtitle: nil, body: "", whole: true, need: nil, projectId: nil, conversationId: nil)
        #expect(throws: (any Error).self) { try files.inbox.keep(large, pairing: files.pairing) }
        #expect(!files.has(large))
    }

    @Test func linksFoldersAndLargeFilesInTheInboxAreRemovedUnread() throws {
        let files = Files()
        defer { files.cleanUp() }
        let manager = FileManager.default
        let kept = files.notice(1)
        try files.inbox.keep(kept, pairing: files.pairing)
        func plant() throws -> (link: URL, target: URL, folder: URL, large: URL, pipe: URL) {
            // A link to a notice of the pairing of now, which must not be taken through it.
            let target = files.root.appending(path: "elsewhere.json")
            try JSONEncoder().encode(PushInbox.Entry(files.notice(2), pairing: files.pairing)).write(to: target)
            let link = files.inbox.folder.appending(path: "\(files.notice(2).id).json")
            try manager.createSymbolicLink(at: link, withDestinationURL: target)
            let folder = files.inbox.folder.appending(path: "\(files.notice(3).id).json", directoryHint: .isDirectory)
            try manager.createDirectory(at: folder, withIntermediateDirectories: false)
            let large = files.inbox.folder.appending(path: "\(files.notice(4).id).json")
            try Data(repeating: 0x20, count: PushInbox.largestNotice + 1).write(to: large)
            let pipe = files.inbox.folder.appending(path: "\(files.notice(5).id).json")
            #expect(mkfifo(pipe.path, 0o600) == 0)
            return (link, target, folder, large, pipe)
        }
        func gone(_ url: URL) -> Bool { (try? manager.attributesOfItem(atPath: url.path)) == nil }

        var planted = try plant()
        #expect(try files.inbox.take(pairing: files.pairing).map(\.item) == [kept.id], "nothing is read through a link")
        #expect(gone(planted.link) && gone(planted.folder) && gone(planted.large) && gone(planted.pipe))
        #expect(manager.fileExists(atPath: planted.target.path), "the link goes, not what it named")

        try manager.removeItem(at: planted.target)
        planted = try plant()
        try files.inbox.forgetOthers(than: files.pairing)
        #expect(gone(planted.link) && gone(planted.folder) && gone(planted.large) && gone(planted.pipe))
        #expect(manager.fileExists(atPath: planted.target.path))
    }

    @Test func aPushFolderThatIsALinkIsNotFollowed() throws {
        let files = Files()
        defer { files.cleanUp() }
        let manager = FileManager.default
        // Another folder, with a file of the store's name and a notice of the pairing of now in it.
        let elsewhere = files.root.appending(path: "Elsewhere", directoryHint: .isDirectory)
        try manager.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        let manifest = elsewhere.appending(path: StoreManifest.file)
        try Data(#"{"version":2}"#.utf8).write(to: manifest)
        let planted = files.notice(1)
        let plantedFile = elsewhere.appending(path: "\(planted.id).json")
        try JSONEncoder().encode(PushInbox.Entry(planted, pairing: files.pairing)).write(to: plantedFile)
        func link() throws { try manager.createSymbolicLink(at: files.inbox.folder, withDestinationURL: elsewhere) }
        func isLink() -> Bool {
            (try? manager.attributesOfItem(atPath: files.inbox.folder.path))?[.type] as? FileAttributeType == .typeSymbolicLink
        }
        func untouched() -> Bool {
            (try? manager.contentsOfDirectory(atPath: elsewhere.path).sorted()) == [plantedFile.lastPathComponent, StoreManifest.file].sorted()
        }

        try link()
        #expect(try files.inbox.take(pairing: files.pairing, unlocked: true).isEmpty, "nothing is read through the link")
        #expect(untouched() && !isLink(), "the link goes, and nothing it names")
        let store = files.store()
        try link()
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.isEmpty && untouched() && !isLink())
        store.close()
        try link()
        try files.inbox.forgetOthers(than: nil)
        #expect(untouched() && !isLink())
        try link()
        files.inbox.forget(item: planted.id)
        #expect(untouched() && !isLink())

        // The extension writes into a folder of its own in the link's place, never into what it named.
        try link()
        let kept = files.notice(2)
        try files.inbox.keep(kept, pairing: files.pairing)
        #expect(!isLink() && files.has(kept) && untouched())
    }

    @Test func keepWritesTheWholeNoticeBesideBeforeItsNameAppears() throws {
        let files = Files()
        defer { files.cleanUp() }
        let notice = files.notice(1)
        var seen: [String: Data]?
        try files.inbox.keep(notice, pairing: files.pairing, beforeRename: {
            let folder = files.inbox.folder
            let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
            seen = Dictionary(uniqueKeysWithValues: names.map { ($0, (try? Data(contentsOf: folder.appending(path: $0))) ?? Data()) })
        })
        let before = try #require(seen, "keep writes the notice beside, then renames it")
        #expect(before["\(notice.id).json"] == nil, "no notice under its name before it is whole")
        #expect(before.count == 1 && before.keys.allSatisfy { PushInbox.name($0) == .writing })
        let written = try #require(before.values.first)
        #expect(try JSONDecoder().decode(PushInbox.Entry.self, from: written) == PushInbox.Entry(notice, pairing: files.pairing))
        #expect(try FileManager.default.contentsOfDirectory(atPath: files.inbox.folder.path) == ["\(notice.id).json"])
    }

    @Test func whatTheInboxDoesNotKnowIsRemovedSoItNeverFillsTheTwoHundred() throws {
        let files = Files()
        defer { files.cleanUp() }
        let manager = FileManager.default
        let folder = files.inbox.folder
        let notice = files.notice(1)
        try files.inbox.keep(notice, pairing: files.pairing)
        let now = Date()
        try Data("x".utf8).write(to: folder.appending(path: "other.txt"))
        try Data("x".utf8).write(to: folder.appending(path: "not an item.json"))
        try manager.createDirectory(at: folder.appending(path: "junk/inner"), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: folder.appending(path: "junk/inner/file"))
        // A write dated a century ahead is not one being written now.
        let future = folder.appending(path: ".\(files.notice(2).id).\(UUID())\(PushInbox.writingSuffix)")
        try Data("x".utf8).write(to: future)
        try manager.setAttributes([.modificationDate: now.addingTimeInterval(100 * 365 * 86_400)], ofItemAtPath: future.path)
        // A notice's name that cannot be opened.
        let closed = folder.appending(path: "\(files.notice(3).id).json")
        try JSONEncoder().encode(PushInbox.Entry(files.notice(3), pairing: files.pairing)).write(to: closed)
        try manager.setAttributes([.posixPermissions: 0], ofItemAtPath: closed.path)

        // While the phone may be locked, a notice that cannot be opened is left for later; the rest goes.
        #expect(try files.inbox.take(pairing: files.pairing, now: now).map(\.item) == [notice.id])
        #expect(try manager.contentsOfDirectory(atPath: folder.path) == [closed.lastPathComponent])
        try files.inbox.forgetOthers(than: files.pairing, now: now)
        #expect(try manager.contentsOfDirectory(atPath: folder.path) == [closed.lastPathComponent])
        // Unlocked, in the store's merge, it goes too.
        #expect(try files.inbox.take(pairing: files.pairing, now: now, unlocked: true).isEmpty)
        #expect(try manager.contentsOfDirectory(atPath: folder.path).isEmpty)

        // Two hundred names the inbox does not know keep a real notice out, until pi² next comes to the foreground.
        for number in 0..<PushInbox.limit { try Data().write(to: folder.appending(path: "left-\(number)")) }
        let real = files.notice(4)
        try files.inbox.keep(real, pairing: files.pairing)
        #expect(!files.has(real))
        try files.inbox.forgetOthers(than: files.pairing)
        try files.inbox.keep(real, pairing: files.pairing)
        #expect(files.has(real))
    }

    /// The notice's file is made in the folder `keep` opened (#1254): a folder swapped for a link between the open and the
    /// write is not written through, and the notice is whole in the folder opened.
    @Test func keepWritesInTheFolderItOpenedThoughItIsSwappedForALink() throws {
        let files = Files()
        defer { files.cleanUp() }
        let manager = FileManager.default
        let elsewhere = files.root.appending(path: "Elsewhere", directoryHint: .isDirectory)
        let opened = files.root.appending(path: "Opened", directoryHint: .isDirectory)
        try manager.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        let notice = files.notice(1)
        var swapped = false
        try files.inbox.keep(notice, pairing: files.pairing, beforeWrite: {
            do {
                try manager.moveItem(at: files.inbox.folder, to: opened)
                try manager.createSymbolicLink(at: files.inbox.folder, withDestinationURL: elsewhere)
                swapped = true
            } catch {
                Issue.record(error)
            }
        })
        try #require(swapped)
        #expect(try manager.contentsOfDirectory(atPath: elsewhere.path).isEmpty, "nothing is written through the link")
        #expect(try manager.contentsOfDirectory(atPath: opened.path) == ["\(notice.id).json"])
        let kept = try Data(contentsOf: opened.appending(path: "\(notice.id).json"))
        #expect(try JSONDecoder().decode(PushInbox.Entry.self, from: kept) == PushInbox.Entry(notice, pairing: files.pairing))
    }

    /// A notice's file is of the class `completeUnlessOpen` (B), set with `fcntl` on the file made (#1254). On a phone
    /// `keep` sets it; on the simulator it sets none (`keptClass` is nil), since the simulator's files are the Mac's,
    /// which holds a file of class B closed while the Mac is locked (`EPERM`), so a simulator on a locked Mac could not
    /// read its own inbox. With the write `keep` makes, the simulator is held only to what held on every Mac it ran on:
    /// given the class, the write does not throw, and the file then either opens or is refused with `EPERM`; given none,
    /// it opens. What class a Mac's volume then reports is the Mac's: seen were a file that opened and read back as B (a
    /// Mac unlocked), one refused with `EPERM` (a Mac locked), and, on a GitHub-hosted runner (a virtual machine), one
    /// that opened and did not read back as B. So the class read back is checked on a phone only, which no CI runs.
    @Test func aKeptNoticeIsCompleteUnlessOpen() throws {
        let files = Files()
        defer { files.cleanUp() }
        #expect(PushInbox.protectionClass == 2, "B, as XNU numbers the classes")
        #if targetEnvironment(simulator)
        #expect(PushInbox.keptClass == nil)
        #else
        #expect(PushInbox.keptClass == PushInbox.protectionClass)
        #endif
        let folder = files.root.appending(path: "Classes", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let directory = open(folder.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        try #require(directory >= 0)
        defer { close(directory) }

        try PushInbox.write(Data("{}".utf8), as: "none", in: directory, protection: nil)
        let plain = openat(directory, "none", O_RDONLY | O_CLOEXEC)
        let plainFailure = errno
        #expect(plain >= 0, "given no class, the file opens (errno \(plainFailure))")
        if plain >= 0 {
            #if !targetEnvironment(simulator)
            let plainClass = fcntl(plain, F_GETPROTECTIONCLASS)
            #expect(plainClass != PushInbox.protectionClass, "given no class, not B (read \(plainClass))")
            #endif
            close(plain)
        }

        try PushInbox.write(Data("{}".utf8), as: "b", in: directory, protection: PushInbox.protectionClass)
        let protected = openat(directory, "b", O_RDONLY | O_CLOEXEC)
        let protectedFailure = errno
        if protected >= 0 {
            #if !targetEnvironment(simulator)
            let protectedClass = fcntl(protected, F_GETPROTECTIONCLASS)
            #expect(protectedClass == PushInbox.protectionClass, "opened: of class B (read \(protectedClass))")
            #endif
            close(protected)
        } else {
            #expect(protectedFailure == EPERM, "not opened: only as a protected file is refused (errno \(protectedFailure))")
        }
    }

    /// A folder in the inbox is removed however deep it goes (#1254): past `deepest` levels, what lies deeper is moved up
    /// and removed from there, so it never stays to count toward the 200.
    @Test func aFolderNestedDeeperThanRemoveGoesIsRemovedToo() throws {
        let files = Files()
        defer { files.cleanUp() }
        let manager = FileManager.default
        let folder = files.inbox.folder
        let notice = files.notice(1)
        try files.inbox.keep(notice, pairing: files.pairing)
        for top in ["junk", "\(files.notice(2).id).json"] {
            var deep = folder.appending(path: top, directoryHint: .isDirectory)
            for _ in 0..<(PushInbox.deepest * 3 + 5) { deep = deep.appending(path: "d", directoryHint: .isDirectory) }
            try manager.createDirectory(at: deep, withIntermediateDirectories: true)
            try Data("x".utf8).write(to: deep.appending(path: "file"))
            // One level that may not be listed or entered.
            try manager.setAttributes([.posixPermissions: 0], ofItemAtPath: deep.path)
        }
        #expect(try files.inbox.take(pairing: files.pairing).map(\.item) == [notice.id])
        #expect(try manager.contentsOfDirectory(atPath: folder.path).isEmpty)
    }

    /// A folder whose names cannot be listed is not an empty inbox (#1254): `keep` cannot count its 200, and keeps
    /// nothing. The simulator gives no folder that opens and does not list, so a listing that fails stands in for one,
    /// and `names(in:)` is shown to fail on what is not a folder.
    @Test func aFolderThatDoesNotListKeepsNothing() throws {
        let files = Files()
        defer { files.cleanUp() }
        let manager = FileManager.default
        try manager.createDirectory(at: files.root, withIntermediateDirectories: true)
        let plain = files.root.appending(path: "plain")
        try Data("x".utf8).write(to: plain)
        let descriptor = open(plain.path, O_RDONLY | O_CLOEXEC)
        try #require(descriptor >= 0)
        defer { close(descriptor) }
        #expect(throws: POSIXError.self) { try PushInbox.names(in: descriptor) }

        let notice = files.notice(1)
        #expect(throws: POSIXError.self) {
            try files.inbox.keep(notice, pairing: files.pairing, listing: { _ in throw POSIXError(.EPERM) })
        }
        #expect(try manager.contentsOfDirectory(atPath: files.inbox.folder.path).isEmpty)
        try files.inbox.keep(notice, pairing: files.pairing)
        #expect(files.has(notice))
    }

    /// A notice dated ahead of the phone's clock is dated when the store takes it (#1254): the date beside the notices is
    /// not moved at each open, and they go seven days after.
    @Test func aNoticeDatedAheadIsDatedWhenTakenAndExpires() throws {
        let files = Files()
        defer { files.cleanUp() }
        let ahead = files.notice(1, at: files.date.addingTimeInterval(86_400))
        try files.inbox.keep(ahead, pairing: files.pairing)
        let store = files.store()
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.map(\.at) == [Int64(files.date.timeIntervalSince1970 * 1_000)])
        store.close()
        let taken = try #require(StoreManifest.read(files.folder)?.newestNoticeAt)
        #expect(abs(taken.timeIntervalSince(files.date)) < 0.01)

        for days in [0.5, 1.5, 3] {
            let later = files.store(at: files.date.addingTimeInterval(days * 86_400))
            later.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
            #expect(later.notices.map(\.item) == [ahead.id])
            later.close()
            #expect(StoreManifest.read(files.folder)?.newestNoticeAt == taken, "not moved \(days) days on")
        }
        let after = files.store(at: files.date.addingTimeInterval(PhoneStore.keptWithoutMac + 1))
        #expect(after.sweep() == [.notices])
        #expect(!files.folder.has(PhoneStore.noticesFile))
    }

    /// The merge asks whether the phone is unlocked as it takes (#1244, #1254): read unlocked, with no sealed notices yet,
    /// then locked before Face ID, a notice's file that does not open is left for later; unlocked, one that does not
    /// open but for the data protection is removed. On a phone the lock refuses with `EPERM`, which is never removed;
    /// here no permissions stand in, refused with `EACCES`, so that what the merge was told decides.
    @Test func theMergeLeavesWhatDoesNotOpenWhileThePhoneIsLocked() throws {
        let files = Files()
        defer { files.cleanUp() }
        let phone = Lock()
        let folder = StoreFolder(files.folder.url, reader: { url in
            if phone.locked { throw CocoaError(.fileReadNoPermission, userInfo: [NSUnderlyingErrorKey: POSIXError(.EPERM)]) }
            return try Data(contentsOf: url)
        })
        let store = PhoneStore(folder: folder, now: { files.date }, protectedDataAvailable: { !phone.locked })
        try #require(store.isRead && !folder.has(PhoneStore.noticesFile))
        let notice = files.notice(1)
        try files.inbox.keep(notice, pairing: files.pairing)
        let file = files.inbox.folder.appending(path: "\(notice.id).json")
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path)

        phone.locked = true
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.isEmpty && files.has(notice), "locked after the read: left for later")
        store.close()

        phone.locked = false
        store.open(key: files.key, noticePairing: files.pairing, pushInbox: files.inbox)
        #expect(store.notices.isEmpty && !files.has(notice), "unlocked: removed")
        store.close()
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
