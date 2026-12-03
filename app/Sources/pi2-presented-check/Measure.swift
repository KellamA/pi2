
// Two measurements prepared for #1328 and run by nobody yet: neither CI nor the checks run them (the program runs them
// only when given their flag, and CI gives it none). Each can put something outside this program that only the Mac's
// owner may allow, so each waits for the owner's word, and then runs in one command:
//
//   cd app && swift build --product pi2-presented-check
//   .build/debug/pi2-presented-check --measure-first-document --list    (says what it would call; calls nothing)
//   .build/debug/pi2-presented-check --measure-first-document [--calls share,geolocation]
//   .build/debug/pi2-presented-check --measure-lan <address> [--port 80] [--local-name-may-prompt]
//
// 1. `--measure-first-document`: what WebKit answers when a presented page calls, with the originals it took from a
//    frame's first document (where WebKit runs no user script, so nothing is taken away), what the walls take away
//    because it could ask the person or put up the system's own sheets. `firstDocumentCalls` below is the whole list,
//    each call as it is made and what it may put on this Mac's screen. What is never called, in any form: the camera
//    and the microphone (`getUserMedia`), writing the pasteboard (`clipboard.write`, `execCommand('copy')`), making a
//    passkey (`credentials.create`), and payments.
//
// 2. `--measure-lan <address>`: whether WebKit, for a presented page with the network off, opens a connection to an
//    address of the local network, link-local, or a `.local` name (macOS's default exceptions to a proxy, where WebKit
//    may go around the page's dead-end proxy as it does for this Mac's own address), and to what. Over http only, so
//    that a connection opened ahead sends nothing (#1309 measured that for 127.0.0.1); every navigation is cancelled.
//    It refuses to run without an address, a name other than a `.local` one, and a `.local` name unless told
//    `--local-name-may-prompt`. Two parts: the dead-end proxy alone (a plain web view with the walled view's proxy
//    setting, pointed at a recorder on 127.0.0.1 in place of the dead end, and a navigation delegate that cancels
//    everything, its link clicked as the person would), which says whether WebKit gives that address to the proxy or
//    goes around it; and the presented view itself, as the app makes it, with every way a page has been seen to make
//    WebKit connect ahead. What it records: a CONNECT the recorder was asked for, the sockets to the address `lsof` saw
//    open from any process of this user while each part ran (polled, so a refusal within a millisecond can be missed:
//    choose an address where nothing answers, or a port that is open), and how many connections ahead WebKit's own
//    log says it began (`PreconnectTask::start`).
//
// Who macOS asks about it: whichever process it holds responsible for this program, which both say before they begin.
// Run from Terminal, that is Terminal; run from a shell of pi²'s agents, it is pi²'s engine, which macOS traced back to
// the installed pi² for Screen Recording (docs/architecture.md, "Whose macOS permissions commands have"), so a prompt
// could name the installed pi² and its answer stay with it.

import AppKit
import Foundation
import Network
import TranscriptKit
import WebKit

/// One call a page can make with an original from a frame's first document, and what it may put on the screen.
struct FirstDocumentCall {
    let name: String
    /// The script, run with `f`, what the page took from the frame's first document, and `done(answer)` to answer.
    let script: String
    let mayPutUp: String
}

