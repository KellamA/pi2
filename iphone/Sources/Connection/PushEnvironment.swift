import Foundation
import RemoteKit

/// Which of Apple's two push services this build's device token is from, as the phone tells the relay beside the token
/// (`RelayClient.setPushToken(_:environment:)`, `token { apns, environment }`; docs/iphone.md 5.3 and section 7). Only
/// the phone knows it: a build signed for development registers with the sandbox, a TestFlight or App Store build, signed
/// with the distribution profile, with production. The project says which, by configuration (`PI2_PUSH_ENVIRONMENT`:
/// `development` in Debug, `production` in Release, made as `PI2_APP_ATTEST_ENVIRONMENT` is), and Xcode writes it into
/// the app's Info.plist as `PI2PushEnvironment` (#1202). The same value goes with a Live Activity's token
/// (`setActivityToken`).
///
/// It follows the configuration, not the profile a build was signed with: a Release build run from Xcode on a phone,
/// signed with a development profile, registers with the sandbox and still says `production`, and its pushes fail. The
/// builds that matter, Debug from Xcode and Release through TestFlight, each say what they were signed for.
enum PushEnvironment {
    /// This build's, or nil when its Info.plist names neither (a build made without the project's setting): the phone
    /// then gives the relay no token, rather than one the relay would send to the wrong service.
    static let current: RelayPushEnvironment? = environment(in: .main)

    /// A bundle's, read from its Info.plist as built (`infoDictionary`), never from a localization of it: an
    /// `InfoPlist.strings` the bundle held would answer `object(forInfoDictionaryKey:)` in its place, and a file in any
    /// folder of iphone/Sources is copied into the app with no change to the project (#1230, from #1251's security read).
    static func environment(in bundle: Bundle) -> RelayPushEnvironment? {
        environment(from: bundle.infoDictionary?[key] as? String)
    }

    /// The key in the app's Info.plist, `$(PI2_PUSH_ENVIRONMENT)` as written in `iphone/Info.plist`.
    static let key = "PI2PushEnvironment"

    /// The environment a value of the Info.plist names: exactly `development` or `production`. Anything else, the
    /// literal `$(PI2_PUSH_ENVIRONMENT)` of a build that did not expand it or an empty one among them, names none.
    static func environment(from value: String?) -> RelayPushEnvironment? {
        value.flatMap(RelayPushEnvironment.init(rawValue:))
    }
}
