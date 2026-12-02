import CryptoKit
import Foundation
import Testing
import UIKit
@testable import pi2

/// The store's sweep in the background (#1208, docs/iphone.md 3.6): registered once, scheduled when pi² leaves the
/// foreground and after each run, and a run that sweeps and does nothing else. The real `BGTaskScheduler` runs nothing in
/// a unit test (nor in the simulator), so a stand-in takes its place; that iOS starts the task on a phone is not tested.
@MainActor
struct BackgroundSweepTests {
    @MainActor
    final class Clock {
        var date = Date(timeIntervalSince1970: 1_790_000_000)
        func advance(_ seconds: TimeInterval) { date = date.addingTimeInterval(seconds) }
    }

    /// Stands in for `BGTaskScheduler`: keeps what it was asked.
    @MainActor
    final class StandInScheduler: SweepScheduling {
        var registered: [String] = []
        var launch: (@MainActor (any SweepRun) -> Void)?
        var submitted: [(identifier: String, earliest: Date)] = []
        var cancelled: [String] = []
        var refusing = false

        func register(_ identifier: String, launch: @escaping @MainActor (any SweepRun) -> Void) -> Bool {
            registered.append(identifier)
            self.launch = launch
            return true
        }

        func submit(_ identifier: String, earliest: Date) throws {
            if refusing { throw CocoaError(.featureUnsupported) }
            submitted.append((identifier, earliest))
        }

        func cancel(_ identifier: String) { cancelled.append(identifier) }

        /// Starts the task as iOS would, and answers how it was completed.
        func start() -> Bool? {
            let run = StandInRun()
            launch?(run)
            return run.success
        }
    }

    @MainActor
    final class StandInRun: SweepRun {
        var success: Bool?
        func completed(success: Bool) {
            #expect(self.success == nil, "completed once")
            self.success = success
        }
    }

    private func folder() -> StoreFolder {
        StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
    }

    private func line(_ object: [String: Any]) -> Data {
        var data = try! JSONSerialization.data(withJSONObject: object)
        data.append(0x0A)
        return data
    }

    private let key = SymmetricKey(size: .bits256)

    /// A store that heard from its Mac at the clock's date and kept a cache, closed as it is while no session is open.
    private func keptStore(_ folder: StoreFolder, _ clock: Clock) -> PhoneStore {
        let store = PhoneStore(folder: folder, now: { clock.date })
        store.open(key: key)
        store.take(lines: line(["event": "projects", "projects": [["id": "p-1", "name": "A project"]]]))
        store.saveNow()
        store.close()
        return store
    }

    private func eventually(_ seconds: Double = 10, _ condition: () -> Bool) async throws -> Bool {
        let end = Date(timeIntervalSinceNow: seconds)
        while !condition() {
            if Date() > end { return false }
            try await Task.sleep(for: .milliseconds(20))
        }
        return true
    }

    // MARK: - Registering and scheduling

