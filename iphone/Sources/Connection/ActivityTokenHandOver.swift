import Foundation
import Observation
import RemoteKit

/// A Live Activity's push token as the relay takes it, `activityToken { activity, apns, environment }` (docs/iphone.md
/// 5.3 and 7; `RelayClient.setActivityToken(_:environment:for:)`, #1204): the token iOS gave the activity, as lowercase
/// hex, and the push service this build registered with (`PushEnvironment`), as for the device token. The activity is
/// named by the phone's own id for it (`ProjectActivities.relayID(of:)`), which says nothing of its project.
struct RelayActivityToken: Equatable, Sendable {
    let apns: String
    let environment: RelayPushEnvironment
}

/// What the relay is to hold of this phone's Live Activities (#1204): each running activity's newest token, by the
/// activity's id, and the activities that ended whose tokens it is to drop (`dropActivity`), oldest first.
struct RelayActivities: Equatable, Sendable {
    var tokens: [ItemID: RelayActivityToken] = [:]
    var ended: [ItemID] = []
}

/// The Live Activities' push tokens on their way from the app to the relay (#1204). `ProjectActivityFollowing` (`App/`)
/// writes each token iOS gives a running activity, and each activity's end, only while a Mac is paired and never in the
/// demo; the connection reads them under observation (`ActivityTokenSource`), as it reads the device token, hands them to
/// its relay path, and says here when the relay has dropped an ended one. Kept in memory only: an activity iOS still
/// shows gives its token again at the next launch, and the relay drops a token twelve hours after it was given in any
/// case. Nothing here is ever logged.
@MainActor
@Observable
final class LiveActivityTokens {
    /// The app's own.
    static let shared = LiveActivityTokens()

    /// More ended activities than this are not kept for the relay to drop: it holds five a device at most, and drops the
    /// oldest itself.
    static let endedKept = 8

    /// Each running activity's newest token, as lowercase hex, by the activity's id.
    private(set) var tokens: [ItemID: String] = [:]
    /// The activities whose tokens the relay is to drop, oldest first.
    private(set) var ended: [ItemID] = []

    init() {}

    /// iOS gave the activity this token. One that is not an activity's id, or not a token the relay takes, is left out,
    /// and so is a token for an activity that has ended.
    func give(_ apns: String, for activity: String) {
        guard let id = ItemID(activity), Self.isToken(apns), !ended.contains(id), tokens[id] != apns else { return }
        tokens[id] = apns
    }

    /// The activity ended (the person, the app or iOS ended it): the relay is to drop its token, if it was given one here.
    func end(_ activity: String) {
        guard let id = ItemID(activity), tokens.removeValue(forKey: id) != nil else { return }
        drop(id)
    }

    /// The relay is to drop this activity's token, whether or not one was given here: an activity the Mac still follows
    /// that no longer runs on the phone, whose token an earlier launch may have given.
    func drop(_ activity: String) {
        guard let id = ItemID(activity) else { return }
        drop(id)
    }

    private func drop(_ id: ItemID) {
        tokens[id] = nil
        guard !ended.contains(id) else { return }
        ended.append(id)
        if ended.count > Self.endedKept { ended.removeFirst(ended.count - Self.endedKept) }
    }

    /// The relay took the drop of this activity's token.
    func dropped(_ id: ItemID) {
        ended.removeAll { $0 == id }
    }

    /// The pairing ended: the relay forgot every token with the phone's slot (`leave`, or the Mac's `removeDevice`), and
    /// nothing is to be given or dropped.
    func forgetAll() {
        if !tokens.isEmpty { tokens = [:] }
        if !ended.isEmpty { ended = [] }
    }

    /// A token as the relay takes one: lowercase hex, 32 to 100 bytes.
    nonisolated static func isToken(_ apns: String) -> Bool {
        let bytes = apns.utf8
        return (64...200).contains(bytes.count) && bytes.count.isMultiple(of: 2)
            && bytes.allSatisfy { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) || (UInt8(ascii: "a")...UInt8(ascii: "f")).contains($0) }
    }
}

/// Where the connection reads the Live Activities' tokens from (#1204), under observation, as `PushTokenSource` reads the
/// device token: the app's is `LiveActivityTokens.shared` with the build's push environment; a test gives its own.
@MainActor
struct ActivityTokenSource {
    let tokens: LiveActivityTokens
    let environment: RelayPushEnvironment?

    static var shared: ActivityTokenSource {
        ActivityTokenSource(tokens: .shared, environment: PushEnvironment.current)
    }

    /// What the relay is to hold now, read under the caller's observation. Nil when the build names no push environment:
    /// then no token is given, and so none is to be dropped.
    func current() -> RelayActivities? {
        guard let environment else { return nil }
        return RelayActivities(
            tokens: tokens.tokens.mapValues { RelayActivityToken(apns: $0, environment: environment) },
            ended: tokens.ended)
    }

    /// The relay took the drop of this activity's token.
    func dropped(_ id: ItemID) {
        tokens.dropped(id)
    }
}
