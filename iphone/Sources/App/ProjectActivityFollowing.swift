
import EngineKit
import Foundation
import Observation
import os
import PiModels
import UIKit

/// What the app asks of ActivityKit for a project's Live Activity (`ProjectActivities`, docs/iphone-app.md, "The Live
/// Activity"), behind a protocol so that a test stands in for iOS.
@MainActor
protocol ProjectActivityControl {
    var areAllowed: Bool { get }
    /// The numbers the project's activity shows, if one runs. Its `finished` is the activity's own: only the Mac counts
    /// runs finishing while the app is closed.
    func shown(projectID: String) -> ProjectActivities.State?
    /// The activities running now, each with its project.
    var activities: [ProjectActivity] { get }
    /// Starts the project's activity, or updates the one that runs. `throughRelay` asks iOS for its push token.
    func start(projectID: String, projectName: String, state: ProjectActivities.State, throughRelay: Bool) async throws
    func end(projectID: String) async
    func endAll() async
    func reconcile(followed: [(id: String, name: String)], state: (String) -> ProjectActivities.State?, throughRelay: Bool) async -> [String: ProjectActivityRefusal]
    /// Where each activity's push tokens and its end are told as they come (#1204), whoever started or ended it: set once.
    func watch(_ changed: @escaping @MainActor (ProjectActivityChange) -> Void)
}

/// A running Live Activity: its project, and the phone's own id for it, which the relay and the Mac know it by
/// (`ProjectActivities.relayID(of:)`).
struct ProjectActivity: Hashable, Sendable {
    let projectID: String
    let activity: String
}

/// What iOS says of a Live Activity after it started (#1204).
enum ProjectActivityChange: Equatable, Sendable {
    /// Its push token, as the relay takes it: the first soon after it starts, a new one whenever iOS changes it.
    case token(ProjectActivity, apns: String)
    /// It ended: the person dismissed it, or the app, iOS or the relay's end push ended it.
    case ended(ProjectActivity)
}

/// ActivityKit itself.
///
/// It asks iOS for each activity's push token (`throughRelay`, #1204), except in the demo, so that the relay can update
/// and end it while the app is closed, and follows each activity it started, or found running at launch, for its tokens
/// and its end (`ProjectActivities.watch`). An unsigned build, as in the simulator, gets no token (#682).
@MainActor
final class SystemProjectActivities: ProjectActivityControl {
    static let asksForPushTokens = true

    private var changed: (@MainActor (ProjectActivityChange) -> Void)?
    /// ActivityKit's ids of the activities followed already.
    private var watched: Set<String> = []

    init() {}

    var areAllowed: Bool { ProjectActivities.areAllowed }

    func shown(projectID: String) -> ProjectActivities.State? {
        ProjectActivities.running(projectID: projectID)?.content.state
    }

    var activities: [ProjectActivity] {
        ProjectActivities.running.map { ProjectActivity(projectID: $0.attributes.projectID, activity: ProjectActivities.relayID(of: $0)) }
    }

    func start(projectID: String, projectName: String, state: ProjectActivities.State, throughRelay: Bool) async throws {
        try await ProjectActivities.start(projectID: projectID, projectName: projectName, state: state, throughRelay: throughRelay && Self.asksForPushTokens)
        watchNew()
    }

    func end(projectID: String) async {
        await ProjectActivities.end(projectID: projectID)
    }

    func endAll() async {
        await ProjectActivities.endAll()
    }

    func reconcile(followed: [(id: String, name: String)], state: (String) -> ProjectActivities.State?, throughRelay: Bool) async -> [String: ProjectActivityRefusal] {
        let refused = await ProjectActivities.reconcile(followed: followed, state: state, throughRelay: throughRelay && Self.asksForPushTokens)
        watchNew()
        return refused
    }

    func watch(_ changed: @escaping @MainActor (ProjectActivityChange) -> Void) {
        self.changed = changed
        watchNew()
    }

    /// Follows every pi² activity iOS holds that is not followed yet: one just started, or one from before this launch.
    private func watchNew() {
        guard changed != nil else { return }
        for activity in ProjectActivities.Running.activities where !watched.contains(activity.id) {
            watched.insert(activity.id)
            let running = ProjectActivity(projectID: activity.attributes.projectID, activity: ProjectActivities.relayID(of: activity))
            ProjectActivities.watch(
                activity,
                token: { [weak self] apns in self?.changed?(.token(running, apns: apns)) },
                ended: { [weak self] in self?.changed?(.ended(running)) })
        }
    }
}