    @Test func registeredOnceAndScheduledWhenPiLeavesTheForeground() async throws {
        let folder = folder()
        defer { try? folder.remove() }
        let clock = Clock()
        let heard = clock.date
        let store = keptStore(folder, clock)
        let scheduler = StandInScheduler()
        let center = NotificationCenter()
        let sweep = BackgroundSweep(store: store, swept: { _ in }, scheduler: scheduler, isUnlocked: { true },
                                    now: { clock.date }, notifications: center)
        #expect(sweep.register())
        #expect(scheduler.registered == [BackgroundSweep.identifier])
        #expect(scheduler.submitted.isEmpty, "nothing asked for before pi² leaves the foreground")

        clock.advance(3_600)
        center.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        #expect(try await eventually { scheduler.submitted.count == 1 })
        #expect(scheduler.submitted.first?.identifier == BackgroundSweep.identifier)
        #expect(scheduler.submitted.first?.earliest == heard.addingTimeInterval(PhoneStore.keptWithoutMac),
                "not before the cache would expire")
    }

    @Test func nothingKeptAsksForNoRun() {
        let folder = folder()
        defer { try? folder.remove() }
        let scheduler = StandInScheduler()
        let sweep = BackgroundSweep(store: PhoneStore(folder: folder), swept: { _ in }, scheduler: scheduler,
                                    isUnlocked: { true }, notifications: NotificationCenter())
        sweep.schedule()
        #expect(scheduler.submitted.isEmpty)
        #expect(scheduler.cancelled == [BackgroundSweep.identifier], "one asked for before is taken back")
    }

    @Test func aRefusedRequestLeavesTheLaunchSweep() {
        let folder = folder()
        defer { try? folder.remove() }
        let clock = Clock()
        let store = keptStore(folder, clock)
        let scheduler = StandInScheduler()
        scheduler.refusing = true
        let sweep = BackgroundSweep(store: store, swept: { _ in }, scheduler: scheduler, isUnlocked: { true },
                                    now: { clock.date }, notifications: NotificationCenter())
        sweep.schedule()
        #expect(scheduler.submitted.isEmpty)
        #expect(folder.has(PhoneStore.cacheFile))
    }

    // MARK: - A run

    @Test func aRunSweepsWhatSevenDaysWithoutTheMacLeft() throws {
        let folder = folder()
        defer { try? folder.remove() }
        let clock = Clock()
        let store = keptStore(folder, clock)
        // The Outbox was written later, so it is kept while the cache goes.
        clock.advance(3 * 86_400)
        let written = clock.date
        store.open(key: key)
        try Outbox(store: store, now: { clock.date }).add("abort", ["id": 1])
        store.close()
        let scheduler = StandInScheduler()
        var told: [Set<StorePart>] = []
        let sweep = BackgroundSweep(store: store, swept: { told.append($0) }, scheduler: scheduler,
                                    isUnlocked: { true }, now: { clock.date }, notifications: NotificationCenter())
        sweep.register()

        // Before the seven days: nothing wiped, the run asked for again.
        clock.advance(86_400)
        #expect(scheduler.start() == true)
        #expect(told == [[]])
        #expect(folder.has(PhoneStore.cacheFile))
        #expect(scheduler.submitted.count == 1)

        // After them: the cache goes, the Outbox stays, and the next run is for the Outbox's seven days.
        clock.advance(3 * 86_400 + 60)
        #expect(scheduler.start() == true)
        #expect(told.last == [.cache])
        #expect(folder.names() == [StoreManifest.file, PhoneStore.outboxFile].sorted())
        #expect(scheduler.submitted.last?.earliest == written.addingTimeInterval(PhoneStore.keptWithoutMac))

        // Then the Outbox's: the whole store goes, its folder with it, and no run is asked for.
        clock.advance(PhoneStore.keptWithoutMac)
        #expect(scheduler.start() == true)
        #expect(told.last == [.outbox])
        #expect(!folder.exists)
        #expect(store.lastWipe == .expired)
        #expect(scheduler.submitted.count == 2)
        #expect(scheduler.cancelled == [BackgroundSweep.identifier])
    }

    @Test func aRunWhileLockedReadsAndWipesNothing() {
        let folder = folder()
        defer { try? folder.remove() }
        let clock = Clock()
        let store = keptStore(folder, clock)
        let scheduler = StandInScheduler()
        var told: [Set<StorePart>] = []
        let sweep = BackgroundSweep(store: store, swept: { told.append($0) }, scheduler: scheduler,
                                    isUnlocked: { false }, now: { clock.date }, notifications: NotificationCenter())
        sweep.register()
        clock.advance(PhoneStore.keptWithoutMac + 60)

        #expect(scheduler.start() == false)
        #expect(told.isEmpty)
        #expect(folder.has(PhoneStore.cacheFile), "locked, the store's dates cannot be read: nothing is wiped")
        #expect(scheduler.submitted.map(\.earliest) == [clock.date.addingTimeInterval(BackgroundSweep.retryWhileLocked)])
    }

    @Test func aRunWhileLockedWithNoStoreAsksForNoOther() {
        let folder = folder()
        let scheduler = StandInScheduler()
        let sweep = BackgroundSweep(store: PhoneStore(folder: folder), swept: { _ in }, scheduler: scheduler,
                                    isUnlocked: { false }, notifications: NotificationCenter())
        sweep.register()
        #expect(scheduler.start() == true)
        #expect(scheduler.submitted.isEmpty)
    }

    // MARK: - When the next run is due

    @Test func theNextRunIsTheFirstPartToExpire() {
        let now = Date(timeIntervalSince1970: 1_790_000_000)
        let kept = PhoneStore.keptWithoutMac
        func next(_ manifest: StoreManifest, files: Set<String> = []) -> Date? {
            BackgroundSweep.nextRun(manifest: manifest, has: { files.contains($0) }, now: now)
        }

        #expect(next(StoreManifest()) == nil)
        var manifest = StoreManifest(lastHeard: now.addingTimeInterval(-86_400), outboxChangedAt: now.addingTimeInterval(-3_600))
        #expect(next(manifest) == now.addingTimeInterval(kept - 86_400), "the earlier of two, a file written or not yet")
        manifest.newestNoticeAt = now.addingTimeInterval(-2 * 86_400)
        #expect(next(manifest) == now.addingTimeInterval(kept - 2 * 86_400))

        // Past its seven days: due now if its file is still there, nothing if it is gone.
        let old = StoreManifest(lastHeard: now.addingTimeInterval(-kept - 60))
        #expect(next(old) == nil)
        #expect(next(old, files: [PhoneStore.cacheFile]) == now.addingTimeInterval(BackgroundSweep.soonest))
        // A file with no date is wiped by the next sweep.
        #expect(next(StoreManifest(), files: [PhoneStore.noticesFile]) == now.addingTimeInterval(BackgroundSweep.soonest))
        // Never sooner than iOS would start a refresh anyway.
        let nearly = StoreManifest(lastHeard: now.addingTimeInterval(-kept + 60))
        #expect(next(nearly) == now.addingTimeInterval(BackgroundSweep.soonest))
    }

    // MARK: - What iOS is told

    @Test func theAppListsTheTaskAndAsksForFetchAlone() throws {
        let identifiers = Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String]
        #expect(identifiers == [BackgroundSweep.identifier], "iOS refuses to register a task the app does not list")
        let modes = try #require(Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String])
        #expect(Set(modes) == ["fetch", "remote-notification"], "an app refresh task needs fetch, and nothing more")
    }
}
