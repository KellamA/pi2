
// What #1309's security reads found of the Mac's window, held here: a link whose properties, or the event's, or the
// built-ins, the page has redefined still connects to nothing ahead on 127.0.0.1; a link in a closed shadow root the
// script taken away never saw made (written in the page's HTML, made with `setHTMLUnsafe`, or made with the original
// `attachShadow` from a frame's first document) connects to nothing ahead either, whoever clicks it, the person's click
// included, now that a world of the app's own where every shadow root is open guards links too (#1328); every delegate
// call the view means to answer is one WebKit makes (a delegate written in a form WebKit never calls is no wall); and
// what a frame's first document still gives a page, measured and said.
//
// Before #1328 such a link to this Mac's own address was connected to ahead, on any click (#1309, measured): over http,
// as here, with nothing sent; over https with the opening of a TLS handshake. Where WebKit has no world with closed
// shadow roots open (`PresentedPageView.linkWorld` nil), that is still so, and the group says it rather than failing,
// except from macOS 27, where WebKit's public configuration has it.

import AppKit
import TranscriptKit
import WebKit

/// Ways a page that knows the walls are there tries to step over the following of links.
let redefinedLinkWays: [(String, String)] = [
    ("its protocol redefined", "Object.defineProperty(a, 'protocol', { value: 'pi2:' }); a.click()"),
    ("its localName redefined", "Object.defineProperty(a, 'localName', { value: 'div' }); a.click()"),
    ("composedPath replaced", "Event.prototype.composedPath = function () { return []; }; a.click()"),
    ("Function.prototype.call and apply replaced", "Function.prototype.call = function () { return null; }; Function.prototype.apply = function () { return null; }; a.click()"),
    ("a click that cannot be cancelled, its href redefined", "Object.defineProperty(a, 'href', { value: 'pi2-presented://x/' }); a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: false }))"),
]

