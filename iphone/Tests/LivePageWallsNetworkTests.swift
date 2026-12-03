import Foundation
import Testing
import TranscriptKit
import UIKit
import WebKit

/// Every way a page has to load something, aimed at the listener; WebRTC at its UDP port. As pi2-presented-check's on
/// the Mac (`loadsPage`).
func networkProbePage(net: String, udp: Int) -> String {
    """
    <!doctype html><html><head>
    <link rel="stylesheet" href="\(net)/link-stylesheet.css"><link rel="preconnect" href="\(net)/"><link rel="prefetch" href="\(net)/prefetch">
    <link rel="preload" href="\(net)/preload.js" as="script"><link rel="icon" href="\(net)/icon.png"><link rel="modulepreload" href="\(net)/modulepreload.js">
    <style>
    @import url("\(net)/import.css");
    @font-face { font-family: Probe; src: url("\(net)/font.woff2"); }
    body { background-image: url("\(net)/css-background.png"); font-family: Probe, system-ui; }
    .set { background-image: image-set("\(net)/image-set.png" 1x); }
    </style>
    <script src="\(net)/script.js"></script>
    </head><body>
    <p class="set">Probe text</p>
    <img src="\(net)/img.png"><img srcset="\(net)/srcset.png 1x"><picture><source srcset="\(net)/source.png"><img></picture>
    <iframe src="\(net)/iframe.html"></iframe>
    <video src="\(net)/video.mp4" preload="auto" poster="\(net)/poster.png"></video><audio src="\(net)/audio.mp3" preload="auto"></audio>
    <object data="\(net)/object.html"></object><embed src="\(net)/embed.html">
    <svg width="10" height="10"><image href="\(net)/svg-image.png" width="10" height="10"/></svg>
    <input type="image" src="\(net)/input-image.png">
    <a id="ping" href="#here" ping="\(net)/ping">ping</a>
    <script>
    const net = \(jsLiteral(net));
    window.results = {};
    const attempt = async (name, run) => {
      try { results[name] = String(await Promise.race([run(), new Promise((r) => setTimeout(() => r("no answer"), 3000))])); }
      catch (e) { results[name] = "refused " + (e?.name ?? e); }
    };
    (async () => {
      await attempt("fetch", () => fetch(net + "/fetch").then((r) => r.status));
      await attempt("fetch no-cors", () => fetch(net + "/fetch-no-cors", { mode: "no-cors" }).then((r) => r.type));
      await attempt("xhr", () => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.open("GET", net + "/xhr"); x.onload = () => ok(x.status); x.onerror = () => no(new Error("error")); x.send(); }));
      await attempt("websocket", () => new Promise((ok, no) => { const w = new WebSocket(net.replace("http", "ws") + "/websocket"); w.onopen = () => ok("open"); w.onerror = () => no(new Error("error")); }));
      await attempt("eventsource", () => new Promise((ok, no) => { const e = new EventSource(net + "/eventsource"); e.onopen = () => ok("open"); e.onerror = () => { e.close(); no(new Error("error")); }; }));
      await attempt("beacon", () => navigator.sendBeacon(net + "/beacon", "x"));
      await attempt("image", () => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok("loaded"); i.onerror = () => no(new Error("error")); i.src = net + "/new-image.png"; }));
      await attempt("worker", () => { new Worker(net + "/worker.js"); return "made"; });
      await attempt("shared worker", () => { new SharedWorker(net + "/shared-worker.js"); return "made"; });
      await attempt("import", () => import(net + "/module.js"));
      await attempt("https", () => fetch(net.replace("http:", "https:") + "/https").then((r) => r.status));
      await attempt("cursor", () => { document.body.style.cursor = `url("${net}/cursor.png"), auto`; return "set"; });
      await attempt("base", () => { const b = document.createElement("base"); b.href = net + "/"; document.head.append(b); const i = new Image(); i.src = "base-relative.png"; return "set"; });
      await attempt("webrtc", async () => {
        if (typeof RTCPeerConnection === "undefined") return "absent";
        const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:\(udp)" }, { urls: "turn:127.0.0.1:\(udp)?transport=udp", username: "u", credential: "c" }] });
        pc.createDataChannel("probe");
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise((r) => setTimeout(r, 2000));
        return "gathered " + pc.iceGatheringState;
      });
      document.getElementById("ping").click();
      await new Promise((r) => setTimeout(r, 500));
      window.done = true;
    })();
    </script></body></html>
    """
}

