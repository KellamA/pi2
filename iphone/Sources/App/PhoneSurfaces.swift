
import EngineKit
import Foundation
import Observation
import os
import PiModels
import RemoteKit

/// What pi² shows of the Mac outside its own screens, kept in step with the one session (docs/iphone-app.md, "The
/// widgets", "The extensions", "Pushes", "The Live Activity"; #901): the widgets' file, and where a tap on a widget
/// opens the app; the share sheet's list of where a share can go, and the drafts it left, sent.
///
/// The share sheet's drafts are picked up as the app comes to the foreground and as a session Face ID opened reaches its
/// Mac or the store's last state, and the conversation the newest went to is opened if it was shared moments ago.
///
/// A notification's tap opens its card's screen (`AppNotifications`); a need the Mac no longer lists takes its
/// notifications away, and so does the end of the pairing, with the service extension's own file (`PushInbox`).
///
/// The followed projects' Live Activities (`activities`) are brought in line as the app comes to the foreground and as
/// the Mac's numbers change while it is in front, and all ended when the pairing ends; a tap on one opens its hub.
///
/// In the demo mode (#1210) the widgets are written with the demo's own numbers (`DemoSurfaces`) and a project's Live
/// Activity counts them as the Mac's are counted, and they are taken away again when the demo is left.
///
/// It follows the session's state itself (`withObservationTracking`), not a view, so that it keeps the widgets in step
/// while iOS has pi² running in the background with no scene, as for a Shortcut. What is written for an extension goes
/// in the app group's container, which an unsigned build does not have (#682): there each write does nothing.
@MainActor
@Observable
final class PhoneSurfaces {
    let session: AppSession
    @ObservationIgnored let widgets: WidgetsPublisher
    /// The projects whose Live Activity the person turned on, which a project's settings switch.
    let activities: ProjectActivityFollowing
    /// Whether the app is in the foreground: only then may a Live Activity be started.
    @ObservationIgnored private(set) var inForeground = false
    /// The share extension's folder: nil without the app group (#682), as in an unsigned build.
    @ObservationIgnored let share: ShareDrop?
    /// How a draft from the share sheet can go now: on the channel, into the Outbox, or not at all.
    @ObservationIgnored private let shareWay: @MainActor () -> AppShareSender.Way
    @ObservationIgnored private let shareSender: AppShareSender
    @ObservationIgnored private let shareReminderCentre: (any ShareReminderCentre)?
    /// The list last written for the share sheet, dated `.distantPast`, so that a change is told from the time moving on.
    @ObservationIgnored private var sharedList: ShareDestinations?
    @ObservationIgnored private var lastShareWay: AppShareSender.Way = .none
    /// Takes away the notifications of needs that are gone (`PushRemoval.takeAway`).
    @ObservationIgnored private let takeAway: @MainActor (Set<String>) async -> Void
    /// Makes the app's notification delegate and categories current again, when the demo (which sets its own) is left.
    @ObservationIgnored private let notificationsBack: @MainActor () -> Void
    /// Answers a notification's button, once its card is open (`PushActions`); a tap answers nothing. Says why it did not
    /// when the person should hear of it.
    @ObservationIgnored private let answer: @MainActor (PushResponse) async -> PushActions.NotSent?
    /// iOS's notification centre: what the end of a pairing takes away (#1128). Nil in the tests that do not look.
    @ObservationIgnored private let notifications: (any NotificationCentre)?
    /// The service extension's file, wiped when the pairing ends: nil without the app group (#682).
    @ObservationIgnored private let pushInbox: PushInbox?
    /// What the service extension recorded of the notices it verified (#1084): a tap opens what its record names, and
    /// nothing else; wiped when the pairing ends. Nil without the shared Keychain group, where no push opens.
    @ObservationIgnored private let noticeRecords: (any PushNoticeRecords)?
    /// The pairing of now as the notice records name theirs (`PushNoticePairing`, #1122), nil with none: a record kept
    /// under another is never acted on.
    @ObservationIgnored private let pairing: @MainActor () -> String?
    /// The needs the Mac listed when last connected, to tell which went.
    @ObservationIgnored private var lastNeeds: Set<String>?
    /// Whether a Mac is paired (`PhoneLink.paired`): nothing of the Mac is written for an extension before pairing.
    @ObservationIgnored private let paired: @MainActor () -> Bool
    /// Whether the launch knows yet if a Mac is paired (`PhoneLink.pairingKnown`, #1246): false before the phone's first
    /// unlock, when the pairing record cannot be read and `paired` says nothing. Nothing is cleared or taken away
    /// meanwhile as for a phone with no Mac.
    @ObservationIgnored private let known: @MainActor () -> Bool
    /// Whether the launch's look at the widgets' file is done: once the pairing is known (`changed`).
    @ObservationIgnored private var launchChecked = false
    /// Whether a sweep of ended pairings was asked for while the pairing was not known (#1254): it runs once it is, so that
    /// a late read in front does not leave an ended pairing's notifications up until the next return to the foreground.
    @ObservationIgnored private var sweepWaits = false
    /// When the phone last heard from its Mac (`PhoneStore.lastHeard`), for the widgets' "Updated" while out of reach.
    @ObservationIgnored private let lastHeard: @MainActor () -> Date?
    @ObservationIgnored private let log = Logger(subsystem: "dev.pi2.ios", category: "surfaces")

