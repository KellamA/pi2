import CryptoKit
import Foundation
import Observation
import PiModels
import os
import RemoteKit
import UIKit

/// The phone's store (docs/iphone.md 3.6, 12.1: P23's): what the phone keeps of its Mac between launches, and nothing
/// else. One folder in the app's container (`StoreFolder`), protected, out of backups, holding:
///
/// | File | What | Sealed | Kept |
/// |---|---|---|---|
/// | `manifest.json` | the version, dates for expiry, the highest state number shown | no: dates and a number | while paired |
/// | `cache.sealed` | the last state the Mac sent, its newest conversations, and the phone's Dashboard choice (`StateCache`) | with the cache key | until 7 days without the Mac |
/// | `outbox.sealed` | what the person wrote that the Mac has not taken (`OutboxItem`) | with the cache key | until taken, removed, or 7 days untouched |
/// | `notices.sealed` | what the notification extension kept for the current pairing (`PushInbox.Entry`) | with the cache key | newest 200, up to 7 days old |
/// | `memory.sealed` | the relay mailbox's item memory: the ids of the Mac's items taken and kept, and when (`RelayItemMemory`) | with the cache key | until 25 hours after it was last written |
///
/// **The cache key behind the session.** The sealed parts open only with the cache key (`StoreSeal`), which `Keys/`
/// reads under the authentication context Face ID evaluated for the session: `open(key:)` when the session opens,
/// `close()` when it ends, which forgets the key and everything read with it. No key is stored here.
///
/// **Wiped**: by `wipe(_:)`, in one call that leaves no file of the store behind, on unpairing, on a revocation signed
/// by the Mac, and on the person's request; and by `sweep()`, at every launch and return to the foreground, once seven
/// days pass without the Mac. Deleting the app deletes its container, and the store with it.
///
/// **`notices.sealed` and the version.** It came without raising the store's version (`StoreMigrations.current`), as
/// chosen (#1231): a raised version would make a build put back to an older one wipe the whole store, the Outbox not yet
/// sent with it. Such a build neither reads nor sweeps `notices.sealed`, which stays sealed with the cache key until the
/// store is wiped, and drops `newestNoticeAt` when it writes the manifest; back on this build, a notices file with no
/// date is swept at the first launch. The notices are a copy of what the Mac's mailbox holds, so losing them loses no need.
/// `memory.sealed` came the same way (#1254, item 28), with `itemMemoryAt`: losing it only lets the relay hand over
/// again, once, items the phone applies so that a repeat changes nothing.
///
/// **The mailbox's item memory** (`itemMemory`, #1254, item 28): what `PhoneMailbox` took from the relay's mailbox and
/// kept, so that the relay handing an item over again, after a relaunch too, is dropped (remotekit.md). Read with the
/// other parts as the store opens, forgotten as it closes, and written at once by `setItemMemory(_:)`, which the
/// mailbox calls after what it kept is written and before the take is acknowledged. It goes with every wipe, and the
/// sweep removes it once it was last written 25 hours ago (`RelayItemMemory.keptFor`), when it remembers nothing the
/// relay could still hand over.
///
/// Nothing the store is given is kept in the clear: `StoreInTheClearTests`, the owner's, holds every way in to that.
///
/// **Unread while the phone is locked** (#1240). Every file of the store is `NSFileProtectionComplete`, so a launch iOS
/// makes in the background while the phone is locked, or before its first unlock (a background push, an app refresh
/// task, prewarming), finds the manifest there and cannot read it. Such a store is not wiped as one this build cannot
/// read: it stays `isRead == false`, with no plan made, and nothing is wiped or written while it is (`sweep()` answers
/// nothing, `open(key:)` does not open). The first call that finds the phone unlocked reads it: `sweep()`, which the
/// app calls at every return to the foreground and when protected data becomes available
/// (`sweepWhenUnlocked(center:_:)`), or `open(key:)`. The seven days are then counted from the manifest's dates as at
/// any launch. Keys/ guards the same case at the first launch (`PhoneKeys.removeLeftoversAtFirstLaunch`).
///
/// No manifest at all, while the phone is locked, is left unread the same way (#1246): a locked phone might not list the
/// folder's names either, and a store taken for a new one would then have its parts wiped as dateless at the unlock.
/// Nor is no manifest in a folder whose names do not list, locked or not (#1254): it waits as a manifest that cannot be
/// read does, below, since a phone that has just locked may still say it is unlocked.
///
/// A store the read wipes as one this build cannot read is reported as every part wiped, as it happens, so the widgets'
/// file of the same pairing goes with it (`PhoneSurfaces.swept`, #1254), and nothing made after the wipe: to the
/// `swept` given to `sweepWhenUnlocked`, or, for the launch's own read, by the launch's first `sweep()`.
///
/// What is there and cannot be read while the phone is *unlocked* is a store this build cannot read, and is wiped, but
/// not at once: the read is tried once more first, so that a phone unlocked between the read and the look at the lock is
/// not taken for a broken store, and the wipe waits until the store has stayed unreadable with the phone unlocked for
/// `unreadableWait` unbroken (#1246, #1254), so that a phone that has just locked, and still says unlocked, is not taken
/// for one either. The minute is measured on the time since the system started, sleep included (`CLOCK_MONOTONIC_RAW`),
/// which a change of the clock does not move, and the first sighting is forgotten whenever the phone is seen locked (a
/// read that finds protected data unavailable, or `protectedDataWillBecomeUnavailable`), as it is unlocked
/// (`protectedDataDidBecomeAvailable`), and when a read succeeds. Meanwhile pi² goes on without its store, and says why:
/// `cannotReadUnlocked` is true, for a screen to read, and the log says so at the first sighting (#1254).
///
/// A sighting made just before the process was suspended is not forgotten for the suspension alone (#1254, items 37 and
/// 57): a resumed process comes back through a path of its own (the foreground's `sweep()`, a background push's handler,
/// the app refresh task's), but none says whether the phone locked meanwhile, and the notices of a lock and an unlock
/// that came meanwhile are not delivered to it; forgetting the sighting at every resume would start the minute again at
/// each visit, and a store that truly cannot be read would almost never be wiped. What it does forget is a sighting
/// more than `unreadableGap` (two minutes) before the next (#1254, item 54): a process that was not there to see it
/// cannot say the phone stayed unlocked between them, so the minute starts again from the later one, and a process
/// suspended after one sighting and woken much later, in the lag after a later lock, wipes nothing. Sightings come at
/// most `unreadableRetry` (20 seconds) apart while the app runs, since the store reads itself again that often while it
/// is there and unreadable with the phone unlocked: so a store that truly cannot be read is still wiped a minute after
/// it is first seen, with the phone unlocked and pi² running all that time, and the minute starts again only across a
/// time pi² did not run. The clock counts sleep, so that a night asleep is not taken for a moment's gap.
///
/// **A store read, then the phone locked.** `open(key:)` reads every sealed part before it takes any: one that is there
/// and cannot be read with the phone locked (looked at after the reads) leaves the store closed, so an empty cache or
/// Outbox is never taken for what the file holds and written over it (#1254). Parts it wipes as sealed with another
/// key are reported to the `swept` given to `sweepWhenUnlocked`, as a read's wipe is.
@MainActor
@Observable
final class PhoneStore {
    /// How long the store keeps the Mac's state without hearing from it (decision 31).
    static let keptWithoutMac: TimeInterval = 7 * 86_400
    /// How long the cache waits to be written after it changes: the engine sends many lines a second while an answer
    /// streams, and the cache need not be written for each.
    static let cacheDelay: Duration = .seconds(2)

