import CryptoKit
import Foundation
import OSLog
import RemoteKit
import Testing
import UIKit
@testable import pi2

/// A launch while the phone is locked (#1240): every file of the store is `NSFileProtectionComplete`, so a launch iOS
/// makes in the background then (a background push, an app refresh task, or before the first unlock) finds the
/// manifest there and cannot read it, and must wipe nothing. The simulator does not enforce file protection, so a
/// locked phone is stood in for here: the store's reader fails as a locked phone's does (`Phone.read`), and
/// `isProtectedDataAvailable` says what the phone would. No test here shows a real phone doing it.
@MainActor
struct StoreLockedTests {
    /// The phone as the store sees it: locked or not, and its files' reader.
    final class Phone: @unchecked Sendable {
        private let lock = NSLock()
        private var isLocked = false
        private var blockedFile: String?
        /// Reads that fail before the phone reads files again, as one unlocked just after a read.
        private var failing = 0

        var locked: Bool {
            get { lock.withLock { isLocked } }
            set {
                lock.withLock {
                    isLocked = newValue
                    blockedFile = nil
                }
            }
        }

        /// The lock arrived during the reads, just before this file.
        func lock(whileReading name: String) {
            lock.withLock {
                isLocked = true
                blockedFile = name
            }
        }

        func failNext(_ count: Int) { lock.withLock { failing = count } }

        /// A file's bytes, as iOS gives them: none while the phone is locked, with the error a protected file gives.
        func read(_ url: URL) throws -> Data {
            let refused = lock.withLock {
                if isLocked, blockedFile == nil || blockedFile == url.lastPathComponent { return true }
                guard failing > 0 else { return false }
                failing -= 1
                return true
            }
            if refused {
                throw CocoaError(.fileReadNoPermission, userInfo: [NSFilePathErrorKey: url.path, NSUnderlyingErrorKey: POSIXError(.EPERM)])
            }
            return try Data(contentsOf: url)
        }
    }

    /// What each sweep the unlock started wiped.
    @MainActor
    final class Swept {
        var parts: [Set<StorePart>] = []
    }

    /// The wall clock and the system's uptime, which time moves together and a change of the clock moves apart.
    @MainActor
    final class Clock {
        var date = Date(timeIntervalSince1970: 1_790_000_000)
        var uptime: TimeInterval = 1_000
        func advance(_ seconds: TimeInterval) {
            date = date.addingTimeInterval(seconds)
            uptime += seconds
        }
        /// The clock set forward or back: the uptime does not move.
        func set(by seconds: TimeInterval) { date = date.addingTimeInterval(seconds) }
    }