    /// A screen asked for from outside the app's own screens (a widget, a notification, a Live Activity), which the root
    /// opens once Face ID has opened the session, then sets back to nil.
    var pendingRoute: Route?

    /// The share sheet's drafts that were not sent, with why, for the Outbox to show beside what it could not send
    /// itself (#702, #1209): read after each round and as the app comes to the foreground, and empty once each is
    /// dismissed, or once what pi² keeps of the Mac is wiped.
    private(set) var sharesNotSent: [ShareDraft] = []

    /// Why the last notification button pressed sent nothing, or what it sent was not taken, when the person would
    /// otherwise think it answered: the notification could not be checked, with no record of it from the service extension
    /// (#1084), or any other end `PushActions.NotSent` names (Face ID or the card too late, pi² locked again, a button the
    /// card does not take, the engine's refusal; #1077, #1254). Needs you says so, and sets it back once it is left.
    var notificationNotSent: PushActions.NotSent?

    /// The last connection seen, so that what happens on a change (the demo starting) happens once.
    @ObservationIgnored private var lastConnection: AppSession.Connection?

    init(
        session: AppSession,
        widgets: WidgetsPublisher = WidgetsPublisher(),
        share: ShareDrop? = ShareDrop.inAppGroup(),
        shareReminderCentre: (any ShareReminderCentre)? = nil,
        paired: @escaping @MainActor () -> Bool,
        known: @escaping @MainActor () -> Bool = { true },
        lastHeard: @escaping @MainActor () -> Date?,
        shareWay: @escaping @MainActor () -> AppShareSender.Way = { .none },
        keep: @escaping @MainActor (_ method: String, _ params: [String: Any]) throws -> Void = { _, _ in throw StoreError("Open pi² with Face ID first.") },
        pushInbox: PushInbox? = nil,
        noticeRecords: (any PushNoticeRecords)? = nil,
        pairing: @escaping @MainActor () -> String? = { nil },
        takeAway: @escaping @MainActor (Set<String>) async -> Void = { _ in },
        notificationsBack: @escaping @MainActor () -> Void = {},
        answer: @escaping @MainActor (PushResponse) async -> PushActions.NotSent? = { _ in nil },
        notifications: (any NotificationCentre)? = nil,
        activityControl: any ProjectActivityControl = SystemProjectActivities(),
        activitiesFile: URL? = ProjectActivityFollowing.standardFile
    ) {
        self.pushInbox = pushInbox
        self.noticeRecords = noticeRecords
        self.pairing = pairing
        self.takeAway = takeAway
        self.notificationsBack = notificationsBack
        self.answer = answer
        self.notifications = notifications
        self.session = session
        self.widgets = widgets
        self.share = share
        self.shareReminderCentre = shareReminderCentre
        self.paired = paired
        self.known = known
        self.lastHeard = lastHeard
        self.shareWay = shareWay
        shareSender = AppShareSender(way: shareWay, call: { [weak session] method, params in
            guard let session else { throw EngineError(message: "pi² is closing.", unanswered: true) }
            _ = try await session.engine.call(method, params)
        }, keep: keep)
        // The numbers' time: now while connected, the last time the Mac was heard from out of reach, and the demo's own
        // while the demo is on (#1210), which has no Mac to wait for.
        let heardAt: @MainActor () -> Date? = { [weak session] in
            switch session?.connection {
            case .connected: Date()
            case .outOfReach: lastHeard()
            case .demo: DemoSurfaces.numbersAt
            default: nil
            }
        }
        self.activities = ProjectActivityFollowing(session: session, control: activityControl, file: activitiesFile, heardAt: heardAt, pairingKnown: known)
        follow()
    }

