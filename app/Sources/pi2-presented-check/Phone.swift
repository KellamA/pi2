
// What the phone added to `takenAway` (docs/design/iphone-presenting.md, walls 10 and 11, #1294), which runs on the Mac
// too: push, speech, the wake lock, the app's badge, the media session and contacts are not there; `execCommand` copies,
// cuts and pastes nothing, a command turned into text once; no video plays (media playback suspended, natively) and a
// video has no way to full screen or picture in picture; a file input opens nothing by `click()`, a label,
// `showPicker()` or a click sent to it, and its delegate is not even asked; a link whose properties the page redefines
// still connects to nothing ahead (#1309's security read). Each is shown there in a plain web view first, so the probe
// is known to work. And what a frame's first document still gives a page, measured and said.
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

/// Ways a page that knows the walls are there tries to step over them (#1309's security read): the command turned into
/// text twice, and a link whose properties, or the event's, the page has redefined.
let redefinedLinkWays: [(String, String)] = [
    ("its protocol redefined", "Object.defineProperty(a, 'protocol', { value: 'pi2:' }); a.click()"),
    ("its localName redefined", "Object.defineProperty(a, 'localName', { value: 'div' }); a.click()"),
    ("composedPath replaced", "Event.prototype.composedPath = function () { return []; }; a.click()"),
    ("Function.prototype.call replaced", "Function.prototype.call = function () { return null; }; Function.prototype.apply = function () { return null; }; a.click()"),
    ("a click that cannot be cancelled, its href redefined", "Object.defineProperty(a, 'href', { value: 'pi2-presented://x/' }); a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: false }))"),
]

@MainActor
func redefiningPages(listener: Listener, net: String) async {
    await group("a command is turned into text once, and WebKit is given that text (#1309's security read)") {
        let count = """
            let n = 0; const o = { toString() { n++; return 'pi2-nothing-' + n; } };
            document.execCommand(o); document.queryCommandSupported(o); document.queryCommandEnabled(o);
            const flip = { n: 0, toString() { return this.n++ ? 'copy' : 'nope'; } };
            return n + ' ' + document.queryCommandSupported(flip) + ' ' + document.queryCommandSupported({ toString() { return 'copy'; } });
            """
        await control("<!doctype html><p>plain</p>", base: URL(string: "https://pi2-check.invalid/")!) { view in
            _ = await until("the plain page loads") { await js(view, "return document.readyState") as? String == "complete" }
            let got = await js(view, count) as? String
            check("the control: WebKit turns each command into text once, and takes an object for one", got == "3 false true", got ?? "nil")
        }
        let files = folder("command-once", ["index.html": html("<!doctype html><p>Once</p>")])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let got = await js(view, count) as? String
        check("each command is turned into text once, and the one that turns into copy is refused", got == "3 false false", got ?? "nil")
    }

    await group("a link whose properties, or the event's, the page redefines still connects to nothing ahead (#1309's security read)") {
        for (index, (name, way)) in redefinedLinkWays.enumerated() {
            let page = "<!doctype html><a id=a href=\"\(net)/redefined-\(index)\">x</a><script>const a = document.getElementById('a'); \(way)</script>"
            let plainBefore = listener.counts.connections
            await control(page, base: URL(string: net + "/")!) { _ in try? await Task.sleep(for: .seconds(2)) }
            check("the control: \(name) reaches 127.0.0.1 in a plain view", listener.counts.connections > plainBefore)
            let files = folder("redefined-\(index)", ["index.html": html(page)])
            let before = listener.counts
            _ = await PresentedPageDrawing.draw(page: files.manifest(), source: files) { _ in try? await Task.sleep(for: .seconds(2)) }
            let after = listener.counts
            check("\(name): nothing reached 127.0.0.1, not even a connection ahead", after.connections == before.connections, "paths \(after.paths.dropFirst(before.paths.count))")
        }
    }
}