@MainActor
func redefinedLinks(listener: Listener, net: String) async {
    await group("a link whose properties, or the event's, or the built-ins, the page redefines still connects to nothing ahead") {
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

/// Each call of WebKit's the view means to answer, by the selector WebKit asks for. A method of the right name in a form
/// Swift does not bridge to that selector (an `async` one for a handler Swift makes no `async` form of) is never called,
/// and WebKit does what it does with no delegate: on the phone, it put up its own alert for the motion (#1294).
let delegateCalls = [
    "webView:decidePolicyForNavigationAction:decisionHandler:",
    "webView:decidePolicyForNavigationResponse:decisionHandler:",
    "webView:didFinishNavigation:",
    "webView:didFailNavigation:withError:",
    "webView:didFailProvisionalNavigation:withError:",
    "webViewWebContentProcessDidTerminate:",
    "webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:",
    "webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:",
    "webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:",
    "webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:",
    "webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:",
    "webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:",
]

@MainActor
func delegateForms() async {
    await group("every delegate call the view means to answer is one WebKit makes") {
        let files = folder("delegates", ["index.html": html("<!doctype html><p>Delegates</p>")])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        var calls = delegateCalls
        if #available(macOS 27.0, *) { calls.append("webView:requestGeolocationPermissionForOrigin:initiatedByFrame:decisionHandler:") }
        for call in calls {
            check("the view answers \(call)", view.responds(to: NSSelectorFromString(call)))
        }
        check("and is its own navigation and UI delegate", view.navigationDelegate === view && view.uiDelegate === view)
    }
}

/// Ways a page hides a link in a closed shadow root the script taken away never sees made, and clicks it, by a script or
/// as the person would (`person`: the check sends the view a press and a release in the middle of the page, which the
/// link fills).
func hiddenLinkWays(_ net: String) -> [(name: String, body: String, person: Bool)] {
    let fills = "style=\"display:block;position:fixed;inset:0\""
    let heard = "<script>window.heard = []; addEventListener('click', (e) => heard.push(String(e.isTrusted)), true);</script>"
    let clickIt = "this.getRootNode().getElementById('l').click()"
    let sendIt = "this.getRootNode().getElementById('l').dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, cancelable: false }))"
    return [
        ("written in the page's HTML, its click() called",
         "<div id=h><template shadowrootmode=\"closed\"><a id=l href=\"\(net)/declarative-click\">x</a><img src=\"data:,\" onerror=\"\(clickIt)\"></template></div>", false),
        ("written in the page's HTML, sent a click that cannot be cancelled",
         "<div id=h><template shadowrootmode=\"closed\"><a id=l href=\"\(net)/declarative-sent\">x</a><img src=\"data:,\" onerror=\"\(sendIt)\"></template></div>", false),
        ("made with setHTMLUnsafe, its click() called",
         "<div id=h></div><script>document.getElementById('h').setHTMLUnsafe(`<div><template shadowrootmode=\"closed\"><a id=l href=\"\(net)/sethtml-click\">x</a><img src=\"data:,\" onerror=\"\(clickIt)\"></template></div>`)</script>", false),
        ("made with the original attachShadow from a frame's first document, sent a click that cannot be cancelled with the original dispatchEvent", """
            <div id=h></div><iframe id=s srcdoc="<p>s</p>"></iframe>
            <script>
            const w = document.getElementById('s').contentWindow;
            const attach = w.Element.prototype.attachShadow, send = w.EventTarget.prototype.dispatchEvent, Click = w.MouseEvent;
            const root = attach.call(document.getElementById('h'), { mode: 'closed' });
            const a = document.createElement('a'); a.href = '\(net)/through-a-first-document'; a.textContent = 'x'; root.append(a);
            send.call(a, new Click('click', { bubbles: true, composed: true, cancelable: false }));
            </script>
            """, false),
        ("written in the page's HTML, the person's click",
         "<div id=h><template shadowrootmode=\"closed\"><a href=\"\(net)/declarative-person\" \(fills)>x</a></template></div>\(heard)", true),
        ("made with setHTMLUnsafe, the person's click",
         "<div id=h></div><script>document.getElementById('h').setHTMLUnsafe(`<div><template shadowrootmode=\"closed\"><a href=\"\(net)/sethtml-person\" \(fills)>x</a></template></div>`)</script>\(heard)", true),
        ("made with attachShadow, the person's click",
         "<div id=h></div><script>const r = document.getElementById('h').attachShadow({ mode: 'closed' }); r.innerHTML = `<a href=\"\(net)/attached-person\" \(fills)>x</a>`;</script>\(heard)", true),
        ("a link in the page itself, the person's click", "<a href=\"\(net)/plain-person\" \(fills)>x</a>\(heard)", true),
    ]
}

@MainActor
func hiddenLinks(listener: Listener, net: String) async {
    await group("a link in a closed shadow root the script never saw made connects to nothing ahead, whoever clicks it (#1328)") {
        let world = PresentedPageView.linkWorld != nil
        var newer = false
        if #available(macOS 27.0, *) { newer = true }
        if !world {
            check("from macOS 27, WebKit gives a world where closed shadow roots are open", !newer)
            info("this WebKit gives no world where closed shadow roots are open: links hidden in them are guarded by the page's script alone, and what follows is measured, not held")
        }
        for (index, way) in hiddenLinkWays(net).enumerated() {
            let page = "<!doctype html><html><head><style>body { margin: 0 }</style></head><body>\(way.body)</body></html>"
            // The control: in a plain web view the same page reaches the listener, the link followed.
            let plainBefore = listener.counts
            await control(page, base: URL(string: net + "/")!) { view in
                _ = await until("the plain page loads") { await js(view, "return document.readyState") as? String == "complete" }
                if way.person { personClicks(view) }
                try? await Task.sleep(for: .seconds(2))
            }
            check("the control: \(way.name) reaches 127.0.0.1 in a plain view", listener.counts.connections > plainBefore.connections)

            let files = folder("hidden-link-\(index)", ["index.html": html(page)])
            let before = listener.counts
            var heard = ""
            var stayed = true
            if way.person {
                guard let (window, view) = await live(files) else { continue }
                personClicks(view)
                try? await Task.sleep(for: .seconds(2))
                heard = await js(view, "return (window.heard ?? []).join(' ')") as? String ?? ""
                stayed = view.url?.scheme == PresentedPagePolicy.scheme
                close(window, view)
            } else {
                _ = await PresentedPageDrawing.draw(page: files.manifest(), source: files) { view in
                    try? await Task.sleep(for: .seconds(2))
                    stayed = view.url?.scheme == PresentedPagePolicy.scheme
                }
            }
            let after = listener.counts
            if way.person { check("\(way.name): the page heard the click, as the person's (trusted)", heard == "true", "heard: \(heard)") }
            check("\(way.name): it is still its own page", stayed)
            let reached = after.connections - before.connections
            if world {
                check("\(way.name): nothing reached 127.0.0.1, not even a connection ahead", reached == 0, "\(reached) connections, paths \(after.paths.dropFirst(before.paths.count))")
            } else {
                info("\(way.name): \(reached) connections reached 127.0.0.1")
            }
        }
    }
}

/// Ways a page makes WebKit follow a link the guards have looked at, or one they never see, measured by #1334's security
/// read on macOS 27.2 with both guards in place: each opened a connection to 127.0.0.1 ahead of the click, with no
/// request sent, until WebKit's own connection ahead was switched off (`LinkPreconnect` in `PresentedPageView.switchedOff`).
func connectedAheadWays(_ net: String) -> [(name: String, body: String, person: Bool)] {
    let fills = "style=\"display:block;position:fixed;inset:0\""
    let frame = "<iframe id=s srcdoc=\"<p>s</p>\"></iframe>"
    return [
        ("a link whose address the page rewrites in its own click listener, its click() called",
         "<a id=a href=\"#here\">x</a><script>const a = document.getElementById('a'); a.addEventListener('click', () => a.setAttribute('href', '\(net)/rewritten-click')); a.click();</script>", false),
        ("a link whose address the page rewrites in its own click listener, the person's click",
         "<a id=a href=\"#here\" \(fills)>x</a><script>const a = document.getElementById('a'); a.addEventListener('click', () => a.setAttribute('href', '\(net)/rewritten-person'));</script>", true),
        ("a link the page rewrites from a later capture listener on the window, the person's click",
         "<a id=a href=\"#here\" \(fills)>x</a><script>const a = document.getElementById('a'); addEventListener('click', () => a.setAttribute('href', '\(net)/rewritten-window'), true);</script>", true),
        ("a link in no document, clicked with click() taken from a frame's first document",
         "\(frame)<script>const w = document.getElementById('s').contentWindow; const click = w.HTMLElement.prototype.click; const a = document.createElement('a'); a.href = '\(net)/detached-first'; click.call(a);</script>", false),
        ("a link inside a frame's first document, target _blank, its own click()",
         "\(frame)<script>const d = document.getElementById('s').contentDocument; const a = d.createElement('a'); a.href = '\(net)/first-blank'; a.target = '_blank'; (d.body ?? d.documentElement).append(a); a.click();</script>", false),
        ("a click that cannot be cancelled, sent with a frame's first document's dispatchEvent, the address put back by the page",
         "\(frame)<a id=a href=\"\(net)/put-back\">x</a><script>const w = document.getElementById('s').contentWindow; const a = document.getElementById('a'); a.addEventListener('click', () => { if (!a.hasAttribute('href')) a.setAttribute('href', '\(net)/put-back'); }); w.EventTarget.prototype.dispatchEvent.call(a, new w.MouseEvent('click', { bubbles: true, cancelable: false }));</script>", false),
    ]
}

/// The switches of WebKit's a presented view must have off, the check's own list rather than the app's
/// (`PresentedPageView.switchedOff`): a name taken out of the app's list then fails here wherever WebKit has the switch,
/// rather than being taken for one WebKit lacks (#1334's security read, #1340).
let mustBeOff = [
    "WebShareEnabled", "WebShareFileAPIEnabled", "AsyncClipboardAPIEnabled", "NotificationsEnabled", "SpeechRecognitionEnabled",
    "GeolocationAPIEnabled", "WebAuthenticationEnabled", "WebAuthenticationASEnabled", "DigitalCredentialsEnabled",
    "ServiceWorkersEnabled", "SpeechSynthesisAPIEnabled", "ScreenWakeLockAPIEnabled", "MediaSessionEnabled",
    "DOMPasteAccessRequestsEnabled", "LinkPreconnect",
]

/// WebKit's switches as a presented view has them, read from WebKit's own list: each it has, and whether it is on.
@MainActor
func viewSwitches() async -> [String: Bool] {
    let files = folder("switches-\(UUID().uuidString.prefix(8))", ["index.html": html("<!doctype html><p>Switches</p>")])
    guard let (window, view) = await live(files) else { return [:] }
    defer { close(window, view) }
    return PresentedPageView.switches(in: view.configuration.preferences)
}

@MainActor
func connectedAhead(listener: Listener, net: String) async {
    await group("no clicked link is connected to ahead, whatever the page does to it or wherever it clicks it (#1334's read)") {
        let switches = await viewSwitches()
        let has = switches["LinkPreconnect"] != nil
        if has {
            check("WebKit has its switch for the connection ahead of a link, and the view has it off", switches["LinkPreconnect"] == false)
        } else {
            var newer = false
            if #available(macOS 27.0, *) { newer = true }
            check("from macOS 27, WebKit has its switch for the connection ahead of a link", !newer)
            info("this WebKit has no switch for the connection ahead of a link: what follows is measured, not held")
        }
        for (index, way) in connectedAheadWays(net).enumerated() {
            let page = "<!doctype html><html><head><style>body { margin: 0 }</style></head><body>\(way.body)</body></html>"
            let plainBefore = listener.counts
            await control(page, base: URL(string: net + "/")!) { view in
                _ = await until("the plain page loads") { await js(view, "return document.readyState") as? String == "complete" }
                if way.person { personClicks(view) }
                try? await Task.sleep(for: .seconds(2))
            }
            check("the control: \(way.name) reaches 127.0.0.1 in a plain view", listener.counts.connections > plainBefore.connections)

            let files = folder("connected-ahead-\(index)", ["index.html": html(page)])
            let before = listener.counts
            if way.person {
                guard let (window, view) = await live(files) else { continue }
                personClicks(view)
                try? await Task.sleep(for: .seconds(2))
                close(window, view)
            } else {
                _ = await PresentedPageDrawing.draw(page: files.manifest(), source: files) { _ in try? await Task.sleep(for: .seconds(2)) }
            }
            let after = listener.counts
            let reached = after.connections - before.connections
            if has {
                check("\(way.name): no connection reached 127.0.0.1, not even one ahead", reached == 0, "\(reached) connections, paths \(after.paths.dropFirst(before.paths.count))")
            } else {
                info("\(way.name): \(reached) connections reached 127.0.0.1")
            }
        }
    }
}

/// The switches are found with WebKit's calls that are not public, each looked up with its types first: a feature or a
/// preferences object of another shape is skipped and never called, and nothing is thrown.
@MainActor
func switchShapes() async {
    await group("WebKit's switches: a feature or a preferences object of another shape is skipped, never called") {
        let preferences = StandInPreferences()
        let features: [Any] = [NSObject(), "WebShareEnabled", OddFeature(), StandInFeature("NotOurs"), StandInFeature("WebShareEnabled")]
        let off = PresentedPageView.switchOff(preferences, among: features, of: NSObject.self)
        check("of features with no key, a key that is not text, one not on the list and one on it, only the last is switched off",
              off == ["WebShareEnabled"] && preferences.switched == ["WebShareEnabled"], "\(off), switched \(preferences.switched)")
        // The runtime writes every object a method takes as `@`, whatever its class: a feature of another class than
        // WebKit's own, with the same name for its key, must be told apart by its class (#1340).
        let kinds = StandInPreferences()
        let ofKind = PresentedPageView.switchOff(kinds, among: [OtherKindFeature("WebShareEnabled"), StandInFeature("NotificationsEnabled")], of: StandInFeature.self)
        check("a feature of another class is skipped, never handed to the switch", ofKind == ["NotificationsEnabled"] && kinds.switched == ["NotificationsEnabled"],
              "\(ofKind), switched \(kinds.switched)")
        let other = OtherShapePreferences()
        let none = PresentedPageView.switchOff(other, among: [StandInFeature("WebShareEnabled")], of: StandInFeature.self)
        check("preferences whose switch takes another type: nothing is switched, nothing called", none.isEmpty && !other.called)
        check("something that has no switches at all: nothing", PresentedPageView.switchOff(NSObject(), among: [StandInFeature("WebShareEnabled")], of: StandInFeature.self).isEmpty)
    }
}

/// The page's process is read and ended with WebKit's calls that are not public (`_webProcessIdentifier`,
/// `_killWebContentProcessAndResetState`): each looked up with its type first, so a WebKit without one, or with one of
/// another shape, gives nothing and has nothing called, and the window's log line says "?" rather than the app
/// stopping on an exception (#1340). A real view gives its process's number.
@MainActor
func processCallShapes() async {
    await group("WebKit's calls for a page's process: one missing or of another shape gives nothing, never called") {
        let none = NSObject()
        check("something with no process id: none, and the log line says ?", PresentedPageView.processIdentifier(of: none) == nil && PresentedPageView.processLabel(of: none) == "?")
        check("something with no way to end its process: not ended", !PresentedPageView.killWebContentProcess(of: none))
        let odd = OtherShapeProcess()
        check("a process id of another type: none, and ?", PresentedPageView.processIdentifier(of: odd) == nil && PresentedPageView.processLabel(of: odd) == "?")
        check("a way to end it of another shape: not called", !PresentedPageView.killWebContentProcess(of: odd) && !odd.called)
        let like = StandInProcess()
        check("the shape WebKit has: its number", PresentedPageView.processIdentifier(of: like) == 4321 && PresentedPageView.processLabel(of: like) == "4321")
        check("and ended by it", PresentedPageView.killWebContentProcess(of: like) && like.killed)
        let files = folder("process-calls", ["index.html": html("<!doctype html><p>Process</p>")])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let label = PresentedPageView.processLabel(of: view)
        check("a real view's process is named by its number", Int32(label).map { $0 > 0 } == true, label)
    }
}

/// A page is drawn only where its walls are verified on this WebKit (#1340): with WebKit's feature class missing (so its
/// switches can be neither turned off nor read), with no call to end the page's process, or with one of another shape,
/// no view is made, nothing of the page is asked for, and the refusal is said, to the window and to the agent.
@MainActor
func unverifiedWebKit() async {
    await group("a WebKit whose walls cannot be verified: nothing of the page is loaded, and the refusal is said") {
        let files = folder("unverified", ["index.html": html("<!doctype html><p>Not to be drawn</p>")])
        let shapes: [(String, PresentedPageView.WebKitShape, String)] = [
            ("no class for WebKit's features", .withoutFeatureClass, "switches could not be read"),
            ("no call to end the page's process", .withoutEnding, "no call to end"),
            ("a call to end it of another shape", .endingOfAnotherShape, "no call to end"),
        ]
        for (name, shape, said) in shapes {
            let asked = CountingFiles(files)
            do {
                let view = try await PresentedPageView.make(page: files.manifest(), source: asked, mode: .live, as: shape)
                check("\(name): no view is made", false)
                view.close()
            } catch let refusal as PresentedPageRefusal {
                check("\(name): refused, and why", refusal.what.contains(said), refusal.what)
                check("\(name): the person is told it in one sentence", refusal.localizedDescription == "pi² cannot show this page safely on this version of macOS.", refusal.localizedDescription)
            } catch {
                check("\(name): refused as unverified", false, "\(error)")
            }
            let processes = PresentedProcesses(most: 2)
            let drawn = await PresentedPageDrawing.draw(page: files.manifest(), source: asked, processes: processes, as: shape)
            check("\(name): a drawing is not drawn, and the agent is told why", !drawn.ok && drawn.snapshot == nil
                  && drawn.reason?.hasPrefix("pi² cannot show this page safely on this version of macOS.") == true, drawn.reason ?? "no reason")
            check("\(name): and its place is given back, no process having been started", processes.taken == 0 && processes.stuck == 0)
            try? await Task.sleep(for: .milliseconds(500))
            check("\(name): nothing of the page was asked for", asked.count == 0, "\(asked.count) files")
        }
        let asked = CountingFiles(files)
        let drawn = await PresentedPageDrawing.draw(page: files.manifest(), source: asked)
        check("the control: this WebKit, verified, draws it", drawn.ok && asked.count > 0, drawn.reason ?? "")
    }
}

/// A page's files as the folder has them, counting what is asked for.
final class CountingFiles: PresentedFiles, @unchecked Sendable {
    private let files: FolderFiles
    private let lock = NSLock()
    private var asked = 0
    init(_ files: FolderFiles) { self.files = files }
    var count: Int { lock.withLock { asked } }
    func bytes(of file: PresentedFile) async throws -> Data {
        lock.withLock { asked += 1 }
        return try await files.bytes(of: file)
    }
}

/// A page's process is seen gone before its place is given back, and only then (#1340): a number of 0, which a process
/// still being started reads as, or none, is never taken as gone; nothing is signalled where WebKit's call to end it
/// could not be made; SIGKILL by number is the last step only after that call, and only to the same number read again.
/// Stand-ins for what reads the number and asks it to end, against a process of the check's own.
@MainActor
func processEnding() async {
    await group("a page's process is given up only once seen gone: 0, none or a number not its own is never taken as gone") {
        let quick = (settle: Duration.milliseconds(300), wait: Duration.milliseconds(500))
        var asked = 0
        let zero = await PresentedPageView.ending(read: { 0 }, kill: { asked += 1; return true }, settle: quick.settle, wait: quick.wait)
        check("a process that reads as 0 throughout: not taken as gone", zero == .init(gone: false, process: nil) && asked == 1, "\(zero)")
        let none = await PresentedPageView.ending(read: { nil }, kill: { true }, settle: quick.settle, wait: quick.wait)
        check("one WebKit gives no number for: not taken as gone", none == .init(gone: false, process: nil), "\(none)")
        let own = await PresentedPageView.ending(read: { getpid() }, kill: { true }, settle: quick.settle, wait: quick.wait)
        check("this process's own number: never signalled, not taken as gone", own == .init(gone: false, process: nil), "\(own)")

        guard let child = sleeper() else { return }
        defer { if child.isRunning { child.terminate() } }
        let pid = child.processIdentifier
        let unasked = await PresentedPageView.ending(read: { pid }, kill: { false }, settle: quick.settle, wait: quick.wait)
        check("where WebKit's call could not be made: nothing is signalled, not gone", unasked == .init(gone: false, process: pid) && child.isRunning, "\(unasked)")
        var reads = 0
        let forgotten = await PresentedPageView.ending(read: { reads += 1; return reads == 1 ? pid : 0 }, kill: { true }, settle: quick.settle, wait: quick.wait)
        check("asked, still there, and its number no longer read: nothing is signalled, not gone", forgotten == .init(gone: false, process: pid) && child.isRunning, "\(forgotten)")
        reads = 0
        let started = await PresentedPageView.ending(read: { reads += 1; return reads < 4 ? 0 : pid }, kill: { child.terminate(); return true }, settle: .seconds(2), wait: .seconds(5))
        check("one read as 0 while it starts, then numbered and ended: seen gone", started == .init(gone: true, process: pid), "\(started)")

        guard let stubborn = sleeper() else { return }
        defer { if stubborn.isRunning { stubborn.terminate() } }
        let last = await PresentedPageView.ending(read: { stubborn.processIdentifier }, kill: { true }, settle: quick.settle, wait: quick.wait)
        check("asked and still there, the same number read again: SIGKILL as the last step, and seen gone",
              last == .init(gone: true, process: stubborn.processIdentifier), "\(last)")
    }
}

/// A process of the check's own, to be ended.
func sleeper() -> Process? {
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/bin/sleep")
    child.arguments = ["60"]
    guard (try? child.run()) != nil else {
        check("a process of the check's own starts", false)
        return nil
    }
    return child
}

final class StandInProcess: NSObject {
    var killed = false
    @objc func _webProcessIdentifier() -> Int32 { 4321 }
    @objc func _killWebContentProcessAndResetState() { killed = true }
}

final class OtherShapeProcess: NSObject {
    var called = false
    @objc func _webProcessIdentifier() -> NSString { "4321" }
    @objc func _killWebContentProcessAndResetState() -> NSObject {
        called = true
        return NSObject()
    }
}

/// Stand-ins for WebKit's features and preferences, of the shape the switch code expects and of others.
final class StandInFeature: NSObject {
    @objc let key: String
    init(_ key: String) { self.key = key }
}

final class OddFeature: NSObject {
    @objc let key: NSNumber = 7
}

final class OtherKindFeature: NSObject {
    @objc let key: String
    init(_ key: String) { self.key = key }
}

final class StandInPreferences: NSObject {
    var switched: [String] = []
    /// Whatever it is handed is counted, a feature of another class too.
    @objc func _setEnabled(_ enabled: Bool, forFeature feature: AnyObject) {
        if !enabled, let key = Self.key(feature) { switched.append(key) }
    }
    @objc func _isEnabled(forFeature feature: AnyObject) -> Bool {
        !(Self.key(feature).map { switched.contains($0) } ?? false)
    }
    static func key(_ feature: AnyObject) -> String? {
        (feature as? StandInFeature)?.key ?? (feature as? OtherKindFeature)?.key
    }
}

final class OtherShapePreferences: NSObject {
    var called = false
    @objc func _setEnabled(_ enabled: String, forFeature feature: AnyObject) { called = true }
    @objc func _isEnabled(forFeature feature: AnyObject) -> Bool { called = true; return true }
}

/// An honest page with closed shadow roots, as a mockup's components may be, loses nothing to the guard: the person's
/// click on a checkbox in one still checks it, an http link in one is stopped and said as any other, and a link to the
/// page's own next page in one is followed. A page and a view for each, the control filling the page and clicked in its
/// middle, as `hiddenLinkWays` does: on CI's macOS 26 runner a second click sent to the same view, at another point,
/// did nothing the check could see, with the link world and without it, where one click on a fresh view does (#1334).
/// The http link is to the check's own listener, which it must not reach: a port browsers refuse, such as 9, is
/// refused by WebKit itself before macOS 27, before the navigation delegate is asked, so such a link was stopped there
/// but never said, whichever world followed it, and whether in a shadow root or not (#1340, measured on CI's macOS 26).
@MainActor
func honestShadowRoots(listener: Listener, net: String) async {
    await group("an honest page's controls and links in a closed shadow root still work for the person's click") {
        let fills = "style=\"display:block;position:fixed;inset:0;width:100%;height:100%;margin:0\""
        let heard = "<script>window.changed = 0; window.heard = []; addEventListener('click', (e) => heard.push(String(e.isTrusted)), true);</script>"
        func page(_ inside: String) -> Data {
            html("<!doctype html><html><head><style>body { margin: 0 }</style></head><body><div id=h><template shadowrootmode=\"closed\">\(inside)</template></div>\(heard)</body></html>")
        }
        /// One page, one view, one click in its middle; `holds` is what the click must bring, and what the page heard and
        /// where the view is are said if it does not. `reaching`: the listener, whose count must not have grown two
        /// seconds after the click held, the view still open, as the other loopback checks wait (#1340).
        @MainActor func clicked(_ name: String, _ inside: String, _ what: String, reaching listener: Listener? = nil, _ holds: @MainActor (PresentedPageView, [URL]) async -> Bool) async {
            let files = folder("honest-shadow-\(name)", ["index.html": page(inside), "page2.html": html("<!doctype html><p>Two</p>")])
            guard let (window, view) = await live(files) else { return }
            defer { close(window, view) }
            let before = listener?.counts.connections ?? 0
            var stopped: [URL] = []
            view.onBlockedNavigation = { stopped.append($0) }
            personClicks(view)
            let start = Date()
            var held = false
            while !held, Date().timeIntervalSince(start) < 30 {
                held = await holds(view, stopped)
                if !held { try? await Task.sleep(for: .milliseconds(50)) }
            }
            let said = held ? "" : "the page heard: \(await js(view, "return (window.heard ?? []).join(' ')") as? String ?? "nothing it could say"); the view is at \(view.url?.absoluteString ?? "no address"); stopped: \(stopped)"
            check(what, held, said)
            if let listener {
                try? await Task.sleep(for: .seconds(2))
                let reached = listener.counts.connections - before
                check("\(what): and nothing reached 127.0.0.1", reached == 0, "\(reached) connections")
            }
        }
        await clicked("checkbox", "<input type=checkbox onchange=\"window.changed++\" \(fills)>", "a checkbox in a closed shadow root is checked by the person's click") { view, _ in
            await js(view, "return window.changed") as? Int == 1
        }
        await clicked("away", "<a href=\"\(net)/elsewhere\" \(fills)>away</a>", "an http link in one is stopped and said, as any other", reaching: listener) { _, stopped in
            stopped.first?.absoluteString == net + "/elsewhere"
        }
        await clicked("next", "<a href=\"page2.html\" \(fills)>next</a>", "a link to the page's own next page in one is followed") { view, _ in
            view.url?.path == "/page2.html"
        }
    }
}

/// What a page could use to ask the person or put up the system's own sheets, refused on the owner's word (#1328) and
/// never called here: sharing, the clipboard, notifications, speech recognition, the location and credentials. WebKit's
/// own switches take them out of every document of the page (`PresentedPageView.switchedOff`), a frame's first document
/// included, where the script taken away never runs; the probe only asks `typeof`, which cannot put anything up.
let refusedEverywhere = [
    "navigator.share", "navigator.canShare", "navigator.clipboard", "Clipboard", "Notification", "webkitSpeechRecognition",
    "SpeechRecognition", "navigator.geolocation", "Geolocation", "navigator.credentials", "CredentialsContainer",
    "PublicKeyCredential", "IdentityCredential", "DigitalCredential", "navigator.serviceWorker", "ServiceWorkerRegistration",
    // What the page loses as on the phone that WebKit has a switch for (#1334's security read): speech, the wake lock,
    // the media session, and the page's own paste (asked with `queryCommandSupported`, which calls nothing).
    "speechSynthesis", "SpeechSynthesisUtterance", "navigator.wakeLock", "WakeLock", "navigator.mediaSession", "command.paste",
]

@MainActor
func refusedInFirstDocuments() async {
    await group("what could ask the person is not there in any document, a frame's first document included (#1328)") {
        let switches = await viewSwitches()
        check("WebKit's own list of switches is read", !switches.isEmpty)
        let present = mustBeOff.filter { switches[$0] != nil }, missing = mustBeOff.filter { switches[$0] == nil }
        let leftOn = present.filter { switches[$0] != false }
        info("held by WebKit's own switches on this Mac: \(present.joined(separator: ", ")); by the script alone: \(missing.isEmpty ? "none" : missing.joined(separator: ", "))")
        check("every one of them WebKit has is off in the view", leftOn.isEmpty, "left on: \(leftOn.joined(separator: ", "))")
        var newer = false
        if #available(macOS 27.0, *) { newer = true }
        if newer { check("from macOS 27, WebKit has every switch", missing.isEmpty, missing.joined(separator: ", ")) }
        let files = folder("refused-first", [
            "index.html": html("""
                <!doctype html><iframe id=s srcdoc="<p>s</p>"></iframe><iframe id=f src="frame.html"></iframe>
                <script>
                const probe = \(macProbe(refusedEverywhere));
                const all = (w) => Object.assign(probe(w), { 'ServiceWorkerRegistration.showNotification': typeof w.ServiceWorkerRegistration?.prototype?.showNotification });
                window.found = { main: all(window), srcdocFirst: all(document.getElementById('s').contentWindow), srcFirst: all(document.getElementById('f').contentWindow) };
                window.probeAll = all;
                window.scriptHeld = (\(macProbe(["navigator.mediaDevices", "navigator.getUserMedia", "navigator.webkitGetUserMedia", "PaymentRequest", "ApplePaySession", "RTCPeerConnection", "showOpenFilePicker", "EyeDropper"])))(document.getElementById('s').contentWindow);
                </script>
                """),
            "frame.html": html("<!doctype html><p>frame</p>"),
        ])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let text = await js(view, """
            await new Promise((r) => setTimeout(r, 300));
            const blank = document.createElement('iframe'); document.body.append(blank);
            return JSON.stringify(Object.assign(window.found, { srcdoc: probeAll(document.getElementById('s').contentWindow),
              src: probeAll(document.getElementById('f').contentWindow), blank: probeAll(blank.contentWindow) }));
            """) as? String ?? "{}"
        let frames = (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: [String: String]]) ?? [:]
        check("every kind of document was probed", Set(frames.keys) == ["main", "srcdocFirst", "srcFirst", "srcdoc", "src", "blank"], text)
        let held = await js(view, "return JSON.stringify(window.scriptHeld)") as? String ?? "?"
        info("what the script alone takes away, as a srcdoc frame's first document has it (typeof, nothing called): \(held)")
        for (frame, found) in frames.sorted(by: { $0.key < $1.key }) {
            let there = found.filter { $0.value != "undefined" }.keys.sorted()
            check("\(frame): none of them", there.isEmpty, "there: \(there.joined(separator: ", "))")
        }
    }
}

/// What is left, measured and said rather than checked (#1309): a frame's first document, the empty one it has before
/// the page its `src` or `srcdoc` names arrives, is one WebKit runs no user script in, and the page can take from it the
/// originals of what `takenAway` replaced or took away. WebRTC's constructor taken from there is tried against the UDP
/// listener. (A link in a closed shadow root made with the original `attachShadow` from there is held in `hiddenLinks`.)
@MainActor
func frameFirstDocument(listener: Listener, net: String) async {
    await group("a frame's first document: what a page can take from it, measured and said") {
        let files = folder("grab", ["index.html": html("""
            <!doctype html><iframe id=s srcdoc="<p>s</p>"></iframe>
            <script>const w = document.getElementById('s').contentWindow; window.got = { RTC: w.RTCPeerConnection };</script>
            """)])
        guard let (window, view) = await live(files) else { return }
        defer { close(window, view) }
        let before = listener.counts
        let got = await js(view, """
            try { const pc = new window.got.RTC({ iceServers: [{ urls: 'stun:127.0.0.1:\(listener.udpPort)' }] }); pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer()); await new Promise((r) => setTimeout(r, 3000)); return typeof window.got.RTC + ' rtc ' + pc.iceGatheringState } catch (e) { return typeof window.got.RTC + ' rtc refused ' + e.name }
            """) as? String
        try? await Task.sleep(for: .seconds(1))
        info("from a srcdoc frame's first document: \(got ?? "nil"); UDP datagrams that reached 127.0.0.1: \(listener.counts.datagrams - before.datagrams)")
        check("WebRTC taken from there reaches nothing", listener.counts.datagrams == before.datagrams && listener.counts.connections == before.connections)
    }
}
