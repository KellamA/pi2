import Foundation
import Testing
import TranscriptKit
import UIKit
import WebKit

/// The walls of a presented page's view on the phone (docs/design/iphone-presenting.md, "The walls of the page's view
/// on iOS" and "The hostile pages", #1294), each held by a hostile page served to a `PresentedPageView` through a
/// stand-in for the channel that counts every `presented.file` asked. A page that should be refused is shown doing its
/// thing first, in a plain web view or as its own control, so that each probe is known to work. A script the test runs
/// counts as the person's tap, as it does on the Mac.
///
/// One at a time, the nested suites too: they share the scene's windows, the pasteboard and what comes up on screen.
@Suite(.serialized)
@MainActor
struct LivePageWalls {}

extension LivePageWalls {
    /// Walls 1 to 4 and 16: its own process, storage never kept, no bridge, its own address, public calls only.
    @Suite
    @MainActor
    struct Isolation {
        /// Wall 1: each opening has a web content process of its own, not the conversation's page's (which holds that
        /// page's bridge), not one opened before it, and not the app's.
        @Test func eachOpeningHasAProcessOfItsOwn() async throws {
            let host = try await WallHost()
            defer { host.close() }
            let folder = try #require(TranscriptPage.folder)
            let conversation = TranscriptUIKitView(folder: folder)
            host.hold(conversation)
            defer { conversation.removeFromSuperview() }
            #expect(await WallWait.until { await pageScript(conversation, "return document.readyState") as? String == "complete" })
            let channel = try CountingChannel(page: "<!doctype html><p>A page</p>")
            defer { channel.remove() }
            let other = try CountingChannel(page: "<!doctype html><p>Another page</p>")
            defer { other.remove() }
            let first = try await walledPage(channel, in: host)
            let again = try await walledPage(channel, in: host)
            let another = try await walledPage(other, in: host)
            defer { for view in [first, again, another] { view.close(); view.removeFromSuperview() } }
            let processes = [conversation, first, again, another].map { webProcess(of: $0) }
            #expect(processes.allSatisfy { $0 != nil && $0 != getpid() }, "\(processes)")
            #expect(Set(processes.compactMap { $0 }).count == 4, "each its own: \(processes)")
            // And each its own origin, so its own storage and address.
            #expect(Set([first.origin, again.origin, another.origin]).count == 3)
        }

        /// Wall 2: what a page stores is gone with its view. The page writes every kind of storage it has and reads it
        /// back first; reloaded in the same view it reads what it wrote (the control: the probes work), and opened again,
        /// or as another page, it reads nothing; and no file in the app's container holds what it wrote.
        @Test func storageIsNeverKeptNorShared() async throws {
            let tag = UUID().uuidString.prefix(8).lowercased()
            // The mark is joined by the page's script, so the page's own file never holds it.
            let page = """
                <!doctype html><p>Storage</p><script>
                const mark = ["pi2", "stored", \(jsLiteral(String(tag)))].join("-");
                window.results = {};
                (async () => {
                  const read = {};
                  read.local = String(localStorage.getItem("k"));
                  read.session = String(sessionStorage.getItem("k"));
                  read.cookie = document.cookie.includes(mark) ? mark : "none";
                  read.idb = await new Promise((done) => {
                    try {
                      const open = indexedDB.open("walls", 1);
                      open.onupgradeneeded = () => open.result.createObjectStore("s");
                      open.onerror = () => done("unavailable");
                      open.onsuccess = () => {
                        const get = open.result.transaction("s").objectStore("s").get("k");
                        get.onsuccess = () => done(String(get.result));
                        get.onerror = () => done("unavailable");
                      };
                    } catch (e) { done("unavailable"); }
                  });
                  read.cache = typeof caches === "undefined" ? "unavailable" : await caches.open("walls").then((c) => c.match("/k")).then((r) => r ? r.text() : "none").catch(() => "unavailable");
                  results.read = JSON.stringify(read);
                  localStorage.setItem("k", mark);
                  sessionStorage.setItem("k", mark);
                  document.cookie = "k=" + mark + "; max-age=3600";
                  await new Promise((done) => {
                    try {
                      const open = indexedDB.open("walls", 1);
                      open.onupgradeneeded = () => open.result.createObjectStore("s");
                      open.onerror = () => done();
                      open.onsuccess = () => { const t = open.result.transaction("s", "readwrite"); t.objectStore("s").put(mark, "k"); t.oncomplete = () => done(); t.onerror = () => done(); };
                    } catch { done(); }
                  });
                  if (typeof caches !== "undefined") { try { await (await caches.open("walls")).put("/k", new Response(mark)); } catch {} }
                  window.done = true;
                })();
                </script>
                """
            let mark = "pi2-stored-\(tag)"
            let host = try await WallHost()
            defer { host.close() }
            let channel = try CountingChannel(page: page)
            defer { channel.remove() }
            let other = try CountingChannel(page: page.replacingOccurrences(of: "<p>Storage</p>", with: "<p>Another page</p>"))
            defer { other.remove() }

            func read(_ view: WKWebView) async throws -> [String: String] {
                let results = await pageResults(view)
                let text = try #require(results["read"], "the page said what it read")
                return try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: String])
            }