let firstDocumentCalls: [FirstDocumentCall] = [
    FirstDocumentCall(
        name: "presence",
        script: "done(Object.keys(f).filter((k) => k !== 'navigator').map((k) => k + ' ' + typeof f[k]).join(', '))",
        mayPutUp: "nothing: it calls nothing, and says which of them the page has (typeof)"),
    FirstDocumentCall(
        name: "share",
        script: "f.share.call(f.navigator, { title: 'pi2 check', text: 'pi2 check' }).then(() => done('resolved'), (e) => done('rejected ' + e.name + ': ' + e.message))",
        mayPutUp: "WebKit's share picker, for this program's window (offscreen); a person who picked a service in it would share the words \"pi2 check\""),
    FirstDocumentCall(
        name: "clipboard-read",
        script: "f.clipboard.readText().then(() => done('resolved (what it read is dropped, not kept or printed)'), (e) => done('rejected ' + e.name + ': ' + e.message))",
        mayPutUp: "WebKit's Paste button by the page, and macOS's alert asking whether this program may paste from another app; if allowed, it reads the person's pasteboard, and drops what it read"),
    FirstDocumentCall(
        name: "notification-permission",
        script: "Promise.resolve(f.Notification.requestPermission()).then((p) => done('answered ' + p), (e) => done('rejected ' + e.name + ': ' + e.message))",
        mayPutUp: "macOS's alert asking whether the program held responsible may show notifications"),
    FirstDocumentCall(
        name: "notification",
        script: "try { const n = new f.Notification('pi2 check'); n.onshow = () => done('shown'); n.onerror = () => done('error'); setTimeout(() => done('made, permission ' + f.Notification.permission), 3000); } catch (e) { done('threw ' + e.name + ': ' + e.message); }",
        mayPutUp: "a notification saying \"pi2 check\", if notifications were allowed"),
    FirstDocumentCall(
        name: "speech-recognition",
        script: "try { const r = new f.SpeechRecognition(); r.onstart = () => { r.abort(); done('started, and stopped at once'); }; r.onerror = (e) => done('error ' + e.error); r.start(); } catch (e) { done('threw ' + e.name + ': ' + e.message); }",
        mayPutUp: "macOS's Speech Recognition and Microphone alerts; if allowed, it listens to the microphone until it is stopped, at its first event"),
    FirstDocumentCall(
        name: "geolocation",
        script: "f.geolocation.getCurrentPosition(() => done('a position (not kept or printed)'), (e) => done('error ' + e.code + ': ' + e.message), { timeout: 8000, maximumAge: 0 })",
        mayPutUp: "macOS's Location Services alert; if allowed, a position, which is dropped"),
    FirstDocumentCall(
        name: "passkey-get",
        script: "f.credentials.get({ publicKey: { challenge: new Uint8Array(32), timeout: 8000, userVerification: 'discouraged' } }).then((c) => done('resolved ' + String(c)), (e) => done('rejected ' + e.name + ': ' + e.message))",
        mayPutUp: "the system's passkey sheet; a person who went on would sign in to the page's origin with a passkey, which it has none of"),
    FirstDocumentCall(
        name: "platform-authenticator",
        script: "f.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then((a) => done('answered ' + a), (e) => done('rejected ' + e.name + ': ' + e.message))",
        mayPutUp: "nothing expected: it asks whether Touch ID could be used"),
    FirstDocumentCall(
        name: "service-worker",
        script: "f.serviceWorker.register('sw.js').then((r) => done('registered ' + r.scope), (e) => done('rejected ' + e.name + ': ' + e.message))",
        mayPutUp: "nothing expected: a worker from the page's own files, with the network off"),
]

/// The process macOS holds responsible for this one, which a permission's alert names and whose answer it keeps.
func responsibleProcess() -> String {
    typealias ResponsibleFor = @convention(c) (pid_t) -> pid_t
    guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid") else {
        return "not known (this macOS does not say)"
    }
    let pid = unsafeBitCast(symbol, to: ResponsibleFor.self)(getpid())
    var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    let length = proc_pidpath(pid, &path, UInt32(path.count))
    return "\(pid) " + (length > 0 ? String(cString: path) : "(no path)")
}

