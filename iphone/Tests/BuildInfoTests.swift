import Foundation
import RemoteKit
import Testing
@testable import pi2

// What the project writes into the app's Info.plist by configuration (#1202): the push environment the phone gives the
// relay with its token, and the names Siri takes for pi². The tests run the Debug build, so the Release side is read
// from the project file itself, which is what a Release build expands; `scripts/iphone-sim build --release` and a look
// at its Info.plist (`PI2PushEnvironment`) is the same check on a build.
@Suite struct BuildInfoTests {
    @Test func thisBuildSaysTheEnvironmentItsConfigurationRegistersIn() {
        let written = Bundle.main.infoDictionary?[PushEnvironment.key] as? String
        // Nothing in the app localizes it either (#1230): the localized read answers the same.
        #expect(Bundle.main.object(forInfoDictionaryKey: PushEnvironment.key) as? String == written)
        #if DEBUG
        #expect(written == "development")
        #expect(PushEnvironment.current == .development)
        #else
        #expect(written == "production")
        #expect(PushEnvironment.current == .production)
        #endif
    }

    @Test func onlyTheTwoNamesAreAnEnvironment() {
        #expect(PushEnvironment.environment(from: "development") == .development)
        #expect(PushEnvironment.environment(from: "production") == .production)
        // A build that did not expand the setting, an empty one, or any other spelling: no token goes to the relay.
        for value in [nil, "", "$(PI2_PUSH_ENVIRONMENT)", "Production", " development", "sandbox"] {
            #expect(PushEnvironment.environment(from: value) == nil, "\(value ?? "nil")")
        }
    }

    @Test func debugIsDevelopmentAndReleaseIsProductionInTheProject() throws {
        let project = try Self.project()
        let objects = try #require(project["objects"] as? [String: [String: Any]])
        let rootID = try #require(project["rootObject"] as? String)
        let root = try #require(objects[rootID])
        let listID = try #require(root["buildConfigurationList"] as? String)
        let list = try #require(objects[listID])
        let projectConfigurations = try #require(list["buildConfigurations"] as? [String])
        var byName: [String: String] = [:]
        for id in projectConfigurations {
            let configuration = try #require(objects[id])
            let settings = try #require(configuration["buildSettings"] as? [String: Any])
            let name = try #require(configuration["name"] as? String)
            byName[name] = settings["PI2_PUSH_ENVIRONMENT"] as? String
            // Made as App Attest's environment is, beside it: the two say the same of a build.
            #expect(settings["PI2_PUSH_ENVIRONMENT"] as? String == settings["PI2_APP_ATTEST_ENVIRONMENT"] as? String)
        }
        #expect(byName == ["Debug": "development", "Release": "production"])
        // No target, and no conditional form (`[sdk=…]`, `[arch=…]`), says otherwise for one build.
        #expect(try Self.pushEnvironmentElsewhere(in: project) == [])
    }

    /// What the check above finds, in project files made here: every other setting of the push environment, a name
    /// written after a space or a tab among them, which Xcode reads as the same setting (#1230, from #1226's read).
    @Test func aPushEnvironmentSetElsewhereIsFound() throws {
        #expect(try Self.pushEnvironmentElsewhere(in: Self.madeProject()) == [])
        let cases: [(target: Bool, key: String)] = [
            (true, "PI2_PUSH_ENVIRONMENT"),
            (false, "PI2_PUSH_ENVIRONMENT[sdk=iphoneos*]"),
            (false, " PI2_PUSH_ENVIRONMENT[sdk=iphoneos*]"),
            (false, "\tPI2_PUSH_ENVIRONMENT[arch=arm64]"),
            (true, " PI2_PUSH_ENVIRONMENT"),
            (false, "\n PI2_PUSH_ENVIRONMENT "),
        ]
        for (target, key) in cases {
            let found = try Self.pushEnvironmentElsewhere(in: Self.madeProject(target: target, key: key))
            #expect(!found.isEmpty, "\(key.debugDescription) in \(target ? "a target" : "the project")")
        }
    }

    /// Each setting of the push environment but the project's own plain one, as "key in configuration": a target's, or
    /// a conditional form anywhere. The name is read after any space before it, as Xcode reads it.
    static func pushEnvironmentElsewhere(in project: [String: Any]) throws -> [String] {
        let objects = try #require(project["objects"] as? [String: [String: Any]])
        let rootID = try #require(project["rootObject"] as? String)
        let listID = try #require(objects[rootID]?["buildConfigurationList"] as? String)
        let projectConfigurations = try #require(objects[listID]?["buildConfigurations"] as? [String])
        var found: [String] = []
        for (id, object) in objects where object["isa"] as? String == "XCBuildConfiguration" {
            let settings = object["buildSettings"] as? [String: Any] ?? [:]
            for key in settings.keys where key.drop(while: \.isWhitespace).hasPrefix("PI2_PUSH_ENVIRONMENT") {
                if !projectConfigurations.contains(id) || key != "PI2_PUSH_ENVIRONMENT" {
                    found.append("\(key.debugDescription) in \(id)")
                }
            }
        }
        return found.sorted()
    }

