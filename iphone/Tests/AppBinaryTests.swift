import Foundation
import Testing

/// What the phone's app holds of the presented page's view: nothing (#1294). The phone shows a presented page as the
/// picture the Mac drew of it and never runs one, so TranscriptKit's `PresentedPageView`, its scheme handler, its rules
/// and the script taken away are compiled for the Mac alone; and with them the names of the WebKit calls that are not
/// public which the Mac's view uses to end a page's process (`_killWebContentProcessAndResetState`,
/// `_webProcessIdentifier`), which a scan of the binary for private selectors would find. The phone's Release build
/// held both names before this test (#1294's measurement 10). This scans the built app's own executables, the test
/// bundle left out; the build CI runs the tests on is Debug, and the Release build is checked by `nm` and `strings`.
struct AppBinaryTests {
    @Test func theAppHoldsNoneOfThePresentedPagesView() throws {
        let app = Bundle.main.bundleURL.resolvingSymlinksInPath()
        let tests = Bundle(for: AppBinaryMarker.self).bundleURL.resolvingSymlinksInPath().path
        var searched: [String] = []
        var heldControl = false
        let walker = FileManager.default.enumerator(at: app, includingPropertiesForKeys: [.isRegularFileKey])
        while let url = walker?.nextObject() as? URL {
            let path = url.resolvingSymlinksInPath().path
            if path.hasPrefix(tests) || url.pathExtension == "xctest" {
                walker?.skipDescendants()
                continue
            }
            guard (try? url.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true,
                  let data = try? Data(contentsOf: url, options: .mappedIfSafe), data.count > 4,
                  [[0xCF, 0xFA, 0xED, 0xFE], [0xCA, 0xFE, 0xBA, 0xBE]].contains(Array(data.prefix(4))) else { continue }
            searched.append(url.lastPathComponent)
            if data.range(of: Data("TranscriptUIKitView".utf8)) != nil { heldControl = true }
            for name in ["_killWebContentProcessAndResetState", "_webProcessIdentifier", "PresentedPageView", "PresentedSchemeHandler", "pi2-presented"] {
                #expect(data.range(of: Data(name.utf8)) == nil, "\(url.lastPathComponent) holds \(name)")
            }
        }
        #expect(!searched.isEmpty, "the app's executables were searched")
        #expect(heldControl, "the control: the search finds the conversation's page's view, which the app does hold, in \(searched)")
    }
}

/// A class of the test bundle's own, to find the bundle by.
final class AppBinaryMarker {}
