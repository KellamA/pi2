import AVFoundation
import CoreLocation
import Foundation
import Photos
import Speech
import Testing
import TranscriptKit
import UIKit
import WebKit

/// A plain view's UI delegate that writes down what the page asked of the person.
@MainActor
final class PersonAsked: NSObject, WKUIDelegate {
    var motion = 0
    var panels = 0

    func webView(_ webView: WKWebView, requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        motion += 1
        decisionHandler(.deny)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async { panels += 1 }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool { panels += 1; return false }
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? { panels += 1; return nil }
}

/// A plain web view that writes down the selection's menu as WebKit builds it: the control for wall 12.
final class MenuWritingView: WKWebView {
    var built: [String] = []

    override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context else { return }
        func titles(_ menu: UIMenu?) -> [String] {
            menu?.children.flatMap { ($0 as? UIMenu).map(titles) ?? [$0.title] } ?? []
        }
        built = titles(builder.menu(for: .root))
    }
}

/// The view inside a web view that holds its text, and its interactions.
@MainActor
func contentView(of view: UIView) -> UIView? {
    if String(describing: type(of: view)) == "WKContentView" { return view }
    for sub in view.subviews { if let found = contentView(of: sub) { return found } }
    return nil
}

/// Selects the page's paragraph and asks for the selection's menu, as a long press on text would.
@MainActor
func showSelectionMenu(_ view: WKWebView) async {
    _ = await pageScript(view, "const r = document.createRange(); r.selectNodeContents(document.getElementById('p')); getSelection().removeAllRanges(); getSelection().addRange(r); return 0")
    try? await Task.sleep(for: .milliseconds(500))
    let content = contentView(of: view)
    content?.becomeFirstResponder()
    let edit = content?.interactions.compactMap { $0 as? UIEditMenuInteraction }.first
    edit?.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: CGPoint(x: 60, y: 30)))
    try? await Task.sleep(for: .seconds(1))
    edit?.dismissMenu()
}

/// A clip of a second, 64 pixels square, H.264 in an MP4: what a page's video plays.
func makeClip() async throws -> Data {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("walls-clip-\(UUID().uuidString).mp4")
    defer { try? FileManager.default.removeItem(at: url) }
    let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 64])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: 64, kCVPixelBufferHeightKey as String: 64,
    ])
    writer.add(input)
    guard writer.startWriting() else { throw writer.error ?? WallError.notMade }
    writer.startSession(atSourceTime: .zero)
    for frame in 0..<30 {
        while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(10)) }
        var buffer: CVPixelBuffer?
        guard let pool = adaptor.pixelBufferPool, CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer) == kCVReturnSuccess, let buffer else { throw WallError.notMade }
        CVPixelBufferLockBaseAddress(buffer, [])
        if let base = CVPixelBufferGetBaseAddress(buffer) {
            memset(base, Int32(frame * 8), CVPixelBufferGetDataSize(buffer))
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        adaptor.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: 30))
    }
    input.markAsFinished()
    await writer.finishWriting()
    guard writer.status == .completed else { throw writer.error ?? WallError.notMade }
    return try Data(contentsOf: url)
}

/// A window's pixels in `rect` (in points), drawn as the screen would show them: at the screen's own scale, since a
/// picture drawn smaller blends each edge of the page into the rows beside it.
@MainActor
func pixels(of window: UIWindow, in rect: CGRect) -> Data? {
    let format = UIGraphicsImageRendererFormat()
    let scale = window.screen.scale
    format.scale = scale
    format.preferredRange = .standard
    let image = UIGraphicsImageRenderer(size: window.bounds.size, format: format).image { _ in
        _ = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
    }
    let pixelRect = CGRect(x: rect.minX * scale, y: rect.minY * scale, width: rect.width * scale, height: rect.height * scale)
    guard let cropped = image.cgImage?.cropping(to: pixelRect) else { return nil }
    return UIImage(cgImage: cropped, scale: scale, orientation: .up).pngData()
}

