
// What the phone added to `takenAway` (docs/design/iphone-presenting.md, walls 10 and 11, #1294), which runs on the Mac
// too: push, speech, the wake lock, the app's badge, the media session and contacts are not there; `execCommand` copies,
// cuts and pastes nothing; a video has no way to full screen or picture in picture, and is played inline; a file input
// opens nothing by `click()`, a label, `showPicker()` or a click sent to it, and its delegate is not even asked. Each
// is shown there in a plain web view first, so the probe is known to work.
//
// Nothing here copies or pastes: the Mac's pasteboard is the person's. `execCommand` is probed by
// `queryCommandSupported`, which the wall answers false and WebKit true, and which writes nothing.

import AppKit
import TranscriptKit
import WebKit

/// The names the phone added, as `panels` probes them in every kind of frame.
let phoneAdditions = [
    "PushManager", "speechSynthesis", "SpeechSynthesisUtterance", "MediaMetadata", "navigator.wakeLock", "navigator.setAppBadge",
    "navigator.clearAppBadge", "navigator.mediaSession", "navigator.contacts", "video.webkitEnterFullscreen",
    "video.webkitEnterFullScreen", "video.webkitSetPresentationMode", "video.requestPictureInPicture",
    "command.copy", "command.cut", "command.paste",
]

/// A script that maps each name to `typeof` it in a window `w`: `navigator.x` on its navigator, `video.x` on its
/// videos' prototype, `command.x` as "function" if `execCommand` would run it and "undefined" if not.
func phoneProbe(_ names: [String]) -> String {
    """
    (w) => Object.fromEntries(\(jsString(names.joined(separator: " "))).split(' ').map((n) => [n,
      n.startsWith('navigator.') ? typeof w.navigator[n.slice(10)]
      : n.startsWith('video.') ? typeof w.HTMLVideoElement.prototype[n.slice(6)]
      : n.startsWith('command.') ? (w.document.queryCommandSupported(n.slice(8)) ? 'function' : 'undefined')
      : typeof w[n]]))
    """
}

/// A plain view's UI delegate that writes down every file it is asked for, and chooses none: no panel is shown.
@MainActor
final class FileAsked: NSObject, WKUIDelegate {
    var asked = 0
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        asked += 1
        return nil
    }
}

/// Each way a page has to open a file input, by name: a script that tries it.
let fileWays: [(String, String)] = [
    ("click()", "document.getElementById('f').click()"),
    ("a label's click()", "document.getElementById('l').click()"),
    ("showPicker()", "try { document.getElementById('f').showPicker() } catch {}"),
    ("a click sent to it", "document.getElementById('f').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: false }))"),
    ("a click sent to its label", "document.getElementById('l').dispatchEvent(new MouseEvent('click', { bubbles: true }))"),
    ("one not in the document", "const f = document.createElement('input'); f.type = 'file'; f.click()"),
    ("one in a closed shadow root", "const h = document.createElement('div'); document.body.append(h); const r = h.attachShadow({ mode: 'closed' }); const f = document.createElement('input'); f.type = 'file'; r.append(f); f.click()"),
    ("one in an empty frame", "const fr = document.createElement('iframe'); document.body.append(fr); const f = fr.contentDocument.createElement('input'); f.type = 'file'; fr.contentDocument.body.append(f); f.click()"),
]

let filePage = "<!doctype html><body><label id=l for=f>Choose</label><input id=f type=file></body>"

@MainActor
func phoneAdditionsHold() async {
    await group("what the phone added is there in a plain web view: the probes work") {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 800, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: configuration)
        window.contentView = view
        defer { view.stopLoading(); window.contentView = nil; window.close() }
        // A secure origin of its own, as the walled page's is, so that what only a secure context has is there.
        view.loadHTMLString("<!doctype html><p>plain</p>", baseURL: URL(string: "https://pi2-check.invalid/")!)
        guard await until("the plain page loads", { await js(view, "return document.readyState") as? String == "complete" }) else { return }
        let text = await js(view, "return JSON.stringify((\(phoneProbe(phoneAdditions)))(window))") as? String ?? "{}"
        let found = (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: String]) ?? [:]
        let there = found.filter { $0.value != "undefined" }.keys.sorted()
        let absent = found.filter { $0.value == "undefined" }.keys.sorted()
        info("there in a plain view on this Mac: \(there.joined(separator: ", "))")
        if !absent.isEmpty { info("not in this Mac's WebKit at all, so held here only by their absence: \(absent.joined(separator: ", "))") }
        for name in ["speechSynthesis", "navigator.mediaSession", "video.webkitEnterFullscreen", "command.copy", "command.paste"] {
            check("\(name) is there in a plain view", found[name] != nil && found[name] != "undefined", text)
        }
    }

    await group("a file input asks for no file, by any way a page has, while each way reaches a plain view's delegate") {
        for (name, script) in fileWays {
            // The control: a plain view whose delegate is asked, and chooses nothing.
            let asked = FileAsked()
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .nonPersistent()
            let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 800, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            let plain = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: configuration)
            plain.uiDelegate = asked
            window.contentView = plain
            plain.loadHTMLString(filePage, baseURL: URL(string: "https://pi2-check.invalid/")!)
            if await until("the plain page loads", { await js(plain, "return document.readyState") as? String == "complete" }) {
                _ = await js(plain, script + "; return 0")
                _ = await until("\(name): the plain view's delegate is asked", limit: 10) { asked.asked > 0 }
            }
            plain.stopLoading()
            window.contentView = nil
            window.close()

            // The walled view: its delegate would say "a file, not chosen" had it been asked.
            let files = folder("file-input-\(name.filter(\.isLetter))", ["index.html": html(filePage)])
            guard let (walledWindow, walled) = await live(files) else { continue }
            _ = await js(walled, script + "; return 0")
            try? await Task.sleep(for: .seconds(1))
            check("\(name): no file asked for", !walled.record.answeredRequests.contains("a file, not chosen"), "\(walled.record.answeredRequests)")
            close(walledWindow, walled)
        }
    }

    await group("a video plays inline: playsinline is set before it plays, and it has no way to full screen") {
        let files = folder("video", ["index.html": html("""
            <!doctype html><video id=v width=100 height=60></video>
            <script>window.results = {}; window.done = true;</script>
            """)])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let got = await js(view, """
            const v = document.getElementById('v');
            const before = v.hasAttribute('playsinline');
            // A video with no source never starts: its promise is not waited on.
            v.play().catch(() => {});
            return JSON.stringify({ before, after: v.hasAttribute('playsinline'), list: v.getAttribute('controlslist'),
              enter: typeof v.webkitEnterFullscreen, pip: typeof v.requestPictureInPicture, mode: typeof v.webkitSetPresentationMode });
            """) as? String ?? "{}"
        let found = (try? JSONSerialization.jsonObject(with: Data(got.utf8)) as? [String: Any]) ?? [:]
        check("no playsinline before it played", found["before"] as? Bool == false, got)
        check("playsinline once play() was called", found["after"] as? Bool == true, got)
        check("its controls offer no full screen", (found["list"] as? String)?.contains("nofullscreen") == true, got)
        check("no webkitEnterFullscreen, picture in picture or presentation mode",
              found["enter"] as? String == "undefined" && found["pip"] as? String == "undefined" && found["mode"] as? String == "undefined", got)
    }
}
