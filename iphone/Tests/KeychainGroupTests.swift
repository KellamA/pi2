import Foundation
import LocalAuthentication
import Security
import Testing
@testable import pi2

// The Keychain groups of the phone's items (docs/iphone.md 3.2; #682, #1086): the app's own and the one it shares with
// its notification service extension, the values the build expanded into `PI2KeychainOwnGroup` and
// `PI2KeychainAccessGroup`, which are groups only when a signed build put the team's prefix in them. No Keychain call is
// made: what a signed build does with the groups is the owner's phone's to show (Settings' debug section,
// `KeychainGroupCheck`; docs/iphone-app.md "The extensions": an unsigned build has no Keychain at all). What is checked
// here is every query the app makes of the Keychain, which is where a group named, or left out, decides where an item
// lands.
@Suite struct KeychainGroupTests {
    static let own = "ABCDE12345.dev.pi2.ios"
    static let shared = "ABCDE12345.group.dev.pi2.ios"
    static let groups = KeychainGroups(own: own, shared: shared)!

    /// The items 3.2 puts in the shared group, written out here rather than read from `KeyItem.shared`, so that a
    /// change to the flag is caught too.
    static let sharedItems: Set<KeyItem> = [.recordKey, .macRecord]

    @Test func everyItemIsWrittenAndReadInTheGroup32Names() throws {
        // iOS puts an item added with no group in the first group the entitlements list: every query names one, the
        // app's own for every key of its own and the Face ID marks, the shared one for the record key and the Mac's
        // record alone.
        for item in KeyItem.allCases {
            let expected = Self.sharedItems.contains(item) ? Self.shared : Self.own
            #expect(SystemKeychain.group(of: item, in: Self.groups) == expected, "\(item)")
            let queries = [
                try SystemKeychain.query(item, groups: Self.groups),
                try SystemKeychain.addition(Data([1, 2, 3]), as: item, groups: Self.groups),
                try SystemKeychain.reading(item, context: LAContext(), groups: Self.groups),
            ]
            for query in queries {
                #expect(query[kSecAttrAccessGroup as String] as? String == expected, "\(item) names no group or the wrong one")
                #expect(query[kSecAttrAccount as String] as? String == item.rawValue)
                #expect(query[kSecAttrService as String] as? String == SystemKeychain.service)
            }
        }
        #expect(KeyItem.allCases.filter { !Self.sharedItems.contains($0) }.allSatisfy {
            SystemKeychain.group(of: $0, in: Self.groups) != Self.shared
        })
    }

    /// The notice records (#1084) are the one other kind of item allowed in the shared group, and every query of them
    /// names it: the add, the read, the take, the forgetting by need, the listing for the bound and the wipe. Never the
    /// app's own group, never synchronised, and readable after the first unlock on this phone only.
    @Test func everyQueryOfTheNoticeRecordsNamesTheSharedGroup() throws {
        let token = try #require(PushNoticeToken.make())
        let record = PushNoticeRecord(pairing: "p", item: "i", need: "n-1", kind: "approval", whole: true, projectId: nil, conversationId: nil, kept: Date())
        let addition = try PushNoticeKeychain.addition(record, as: token, group: Self.shared)
        let queries = [
            PushNoticeKeychain.base(group: Self.shared), PushNoticeKeychain.one(token, group: Self.shared), addition,
            PushNoticeKeychain.reading(token, group: Self.shared), PushNoticeKeychain.ofNeed("n-1", group: Self.shared),
            PushNoticeKeychain.listing(group: Self.shared),
        ]
        for query in queries {
            #expect(query[kSecAttrAccessGroup as String] as? String == Self.shared)
            #expect(query[kSecAttrService as String] as? String == PushNoticeKeychain.service)
            #expect(query[kSecAttrSynchronizable as String] as? Bool == false)
            #expect(query[kSecUseDataProtectionKeychain as String] as? Bool == true)
        }
        #expect(addition[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        #expect(addition[kSecAttrLabel as String] as? String == "n-1")
        #expect(PushNoticeKeychain.service != SystemKeychain.service, "apart from the keys, so that no key's query reaches a record")
        // The store is made with the shared group the extension and the app both name, and none without it.
        #expect(PushNoticeKeychain.shared == nil && KeychainGroup.id == nil, "an unsigned build has no group, and no store")
    }

    @Test func noItemIsWrittenOrReadWithoutBothGroups() throws {
        // A build that cannot work out its groups keeps nothing in the Keychain, rather than leave the group to iOS.
        let keychain = SystemKeychain(groups: nil)
        for item in KeyItem.allCases {
            #expect(throws: KeysError.noKeychainGroup) { try SystemKeychain.query(item, groups: nil) }
            #expect(throws: KeysError.noKeychainGroup) { try keychain.write(Data([1]), as: item) }
            #expect(throws: KeysError.noKeychainGroup) { try keychain.read(item, context: LAContext()) }
        }
    }

    @Test func deletingAnItemReachesEveryGroup() {
        // Writing deletes first: with no group named, a copy of the item left in another group by an earlier build
        // goes too, as the wipe's searches do.
        for item in KeyItem.allCases {
            let removal = SystemKeychain.removal(item)
            #expect(removal[kSecAttrAccessGroup as String] == nil)
            #expect(removal[kSecAttrAccount as String] as? String == item.rawValue)
            #expect(removal[kSecAttrService as String] as? String == SystemKeychain.service)
        }
    }

    @Test func theTwoGroupsAreTwoOfOneTeam() {
        #expect(KeychainGroups(own: Self.own, shared: Self.shared) == Self.groups)
        // Either one missing, or with no team's prefix, as an unsigned build has them.
        #expect(KeychainGroups(own: nil, shared: Self.shared) == nil)
        #expect(KeychainGroups(own: Self.own, shared: nil) == nil)
        #expect(KeychainGroups(own: "dev.pi2.ios", shared: "group.dev.pi2.ios") == nil)
        #expect(KeychainGroups(own: "$(AppIdentifierPrefix)dev.pi2.ios", shared: Self.shared) == nil)
        // The same group twice: the app's own keys would be where the extension reads.
        #expect(KeychainGroups(own: Self.shared, shared: Self.shared) == nil)
        // Two teams' prefixes: not one signing.
        #expect(KeychainGroups(own: "ZZZZZ99999.dev.pi2.ios", shared: Self.shared) == nil)
    }

    @Test func theAppsOwnGroupIsItsApplicationIdentifier() {
        // In the simulator `$(AppIdentifierPrefix)` expands to nothing, which leaves what follows it: the app's own group
        // is its bundle identifier, so with a team's prefix it is the application identifier, the group only the app is
        // in; the shared group is the one the entitlements name.
        #expect(Bundle.main.object(forInfoDictionaryKey: "PI2KeychainOwnGroup") as? String == Bundle.main.bundleIdentifier)
        #expect(Bundle.main.object(forInfoDictionaryKey: "PI2KeychainOwnGroup") as? String == "dev.pi2.ios")
        #expect(Bundle.main.object(forInfoDictionaryKey: "PI2KeychainAccessGroup") as? String == "group.dev.pi2.ios")
    }

    @Test func theDebugSectionSaysWhereEachItemIs() {
        let placements = [
            KeyPlacement(name: "channel-key", group: Self.own),
            KeyPlacement(name: "device-key", group: Self.shared),
            KeyPlacement(name: "mac", group: Self.shared),
            KeyPlacement(name: "someone-else", group: "ZZZZZ99999.other"),
        ]
        let lines = KeychainGroupCheck.lines(placements, groups: Self.groups)
        #expect(lines.map(\.verdict) == [.right, .wrong(expected: Self.own), .right, .notOurs])
        #expect(KeychainGroupCheck.summary(lines, groups: Self.groups) == "Keychain groups: WRONG for device-key. 1 other item(s) the app can reach.")

        let right = KeychainGroupCheck.lines(Array(placements.prefix(1)) + [placements[2]], groups: Self.groups)
        #expect(KeychainGroupCheck.summary(right, groups: Self.groups) == "Keychain groups: all 2 of pi²'s items are where 3.2 puts them.")
        #expect(KeychainGroupCheck.role(of: Self.own, groups: Self.groups) == "the app's own")
        #expect(KeychainGroupCheck.role(of: Self.shared, groups: Self.groups) == "shared with the notification extension")

        // The simulator's file has no groups, and says so rather than pass.
        let file = KeychainGroupCheck.lines([KeyPlacement(name: "device-key", group: nil)], groups: nil)
        #expect(file.map(\.verdict) == [.noGroup])
        #expect(KeychainGroupCheck.summary(file, groups: nil).contains("check on a signed phone"))
        #expect(KeychainGroupCheck.summary([], groups: nil).contains("check on a signed phone"))
    }
    /// The notice records (#1084) are counted, by group, and never named: a record's account is its token, the proof a
    /// notification was verified, and nothing in the section, a line, a group's words or the summary to send back, may
    /// hold one.
    @Test func theDebugSectionCountsNoticeRecordsAndNeverShowsAToken() throws {
        let tokens = try (0..<3).map { _ in try #require(PushNoticeToken.make()) }
        func record(_ token: String, in group: String) -> [String: Any] {
            [kSecAttrService as String: PushNoticeKeychain.service, kSecAttrAccount as String: token,
             kSecAttrLabel as String: "n-1", kSecAttrAccessGroup as String: group]
        }
        // As the Keychain's search describes them: two records in the shared group, one in the app's own, and a key.
        let attributes: [[String: Any]] = [
            record(tokens[0], in: Self.shared), record(tokens[1], in: Self.shared), record(tokens[2], in: Self.own),
            [kSecAttrService as String: SystemKeychain.service, kSecAttrAccount as String: "mac", kSecAttrAccessGroup as String: Self.shared],
        ]
        let placements = attributes.map(KeyPlacement.from)
        #expect(placements.map(\.name) == [KeyPlacement.noticeRecord, KeyPlacement.noticeRecord, KeyPlacement.noticeRecord, "mac"])

        // Counted by their service alone (#1122): an item of another service whose name has a token's shape, in the
        // shared group, is not taken for a record. It is shown as what it is, not pi²'s, and still never by its name,
        // whether the Keychain's search named it or it came by another way.
        let stranger = try #require(PushNoticeToken.make())
        let other = KeyPlacement.from([
            kSecAttrService as String: "someone.else", kSecAttrAccount as String: stranger, kSecAttrAccessGroup as String: Self.shared,
        ])
        #expect(other.kind == .tokenShaped && other.name == KeyPlacement.tokenShaped && other.group == Self.shared)
        let lines = KeychainGroupCheck.lines(
            placements + [other, KeyPlacement(name: tokens[0], group: Self.shared)], groups: Self.groups)
        #expect(lines.map(\.name) == ["mac", "1 notice record", "2 notice records", "2 items named like a token"])
        #expect(lines.map(\.verdict) == [.right, .wrong(expected: Self.shared), .right, .notOurs])
        let summary = KeychainGroupCheck.summary(lines, groups: Self.groups)
        let shown = lines.flatMap { [$0.name, $0.group ?? "", $0.id, KeychainGroupCheck.role(of: $0.group, groups: Self.groups)] } + [summary]
        for token in tokens + [stranger] {
            #expect(!shown.contains { $0.contains(token) }, "a token is shown")
        }
        #expect(summary == "Keychain groups: WRONG for 1 notice record. 2 other item(s) the app can reach.")
        // With every record where it belongs, the count is of items, the records each one.
        let right = KeychainGroupCheck.lines(placements.filter { $0.group == Self.shared } + [other], groups: Self.groups)
        #expect(KeychainGroupCheck.summary(right, groups: Self.groups)
            == "Keychain groups: all 3 of pi²'s items are where 3.2 puts them. 1 other item(s) the app can reach.")

        // Nor as text: a response and the records in memory say only whether there is one.
        let response = PushResponse(action: "allowOnce", userInfo: [PushUserInfo.notice: tokens[0], PushUserInfo.need: "n-1"], reply: "secret")
        let memory = PushNoticeMemory()
        try memory.keep(
            PushNoticeRecord(pairing: "p", item: "i", need: "n-1", kind: "approval", whole: true, projectId: nil, conversationId: nil, kept: Date()),
            as: tokens[1])
        for text in [String(describing: response), String(reflecting: response), "\(Mirror(reflecting: response).children.map(\.value))",
                     String(describing: memory), "\(Mirror(reflecting: memory).children.map(\.value))"] {
            #expect(!tokens.contains { text.contains($0) } && !text.contains("secret"), "\(text.count) characters hold a token or the reply")
        }
    }

    /// Each kind is told by what the item is, never by a name it was given (#1128): an item of another service whose
    /// account is literally "notice record", or "an item named like a token", is one line of its own, not pi²'s, and is
    /// counted as neither; a record is a record whatever its account says.
    @Test func theDebugSectionTellsAKindByItsServiceNotItsName() throws {
        let named = [KeyPlacement.noticeRecord, KeyPlacement.tokenShaped].map { name in
            KeyPlacement.from([
                kSecAttrService as String: "someone.else", kSecAttrAccount as String: name, kSecAttrAccessGroup as String: Self.shared,
            ])
        }
        #expect(named.map(\.kind) == [.named, .named])
        let record = KeyPlacement.from([
            kSecAttrService as String: PushNoticeKeychain.service, kSecAttrAccount as String: "mac", kSecAttrAccessGroup as String: Self.shared,
        ])
        #expect(record.kind == .noticeRecord && record.name == KeyPlacement.noticeRecord)
        // Given by name alone, as a store with no groups lists it, the same.
        let listed = named + [KeyPlacement(name: KeyPlacement.noticeRecord, group: Self.shared), record]
        let lines = KeychainGroupCheck.lines(listed, groups: Self.groups)
        #expect(lines.map(\.name) == [KeyPlacement.noticeRecord, KeyPlacement.tokenShaped, KeyPlacement.noticeRecord, "1 notice record"])
        #expect(lines.map(\.verdict) == [.notOurs, .notOurs, .notOurs, .right])
        #expect(KeychainGroupCheck.summary(lines, groups: Self.groups)
            == "Keychain groups: all 1 of pi²'s items are where 3.2 puts them. 3 other item(s) the app can reach.")
    }

    @Test func aSignedBuildsGroupIsTheOneTheEntitlementsGive() {
        #expect(KeychainGroup.group(from: "ABCDE12345.group.dev.pi2.ios") == "ABCDE12345.group.dev.pi2.ios")
    }

    @Test func aBuildWithNoPrefixNamesNoGroup() {
        // What the simulator's Info.plist holds: `$(AppIdentifierPrefix)` expands to nothing without a profile.
        #expect(KeychainGroup.group(from: "group.dev.pi2.ios") == nil)
        #expect(KeychainGroup.group(from: "$(AppIdentifierPrefix)group.dev.pi2.ios") == nil)
        #expect(KeychainGroup.group(from: "") == nil)
        #expect(KeychainGroup.group(from: nil) == nil)
        // A prefix that is not a team's, and nothing after it.
        #expect(KeychainGroup.group(from: "ABCDE1234.group.dev.pi2.ios") == nil)
        #expect(KeychainGroup.group(from: "abcde12345.group.dev.pi2.ios") == nil)
        #expect(KeychainGroup.group(from: "ABCDE12345.") == nil)
    }

    @Test func theTestBuildHasNoGroup() {
        // The test host is a simulator build, unsigned, and its Info.plist's value has no prefix: nothing may name a
        // group there, which is what the app and the extension did before #682.
        #expect(KeychainGroup.id == nil)
        #expect(KeychainGroup.own == nil)
        #expect(KeychainGroups.app == nil)
        #expect(SystemKeychain().groups == nil)
    }

    @Test func aListAndAWipeGoThroughBothAccessGroups() {
        // The first launch's wipe and Unpair must empty the shared group as well as the app's own (3.2, 3.6), and the
        // list that checks the wipe must reach both. A simulator build has no shared group to leave items in, so the
        // searches themselves are what is checked here: reaching one group and not the other fails this test.
        // With no group named, a search matches every group the app is in (Apple's "Sharing access to keychain items
        // among a collection of apps"); each named group is searched as well, so that the wipe does not rest on that
        // alone. A build with no groups still searches with none, so its wipe works.
        let none = SystemKeychain.searches(nil)
        #expect(!none.isEmpty)
        #expect(none.allSatisfy { $0.group == nil })

        let all = SystemKeychain.searches(Self.groups)
        #expect(all.count == none.count * 3)
        let classes = none.map { $0.itemClass as String }
        for group in [nil, Self.own, Self.shared] as [String?] {
            #expect(all.filter { $0.group == group }.map { $0.itemClass as String } == classes)
        }
    }
}
