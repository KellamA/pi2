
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

@MainActor
func connectedAhead(listener: Listener, net: String) async {
    await group("no clicked link is connected to ahead, whatever the page does to it or wherever it clicks it (#1334's read)") {
        let off = PresentedPageView.switchOff(WKPreferences()).contains("LinkPreconnect")
        if !off {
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
            if off {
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
        let off = PresentedPageView.switchOff(preferences, among: features)
        check("of features with no key, a key that is not text, one not on the list and one on it, only the last is switched off",
              off == ["WebShareEnabled"] && preferences.switched == ["WebShareEnabled"], "\(off), switched \(preferences.switched)")
        let other = OtherShapePreferences()
        let none = PresentedPageView.switchOff(other, among: [StandInFeature("WebShareEnabled")])
        check("preferences whose switch takes another type: nothing is switched, nothing called", none.isEmpty && !other.called)
        check("something that has no switches at all: nothing", PresentedPageView.switchOff(NSObject(), among: [StandInFeature("WebShareEnabled")]).isEmpty)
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

final class StandInPreferences: NSObject {
    var switched: [String] = []
    @objc func _setEnabled(_ enabled: Bool, forFeature feature: AnyObject) {
        if !enabled, let feature = feature as? StandInFeature { switched.append(feature.key) }
    }
    @objc func _isEnabled(forFeature feature: AnyObject) -> Bool {
        !((feature as? StandInFeature).map { switched.contains($0.key) } ?? false)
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
/// On that runner, with the link world WebKit keeps from before macOS 27, the http link is stopped (the page hears the
/// click, the view stays at its page, nothing is connected to) but not said: the check says so there rather than
/// failing, and holds it from macOS 27 (docs/design/presenting.md, "Network off").
@MainActor
func honestShadowRoots() async {
    await group("an honest page's controls and links in a closed shadow root still work for the person's click") {
        let fills = "style=\"display:block;position:fixed;inset:0;width:100%;height:100%;margin:0\""
        let heard = "<script>window.changed = 0; window.heard = []; addEventListener('click', (e) => heard.push(String(e.isTrusted)), true);</script>"
        func page(_ inside: String) -> Data {
            html("<!doctype html><html><head><style>body { margin: 0 }</style></head><body><div id=h><template shadowrootmode=\"closed\">\(inside)</template></div>\(heard)</body></html>")
        }
        /// One page, one view, one click in its middle; `holds` is what the click must bring, and what the page heard and
        /// where the view is are said if it does not.
        /// `fromMacOS27`: before it, a click that does not bring it is said, not failed, and the view must still be at
        /// its own page.
        @MainActor func clicked(_ name: String, _ inside: String, _ what: String, fromMacOS27: Bool = false, _ holds: @MainActor (PresentedPageView, [URL]) async -> Bool) async {
            let files = folder("honest-shadow-\(name)", ["index.html": page(inside), "page2.html": html("<!doctype html><p>Two</p>")])
            guard let (window, view) = await live(files) else { return }
            defer { close(window, view) }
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
            var newer = false
            if #available(macOS 27.0, *) { newer = true }
            if held || newer || !fromMacOS27 { return check(what, held, said) }
            info("before macOS 27, not so here: \(what) (\(said))")
            check("\(what): where it is not, the view is still at its own page", view.url?.scheme == PresentedPagePolicy.scheme && view.url?.path == "/index.html" && stopped.isEmpty, said)
        }
        await clicked("checkbox", "<input type=checkbox onchange=\"window.changed++\" \(fills)>", "a checkbox in a closed shadow root is checked by the person's click") { view, _ in
            await js(view, "return window.changed") as? Int == 1
        }
        await clicked("away", "<a href=\"http://127.0.0.1:9/elsewhere\" \(fills)>away</a>", "an http link in one is stopped and said, as any other", fromMacOS27: true) { _, stopped in
            stopped.first?.absoluteString == "http://127.0.0.1:9/elsewhere"
        }
        await clicked("next", "<a href=\"page2.html\" \(fills)>next</a>", "a link to the page's own next page in one is followed") { view, _ in
            view.url?.path == "/page2.html"
        }
    }
}

/// Diagnostics for #1340, to be taken out again: before macOS 27 the person's click on an http link in a closed shadow
/// root is stopped but not said. What the link world's guard saw and did, and what the navigation delegate was asked.
@MainActor
func honestShadowRootDiagnostics() async {
    await group("diagnostics (#1340): an http link in a closed shadow root, what reaches the app") {
        let fills = "style=\"display:block;position:fixed;inset:0;width:100%;height:100%;margin:0\""
        let heard = "<script>window.heard = []; addEventListener('click', (e) => heard.push(`page: trusted ${e.isTrusted} prevented ${e.defaultPrevented} cancelable ${e.cancelable} first ${e.composedPath()[0]?.localName}`), true);</script>"
        let page = html("<!doctype html><html><head><style>body { margin: 0 }</style></head><body><div id=h><template shadowrootmode=\"closed\"><a href=\"http://127.0.0.1:9/elsewhere\" \(fills)>away</a></template></div>\(heard)</body></html>")
        info("public world configuration: \(NSClassFromString("WKContentWorldConfiguration") != nil), WebKit's own: \(NSClassFromString("_WKContentWorldConfiguration") != nil), link world: \(PresentedPageView.linkWorld != nil)")
        let world = PresentedPageView.linkWorld
        /// What the view was told and recorded, after `act`.
        @MainActor func tried(_ name: String, page: Data = page, _ act: @MainActor (PresentedPageView) async -> Void) async {
            let files = folder("diagnose-\(name)", ["index.html": page])
            guard let (window, view) = await live(files) else { return }
            defer { close(window, view) }
            var stopped: [String] = []
            view.onBlockedNavigation = { stopped.append($0.absoluteString) }
            if let world {
                _ = try? await view.callAsyncJavaScript("""
                    window.seen = [];
                    addEventListener('click', (e) => {
                      const path = e.composedPath();
                      const link = path.find((at) => at && at.localName === 'a');
                      seen.push(`world: trusted ${e.isTrusted} prevented ${e.defaultPrevented} cancelable ${e.cancelable} path ${path.length} first ${path[0]?.localName} link ${link ? link.getAttribute('href') : 'none'} top ${typeof top} same ${top === window}`);
                    }, true);
                    addEventListener('pagehide', () => seen.push('world: pagehide'));
                    addEventListener('beforeunload', () => seen.push('world: beforeunload'));
                    """, arguments: [:], in: nil, contentWorld: world)
            }
            await act(view)
            try? await Task.sleep(for: .seconds(3))
            let pageHeard = await js(view, "return (window.heard ?? []).join('; ')") as? String ?? "no answer"
            var seen = "no link world"
            if let world {
                seen = (try? await view.callAsyncJavaScript("return (window.seen ?? []).join('; ')", arguments: [:], in: nil, contentWorld: world)) as? String ?? "no answer"
            }
            info("\(name): told \(stopped); blocked \(view.record.blockedAddresses), seen by the delegate \(view.record.blockedSeen), answered \(view.record.answeredRequests); at \(view.url?.absoluteString ?? "none"), loading \(view.isLoading)")
            info("\(name): \(pageHeard) | \(seen)")
        }
        await tried("person") { personClicks($0) }
        await tried("plain-link-person", page: html("<!doctype html><html><head><style>body { margin: 0 }</style></head><body><a href=\"http://127.0.0.1:9/plain\" \(fills)>away</a>\(heard)</body></html>")) { personClicks($0) }
        await tried("open-root-person", page: html("<!doctype html><html><head><style>body { margin: 0 }</style></head><body><div id=h><template shadowrootmode=\"open\"><a href=\"http://127.0.0.1:9/open-root\" \(fills)>away</a></template></div>\(heard)</body></html>")) { personClicks($0) }
        if let world {
            await tried("world-navigates-later-in-click") { view in
                _ = try? await view.callAsyncJavaScript("""
                    addEventListener('click', (e) => { setTimeout(() => { try { top.location.href = 'http://127.0.0.1:9/from-world-later'; seen.push('assigned later'); } catch (x) { seen.push('threw ' + x); } }, 0); }, true);
                    """, arguments: [:], in: nil, contentWorld: world)
                personClicks(view)
            }
            await tried("world-navigates") { view in
                let said = try? await view.callAsyncJavaScript("try { top.location.href = 'http://127.0.0.1:9/from-world'; return 'assigned'; } catch (e) { return 'threw ' + e; }", arguments: [:], in: nil, contentWorld: world)
                info("world-navigates: \(String(describing: said))")
            }
            await tried("world-navigates-in-click") { view in
                _ = try? await view.callAsyncJavaScript("""
                    addEventListener('click', (e) => { try { top.location.href = 'http://127.0.0.1:9/from-world-click'; seen.push('assigned in click'); } catch (x) { seen.push('threw ' + x); } }, true);
                    """, arguments: [:], in: nil, contentWorld: world)
                personClicks(view)
            }
            await tried("world-window-location") { view in
                let said = try? await view.callAsyncJavaScript("try { window.location.assign('http://127.0.0.1:9/from-world-assign'); return 'assigned'; } catch (e) { return 'threw ' + e; }", arguments: [:], in: nil, contentWorld: world)
                info("world-window-location: \(String(describing: said))")
            }
        }
        await tried("page-navigates") { view in
            let said = await js(view, "try { top.location.href = 'http://127.0.0.1:9/from-page'; return 'assigned'; } catch (e) { return 'threw ' + e; }")
            info("page-navigates: \(String(describing: said))")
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
        let off = PresentedPageView.switchOff(WKPreferences())
        let missing = PresentedPageView.switchedOff.filter { !off.contains($0) }
        info("held by WebKit's own switches on this Mac: \(off.joined(separator: ", ")); by the script alone: \(missing.isEmpty ? "none" : missing.joined(separator: ", "))")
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