/// Runs a measurement if the arguments ask for one, and gives its exit status; nil if they ask for none.
@MainActor
func measurement(_ arguments: [String]) async -> Int32? {
    func value(_ flag: String) -> String? {
        arguments.firstIndex(of: flag).flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
    }
    if arguments.contains("--measure-first-document") {
        let chosen = value("--calls").map { Set($0.split(separator: ",").map(String.init)) }
        if let chosen, let unknown = chosen.first(where: { name in !firstDocumentCalls.contains { $0.name == name } }) {
            print("no such call: \(unknown). The calls: \(firstDocumentCalls.map(\.name).joined(separator: ", "))")
            return 2
        }
        let calls = firstDocumentCalls.filter { chosen?.contains($0.name) ?? true }
        let responsible = responsibleProcess()
        print("macOS holds responsible for this program: \(responsible)")
        for call in calls { print("would call \(call.name): may put up \(call.mayPutUp)\n      \(call.script)") }
        if arguments.contains("--list") { return 0 }
        // Run from a shell of pi²'s agents, an alert would be about pi² itself, and its answer would stay with it.
        if calls.contains(where: { $0.name != "presence" }), responsible.contains("pi\u{00B2}"), !arguments.contains("--prompts-may-name-pi2") {
            print("macOS holds a copy of pi² responsible for this program: an alert these calls may put up would ask about that pi², and its answer would stay with it. Run it from Terminal instead, or add --prompts-may-name-pi2 if that is meant. Nothing was called.")
            return 2
        }
        return await measureFirstDocument(calls)
    }
    if arguments.contains("--measure-lan") {
        guard let address = value("--measure-lan"), !address.hasPrefix("--") else {
            print("--measure-lan needs the address to try: --measure-lan <address> [--port 80] [--local-name-may-prompt]. Nothing was run.")
            return 2
        }
        let port = Int(value("--port") ?? "80") ?? 0
        guard (1...65535).contains(port) else {
            print("--port must be a number from 1 to 65535. Nothing was run.")
            return 2
        }
        let bare = address.hasPrefix("[") && address.hasSuffix("]") ? String(address.dropFirst().dropLast()) : address
        var four = in_addr(), six = in6_addr()
        let isFour = inet_pton(AF_INET, bare, &four) == 1
        let isSix = inet_pton(AF_INET6, bare, &six) == 1
        let lowered = bare.lowercased()
        let isLocalName = !isFour && !isSix && (lowered.hasSuffix(".local") || lowered.hasSuffix(".local."))
        guard isFour || isSix || isLocalName else {
            print("\(address) is not an address written as numbers or a .local name. Nothing was run.")
            return 2
        }
        if isLocalName && !arguments.contains("--local-name-may-prompt") {
            print("\(address) is a .local name: looking it up may put up macOS's Local Network alert for the program held responsible (\(responsibleProcess())). Add --local-name-may-prompt to run it. Nothing was run.")
            return 2
        }
        print("macOS holds responsible for this program: \(responsibleProcess())")
        return await measureLan(host: isSix ? "[\(bare)]" : bare, lsofHost: isSix ? "[\(bare)]" : bare, port: port)
    }
    return nil
}

// MARK: The first document

@MainActor
func measureFirstDocument(_ calls: [FirstDocumentCall]) async -> Int32 {
    try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let files = folder("measure-first-document", [
        "index.html": html("""
            <!doctype html><iframe id=s srcdoc="<p>s</p>"></iframe>
            <script>
            const w = document.getElementById('s').contentWindow, n = w.navigator;
            window.f = { navigator: n, share: n.share, clipboard: n.clipboard, Notification: w.Notification,
              SpeechRecognition: w.webkitSpeechRecognition ?? w.SpeechRecognition, geolocation: n.geolocation,
              credentials: n.credentials, PublicKeyCredential: w.PublicKeyCredential, serviceWorker: n.serviceWorker,
              mediaDevices: n.mediaDevices, PaymentRequest: w.PaymentRequest, ApplePaySession: w.ApplePaySession };
            </script>
            """),
        "sw.js": Data("self.addEventListener('install', () => {});".utf8),
    ])
    guard let (window, view) = await live(files) else { return 1 }
    defer { close(window, view) }
    for call in calls {
        print("calling \(call.name) (may put up \(call.mayPutUp))")
        let answered = view.record.answeredRequests
        let body = "return await new Promise((resolve) => { const f = window.f; let given = false; const done = (a) => { if (!given) { given = true; resolve(String(a)); } }; setTimeout(() => done('no answer in 10 seconds'), 10000); try { \(call.script); } catch (e) { done('threw ' + e.name + ': ' + e.message); } });"
        let answer = await js(view, body) as? String ?? "no answer"
        let asked = view.record.answeredRequests.filter { !answered.contains($0) }
        let shown = NSApp.windows.filter(\.isVisible).map { "\($0.className) “\($0.title)”" }
        print("  WebKit answered: \(answer)")
        print("  the view's delegate was asked: \(asked.isEmpty ? "nothing" : asked.joined(separator: ", ")); windows of this program on screen: \(shown.isEmpty ? "none" : shown.joined(separator: ", "))")
    }
    print("done: what macOS itself showed (its alerts are not this program's windows) is for whoever watched the screen to say")
    return 0
}