/// The projects whose Live Activity the person turned on (docs/iphone-app.md, "The Live Activity"), kept on the phone,
/// and the calls each change makes: the project's switch in its settings turns one on (`turnOn`) or off (`turnOff`); the
/// app's return to the foreground, and the Mac's numbers changing while it is in front, bring the activities in line
/// (`reconcile`); the end of the pairing ends them all (`endAll`).
///
/// The list is project ids alone, in a file of the app's own container, protected and out of backups, removed with the
/// pairing.
///
/// The relay and the Mac are told of each activity that runs (#1204; docs/iphone.md 7, docs/iphone-app.md, "The Live
/// Activity"). Each activity's push token, as iOS gives it and whenever it changes, goes to `LiveActivityTokens`, which
/// the connection hands to the relay (`activityToken`), and each activity that ends is dropped there (`dropActivity`):
/// only while a Mac is paired, never in the demo, where no activity asks iOS for a token at all, nor does one of a pairing
/// made with the relay off (#1254). The Mac is told which
/// project each activity follows (`pushes.follow { projectId, activity, on }`) so that its pushes reach it: what runs on
/// the phone and what the Mac follows are brought in line (`tellTheMac`) as each one starts or ends, and at each new
/// session with the Mac, a launch's first among them, from the Mac's own list (`pushes.set` with nothing, which only
/// reads); one the Mac follows that no longer runs here is followed no more, and its token dropped at the relay. Only
/// while connected to the paired Mac: never in the demo, out of reach, unpaired, or once the connection is unpairing,
/// which ends the session first. When the pairing ends nothing is sent: the Mac forgets the phone's follows, and the
/// relay its tokens, with the phone.
///
/// A launch while the phone is locked (a background push, an app refresh task) cannot read the file, which is
/// `NSFileProtectionComplete`: the list is then unread, not empty, until a call finds the phone unlocked
/// (`refreshAllowed`, as the app comes to the foreground, and every change). While unread nothing is ended for not being
/// followed and the file is not written over (#1240).

@MainActor
@Observable
final class ProjectActivityFollowing {
    /// The followed projects' ids.
    private(set) var followed: Set<String> = []
    /// Why a project's activity was not started, for its switch to show.
    private(set) var problems: [String: String] = [:]
    /// Whether iOS allows pi²'s Live Activities (Settings › pi² › Live Activities): the switches are unavailable while not.
    private(set) var allowed: Bool
    /// The projects whose switch is being turned, so that it is not turned again meanwhile.
    private(set) var turning: Set<String> = []

    @ObservationIgnored private let session: AppSession
    @ObservationIgnored private let control: any ProjectActivityControl
    @ObservationIgnored private let file: URL?
    /// When the client last heard from the Mac, for the numbers' `at`: nil while there is nothing of the Mac to count.
    @ObservationIgnored private let heardAt: @MainActor () -> Date?
    /// Whether the file can be read now: `UIApplication.isProtectedDataAvailable`, or a test's.
    @ObservationIgnored private let protectedDataAvailable: @MainActor () -> Bool
    /// Whether the launch knows if a Mac is paired (`PhoneLink.pairingKnown`, #1246): before the phone's first unlock it
    /// does not, and the session says `.connecting` all the same, which is not counted as paired (#1188).
    @ObservationIgnored private let pairingKnown: @MainActor () -> Bool
    /// Whether `followed` is what the file holds: false while the phone was locked when it was to be read.
    @ObservationIgnored private var isRead = false
    @ObservationIgnored private var reconciling = false
    @ObservationIgnored private var reconcileAgain = false
    /// Where the activities' tokens go, for the connection to hand to the relay (#1204).
    @ObservationIgnored private let tokens: LiveActivityTokens
    /// A request to the paired Mac: the session's client's, or a test's.
    @ObservationIgnored private let call: @MainActor (_ method: String, _ params: [String: Any]) async throws -> JSONValue
    /// Each running activity's newest token, by its id, kept until it ends: handed on once a Mac is paired.
    @ObservationIgnored private var heldTokens: [String: String] = [:]
    /// The activities running when last looked at, to tell which ended.
    @ObservationIgnored private var known: Set<ProjectActivity> = []
    /// The client's transport the Mac was last told on (a new one is a new session), and what it was told runs.
    @ObservationIgnored private weak var toldOn: AnyObject?
    @ObservationIgnored private var told: Set<ProjectActivity>?
    @ObservationIgnored private var telling = false
    @ObservationIgnored private var tellAgain = false
    @ObservationIgnored private let log = Logger(subsystem: "dev.pi2.ios", category: "live-activity")

