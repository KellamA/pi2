import CryptoKit
import Foundation
import RemoteKit
import Testing
@testable import pi2

/// The relay mailbox's item memory in the phone's store (#1254, item 28): sealed with the cache key, read as the store
/// opens, written at once, taken by every wipe, and swept after the acceptance window. `MailboxTests` checks how
/// `PhoneMailbox` uses it.
@MainActor
struct StoreItemMemoryTests {
    @MainActor
    final class Clock {
        var date = Date(timeIntervalSince1970: 1_790_000_000)
        func advance(_ seconds: TimeInterval) { date = date.addingTimeInterval(seconds) }
    }

    let clock = Clock()
    let key = SymmetricKey(size: .bits256)
    let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))

    func launch() -> PhoneStore {
        PhoneStore(folder: folder, now: { [clock] in clock.date })
    }

    func cleanUp() {
        try? folder.remove()
    }

    var ms: Int64 { Int64((clock.date.timeIntervalSince1970 * 1_000).rounded(.down)) }

    static func item(_ id: ItemID = .random()) -> RelayMailItem {
        RelayMailItem(from: .mac, id: id, item: Data(), presence: false)
    }

    /// A memory holding `items`, remembered now.
    func memory(_ items: [RelayMailItem]) -> RelayItemMemory {
        var memory = RelayItemMemory()
        for item in items {
            let remembered = memory.remember(item, at: ms)
            #expect(remembered)
        }
        return memory
    }

    @Test func theMemoryIsSealedKeptAndReadBackAsTheStoreOpens() throws {
        defer { cleanUp() }
        let item = Self.item()
        let store = launch()
        #expect(throws: StoreError.self, "nothing is kept while the store is closed") { try store.setItemMemory(memory([item])) }
        #expect(!folder.has(PhoneStore.memoryFile))

        store.open(key: key)
        try store.setItemMemory(memory([item]))
        #expect(store.itemMemory.contains(item, at: ms))
        #expect(store.manifest.itemMemoryAt == clock.date)
        let sealed = try #require(folder.read(PhoneStore.memoryFile))
        #expect(sealed.range(of: Data(item.id.text.utf8)) == nil, "the ids are sealed")
        store.close()
        #expect(store.itemMemory.count == 0, "forgotten as the store closes")

        let relaunched = launch()
        #expect(relaunched.itemMemory.count == 0, "not read before the store opens")
        #expect(relaunched.open(key: key).unreadable.isEmpty)
        #expect(relaunched.itemMemory == memory([item]))
        relaunched.close()

        // Sealed with another cache key (Face ID enrolled again): wiped as unreadable, as every part is.
        let other = launch()
        #expect(other.open(key: SymmetricKey(size: .bits256)).unreadable == [.memory])
        #expect(other.itemMemory.count == 0 && !folder.has(PhoneStore.memoryFile) && other.manifest.itemMemoryAt == nil)
        other.close()
    }

    @Test(arguments: [false, true]) func aBadMemoryLeavesTheRestOfTheStoreReadable(oversized: Bool) async throws {
        let phone = try await MailboxTests.phone()
        defer { phone.end() }
        let pending = try phone.outbox.add("abort", ["id": 1])
        let receipt = try MailboxTests.item(phone, body: MailboxTests.receipt(pending.id))
        let body = Data("{\"event\":\"projects\",\"projects\":[{\"id\":\"p-1\",\"name\":\"A project\"}]}\n".utf8)
        phone.store.take(lines: body)
        #expect(phone.store.takeState(number: 7))
        var previous = RelayItemMemory()
        let remembered = previous.remember(receipt, at: Int64(phone.clock.date.timeIntervalSince1970 * 1_000))
        #expect(remembered)
        try phone.store.setItemMemory(previous)
        phone.store.close()
        let saved = try #require(StoreManifest.read(phone.folder))
        let outboxBytes = try #require(phone.folder.read(PhoneStore.outboxFile))
        let cacheBytes = try #require(phone.folder.read(PhoneStore.cacheFile))

        let bad: Data
        if oversized {
            // A seal that opens with this key but holds one more valid id than the memory reader allows.
            var entries: [String: Int64] = [:]
            while entries.count <= RelayItemMemory.most { entries["mac \(ItemID.random().text)"] = ms }
            bad = try StoreSeal.seal(PhoneStore.encoder.encode(entries), part: StorePart.memory.rawValue,
                                     version: saved.version, key: phone.key)
        } else {
            bad = Data("not a seal".utf8)
        }
        try phone.folder.write(bad, as: PhoneStore.memoryFile)

        let store = PhoneStore(folder: phone.folder, now: { phone.clock.date })
        defer { store.close() }
        #expect(store.open(key: phone.key).unreadable == [.memory])
        #expect(store.isOpen && store.itemMemory.count == 0)
        #expect(!phone.folder.has(PhoneStore.memoryFile))
        var expected = saved
        expected.itemMemoryAt = nil
        #expect(store.manifest == expected)
        #expect(StoreManifest.read(phone.folder)?.itemMemoryAt == nil)
        #expect(phone.folder.read(PhoneStore.cacheFile) == cacheBytes)
        #expect(phone.folder.read(PhoneStore.outboxFile) == outboxBytes)
        #expect(store.cache.events.map(\.kind) == ["projects"])
        #expect(store.outbox == [pending])

        // Forgetting the old id lets the receipt be taken (not treated as a repeat), and remembered anew.
        let outbox = Outbox(store: store, now: { phone.clock.date })
        let mailbox = PhoneMailbox(store: store, outbox: outbox, recordKey: { phone.software.record }, now: { phone.clock.date })
        let kept = try mailbox.keep(RelayTaken(items: [receipt], state: nil, repeats: 0), mac: phone.mac)
        #expect(kept.done == [receipt.id] && kept.remember == [receipt] && kept.genuine)
        #expect(outbox.items.isEmpty && store.itemMemory.count == 1)
        #expect(phone.folder.has(PhoneStore.memoryFile))
    }

    /// An ended pairing takes the memory with it: every wipe removes the whole folder, the memory's file among them.
    @Test func everyWipeTakesTheMemory() throws {
        defer { cleanUp() }
        for reason in [PhoneStore.Wipe.unpaired, .revoked, .asked] {
            let store = launch()
            store.open(key: key)
            try store.setItemMemory(memory([Self.item()]))
            #expect(folder.has(PhoneStore.memoryFile))
            store.wipe(reason)
            #expect(!folder.exists && store.itemMemory.count == 0, "\(reason)")
            store.close()
            let next = launch()
            next.open(key: key)
            #expect(next.itemMemory.count == 0, "\(reason)")
            next.close()
        }
    }

    /// The sweep, which needs no key, takes the memory after the full acceptance window; with nothing else left,
    /// the whole store goes.
    @Test func theSweepTakesTheMemoryAfterTheAcceptanceWindow() throws {
        defer { cleanUp() }
        let keptFor = PhoneMailbox.oldest + PhoneMailbox.ahead
        let store = launch()
        store.open(key: key)
        try Outbox(store: store, now: { [clock] in clock.date }).add("abort", ["id": 1])
        try store.setItemMemory(memory([Self.item()]))
        store.close()

        clock.advance(keptFor - 1)
        #expect(launch().sweep().isEmpty)
        clock.advance(2)
        let swept = launch()
        #expect(swept.sweep() == [.memory])
        #expect(!folder.has(PhoneStore.memoryFile) && folder.has(PhoneStore.outboxFile) && swept.manifest.itemMemoryAt == nil)

        // The memory alone left: the whole store goes once it is due.
        swept.open(key: key)
        try swept.setOutbox([])
        try swept.setItemMemory(memory([Self.item()]))
        swept.close()
        clock.advance(keptFor + 1)
        let alone = launch()
        #expect(alone.sweep() == [.memory])
        #expect(!folder.exists && alone.lastWipe == .expired)
    }

    @Test func aClockSetBackDoesNotExpireRememberedItemsEarlyOnRelaunch() async throws {
        let clock = MailboxTests.Clock()
        clock.date = Date(timeIntervalSince1970: 1_790_000_000)
        let phone = try await MailboxTests.phone(clock: clock)
        defer { phone.end() }
        let receipt = try MailboxTests.item(phone, body: MailboxTests.receipt(ItemID.random().text))
        let taken = RelayTaken(items: [receipt], state: nil, repeats: 0)
        #expect(try phone.mailbox().keep(taken, mac: phone.mac).remember == [receipt])
        let writtenAt = clock.date
        phone.store.close()

        clock.advance(-10 * 3_600)
        let later = MailboxTests.relaunched(phone)
        defer { later.store.close() }
        #expect(later.store.manifest.itemMemoryAt == writtenAt)
        clock.advance(25 * 3_600)
        #expect(later.store.sweep().isEmpty && phone.folder.has(PhoneStore.memoryFile))
        let repeatAt25Hours = try later.mailbox.keep(taken, mac: phone.mac)
        #expect(repeatAt25Hours.done == [receipt.id] && repeatAt25Hours.remember.isEmpty)
        #expect(later.mailbox.counts == PhoneMailbox.Counts(repeats: 1))

        // Past a full retention window from relaunch, a clamped date would now lose the file and accept the receipt.
        clock.advance(PhoneMailbox.ahead + 1)
        #expect(later.store.sweep().isEmpty && phone.folder.has(PhoneStore.memoryFile))
        let repeatAfterTheEarlyDeadline = try later.mailbox.keep(taken, mac: phone.mac)
        #expect(repeatAfterTheEarlyDeadline.done == [receipt.id] && repeatAfterTheEarlyDeadline.remember.isEmpty)
        #expect(later.mailbox.counts == PhoneMailbox.Counts(repeats: 2))

        clock.date = writtenAt.addingTimeInterval(PhoneMailbox.oldest + PhoneMailbox.ahead)
        #expect(later.store.sweep().isEmpty && phone.folder.has(PhoneStore.memoryFile))
        clock.advance(1)
        #expect(later.store.sweep() == [.memory])
        #expect(!phone.folder.has(PhoneStore.memoryFile) && later.store.manifest.itemMemoryAt == nil)
    }

    /// A build put back to an older one drops `itemMemoryAt` when it writes the manifest, and leaves the memory's file
    /// sealed: back on this build, a memory with no date is swept at once, which only lets a relay hand over once more
    /// what the phone applies so that a repeat changes nothing.
    @Test func aMemoryWithNoDateIsSwept() throws {
        defer { cleanUp() }
        let store = launch()
        store.open(key: key)
        try store.setItemMemory(memory([Self.item()]))
        store.close()
        var manifest = try #require(StoreManifest.read(folder))
        manifest.itemMemoryAt = nil
        try manifest.write(folder)
        #expect(launch().sweep() == [.memory])
        #expect(!folder.exists)
    }

    /// What a full memory costs (#1254, item 28): 20,000 ids, the most `RelayItemMemory` keeps, sealed and written, then
    /// read back as the store opens. Only verified items the Mac wrote count, at most some hundreds a day in practice, so
    /// this bounds the worst case; the times go to the test's output, and no check depends on how fast the Mac is.
    @Test func aFullMemoryIsKeptAndReadBack() throws {
        defer { cleanUp() }
        var full = RelayItemMemory()
        var all = true
        for _ in 0..<RelayItemMemory.most where !full.remember(Self.item(), at: ms) { all = false }
        #expect(all && full.count == RelayItemMemory.most)
        let store = launch()
        store.open(key: key)
        let timer = ContinuousClock()
        let write = try timer.measure { try store.setItemMemory(full) }
        store.close()
        let size = try #require(folder.read(PhoneStore.memoryFile)).count
        let relaunched = launch()
        let read = timer.measure { _ = relaunched.open(key: key) }
        #expect(relaunched.itemMemory == full)
        relaunched.close()
        // Some 46 bytes an id: its writer, its 22 characters and a time of 13 digits, in JSON.
        #expect(size < 1_100_000, "\(size) bytes")
        print("StoreItemMemoryTests: \(RelayItemMemory.most) ids, \(size) bytes sealed, written in \(write), read back in \(read)")
    }
}
