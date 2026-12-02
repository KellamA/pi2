import BackgroundTasks
import Foundation
import UIKit
import os

/// The store's sweep in the background (docs/iphone.md 3.6, #1208), so that a phone never opened again still wipes what
/// it keeps of the Mac once seven days pass without it. The launch, every return to the foreground and every unlock
/// sweep already (`Pi2App.init`, `RootView`, `PhoneStore.sweepWhenUnlocked`); this asks iOS to start pi² in the
/// background to sweep as well.
///
/// - **Registered at launch**, before the launch ends, as iOS asks (`register()`, from `Pi2App.init`).
/// - **Scheduled** each time pi² leaves the foreground, and again after each run: an app refresh task
///   (`BGAppRefreshTaskRequest`, the `fetch` background mode), not before the first part the store keeps would expire
///   (`nextRun`), and none while it keeps nothing.
/// - **The run** is the sweep the launch runs, which needs no cache key and no Face ID (`PhoneStore.sweep()`, then
///   `PhoneSurfaces.swept` for the widgets' file), and nothing else: no network, no connection, nothing sealed read.
///   (A launch iOS makes for the task runs all of `Pi2App.init` first, as any background launch does.)
///
/// **A locked phone.** The store guards itself (#1240): a store a locked launch could not read stays unread, and its
/// `sweep()` reads it first and wipes nothing while it cannot, so `swept` is told of nothing and the widgets' file is
/// left alone. The run then asks again an hour later (`retryWhileUnread`), since its manifest's dates, an empty store's
/// while unread, say nothing of when the parts expire. A store read earlier in the same process (pi² was suspended, not
/// ended) is swept on the dates it read, locked or not: removing a file needs no unlock, so the run wipes what is due
/// rather than waiting. There is no lock check of the run's own: it would only hold back that second case.
///
/// iOS promises no time: a request says only *not before*. A run may come hours or days later, or never: not with
/// Background App Refresh off for pi² or for the phone, nor in Low Power Mode, nor when iOS judges the app little used,
/// and not after the person force-quits pi² from the app switcher. Then what stays is what there was before: the sweep
/// at the next launch, before Face ID, and at the next unlock while pi² still runs.
@MainActor
final class BackgroundSweep {
    /// The task's identifier, which `BGTaskSchedulerPermittedIdentifiers` in `iphone/Info.plist` lists.
    static let identifier = "dev.pi2.ios.sweep"
    /// The soonest a run is asked for. Not a limit iOS sets: a common value, and as iOS starts an app for a refresh when
    /// it chooses, asking sooner gains nothing.
    static let soonest: TimeInterval = 15 * 60
    /// How long a run that found the store unread (the phone locked since the launch) waits to try again. Sooner would
    /// mostly find it locked still; while pi² runs, the unlock itself sweeps (`PhoneStore.sweepWhenUnlocked`).
    static let retryWhileUnread: TimeInterval = 60 * 60

    private let scheduler: any SweepScheduling
    private let store: PhoneStore
    private let swept: @MainActor (Set<StorePart>) -> Void
    private let now: @MainActor () -> Date
    private let notifications: NotificationCenter
    private let log = Logger(subsystem: "dev.pi2.ios", category: "sweep")
    private var leaving: (any NSObjectProtocol)?

    /// - Parameter swept: told what each run wiped, as the launch tells `PhoneSurfaces`.
    init(
        store: PhoneStore,
        swept: @escaping @MainActor (Set<StorePart>) -> Void,
        scheduler: any SweepScheduling = SystemSweepScheduler(),
        now: @escaping @MainActor () -> Date = { Date() },
        notifications: NotificationCenter = .default
    ) {
        self.store = store
        self.swept = swept
        self.scheduler = scheduler
        self.now = now
        self.notifications = notifications
    }

    /// Registers the task with iOS and follows pi² to the background, to schedule it there. Call it once, at launch,
    /// before the launch ends: a second registration of the same identifier, or one after the launch, raises an
    /// exception and ends the app. The scheduler keeps the handler, and with it this object, for as long as the app runs.
    @discardableResult
    func register() -> Bool {
        let registered = scheduler.register(Self.identifier) { run in self.run(run) }
        if !registered { log.error("The background sweep could not be registered.") }
        leaving = notifications.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.schedule() }
        }
        return registered
    }

    /// Asks iOS for the next run, or takes back the one asked for while the store keeps nothing that could expire. A
    /// store not read yet is asked about again in `retryWhileUnread`.
    func schedule() {
        guard store.isRead else {
            submit(now().addingTimeInterval(Self.retryWhileUnread))
            return
        }
        guard let date = Self.nextRun(manifest: store.manifest, has: store.folder.has, now: now()) else {
            scheduler.cancel(Self.identifier)
            return
        }
        submit(date)
    }

    /// A run iOS started: the sweep, then the next run asked for from what the sweep left.
    func run(_ run: any SweepRun) {
        let parts = store.sweep()
        swept(parts)
        if !parts.isEmpty {
            log.notice("The background sweep wiped: \(parts.map(\.rawValue).sorted().joined(separator: ", "), privacy: .public)")
        }
        let read = store.isRead
        if !read { log.notice("The background sweep found the store unread, the phone locked: it asks again later.") }
        schedule()
        run.completed(success: read)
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
            // (Whether Low Power Mode makes it fail too is not documented: either way no run comes while it is on.)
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