    static let cacheFile = "cache.sealed"
    static let outboxFile = "outbox.sealed"
    static let noticesFile = "notices.sealed"
    static let memoryFile = "memory.sealed"

    /// Why the store was wiped.
    enum Wipe: String, Sendable {
        /// The person unpaired this iPhone (its Settings, or pairing with another Mac).
        case unpaired
        /// The Mac said, signed by its identity key, that this phone is revoked.
        case revoked
        /// The person asked for the store to be emptied.
        case asked
        /// Seven days passed without the Mac.
        case expired
        /// The store could not be read: written by another build, or sealed with a cache key that is gone (Face ID was
        /// enrolled again, which makes a new one).
        case unreadable
    }

    let folder: StoreFolder
    @ObservationIgnored private let now: @MainActor () -> Date
    /// Whether the store's files can be read now: `UIApplication.isProtectedDataAvailable`, or a test's.
    @ObservationIgnored private let protectedDataAvailable: @MainActor () -> Bool
    @ObservationIgnored private let log = Logger(subsystem: "dev.pi2.ios", category: "store")
    /// The time since the system started, sleep included, which a change of the clock does not move: what
    /// `unreadableWait` and `unreadableGap` are measured on (#1254).
    @ObservationIgnored private let uptime: @MainActor () -> TimeInterval
    /// How long after a sighting of the store unreadable with the phone unlocked it is read again, while the app runs.
    @ObservationIgnored private let unreadableRetry: Duration
    /// The read that `unreadableRetry` makes, while one waits.
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private var unlockObserver: (any NSObjectProtocol)?
    @ObservationIgnored private var lockObserver: (any NSObjectProtocol)?
    /// When, in `uptime`, a read first found the store unreadable with the phone unlocked, in the spell unlocked that
    /// is going on: the wipe waits until `unreadableWait` after it. Forgotten whenever the phone is seen locked (a read
    /// that finds protected data unavailable, `protectedDataWillBecomeUnavailable`), as it is unlocked again
    /// (`protectedDataDidBecomeAvailable`), and when a read succeeds (#1254); begun again by a sighting more than
    /// `unreadableGap` after the last (#1254, item 54). Observed, for `cannotReadUnlocked`.
    private var unreadableSince: TimeInterval?
    /// When, in `uptime`, the store was last seen unreadable with the phone unlocked: a sighting more than
    /// `unreadableGap` after it starts the minute again (#1254, item 54). Forgotten with `unreadableSince`.
    @ObservationIgnored private var unreadableLast: TimeInterval?
    /// Where a wipe the read makes, of a store this build cannot read, is reported as it happens: the `swept` given to
    /// `sweepWhenUnlocked`, which the app calls once, at launch, just after its first sweep (#1254).
    @ObservationIgnored private var report: (@MainActor @Sendable (Set<StorePart>) -> Void)?
    /// Every part, after the read wiped the store as one this build cannot read, before there is a `report` to hand it
    /// to (the launch's own read): what it held is not known, so all of it counts as wiped, and the widgets' file goes
    /// with it (`PhoneSurfaces.swept`, #1254). The launch's first `sweep()` returns it.
    @ObservationIgnored private var wipedUnread: Set<StorePart> = []

