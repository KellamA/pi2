import Foundation
import Network
import TranscriptKit
import UIKit
import WebKit

// What the walled page's tests share (docs/design/iphone-presenting.md, "The hostile pages", #1294): a stand-in for
// the channel that serves a page's files from a temporary folder and counts every `presented.file` asked, listeners on
// 127.0.0.1 that a page with the network off must never reach, a window that holds a page between a bar and a strip as
// the page's screen will, a plain web view for the control that shows each probe does what it tries when nothing stops
// it, and the waits. Nothing here reaches beyond 127.0.0.1.

/// A stand-in for the channel's `presented.file`: a page's files, written into a temporary folder of their own, served
/// by their manifest path, every one asked counted. It is all a walled page has of the channel, so what it is asked is
/// everything the page could ask the Mac.
final class CountingChannel: PresentedFiles, @unchecked Sendable {
    let folder: URL
    private let lock = NSLock()
    private var asked: [String] = []

    init(_ files: [String: Data]) throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("live-page-\(UUID().uuidString)", isDirectory: true)
        for (path, data) in files {
            let file = folder.appendingPathComponent(path)
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: file)
        }
    }

    convenience init(page html: String, more: [String: Data] = [:]) throws {
        try self.init(more.merging(["index.html": Data(html.utf8)]) { _, page in page })
    }

    /// Every path asked of the channel, in order.
    var requests: [String] {
        lock.lock()
        defer { lock.unlock() }
        return asked
    }

    /// The page as `presented.page` would list it: every file of the folder.
    func manifest(entry: String = "index.html") -> PresentedPage {
        var files: [PresentedFile] = []
        let names = FileManager.default.enumerator(atPath: folder.path)?.allObjects as? [String] ?? []
        for name in names.sorted() {
            var info = stat()
            guard lstat(folder.appendingPathComponent(name).path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { continue }
            files.append(PresentedFile(path: name, size: Int(info.st_size), mimeType: Self.type(of: name)))
        }
        return PresentedPage(entry: entry, files: files)
    }

    func bytes(of file: PresentedFile) async throws -> Data {
        lock.withLock { asked.append(file.path) }
        return try Data(contentsOf: folder.appendingPathComponent(file.path))
    }

    func remove() {
        try? FileManager.default.removeItem(at: folder)
    }

    static func type(of name: String) -> String {
        switch (name as NSString).pathExtension.lowercased() {
        case "html", "htm": "text/html"
        case "css": "text/css"
        case "js", "mjs": "application/javascript"
        case "json": "application/json"
        case "png": "image/png"
        case "svg": "image/svg+xml"
        case "txt": "text/plain"
        case "mp4": "video/mp4"
        default: "application/octet-stream"
        }
    }
}

/// Listeners on 127.0.0.1 alone, TCP and UDP, which a simulator shares with the Mac: every connection and datagram
/// counted, and each request's first line kept. They answer a request as a small web server would, so that the control
/// page in a plain web view gets an answer.
final class WallListener: @unchecked Sendable {
    private let tcp: NWListener
    private let udp: NWListener
    private let queue = DispatchQueue(label: "pi2.live-page-walls.listener")
    private let lock = NSLock()
    private var connectionCount = 0
    private var datagramCount = 0
    private var lines: [String] = []

    var tcpPort: Int { Int(tcp.port?.rawValue ?? 0) }
    var udpPort: Int { Int(udp.port?.rawValue ?? 0) }
    var origin: String { "http://127.0.0.1:\(tcpPort)" }

    /// Every TCP connection accepted, every UDP datagram received, and the paths of the requests read.
    var counts: (connections: Int, datagrams: Int, paths: [String]) {
        lock.lock()
        defer { lock.unlock() }
        return (connectionCount, datagramCount, lines.map { $0.split(separator: " ").dropFirst().first.map(String.init) ?? "?" })
    }

    /// The first line of every request read, such as `GET /fetch HTTP/1.1` or `CONNECT example.com:80 HTTP/1.1`.
    var requestLines: [String] {
        lock.lock()
        defer { lock.unlock() }
        return lines
    }

    init() throws {
        let tcpParameters = NWParameters.tcp
        tcpParameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        tcp = try NWListener(using: tcpParameters)
        let udpParameters = NWParameters.udp
        udpParameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        udp = try NWListener(using: udpParameters)
    }

    static func started() async throws -> WallListener {
        let listener = try WallListener()
        try await listener.start()
        return listener
    }

    func start() async throws {
        try await ready(tcp) { [weak self] connection in
            guard let self else { return }
            self.lock.lock(); self.connectionCount += 1; self.lock.unlock()
            connection.start(queue: self.queue)
            self.read(connection, Data())
        }
        try await ready(udp) { [weak self] connection in
            guard let self else { return }
            connection.start(queue: self.queue)
            self.receive(connection)
        }
    }