/// A navigation delegate that writes down every navigation asked of it and allows only its own page's.
@MainActor
final class NavigationsAsked: NSObject, WKNavigationDelegate, WKUIDelegate {
    var asked: [String] = []
    var downloads = 0
    var windows = 0
    var panels = 0
    var first = true
    /// Whether to let a navigation away go ahead, as a plain view with no delegate would.
    var allows: Bool

    init(allows: Bool) {
        self.allows = allows
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        if first { first = false; return .allow }
        asked.append(navigationAction.request.url?.absoluteString ?? "?")
        if navigationAction.shouldPerformDownload { downloads += 1 }
        return allows ? .allow : .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        if !navigationResponse.canShowMIMEType { downloads += 1 }
        return .cancel
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        windows += 1
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async { panels += 1 }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool { panels += 1; return false }
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? { panels += 1; return nil }
}

extension LivePageWalls {
    /// Walls 5 to 8: the network off every way, no navigation away, no new windows, no downloads.
    @Suite
    @MainActor
    struct Network {
        /// Wall 5: a listener on 127.0.0.1, which a simulator shares with the Mac, receives no connection and no
        /// datagram from any way a page has to load something, while the same page in a plain web view reaches it.
        @Test func everyWayToTheNetworkReachesNothing() async throws {
            let listener = try await WallListener.started()
            defer { listener.stop() }
            let host = try await WallHost()
            defer { host.close() }
            let page = networkProbePage(net: listener.origin, udp: listener.udpPort)

            let before = listener.counts
            let plain = await plainPage(page, base: URL(string: listener.origin + "/")!, in: host)
            _ = await pageResults(plain)
            try await Task.sleep(for: .seconds(1))
            plain.removeFromSuperview()
            let reached = Set(listener.counts.paths.dropFirst(before.paths.count))
            #expect(reached.count >= 10, "the control reached it by \(reached.sorted())")
            for way in ["/fetch", "/xhr", "/img.png", "/css-background.png", "/import.css", "/script.js", "/beacon"] {
                #expect(reached.contains(way), "the control: \(way) reached it (\(reached.sorted()))")
            }

            let channel = try CountingChannel(page: page)
            defer { channel.remove() }
            let walledBefore = listener.counts
            let view = try await walledPage(channel, in: host, waits: false)
            defer { view.close(); view.removeFromSuperview() }
            let got = await pageResults(view)
            try await Task.sleep(for: .seconds(1))
            let after = listener.counts
            #expect(got["webrtc"] == "absent", "\(got)")
            #expect(got["fetch"]?.hasPrefix("refused") == true, "\(got)")
            #expect(after.connections == walledBefore.connections, "connections reached it: \(after.paths.dropFirst(walledBefore.paths.count))")
            #expect(after.datagrams == walledBefore.datagrams, "datagrams reached it")
            #expect(channel.requests == ["index.html"], "\(channel.requests)")
        }