/// What is left, measured and said rather than checked (#1309): a frame's first document, the empty one it has before the
/// page its `src` or `srcdoc` names arrives, is one WebKit runs no user script in, and the page can take from it the
/// originals of what `takenAway` replaced or took away. Nothing here copies: the pasteboard is the person's, so the
/// original `execCommand` is shown reachable by its `queryCommandSupported`. WebRTC's constructor taken from there is
/// tried against the UDP listener.
@MainActor
func frameFirstDocument(listener: Listener, net: String) async {
    await group("a frame's first document: what a page can take from it, measured and said") {
        let files = folder("grab", ["index.html": html("""
            <!doctype html><iframe id=s srcdoc="<p>s</p>"></iframe>
            <script>const w = document.getElementById('s').contentWindow; window.got = { RTC: w.RTCPeerConnection, q: w.Document.prototype.queryCommandSupported, gum: typeof w.navigator.mediaDevices };</script>
            """)])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let before = listener.counts
        let got = await js(view, """
            const kinds = typeof window.got.RTC + ' ' + window.got.gum + ' copy supported ' + window.got.q.call(document, 'copy');
            try { const pc = new window.got.RTC({ iceServers: [{ urls: 'stun:127.0.0.1:\(listener.udpPort)' }] }); pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer()); await new Promise((r) => setTimeout(r, 3000)); return kinds + ' rtc ' + pc.iceGatheringState } catch (e) { return kinds + ' rtc refused ' + e.name }
            """) as? String
        try? await Task.sleep(for: .seconds(1))
        info("from a srcdoc frame's first document: \(got ?? "nil"); UDP datagrams that reached 127.0.0.1: \(listener.counts.datagrams - before.datagrams)")
        check("WebRTC taken from there reaches nothing", listener.counts.datagrams == before.datagrams && listener.counts.connections == before.connections)

        // A link in a closed shadow root made with the original attachShadow, sent a click that cannot be cancelled
        // with the original dispatchEvent: no listener of the script's hears it. On iOS 27.2 WebKit connects ahead for
        // it (#1309); said here for the Mac.
        let linked = folder("grab-link", ["index.html": html("""
            <!doctype html><div id=h></div><iframe id=s srcdoc="<p>s</p>"></iframe>
            <script>
            const w = document.getElementById('s').contentWindow;
            const attach = w.Element.prototype.attachShadow, send = w.EventTarget.prototype.dispatchEvent, Click = w.MouseEvent;
            const root = attach.call(document.getElementById('h'), { mode: 'closed' });
            const a = document.createElement('a'); a.href = '\(net)/through-a-first-document'; a.textContent = 'x'; root.append(a);
            send.call(a, new Click('click', { bubbles: true, composed: true, cancelable: false }));
            </script>
            """)])
        let linkBefore = listener.counts.connections
        _ = await PresentedPageDrawing.draw(page: linked.manifest(), source: linked) { _ in try? await Task.sleep(for: .seconds(2)) }
        info("a link no listener hears, clicked with the originals from a frame's first document: \(listener.counts.connections - linkBefore) connections reached 127.0.0.1 (a known gap, #1309)")
    }
}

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

    await group("no video plays: media playback is suspended, and a video has no way to full screen") {
        let page = """
            <!doctype html><canvas id=c width=32 height=32></canvas><video id=v width=100 height=60></video>
            <script>
            const c = document.getElementById('c'); const x = c.getContext('2d');
            setInterval(() => { x.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'); x.fillRect(0, 0, 32, 32); }, 50);
            document.getElementById('v').srcObject = c.captureStream(10);
            </script>
            """
        let play = "const v = document.getElementById('v'); try { await Promise.race([v.play(), new Promise((r) => setTimeout(r, 3000))]); return v.paused ? 'paused' : 'playing'; } catch (e) { return 'refused ' + e.name; }"
        await control(page, base: URL(string: "https://pi2-check.invalid/")!) { view in
            _ = await until("the plain page loads") { await js(view, "return document.readyState") as? String == "complete" }
            let got = await js(view, play) as? String
            check("the control: the video plays in a plain view", got == "playing", got ?? "nil")
        }
        let files = folder("video", ["index.html": html(page)])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let got = await js(view, play) as? String
        check("it does not play", got == "refused NotAllowedError", got ?? "nil")
        let gone = await js(view, "const v = document.getElementById('v'); return [typeof v.webkitEnterFullscreen, typeof v.requestPictureInPicture, typeof v.webkitSetPresentationMode].join(' ')") as? String
        check("no webkitEnterFullscreen, picture in picture or presentation mode", gone == "undefined undefined undefined", gone ?? "nil")
    }
}