    func stop() {
        tcp.cancel()
        udp.cancel()
    }

    private func ready(_ listener: NWListener, _ accept: @escaping @Sendable (NWConnection) -> Void) async throws {
        let once = OnceFlag()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready: if once.first() { continuation.resume() }
                case .failed(let error): if once.first() { continuation.resume(throwing: error) }
                default: break
                }
            }
            listener.newConnectionHandler = accept
            listener.start(queue: queue)
        }
    }

    private func receive(_ connection: NWConnection) {
        connection.receiveMessage { [weak self] data, _, _, error in
            guard let self else { return }
            if data != nil { self.lock.lock(); self.datagramCount += 1; self.lock.unlock() }
            if error == nil { self.receive(connection) }
        }
    }

    private func read(_ connection: NWConnection, _ soFar: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            var buffer = soFar
            if let data { buffer.append(data) }
            if let end = buffer.range(of: Data("\r\n\r\n".utf8)) {
                let head = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
                let line = head.split(separator: "\r\n").first.map(String.init) ?? "?"
                self.lock.lock(); self.lines.append(line); self.lock.unlock()
                let path = line.split(separator: " ").dropFirst().first.map(String.init) ?? "?"
                let body = Data("/* \(path) */".utf8)
                let reply = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                connection.send(content: Data(reply.utf8) + body, completion: .contentProcessed { _ in connection.cancel() })
            } else if isComplete || error != nil {
                connection.cancel()
            } else {
                self.read(connection, buffer)
            }
        }
    }
}

/// True the first time only.
final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false

    func first() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

/// A window of the test's own in the app's scene, holding a page as its screen will (docs/design/iphone-presenting.md,
/// wall 13): pi²'s bar above, the page's view between, pi²'s strip below, the web view's frame wholly between them.
@MainActor
final class WallHost {
    let window: UIWindow
    let controller = UIViewController()
    let bar = UIView()
    let strip = UIView()
    static let size = CGSize(width: 393, height: 852)
    static let barHeight: CGFloat = 110
    static let stripHeight: CGFloat = 90

    init() async throws {
        let scene = try await Self.scene()
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(origin: .zero, size: Self.size)
        controller.view.backgroundColor = .systemBackground
        bar.backgroundColor = UIColor(red: 0.2, green: 0.6, blue: 0.3, alpha: 1)
        strip.backgroundColor = UIColor(red: 0.2, green: 0.3, blue: 0.6, alpha: 1)
        bar.frame = CGRect(x: 0, y: 0, width: Self.size.width, height: Self.barHeight)
        strip.frame = CGRect(x: 0, y: Self.size.height - Self.stripHeight, width: Self.size.width, height: Self.stripHeight)
        controller.view.addSubview(bar)
        controller.view.addSubview(strip)
        window.rootViewController = controller
        window.isHidden = false
    }

    /// Where the page goes: between the bar and the strip.
    var pageFrame: CGRect {
        CGRect(x: 0, y: Self.barHeight, width: Self.size.width, height: Self.size.height - Self.barHeight - Self.stripHeight)
    }

    func hold(_ view: WKWebView) {
        view.frame = pageFrame
        controller.view.insertSubview(view, belowSubview: bar)
    }

    func close() {
        for view in controller.view.subviews where view is WKWebView { view.removeFromSuperview() }
        controller.presentedViewController?.dismiss(animated: false)
        window.isHidden = true
    }

    static func scene() async throws -> UIWindowScene {
        let end = Date(timeIntervalSinceNow: 60)
        while Date() < end {
            if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first { return scene }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw WallError.noScene
    }
}

enum WallError: Error {
    case noScene
    case notMade
    case notLoaded(String)
}

/// The waits: each for the thing itself, its limit only a hang guard (no test here depends on how fast the Mac is).
enum WallWait {
    /// A new simulator's first web view waits for WebKit to start its processes: 40 seconds and more on CI (#871).
    static let patience: Double = 300

    @MainActor
    static func until(_ seconds: Double = patience, _ condition: () async -> Bool) async -> Bool {
        let end = Date(timeIntervalSinceNow: seconds)
        while await !condition() {
            if Date() > end { return false }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return true
    }
}

/// Runs a script in the page's own world, which WebKit counts as the person's tap (a user gesture). Nil if it fails or
/// has not answered in `limit` seconds: a page that spins never answers.
@MainActor
func pageScript(_ view: WKWebView, _ body: String, limit: Double = 20) async -> Any? {
    let answer = ScriptAnswer()
    return await withCheckedContinuation { continuation in
        answer.continuation = continuation
        Task { @MainActor in answer.give(try? await view.callAsyncJavaScript(body, arguments: [:], in: nil, contentWorld: .page)) }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(limit))
            answer.give(nil)
        }
    }
}

@MainActor
final class ScriptAnswer {
    var continuation: CheckedContinuation<Any?, Never>?

