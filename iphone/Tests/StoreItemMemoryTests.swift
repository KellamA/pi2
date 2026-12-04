import CryptoKit
import Foundation
import RemoteKit
import Testing
@testable import pi2

/// The relay mailbox's item memory in the phone's store (#1254, item 28): sealed with the cache key, read as the store
/// opens, written at once, taken by every wipe, and swept 25 hours after it was last written. `MailboxTests` checks how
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

    /// The sweep, which needs no key, takes the memory once it was last written 25 hours ago, when every id in it is
    /// older than any a relay could still hand over; with nothing else left, the whole store goes.
    @Test func theSweepTakesTheMemory25HoursAfterItWasWritten() throws {
        defer { cleanUp() }
        let keptFor = TimeInterval(RelayItemMemory.keptFor) / 1_000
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