    /// The app's own: made with the link's pairing, store and Outbox. The parameters after `link` are iOS's and the
    /// extension's parts, which a test stands in for (`FirstUnlockTests`, #1254), and how long a notification's button
    /// waits for Face ID and for its card (`PushActions.run`).
    convenience init(
        link: PhoneLink, records: (any PushNoticeRecords)? = PushNoticeKeychain.shared,
        notifications: (any NotificationCentre)? = SystemNotificationCentre(),
        activityControl: any ProjectActivityControl = SystemProjectActivities(),
        activitiesFile: URL? = ProjectActivityFollowing.standardFile,
        buttonWaits: (faceID: Duration?, card: Duration?) = (nil, nil)
    ) {
        // The pairing kept on the phone, as the extension reads it for each push (the same item, `KeyItem.macRecord`).
        let pairing: @MainActor () -> String? = { [weak link] in
            guard let link, link.paired, let record = link.record else { return nil }
            return PushNoticePairing.of(pairing: record.pairing, device: record.device)
        }
        self.init(
            session: link.session,
            shareReminderCentre: SystemShareReminderCentre(),
            paired: { [weak link] in link?.paired ?? false },
            known: { [weak link] in link?.pairingKnown ?? false },
            lastHeard: { [weak link] in link?.store.lastHeard },
            shareWay: { [weak link] in link.map(AppShareSender.way(for:)) ?? .none },
            keep: { [weak link] method, params in
                guard let link else { throw StoreError("Open pi² with Face ID first.") }
                _ = try link.outbox.add(method, params)
            },
            pushInbox: PushInbox.shared,
            noticeRecords: records,
            pairing: pairing,
            takeAway: { needs in await PushRemoval.takeAway(needs: needs, records: records) },
            notificationsBack: { AppNotifications.shared.install() },
            answer: { [weak link] response in
                guard let link else { return nil }
                return await PushActions.run(
                    response, session: link.session,
                    isOpen: { [weak link] in
                        // A tap is answered only under the session Face ID opened (4.5); with no Mac paired there
                        // is nothing to answer, and the demo asks no Face ID. Not while it is not known yet (#1246).
                        // The intents' check, and the root's for a route from outside (#1254).
                        link?.isOpenForIntents ?? false
                    },
                    outbox: link.outbox, mailbox: PushMailbox.forLink(link), records: records, pairing: pairing,
                    takeAway: { needs in await PushRemoval.takeAway(needs: needs, records: records) },
                    faceIDWithin: buttonWaits.faceID, cardWithin: buttonWaits.card)
            },
            notifications: notifications,
            activityControl: activityControl,
            activitiesFile: activitiesFile
        )
    }

    // MARK: - Following the session

    /// What the extensions are made from, read in one place so that a change to any of it is seen.
    private struct Seen {
        var connection: AppSession.Connection
        var paired: Bool
        var known: Bool
        var shareWay: AppShareSender.Way
    }

    private func follow() {
        let seen = withObservationTracking {
            read()
        } onChange: { [weak self] in
            Task { @MainActor in self?.follow() }
        }
        changed(seen)
    }

    private func read() -> Seen {
        let e = session.engine
        // Read for the tracking: each one's change is a reason to write the widgets' file again.
        _ = (e.needs, e.activity, e.projects, e.allAgents, e.usage, e.extras["limits"], e.conversations, session.macName)
        return Seen(connection: session.connection, paired: paired(), known: known(), shareWay: shareWay())
    }