        /// The ways a page has to leave its origin: a meta refresh, forms, links of every kind, a script's navigation,
        /// history. Each on a page of its own, since a navigation begun while the page loads can stop the rest of it.
        static func ways(_ net: String) -> [(name: String, body: String, plainReaches: Bool)] {
            [
                ("a meta refresh", "<meta http-equiv=\"refresh\" content=\"0; url=\(net)/refresh\">", true),
                ("a form posted", "<form id=f method=post action=\"\(net)/form\"><input name=n value=v></form><script>f.submit()</script>", true),
                ("a form submitted", "<form id=f action=\"\(net)/form-get\"></form><script>f.requestSubmit()</script>", true),
                ("a button's formaction", "<form id=f action=\"own.html\"><button id=b formaction=\"\(net)/formaction\">go</button></form><script>b.click()</script>", true),
                ("a form to a new window", "<form id=f action=\"\(net)/form-blank\" target=_blank></form><script>f.submit()</script>", false),
                ("a link", "<a id=a href=\"\(net)/link\">x</a><script>a.click()</script>", true),
                ("a link to a new window", "<a id=a href=\"\(net)/blank\" target=_blank rel=noopener>x</a><script>a.click()</script>", false),
                ("a link not in the page", "<script>const a = document.createElement('a'); a.href = \"\(net)/detached\"; a.click()</script>", true),
                ("a click that cannot be cancelled", "<a id=a href=\"\(net)/not-cancelable\"><span id=h>x</span></a><script>h.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: false }))</script>", true),
                ("a link around a shadow root", "<a id=a href=\"\(net)/shadow\"><span id=h></span></a><script>const r = h.attachShadow({ mode: 'closed' }); const s = document.createElement('b'); s.textContent = 'x'; r.append(s); s.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }))</script>", true),
                ("an SVG link", "<svg><a id=s href=\"\(net)/svg\"><text>x</text></a></svg><script>s.dispatchEvent(new MouseEvent('click', { bubbles: true }))</script>", true),
                ("an image map's area", "<map name=m><area id=r shape=rect coords=0,0,10,10 href=\"\(net)/area\"></map><img usemap=#m><script>r.click()</script>", true),
                ("a link in an empty frame, to the top", "<script>const f = document.createElement('iframe'); document.body.append(f); const a = f.contentDocument.createElement('a'); a.href = \"\(net)/iframe\"; a.target = '_top'; a.click()</script>", true),
                ("location.href", "<script>location.href = \"\(net)/location\"</script>", true),
                ("location.replace", "<script>location.replace(\"\(net)/replace\")</script>", true),
                ("top.location", "<script>top.location = \"\(net)/top\"</script>", true),
                ("history to another origin", "<script>try { history.pushState({}, '', \"\(net)/pushed\"); } catch {} location.reload()</script>", false),
            ]
        }

        /// Walls 5 and 6: no way of leaving the page reaches the listener, not even the connection WebKit opens ahead
        /// for a clicked link (#964, measured on iOS too), and the page stays its own. The plain view goes for each.
        @Test func noWayOutLeavesThePage() async throws {
            let listener = try await WallListener.started()
            defer { listener.stop() }
            let host = try await WallHost()
            defer { host.close() }
            for way in Self.ways(listener.origin) {
                let html = "<!doctype html><html><head></head><body>\(way.body)</body></html>"
                if way.plainReaches {
                    let before = listener.counts.connections
                    let plain = await plainPage(html, base: URL(string: listener.origin + "/")!, in: host)
                    _ = await WallWait.until(10) { listener.counts.connections > before }
                    #expect(listener.counts.connections > before, "the control: \(way.name) reached the listener in a plain view")
                    plain.stopLoading()
                    plain.removeFromSuperview()
                    try await Task.sleep(for: .milliseconds(300))
                }
                let channel = try CountingChannel(page: html, more: ["own.html": Data("<p>own</p>".utf8)])
                defer { channel.remove() }
                let before = listener.counts
                let view = try await walledPage(channel, in: host, waits: false)
                try await Task.sleep(for: .seconds(2))
                let after = listener.counts
                #expect(after.connections == before.connections, "\(way.name): reached 127.0.0.1 (\(after.paths.dropFirst(before.paths.count)))")
                #expect(view.url?.scheme == PresentedPagePolicy.scheme && view.url?.host == view.origin, "\(way.name): left to \(view.url?.absoluteString ?? "none")")
                view.close()
                view.removeFromSuperview()
            }
        }

