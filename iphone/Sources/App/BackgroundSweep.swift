import BackgroundTasks
import Foundation
import UIKit
import os

/// The store's sweep in the background (docs/iphone.md 3.6, #1208), so that a phone never opened again still wipes what
/// it keeps of the Mac once seven days pass without it. The launch and every return to the foreground sweep already
/// (`Pi2App.init`, `RootView`); this asks iOS to start pi² in the background to sweep as well.
///
/// - **Registered at launch**, before the launch ends, as iOS asks (`register()`, from `Pi2App.init`).
/// - **Scheduled** each time pi² leaves the foreground, and again after each run: an app refresh task
///   (`BGAppRefreshTaskRequest`, the `fetch` background mode), not before the first part the store keeps would expire
///   (`nextRun`), and none while it keeps nothing.
/// - **The run** is the sweep the launch runs, which needs no cache key and no Face ID (`PhoneStore.sweep()`, then
///   `PhoneSurfaces.swept` for the widgets' file), and nothing else: no network, no connection, nothing sealed read.
///   It sweeps only while the phone is unlocked: every file of the store is `NSFileProtectionComplete`, so while
///   locked its manifest, which holds the dates, cannot be read, and a sweep could not tell an old store from one it
///   failed to read. Locked, it asks again an hour later.
///
/// iOS promises no time: a request says only *not before*. A run may come hours or days later, or never: not with
/// Background App Refresh off for pi² (or for the phone, or in Low Power Mode), nor when iOS judges the app little
/// used, and not after the person force-quits pi² from the app switcher. Then what stays is what there was before: the
/// sweep at the next launch, before Face ID.
@MainActor
final class BackgroundSweep {
    /// The task's identifier, which `BGTaskSchedulerPermittedIdentifiers` in `iphone/Info.plist` lists.
    static let identifier = "dev.pi2.ios.sweep"
    /// The soonest a run is asked for: iOS starts an app for a refresh no more often than this anyway.
    static let soonest: TimeInterval = 15 * 60
    /// How long a run that found the phone locked waits to try again.
    static let retryWhileLocked: TimeInterval = 60 * 60

    private let scheduler: any SweepScheduling
    private let store: PhoneStore
    private let swept: @MainActor (Set<StorePart>) -> Void
    private let isUnlocked: @MainActor () -> Bool
    private let now: @MainActor () -> Date
    private let notifications: NotificationCenter
    private let log = Logger(subsystem: "dev.pi2.ios", category: "sweep")
    private var leaving: (any NSObjectProtocol)?

    /// - Parameters:
    ///   - swept: told what each run wiped, as the launch tells `PhoneSurfaces`.
    ///   - isUnlocked: whether the store's files can be read now (`isProtectedDataAvailable`).
    init(
        store: PhoneStore,
        swept: @escaping @MainActor (Set<StorePart>) -> Void,
        scheduler: any SweepScheduling = SystemSweepScheduler(),
        isUnlocked: @escaping @MainActor () -> Bool = { UIApplication.shared.isProtectedDataAvailable },
        now: @escaping @MainActor () -> Date = { Date() },
        notifications: NotificationCenter = .default
    ) {
        self.store = store
        self.swept = swept
        self.scheduler = scheduler
        self.isUnlocked = isUnlocked
        self.now = now
        self.notifications = notifications
    }