    /// How long a manifest that cannot be read with the phone unlocked is left before it is wiped as unreadable: past any
    /// lag between the phone locking and `isProtectedDataAvailable` saying so (#1246).
    static let unreadableWait: TimeInterval = 60
    /// How far apart two sightings of the store unreadable may be and still count as one spell unlocked (#1254, item 54).
    /// Twice the minute: past the 20 seconds between the reads the store makes itself while the app runs
    /// (`defaultUnreadableRetry`), with room for a main actor held up, and past the minute itself, so that sightings at
    /// either end of it still wipe. No longer, since all it lets through is a process suspended after one sighting and
    /// woken within it, in the lag after another lock: the shorter, the rarer that is.
    static let unreadableGap: TimeInterval = 120
    /// How long the store waits, while the app runs, to read itself again after a sighting that wiped nothing.
    static let defaultUnreadableRetry: Duration = .seconds(20)

    /// Darwin's raw continuous clock counts sleep (unlike `CLOCK_UPTIME_RAW`) and ignores wall clock adjustments.
    /// In seconds, so a process suspended overnight sees the night go by.
    static func timeSinceBoot(readNanoseconds: (clockid_t) -> UInt64 = clock_gettime_nsec_np) -> TimeInterval {
        TimeInterval(readNanoseconds(CLOCK_MONOTONIC_RAW)) / 1_000_000_000
    }

    /// What is unsealed: read at once, at every launch, or once the phone is unlocked (`isRead`). A new store's while
    /// unread, which nothing writes.
    private(set) var manifest: StoreManifest
    /// Whether the manifest has been read (or the store made new or wiped): false after a launch while the phone was
    /// locked, until a call finds it unlocked. While false nothing is wiped, opened or written.
    private(set) var isRead = false
    /// Whether the store is open: the session's cache key was given, and the sealed parts read.
    private(set) var isOpen = false
    /// The last state the Mac sent. Empty while closed.
    @ObservationIgnored private(set) var cache = StateCache()
    /// Wiping an open cache must also take its records off a screen that was drawing them out of reach.
    private var cacheWipes = 0
    /// Pending Dashboard edits are scoped to this lifetime of the cache as well as to the pairing.
    var dashboardGeneration: Int { cacheWipes }
    private var dashboardRevision = 0
    private var dashboardPairing: String?
    private var dashboardEdits: DashboardEdits?

    typealias DashboardEdit = (inout DashboardProjectChoice) -> Void

    private struct DashboardEdits {
        let pairing: String
        var edits: [DashboardEdit] = []

        func applying(to choice: DashboardProjectChoice) -> DashboardProjectChoice {
            edits.reduce(into: choice) { choice, edit in edit(&choice) }
        }
    }

    /// What the person wrote that the Mac has not taken, oldest first. Empty while closed.
    private(set) var outbox: [OutboxItem] = []
    /// Notices from the extension, oldest first. Empty while closed. Not a source of notification action authority.
    private(set) var notices: [PushInbox.Entry] = []
    /// The relay mailbox's item memory, as last kept (`setItemMemory(_:)`, #1254, item 28). Empty while closed.
    @ObservationIgnored private(set) var itemMemory = RelayItemMemory()
    /// Why the store was last wiped, while this launch lasts, for a screen that says so.
    private(set) var lastWipe: Wipe?
    /// Whether the store is there and cannot be read with the phone unlocked: pi² goes on without it (no last state, no
    /// Outbox: `open(key:)` does not open it) until a read succeeds, or until it has stayed so for `unreadableWait`
    /// unbroken and is wiped as one this build cannot read. For a screen that says why the Outbox cannot keep anything
    /// (#1254). False while the phone is locked, which is the usual reason a store is not read.
    var cannotReadUnlocked: Bool { !isRead && unreadableSince != nil }

    @ObservationIgnored private var key: SymmetricKey?
    @ObservationIgnored private var pendingCache: Task<Void, Never>?
    @ObservationIgnored private var cacheDirty = false

    /// Reads the manifest and brings the folder to this build's version, or wipes what is not a store this build reads;
    /// while the phone is locked, leaves it unread (`isRead`). Needs no key.
    init(
        folder: StoreFolder = .standard,
        now: @escaping @MainActor () -> Date = { Date() },
        protectedDataAvailable: @escaping @MainActor () -> Bool = { UIApplication.shared.isProtectedDataAvailable },
        uptime: @escaping @MainActor () -> TimeInterval = { PhoneStore.timeSinceBoot() },
        unreadableRetry: Duration = PhoneStore.defaultUnreadableRetry
    ) {
        self.folder = folder
        self.now = now
        self.protectedDataAvailable = protectedDataAvailable
        self.uptime = uptime
        self.unreadableRetry = unreadableRetry
        manifest = StoreManifest()
        read()
    }

