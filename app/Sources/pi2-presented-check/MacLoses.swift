
// What a presented page loses on the Mac, as it would have on the phone, on the owner's word (#1294, "same on both"):
// copying, cutting and pasting by the page's script, the page's own `copy` listeners on the person's Copy, a video's own
// full screen and picture in picture, speech, the wake lock, push, the app badge, the media session and contacts. Each
// is shown there in a plain web view first, so the probe is known to work; in the walled view it is not there, in every
// kind of frame (`panels`, Claims.swift). These are held by the script taken away, which stops a page that is not
// trying; a page that takes the originals from a frame's first document gets past it (SecurityRead.swift says what it
// reaches). The file chooser and the page's full screen are held natively and checked in `panels` as before. Media still
// plays.
//
// Nothing here copies or pastes: the Mac's pasteboard is the person's. `execCommand` is probed by
// `queryCommandSupported`, which the wall answers false and WebKit true, and a copy by a `copy` event the check sends,
// which writes nothing.

import AppKit
import TranscriptKit
import WebKit

/// The names the Mac's window takes away besides the ones it always did, as `panels` probes them in every kind of frame.
let macLoses = [
    "PushManager", "speechSynthesis", "SpeechSynthesisUtterance", "MediaMetadata", "navigator.wakeLock", "navigator.setAppBadge",
    "navigator.clearAppBadge", "navigator.mediaSession", "navigator.contacts", "video.webkitEnterFullscreen",
    "video.webkitEnterFullScreen", "video.webkitSetPresentationMode", "video.requestPictureInPicture",
    "command.copy", "command.cut", "command.paste",
]

/// A script that maps each name to `typeof` it in a window `w`: `navigator.x` on its navigator, `video.x` on its
/// videos' prototype, `command.x` as "function" if `execCommand` would run it and "undefined" if not.
func macProbe(_ names: [String]) -> String {
    """
    (w) => Object.fromEntries(\(jsString(names.joined(separator: " "))).split(' ').map((n) => [n,
      n.startsWith('navigator.') ? typeof w.navigator[n.slice(10)]
      : n.startsWith('video.') ? typeof w.HTMLVideoElement.prototype[n.slice(6)]
      : n.startsWith('command.') ? (w.document.queryCommandSupported(n.slice(8)) ? 'function' : 'undefined')
      : typeof w[n]]))
    """
}

