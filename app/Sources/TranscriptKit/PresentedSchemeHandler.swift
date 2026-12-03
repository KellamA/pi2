
import Foundation
import WebKit

/// Serves `pi2-presented://<origin>/<path>` to one view, from the page's manifest alone: a path the manifest has, at
/// this view's origin, is fetched from its `PresentedFiles` and served with the policy; anything else is a 404, and
/// nothing is ever read from a folder by an address. Each view has its own handler, so another presentation's origin is
/// a 404 here too.
@MainActor
final class PresentedSchemeHandler: NSObject, WKURLSchemeHandler {
    let origin: String
    /// By the bytes of each path: Swift's `String` compares canonically, so `café.txt` would find `café.txt`. A path is
    /// served only if it is the manifest's own text, byte for byte.
    private let files: [[UInt8]: PresentedFile]
    private let source: any PresentedFiles
    /// Tasks WebKit has stopped: answering one after that raises an exception.
    private var stopped: Set<ObjectIdentifier> = []
    /// A path asked for that was not served, as asked.
    var onNotFound: (String) -> Void = { _ in }
    /// The Content-Security-Policy every response carries: the network-off one unless the view was made with the network.
    let policy: String
    /// Set when the view is closed: from then on every request is not found, and nothing more is asked of the files'
    /// source, whatever the page goes on doing (a page that spins or reloads itself may outlive its view).
    var isClosed = false

    init(page: PresentedPage, source: any PresentedFiles, origin: String, policy: String = PresentedPagePolicy.contentSecurityPolicy) {
        self.origin = origin
        self.policy = policy
        self.files = Dictionary(page.files.map { (Array($0.path.utf8), $0) }, uniquingKeysWith: { first, _ in first })
        self.source = source
    }

    /// Whether the manifest has a path.
    func has(_ path: String) -> Bool { files[Array(path.utf8)] != nil }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let id = ObjectIdentifier(task)
        stopped.remove(id)
        guard !isClosed else { return respond(task, url: task.request.url ?? URL(string: "\(PresentedPagePolicy.scheme)://\(origin)/")!, status: 404, type: "text/plain", body: Data()) }
        guard let url = task.request.url else { return notFound(task, "(no address)") }
        guard let path = PresentedPagePolicy.manifestPath(of: url, origin: origin), let file = files[Array(path.utf8)] else {
            return notFound(task, shown(url))
        }
        Task { @MainActor in
            let data = try? await source.bytes(of: file)
            guard !stopped.contains(id) else { return }
            guard !isClosed, let data, data.count == file.size else { return notFound(task, path) }
            respond(task, url: url, status: 200, type: file.mimeType, body: data)
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        stopped.insert(ObjectIdentifier(task))
    }

    private func notFound(_ task: any WKURLSchemeTask, _ what: String) {
        onNotFound(what)
        let url = task.request.url ?? URL(string: "\(PresentedPagePolicy.scheme)://\(origin)/")!
        respond(task, url: url, status: 404, type: "text/plain", body: Data("Not in the page's files.".utf8))
    }

    private func respond(_ task: any WKURLSchemeTask, url: URL, status: Int, type: String, body: Data) {
        var contentType = type
        if type.hasPrefix("text/") || type == "application/javascript" || type == "application/json" || type == "image/svg+xml" {
            contentType += "; charset=utf-8"
        }
        let headers = [
            "Content-Type": contentType,
            "Content-Length": String(body.count),
            "Content-Security-Policy": policy,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        ]
        guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else { return }
        task.didReceive(response)
        task.didReceive(body)
        task.didFinish()
    }

    /// An address as the findings name it: the path as asked for when it is at this origin, cut short when long.
    private func shown(_ url: URL) -> String {
        let own = url.host(percentEncoded: true)?.lowercased() == origin
        let text = own ? String(url.path(percentEncoded: true).dropFirst()) : url.absoluteString
        return text.count > 200 ? String(text.prefix(200)) + "…" : text
    }
}