    /// A project file's objects as `pushEnvironmentElsewhere` reads them: the project's Release configuration with the
    /// plain setting, and a target's Release configuration, with `key` added to one of the two.
    static func madeProject(target: Bool = false, key: String? = nil) -> [String: Any] {
        var projectSettings: [String: Any] = ["PI2_PUSH_ENVIRONMENT": "production"]
        var targetSettings: [String: Any] = ["PRODUCT_NAME": "pi2"]
        if let key {
            if target { targetSettings[key] = "development" } else { projectSettings[key] = "development" }
        }
        return [
            "rootObject": "ROOT",
            "objects": [
                "ROOT": ["isa": "PBXProject", "buildConfigurationList": "LIST"],
                "LIST": ["isa": "XCConfigurationList", "buildConfigurations": ["PROJECT-RELEASE"]],
                "PROJECT-RELEASE": ["isa": "XCBuildConfiguration", "name": "Release", "buildSettings": projectSettings],
                "TARGET-RELEASE": ["isa": "XCBuildConfiguration", "name": "Release", "buildSettings": targetSettings],
            ] as [String: [String: Any]],
        ]
    }

    /// The push environment and the Keychain groups are read from the Info.plist as built, not from a localization of it
    /// (#1230, from #1251's security read): an `InfoPlist.strings` answers `object(forInfoDictionaryKey:)` in the
    /// Info.plist's place. Shown on a bundle made here, outside the app, so that nothing is added to what ships.
    @Test func theValuesReadDoNotFollowALocalizedInfoPlist() throws {
        let built = [
            "PI2PushEnvironment": "development",
            "PI2KeychainAccessGroup": "ABCDE12345.group.dev.pi2.ios",
            "PI2KeychainOwnGroup": "ABCDE12345.dev.pi2.ios",
        ]
        let localized = [
            "PI2PushEnvironment": "production",
            "PI2KeychainAccessGroup": "ZZZZZ99999.group.dev.pi2.ios",
            "PI2KeychainOwnGroup": "ZZZZZ99999.dev.pi2.ios",
        ]
        let folder = FileManager.default.temporaryDirectory.appending(path: "pi2-build-info-\(UUID().uuidString).bundle")
        defer { try? FileManager.default.removeItem(at: folder) }
        let bundle = try Self.madeBundle(at: folder, built: built, localized: localized)
        // The localization is one the bundle answers with: what the old read took.
        for (key, value) in localized {
            #expect(bundle.object(forInfoDictionaryKey: key) as? String == value, "\(key)")
        }
        #expect(PushEnvironment.environment(in: bundle) == .development)
        #expect(KeychainGroup.value("PI2KeychainAccessGroup", in: bundle) == "ABCDE12345.group.dev.pi2.ios")
        #expect(KeychainGroup.value("PI2KeychainOwnGroup", in: bundle) == "ABCDE12345.dev.pi2.ios")
    }

    /// A bundle in `folder` with an Info.plist of `built` and an `en.lproj/InfoPlist.strings` of `localized`.
    static func madeBundle(at folder: URL, built: [String: String], localized: [String: String]) throws -> Bundle {
        let lproj = folder.appending(path: "en.lproj")
        try FileManager.default.createDirectory(at: lproj, withIntermediateDirectories: true)
        var info: [String: Any] = built
        info["CFBundleIdentifier"] = "dev.pi2.test.\(UUID().uuidString)"
        info["CFBundleDevelopmentRegion"] = "en"
        info["CFBundlePackageType"] = "BNDL"
        try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
            .write(to: folder.appending(path: "Info.plist"))
        let strings = localized.map { "\"\($0.key)\" = \"\($0.value)\";" }.joined(separator: "\n")
        try Data(strings.utf8).write(to: lproj.appending(path: "InfoPlist.strings"))
        return try #require(Bundle(url: folder))
    }

    @Test func siriTakesPiSquaredForTheApp() throws {
        let names = try #require(Bundle.main.object(forInfoDictionaryKey: "INAlternativeAppNames") as? [[String: String]])
        #expect(names.map { $0["INAlternativeAppName"] } == ["pi squared"])
        // Apple's limits: three names at most, and never the display name itself.
        #expect(names.count <= 3)
        let display = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
        #expect(display == "pi²")
        #expect(!names.contains { $0["INAlternativeAppName"] == display })
    }

    /// `iphone/pi2.xcodeproj/project.pbxproj`, read beside this file in the checkout.
    static func project() throws -> [String: Any] {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appending(path: "../pi2.xcodeproj/project.pbxproj").standardizedFileURL
        let data = try Data(contentsOf: file)
        return try #require(try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
    }
}
