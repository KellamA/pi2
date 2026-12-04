
// A measurement prepared for #1328 and run by nobody yet: neither CI nor the checks run it (the program runs it only
// when given its flag, and CI gives it none). It connects to an address of the local network, which the Mac's owner
// allowed, but it waits for the word of whoever hands out the work, since a `.local` name could put an alert on the
// screen and nobody may be there to answer it. Then it runs in one command:
//
//   cd app && swift build --product pi2-presented-check
//   .build/debug/pi2-presented-check --measure-lan <address> [--port 80] [--local-name-may-prompt]
//
// `--measure-lan <address>`: whether WebKit, for a presented page with the network off, opens a connection to an
// address of the local network, link-local, or a `.local` name (macOS's default exceptions to a proxy, where WebKit may
// go around the page's dead-end proxy as it does for this Mac's own address), and to what. Over http only, so that a
// connection opened ahead sends nothing (#1309 measured that for 127.0.0.1); every navigation is cancelled. It refuses
// to run without an address, with an address that is not this Mac's own, private (10/8, 172.16/12, 192.168/16),
// link-local (169.254/16, fe80::/10) or unique-local (fc00::/7), with a name other than a `.local` one, and with a
// `.local` name unless told `--local-name-may-prompt`. Two parts: the dead-end proxy alone (a plain web view with the walled view's proxy setting,
// pointed at a recorder on 127.0.0.1 in place of the dead end, and a navigation delegate that cancels everything, its
// link clicked as the person would), which says whether WebKit gives that address to the proxy or goes around it; and
// the presented view itself, as the app makes it, with every way a page has been seen to make WebKit connect ahead. What
// it records: a CONNECT the recorder was asked for, the connections to the address and port that `lsof` saw open from
// any process of this user while each part ran (polled, so a refusal within a millisecond can be missed: choose an
// address where nothing answers, or a port that is open), and how many connections ahead this program's WebKit
// networking process logged beginning (`PreconnectTask::start`).
//
// Whether macOS asks (Apple's TN3179, "Understanding local network privacy"): traffic from a WKWebView needs no local
// network access, so an address written as numbers should put up no alert; looking up a `.local` name does need it,
// and no exception for WebKit is given for that. If it asks, it asks about the process it holds responsible for this
// program, which the measurement says before it begins: from Terminal or over SSH, a command-line tool and its children
// are allowed without asking; from a shell of pi²'s agents it is pi²'s engine, which macOS traced back to the installed
// pi² for Screen Recording (docs/architecture.md, "Whose macOS permissions commands have"), so an alert could name the
// installed pi² and its answer stay with it.

import AppKit
import Foundation
import Network
import TranscriptKit
import WebKit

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
        if (isFour || isSix) && !isLocal(four: isFour ? four : nil, six: isSix ? six : nil) {
            print("\(address) is not this Mac's own (127/8, ::1), private (10/8, 172.16/12, 192.168/16), link-local (169.254/16, fe80::/10) or unique-local (fc00::/7): this measures the local network, and reaches nothing beyond it. Nothing was run.")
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

/// Whether an address is this Mac's own, private, link-local or unique-local: the only ones `--measure-lan` tries.
func isLocal(four: in_addr?, six: in6_addr?) -> Bool {
    if let four {
        let a = UInt32(bigEndian: four.s_addr)
        let first = a >> 24, second = (a >> 16) & 0xff
        return first == 127 || first == 10 || (first == 172 && (16...31).contains(second)) || (first == 192 && second == 168)
            || (first == 169 && second == 254)
    }
    if let six {
        let bytes = withUnsafeBytes(of: six) { Array($0) }
        let loopback = bytes.dropLast().allSatisfy { $0 == 0 } && bytes.last == 1
        return loopback || (bytes[0] == 0xfe && bytes[1] & 0xc0 == 0x80) || bytes[0] & 0xfe == 0xfc
    }
    return false
}

/// What `--measure-lan` takes and refuses, checked with the checks (it connects to nothing: only the addresses are read).
@MainActor
func measurementAddresses() async {
    await group("--measure-lan tries only this Mac's own, private, link-local and unique-local addresses") {
        func local(_ text: String) -> Bool {
            var four = in_addr(), six = in6_addr()
            if inet_pton(AF_INET, text, &four) == 1 { return isLocal(four: four, six: nil) }
            if inet_pton(AF_INET6, text, &six) == 1 { return isLocal(four: nil, six: six) }
            return false
        }
        for address in ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.1", "169.254.10.10", "::1", "fe80::1", "febf::1", "fc00::1", "fdff::1"] {
            check("\(address) is taken", local(address))
        }
        for address in ["8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.0.1", "100.64.0.1", "11.0.0.1", "::", "fec0::1", "2001:db8::1", "::ffff:192.168.1.1", "224.0.0.1"] {
            check("\(address) is refused", !local(address))
        }
    }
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