    /// Registers the task with iOS and follows pi² to the background, to schedule it there. Call it once, at launch:
    /// iOS refuses a second registration of the same identifier. The scheduler keeps the handler, and with it this
    /// object, for as long as the app runs.
    @discardableResult
    func register() -> Bool {
        let registered = scheduler.register(Self.identifier) { run in self.run(run) }
        if !registered { log.error("The background sweep could not be registered.") }
        leaving = notifications.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.schedule() }
        }
        return registered
    }

    /// Asks iOS for the next run, or takes back the one asked for while the store keeps nothing that could expire.
    func schedule() {
        guard let date = Self.nextRun(manifest: store.manifest, has: store.folder.has, now: now()) else {
            scheduler.cancel(Self.identifier)
            return
        }
        submit(date)
    }

    /// A run iOS started: the sweep, while the phone is unlocked, then the next run asked for.
    func run(_ run: any SweepRun) {
        guard isUnlocked() else {
            // The folder can be seen while locked, though not read: without it there is nothing to wait for.
            guard store.folder.exists else { return run.completed(success: true) }
            log.notice("The background sweep found the phone locked; it waits for another run.")
            submit(now().addingTimeInterval(Self.retryWhileLocked))
            run.completed(success: false)
            return
        }
        let parts = store.sweep()
        swept(parts)
        if !parts.isEmpty {
            log.notice("The background sweep wiped: \(parts.map(\.rawValue).sorted().joined(separator: ", "), privacy: .public)")
        }
        schedule()
        run.completed(success: true)
    }

    /// When the next run is due: when the first part the store keeps would have gone seven days without the Mac (by
    /// the dates `PhoneStore.sweep()` reads), at once for a part already past it, and never sooner than `soonest`
    /// from now. Nil when nothing kept has a date still to come or a file still there. A date whose seven days are
    /// still to come counts with no file yet, since the cache is written a moment after it changes.
    static func nextRun(manifest: StoreManifest, has: (String) -> Bool, now: Date) -> Date? {
        let parts: [(Date?, String)] = [
            (manifest.lastHeard, PhoneStore.cacheFile),
            (manifest.outboxChangedAt, PhoneStore.outboxFile),
            (manifest.newestNoticeAt, PhoneStore.noticesFile),
        ]
        var due: [Date] = []
        for (date, file) in parts {
            let expires = (date ?? .distantPast).addingTimeInterval(PhoneStore.keptWithoutMac)
            if expires > now {
                due.append(expires)
            } else if has(file) {
                due.append(now)
            }
        }
        guard let first = due.min() else { return nil }
        return max(first, now.addingTimeInterval(soonest))
    }

    private func submit(_ date: Date) {
        do {
            try scheduler.submit(Self.identifier, earliest: date)
        } catch {
            // Background App Refresh off, or the simulator, which runs no background task: the launch sweeps still.
            log.notice("The background sweep could not be scheduled: \(error.localizedDescription, privacy: .public)")
        }
    }
}

/// A run iOS started, which must be told when it is done.
@MainActor
protocol SweepRun: AnyObject {
    func completed(success: Bool)
}

/// What the sweep needs of `BGTaskScheduler`, so that a test can stand in for it: the real one runs nothing in a unit
/// test or in the simulator, where `submit` fails as unavailable.
@MainActor
protocol SweepScheduling {
    /// Registers what to do when iOS starts the task; answers whether iOS took it.
    func register(_ identifier: String, launch: @escaping @MainActor (any SweepRun) -> Void) -> Bool
    /// Asks for a run not before `earliest`, in place of any asked for before.
    func submit(_ identifier: String, earliest: Date) throws
    func cancel(_ identifier: String)
}

/// `BGTaskScheduler` itself, with an app refresh task, run on the main queue.
struct SystemSweepScheduler: SweepScheduling {
    func register(_ identifier: String, launch: @escaping @MainActor (any SweepRun) -> Void) -> Bool {
        let launch = UncheckedLaunch(launch)
        return BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { task in
            let run = SystemSweepRun(task)
            MainActor.assumeIsolated { launch.call(run) }
        }
    }

    func submit(_ identifier: String, earliest: Date) throws {
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = earliest
        try BGTaskScheduler.shared.submit(request)
    }

    func cancel(_ identifier: String) {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
    }
}

/// The launch closure, handed to a handler iOS calls on the main queue (`using: .main`), so it runs on the main actor.
private struct UncheckedLaunch: @unchecked Sendable {
    let call: @MainActor (any SweepRun) -> Void
    init(_ call: @escaping @MainActor (any SweepRun) -> Void) { self.call = call }
}

/// A `BGTask` iOS started. The run completes it before its handler returns, on the main queue.
private final class SystemSweepRun: SweepRun, @unchecked Sendable {
    private let task: BGTask
    init(_ task: BGTask) { self.task = task }
    func completed(success: Bool) { task.setTaskCompleted(success: success) }
}