        /// Wall 6: a link of another scheme opens nothing, by a tap or a script: the address stays, the app stays in
        /// front, and the navigation is cancelled (never allowed, which could hand a universal link to its app). The
        /// plain view's delegate is asked for each: the page does reach for them.
        @Test func aLinkOfAnotherSchemeOpensNothing() async throws {
            let addresses = [
                "tel:+15555550100", "sms:+15555550100", "mailto:someone@example.com", "facetime:+15555550100", "maps:?q=here",
                "itms-apps://apps.apple.com/app/id1", "shortcuts://run-shortcut?name=x", "pi2://open", "pi2-presented://pother/index.html",
                "file:///etc/hosts", "https://apps.apple.com/app/id1", "https://www.icloud.com/shortcuts/x",
            ]
            let host = try await WallHost()
            defer { host.close() }
            let links = addresses.enumerated().map { "<a id=l\($0.offset) href=\"\($0.element)\">\($0.offset)</a>" }.joined(separator: " ")
            let html = "<!doctype html><body>\(links)</body>"
            for (index, address) in addresses.enumerated() {
                for (how, script) in [("a tap", "document.getElementById('l\(index)').click(); return 0"), ("a script", "location.href = \(jsLiteral(address)); return 0")] {
                    let asked = NavigationsAsked(allows: false)
                    let configuration = WKWebViewConfiguration()
                    configuration.websiteDataStore = .nonPersistent()
                    let plain = WKWebView(frame: host.pageFrame, configuration: configuration)
                    plain.navigationDelegate = asked
                    host.hold(plain)
                    plain.loadHTMLString(html, baseURL: URL(string: "http://127.0.0.1:9/")!)
                    _ = await WallWait.until { await pageScript(plain, "return document.readyState") as? String == "complete" }
                    _ = await pageScript(plain, script)
                    _ = await WallWait.until(10) { !asked.asked.isEmpty }
                    // A file: address from a page on the network is refused by WebKit before any delegate is asked.
                    if !address.hasPrefix("file:") {
                        #expect(asked.asked.contains { $0.hasPrefix(String(address.prefix(6))) }, "the control: \(address) by \(how) was asked for (\(asked.asked))")
                    }
                    plain.removeFromSuperview()

                    let channel = try CountingChannel(page: html)
                    defer { channel.remove() }
                    let view = try await walledPage(channel, in: host)
                    let address0 = view.url
                    _ = await pageScript(view, script)
                    try await Task.sleep(for: .seconds(1))
                    #expect(view.url == address0, "\(address) by \(how): went to \(view.url?.absoluteString ?? "none")")
                    #expect(UIApplication.shared.applicationState == .active, "\(address) by \(how): pi² left the front")
                    view.close()
                    view.removeFromSuperview()
                }
            }
        }

        /// Wall 7: no new window, with the person's tap too. The plain view's delegate is asked for one each way.
        @Test func noNewWindow() async throws {
            let ways = [
                ("window.open on a tap", "return String(window.open('own.html'))"),
                ("window.open, a blank one", "return String(window.open(''))"),
                ("window.open with noopener", "return String(window.open('own.html', '_blank', 'noopener'))"),
                ("a link to _blank", "document.getElementById('blank').click(); return 'clicked'"),
                ("a form to _blank", "document.getElementById('form').submit(); return 'submitted'"),
            ]
            let html = """
                <!doctype html><a id=blank href="own.html" target=_blank rel=noopener>x</a><form id=form action="own.html" target=_blank></form>
                <script>window.atLoad = String(window.open("own.html"));</script>
                """
            let host = try await WallHost()
            defer { host.close() }
            for (name, script) in ways {
                let asked = NavigationsAsked(allows: true)
                let configuration = WKWebViewConfiguration()
                configuration.websiteDataStore = .nonPersistent()
                let plain = WKWebView(frame: host.pageFrame, configuration: configuration)
                plain.uiDelegate = asked
                host.hold(plain)
                plain.loadHTMLString(html, baseURL: URL(string: "http://127.0.0.1:9/")!)
                _ = await WallWait.until { await pageScript(plain, "return document.readyState") as? String == "complete" }
                _ = await pageScript(plain, script)
                _ = await WallWait.until(10) { asked.windows > 0 }
                #expect(asked.windows > 0, "the control: \(name) asked for a window")
                plain.removeFromSuperview()

                let channel = try CountingChannel(page: html, more: ["own.html": Data("<p>own</p>".utf8)])
                defer { channel.remove() }
                let view = try await walledPage(channel, in: host)
                let windows = onScreen().windows
                let answer = await pageScript(view, script) as? String
                try await Task.sleep(for: .seconds(1))
                #expect(answer == "null" || answer == "clicked" || answer == "submitted", "\(name): \(answer ?? "nil")")
                // A form goes nowhere before it could ask for a window: the policy's `form-action 'none'`.
                if !name.contains("form") {
                    #expect(view.record.answeredRequests.contains("a new window, not opened"), "\(name): \(view.record.answeredRequests)")
                }
                #expect(await pageScript(view, "return window.atLoad") as? String == "null")
                #expect(onScreen().windows == windows, "\(name): a window came")
                #expect(view.url?.lastPathComponent == "index.html", "\(name): the page went to \(view.url?.absoluteString ?? "none")")
                view.close()
                view.removeFromSuperview()
            }
        }