    let phone = Phone()
    let clock = Clock()
    let key = SymmetricKey(size: .bits256)
    let root = FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory)
    let pairing = "paired-device"

    var folder: StoreFolder {
        let phone = phone
        return StoreFolder(root.appending(path: "Store", directoryHint: .isDirectory), reader: { try phone.read($0) })
    }

    var inbox: PushInbox { PushInbox(folder: root.appending(path: "Push", directoryHint: .isDirectory)) }

    /// The store as a launch makes it, on this phone.
    func launch(retry: Duration = PhoneStore.defaultUnreadableRetry) -> PhoneStore {
        PhoneStore(
            folder: folder, now: { [clock] in clock.date }, protectedDataAvailable: { [phone] in !phone.locked },
            uptime: { [clock] in clock.uptime }, unreadableRetry: retry)
    }

    func line(_ object: [String: Any]) -> Data {
        var data = try! JSONSerialization.data(withJSONObject: object)
        data.append(0x0A)
        return data
    }

    /// Fills the store as an unlocked phone leaves it: the Mac's last state, an Outbox item, a notice the extension
    /// kept, a state shown and an item remembered. Answers each file's bytes.
    func fill() throws -> [String: Data] {
        let store = launch()
        let bytes = [UInt8(1)] + Array(repeating: UInt8(0), count: 15)
        let notice = PushNotice(
            id: PushBase64URL.encode(Data(bytes)), at: Int64(clock.date.timeIntervalSince1970 * 1_000), kind: .question,
            title: "A question", subtitle: "A project", body: "Which branch?", whole: true, need: "need-1", projectId: "p-1",
            conversationId: 9)
        try inbox.keep(notice, pairing: pairing)
        store.open(key: key, noticePairing: pairing, pushInbox: inbox)
        store.take(lines: line(["event": "projects", "projects": [["id": "p-1", "name": "A project"]]]))
        try Outbox(store: store, now: { [clock] in clock.date }).add("submit", ["id": 9, "text": "Written on the train"])
        #expect(store.takeState(number: 7))
        var memory = RelayItemMemory()
        let item = RelayMailItem(from: .mac, id: .random(), item: Data(), presence: false)
        let remembered = memory.remember(item, at: Int64(clock.date.timeIntervalSince1970 * 1_000))
        #expect(remembered)
        try store.setItemMemory(memory)
        store.close()
        let files = try files()
        #expect(Set(files.keys) == [PhoneStore.cacheFile, StoreManifest.file, PhoneStore.noticesFile, PhoneStore.outboxFile, PhoneStore.memoryFile])
        return files
    }

    /// Every file of the store and its bytes, read as an unlocked phone would.
    func files() throws -> [String: Data] {
        var files: [String: Data] = [:]
        for name in folder.names() { files[name] = try Data(contentsOf: folder.url.appending(path: name)) }
        return files
    }

    func cleanUp() {
        try? FileManager.default.removeItem(at: root)
    }

    // MARK: - The store

    @Test func theManifestIsToldApart() throws {
        defer { cleanUp() }
        #expect(StoreManifest.find(folder) == .none)
        try StoreManifest(version: StoreMigrations.current, shownState: 3).write(folder)
        #expect(StoreManifest.find(folder) == .manifest(StoreManifest(version: StoreMigrations.current, shownState: 3)))
        phone.locked = true
        #expect(StoreManifest.find(folder) == .cannotRead, "there, and not readable while locked")
        #expect(folder.load(PhoneStore.cacheFile) == .missing, "what is not there is still told apart while locked")
        phone.locked = false
        try folder.write(Data("not a manifest".utf8), as: StoreManifest.file)
        #expect(StoreManifest.find(folder) == .notAManifest)
    }

    @Test func aLaunchWhileLockedReadsNothingAndWipesNothing() throws {
        defer { cleanUp() }
        let before = try fill()
        clock.advance(86_400)

        phone.locked = true
        let store = launch()
        #expect(!store.isRead)
        #expect(store.lastWipe == nil)
        #expect(store.lastHeard == nil, "not known while locked")
        #expect(store.sweep().isEmpty)
        // Face ID cannot open it either: nothing is then written over what was not read.
        store.open(key: key, noticePairing: pairing, pushInbox: inbox)
        #expect(!store.isOpen)
        #expect(throws: StoreError.self) { try Outbox(store: store).add("abort", ["id": 9]) }
        store.saveNow()
        #expect(try files() == before, "every file as it was, the manifest's shown state among them")

        // Unlocked: the next call reads it, and it is all there.
        phone.locked = false
        #expect(store.sweep().isEmpty)
        #expect(store.isRead && store.lastWipe == nil)
        #expect(store.manifest.shownState == 7)
        #expect(store.lastHeard == clock.date.addingTimeInterval(-86_400))
        #expect(store.open(key: key, noticePairing: pairing).unreadable.isEmpty)
        #expect(store.cache.events.map(\.kind) == ["projects"])
        #expect(store.outbox.map(\.summary) == ["Written on the train"])
        #expect(store.notices.map(\.body) == ["Which branch?"])
        #expect(store.itemMemory.count == 1)
        store.close()
    }

    @Test func onceUnlockedTheSevenDaysStillHold() throws {
        defer { cleanUp() }
        _ = try fill()
        clock.advance(PhoneStore.keptWithoutMac + 60)

        phone.locked = true
        let store = launch()
        #expect(store.sweep().isEmpty, "the dates cannot be read: nothing is taken for seven days old")
        #expect(store.folder.exists)

        phone.locked = false
        #expect(store.sweep() == Set(StorePart.allCases))
        #expect(!store.folder.exists)
        #expect(store.lastWipe == .expired)
    }

    @Test func theUnlockReadsAndSweeps() async throws {
        defer { cleanUp() }
        _ = try fill()
        clock.advance(PhoneStore.keptWithoutMac + 60)
        let center = NotificationCenter()
        let swept = Swept()

        phone.locked = true
        let store = launch()
        store.sweepWhenUnlocked(center: center) { swept.parts.append($0) }
        #expect(store.sweep().isEmpty)

        phone.locked = false
        center.post(name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
        #expect(await Wait.until { !swept.parts.isEmpty })
        #expect(swept.parts == [Set(StorePart.allCases)])
        #expect(store.isRead && !store.folder.exists)
    }

    @Test func whatCannotBeReadWhileUnlockedIsNotAStoreThisBuildReads() throws {
        defer { cleanUp() }
        _ = try fill()

        // A phone unlocked between the read and the look at the lock: read again, and kept.
        phone.failNext(1)
        let unlockedJustThen = launch()
        #expect(unlockedJustThen.isRead && unlockedJustThen.lastWipe == nil)
        #expect(unlockedJustThen.manifest.shownState == 7)

        // A manifest that cannot be read with the phone unlocked, twice: not wiped at once, which a phone that has just
        // locked and still says unlocked would look like (#1246)...
        phone.failNext(2)
        let lagging = launch()
        #expect(!lagging.isRead && lagging.lastWipe == nil)
        #expect(lagging.sweep().isEmpty, "the launch's sweep, at once after")
        // ...and read once it reads: kept.
        clock.advance(5)
        #expect(lagging.sweep().isEmpty)
        #expect(lagging.isRead && lagging.lastWipe == nil && lagging.manifest.shownState == 7)

        // Still unreadable with the phone unlocked a call `unreadableWait` later: a store this build cannot read, wiped.
        phone.failNext(2)
        let broken = launch()
        #expect(!broken.isRead && broken.folder.exists)
        clock.advance(PhoneStore.unreadableWait - 1)
        phone.failNext(2)
        #expect(broken.sweep().isEmpty && broken.folder.exists, "not yet")
        clock.advance(1)
        phone.failNext(2)
        #expect(broken.sweep() == Set(StorePart.allCases), "reported as every part wiped (#1254)")
        #expect(broken.lastWipe == .unreadable)
        #expect(!broken.folder.exists)
    }

    /// A locked phone that does not list the folder's names either (#1246): the store looks new, with no manifest, and
    /// is not taken for one, which would have its parts wiped as dateless at the unlock.
    @Test func noManifestWhileLockedIsNotTakenForANewStore() throws {
        defer { cleanUp() }
        let before = try fill()
        let hidden = root.appending(path: "Hidden", directoryHint: .isDirectory)
        try FileManager.default.moveItem(at: folder.url, to: hidden)

        phone.locked = true
        let store = launch()
        #expect(!store.isRead, "no manifest is not believed while locked")
        #expect(store.sweep().isEmpty)
        #expect(!store.folder.exists, "nothing written either")

        // Unlocked, the folder lists as it is.
        try FileManager.default.moveItem(at: hidden, to: folder.url)
        phone.locked = false
        #expect(store.sweep().isEmpty)
        #expect(store.isRead && store.lastWipe == nil)
        #expect(store.manifest.shownState == 7)
        #expect(try files() == before)

        // A store that is truly new, unlocked: new, as before.
        let fresh = StoreFolder(root.appending(path: "Fresh", directoryHint: .isDirectory))
        let new = PhoneStore(folder: fresh, now: { [clock] in clock.date }, protectedDataAvailable: { true })
        #expect(new.isRead && new.lastWipe == nil)
    }

    /// A folder whose names do not list, with the phone saying it is unlocked (#1254), as one that has just locked might:
    /// no manifest found there is not taken for a new store, whose parts would have no dates and be wiped as expired at
    /// the next sweep. It waits as a manifest that cannot be read does. No permissions on the folder stand in: its names
    /// do not list, and its files neither open nor show.
    @Test func aFolderThatDoesNotListIsNotTakenForANewStore() throws {
        let manager = FileManager.default
        defer {
            try? manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.url.path)
            cleanUp()
        }
        let before = try fill()
        try manager.setAttributes([.posixPermissions: 0], ofItemAtPath: folder.url.path)
        try #require(folder.listing() == nil)

        let store = launch()
        #expect(!store.isRead && store.lastWipe == nil, "not believed empty")
        #expect(store.sweep().isEmpty)

        try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.url.path)
        #expect(store.sweep().isEmpty)
        #expect(store.isRead && store.lastWipe == nil)
        #expect(store.manifest.shownState == 7)
        #expect(try files() == before)

        // No folder at all lists as empty: a new store.
        let none = StoreFolder(root.appending(path: "None", directoryHint: .isDirectory))
        #expect(none.listing() == [])
    }

    /// A store the read wipes as one this build cannot read is reported by the next sweep as every part wiped, so the
    /// widgets' file of the same pairing goes with it, as `Pi2App.init` hands the launch's sweep to `PhoneSurfaces`
    /// (#1254).
    @Test func aStoreWipedAsUnreadableTakesTheWidgetsWithIt() throws {
        defer { cleanUp() }
        _ = try fill()
        // Written by a newer build, after the app was put back to this one.
        try StoreManifest(version: StoreMigrations.current + 1).write(folder)
        let widgets = try AppCallsTests.Widgets()
        try widgets.file.write(WidgetsSnapshot(
            needs: [], activity: [], projects: [], agents: [], usage: nil, limits: nil, heardAt: Date(), macName: "Test Mac"))
        let surfaces = PhoneSurfaces(session: AppSession(), widgets: widgets.publisher, paired: { true }, lastHeard: { nil })

        let store = launch()
        #expect(store.lastWipe == .unreadable && !store.folder.exists)
        let swept = store.sweep()
        #expect(swept == Set(StorePart.allCases))
        surfaces.swept(swept)
        #expect(widgets.file.read() == nil)
        #expect(store.sweep().isEmpty, "reported once")
    }

    /// A store wiped as unreadable inside `open(key:)` (Face ID given more than a minute after a launch that found it
    /// unreadable, no sweep between) is reported as it happens (#1254): the widgets' file and the share sheet's drafts
    /// of before the wipe go then, and what is made after it (the Mac's state written to the widgets, a new draft) is not
    /// cleared by a later sweep.
    @Test func aWipeInOpenIsReportedAsItHappensAndNeverAgain() async throws {
        defer { cleanUp() }
        _ = try fill()
        let widgets = try AppCallsTests.Widgets()
        let snapshot = WidgetsSnapshot(
            needs: [], activity: [], projects: [], agents: [], usage: nil, limits: nil, heardAt: Date(), macName: "Test Mac")
        try widgets.file.write(snapshot)
        let drop = ShareDrop(folder: try AppCallsTests.folder("share"))
        defer { drop.wipe() }
        let destination = AppCallsTests.orchestrator
        let before = ShareDraft(writtenAt: Date(), destination: destination, text: "Shared before", attachments: [])
        try drop.add(before)
        let surfaces = PhoneSurfaces(
            session: AppSession(), widgets: widgets.publisher, share: drop, paired: { true }, lastHeard: { nil },
            shareWay: { .none }, keep: { _ in })

        // The launch, as `Pi2App.init` makes it: the store unreadable with the phone unlocked, not wiped yet (two reads
        // for the store's own read, two for the sweep's).
        phone.failNext(4)
        let store = launch()
        surfaces.swept(store.sweep())
        store.sweepWhenUnlocked(center: NotificationCenter()) { [surfaces] in surfaces.swept($0) }
        #expect(!store.isRead && widgets.file.read() != nil)

        // Face ID a minute later: the read in `open` wipes it, and the wipe is reported then.
        clock.advance(PhoneStore.unreadableWait + 1)
        phone.failNext(2)
        store.open(key: key, noticePairing: pairing)
        #expect(store.lastWipe == .unreadable && store.isOpen)
        #expect(widgets.file.read() == nil, "the widgets' file of before the wipe goes at the wipe")
        #expect(drop.all().isEmpty, "and so do the drafts of before it")

        // The session goes on: the Mac's state comes and is kept, the widgets are written, something is shared.
        store.take(lines: line(["event": "projects", "projects": [["id": "p-1", "name": "A project"]]]))
        store.saveNow()
        try widgets.file.write(snapshot)
        let after = ShareDraft(writtenAt: Date(), destination: destination, text: "Shared after", attachments: [])
        try drop.add(after)

        // The next return to the foreground: nothing more is reported, and nothing made after the wipe goes.
        clock.advance(600)
        let swept = store.sweep()
        #expect(swept.isEmpty)
        surfaces.swept(swept)
        #expect(widgets.file.read() != nil)
        #expect(drop.all().map(\.id) == [after.id])
        #expect(store.folder.has(PhoneStore.cacheFile))
        store.close()
    }

    /// A store read while the phone was unlocked, which has locked since, is not opened (#1254, item 32): its parts are
    /// there and do not read, and taken for empty they would be written over, the Outbox with only what is added next.
    @Test(arguments: [false, true]) func aStoreReadThenLockedIsNotOpened(onlyMemoryUnreadable: Bool) throws {
        defer { cleanUp() }
        let before = try fill()
        let store = launch()
        #expect(store.isRead)

        if onlyMemoryUnreadable { phone.lock(whileReading: PhoneStore.memoryFile) } else { phone.locked = true }
        #expect(store.open(key: key, noticePairing: pairing, pushInbox: inbox).unreadable.isEmpty)
        #expect(!store.isOpen, "its parts do not read: not opened")
        #expect(store.lastWipe == nil)
        #expect(throws: StoreError.self) { try Outbox(store: store, now: { [clock] in clock.date }).add("abort", ["id": 9]) }
        store.take(lines: line(["event": "projects", "projects": [["id": "p-2", "name": "Another"]]]))
        store.saveNow()
        #expect(try files() == before, "nothing written over what did not read")

        // The next session, unlocked: all of it there.
        phone.locked = false
        #expect(store.open(key: key, noticePairing: pairing, pushInbox: inbox).unreadable.isEmpty)
        #expect(store.isOpen)
        #expect(store.cache.events.map(\.kind) == ["projects"])
        #expect(store.outbox.map(\.summary) == ["Written on the train"])
        #expect(store.notices.map(\.body) == ["Which branch?"])
        #expect(store.itemMemory.count == 1)
        store.close()

        // A store read new, then locked, still opens: it has no part to write over.
        let phone = phone
        let empty = PhoneStore(
            folder: StoreFolder(root.appending(path: "Empty", directoryHint: .isDirectory), reader: { try phone.read($0) }),
            now: { [clock] in clock.date }, protectedDataAvailable: { !phone.locked })
        #expect(empty.isRead)
        phone.locked = true
        empty.open(key: key)
        #expect(empty.isOpen)
        empty.close()
    }

    /// Parts `open(key:)` wipes as sealed with another key (Face ID enrolled again) are reported as they are wiped
    /// (#1254, item 33), so the widgets' file of what the cache held goes with them, as a read's wipe takes it.
    @Test func partsSealedWithAnotherKeyAreReportedAsTheyAreWiped() throws {
        defer { cleanUp() }
        _ = try fill()
        let widgets = try AppCallsTests.Widgets()
        try widgets.file.write(WidgetsSnapshot(
            needs: [], activity: [], projects: [], agents: [], usage: nil, limits: nil, heardAt: Date(), macName: "Test Mac"))
        let surfaces = PhoneSurfaces(session: AppSession(), widgets: widgets.publisher, paired: { true }, lastHeard: { nil })
        let swept = Swept()

        let store = launch()
        surfaces.swept(store.sweep())
        store.sweepWhenUnlocked(center: NotificationCenter()) { [surfaces] parts in
            swept.parts.append(parts)
            surfaces.swept(parts)
        }
        #expect(widgets.file.read() != nil)

        #expect(store.open(key: SymmetricKey(size: .bits256), noticePairing: pairing).unreadable == Set(StorePart.allCases))
        #expect(swept.parts == [Set(StorePart.allCases)])
        #expect(widgets.file.read() == nil, "the widgets' file goes with the cache")
        #expect(store.sweep().isEmpty, "and nothing is reported again")
        store.close()
    }

    /// A store that cannot be read with the phone unlocked says so (#1254, item 36): `cannotReadUnlocked`, for a screen
    /// to say why the Outbox keeps nothing, while the store waits its unbroken minute; not while the phone is locked, nor
    /// once it reads or is wiped.
    @Test func aStoreUnreadableWhileUnlockedSaysSo() throws {
        defer { cleanUp() }
        _ = try fill()

        phone.locked = true
        let locked = launch()
        #expect(!locked.isRead && !locked.cannotReadUnlocked, "locked is not unreadable")

        phone.locked = false
        phone.failNext(2)
        let store = launch()
        #expect(store.cannotReadUnlocked)
        phone.failNext(2)
        store.open(key: key)
        #expect(!store.isOpen && store.cannotReadUnlocked)

        // Seen locked: no longer said, until a read unlocked finds it unreadable again.
        phone.locked = true
        #expect(store.sweep().isEmpty)
        #expect(!store.cannotReadUnlocked)
        phone.locked = false
        phone.failNext(2)
        #expect(store.sweep().isEmpty)
        #expect(store.cannotReadUnlocked)

        // Read: no longer said.
        #expect(store.sweep().isEmpty)
        #expect(store.isRead && !store.cannotReadUnlocked)

        // Wiped after its minute: no longer said either.
        phone.failNext(2)
        let broken = launch()
        #expect(broken.cannotReadUnlocked)
        clock.advance(PhoneStore.unreadableWait)
        phone.failNext(2)
        #expect(broken.sweep() == Set(StorePart.allCases))
        #expect(!broken.cannotReadUnlocked && broken.lastWipe == .unreadable)
    }

    /// The Outbox's words while it keeps nothing (#1254, item 53): with the store there and unreadable with the phone
    /// unlocked, why, and what pi² does about it; locked, or read and not opened yet, to open pi² with Face ID, as before.
    @Test func theOutboxSaysWhyItKeepsNothing() throws {
        defer { cleanUp() }
        _ = try fill()
        let faceIDFirst = StoreError("Open pi² with Face ID first.")

        phone.locked = true
        let locked = launch()
        #expect(!locked.isOpen && !locked.cannotReadUnlocked)
        #expect(throws: faceIDFirst) { try Outbox(store: locked).add("abort", ["id": 9]) }

        phone.locked = false
        phone.failNext(2)
        let store = launch()
        #expect(!store.isOpen && store.cannotReadUnlocked)
        #expect(throws: StoreError(Outbox.storeUnreadable)) { try Outbox(store: store).add("abort", ["id": 9]) }
        #expect(Outbox.storeUnreadable.hasPrefix("pi² can't read what it keeps on this iPhone right now"))

        // Read, and not opened yet: as before.
        #expect(store.sweep().isEmpty)
        #expect(store.isRead && !store.isOpen)
        #expect(throws: faceIDFirst) { try Outbox(store: store).add("abort", ["id": 9]) }

        store.open(key: key)
        try Outbox(store: store).add("abort", ["id": 9])
        #expect(store.outbox.count == 2, "open: kept, beside what the store held")
        store.close()
    }

    /// The Outbox's screen, with no Outbox to show, says why as the Outbox's refusal does (#1254, item 102): that the store
    /// cannot be read now while it is there and cannot be read with the phone unlocked, and otherwise that the Outbox
    /// opens with Face ID.
    @Test func theOutboxScreenSaysWhyItCannotOpen() throws {
        defer { cleanUp() }
        _ = try fill()
        let faceID = "The Outbox opens with Face ID"
        #expect(OutboxView.closed(nil).title == faceID, "no store at all, as in the demo")

        phone.locked = true
        #expect(OutboxView.closed(launch()).title == faceID, "locked")

        phone.locked = false
        phone.failNext(2)
        let store = launch()
        #expect(store.cannotReadUnlocked)
        let words = OutboxView.closed(store)
        #expect(words.title == "The Outbox can't be read right now")
        // The same claims as the refusal's, past its first sentence.
        #expect(words.detail.hasPrefix("pi² can't read what it keeps on this iPhone right now."))
        #expect(Outbox.storeUnreadable.hasSuffix(String(words.detail.drop { $0 != "." }.dropFirst(2))))
        #expect(words.detail.hasSuffix("If the store still can't be read after a minute with pi² open and your iPhone unlocked, pi² clears it."))

        // Read, and not opened yet: as before.
        #expect(store.sweep().isEmpty)
        #expect(OutboxView.closed(store).title == faceID)
    }

    /// A part that is there and does not read while the phone says it is unlocked is still taken as empty by
    /// `open(key:)`, and the log names it, by its name alone (#1254, item 58).
    @Test func aPartThatDoesNotReadUnlockedIsLoggedAsItIsOpened() throws {
        defer { cleanUp() }
        _ = try fill()
        let store = launch()
        #expect(store.isRead)
        let since = Date()

        // The cache is the first part `open(key:)` reads.
        phone.failNext(1)
        store.open(key: key)
        #expect(store.isOpen && store.cache.isEmpty && store.outbox.count == 1)
        store.close()

        let logs = try OSLogStore(scope: .currentProcessIdentifier)
        let lines = try logs.getEntries(
            at: logs.position(date: since),
            matching: NSPredicate(format: "subsystem == %@ AND category == %@", "dev.pi2.ios", "store")
        ).compactMap { ($0 as? OSLogEntryLog)?.composedMessage }
        #expect(lines.contains("Parts of the store are there and could not be read with the phone unlocked, and are taken as empty: cache"))
    }

    /// The minute a store must stay unreadable before it is wiped is one unbroken spell unlocked, on a clock that does
    /// not jump (#1254): a sighting just after one lock and another just after a lock an hour later wipe nothing, nor
    /// does a clock set forward; a whole minute unlocked and unreadable does.
    @Test func theMinuteUnreadableIsOneSpellUnlockedOnAClockThatDoesNotJump() async throws {
        defer { cleanUp() }
        _ = try fill()

        // A sighting, then the phone seen locked by a read: forgotten.
        phone.failNext(2)
        let store = launch()
        #expect(!store.isRead)
        phone.locked = true
        clock.advance(3_600)
        #expect(store.sweep().isEmpty)
        phone.locked = false
        phone.failNext(2)
        #expect(store.sweep().isEmpty)
        #expect(!store.isRead && store.lastWipe == nil, "a single sighting after the lock")

        // A lock no read saw, said by iOS: forgotten too. So is one at an unlock.
        let center = NotificationCenter()
        store.sweepWhenUnlocked(center: center) { _ in }
        await Self.deliver(UIApplication.protectedDataWillBecomeUnavailableNotification, on: center)
        clock.advance(3_600)
        phone.failNext(2)
        #expect(store.sweep().isEmpty)
        #expect(store.lastWipe == nil)
        clock.advance(3_600)
        phone.failNext(2)
        await Self.deliver(UIApplication.protectedDataDidBecomeAvailableNotification, on: center)
        phone.failNext(2)
        #expect(store.sweep().isEmpty)
        #expect(store.lastWipe == nil, "the unlock began the spell again")

        // The clock set an hour forward: the uptime has not moved.
        clock.set(by: 3_600)
        phone.failNext(2)
        #expect(store.sweep().isEmpty)
        #expect(store.lastWipe == nil && store.folder.exists)

        // A read that succeeds forgets it as well.
        #expect(store.sweep().isEmpty)
        #expect(store.isRead && store.lastWipe == nil)

        // A whole minute unlocked and unreadable: wiped.
        phone.failNext(2)
        let broken = launch()
        clock.advance(30)
        phone.failNext(2)
        #expect(broken.sweep().isEmpty && broken.lastWipe == nil)
        clock.advance(PhoneStore.unreadableWait - 30)
        phone.failNext(2)
        #expect(broken.sweep() == Set(StorePart.allCases))
        #expect(broken.lastWipe == .unreadable && !broken.folder.exists)
    }

    @Test func theUnreadableMinuteUsesDarwinsRawContinuousClock() {
        // Check the actual clock selector, not a timing comparison between clocks that may agree on a simulator.
        // Darwin backs this selector with mach_continuous_time(), which includes time asleep.
        let seconds = PhoneStore.timeSinceBoot { clockID in
            #expect(clockID == CLOCK_MONOTONIC_RAW)
            return 61_500_000_000
        }
        #expect(seconds == 61.5)
    }

    // MARK: - Sightings far apart (#1254, item 54)

    /// Sightings of a store unreadable with the phone unlocked that come within `unreadableGap` of each other are one
    /// spell: the store is wiped once the first is a minute old, however few the sightings between.
    @Test func sightingsCloseTogetherStillWipeAfterTheMinute() throws {
        defer { cleanUp() }
        _ = try fill()
        phone.failNext(2)
        let store = launch()
        #expect(store.cannotReadUnlocked)
        // The next sighting as late as it may come and still be the same spell: past the minute, so wiped.
        clock.advance(PhoneStore.unreadableGap)
        phone.failNext(2)
        #expect(store.sweep() == Set(StorePart.allCases))
        #expect(store.lastWipe == .unreadable && !store.folder.exists)
    }

    /// A sighting more than `unreadableGap` after the last starts the minute again: a process suspended after one
    /// sighting and woken much later, in the lag after a later lock, does not wipe a store it could not see unlocked all
    /// that time.
    @Test func sightingsFarApartStartTheMinuteAgain() throws {
        defer { cleanUp() }
        _ = try fill()
        phone.failNext(2)
        let store = launch()
        #expect(store.cannotReadUnlocked)
        // Suspended, a night asleep and a lock and an unlock it was not told of, then woken in a lag after a lock.
        clock.advance(PhoneStore.unreadableGap + 1)
        phone.failNext(2)
        #expect(store.sweep().isEmpty)
        #expect(store.lastWipe == nil && store.folder.exists && store.cannotReadUnlocked)
        // The lag over, the phone locked: forgotten, and the store as it was.
        phone.locked = true
        #expect(store.sweep().isEmpty && !store.cannotReadUnlocked)
        phone.locked = false
        #expect(store.sweep().isEmpty)
        #expect(store.isRead && store.lastWipe == nil && store.manifest.shownState == 7)

        // Started again, it is a minute from the later sighting.
        phone.failNext(2)
        let broken = launch()
        clock.advance(PhoneStore.unreadableGap + 1)
        phone.failNext(2)
        #expect(broken.sweep().isEmpty)
        clock.advance(PhoneStore.unreadableWait - 1)
        phone.failNext(2)
        #expect(broken.sweep().isEmpty && broken.lastWipe == nil)
        clock.advance(1)
        phone.failNext(2)
        #expect(broken.sweep() == Set(StorePart.allCases))
        #expect(broken.lastWipe == .unreadable)
    }

    /// A store that truly cannot be read, seen steadily, is wiped a minute after it was first seen: sightings that come
    /// steadily never start the minute again, since the gap is measured from the last sighting, not the first; nor does
    /// one far gap once the sightings come steadily again.
    @Test func aStoreSeenSteadilyIsWipedWhateverCameBefore() throws {
        defer { cleanUp() }
        _ = try fill()
        phone.failNext(2)
        let store = launch()
        // Far apart, twice: started again each time.
        for _ in 0..<2 {
            clock.advance(PhoneStore.unreadableGap * 3)
            phone.failNext(2)
            #expect(store.sweep().isEmpty && store.lastWipe == nil)
        }
        // Then a sighting every 20 seconds, as the store's own reads come while the app runs: wiped at the minute.
        for second in stride(from: 20, through: Int(PhoneStore.unreadableWait), by: 20) {
            clock.advance(20)
            phone.failNext(2)
            let wiped = store.sweep()
            if TimeInterval(second) < PhoneStore.unreadableWait {
                #expect(wiped.isEmpty && store.lastWipe == nil, "\(second) s")
            } else {
                #expect(wiped == Set(StorePart.allCases), "\(second) s")
            }
        }
        #expect(store.lastWipe == .unreadable && !store.folder.exists)

        // Seen a little under the gap apart for good: the second sighting past the minute wipes.
        _ = try fill()
        phone.failNext(2)
        let slow = launch()
        clock.advance(PhoneStore.unreadableGap - 1)
        phone.failNext(2)
        #expect(slow.sweep() == Set(StorePart.allCases))
    }

    /// While the app runs, the store reads itself again after a sighting (`unreadableRetry`), with no return to the
    /// foreground or unlock to call it: a store that truly cannot be read is wiped once its minute is up, and the wipe is
    /// reported as a read's is. Once the phone is seen locked, it stops.
    @Test func whileTheAppRunsTheStoreReadsItselfAgain() async throws {
        defer { cleanUp() }
        _ = try fill()
        let swept = Swept()
        let center = NotificationCenter()

        // Seen locked after a sighting: no read of its own, so nothing comes of the minute passing.
        phone.failNext(2)
        let locked = launch(retry: .milliseconds(50))
        locked.sweepWhenUnlocked(center: center) { swept.parts.append($0) }
        phone.locked = true
        #expect(locked.sweep().isEmpty)
        phone.locked = false
        phone.failNext(1_000)
        clock.advance(PhoneStore.unreadableWait)
        try await Task.sleep(for: .milliseconds(500))
        #expect(locked.lastWipe == nil && swept.parts.isEmpty)

        // Unlocked and unreadable: read again every 50 ms here, a minute of uptime passing meanwhile.
        phone.failNext(1_000)
        let store = launch(retry: .milliseconds(50))
        store.sweepWhenUnlocked(center: NotificationCenter()) { swept.parts.append($0) }
        #expect(store.cannotReadUnlocked)
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.lastWipe == nil, "not before its minute")
        clock.advance(PhoneStore.unreadableWait)
        #expect(await Wait.until { store.lastWipe == .unreadable })
        #expect(swept.parts == [Set(StorePart.allCases)])
        #expect(!store.folder.exists)
        phone.failNext(0)
    }

    /// Posts `name` on `center` and waits until the observers on the main queue have had it: a second notice posted
    /// after it is had after it.
    static func deliver(_ name: Notification.Name, on center: NotificationCenter) async {
        final class Had: @unchecked Sendable {
            private let lock = NSLock()
            private var had = false
            var value: Bool {
                get { lock.withLock { had } }
                set { lock.withLock { had = newValue } }
            }
        }
        let had = Had()
        let marker = Notification.Name("pi2.test.delivered")
        let observer = center.addObserver(forName: marker, object: nil, queue: .main) { _ in had.value = true }
        defer { center.removeObserver(observer) }
        center.post(name: name, object: nil)
        center.post(name: marker, object: nil)
        #expect(await Wait.until { had.value })
    }

    /// What `Pi2App.init` has done at each unlock since #1240 (`store.sweepWhenUnlocked { surfaces.swept($0) }`), made
    /// here as it makes it: a store a locked launch could not read, past its seven days, is wiped at the unlock, and the
    /// widgets' file with it. `Pi2App.init` itself is run by no test: it makes the app's own Keychain, store and
    /// surfaces, which the test host's own launch has made already.
    @Test func theUnlockSweepsTheWidgetsWithTheStore() async throws {
        defer { cleanUp() }
        _ = try fill()
        clock.advance(PhoneStore.keptWithoutMac + 60)
        let center = NotificationCenter()
        let widgets = try AppCallsTests.Widgets()
        try widgets.file.write(WidgetsSnapshot(
            needs: [], activity: [], projects: [], agents: [], usage: nil, limits: nil, heardAt: Date(), macName: "Test Mac"))
        let surfaces = PhoneSurfaces(session: AppSession(), widgets: widgets.publisher, paired: { true }, lastHeard: { nil })

        phone.locked = true
        let store = launch()
        store.sweepWhenUnlocked(center: center) { [surfaces] in surfaces.swept($0) }
        surfaces.swept(store.sweep())
        #expect(widgets.file.read() != nil)

        phone.locked = false
        center.post(name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
        #expect(await Wait.until { widgets.file.read() == nil })
        #expect(!store.folder.exists)
    }

    @Test func aWipeWhileUnreadStillWipes() throws {
        defer { cleanUp() }
        _ = try fill()
        phone.locked = true
        let store = launch()
        // Unpairing needs no read: the folder goes whole.
        store.wipe(.unpaired)
        #expect(!store.folder.exists)
        #expect(store.isRead)
        phone.locked = false
        #expect(store.sweep().isEmpty)
    }

    // MARK: - The followed projects (`ProjectActivityFollowing`)

    @Test func aLaunchWhileLockedKeepsTheFollowedProjects() async throws {
        defer { cleanUp() }
        let session = try await AppCallsTests.replay()
        let control = AppCallsTests.StandInActivities()
        let file = try AppCallsTests.folder("live").appending(path: "followed.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        await ProjectActivityFollowing(session: session, control: control, file: file, heardAt: { Date() }).turnOn(project)
        let kept = try Data(contentsOf: file)

        // Launched again while locked: the file is there and refuses to be read, as a protected one does.
        phone.locked = true
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path)
        let launched = ProjectActivityFollowing(session: session, control: control, file: file, heardAt: { Date() }, protectedDataAvailable: { [phone] in !phone.locked })
        #expect(launched.followed.isEmpty)
        control.calls = []
        await launched.reconcile()
        await launched.turnOff(project.id)
        #expect(control.calls.isEmpty, "nothing is ended for not being on a list that was not read")

        // Unlocked, in the foreground: read, and in line.
        phone.locked = false
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        launched.refreshAllowed()
        #expect(launched.isOn(project.id))
        await launched.reconcile()
        #expect(control.calls == ["reconcile Demo project"])
        #expect(try Data(contentsOf: file) == kept)
    }

    /// A list that does not read while the phone says unlocked is read once more before it is taken for empty, as the
    /// store's manifest is (#1246): a phone unlocked between the read and the look at the lock ends no Live Activity.
    @Test func theFollowedProjectsAreReadOnceMore() async throws {
        let session = try await AppCallsTests.replay()
        let control = AppCallsTests.StandInActivities()
        let file = try AppCallsTests.folder("live").appending(path: "followed.json")
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        await ProjectActivityFollowing(session: session, control: control, file: file, heardAt: { Date() }).turnOn(project)

        // The first read is refused; the phone is unlocked by the time it is asked whether it is locked.
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path)
        let unlockedJustThen = ProjectActivityFollowing(
            session: session, control: control, file: file, heardAt: { Date() },
            protectedDataAvailable: {
                try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
                return true
            })
        #expect(unlockedJustThen.isOn(project.id))

        // Refused twice with the phone unlocked: an empty list, as before.
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path)
        let broken = ProjectActivityFollowing(session: session, control: control, file: file, heardAt: { Date() }, protectedDataAvailable: { true })
        #expect(broken.followed.isEmpty)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    }
}