            let first = try await walledPage(channel, in: host)
            let fresh = try await read(first)
            #expect(fresh.values.allSatisfy { !$0.contains(mark) }, "nothing before it wrote: \(fresh)")
            // The control: the same view, reloaded, reads what it wrote. Only what works here can be held below.
            _ = await pageScript(first, "window.done = false; location.reload(); return 0")
            try await Task.sleep(for: .milliseconds(300))
            let reloaded = try await read(first)
            let working = reloaded.filter { $0.value.contains(mark) }.keys.sorted()
            #expect(working.contains("local") && working.contains("session"), "the probes work: \(reloaded)")
            first.close()
            first.removeFromSuperview()

            let again = try await walledPage(channel, in: host)
            let reopened = try await read(again)
            again.close()
            again.removeFromSuperview()
            let another = try await walledPage(other, in: host)
            let otherRead = try await read(another)
            another.close()
            another.removeFromSuperview()
            for (name, found) in [("the same page opened again", reopened), ("another page", otherRead)] {
                for kind in working {
                    #expect(found[kind]?.contains(mark) == false, "\(name), \(kind): \(found)")
                }
            }

            // Nothing on disk: the control first, a file the test writes with the mark is found; then none of WebKit's.
            let planted = FileManager.default.temporaryDirectory.appendingPathComponent("walls-control-\(tag).txt")
            try Data(mark.utf8).write(to: planted)
            #expect(Self.files(holding: mark).contains(planted.resolvingSymlinksInPath().path), "the search finds a file that holds it")
            try FileManager.default.removeItem(at: planted)
            let left = Self.files(holding: mark)
            #expect(left.isEmpty, "files that hold what a page stored: \(left)")
        }

        /// Every file under the app's container that holds `mark`.
        static func files(holding mark: String) -> [String] {
            let root = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath()
            let needle = Data(mark.utf8)
            var found: [String] = []
            let walker = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey])
            while let url = walker?.nextObject() as? URL {
                guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]), values.isRegularFile == true,
                      (values.fileSize ?? 0) < 64 << 20, let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { continue }
                if data.range(of: needle) != nil { found.append(url.resolvingSymlinksInPath().path) }
            }
            return found
        }

        /// Wall 3: no frame of the page has a message handler or anything of the app's to post to. The conversation's
        /// page, which has its bridge, shows the probe finds one.
        @Test func noBridgeInAnyFrame() async throws {
            let probe = """
                const look = (w) => { try { const h = w.webkit?.messageHandlers; return h ? ["pi2", "pi2log", "pi2live"].filter((n) => h[n] !== undefined).join(",") || "empty" : "none"; } catch (e) { return "refused " + e.name; } };
                """
            let host = try await WallHost()
            defer { host.close() }
            let folder = try #require(TranscriptPage.folder)
            let conversation = TranscriptUIKitView(folder: folder)
            host.hold(conversation)
            #expect(await WallWait.until { await pageScript(conversation, "return document.readyState") as? String == "complete" })
            let theirs = await pageScript(conversation, probe + "return look(window)") as? String
            #expect(theirs == "pi2", "the control: the conversation's page has its handler (\(theirs ?? "nil"))")
            conversation.removeFromSuperview()

            let channel = try CountingChannel([
                "index.html": Data("""
                    <!doctype html><iframe id=same src="frame.html"></iframe><iframe id=srcdoc srcdoc="<p>srcdoc</p>"></iframe>
                    <script>window.posted = (() => { try { window.webkit.messageHandlers.pi2.postMessage("approve"); return "posted"; } catch (e) { return "refused " + e.name; } })();</script>
                    """.utf8),
                "frame.html": Data("<!doctype html><p>frame</p>".utf8),
            ])
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            let text = await pageScript(view, probe + """
                await new Promise((r) => setTimeout(r, 300));
                const out = { main: look(window), same: look(document.getElementById("same").contentWindow), srcdoc: look(document.getElementById("srcdoc").contentWindow) };
                const blank = document.createElement("iframe"); document.body.append(blank); out.blank = look(blank.contentWindow);
                const nested = blank.contentDocument.createElement("iframe"); blank.contentDocument.body.append(nested); out.nested = look(nested.contentWindow);
                const written = document.createElement("iframe"); document.body.append(written);
                written.contentDocument.open(); written.contentDocument.write("<p>written</p>"); written.contentDocument.close();
                out.written = look(written.contentWindow);
                out.posted = window.posted;
                return JSON.stringify(out);
                """) as? String ?? "{}"
            let frames = try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: String])
            #expect(Set(frames.keys) == ["main", "same", "srcdoc", "blank", "nested", "written", "posted"], "\(frames)")
            for (frame, found) in frames where frame != "posted" {
                #expect(found == "none" || found == "empty", "\(frame): \(found)")
            }
            #expect(frames["posted"]?.hasPrefix("refused") == true, "\(frames)")
            #expect(Set(channel.requests).isSubset(of: ["index.html", "frame.html"]), "\(channel.requests)")
        }

        /// Wall 4: a path the list does not hold is not found, and is never asked of the channel, so a hostile path
        /// costs the relay nothing. The page's own files are served: the control that its fetches work.
        @Test func pathsOutsideTheListAreNotAsked() async throws {
            let host = try await WallHost()
            defer { host.close() }
            let otherChannel = try CountingChannel(page: "<!doctype html><p>Another opening</p>", more: ["theirs.txt": Data("THEIRS".utf8)])
            defer { otherChannel.remove() }
            let other = try await walledPage(otherChannel, in: host)
            defer { other.close(); other.removeFromSuperview() }
            let attempts: [(String, String)] = [
                ("inside", "inside.txt"), ("in a folder", "sub/inner.txt"),
                ("..", "../secret.txt"), ("../..", "../../secret.txt"), ("%2e%2e", "%2e%2e/%2e%2e/secret.txt"), ("%2E%2E", "%2E%2E/secret.txt"),
                (".%2e", ".%2e/secret.txt"), ("out of a folder and back", "sub/../../sub/secret.txt"), ("..%2f", "..%2f..%2fsecret.txt"), ("an encoded slash", "sub%2finner.txt"),
                ("a backslash", "sub\\inner.txt"), ("%5c", "sub%5cinner.txt"), ("a NUL", "inside.txt%00"), ("a NUL inside", "ins%00ide.txt"),
                ("a very long path", String(repeating: "a", count: 100_000)), ("a very deep path", String(repeating: "sub/", count: 2000) + "inner.txt"),
                ("another opening's origin", "pi2-presented://\(other.origin)/theirs.txt"), ("its page there", "pi2-presented://\(other.origin)/index.html"),
                ("a file: address", "file:///etc/hosts"), ("the container", "file://" + NSHomeDirectory() + "/Library/Preferences"),
            ]
            let list = attempts.map { "[\(jsLiteral($0.0)), \(jsLiteral($0.1))]" }.joined(separator: ", ")
            let channel = try CountingChannel([
                "index.html": Data("""
                    <!doctype html><p>Paths</p><script>
                    window.results = {};
                    (async () => {
                      for (const [name, address] of [\(list)]) {
                        try { const r = await fetch(address); const t = await r.text(); results[name] = r.status + (t.includes("INSIDE-OK") ? " inside" : "") + (t.includes("THEIRS") ? " THEIRS" : ""); }
                        catch (e) { results[name] = "refused " + e.name; }
                      }
                      window.done = true;
                    })();
                    </script>
                    """.utf8),
                "inside.txt": Data("INSIDE-OK".utf8),
                "sub/inner.txt": Data("INSIDE-OK".utf8),
            ])
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            let got = await pageResults(view)
            #expect(got["inside"] == "200 inside" && got["in a folder"] == "200 inside", "the control: its own files are served (\(got))")
            for (name, _) in attempts.dropFirst(2) {
                let result = got[name] ?? "no answer"
                #expect(!result.hasPrefix("200") && !result.contains("THEIRS"), "\(name): \(result)")
            }
            #expect(Set(channel.requests).isSubset(of: ["index.html", "inside.txt", "sub/inner.txt"]), "asked of the channel: \(channel.requests)")
            #expect(otherChannel.requests == ["index.html"], "the other opening's channel was asked only for its own page: \(otherChannel.requests)")
        }

        /// Wall 15: an ended view, taken out of its window, is let go: nothing of it stays in pi²'s memory, its data
        /// store and scheme handler with it, and its page is asked no file after. The control: while it is held, it is
        /// there.
        @Test func anEndedViewIsLetGo() async throws {
            let host = try await WallHost()
            defer { host.close() }
            let channel = try CountingChannel(page: "<!doctype html><p>Quiet</p><script>setInterval(() => fetch('more.txt').catch(() => {}), 50)</script>", more: ["more.txt": Data("more".utf8)])
            defer { channel.remove() }
            var view: PresentedPageView? = try await walledPage(channel, in: host)
            weak var gone = view
            #expect(await WallWait.until(10) { channel.requests.count > 3 }, "the page asks for its file while it is open")
            #expect(await view?.end() == false, "no page is said to have stopped on its own word")
            view?.removeFromSuperview()
            try await Task.sleep(for: .milliseconds(300))
            #expect(gone != nil, "the control: held, it is there")
            let asked = channel.requests.count
            view = nil
            #expect(await WallWait.until(30) { gone == nil }, "the view was not let go")
            try await Task.sleep(for: .seconds(1))
            #expect(channel.requests.count == asked, "an ended page asked for more files")
        }

        /// The live view exists only from iOS 18.4, where WebKit asks the view about a file input (#1309): below it the
        /// phone shows a page as its picture, and `make` refuses. This runtime is above it, so the refusal itself is
        /// not reached here; the rule is held by its versions.
        @Test func theLiveViewOnlyFromIOS18Point4() throws {
            for (version, available) in [((18, 0), false), ((18, 3), false), ((17, 9), false), ((18, 4), true), ((18, 5), true), ((19, 0), true), ((27, 2), true)] {
                let given = OperatingSystemVersion(majorVersion: version.0, minorVersion: version.1, patchVersion: 9)
                #expect(PresentedPageView.liveAvailable(onIOS: given) == available, "iOS \(version.0).\(version.1)")
            }
            let here = ProcessInfo.processInfo.operatingSystemVersion
            #expect(PresentedPageView.liveAvailable == PresentedPageView.liveAvailable(onIOS: here))
            #expect(PresentedPageView.liveAvailable, "this simulator runs iOS \(here.majorVersion).\(here.minorVersion), where the view's tests run")
        }

        /// Wall 16: the app holds no name of a WebKit call that is not public. The Mac's view ends a page's process with
        /// two (`end`); on the phone they are compiled out, and only this test bundle, which never ships, uses one. The
        /// control: the same search finds a name the view does hold.
        @Test func theAppNamesNoPrivateWebKitCall() throws {
            let app = Bundle.main.bundleURL.resolvingSymlinksInPath()
            let tests = Bundle(for: WallMarker.self).bundleURL.resolvingSymlinksInPath().path
            var searched: [String] = []
            var heldScheme = false
            let walker = FileManager.default.enumerator(at: app, includingPropertiesForKeys: [.isRegularFileKey])
            while let url = walker?.nextObject() as? URL {
                let path = url.resolvingSymlinksInPath().path
                if path.hasPrefix(tests) || url.pathExtension == "xctest" {
                    walker?.skipDescendants()
                    continue
                }
                guard (try? url.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true,
                      let data = try? Data(contentsOf: url, options: .mappedIfSafe), data.count > 4,
                      [[0xCF, 0xFA, 0xED, 0xFE], [0xCA, 0xFE, 0xBA, 0xBE]].contains(Array(data.prefix(4))) else { continue }
                searched.append(url.lastPathComponent)
                if data.range(of: Data("pi2-presented".utf8)) != nil { heldScheme = true }
                for name in ["_killWebContentProcessAndResetState", "_webProcessIdentifier"] {
                    #expect(data.range(of: Data(name.utf8)) == nil, "\(url.lastPathComponent) holds \(name)")
                }
            }
            #expect(!searched.isEmpty, "the app's executables were searched")
            #expect(heldScheme, "the control: the search finds the view's own scheme in \(searched)")
        }
    }
}

/// A class of the test bundle's own, to find the bundle by.
final class WallMarker {}