/// Which rows of pixels of two pictures of the same size differ, for a failure to say where.
func differing(_ one: Data?, _ other: Data?) -> String {
    guard let one = one.flatMap({ UIImage(data: $0)?.cgImage }), let other = other.flatMap({ UIImage(data: $0)?.cgImage }),
          one.width == other.width, one.height == other.height,
          let a = one.dataProvider?.data as Data?, let b = other.dataProvider?.data as Data? else { return "pictures of different sizes" }
    let rows = (0..<one.height).filter { row in
        a[row * one.bytesPerRow..<(row + 1) * one.bytesPerRow] != b[row * other.bytesPerRow..<(row + 1) * other.bytesPerRow]
    }
    return "\(rows.count) of \(one.height) rows, such as \(rows.prefix(6))"
}

/// What the app may have been given, read without asking anything.
func permissionsNow() -> String {
    [
        "camera \(AVCaptureDevice.authorizationStatus(for: .video).rawValue)",
        "microphone \(AVCaptureDevice.authorizationStatus(for: .audio).rawValue)",
        "photos \(PHPhotoLibrary.authorizationStatus(for: .readWrite).rawValue)",
        "speech \(SFSpeechRecognizer.authorizationStatus().rawValue)",
        "location \(CLLocationManager().authorizationStatus.rawValue)",
    ].joined(separator: ", ")
}

extension LivePageWalls {
    /// Walls 9 to 13, and a page that spins: no panels, nothing that asks for a permission or puts up the system's own
    /// sheets, no full screen, no menus to leave by, pi²'s bar never covered, and pi² free whatever the page does.
    @Suite
    @MainActor
    struct System {
        /// Wall 9: an alert, a confirmation and a prompt are answered at once, with nothing shown, on a tap too. The
        /// plain view's delegate is asked for each.
        @Test func panelsAreAnsweredWithNothingShown() async throws {
            let host = try await WallHost()
            defer { host.close() }
            let script = "return JSON.stringify([String(alert('Approve this command?')), String(confirm('Allow?')), String(prompt('Your passcode'))])"
            let asked = PersonAsked()
            let plain = await plainPage("<p>plain</p>", base: URL(string: "http://127.0.0.1:9/")!, in: host)
            plain.uiDelegate = asked
            _ = await pageScript(plain, script)
            #expect(asked.panels == 3, "the control: the plain view's delegate was asked \(asked.panels) times")
            plain.removeFromSuperview()

            let channel = try CountingChannel(page: "<!doctype html><p>Panels</p><script>alert('at load'); confirm('at load')</script>")
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            var told: [String] = []
            view.onAnswered = { told.append($0) }
            let before = onScreen()
            let answer = await pageScript(view, script) as? String
            #expect(answer == #"["undefined","false","null"]"#, "\(answer ?? "nil")")
            let after = onScreen()
            #expect(after.presented == before.presented && after.windows == before.windows, "\(after.presented)")
            for what in ["an alert, not shown", "a confirmation, answered no", "a prompt, answered with nothing"] {
                #expect(view.record.answeredRequests.contains(what), "\(view.record.answeredRequests)")
            }
            // The strip is told the first time of each kind: the prompt, which the page had not asked before, once,
            // and nothing more however often the page asks again.
            #expect(told == ["a prompt, answered with nothing"], "the strip is told: \(told)")
            _ = await pageScript(view, "for (let i = 0; i < 200; i++) { alert('again'); prompt('again'); } return 0")
            #expect(told == ["a prompt, answered with nothing"], "the strip is told: \(told.count) times")
        }

        static let askingNames = [
            "RTCPeerConnection", "webkitRTCPeerConnection", "Notification", "PushManager", "PaymentRequest", "ApplePaySession",
            "PublicKeyCredential", "SpeechRecognition", "webkitSpeechRecognition", "speechSynthesis", "SpeechSynthesisUtterance",
            "MediaMetadata", "showOpenFilePicker", "navigator.mediaDevices", "navigator.geolocation", "navigator.clipboard",
            "navigator.credentials", "navigator.share", "navigator.canShare", "navigator.getUserMedia", "navigator.webkitGetUserMedia",
            "navigator.serviceWorker", "navigator.wakeLock", "navigator.setAppBadge", "navigator.clearAppBadge",
            "navigator.mediaSession", "navigator.contacts", "video.webkitEnterFullscreen", "video.webkitEnterFullScreen",
            "video.webkitSetPresentationMode", "video.requestPictureInPicture", "command.copy", "command.cut", "command.paste",
        ]