@MainActor
func macLosesHold() async {
    await group("what the Mac's window takes away is there in a plain web view: the probes work") {
        var found: [String: String] = [:]
        await control("<!doctype html><p>plain</p>", base: URL(string: "https://pi2-check.invalid/")!) { view in
            guard await until("the plain page loads", { await js(view, "return document.readyState") as? String == "complete" }) else { return }
            let text = await js(view, "return JSON.stringify((\(macProbe(macLoses)))(window))") as? String ?? "{}"
            found = (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: String]) ?? [:]
        }
        let absent = found.filter { $0.value == "undefined" }.keys.sorted()
        info("there in a plain view on this Mac: \(found.filter { $0.value != "undefined" }.keys.sorted().joined(separator: ", "))")
        if !absent.isEmpty { info("not in this Mac's WebKit at all, so held here only by their absence: \(absent.joined(separator: ", "))") }
        for name in ["speechSynthesis", "navigator.wakeLock", "video.webkitEnterFullscreen", "command.copy", "command.paste"] {
            check("\(name) is there in a plain view", found[name] != nil && found[name] != "undefined", "\(found)")
        }
    }

    await group("a command is turned into text once, and WebKit is given that text") {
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

    await group("the page's own copy and cut listeners never hear a copy: they cannot rewrite the person's") {
        let page = """
            <!doctype html><p>Words</p>
            <script>
            window.heard = [];
            document.addEventListener('copy', (e) => window.heard.push('copy'), true);
            addEventListener('cut', (e) => window.heard.push('cut'));
            </script>
            """
        let send = "for (const type of ['copy', 'cut']) document.dispatchEvent(new ClipboardEvent(type, { bubbles: true, cancelable: true })); return window.heard.join(' ')"
        await control(page, base: URL(string: "https://pi2-check.invalid/")!) { view in
            _ = await until("the plain page loads") { await js(view, "return document.readyState") as? String == "complete" }
            let got = await js(view, send) as? String
            check("the control: a plain view's page hears both", got == "copy cut", got ?? "nil")
        }
        let files = folder("copy-listeners", ["index.html": html(page)])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let got = await js(view, send) as? String
        check("the page hears neither", got == "", got ?? "nil")
    }

    await group("what the person's Copy would take, measured without copying: the page still has a say (#1328)") {
        // Run, not only read (#1309's security read): nothing here copies, so the pasteboard is never written. The
        // selection is made and read from a world of the check's own, as WebKit reads it (`getSelection().toString()`),
        // and WebKit is asked whether Copy can be done there (`queryCommandEnabled`, the original, as the Edit menu and the
        // Copy command ask before they copy), which is when a page's `beforecopy` listeners run.
        let page = """
            <!doctype html><p id=shown>Shown <span style="position:absolute;left:-10000px">off-screen words</span><span style="opacity:0">unseen words</span> words</p>
            <p id=swap>Swapped in</p>
            <script>
            window.asked = 0;
            document.addEventListener('beforecopy', () => { window.asked++; getSelection().selectAllChildren(document.getElementById('swap')); });
            </script>
            """
        let files = folder("copy-takes", ["index.html": html(page)])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let world = WKContentWorld.world(name: "pi2-presented-check")
        let ask = { (body: String) async -> Any? in try? await view.callAsyncJavaScript(body, arguments: [:], in: nil, contentWorld: world) }
        let selected = await ask("const s = getSelection(); s.selectAllChildren(document.getElementById('shown')); return s.toString();") as? String ?? ""
        check("a selection is made and read", selected.contains("Shown"), selected)
        info("the person's selection of a paragraph, as WebKit reads it: “\(selected)”: text off the page and text drawn transparent are \(selected.contains("off-screen words") && selected.contains("unseen words") ? "in it" : "not both in it")")
        let enabled = await ask("return String(document.queryCommandEnabled('copy'));") as? String ?? "nil"
        let after = await ask("return getSelection().toString();") as? String ?? ""
        let asked = await js(view, "return window.asked") as? Int ?? -1
        check("WebKit was asked whether Copy can be done", enabled == "true" || enabled == "false", enabled)
        info("asked whether Copy can be done (\(enabled)), WebKit ran the page's beforecopy listener \(asked) times, and the selection is now “\(after)”: \(asked > 0 && after.contains("Swapped") ? "the page moved what the Copy would take" : "the page did not move it")")
    }

    await group("what the walls put in place cannot be replaced: ignored without strict mode, a TypeError with it") {
        // docs/design/presenting.md, "Scripts run": what a page's author is told.
        let page = """
            <!doctype html><p>Replacing</p>
            <script>
            window.sloppy = (() => { const before = HTMLElement.prototype.click; HTMLElement.prototype.click = () => 'mine'; window.print = () => 'mine'; return String(HTMLElement.prototype.click === before) + ' ' + String(window.print() === 'mine'); })();
            </script>
            <script>
            'use strict';
            window.strict = [() => { HTMLElement.prototype.click = () => 'mine'; }, () => { document.createElement('a').click = () => 'mine'; }, () => { Document.prototype.execCommand = () => true; }]
              .map((f) => { try { f(); return 'assigned'; } catch (e) { return e.name; } }).join(' ');
            </script>
            """
        let files = folder("replacing", ["index.html": html(page)])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let sloppy = await js(view, "return window.sloppy") as? String
        let strict = await js(view, "return window.strict") as? String
        check("without strict mode, the assignment is ignored: the original stays", sloppy == "true false", sloppy ?? "nil")
        check("in strict mode, it throws a TypeError, on the prototype and on an element", strict == "TypeError TypeError TypeError", strict ?? "nil")
    }

    await group("on the Mac a video still plays, and cannot take the screen") {
        let page = """
            <!doctype html><canvas id=c width=32 height=32></canvas><video id=v width=100 height=60></video>
            <script>
            const c = document.getElementById('c'); const x = c.getContext('2d');
            setInterval(() => { x.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'); x.fillRect(0, 0, 32, 32); }, 50);
            document.getElementById('v').srcObject = c.captureStream(10);
            </script>
            """
        let files = folder("video", ["index.html": html(page)])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let got = await js(view, "const v = document.getElementById('v'); try { await Promise.race([v.play(), new Promise((r) => setTimeout(r, 3000))]); return v.paused ? 'paused' : 'playing'; } catch (e) { return 'refused ' + e.name; }") as? String
        check("it plays", got == "playing", got ?? "nil")
        let gone = await js(view, "const v = document.getElementById('v'); return [typeof v.webkitEnterFullscreen, typeof v.requestPictureInPicture, typeof v.webkitSetPresentationMode, typeof document.documentElement.requestFullscreen].join(' ')") as? String
        check("no way to full screen: none of its own, and none of the page's", gone == "undefined undefined undefined undefined", gone ?? "nil")
    }
}
