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
        let written = Bundle.main.object(forInfoDictionaryKey: PushEnvironment.key) as? String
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
        for (id, object) in objects where object["isa"] as? String == "XCBuildConfiguration" {
            let settings = object["buildSettings"] as? [String: Any] ?? [:]
            for key in settings.keys where key.hasPrefix("PI2_PUSH_ENVIRONMENT") {
                #expect(projectConfigurations.contains(id), "\(key) is set in \(id), not the project's")
                #expect(key == "PI2_PUSH_ENVIRONMENT", "\(key) in \(id)")
            }
        }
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