    /// Reads the manifest, if it is not read yet, and makes the plan for what it found. Answers whether it is read.
    @discardableResult
    private func read() -> Bool {
        guard !isRead else { return true }
        var found = StoreManifest.find(folder)
        if found == .cannotRead || found == .none {
            // Looked at after the read, so that a phone that locked during it counts as locked. No manifest is not
            // believed while locked either: the folder's names may not list then (#1246).
            guard protectedDataAvailable() else {
                // Seen locked: an unreadable spell begins again from the next sighting unlocked.
                forgetUnreadable()
                log.notice("The store cannot be read while the phone is locked: it is read once it is unlocked.")
                return false
            }
            // Unlocked now: once more, in case it was unlocked between the read and the look.
            found = StoreManifest.find(folder)
        }
        // No manifest that reads: what else the folder holds decides between a new store and one to wipe, so it must
        // list. One that does not is not taken for an empty one, which would leave its parts dateless, to be wiped as
        // expired at the next sweep (#1254): it waits as a manifest that cannot be read does, the phone having just
        // locked perhaps, and is then wiped as one.
        var names: [String]? = []
        if case .manifest = found {} else {
            names = folder.listing()
            if names == nil { found = .cannotRead }
        }
        if found == .cannotRead {
            // Still unreadable with the phone unlocked: wiped as a store this build cannot read, but only once it has
            // stayed so for `unreadableWait` unbroken, on a clock that does not jump, past a lock the phone does not say
            // yet (#1246, #1254). Asked again here, as a folder that does not list comes this way unasked.
            guard protectedDataAvailable() else {
                forgetUnreadable()
                log.notice("The store cannot be read while the phone is locked: it is read once it is unlocked.")
                return false
            }
            let at = uptime()
            // Far from the last sighting: nothing says the phone stayed unlocked between the two, so the minute starts
            // again from this one (#1254, item 54). Measured from the last sighting, not the first, so that sightings
            // that come steadily never start it again.
            if let last = unreadableLast, at - last > Self.unreadableGap {
                unreadableSince = nil
                log.notice("The store was last seen unreadable \(Int(at - last), privacy: .public) s ago: its minute unlocked starts again.")
            }
            unreadableLast = at
            let since = unreadableSince ?? at
            if unreadableSince == nil {
                unreadableSince = since
                log.error("The store cannot be read with the phone unlocked: pi² goes on without it, with no last state and no Outbox, until it reads, or until it has stayed so for a minute unlocked, when it is wiped and starts again empty.")
            }
            let waited = at - since
            guard waited >= Self.unreadableWait else {
                log.notice("The store still cannot be read with the phone unlocked, \(Int(waited), privacy: .public) s of the \(Int(Self.unreadableWait), privacy: .public) before it is wiped.")
                readAgainSoon()
                return false
            }
        }
        forgetUnreadable()
        let readManifest: StoreManifest? = if case .manifest(let manifest) = found { manifest } else { nil }
        isRead = true
        manifest = readManifest ?? StoreManifest()
        let plan = names.map { StoreMigrations.plan(readManifest, names: $0) } ?? .discard("The store's folder cannot be listed.")
        switch plan {
        case .fresh:
            break
        case .upToDate:
            if manifest.clampItemMemoryDate(to: now()) {
                // Keep the first clamp across relaunches, rather than giving the memory another 25 hours each time.
                do { try manifest.write(folder) } catch {
                    log.error("The store could not save the corrected item memory date.")
                }
            }
        case .migrate(let version):
            do {
                try StoreMigrations.migrate(folder, from: version)
                manifest.version = StoreMigrations.current
                _ = manifest.clampItemMemoryDate(to: now())
                try manifest.write(folder)
            } catch {
                wipeUnread(because: error.localizedDescription)
            }
        case .discard(let why):
            wipeUnread(because: why)
        }
        return true
    }

    /// Wipes the store as one this build cannot read, and reports it as it happens (#1254), so that the report clears
    /// nothing made after the wipe: to `report`, or, before the launch has given one, to the launch's first `sweep()`.
    private func wipeUnread(because why: String) {
        wipe(.unreadable, because: why)
        let parts = Set(StorePart.allCases)
        if let report { report(parts) } else { wipedUnread = parts }
    }

    /// Forgets a sighting of the store unreadable with the phone unlocked, and the read again it was waiting for.
    private func forgetUnreadable() {
        unreadableSince = nil
        unreadableLast = nil
        retry?.cancel()
        retry = nil
    }