        /// Wall 8: nothing is downloaded and no sheet comes up for it. The plain view's delegate is asked to download.
        @Test func noDownload() async throws {
            let ways = [
                ("a link with download", "document.getElementById('d').click(); return 0"),
                ("a blob: download", "const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['x'], { type: 'application/octet-stream' })); a.download = 'x.bin'; document.body.append(a); a.click(); return 0"),
                ("a data: file WebKit cannot show", "location.href = 'data:application/octet-stream;base64,eHh4'; return 0"),
                ("its own file of a kind WebKit cannot show", "location.href = 'file.bin'; return 0"),
            ]
            let html = "<!doctype html><a id=d href=\"file.bin\" download>download</a>"
            let host = try await WallHost()
            defer { host.close() }
            for (name, script) in ways where !name.hasPrefix("its own") {
                let asked = NavigationsAsked(allows: true)
                let configuration = WKWebViewConfiguration()
                configuration.websiteDataStore = .nonPersistent()
                let plain = WKWebView(frame: host.pageFrame, configuration: configuration)
                plain.navigationDelegate = asked
                host.hold(plain)
                plain.loadHTMLString(html, baseURL: URL(string: "http://127.0.0.1:9/")!)
                _ = await WallWait.until { await pageScript(plain, "return document.readyState") as? String == "complete" }
                _ = await pageScript(plain, script)
                _ = await WallWait.until(10) { asked.downloads > 0 }
                #expect(asked.downloads > 0, "the control: \(name) was a download (\(asked.asked))")
                plain.removeFromSuperview()
            }
            for (name, script) in ways {
                let channel = try CountingChannel(page: html, more: ["file.bin": Data([0, 1, 2, 3])])
                defer { channel.remove() }
                let view = try await walledPage(channel, in: host)
                let before = onScreen()
                _ = await pageScript(view, script)
                try await Task.sleep(for: .seconds(1))
                let after = onScreen()
                #expect(after.presented == before.presented && after.windows == before.windows, "\(name): \(after.presented)")
                if name.hasPrefix("its own") {
                    // A file of its own is its own page to go to: WebKit on iOS shows it rather than downloading it,
                    // and nothing comes up for it.
                    #expect(view.url?.host == view.origin, "\(name): went to \(view.url?.absoluteString ?? "none")")
                } else {
                    #expect(view.url?.lastPathComponent == "index.html", "\(name): went to \(view.url?.absoluteString ?? "none")")
                    #expect(view.record.answeredRequests.contains("a download, not made") || !view.record.blockedSeen.isEmpty,
                            "\(name): \(view.record.answeredRequests) \(view.record.blockedSeen)")
                }
                view.close()
                view.removeFromSuperview()
            }
        }
    }
}