    private func changed(_ seen: Seen) {
        let before = lastConnection
        lastConnection = seen.connection
        if seen.connection == .demo, before != .demo {
            // The Mac's values are not the demo's: the file goes, and the demo's own numbers are written below.
            widgets.clear()
        }
        if before == .demo, seen.connection != .demo {
            // The demo is left: its numbers go with it, so do the Live Activities a project's switch turned on there, and
            // the app's own notifications come back.
            widgets.clear()
            notificationsBack()
            Task { await activities.endAll() }
        }
        // A launch with nothing paired and no demo (#1210): the widgets' file a demo left, or one a pairing that ended
        // while pi² was not running left, would be drawn for up to the seven days a snapshot is kept. With no Mac there
        // is nothing of one to show, so the file goes. Looked at once the launch knows whether a Mac is paired (#1246):
        // not before `Launch` has read the record, nor while a launch before the first unlock cannot read it, when a
        // paired phone's file would go too.
        if !launchChecked, seen.known {
            launchChecked = true
            if !seen.paired, seen.connection != .demo { widgets.clear() }
        }
        if sweepWaits, seen.known {
            sweepWaits = false
            Task { await sweepEndedPairings() }
        }
        followNeeds(seen)
        if inForeground, seen.paired, !activities.followed.isEmpty { Task { await activities.reconcile() } }
        if let snapshot = widgetsSnapshot(seen) { widgets.update(snapshot) }
        writeShareList(seen)
        if seen.shareWay != lastShareWay {
            lastShareWay = seen.shareWay
            // A session opened, or the Mac was reached: what the share sheet left can go now.
            if seen.shareWay != .none { Task { await pickUpShares() } }
        }
    }

    // MARK: - Widgets

    /// The widgets' snapshot of what the client holds, while a Mac is paired and the session is connected or out of reach,
    /// or the demo's while the demo is on (#1210); nil otherwise (before pairing, while reaching for the Mac, or out of
    /// reach with nothing ever heard).
    private func widgetsSnapshot(_ seen: Seen) -> WidgetsSnapshot? {
        if seen.connection == .demo { return DemoSurfaces.widgets(session.engine, macName: session.macName) }
        guard seen.paired else { return nil }
        let heardAt: Date
        switch seen.connection {
        case .connected: heardAt = Date()
        case .outOfReach: guard let last = lastHeard() else { return nil }; heardAt = last
        case .notPaired, .demo, .connecting: return nil
        }
        // Nothing from the Mac yet (the client on its way): the file keeps what it had.
        guard session.engine.hasLoadedLibrary else { return nil }
        let e = session.engine
        return WidgetsSnapshot(
            needs: e.needs, activity: e.activity, projects: e.projects, agents: e.allAgents,
            usage: e.usage, limits: e.extras["limits"], heardAt: heardAt, macName: session.macName)
    }

    // MARK: - The share sheet (#702)

