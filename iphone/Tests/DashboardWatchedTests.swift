import CryptoKit
import Foundation
import PiModels
import Testing
@testable import pi2

@MainActor
struct DashboardWatchedTests {
    private let root = FileManager.default.temporaryDirectory.appending(path: "dashboard-watched-\(UUID())", directoryHint: .isDirectory)
    private let key = SymmetricKey(size: .bits256)
    private let pairing = "paired-device"
    private var folder: StoreFolder { StoreFolder(root) }

    @Test func aNewDashboardReadsChoiceAndOrderFromThePairingsSealedCache() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let marker = StoreInTheClearTests.marker
        let listed = try projects(["a", "b", marker])
        let store = openAfterMacReply()
        makeChoice(in: storage(store), listed: listed)
        // Both changes must already be on disk, without a save timer or close.
        #expect(Set(folder.names()) == [StoreManifest.file, PhoneStore.cacheFile])
        #expect(StoreInTheClearTests.findings(in: root, key: key).isEmpty)
        let sealed = try #require(folder.read(PhoneStore.cacheFile))
        #expect(throws: StoreError.self) {
            _ = try StoreSeal.open(sealed, part: StorePart.cache.rawValue, version: store.manifest.version, key: SymmetricKey(size: .bits256))
        }
        let reopened = open()
        #expect(reopened.cache.isEmpty, "a Dashboard choice alone is not a cached Mac state")
        #expect(reopened.cache.stateLines.isEmpty)
        #expect(DashboardWatched().watched(listed, in: storage(reopened)).map(\.id) == [marker, "a"])
    }

    @Test func anotherPairingCannotReadTheChoiceEvenWithTheSameKey() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let listed = try projects(["a", "b", "c"])
        let store = openAfterMacReply()
        makeChoice(in: storage(store), listed: listed)
        store.close()
        let other = open(pairing: "other-device")
        #expect(DashboardWatched().watched(listed, in: storage(other, pairing: "other-device")).map(\.id) == ["a", "b", "c"])
        #expect(DashboardWatched().watched(listed, in: storage(other)).map(\.id) == ["a", "b", "c"])
        other.close()
        #expect(DashboardWatched().watched(listed, in: storage(open())).map(\.id) == ["c", "a"])
    }

    @Test(arguments: [PhoneStore.Wipe.unpaired, .revoked, .asked])
    func wipingForgetsBothSavedChoiceAndPendingEdits(_ reason: PhoneStore.Wipe) throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let listed = try projects(["a", "b", "c"])
        let store = openAfterMacReply()
        let scope = storage(store)
        makeChoice(in: scope, listed: listed)
        let watched = DashboardWatched()
        #expect(watched.watched(listed, in: scope).map(\.id) == ["c", "a"])
        store.close()
        watched.toggle("a", listed: listed, in: scope)
        store.wipe(reason)
        // An action captured by a picker that was open before the wipe must not restore anything.
        watched.toggle("b", listed: listed, in: scope)
        #expect(watched.watched(listed, in: storage(store)).map(\.id) == ["a", "b", "c"])
        #expect(!folder.exists)
        store.open(key: key, noticePairing: pairing)
        #expect(watched.watched(listed, in: storage(store)).map(\.id) == ["a", "b", "c"])
        #expect(DashboardWatched().watched(listed, in: storage(open())).map(\.id) == ["a", "b", "c"])
    }

    @Test func beforeUnlockTheDefaultAppearsThenTheKeptChoiceTakesOver() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let listed = try projects(["a", "b", "c"])
        makeChoice(in: storage(openAfterMacReply()), listed: listed)
        let locked = StoreLockedTests.Phone()
        locked.locked = true
        let store = PhoneStore(folder: StoreFolder(root, reader: { try locked.read($0) }), protectedDataAvailable: { !locked.locked })
        let watched = DashboardWatched()
        let scope = storage(store)
        store.open(key: key, noticePairing: pairing)
        #expect(!store.isOpen)
        #expect(watched.watched(listed, in: scope).map(\.id) == ["a", "b", "c"])
        locked.locked = false
        store.open(key: key, noticePairing: pairing)
        #expect(watched.watched(listed, in: scope).map(\.id) == ["c", "a"])
        store.close()
        #expect(watched.watched(listed, in: scope).map(\.id) == ["a", "b", "c"])
    }

    @Test func editsBeforeUnlockRebaseOnTheSavedChoiceRatherThanReplacingIt() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let listed = try projects(["a", "b", "c", "d", "e"])
        let store = openAfterMacReply()
        let scope = storage(store)
        makeChoice(in: scope, listed: listed)
        DashboardWatched().setWatching("e", to: false, listed: listed, in: scope) // saved c, a, d
        store.close()
        let bytes = try #require(folder.read(PhoneStore.cacheFile))
        let watched = DashboardWatched()
        watched.setWatching("b", to: false, listed: listed, in: scope) // already off in the saved choice
        watched.setWatching("a", to: false, listed: listed, in: scope)
        watched.move(from: [1], to: 0, listed: listed, in: scope) // d before c
        #expect(watched.watched(listed, in: scope).map(\.id) == ["d", "c", "e"])
        #expect(folder.read(PhoneStore.cacheFile) == bytes)
        store.open(key: key, noticePairing: pairing)
        #expect(DashboardWatched().watched(listed, in: storage(open())).map(\.id) == ["d", "c"])
        // The saved slot of a survived: the locked order did not replace the saved order.
        watched.setWatching("a", to: true, listed: listed, in: scope)
        #expect(watched.watched(listed, in: scope).map(\.id) == ["d", "a", "c"])
    }

    @Test func aMacProjectsEventDropsAbsentAndDeletedProjectsButNotArchivedOnes() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let listed = try projects(["a", "b", "c", "d"])
        let store = openAfterMacReply()
        let scope = storage(store)
        makeChoice(in: scope, listed: listed)
        let watched = DashboardWatched()
        #expect(watched.watched([], in: scope).isEmpty) // no new list from the Mac yet: nothing pruned
        #expect(watched.watched(listed, in: scope).map(\.id) == ["c", "a", "d"])
        let updated = [project("a", archived: true), project("b"), project("d", deleted: true), project("new")]
        store.take(lines: try JSONSerialization.data(withJSONObject: ["event": "projects", "projects": updated]))
        store.close()
        let reopened = open()
        let current = try projects(["a", "b", "new"])
        #expect(watched.watched(current, in: storage(reopened)).map(\.id) == ["a"])
        let choice = reopened.dashboardProjects(for: pairing)
        #expect(choice.chosen == ["a"])
        #expect(choice.order == ["a", "b"])
    }

    @Test func anOrderWithoutASelectionStillWatchesNewProjects() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let listed = try projects(["a", "b", "c"])
        DashboardWatched().move(from: [2], to: 0, listed: listed, in: storage(openAfterMacReply()))
        let expanded = try projects(["a", "b", "c", "new"])
        #expect(DashboardWatched().watched(expanded, in: storage(open())).map(\.id) == ["c", "a", "b", "new"])
    }

    @Test func theChoiceExpiresWithTheCacheEvenWhenItIsAllThatWasKept() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let listed = try projects(["a", "b", "c"])
        let clock = StoreLockedTests.Clock()
        let store = PhoneStore(folder: folder, now: { clock.date })
        store.open(key: key, noticePairing: pairing)
        store.take(lines: Self.macReply)
        makeChoice(in: storage(store), listed: listed)
        store.close()
        clock.advance(PhoneStore.keptWithoutMac + 1)
        #expect(store.sweep() == [.cache])
        #expect(!folder.exists)
        store.open(key: key, noticePairing: pairing)
        #expect(DashboardWatched().watched(listed, in: storage(store)).map(\.id) == ["a", "b", "c"])
    }

    @Test func demoEditsDoNotReadOrWriteThePairedStore() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let listed = try projects(["a", "b", "c"])
        let record = FirstUnlockTests.record
        let pairingStore = MemoryPairingStore()
        try pairingStore.save(record)
        let keyring = PhoneKeyring(keys: PhoneKeys(keychain: MemoryKeychain(), secureEnclave: false),
                                   faceID: FakeFaceID(), attester: NoAttester())
        let store = openAfterMacReply(pairing: FirstUnlockTests.pairing)
        let link = PhoneLink(session: AppSession(), keyring: keyring, store: store, pairingStore: pairingStore)
        link.startPaired(record)
        let pairedScope = try #require(DashboardWatched.Storage.paired(link, connection: link.session.connection))
        makeChoice(in: pairedScope, listed: listed)

        let demoScope = DashboardWatched.Storage.paired(link, connection: .demo)
        #expect(demoScope == nil)
        let watched = DashboardWatched()
        #expect(watched.watched(listed, in: demoScope).map(\.id) == ["a", "b", "c"])
        watched.toggle("a", listed: listed, in: demoScope)
        #expect(watched.watched(listed, in: demoScope).map(\.id) == ["b", "c"])
        #expect(DashboardWatched().watched(listed, in: demoScope).map(\.id) == ["a", "b", "c"])
        #expect(DashboardWatched().watched(listed, in: pairedScope).map(\.id) == ["c", "a"])
    }

    @Test func dashboardEditsWaitForTheMacAndNeverMoveItsLastHeardDate() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let listed = try projects(["a", "b", "c"])
        let clock = StoreLockedTests.Clock()
        let store = PhoneStore(folder: folder, now: { clock.date })
        store.open(key: key, noticePairing: pairing)
        let scope = storage(store)
        let watched = DashboardWatched()
        makeChoice(in: scope, listed: listed, watched: watched)
        #expect(watched.watched(listed, in: scope).map(\.id) == ["c", "a"])
        #expect(store.lastHeard == nil)
        #expect(!folder.exists)

        clock.advance(30)
        let firstHeard = clock.date
        store.take(lines: Self.macReply)
        #expect(store.lastHeard == firstHeard)
        let afterReply = open(now: { clock.date })
        #expect(afterReply.lastHeard == firstHeard)
        #expect(DashboardWatched().watched(listed, in: storage(afterReply)).map(\.id) == ["c", "a"])

        clock.advance(60)
        watched.toggle("a", listed: listed, in: scope)
        #expect(store.lastHeard == firstHeard)
        let afterEdit = open(now: { clock.date })
        #expect(afterEdit.lastHeard == firstHeard)
        #expect(DashboardWatched().watched(listed, in: storage(afterEdit)).map(\.id) == ["c"])
    }

    // Replies count as hearing the Mac, but are not state for CachedTransport to replay.
    private static let macReply = Data("{\"id\":1,\"result\":{}}\n".utf8)

    private func openAfterMacReply(pairing: String? = nil) -> PhoneStore {
        let store = open(pairing: pairing)
        store.take(lines: Self.macReply)
        return store
    }

    private func open(pairing: String? = nil, now: @escaping @MainActor () -> Date = { Date() }) -> PhoneStore {
        let store = PhoneStore(folder: folder, now: now)
        store.open(key: key, noticePairing: pairing ?? self.pairing)
        return store
    }

    private func storage(_ store: PhoneStore, pairing: String? = nil) -> DashboardWatched.Storage {
        .init(store: store, pairing: pairing ?? self.pairing)
    }

    private func makeChoice(in storage: DashboardWatched.Storage?, listed: [ProjectRow], watched: DashboardWatched = DashboardWatched()) {
        watched.move(from: [2], to: 0, listed: listed, in: storage)
        watched.toggle("b", listed: listed, in: storage)
    }

    private func project(_ id: String, archived: Bool = false, deleted: Bool = false) -> [String: Any] {
        var json = HubRecordingTransport.projectJSON(conversation: nil, archived: archived)
        json["id"] = id
        if deleted { json["deletedAt"] = 1_795_359_600_000 }
        return json
    }

    private func projects(_ ids: [String]) throws -> [ProjectRow] {
        try JSONDecoder().decode([ProjectRow].self, from: JSONSerialization.data(withJSONObject: ids.map { project($0) }))
    }
}