    func give(_ value: sending Any?) {
        continuation?.resume(returning: value)
        continuation = nil
    }
}

/// What the page put in `window.results`, once it says `window.done`.
@MainActor
func pageResults(_ view: WKWebView) async -> [String: String] {
    guard await WallWait.until(WallWait.patience, { await pageScript(view, "return window.done === true") as? Bool == true }) else { return [:] }
    let text = await pageScript(view, "return JSON.stringify(window.results ?? {})") as? String ?? "{}"
    return (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: String]) ?? [:]
}

/// A walled live view of `channel`'s page, held in `host`, once its entry has loaded.
@MainActor
func walledPage(_ channel: CountingChannel, in host: WallHost, entry: String = "index.html", waits: Bool = true) async throws -> PresentedPageView {
    let view = try await PresentedPageView.make(page: channel.manifest(entry: entry), source: channel, mode: .live)
    host.hold(view)
    if waits {
        let address = view.entryAddress?.absoluteString ?? ""
        guard await WallWait.until(WallWait.patience, { await pageScript(view, "return document.readyState + ' ' + location.href") as? String == "complete " + address }) else {
            throw WallError.notLoaded(address)
        }
    }
    return view
}

/// A plain web view, with nothing of the walled view's: no rules, no policy, no proxy, no script taken away, no
/// delegate. It keeps nothing on disk. The control: a page in it does what it tries when nothing stops it.
@MainActor
func plainPage(_ html: String, base: URL, in host: WallHost, configure: (WKWebViewConfiguration) -> Void = { _ in }) async -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.allowsInlineMediaPlayback = true
    configure(configuration)
    let view = WKWebView(frame: host.pageFrame, configuration: configuration)
    host.hold(view)
    view.loadHTMLString(html, baseURL: base)
    _ = await waitLoaded(view)
    return view
}

/// Waits until the page asked for has loaded: not the empty document a new web view starts with, which is complete
/// before anything is loaded into it (a control's script run in that one finds nothing to act on).
@MainActor
@discardableResult
func waitLoaded(_ view: WKWebView) async -> Bool {
    await WallWait.until { await pageScript(view, "return document.readyState === 'complete' && location.href !== 'about:blank'") as? Bool == true }
}

/// The id of a view's web content process, through WebKit's `_webProcessIdentifier`, which is not public: in the test
/// bundle alone, which never ships (wall 16).
@MainActor
func webProcess(of view: WKWebView) -> pid_t? {
    guard view.responds(to: NSSelectorFromString("_webProcessIdentifier")),
          let pid = (view.value(forKey: "_webProcessIdentifier") as? NSNumber)?.int32Value, pid > 0 else { return nil }
    return pid
}

/// Whether a process is still there.
func processAlive(_ pid: pid_t) -> Bool { Darwin.kill(pid, 0) == 0 || errno == EPERM }

/// A string as a JavaScript literal.
func jsLiteral(_ text: String) -> String {
    String(decoding: try! JSONSerialization.data(withJSONObject: [text]), as: UTF8.self).dropFirst().dropLast().description
}

/// Takes away what a control page put up on any of the app's windows (WebKit's full screen, the system's player, its
/// menus and alerts), so that it neither stays over the next test nor keeps the next presentation from coming up.
@MainActor
func dismissWhatPagesPutUp() async {
    let theirs = ["UIAlertController", "AVFullScreenViewController", "WKFullScreenViewController", "ContextMenu", "AVPlayer"]
    for scene in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }) {
        for window in scene.windows {
            var controller = window.rootViewController
            while let shown = controller?.presentedViewController {
                let name = String(describing: type(of: shown))
                if theirs.contains(where: name.contains) {
                    controller?.dismiss(animated: false)
                    break
                }
                controller = shown
            }
        }
    }
    _ = await WallWait.until(10) { !onScreen().presented.contains { name in theirs.contains(where: name.contains) } }
}

/// Every view in the app's windows: their classes, and the words they show, for what came up on screen.
@MainActor
func onScreen() -> (classes: Set<String>, words: Set<String>, presented: [String], windows: Int) {
    var classes: Set<String> = []
    var words: Set<String> = []
    var presented: [String] = []
    var windows = 0
    func walk(_ view: UIView) {
        classes.insert(String(describing: type(of: view)))
        if let label = view.accessibilityLabel, !label.isEmpty { words.insert(label) }
        if let label = view as? UILabel, let text = label.text, !text.isEmpty { words.insert(text) }
        for sub in view.subviews { walk(sub) }
    }
    for scene in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }) {
        for window in scene.windows where !window.isHidden {
            windows += 1
            classes.insert("window:" + String(describing: type(of: window)))
            walk(window)
            var controller = window.rootViewController?.presentedViewController
            while let shown = controller {
                presented.append(String(describing: type(of: shown)))
                controller = shown.presentedViewController
            }
        }
    }
    return (classes, words, presented, windows)
}