    /// Reads the store again `unreadableRetry` from now, if nothing has read it meanwhile, so that while the app runs a
    /// store unreadable with the phone unlocked is seen steadily, and wiped once its minute is up, whether or not the
    /// person leaves pi² and comes back (#1254, item 54). A process suspended meanwhile reads when it is resumed, which
    /// then counts as a sighting after a gap. What the read wipes is reported as a read's wipe always is (`wipeUnread`);
    /// what the sweep after it wipes as seven days old goes to `report` too, or, before there is one, to the launch's
    /// first `sweep()`.
    private func readAgainSoon() {
        guard retry == nil else { return }
        let wait = unreadableRetry
        retry = Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled, let self else { return }
            self.retry = nil
            guard !self.isRead, self.unreadableSince != nil else { return }
            let expired = self.sweepDue()
            guard !expired.isEmpty else { return }
            if let report = self.report { report(expired) } else { self.wipedUnread.formUnion(expired) }
        }
    }

    /// Sweeps each time protected data becomes available (the phone is unlocked), handing what was wiped to `swept`: a
    /// store a locked launch could not read is read then, and the seven days counted at once (#1240). From now on a
    /// wipe of a store this build cannot read is handed to `swept` as it happens, `open(key:)`'s too (#1254). A lock
    /// forgets a sighting of the store unreadable, and so does an unlock (`unreadableSince`). The app calls it once, at
    /// launch, after its first sweep.
    func sweepWhenUnlocked(center: NotificationCenter = .default, _ swept: @escaping @MainActor @Sendable (Set<StorePart>) -> Void) {
        report = swept
        if !wipedUnread.isEmpty {
            let parts = wipedUnread
            wipedUnread = []
            swept(parts)
        }
        if let unlockObserver { center.removeObserver(unlockObserver) }
        if let lockObserver { center.removeObserver(lockObserver) }
        unlockObserver = center.addObserver(forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.forgetUnreadable()
                swept(self.sweep())
            }
        }
        lockObserver = center.addObserver(forName: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.forgetUnreadable() }
        }
    }

    // MARK: - Dates

    /// When the phone last heard from its Mac: the date beside the last state.
    var lastHeard: Date? { manifest.lastHeard }

    /// The Mac was heard from at `date`: any line from it, on any path. Kept with the next write of the cache. Only in
    /// an open session, the only time the phone hears from its Mac (every channel attaches under Face ID, 4.3).
    func heard(at date: Date? = nil) {
        guard isOpen else { return }
        let date = date ?? now()
        if (manifest.lastHeard ?? .distantPast) < date { manifest.lastHeard = date }
        cacheDirty = true
        scheduleCache()
    }

    /// Wipes what has gone seven days without the Mac: the cache once the Mac has not been heard from for seven days,
    /// the notices once their newest is seven days old, and the Outbox once it has not changed for seven days; and the
    /// mailbox's item memory once it was last written 25 hours ago, when it remembers nothing a relay could still hand
    /// over (#1254, item 28). Needs no key, so the session's owner calls it at every
    /// launch and every return to the foreground, before Face ID. Returns what it wiped.
    ///
    /// A store not read yet is read first; while it cannot be (the phone is locked), nothing is wiped: its dates are
    /// not known, and a part without them would be taken for one seven days old. A store the read wiped as one this
    /// build cannot read before `sweepWhenUnlocked` gave a `report` (the launch's own read) is returned by the first
    /// sweep after, as every part wiped (#1254); one after it goes to the `report` as it happens.
    @discardableResult
    func sweep() -> Set<StorePart> {
        // The read, within, may wipe the store: asked first.
        let due = sweepDue()
        let wiped = due.union(wipedUnread)
        wipedUnread = []
        return wiped
    }

    /// What `sweep()` wipes as seven days old, without what the read wiped.
    @discardableResult
    private func sweepDue() -> Set<StorePart> {
        guard read() else { return [] }
        let limit = now().addingTimeInterval(-Self.keptWithoutMac)
        let hasCache = folder.has(Self.cacheFile) || cache.hasContents
        let hasOutbox = folder.has(Self.outboxFile) || !outbox.isEmpty
        let hasNotices = folder.has(Self.noticesFile) || !notices.isEmpty
        let hasMemory = folder.has(Self.memoryFile) || itemMemory.count > 0
        let memoryLimit = now().addingTimeInterval(-TimeInterval(RelayItemMemory.keptFor) / 1_000)
        var wiped: Set<StorePart> = []
        // A part with no date has nothing to wait for.
        if hasCache, (manifest.lastHeard ?? .distantPast) < limit { wiped.insert(.cache) }
        if hasOutbox, (manifest.outboxChangedAt ?? .distantPast) < limit { wiped.insert(.outbox) }
        if hasNotices, (manifest.newestNoticeAt ?? .distantPast) < limit { wiped.insert(.notices) }
        if hasMemory, (manifest.itemMemoryAt ?? .distantPast) < memoryLimit { wiped.insert(.memory) }
        guard !wiped.isEmpty else { return [] }
        if (!hasCache || wiped.contains(.cache)) && (!hasOutbox || wiped.contains(.outbox))
            && (!hasNotices || wiped.contains(.notices)) && (!hasMemory || wiped.contains(.memory)) {
            // Nothing would be left: the whole store goes, its folder too.
            wipe(.expired)
            return wiped
        }
        if wiped.contains(.cache) {
            cache = StateCache()
            dashboardEdits = nil
            cacheWipes += 1
            cacheDirty = false
            try? folder.remove(Self.cacheFile)
            manifest.shownState = nil
            try? manifest.write(folder)
            log.notice("The cache was wiped: seven days without the Mac.")
        }
        if wiped.contains(.outbox) {
            outbox = []
            try? folder.remove(Self.outboxFile)
            manifest.outboxChangedAt = nil
            try? manifest.write(folder)
            log.notice("The Outbox was wiped: seven days untouched.")
        }
        if wiped.contains(.notices) {
            notices = []
            try? folder.remove(Self.noticesFile)
            manifest.newestNoticeAt = nil
            try? manifest.write(folder)
        }
        if wiped.contains(.memory) {
            itemMemory = RelayItemMemory()
            try? folder.remove(Self.memoryFile)
            manifest.itemMemoryAt = nil
            try? manifest.write(folder)
        }
        return wiped
    }

    // MARK: - Opening

    /// What opening found.
    struct Opened: Equatable, Sendable {
        /// Parts that could not be read with this key, and were wiped.
        var unreadable: Set<StorePart> = []
    }

    /// Opens the store with the session's cache key and folds in what the extension kept for the current pairing.
    /// A part sealed with another key (made anew when Face ID is enrolled again) cannot be read and is wiped, and
    /// reported to the `swept` given to `sweepWhenUnlocked` as it is (#1254). A store that still cannot be read (the
    /// phone locked again as Face ID opened the session, or a store unreadable with it unlocked, `cannotReadUnlocked`)
    /// is not opened, and neither is one read earlier whose parts do not read now with the phone locked (#1254): nothing
    /// is then written over what was not read, and the Outbox keeps nothing.
    @discardableResult
    func open(key: SymmetricKey, noticePairing: String? = nil, pushInbox: PushInbox? = nil) -> Opened {
        // What the read wipes here is reported as it happens (`wipeUnread`). One held for want of a `report` is not handed
        // to a later `sweep()`, which would then clear what the session makes after the wipe (#1254).
        sweepDue()
        if !wipedUnread.isEmpty {
            wipedUnread = []
            log.notice("The store's wipe as unreadable had no one to report it to as the store opened.")
        }
        guard isRead else {
            if cannotReadUnlocked {
                log.error("The store was not opened: it cannot be read with the phone unlocked, so pi² goes on without it for now.")
            } else {
                log.notice("The store was not opened: the phone is locked.")
            }
            return Opened()
        }
        // Every part read before any is taken: a store read while the phone was unlocked, which has locked since, has
        // parts there that do not read, and taken for empty they would be written over by the next write, the Outbox
        // with only what is added next (#1254). Whether it is locked is looked at after the reads, as `read()` does.
        let cacheFound = folder.load(Self.cacheFile)
        let outboxFound = folder.load(Self.outboxFile)
        let noticesFound = folder.load(Self.noticesFile)
        let memoryFound = folder.load(Self.memoryFile)
        if [cacheFound, outboxFound, noticesFound, memoryFound].contains(.unreadable), !protectedDataAvailable() {
            log.notice("The store was not opened: the phone has locked since it was read.")
            return Opened()
        }
        // With the phone saying it is unlocked, a part that is there and did not read is taken as empty, as before. A phone
        // just locked that still says unlocked (the lag #1246 allows for) makes that wrong, so the log names each such
        // part, by its name alone (#1254, item 58).
        let found: [(StorePart, StoreFolder.Loaded)] = [
            (.cache, cacheFound), (.outbox, outboxFound), (.notices, noticesFound), (.memory, memoryFound),
        ]
        let unread = found.filter { $0.1 == .unreadable }.map(\.0.rawValue)
        if !unread.isEmpty {
            log.error("Parts of the store are there and could not be read with the phone unlocked, and are taken as empty: \(unread.joined(separator: ", "), privacy: .public)")
        }
        self.key = key
        isOpen = true
        var opened = Opened()
        if case .data(let data) = cacheFound {
            do {
                cache = try Self.decoder.decode(StateCache.self, from: StoreSeal.open(data, part: StorePart.cache.rawValue, version: manifest.version, key: key))
                cache.prune(at: now())
            } catch {
                opened.unreadable.insert(.cache)
                cache = StateCache()
                try? folder.remove(Self.cacheFile)
                manifest.shownState = nil
            }
        }
        if case .data(let data) = outboxFound {
            do {
                outbox = try Self.decoder.decode([OutboxItem].self, from: StoreSeal.open(data, part: StorePart.outbox.rawValue, version: manifest.version, key: key))
            } catch {
                opened.unreadable.insert(.outbox)
                outbox = []
                try? folder.remove(Self.outboxFile)
                manifest.outboxChangedAt = nil
            }
        }
        itemMemory = RelayItemMemory()
        if case .data(let data) = memoryFound {
            do {
                // Read strictly: every entry must be an item's writer and id, at most `RelayItemMemory.most` of them.
                itemMemory = try Self.decoder.decode(RelayItemMemory.self, from: StoreSeal.open(data, part: StorePart.memory.rawValue, version: manifest.version, key: key))
            } catch {
                // Lost, the memory only lets the relay hand over once more what the phone applies so that a repeat
                // changes nothing.
                opened.unreadable.insert(.memory)
                try? folder.remove(Self.memoryFile)
                manifest.itemMemoryAt = nil
            }
        }
        notices = []
        if let noticePairing {
            do {
                try openNotices(noticesFound, pairing: noticePairing, inbox: pushInbox, key: key, opened: &opened)
            } catch {
                log.error("The store could not merge the notification inbox.")
            }
        }
        // Use the same pairing tag as the store's sealed notices. Never adopt another pairing's choice or edits.
        if dashboardEdits?.pairing != noticePairing { dashboardEdits = nil }
        dashboardPairing = cacheFound == .unreadable ? nil : noticePairing
        dashboardRevision += 1
        flushDashboardEdits()
        if !opened.unreadable.isEmpty {
            lastWipe = .unreadable
            try? manifest.write(folder)
            log.notice("Parts of the store could not be opened with this cache key and were wiped: \(opened.unreadable.map(\.rawValue).sorted().joined(separator: ", "), privacy: .public)")
            // Reported as a read's wipe is, so the widgets' file of what the cache held goes with it (#1254). The app
            // gives `report` before any session opens.
            report?(opened.unreadable)
        }
        return opened
    }

    /// Ends the session's hold on the store: writes what waits, then forgets the key and everything read with it.
    func close() {
        saveNow()
        key = nil
        isOpen = false
        dashboardPairing = nil
        cache = StateCache()
        outbox = []
        notices = []
        itemMemory = RelayItemMemory()
    }

    // MARK: - Notices

    private func openNotices(
        _ found: StoreFolder.Loaded, pairing: String, inbox: PushInbox?, key: SymmetricKey, opened: inout Opened
    ) throws {
        let date = now()
        if found != .missing {
            // If protected data is unavailable, leave both copies alone and try at the next open.
            guard case .data(let data) = found else { return }
            let saved: [PushInbox.Entry]?
            do {
                let bytes = try StoreSeal.open(data, part: StorePart.notices.rawValue, version: manifest.version, key: key)
                saved = try Self.decoder.decode([PushInbox.Entry].self, from: bytes)
            } catch {
                opened.unreadable.insert(.notices)
                saved = nil
            }
            if let saved {
                notices = Self.mergeNotices(saved, pairing: pairing, at: date)
                if notices != saved {
                    try writeNotices(notices, key: key, at: date)
                } else if let newest = notices.last,
                          (manifest.newestNoticeAt ?? .distantPast) < Self.noticeExpiry(newest, at: date).addingTimeInterval(-1) {
                    // The sealed file was written and its date was not: write the date now. (A second's leeway, as the
                    // manifest keeps milliseconds.)
                    try writeNewestNoticeAt(Self.noticeExpiry(newest, at: date))
                }
            } else {
                try folder.remove(Self.noticesFile)
                manifest.newestNoticeAt = nil
            }
        }
        // Reached only once the store was read and opened, in a session Face ID opened (#1240): never while it is unread,
        // so nothing is taken from the inbox that the store did not keep. Whether the phone is unlocked is asked again,
        // as it may have locked since: a notice that cannot be opened is removed only while it is.
        try inbox?.take(pairing: pairing, unlocked: protectedDataAvailable()) { incoming in
            let merged = Self.mergeNotices(notices + incoming, pairing: pairing, at: date)
            if merged != notices { try writeNotices(merged, key: key, at: date) }
            notices = merged
        }
    }

    private static func noticeDate(_ notice: PushInbox.Entry) -> Date {
        Date(timeIntervalSince1970: TimeInterval(notice.at) / 1_000)
    }

    /// The date the notices' seven days are counted from: their newest's, never later than now.
    private static func noticeExpiry(_ newest: PushInbox.Entry, at date: Date) -> Date {
        min(noticeDate(newest), date)
    }

    private static func mergeNotices(_ entries: [PushInbox.Entry], pairing: String, at date: Date) -> [PushInbox.Entry] {
        let limit = date.addingTimeInterval(-keptWithoutMac)
        let latest = Int64((date.timeIntervalSince1970 * 1_000).rounded(.down))
        var byItem: [String: PushInbox.Entry] = [:]
        for var entry in entries where entry.pairing == pairing {
            // One dated ahead of the phone's clock is dated when it is taken (#1254), and keeps that date: its seven days
            // are counted from it, where the date written beside the notices would otherwise move to each open's.
            entry.at = min(entry.at, latest)
            guard noticeDate(entry) >= limit else { continue }
            // A retry may include items already written. Keep the newest copy, preferring the one already stored on ties.
            if let previous = byItem[entry.item], previous.at >= entry.at { continue }
            byItem[entry.item] = entry
        }
        return Array(byItem.values.sorted { ($0.at, $0.item) < ($1.at, $1.item) }.suffix(PushInbox.limit))
    }

    private func writeNotices(_ entries: [PushInbox.Entry], key: SymmetricKey, at date: Date) throws {
        if let newest = entries.last {
            let data = try StoreSeal.seal(Self.encoder.encode(entries), part: StorePart.notices.rawValue, version: manifest.version, key: key)
            // The sealed file first, then its date (#1231). If the date is not written, the manifest keeps the older one
            // (or none), which only makes the file expire sooner, the inbox keeps its files for the next open to take
            // again, and that open writes the date.
            try folder.write(data, as: Self.noticesFile)
            try writeNewestNoticeAt(Self.noticeExpiry(newest, at: date))
        } else {
            try folder.remove(Self.noticesFile)
            manifest.newestNoticeAt = nil
            try manifest.write(folder)
        }
    }

    private func writeNewestNoticeAt(_ date: Date) throws {
        var next = manifest
        next.newestNoticeAt = date
        try next.write(folder)
        manifest = next
    }

    // MARK: - The Dashboard's choice (inside the cache seal)

    func dashboardProjects(for pairing: String) -> DashboardProjectChoice {
        _ = dashboardRevision
        _ = cacheWipes
        let saved = isOpen && dashboardPairing == pairing && cache.dashboard?.pairing == pairing
            ? cache.dashboard?.choice : nil
        let choice = saved ?? DashboardProjectChoice()
        return dashboardEdits?.pairing == pairing ? dashboardEdits?.applying(to: choice) ?? choice : choice
    }

    func editDashboardProjects(for pairing: String, generation: Int, _ edit: @escaping DashboardEdit) {
        guard generation == cacheWipes, !isOpen || dashboardPairing == nil || dashboardPairing == pairing else { return }
        if dashboardEdits?.pairing != pairing { dashboardEdits = DashboardEdits(pairing: pairing) }
        dashboardEdits?.edits.append(edit)
        flushDashboardEdits()
    }

    /// Apply only the person's explicit edits once the old choice can be read. The cache needs a real last-heard date
    /// for expiry, so edits on a store that has not heard its Mac yet stay in memory.
    private func flushDashboardEdits() {
        guard let key, isOpen, let pairing = dashboardPairing, dashboardEdits?.pairing == pairing,
              manifest.lastHeard != nil else { return }
        let choice = dashboardProjects(for: pairing)
        var next = cache
        next.dashboard = .init(pairing: pairing, choice: choice)
        if next.dashboard != cache.dashboard {
            do {
                try manifest.write(folder)
                try writeCache(next, key: key)
                cache = next
                dashboardRevision += 1
            } catch {
                // Keep the edits for the next attempt. Do not replace the in-memory saved choice on a failed write.
                log.error("The store could not write the Dashboard choice.")
                return
            }
        }
        dashboardEdits = nil
    }

    // MARK: - The cache

    /// Takes the engine's lines (whole lines, each ending with a line break, or several) as the Mac sent them.
    func take(lines: Data) {
        let date = now()
        if isOpen {
            let dashboard = cache.dashboard
            for line in lines.split(separator: 0x0A, omittingEmptySubsequences: true) {
                cache.take(Data(line), at: date)
            }
            if cache.dashboard != dashboard { dashboardRevision += 1 }
        }
        let firstHeard = manifest.lastHeard == nil
        heard(at: date)
        if firstHeard { flushDashboardEdits() }
    }

    /// The last records the Mac sent for an already-kept conversation. The view reads this only out of reach.
    func presentations(in id: Int) -> [String: PresentationRecord] {
        _ = cacheWipes
        return isOpen ? cache.presentations(in: id) : [:]
    }

    /// Keeps a successful list read against the existing cache seal, expiry, and conversation limit.
    func keepPresentations(_ records: [String: PresentationRecord], in id: Int) {
        guard isOpen, cache.keepPresentations(records, in: id) else { return }
        heard()
    }

    /// A state's number from the Mac (5.3): true when it is newer than any shown, or the same, and so may be shown;
    /// false when it is older, and must be refused.
    func takeState(number: Int64) -> Bool {
        guard isOpen else { return false }
        if let shown = manifest.shownState, number < shown { return false }
        if manifest.shownState != number {
            manifest.shownState = number
            try? manifest.write(folder)
        }
        return true
    }

    // MARK: - The Outbox's storage (Outbox/ decides what goes in it)

    /// Replaces the Outbox and writes it at once: what the person wrote is never left to a timer.
    func setOutbox(_ items: [OutboxItem]) throws {
        guard let key else { throw StoreError("Open pi² with Face ID first.") }
        let data = try StoreSeal.seal(Self.encoder.encode(items), part: StorePart.outbox.rawValue, version: manifest.version, key: key)
        if items.isEmpty {
            try folder.remove(Self.outboxFile)
        } else {
            try folder.write(data, as: Self.outboxFile)
        }
        outbox = items
        manifest.outboxChangedAt = now()
        try manifest.write(folder)
    }

    // MARK: - The mailbox's item memory (Connection/'s `PhoneMailbox` decides what goes in it)

    /// Keeps the relay mailbox's item memory, sealed, and writes it at once (#1254, item 28): `PhoneMailbox` calls it
    /// once what a take kept is written, and before the take is acknowledged, so that a relaunch remembers what was
    /// kept. Throws, keeping nothing new in memory either, while the store is closed or when the memory or its date
    /// cannot be written: the take then acknowledges nothing, and the relay hands its items over again.
    ///
    /// The memory first, then its date: a date not written leaves the older one (or none), which only makes the sweep
    /// take the memory sooner.
    func setItemMemory(_ memory: RelayItemMemory) throws {
        guard let key, isOpen else { throw StoreError("Open pi² with Face ID first.") }
        let data = try StoreSeal.seal(Self.encoder.encode(memory), part: StorePart.memory.rawValue, version: manifest.version, key: key)
        try folder.write(data, as: Self.memoryFile)
        var next = manifest
        next.itemMemoryAt = now()
        try next.write(folder)
        manifest = next
        itemMemory = memory
    }

    // MARK: - Writing

    /// Writes the cache and the manifest now, if they changed: when the app leaves the foreground, and before the
    /// session closes.
    func saveNow() {
        pendingCache?.cancel()
        pendingCache = nil
        guard cacheDirty else { return }
        cacheDirty = false
        do {
            if let key, isOpen, cache.hasContents { try writeCache(cache, key: key) }
            try manifest.write(folder)
        } catch {
            log.error("The store could not write the cache: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func writeCache(_ cache: StateCache, key: SymmetricKey) throws {
        let data = try StoreSeal.seal(Self.encoder.encode(cache), part: StorePart.cache.rawValue, version: manifest.version, key: key)
        try folder.write(data, as: Self.cacheFile)
    }

    private func scheduleCache() {
        guard pendingCache == nil else { return }
        pendingCache = Task { [weak self] in
            try? await Task.sleep(for: Self.cacheDelay)
            guard !Task.isCancelled, let self else { return }
            self.pendingCache = nil
            self.saveNow()
        }
    }

    // MARK: - Wiping

    /// Wipes the store: every file of it, the folder itself, and what was read into memory, in one call. Returns the
    /// Outbox's items that had not been taken, so that a revocation can show what was not sent before it is gone (3.6):
    /// they are no longer on disk, only in what this returns. Unpaired or revoked, the store is also closed, so nothing
    /// more is written for the pairing; otherwise a session that had it open keeps it open, empty.
    @discardableResult
    func wipe(_ reason: Wipe) -> [OutboxItem] {
        wipe(reason, because: nil)
    }

    @discardableResult
    private func wipe(_ reason: Wipe, because why: String?) -> [OutboxItem] {
        let unsent = outbox
        if reason == .revoked || reason == .unpaired {
            // Nothing more is kept for this pairing, even if a line still comes.
            key = nil
            isOpen = false
        }
        pendingCache?.cancel()
        pendingCache = nil
        cacheDirty = false
        cache = StateCache()
        dashboardEdits = nil
        if !isOpen { dashboardPairing = nil }
        cacheWipes += 1
        outbox = []
        notices = []
        itemMemory = RelayItemMemory()
        manifest = StoreManifest()
        // Nothing is left to read: the store starts new.
        isRead = true
        forgetUnreadable()
        lastWipe = reason
        do {
            try folder.remove()
        } catch {
            // Each file, then, so that what can go goes.
            for name in folder.names() { try? folder.remove(name) }
            try? folder.remove()
            log.error("The store's folder could not be removed whole: \(error.localizedDescription, privacy: .public)")
        }
        log.notice("The store was wiped (\(reason.rawValue, privacy: .public))\(why.map { ": \($0)" } ?? "", privacy: .public)")
        return unsent
    }

    /// The sealed parts keep a date as `Date` holds it, seconds since 2001, so a date read back is the date written: in
    /// milliseconds since 1970, as version 1 kept them, the sums on the way lost the last bit of about half of all dates
    /// (#838), and an item read back was not the item written.
    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .deferredToDate
        return encoder
    }()

    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .deferredToDate
        return decoder
    }()
}

/// The store's sealed parts.
enum StorePart: String, CaseIterable, Sendable {
    case cache
    case outbox
    case notices
    /// The relay mailbox's item memory (#1254, item 28).
    case memory
}