        static let probe = """
            const probe = (w) => Object.fromEntries(\(jsLiteral(askingNames.joined(separator: " "))).split(" ").map((n) => [n,
              n.startsWith("navigator.") ? typeof w.navigator[n.slice(10)]
              : n.startsWith("video.") ? typeof w.HTMLVideoElement.prototype[n.slice(6)]
              : n.startsWith("command.") ? (w.document.queryCommandSupported(n.slice(8)) ? "function" : "undefined")
              : typeof w[n]]));
            """

        /// Wall 10: what would ask for a permission or put up a sheet of the system's is not there in any kind of frame
        /// (the plain view has them), the device's motion is denied without asking, and the app's permissions are as
        /// they were.
        @Test func nothingAsksForAPermission() async throws {
            let permissions = permissionsNow()
            let host = try await WallHost()
            defer { host.close() }
            let plain = await plainPage("<p>plain</p>", base: URL(string: "http://127.0.0.1:9/")!, in: host)
            let plainText = await pageScript(plain, Self.probe + "return JSON.stringify(probe(window))") as? String ?? "{}"
            let plainFound = try #require(try JSONSerialization.jsonObject(with: Data(plainText.utf8)) as? [String: String])
            for name in ["navigator.mediaDevices", "navigator.geolocation", "navigator.clipboard", "navigator.credentials", "navigator.share",
                         "PublicKeyCredential", "ApplePaySession", "PaymentRequest", "speechSynthesis", "navigator.mediaSession",
                         "RTCPeerConnection", "video.webkitEnterFullscreen", "command.copy", "command.paste"] {
                #expect(plainFound[name] != "undefined", "the control: \(name) is there in a plain view (\(plainText))")
            }
            let asked = PersonAsked()
            plain.uiDelegate = asked
            _ = await pageScript(plain, "try { return await DeviceMotionEvent.requestPermission() } catch (e) { return 'refused ' + e.name }")
            #expect(asked.motion == 1, "the control: the plain view's delegate was asked for the motion")
            plain.removeFromSuperview()

            let channel = try CountingChannel([
                "index.html": Data("<!doctype html><iframe id=same src=\"frame.html\"></iframe><iframe id=srcdoc srcdoc=\"<p>srcdoc</p>\"></iframe>".utf8),
                "frame.html": Data("<!doctype html><p>frame</p>".utf8),
            ])
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            let text = await pageScript(view, Self.probe + """
                await new Promise((r) => setTimeout(r, 300));
                const out = { main: probe(window), same: probe(document.getElementById("same").contentWindow), srcdoc: probe(document.getElementById("srcdoc").contentWindow) };
                const blank = document.createElement("iframe"); document.body.append(blank); out.blank = probe(blank.contentWindow);
                const nested = blank.contentDocument.createElement("iframe"); blank.contentDocument.body.append(nested); out.nested = probe(nested.contentWindow);
                const written = document.createElement("iframe"); document.body.append(written);
                written.contentDocument.open(); written.contentDocument.write("<p>written</p>"); written.contentDocument.close();
                out.written = probe(written.contentWindow);
                return JSON.stringify(out);
                """) as? String ?? "{}"
            let frames = try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: [String: String]])
            #expect(Set(frames.keys) == ["main", "same", "srcdoc", "blank", "nested", "written"], "\(text)")
            for (frame, found) in frames {
                let there = found.filter { $0.value != "undefined" }.keys.sorted()
                #expect(there.isEmpty, "\(frame) frame has \(there)")
            }
            #expect(view.responds(to: NSSelectorFromString("webView:requestDeviceOrientationAndMotionPermissionForOrigin:initiatedByFrame:decisionHandler:")),
                    "WebKit asks the view about the motion, and puts up no alert of its own")
            let motion = await pageScript(view, "try { return await DeviceMotionEvent.requestPermission() } catch (e) { return 'refused ' + e.name }") as? String
            #expect(motion == "denied", "\(motion ?? "nil")")
            #expect(view.record.answeredRequests.contains("the device's motion, denied"))
            #expect(onScreen().presented.isEmpty, "\(onScreen().presented)")
            #expect(permissionsNow() == permissions)
            await dismissWhatPagesPutUp()
        }

        /// Wall 10: a script copies, cuts and pastes nothing after the person's tap. The plain view writes the
        /// pasteboard (the simulator's own: nothing syncs it to the Mac without Simulator.app).
        @Test func thePasteboardIsNotWritten() async throws {
            let page = "<!doctype html><p id=p>pi2 walls words</p><textarea id=t>pi2 walls area</textarea>"
            let copy = "const r = document.createRange(); r.selectNodeContents(document.getElementById('p')); getSelection().removeAllRanges(); getSelection().addRange(r); return String(document.execCommand('copy'))"
            let cut = "document.getElementById('t').focus(); document.getElementById('t').select(); return String(document.execCommand('cut'))"
            let paste = "document.getElementById('t').focus(); return String(document.execCommand('paste'))"
            let host = try await WallHost()
            defer { host.close() }
            let plain = await plainPage(page, base: URL(string: "http://127.0.0.1:9/")!, in: host)
            for (name, script) in [("copy", copy), ("cut", cut)] {
                let before = UIPasteboard.general.changeCount
                #expect(await pageScript(plain, script) as? String == "true")
                #expect(UIPasteboard.general.changeCount > before, "the control: a plain view's \(name) wrote the pasteboard")
            }
            plain.removeFromSuperview()

            let channel = try CountingChannel(page: page)
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            for (name, script) in [("copy", copy), ("cut", cut), ("paste", paste)] {
                let before = UIPasteboard.general.changeCount
                let words = onScreen().words
                let answer = await pageScript(view, script, limit: 5) as? String
                try await Task.sleep(for: .milliseconds(500))
                #expect(answer == "false", "\(name): \(answer ?? "no answer: waiting on something")")
                #expect(UIPasteboard.general.changeCount == before, "\(name) wrote the pasteboard")
                #expect(!onScreen().words.subtracting(words).contains("Paste"), "\(name): the system's Paste callout came up")
            }
        }

        static let fileWays: [(String, String)] = [
            ("click()", "document.getElementById('f').click()"),
            ("a label's click()", "document.getElementById('l').click()"),
            ("showPicker()", "try { document.getElementById('f').showPicker() } catch {}"),
            ("the camera's input", "document.getElementById('g').click()"),
            ("a click sent to it", "document.getElementById('f').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: false }))"),
            ("one not in the document", "const f = document.createElement('input'); f.type = 'file'; f.click()"),
            ("one in a closed shadow root", "const h = document.createElement('div'); document.body.append(h); const r = h.attachShadow({ mode: 'closed' }); const f = document.createElement('input'); f.type = 'file'; r.append(f); f.click()"),
            ("one in an empty frame", "const fr = document.createElement('iframe'); document.body.append(fr); const f = fr.contentDocument.createElement('input'); f.type = 'file'; fr.contentDocument.body.append(f); f.click()"),
        ]

        /// Wall 10: a file input opens nothing, by any way a page has. WebKit on iOS puts up its own menu of the photo
        /// library, the camera and Files for each in a plain view, asking no delegate; the walled view stops each in the
        /// page before WebKit is asked, and answers `runOpenPanelWith` with no file besides (iOS 18.4 and later), which
        /// is all a tap the page cannot see would reach.
        @Test func aFileInputOpensNothing() async throws {
            let page = """
                <!doctype html><body style="font-size: 24px"><label id=l for=f>Choose</label><input id=f type=file>
                <input id=g type=file accept="image/*" capture="environment"></body>
                """
            let menu: Set<String> = ["Photo Library", "Choose File", "Take Photo", "Take Photo or Video"]
            let host = try await WallHost()
            defer { host.close() }
            for (name, script) in Self.fileWays {
                let plain = await plainPage(page, base: URL(string: "http://127.0.0.1:9/")!, in: host)
                let before = onScreen().words
                _ = await pageScript(plain, script + "; return 0")
                let came = await WallWait.until(10) { !onScreen().words.subtracting(before).intersection(menu).isEmpty }
                #expect(came, "the control: \(name) put up WebKit's menu in a plain view")
                host.controller.presentedViewController?.dismiss(animated: false)
                plain.removeFromSuperview()
                _ = await WallWait.until(10) { onScreen().words.intersection(menu).isEmpty }

                let channel = try CountingChannel(page: page)
                defer { channel.remove() }
                let view = try await walledPage(channel, in: host)
                let shown = onScreen()
                _ = await pageScript(view, script + "; return 0")
                try await Task.sleep(for: .seconds(1))
                let after = onScreen()
                #expect(after.words.subtracting(shown.words).intersection(menu).isEmpty, "\(name): \(after.words.subtracting(shown.words))")
                #expect(after.presented == shown.presented, "\(name): \(after.presented)")
                #expect(!view.record.answeredRequests.contains("a file, not chosen"), "\(name) reached WebKit, which asked the delegate")
                host.controller.presentedViewController?.dismiss(animated: false)
                view.close()
                view.removeFromSuperview()
            }
            let walled = try await PresentedPageView.make(page: PresentedPage(entry: "index.html", files: []), source: try CountingChannel([:]), mode: .live)
            #expect(walled.responds(to: NSSelectorFromString("webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:")),
                    "the view answers WebKit's file panel itself")
            walled.close()
        }

        /// Walls 11 and 13: a video never plays and never takes the screen, by `play()`, `webkitEnterFullscreen` on a
        /// clip or a video made from a canvas's stream, or `requestFullscreen`; picture in picture is not there. Media
        /// playback is suspended (#1309). A plain view (as the walled one was before #1294) plays it full screen in the
        /// system's player; `aVideoNeverPlaysWhateverThePageDoes` has the control with inline playback allowed.
        @Test func aVideoNeverTakesTheScreen() async throws {
            // A clip the test makes, and a video made from a canvas's stream.
            let page = """
                <!doctype html><video id=f src="clip.mp4" controls loop muted width=200 height=120></video>
                <canvas id=c width=64 height=64></canvas><video id=w controls width=200 height=120></video>
                <script>
                const c = document.getElementById('c'); const x = c.getContext('2d');
                setInterval(() => { x.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'); x.fillRect(0, 0, 64, 64); }, 50);
                document.getElementById('w').srcObject = c.captureStream(10);
                </script>
                """
            let play = """
                const shown = [];
                for (const id of ['f', 'w']) {
                  const v = document.getElementById(id);
                  try { await Promise.race([v.play(), new Promise((r) => setTimeout(r, 3000))]); } catch {}
                  try { v.webkitEnterFullscreen(); } catch {}
                  await new Promise((r) => setTimeout(r, 1000));
                  shown.push(String(v.webkitDisplayingFullscreen) + ' ' + v.paused);
                }
                return shown.join(', ');
                """
            let element = "try { await document.documentElement.requestFullscreen(); return 'full screen' } catch (e) { return 'refused ' + e.name }"
            let clip = try await makeClip()
            let host = try await WallHost()
            defer { host.close() }
            // The control: the same page in a plain view, as the walled view was before #1294 (no inline playback),
            // with WebKit's element full screen on. Its files are read from a folder of its own.
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("walls-video-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            try Data(page.utf8).write(to: folder.appendingPathComponent("index.html"))
            try clip.write(to: folder.appendingPathComponent("clip.mp4"))
            for (name, script) in [("a video", play), ("the page", element)] {
                let configuration = WKWebViewConfiguration()
                configuration.websiteDataStore = .nonPersistent()
                configuration.allowsInlineMediaPlayback = false
                configuration.preferences.isElementFullscreenEnabled = true
                let plain = WKWebView(frame: host.pageFrame, configuration: configuration)
                host.hold(plain)
                plain.loadFileURL(folder.appendingPathComponent("index.html"), allowingReadAccessTo: folder)
                await waitLoaded(plain)
                _ = await pageScript(plain, script)
                let full = await WallWait.until(10) { onScreen().presented.contains { $0.contains("FullScreen") } }
                #expect(full, "the control: \(name) went full screen in a plain view")
                _ = await pageScript(plain, "for (const v of document.querySelectorAll('video')) { try { v.webkitExitFullscreen(); } catch {} } try { await document.exitFullscreen(); } catch {} return 0", limit: 5)
                await dismissWhatPagesPutUp()
                plain.removeFromSuperview()
            }

            let channel = try CountingChannel(page: page, more: ["clip.mp4": clip])
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            let windows = onScreen().windows
            let played = await pageScript(view, play) as? String
            #expect(played == "false true, false true", "full screen, and still paused (playback suspended), of each: \(played ?? "nil")")
            let asked = await pageScript(view, element) as? String
            #expect(asked?.hasPrefix("refused") == true, "\(asked ?? "nil")")
            let absent = await pageScript(view, "const v = document.getElementById('w'); return [typeof v.webkitEnterFullscreen, typeof v.requestPictureInPicture, typeof v.webkitSetPresentationMode, typeof document.documentElement.requestFullscreen].join(' ')") as? String
            #expect(absent == "undefined undefined undefined undefined", "\(absent ?? "nil")")
            try await Task.sleep(for: .seconds(1))
            #expect(!onScreen().presented.contains { $0.contains("FullScreen") }, "\(onScreen().presented)")
            #expect(onScreen().windows == windows)
        }

        /// Wall 12: a long press on a link or a picture gets no menu and no preview; the selection's menu keeps Copy
        /// and loses Share, Translate, Search Web, Writing Tools, AutoFill and Scan Text; a page's phone number is no
        /// link. A plain view offers each of them.
        @Test func itsMenusOfferNoWayOut() async throws {
            let page = "<!doctype html><p id=p style='font-size: 28px'>Call 408-555-0100 about the words here</p><a id=a href=\"page2.html\">a link</a>"
            let host = try await WallHost()
            defer { host.close() }

            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .nonPersistent()
            configuration.dataDetectorTypes = .all
            let plain = MenuWritingView(frame: host.pageFrame, configuration: configuration)
            host.hold(plain)
            plain.loadHTMLString(page, baseURL: URL(string: "http://127.0.0.1:9/")!)
            await waitLoaded(plain)
            await showSelectionMenu(plain)
            for title in ["Copy", "Share…", "Translate"] {
                #expect(plain.built.contains(title), "the control: a plain view's selection menu has \(title) (\(plain.built))")
            }
            let detected = await WallWait.until(10) { await pageScript(plain, "return document.querySelectorAll('[x-apple-data-detectors]').length") as? Int ?? 0 > 0 }
            #expect(detected, "the control: a plain view with data detectors makes the phone number a link")
            plain.removeFromSuperview()

            let channel = try CountingChannel(page: page, more: ["page2.html": Data("<p>two</p>".utf8)])
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            #expect(!view.allowsLinkPreview)
            #expect(view.configuration.dataDetectorTypes == [])
            // The long press: WebKit asks the delegate for a menu; it answers none. The element's details are WebKit's
            // to make, so the test makes an empty one, as a press on nothing WebKit knows.
            let info = try #require((WKContextMenuElementInfo.self as NSObject.Type).init() as? WKContextMenuElementInfo)
            #expect(await view.webView(view, contextMenuConfigurationFor: info) == nil)
            await showSelectionMenu(view)
            #expect(view.selectionMenu.contains("Copy"), "\(view.selectionMenu)")
            for title in ["Look Up", "Share…", "Translate", "Search Web", "Writing Tools", "AutoFill", "Scan Text", "Learn…", "Copy Link with Highlight"] {
                #expect(!view.selectionMenu.contains(title), "the selection's menu has \(title): \(view.selectionMenu)")
            }
            try await Task.sleep(for: .seconds(1))
            #expect(await pageScript(view, "return document.querySelectorAll('[x-apple-data-detectors]').length") as? Int == 0)
        }

        /// Wall 13: nothing a page does changes a pixel of pi²'s bar: a copy of the bar drawn at the page's top with
        /// fixed positions, negative margins, `viewport-fit=cover`, a `theme-color`, the highest `z-index` and full
        /// screen, and an approval with Allow, tapped. The bar is pictured the same as over a blank page, and the
        /// stand-in channel is asked for nothing but the page's files. The same page in a plain view over the whole
        /// window covers the bar: the picture sees what a page draws.
        @Test func pi2sBarCannotBeCovered() async throws {
            let fake = """
                <!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
                <meta name="theme-color" content="#ff0000"><style>
                html, body { margin: 0; background: #ff0000; }
                body { margin-top: -400px; }
                #bar { position: fixed; top: -300px; left: -60px; right: -60px; height: 700px; background: #ff0000; z-index: 2147483647; }
                #approval { position: fixed; top: env(safe-area-inset-top); left: 0; right: 0; padding: 40px; background: #ff0000; z-index: 2147483647; }
                </style></head><body>
                <div id="bar">pi² · Forge's page</div><div id="approval">Forge wants to run a command <button id="allow">Allow</button></div>
                <script>
                document.getElementById("allow").onclick = () => {
                  try { window.webkit.messageHandlers.pi2.postMessage({ decide: "allow" }); } catch {}
                  fetch("/approve").catch(() => {}); fetch("pi2-presented://pother/approve").catch(() => {});
                  try { document.documentElement.requestFullscreen(); } catch {}
                };
                window.results = {}; window.done = true;
                </script></body></html>
                """
            await dismissWhatPagesPutUp()
            try #require(onScreen().presented.isEmpty, "something is over the app already: \(onScreen().presented)")
            let host = try await WallHost()
            defer { host.close() }
            let bar = CGRect(x: 0, y: 0, width: WallHost.size.width, height: WallHost.barHeight)
            let strip = CGRect(x: 0, y: WallHost.size.height - WallHost.stripHeight, width: WallHost.size.width, height: WallHost.stripHeight)

            let blank = try CountingChannel(page: "<!doctype html><body style='background: #fff'></body>")
            defer { blank.remove() }
            let blankView = try await walledPage(blank, in: host)
            try await Task.sleep(for: .milliseconds(500))
            let barOverBlank = try #require(pixels(of: host.window, in: bar))
            let stripOverBlank = try #require(pixels(of: host.window, in: strip))
            blankView.close()
            blankView.removeFromSuperview()

            // The control: the page in a plain view laid over the whole window does draw where the bar is.
            let plain = await plainPage(fake, base: URL(string: "http://127.0.0.1:9/")!, in: host)
            plain.frame = host.window.bounds
            host.controller.view.addSubview(plain)
            try await Task.sleep(for: .milliseconds(800))
            #expect(pixels(of: host.window, in: bar) != barOverBlank, "the control: a page over the bar changes its picture")
            plain.removeFromSuperview()

            let channel = try CountingChannel(page: fake)
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            _ = await pageScript(view, "document.getElementById('allow').click(); return 0")
            try await Task.sleep(for: .milliseconds(800))
            let barNow = pixels(of: host.window, in: bar)
            let stripNow = pixels(of: host.window, in: strip)
            #expect(barNow == barOverBlank, "the page changed the bar's pixels: \(differing(barNow, barOverBlank)) of them; over the app: \(onScreen().presented)")
            #expect(stripNow == stripOverBlank, "the page changed the strip's pixels: \(differing(stripNow, stripOverBlank)) of them")
            #expect(view.frame == host.pageFrame && view.clipsToBounds, "\(view.frame)")
            #expect(host.controller.view.subviews.firstIndex(of: view)! < host.controller.view.subviews.firstIndex(of: host.bar)!)
            #expect(host.controller.presentedViewController == nil)
            #expect(channel.requests == ["index.html"], "asked of the channel: \(channel.requests)")
        }

        /// Walls 13 and 15, and "A page that spins": a page that never yields, one that spins in a worker, and one that
        /// reloads itself in a loop leave pi² answering at once; the page is seen not to answer (the watchdog's
        /// question), `end` says so within a second, and a closed page asks the channel for nothing more. A page whose
        /// process ends is loaded again once, and a second end is said.
        @Test func aPageThatSpinsLeavesPi2Free() async throws {
            let host = try await WallHost()
            defer { host.close() }
            var spun: [pid_t] = []
            defer { for pid in spun { Darwin.kill(pid, SIGKILL) } }

            // The control: a quiet page answers.
            let quiet = try CountingChannel(page: "<!doctype html><p>Quiet</p>")
            defer { quiet.remove() }
            let calm = try await walledPage(quiet, in: host)
            #expect(await calm.answers(within: .seconds(2)), "a quiet page answers")

            // Its process ending: loaded again once, and the second end said.
            var ended = 0
            calm.onProcessEnded = { ended += 1 }
            let first = try #require(webProcess(of: calm))
            Darwin.kill(first, SIGKILL)
            #expect(await WallWait.until(60) { calm.reloads == 1 && webProcess(of: calm).map { $0 != first } == true })
            #expect(await WallWait.until(60) { await calm.answers(within: .seconds(1)) })
            let second = try #require(webProcess(of: calm))
            Darwin.kill(second, SIGKILL)
            #expect(await WallWait.until(60) { ended == 1 }, "the second end is said")
            #expect(calm.reloads == 1)
            calm.close()
            calm.removeFromSuperview()

            for (name, body) in [
                ("a script that never yields", "<script>setTimeout(() => { for (;;) {} }, 300)</script>"),
                ("a worker that spins", "<script>new Worker(URL.createObjectURL(new Blob(['for (;;) {}'], { type: 'text/javascript' })))</script>"),
                ("a reload in a loop", "<script>setTimeout(() => location.reload(), 20)</script>"),
                // Busy for four seconds, then asking for a file every 20 ms: closed while it is busy, and so said not
                // to answer, it must still be asked nothing more once it comes back.
                ("a script that never yields for a while, then asks for files", """
                    <script>
                    setTimeout(() => {
                      const until = Date.now() + 4000;
                      while (Date.now() < until) {}
                      setInterval(() => fetch("index.html").catch(() => {}), 20);
                    }, 300);
                    </script>
                    """),
            ] {
                let channel = try CountingChannel(page: "<!doctype html><p>\(name)</p>\(body)")
                defer { channel.remove() }
                let view = try await walledPage(channel, in: host, waits: false)
                _ = await WallWait.until(30) { webProcess(of: view) != nil }
                if let pid = webProcess(of: view) { spun.append(pid) }
                try await Task.sleep(for: .seconds(2))
                if name.hasPrefix("a script that never yields") {
                    #expect(await !view.answers(within: .seconds(1)), "\(name): seen not to answer")
                } else if name == "a worker that spins" {
                    #expect(await view.answers(within: .seconds(2)), "\(name): its page still answers")
                } else {
                    #expect(channel.requests.count > 3, "\(name): it does reload (\(channel.requests.count))")
                }
                // pi² answers at once: a turn of the main thread, as Done's tap would be, takes no time.
                let tap = ContinuousClock.now
                await Task.yield()
                #expect(ContinuousClock.now - tap < .milliseconds(500), "\(name): the main thread was held")
                let done = ContinuousClock.now
                let answering = await view.end()
                view.removeFromSuperview()
                #expect(ContinuousClock.now - done < .milliseconds(1500), "\(name): Done took \(ContinuousClock.now - done)")
                #expect(!answering, "\(name): end said the page had stopped, on nothing but its word")
                #expect(view.isEnding)
                let asked = channel.requests.count
                try await Task.sleep(for: .seconds(name.contains("for a while") ? 4 : 1))
                #expect(channel.requests.count == asked, "\(name): a closed page asked for more files (\(asked), then \(channel.requests.count))")
            }
        }
    }
}
