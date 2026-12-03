
// What #1309's security read found of the Mac's window, held here: a link whose properties, or the event's, or the
// built-ins, the page has redefined still connects to nothing ahead on 127.0.0.1; every delegate call the view means to
// answer is one WebKit makes (a delegate written in a form WebKit never calls is no wall); and what a frame's first
// document still gives a page, measured and said.
//
// The known limit (docs/design/presenting.md, "Network off"; #1309, measured): a link to this Mac's own address in a
// closed shadow root the script taken away never sees made is still connected to ahead, on any click, the person's own
// included. Such a root is written in the page's HTML (`<template shadowrootmode="closed">`) or made with
// `setHTMLUnsafe`, needing no other trick, or made with the original `attachShadow` from a frame's first document (the
// way said here, whose probe sends a click that cannot be cancelled). Every way of writing loopback reaches it (`localhost`, `127.1`, `2130706433`, `[::1]`,
// `[::ffff:127.0.0.1]`; not `0.0.0.0`). Over http, as here, nothing is sent; over https WebKit sends the opening of a
// TLS handshake, about 1.5 KB over two connections, with nothing of the page's or the person's data in it beyond the
// address and port. No other host was seen reached: names under `.localhost` went to the dead-end proxy and were not
// looked up (`localhost` itself is connected to directly); local-network and link-local addresses and `.local` names
// were not tried, to keep off the network.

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

/// What is left, measured and said rather than checked (#1309): a frame's first document, the empty one it has before
/// the page its `src` or `srcdoc` names arrives, is one WebKit runs no user script in, and the page can take from it the
/// originals of what `takenAway` replaced or took away. WebRTC's constructor taken from there is tried against the UDP
/// listener; a link in a closed shadow root made with the original `attachShadow`, sent a click that cannot be cancelled
/// with the original `dispatchEvent`, has WebKit connect ahead to this Mac's own address: one way of the known limit
/// (above), said, not failed.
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
        info("a link no listener hears, clicked with the originals from a frame's first document: \(listener.counts.connections - linkBefore) connections reached 127.0.0.1, over http so with nothing sent (one way of the known limit, #1309)")
    }
}