    /// Writes the list of where a share can go whenever the Mac's projects or conversations change, while a paired Mac is
    /// connected (never in the demo, nor from the store's last state, which would date an old list as new).
    private func writeShareList(_ seen: Seen) {
        guard let share, seen.paired, case .connected = seen.connection, session.engine.hasLoadedLibrary else { return }
        let e = session.engine
        let list = ShareDestinations.make(projects: e.projects, conversations: e.conversations, macName: session.macName, at: .distantPast)
        guard list != sharedList else { return }
        do {
            try share.writeDestinations(ShareDestinations.make(projects: e.projects, conversations: e.conversations, macName: session.macName, at: Date()))
            sharedList = list
        } catch {
            log.error("The share sheet's list could not be written: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// How recently a draft must have been shared for the app to open its conversation once it is sent: the person shared
    /// it and came to pi² to see it go.
    static let sharedJustNow: TimeInterval = 10 * 60

    /// Hands what the share sheet left to the Mac, or to the Outbox while the Mac is out of reach, oldest first, once a
    /// session Face ID opened is open; then opens the conversation the newest went to if it was shared moments ago.
    @discardableResult
    func pickUpShares(through sender: AppShareSender? = nil, now: Date = Date()) async -> SharePickup.Report? {
        guard let share, shareWay() != .none else { return nil }
        // Whatever the round does, what it marked not sent shows beside the Outbox's own (#1209).
        defer { sharesNotSent = share.notSent }
        let drafts = share.all()
        guard !drafts.isEmpty else { return nil }
        let report = await SharePickup.run(share, through: sender ?? shareSender, now: now, reminderCentre: shareReminderCentre)
        let sent = Set(report.taken + report.kept)
        if let newest = drafts.filter({ sent.contains($0.id) }).max(by: { $0.writtenAt < $1.writtenAt }),
           now.timeIntervalSince(newest.writtenAt) <= Self.sharedJustNow {
            pendingRoute = .conversation(newest.destination.conversation)
        }
        if !report.notSent.isEmpty || report.stopped != nil {
            log.notice("Shares: \(report.taken.count) taken, \(report.kept.count) kept, \(report.notSent.count) not sent\(report.stopped.map { ", stopped: \($0)" } ?? "", privacy: .public)")
        }
        return report
    }

    /// Forgets a share the person has seen was not sent, and why: the Outbox keeps showing it until they say so (#1209).
    func dismissNotSentShare(_ id: String) {
        share?.remove(id)
        sharesNotSent = share?.notSent ?? []
    }

    // MARK: - Notifications (#690)

    /// A notification's tap or button: its card's screen, once Face ID has opened the session; a button then answers
    /// once the card is shown (P22, `PushActions`), with no further tap. The screen is the one the extension's record of
    /// the notification names; with none, all of Needs you, and nothing is answered (#1084).
    func pushTapped(_ response: PushResponse) {
        let record = PushNoticeCheck.record(for: response, in: noticeRecords, pairing: pairing(), now: Date())
        // The card the record names is the card the tap opens at, not just its project's Needs you (#1209).
        pendingRoute = response.route(record).at(need: record?.need)
        // A button that would answer, on a notification with no record that offers it: nothing is sent, and the person
        // is told so on Needs you, rather than left to think they answered (what they typed stays on the phone).
        if let action = response.action, action != .open, record.map({ PushNoticeCheck.offers(action, $0) }) != true {
            notificationNotSent = .notChecked
        } else {
            notificationNotSent = nil
        }
        Task {
            // A button that ended with nothing sent or nothing taken (Face ID too late, #1077; the rest, #1254): Needs you
            // says why.
            if let notSent = await answer(response) { notificationNotSent = notSent }
        }
    }

    /// A need the Mac listed and lists no more (answered here, on the Mac, or withdrawn) takes its notifications away.
    /// Only while connected to the Mac: the store's last state and the demo say nothing of what is gone.
    private func followNeeds(_ seen: Seen) {
        guard seen.paired, case .connected = seen.connection, session.engine.hasLoadedLibrary else {
            lastNeeds = nil
            return
        }
        let now = Set(session.engine.needs.map(\.id))
        defer { lastNeeds = now }
        guard let last = lastNeeds else { return }
        let gone = last.subtracting(now)
        if !gone.isEmpty { Task { await takeAway(gone) } }
    }

    // MARK: - The app's moments

    /// The app came to the foreground: what the share sheet left goes, if a session is open, and the Live Activities are
    /// brought in line with the Mac's numbers (iOS may have ended one, or the person allowed them again).
    func movedToForeground() {
        inForeground = true
        activities.refreshAllowed()
        Task { await pickUpShares() }
        if paired() { Task { await activities.reconcile() } }
        Task { await sweepEndedPairings() }
    }

    /// What is left of an ended pairing, as pi² comes to the foreground (#1128): a notification the service extension
    /// handed iOS just after the end took the rest away (having read the keys before they went), and its notice in the
    /// extension's file, both named by their pairing. Nothing while a Mac is paired whose pairing does not read: nothing
    /// is known to have ended, nor while it is not known yet whether a Mac is paired (before the first unlock, #1246): that
    /// sweep waits, and runs as soon as the pairing reads (#1254).
    func sweepEndedPairings() async {
        guard known() else {
            sweepWaits = true
            return
        }
        let now = pairing()
        guard now != nil || !paired() else { return }
        if let notifications { await PushRemoval.sweep(keeping: now, in: notifications) }
        do {
            try pushInbox?.forgetOthers(than: now)
        } catch {
            log.error("The notices of an ended pairing could not be removed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// The app left the foreground: the widgets show the phone's last state.
    func movedToBackground() {
        inForeground = false
        widgets.flush()
    }

    /// The store was wiped, or the pairing ended (unpaired, revoked, the keys gone): nothing of the Mac stays for an
    /// extension to show, and nothing shared waits to go to it.
    func forgetTheMac() {
        widgets.clear()
        share?.wipe()
        if let shareReminderCentre { ShareReminder.clear(on: shareReminderCentre) }
        sharesNotSent = []
        sharedList = nil
    }

    /// The pairing of now, as the notice records name theirs: for `willPresent` (`AppNotifications`).
    var noticePairing: String? { pairing() }

    /// The pairing ended (unpaired, revoked, the keys gone): beside what `forgetTheMac` takes away, the service
    /// extension's records and notices go, and every notification pi² delivered or has waiting (3.6, #1128). The keys
    /// went first, so a record or a notice the extension keeps from here on is forgotten by the extension itself, and
    /// one it kept just before is taken by these wipes; one that outlived them anyway names the ended pairing, answers
    /// nothing under another (`PushNoticePairing`, #1122) and is never taken into the store under another. A notification
    /// the extension hands iOS after this names the ended pairing too, and goes as pi² next comes to the foreground
    /// (`sweepEndedPairings`).
    func pairingEnded() {
        forgetTheMac()
        lastNeeds = nil
        Task { await activities.endAll() }
        noticeRecords?.wipe()
        do {
            try pushInbox?.wipe()
        } catch {
            log.error("The notices the service extension kept could not be wiped: \(error.localizedDescription, privacy: .public)")
        }
        if let notifications { PushRemoval.pairingEnded(in: notifications) }
    }

    /// The store's sweep at launch and at each return to the foreground: when it wiped the Mac's last state, so does this;
    /// a store wiped as one this build cannot read is reported with every part (#1254).
    func swept(_ parts: Set<StorePart>) {
        if parts.contains(.cache) { forgetTheMac() }
    }

    // MARK: - Links from outside

    /// A URL handed to the app (`onOpenURL`): a widget's or a Live Activity's tap. The route waits in `pendingRoute` for
    /// the root to open once Face ID has opened the session. Returns whether the URL was one of pi²'s.
    @discardableResult
    func open(_ url: URL) -> Bool {
        guard let route = Self.route(for: url) else { return false }
        pendingRoute = route
        return true
    }

    /// The route a URL names: a widget's (`WidgetsLink`), a Live Activity's (`ProjectActivityLink`: the project's hub on
    /// Now), or nil for anything else.
    nonisolated static func route(for url: URL) -> Route? {
        if let link = WidgetsLink(url) { return link.route }
        if let link = ProjectActivityLink(url) { return .project(link.projectID, tab: .now) }
        return nil
    }
}

extension PushMailbox {
    /// The app's own mailbox courier, from the pairing and keys `link` holds, putting through its connection's relay
    /// path (#691): nil's ends when there is nothing to put through — not paired, or no connection this session.
    @MainActor
    static func forLink(_ link: PhoneLink) -> PushMailbox {
        PushMailbox(
            ends: { [weak link] in
                guard let link, let record = link.record, let mac = try? record.mac(),
                      let recordKey = try? link.keyring.keys.recordKey(), let deviceKey = try? link.keyring.keys.deviceKey()
                else { return nil }
                return Ends(
                    pairing: mac.pairing, device: mac.device, macRecordKey: mac.recordKey, recordKey: recordKey,
                    deviceKey: deviceKey, presence: link.keyring.session)
            },
            // The one wait for the relay, before the Outbox marks the item (#1254, item 63); the put then waits no more.
            ready: { [weak link] in
                await link?.connection?.relayReady(within: PushActions.relayLimit) ?? false
            },
            // Whether each put asks Face ID, from the session itself (#1254, item 64): nil, counted as yes, with no link.
            mode: { [weak link] in link?.keyring.session.asksFaceIDEachSignature },
            put: { [weak link] item, id, presence in
                // Nil: nothing went to the relay (no connection, or its relay not ready), so the item keeps no mark;
                // false: it may have reached the relay, its answer lost (#1207).
                guard let link, let answer = await link.connection?.putInMailbox(item, id: id, presence: presence, within: .zero)
                else { throw PushMailbox.NotSent() }
                guard answer else { throw RemoteKitError("mailbox", PushMailbox.unreachable) }
            })
    }
}

extension WidgetsLink {
    /// The app's screen for a widget's link (docs/iphone-app.md, "The widgets"). `.needs` names the card it counts, and
    /// the screen opens at it (#1209).
    var route: Route {
        switch self {
        case .needs(let project, let need): .needs(project: project, need: need)
        case .conversation(let id): .conversation(id)
        case .dashboard(let project): .dashboard(project: project)
        case .usage: .usage
        }
    }
}
