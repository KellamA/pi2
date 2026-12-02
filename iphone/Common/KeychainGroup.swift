import Foundation

/// The Keychain access groups of the phone's items (docs/iphone.md 3.2, #682, #1086), as only the build knows them: each
/// is a name the team's prefix goes in front of, which Xcode expands from `$(AppIdentifierPrefix)` while building a
/// bundle, into its Info.plist as into its entitlements. This reads that bundle's own copy.
///
/// - `id` (`PI2KeychainAccessGroup`, in the app's and the extension's Info.plist): the group the app shares with its
///   notification service extension, `$(AppIdentifierPrefix)group.dev.pi2.ios`, which both entitlements files name.
/// - `own` (`PI2KeychainOwnGroup`, in the app's Info.plist alone): the app's own group,
///   `$(AppIdentifierPrefix)dev.pi2.ios`, its application identifier, which the app's entitlements name first and the
///   extension's do not name at all. The extension has none: it keeps nothing of its own in the Keychain.
///
/// Each is nil when no prefix was expanded: an unsigned build (the simulator, which keeps the phone's items in a file,
/// `SimulatorKeyFile`, and has no Keychain at all), or a profile that left it out. The app then keeps no key in the
/// Keychain at all (`SystemKeychain` refuses), rather than let iOS choose a group for it: an item written with no group
/// goes in whichever group the entitlements list first, which is the shared one unless the list says otherwise.
enum KeychainGroup {
    static let id: String? = group(from: value("PI2KeychainAccessGroup", in: .main))
    static let own: String? = group(from: value("PI2KeychainOwnGroup", in: .main))

    /// A string of a bundle's Info.plist as built (`infoDictionary`), never from a localization of it: an
    /// `InfoPlist.strings` the bundle held would answer `object(forInfoDictionaryKey:)` in its place (#1230, from #1251's
    /// security read).
    static func value(_ key: String, in bundle: Bundle) -> String? {
        bundle.infoDictionary?[key] as? String
    }

    /// The group an Info.plist value names, or nil when the build put no team's prefix in front of it: ten capital
    /// letters or digits and a dot, as `$(AppIdentifierPrefix)` expands to in a signed build. A value that is empty, or
    /// still the literal `$(AppIdentifierPrefix)`, is one no Keychain call could use, so it names no group.
    static func group(from value: String?) -> String? {
        guard let value,
              value.range(of: #"^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$"#, options: .regularExpression) != nil
        else { return nil }
        return value
    }
}

/// The two groups the app names on every item it keeps (docs/iphone.md 3.2): its own, which only the app is in, and the
/// one the notification service extension shares, for the record key and what the phone keeps of the Mac. Made only
/// when both are known and make sense together, so that no item is ever written with a group left to iOS to choose.
struct KeychainGroups: Equatable, Sendable {
    /// The app's own group: `TEAMPREFIX.dev.pi2.ios`.
    let own: String
    /// The group shared with the notification service extension: `TEAMPREFIX.group.dev.pi2.ios`.
    let shared: String

    /// The app's groups, as this build has them; nil in a build that has either one missing.
    static let app: KeychainGroups? = KeychainGroups(own: KeychainGroup.own, shared: KeychainGroup.id)

    /// Both groups, or nil unless each is a group (`KeychainGroup.group(from:)`), they are two different groups, and
    /// they have the same team's prefix, as one signing gives them: anything else is a build put together wrongly, and
    /// a key kept under it could land where the extension reads it.
    init?(own: String?, shared: String?) {
        guard let own = KeychainGroup.group(from: own), let shared = KeychainGroup.group(from: shared), own != shared,
              own.prefix(11) == shared.prefix(11)
        else { return nil }
        self.own = own
        self.shared = shared
    }
}