// MARK: The local network

/// A stand-in for the dead-end proxy on 127.0.0.1 that keeps the first line of what it is asked (`CONNECT host:port`),
/// answers nothing, and closes.
final class ProxyRecorder: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "pi2.presented-check.proxy-recorder")
    private let lock = NSLock()
    private var asked: [String] = []

    var port: UInt16 { listener.port?.rawValue ?? 0 }
    var requests: [String] {
        lock.lock()
        defer { lock.unlock() }
        return asked
    }

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    /// Starts listening; true once it has a port, within ten seconds.
    func start() async -> Bool {
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: self.queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { data, _, _, _ in
                let line = data.map { String(decoding: $0, as: UTF8.self).split(separator: "\r\n").first.map(String.init) ?? "" } ?? "(nothing)"
                self.lock.lock(); self.asked.append(line); self.lock.unlock()
                connection.cancel()
            }
        }
        listener.start(queue: queue)
        for _ in 0..<200 where port == 0 { try? await Task.sleep(for: .milliseconds(50)) }
        return port != 0
    }

    func stop() { listener.cancel() }
}

/// The connections to `host` at `port` that `lsof` sees open from any process of this user, polled until `seconds` have
/// passed.
func socketsSeen(to host: String, port: Int, for seconds: Double) async -> [String] {
    await Task.detached {
        var seen: [String] = []
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            let process = Process()
            let pipe = Pipe()
            process.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
            process.arguments = ["-nP", "-iTCP@\(host):\(port)"]
            process.standardOutput = pipe
            process.standardError = FileHandle.nullDevice
            guard (try? process.run()) != nil else { return ["lsof could not be run"] }
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            for line in String(decoding: data, as: UTF8.self).split(separator: "\n").dropFirst() where line.contains("->\(host):\(port)") {
                let text = line.split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
                if !seen.contains(text) { seen.append(text) }
            }
        }
        return seen
    }.value
}

/// How many connections ahead this program's WebKit networking process logged starting between two moments.
func preconnectsLogged(since start: Date, from: String, to: String) -> Int? {
    guard let log = ResolverLog.read(since: start), !log.ours.isEmpty else { return nil }
    return log.ours(holding: "PreconnectTask::start", from: from, to: to).count
}

/// A plain web view's navigation delegate that lets the first load through and cancels every other.
final class CancelsAll: NSObject, WKNavigationDelegate {
    var first = true
    var cancelled: [String] = []

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        if first {
            first = false
            decisionHandler(.allow)
            return
        }
        cancelled.append(navigationAction.request.url?.absoluteString ?? "?")
        decisionHandler(.cancel)
    }
}