    /// Where the list is kept in the app's container.
    static var standardFile: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appending(path: "LiveActivities/followed.json", directoryHint: .notDirectory)
    }

    init(
        session: AppSession, control: any ProjectActivityControl = SystemProjectActivities(), file: URL? = ProjectActivityFollowing.standardFile,
        heardAt: @escaping @MainActor () -> Date?,
        protectedDataAvailable: @escaping @MainActor () -> Bool = { UIApplication.shared.isProtectedDataAvailable },
        pairingKnown: @escaping @MainActor () -> Bool = { true },
        tokens: LiveActivityTokens = .shared,
        call: (@MainActor (_ method: String, _ params: [String: Any]) async throws -> JSONValue)? = nil
    ) {
        self.session = session
        self.control = control
        self.file = file
        self.heardAt = heardAt
        self.protectedDataAvailable = protectedDataAvailable
        self.pairingKnown = pairingKnown
        self.tokens = tokens
        self.call = call ?? { [weak session] method, params in
            guard let session else { throw EngineError(message: "pi² is closing.", unanswered: true) }
            return try await session.engine.call(method, params)
        }
        allowed = control.areAllowed
        readFollowed()
        #if DEBUG
        if ProjectActivityFollowingDebug.offInIOS { allowed = false }
        #endif
        known = Set(control.activities)
        control.watch { [weak self] change in self?.activityChanged(change) }
        followTheSession()
    }

    /// Reads the file, if it is not read yet. Answers whether `followed` is what it holds: false while the phone is
    /// locked and the file is there. A file that is not there, or does not read while unlocked, twice, is an empty list:
    /// the read is tried once more first, as the store's is, so that a phone unlocked between the read and the look at
    /// the lock does not end every Live Activity at the next return to the foreground (#1246).
    @discardableResult
    private func readFollowed() -> Bool {
        guard !isRead else { return true }
        if let file {
            var tries = 0
            while true {
                tries += 1
                do {
                    let data = try Data(contentsOf: file)
                    followed = Set((try? JSONDecoder().decode([String].self, from: data)) ?? [])
                    break
                } catch {
                    guard FileManager.default.fileExists(atPath: file.path) else { break }
                    if !protectedDataAvailable() { return false }
                    if tries >= 2 { break }
                }
            }
        }
        isRead = true
        return true
    }

    func isOn(_ projectID: String) -> Bool { followed.contains(projectID) }

    /// Reads again whether iOS allows Live Activities: as the app comes to the foreground, since the person may have
    /// changed it in iOS's Settings meanwhile. The list, if a locked launch could not read it, is read then too.
    func refreshAllowed() {
        readFollowed()
        allowed = control.areAllowed
        #if DEBUG
        if ProjectActivityFollowingDebug.offInIOS { allowed = false }
        #endif
    }

    /// The project's numbers as the client holds them, the Mac's way; nil while there is nothing of the Mac to count.
    func numbers(of projectID: String, finished: Int) -> ProjectActivities.State? {
        guard session.engine.hasLoadedLibrary, let at = heardAt() else { return nil }
        let e = session.engine
        return .counted(projectID: projectID, activity: e.activity, needs: e.needs, finished: finished, at: at)
    }

    /// The person turned the project's Live Activity on, in the foreground: it starts with the project's numbers now. On a
    /// refusal the switch shows why and stays off.
    func turnOn(_ project: ProjectRow) async {
        guard readFollowed(), !turning.contains(project.id) else { return }
        turning.insert(project.id)
        defer { turning.remove(project.id) }
        problems[project.id] = nil
        refreshAllowed()
        guard allowed else {
            problems[project.id] = ProjectActivityRefusal.notAllowed.words
            return
        }
        guard let state = numbers(of: project.id, finished: 0) else {
            problems[project.id] = "Your Mac's numbers for this project have not come yet. Try again once they have."
            return
        }
        do {
            try await control.start(projectID: project.id, projectName: project.name, state: state, throughRelay: asksForTokens)
            followed.insert(project.id)
            save()
        } catch {
            problems[project.id] = ProjectActivityRefusal(error).words
        }
        activitiesChanged()
    }

    /// The person turned it off: the activity goes at once.
    func turnOff(_ projectID: String) async {
        guard readFollowed(), !turning.contains(projectID) else { return }
        turning.insert(projectID)
        defer { turning.remove(projectID) }
        problems[projectID] = nil
        followed.remove(projectID)
        save()
        await control.end(projectID: projectID)
        activitiesChanged()
    }

    /// Brings the activities in line with what is followed and the Mac's numbers: one started again for a busy project
    /// (iOS ends any after eight hours), the idle ones ended, the rest updated, any not followed ended. A project the Mac
    /// no longer has is no longer followed. Calls while one runs are run once more after it.
    func reconcile() async {
        // Unread, the list is not known: nothing is ended for not being on it.
        guard readFollowed() else { return }
        guard !reconciling else {
            reconcileAgain = true
            return
        }
        reconciling = true
        defer { reconciling = false }
        repeat {
            reconcileAgain = false
            guard session.engine.hasLoadedLibrary, heardAt() != nil else { return }
            let projects = session.engine.projects.filter { $0.archivedAt == nil && $0.deletedAt == nil }
            let known = Set(projects.map(\.id))
            if !followed.isSubset(of: known) {
                followed.formIntersection(known)
                save()
            }
            let list = projects.filter { followed.contains($0.id) }.map { (id: $0.id, name: $0.name) }
            let refused = await control.reconcile(followed: list, state: { [self] id in latest(of: id) }, throughRelay: asksForTokens)
            for (id, refusal) in refused { problems[id] = refusal.words }
            activitiesChanged()
        } while reconcileAgain
    }

    /// The project's numbers for its running activity: the ones it shows while nothing but the time changed, so that the
    /// Mac's many events while an agent works do not each update it.
    private func latest(of projectID: String) -> ProjectActivities.State? {
        let shown = control.shown(projectID: projectID)
        guard let now = numbers(of: projectID, finished: shown?.finished ?? 0) else { return nil }
        if let shown, shown.working == now.working, shown.needs == now.needs { return shown }
        return now
    }

    /// Ends every activity and forgets what was followed: when the pairing ends or the store is wiped (3.6).
    func endAll() async {
        followed = []
        isRead = true
        problems = [:]
        if let file { try? FileManager.default.removeItem(at: file) }
        await control.endAll()
        // Nothing is dropped at the relay or told to the Mac: the pairing ended (or it was the demo's), and the relay and
        // the Mac forget the phone's activities with it.
        heldTokens = [:]
        known = []
        told = nil
        toldOn = nil
        tokens.forgetAll()
    }

    // MARK: - The relay and the Mac (#1204)

    /// Whether a Mac is paired, and this is not the demo: only then do the activities' tokens go towards the relay. Not
    /// before the launch knows (#1188): before the first unlock the session says `.connecting` with no pairing read.
    private var isPaired: Bool {
        guard pairingKnown() else { return false }
        return switch session.connection {
        case .connecting, .connected, .outOfReach: true
        case .notPaired, .demo: false
        }
    }

    /// Whether an activity started now asks iOS for its push token: not in the demo, whose activities the relay never
    /// updates, nor for a pairing made with the Mac's relay switch off, which has no relay to give it to (#1254).
    private var asksForTokens: Bool { session.connection != .demo && !session.pairedWithoutRelay }

    /// The client's transport while a request sent now reaches the paired Mac: connected to it, the client's transport
    /// ready. Nil in the demo, out of reach, unpaired, and once the connection is unpairing, which ends the session first.
    private var liveTransport: AnyObject? {
        guard case .connected = session.connection, session.engine.status == .connected else { return nil }
        return session.engine.transport
    }

    /// What iOS said of an activity: a token is kept and handed on; an end is told to the relay and the Mac.
    private func activityChanged(_ change: ProjectActivityChange) {
        switch change {
        case let .token(activity, apns):
            // A late token of one that has ended is good for nothing.
            if !known.contains(activity) {
                guard control.activities.contains(activity) else { return }
                known.insert(activity)
            }
            heldTokens[activity.activity] = apns
            handTokensOn()
        case let .ended(activity):
            known.remove(activity)
            heldTokens[activity.activity] = nil
            tokens.end(activity.activity)
            activitiesChanged()
        }
    }

    /// The activities may have started or ended: the relay drops the tokens of those that ended, and the Mac is told.
    private func activitiesChanged() {
        let now = Set(control.activities)
        for gone in known.subtracting(now) {
            heldTokens[gone.activity] = nil
            tokens.end(gone.activity)
        }
        known = now
        Task { await tellTheMac() }
    }

    /// Hands the running activities' tokens on for the relay, while a Mac is paired and this is not the demo.
    private func handTokensOn() {
        guard isPaired else { return }
        for (activity, apns) in heldTokens { tokens.give(apns, for: activity) }
    }

    /// Follows the session's state (`withObservationTracking`): a Mac paired hands the tokens on, and each new session
    /// with the Mac, the launch's first among them, brings the Mac's list in line. A launch that finds no Mac paired
    /// forgets the tokens gathered before it knew (#1188): a pairing made later in the same process is not given them.
    private func followTheSession() {
        let (live, unpaired) = withObservationTracking {
            _ = isPaired
            return (liveTransport, pairingKnown() && session.connection == .notPaired)
        } onChange: { [weak self] in
            Task { @MainActor in self?.followTheSession() }
        }
        if unpaired {
            heldTokens = [:]
            tokens.forgetAll()
        }
        handTokensOn()
        if live != nil { Task { await tellTheMac() } }
    }

    /// Brings what the Mac follows in line with what runs here (`pushes.follow`): read from the Mac (`pushes.set` with
    /// nothing, which only reads), then each it follows that does not run here followed no more (and its token dropped at
    /// the relay), then each that runs here and it does not follow, followed. Not again while nothing ran or ended since,
    /// in the same session; calls while one runs are run once more after it. A refusal of the Mac's shows under the
    /// project's switch; no answer leaves it to the next change or session.
    ///
    /// What does not run here is told by the activity's id alone, as the Mac and the relay know an activity (#1188): one
    /// the Mac names under another project, or twice, is not unfollowed while it runs, nor its token dropped; it is
    /// followed again under its own project, which takes the wrong one's place at the Mac. The Mac's list is read only
    /// as far as the most it follows (`followsRead`), so that a long one costs no more requests and pushes no real ended
    /// activity out of those kept to drop.
    func tellTheMac() async {
        guard !telling else {
            tellAgain = true
            return
        }
        telling = true
        defer { telling = false }
        repeat {
            tellAgain = false
            guard let transport = liveTransport else { return }
            let running = Set(control.activities)
            if toldOn === transport, told == running { continue }
            do {
                let atMac = Self.follows(in: try await call("pushes.set", [:]))
                let runningHere = Set(running.map(\.activity))
                var unfollowed: Set<String> = []
                // Each request goes only while the Mac is still reached on the same session.
                for gone in atMac where !runningHere.contains(gone.activity) && !unfollowed.contains(gone.activity) {
                    guard liveTransport === transport else { return }
                    unfollowed.insert(gone.activity)
                    _ = try await call("pushes.follow", ["projectId": gone.projectID, "activity": gone.activity, "on": false])
                    // Never the token of one that runs here now (it may have started while the Mac answered).
                    if isPaired, !control.activities.contains(where: { $0.activity == gone.activity }) { tokens.drop(gone.activity) }
                }
                for new in running.subtracting(atMac) {
                    guard liveTransport === transport else { return }
                    do {
                        _ = try await call("pushes.follow", ["projectId": new.projectID, "activity": new.activity, "on": true])
                    } catch let error as EngineError where !error.unanswered {
                        // The Mac's own words, such as its limit of projects followed.
                        problems[new.projectID] = error.message
                    }
                }
                toldOn = transport
                told = running
            } catch {
                log.notice("The Mac was not told of the Live Activities: \(error.localizedDescription, privacy: .public)")
                return
            }
        } while tellAgain
    }

    /// The most the Mac's list is read to: the most Live Activities a phone may follow (`MAX_FOLLOWS` in
    /// `engine/src/pushes.ts`). A longer list is not the Mac's to give (#1188).
    nonisolated static let followsRead = 5

    /// The Live Activities the Mac follows, as its answer to `pushes.set` or `pushes.follow` lists them: the first
    /// `followsRead` of them that read.
    nonisolated static func follows(in answer: JSONValue) -> [ProjectActivity] {
        Array((answer["follows"]?.arrayValue ?? []).lazy.compactMap { follow -> ProjectActivity? in
            guard let project = follow["projectId"]?.stringValue, let activity = follow["activity"]?.stringValue else { return nil }
            return ProjectActivity(projectID: project, activity: activity)
        }.prefix(followsRead))
    }

    private func save() {
        guard let file, isRead else { return }
        do {
            let folder = file.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
            try JSONEncoder().encode(followed.sorted()).write(to: file, options: [.atomic, .completeFileProtection])
            var url = folder
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try url.setResourceValues(values)
        } catch {
            log.error("The followed projects could not be kept: \(error.localizedDescription, privacy: .public)")
        }
    }
}

#if DEBUG
/// `PI2_LIVE_ACTIVITY_SWITCH=off-in-ios`, for a picture of a project's switch as while iOS has Live Activities off.
/// (`PI2_SETTINGS_PRESS=live-activity` turns the switch on as a tap would.)
enum ProjectActivityFollowingDebug {
    static var offInIOS: Bool { ProcessInfo.processInfo.environment["PI2_LIVE_ACTIVITY_SWITCH"] == "off-in-ios" }
}
#endif