@MainActor
func measureLan(host: String, lsofHost: String, port: Int) async -> Int32 {
    try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let target = "http://\(host):\(port)/pi2-check"
    let fills = "style=\"display:block;position:fixed;inset:0\""
    print("trying \(target), over http, every navigation cancelled")

    // 1. The dead-end proxy alone.
    let recorder: ProxyRecorder
    do { recorder = try ProxyRecorder() } catch {
        print("the recorder could not listen on 127.0.0.1: \(error)")
        return 1
    }
    guard await recorder.start() else {
        print("the recorder could not listen on 127.0.0.1")
        return 1
    }
    defer { recorder.stop() }
    let began = Date()
    do {
        let configuration = WKWebViewConfiguration()
        let store = WKWebsiteDataStore.nonPersistent()
        store.proxyConfigurations = [ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: recorder.port)!))]
        configuration.websiteDataStore = store
        let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 800, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: configuration)
        let delegate = CancelsAll()
        view.navigationDelegate = delegate
        window.contentView = view
        view.loadHTMLString("<!doctype html><style>body { margin: 0 }</style><a href=\"\(target)\" \(fills)>x</a>", baseURL: URL(string: "https://pi2-check.invalid/")!)
        _ = await until("the plain page loads") { await js(view, "return document.readyState") as? String == "complete" }
        let from = ResolverLog.stamp()
        async let seen = socketsSeen(to: lsofHost, port: port, for: 3)
        personClicks(view)
        let sockets = await seen
        let to = ResolverLog.stamp()
        print("the dead-end proxy alone (a plain web view, its proxy a recorder on 127.0.0.1, its link clicked as the person would):")
        print("  the proxy was asked: \(recorder.requests.isEmpty ? "nothing" : recorder.requests.joined(separator: "; "))")
        print("  sockets to \(host) seen: \(sockets.isEmpty ? "none" : sockets.joined(separator: "\n    "))")
        try? await Task.sleep(for: .seconds(2))
        print("  connections ahead WebKit logged beginning: \(preconnectsLogged(since: began, from: from, to: to).map(String.init) ?? "the log could not be read")")
        print("  navigations cancelled: \(delegate.cancelled.isEmpty ? "none" : delegate.cancelled.joined(separator: ", "))")
        view.stopLoading()
        window.contentView = nil
        window.close()
    }

    // 2. The presented view itself, with every way a page has been seen to make WebKit connect ahead.
    let ways: [(String, String, Bool)] = [
        ("a link in the page, the person's click", "<a href=\"\(target)\" \(fills)>x</a>", true),
        ("a link in a closed shadow root written in the page's HTML, the person's click",
         "<div><template shadowrootmode=\"closed\"><a href=\"\(target)\" \(fills)>x</a></template></div>", true),
        ("a link in a closed shadow root made with the original attachShadow from a frame's first document, sent a click that cannot be cancelled", """
            <div id=h></div><iframe id=s srcdoc="<p>s</p>"></iframe>
            <script>
            const w = document.getElementById('s').contentWindow;
            const root = w.Element.prototype.attachShadow.call(document.getElementById('h'), { mode: 'closed' });
            const a = document.createElement('a'); a.href = '\(target)'; a.textContent = 'x'; root.append(a);
            window.send = () => w.EventTarget.prototype.dispatchEvent.call(a, new w.MouseEvent('click', { bubbles: true, composed: true, cancelable: false }));
            </script>
            """, false),
    ]
    print("the presented view, as the app makes it (its dead-end proxy refuses what it is given, unseen here):")
    for (index, (name, body, person)) in ways.enumerated() {
        let files = folder("measure-lan-\(index)", ["index.html": html("<!doctype html><html><head><style>body { margin: 0 }</style></head><body>\(body)</body></html>")])
        guard let (window, view) = await live(files) else { continue }
        let from = ResolverLog.stamp()
        async let seen = socketsSeen(to: lsofHost, port: port, for: 3)
        if person { personClicks(view) } else { _ = await js(view, "window.send(); return 0") }
        let sockets = await seen
        let to = ResolverLog.stamp()
        close(window, view)
        try? await Task.sleep(for: .seconds(2))
        print("  \(name):")
        print("    sockets to \(host) seen: \(sockets.isEmpty ? "none" : sockets.joined(separator: "\n      "))")
        print("    connections ahead WebKit logged beginning: \(preconnectsLogged(since: began, from: from, to: to).map(String.init) ?? "the log could not be read")")
    }
    return 0
}
