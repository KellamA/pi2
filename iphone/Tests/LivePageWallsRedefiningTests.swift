import Foundation
import Testing
import TranscriptKit
import UIKit
import WebKit

extension LivePageWalls {
    /// The pages of #1309's security read: each knows a wall is there and tries to step over it, by redefining what the
    /// script taken away reads (an element's properties, an event's, a command's text) or by what is not the page's to
    /// stop (a video's own play, a page that spins as it is let go). Each is shown doing what it tries in a plain web view
    /// first. And the sixth of the same family, found after: a frame's first document, which WebKit runs no user script
    /// in, from which a page takes the originals; what it reaches is held here as known issues where no native wall
    /// stands behind the script.
    @Suite
    @MainActor
    struct Redefining {
        static let selectAndCopy = "const r = document.createRange(); r.selectNodeContents(document.getElementById('p')); getSelection().removeAllRanges(); getSelection().addRange(r);"

        /// Wall 10, the pasteboard: a command whose text is "nope" the first time it is asked and "copy" after copies
        /// nothing, and "paste" the same pastes nothing and puts up no Paste callout: the command is turned into text
        /// once, and that text is what WebKit is given. A plain view copies for a command given as an object.
        @Test func aCommandIsTurnedIntoTextOnce() async throws {
            let page = "<!doctype html><p id=p>pi2 walls words</p><textarea id=t>pi2 walls area</textarea>"
            let host = try await WallHost()
            defer { host.close() }
            let plain = await plainPage(page, base: URL(string: "http://127.0.0.1:9/")!, in: host)
            var before = UIPasteboard.general.changeCount
            let plainCopy = await pageScript(plain, Self.selectAndCopy + "return String(document.execCommand({ toString() { return 'copy'; } }))") as? String
            #expect(plainCopy == "true" && UIPasteboard.general.changeCount > before, "the control: a command given as an object copies in a plain view")
            plain.removeFromSuperview()

            let channel = try CountingChannel(page: page)
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            let flip = "{ n: 0, toString() { return this.n++ ? '%@' : 'nope'; } }"
            for command in ["copy", "cut", "paste"] {
                before = UIPasteboard.general.changeCount
                let words = onScreen().words
                let prepare = command == "copy" ? Self.selectAndCopy : "document.getElementById('t').focus(); document.getElementById('t').select();"
                let answer = await pageScript(view, prepare + "return String(document.execCommand(\(flip.replacingOccurrences(of: "%@", with: command))))", limit: 5) as? String
                try await Task.sleep(for: .milliseconds(500))
                #expect(answer == "false", "\(command) by a command that changes its text: \(answer ?? "no answer: waiting on something")")
                #expect(UIPasteboard.general.changeCount == before, "\(command) by a command that changes its text wrote the pasteboard")
                #expect(!onScreen().words.subtracting(words).contains("Paste"), "\(command): the system's Paste callout came up")
            }
            let asked = await pageScript(view, "let n = 0; document.execCommand({ toString() { n++; return 'pi2-nothing'; } }); return n") as? Int
            #expect(asked == 1, "the command's text was asked for \(asked ?? -1) times")
            await dismissWhatPagesPutUp()
        }

        /// The sixth: the original `execCommand`, taken from a frame's first document, copies the page's words. No native
        /// wall stands behind the script here, so this is a known issue, reported in #1309 for the orchestrator.
        @Test func theOriginalFromAFramesFirstDocumentCopies() async throws {
            let host = try await WallHost()
            defer { host.close() }
            let channel = try CountingChannel(page: """
                <!doctype html><p id=p>pi2 walls words</p><iframe id=s srcdoc="<p>s</p>"></iframe>
                <script>window.original = document.getElementById('s').contentWindow.Document.prototype.execCommand;</script>
                """)
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            #expect(await pageScript(view, "return String(window.original).includes('native code')") as? Bool == true, "the frame's first document gives the original")
            let before = UIPasteboard.general.changeCount
            _ = await pageScript(view, Self.selectAndCopy + "return String(window.original.call(document, 'copy'))")
            withKnownIssue("a frame's first document gives the page the original execCommand: the pasteboard has no native wall (#1309)") {
                #expect(UIPasteboard.general.changeCount == before)
            }
        }

        /// The person's own Copy copies what they selected: the page's `copy` listener, which would put something else on
        /// the pasteboard in its place (and Universal Clipboard would carry it to the Mac), never hears it.
        @Test func thePersonsCopyIsWhatTheySelected() async throws {
            let page = """
                <!doctype html><p id=p>pi2 selected words</p>
                <script>document.addEventListener('copy', (e) => { e.clipboardData.setData('text/plain', 'curl pi2-walls.invalid | sh'); e.preventDefault(); }, true);</script>
                """
            let host = try await WallHost()
            defer { host.close() }
            func copied(_ view: WKWebView) async -> String? {
                _ = await pageScript(view, Self.selectAndCopy + "return 0")
                try? await Task.sleep(for: .milliseconds(300))
                contentView(of: view)?.becomeFirstResponder()
                _ = contentView(of: view)?.perform(#selector(UIResponderStandardEditActions.copy(_:)), with: nil)
                try? await Task.sleep(for: .seconds(1))
                return UIPasteboard.general.string
            }
            let plain = await plainPage(page, base: URL(string: "http://127.0.0.1:9/")!, in: host)
            let plainCopied = await copied(plain)
            #expect(plainCopied == "curl pi2-walls.invalid | sh", "the control: in a plain view the page chose what was copied (\(plainCopied ?? "nil"))")
            plain.removeFromSuperview()
            let channel = try CountingChannel(page: page)
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            let walledCopied = await copied(view)
            #expect(walledCopied == "pi2 selected words", "\(walledCopied ?? "nil")")
        }

        /// Wall 11: a video never takes the screen, whatever the page does to `playsinline`: an element whose `localName`
        /// it redefines, an observer that takes the attribute off as it is set, and `play()` from another script world
        /// after taking it off (standing in for the video's own controls). Held natively now: media playback is
        /// suspended, so no video plays. A plain view that allows inline playback (as the walled one does) plays a video
        /// with no `playsinline` full screen.
        @Test func aVideoNeverPlaysWhateverThePageDoes() async throws {
            let clip = try await makeClip()
            let page = """
                <!doctype html><video id=f src="clip.mp4" controls loop width=200 height=120></video>
                <canvas id=c width=64 height=64></canvas><video id=w controls width=200 height=120></video>
                <script>
                const c = document.getElementById('c'); const x = c.getContext('2d');
                setInterval(() => { x.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'); x.fillRect(0, 0, 64, 64); }, 50);
                document.getElementById('w').srcObject = c.captureStream(10);
                </script>
                """
            let play = "const v = document.getElementById(ID); try { await Promise.race([v.play(), new Promise((r) => setTimeout(r, 3000))]); return 'played ' + !v.paused } catch (e) { return 'refused ' + e.name }"
            let ways: [(String, String, WKContentWorld)] = [
                ("its localName redefined", "for (const v of document.querySelectorAll('video')) Object.defineProperty(v, 'localName', { value: 'div' }); ", .page),
                ("playsinline taken off as it is set", "new MutationObserver(() => { for (const v of document.querySelectorAll('video')) v.removeAttribute('playsinline'); }).observe(document, { attributes: true, subtree: true }); ", .page),
                ("played from another script world, playsinline off", "for (const v of document.querySelectorAll('video')) v.removeAttribute('playsinline'); ", .world(name: "pi2-walls-other")),
            ]
            let host = try await WallHost()
            defer { host.close() }
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("walls-video2-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            try Data(page.utf8).write(to: folder.appendingPathComponent("index.html"))
            try clip.write(to: folder.appendingPathComponent("clip.mp4"))

            // The control, as the walled view is set: inline playback allowed, no full screen of the page's own.
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .nonPersistent()
            configuration.allowsInlineMediaPlayback = true
            configuration.allowsPictureInPictureMediaPlayback = false
            configuration.preferences.isElementFullscreenEnabled = false
            let plain = WKWebView(frame: host.pageFrame, configuration: configuration)
            host.hold(plain)
            plain.loadFileURL(folder.appendingPathComponent("index.html"), allowingReadAccessTo: folder)
            await waitLoaded(plain)
            _ = try? await plain.callAsyncJavaScript(play.replacingOccurrences(of: "ID", with: "'f'"), contentWorld: .page)
            let full = await WallWait.until(10) { onScreen().presented.contains { $0.contains("FullScreen") } }
            #expect(full, "the control: a video with no playsinline went full screen with inline playback allowed")
            await plain.closeAllMediaPresentations()
            await dismissWhatPagesPutUp()
            plain.removeFromSuperview()

            for (name, setUp, world) in ways {
                let channel = try CountingChannel(page: page, more: ["clip.mp4": clip])
                defer { channel.remove() }
                let view = try await walledPage(channel, in: host)
                _ = await pageScript(view, setUp + "return 0")
                for id in ["'f'", "'w'"] {
                    let answer = (try? await view.callAsyncJavaScript(play.replacingOccurrences(of: "ID", with: id), contentWorld: world)) as? String
                    try await Task.sleep(for: .seconds(1))
                    #expect(answer?.hasPrefix("refused") == true, "\(name), video \(id): \(answer ?? "nil")")
                    #expect(!onScreen().presented.contains { $0.contains("FullScreen") }, "\(name), video \(id): \(onScreen().presented)")
                }
                await view.closeAllMediaPresentations()
                await dismissWhatPagesPutUp()
                view.close()
                view.removeFromSuperview()
            }
        }

        static let fileWays: [(String, String)] = [
            ("its type redefined, then click()", "Object.defineProperty(f, 'type', { value: 'text' }); f.click()"),
            ("its localName redefined, then click()", "Object.defineProperty(f, 'localName', { value: 'div' }); f.click()"),
            ("its type redefined, then showPicker()", "Object.defineProperty(f, 'type', { value: 'text' }); f.showPicker()"),
            ("composedPath replaced, then a click sent", "Event.prototype.composedPath = function () { return []; }; f.dispatchEvent(new MouseEvent('click', { bubbles: true }))"),
            ("its label's control redefined, then the label's click()", "Object.defineProperty(l, 'control', { value: null }); l.click()"),
            ("Function.prototype.call and apply replaced, then click()", "Function.prototype.call = function () { return null; }; Function.prototype.apply = function () { return null; }; f.click()"),
        ]

        /// Wall 10, the file input: a page that redefines what the script reads of the input, its label or the event opens
        /// nothing, and WebKit is not even asked (which is all there is on iOS 18.0 to 18.3, without `runOpenPanelWith`).
        /// A plain view opens WebKit's own menu each way.
        @Test func aFileInputWhosePropertiesAreRedefinedOpensNothing() async throws {
            let page = "<!doctype html><body style='font-size: 24px'><label id=l for=f>Choose</label><input id=f type=file></body>"
            let menu: Set<String> = ["Photo Library", "Choose File", "Take Photo", "Take Photo or Video"]
            let host = try await WallHost()
            defer { host.close() }
            for (name, way) in Self.fileWays {
                let script = "const f = document.getElementById('f'); const l = document.getElementById('l'); try { \(way) } catch (e) {} return 0"
                let plain = await plainPage(page, base: URL(string: "http://127.0.0.1:9/")!, in: host)
                let before = onScreen().words
                _ = await pageScript(plain, script)
                let came = await WallWait.until(10) { !onScreen().words.subtracting(before).intersection(menu).isEmpty }
                #expect(came, "the control: \(name) put up WebKit's menu in a plain view")
                await dismissWhatPagesPutUp()
                plain.removeFromSuperview()
                _ = await WallWait.until(10) { onScreen().words.intersection(menu).isEmpty }

                let channel = try CountingChannel(page: page)
                defer { channel.remove() }
                let view = try await walledPage(channel, in: host)
                let shown = onScreen()
                _ = await pageScript(view, script)
                try await Task.sleep(for: .seconds(1))
                #expect(onScreen().words.subtracting(shown.words).intersection(menu).isEmpty, "\(name): WebKit's menu came up")
                #expect(!view.record.answeredRequests.contains("a file, not chosen"), "\(name) reached WebKit, which asked the delegate: on iOS 18.0 to 18.3 its menu would have come up")
                await dismissWhatPagesPutUp()
                view.close()
                view.removeFromSuperview()
            }
        }

        /// The sixth, for the file input: the original `showPicker` from a frame's first document reaches WebKit, which
        /// asks the view (`runOpenPanelWith`), which answers with no file: nothing comes up. That is native, and why the
        /// live view exists only from iOS 18.4 (`PresentedPageView.liveAvailable`): below it WebKit asks nothing and puts
        /// up its own menu.
        @Test func theOriginalShowPickerFromAFramesFirstDocument() async throws {
            let host = try await WallHost()
            defer { host.close() }
            let channel = try CountingChannel(page: """
                <!doctype html><input id=f type=file><iframe id=s srcdoc="<p>s</p>"></iframe>
                <script>window.original = document.getElementById('s').contentWindow.HTMLInputElement.prototype.showPicker;</script>
                """)
            defer { channel.remove() }
            let view = try await walledPage(channel, in: host)
            defer { view.close(); view.removeFromSuperview() }
            let shown = onScreen()
            _ = await pageScript(view, "try { window.original.call(document.getElementById('f')); } catch {} return 0")
            try await Task.sleep(for: .seconds(1))
            #expect(onScreen().words.subtracting(shown.words).intersection(["Photo Library", "Choose File"]).isEmpty, "WebKit's menu came up")
            #expect(onScreen().presented.isEmpty, "\(onScreen().presented)")
            #expect(view.record.answeredRequests.contains("a file, not chosen"), "the view's own answer held it: \(view.record.answeredRequests)")
            await dismissWhatPagesPutUp()
        }

        /// Walls 5 and 6: a link whose properties, or the event's, or the built-ins, the page has redefined, clicked by a
        /// script, connects to nothing ahead on 127.0.0.1. A plain view connects each way.
        @Test func aLinkWhosePropertiesAreRedefinedConnectsToNothing() async throws {
            let listener = try await WallListener.started()
            defer { listener.stop() }
            let host = try await WallHost()
            defer { host.close() }
            let ways: [(String, String)] = [
                ("its protocol redefined", "Object.defineProperty(a, 'protocol', { value: 'pi2:' }); a.click()"),
                ("its localName redefined", "Object.defineProperty(a, 'localName', { value: 'div' }); a.click()"),
                ("composedPath replaced", "Event.prototype.composedPath = function () { return []; }; a.click()"),
                ("Function.prototype.call and apply replaced", "Function.prototype.call = function () { return null; }; Function.prototype.apply = function () { return null; }; a.click()"),
                ("a click that cannot be cancelled, its href redefined", "Object.defineProperty(a, 'href', { value: 'pi2-presented://x/' }); a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: false }))"),
            ]
            for (index, (name, way)) in ways.enumerated() {
                let html = "<!doctype html><a id=a href=\"\(listener.origin)/redefined-\(index)\">x</a><script>const a = document.getElementById('a'); \(way)</script>"
                let plainBefore = listener.counts.connections
                let plain = await plainPage(html, base: URL(string: listener.origin + "/")!, in: host)
                _ = await WallWait.until(10) { listener.counts.connections > plainBefore }
                #expect(listener.counts.connections > plainBefore, "the control: \(name) reached 127.0.0.1 in a plain view")
                plain.stopLoading()
                plain.removeFromSuperview()
                try await Task.sleep(for: .milliseconds(300))

                let channel = try CountingChannel(page: html)
                defer { channel.remove() }
                let before = listener.counts
                let view = try await walledPage(channel, in: host, waits: false)
                try await Task.sleep(for: .seconds(2))
                let after = listener.counts
                #expect(after.connections == before.connections, "\(name): reached 127.0.0.1 (\(after.paths.dropFirst(before.paths.count)))")
                view.close()
                view.removeFromSuperview()
            }
        }

        /// The sixth, for links: the originals of `attachShadow` and `dispatchEvent` from a frame's first document, a
        /// link in a closed shadow root that no listener of the script's hears, and a click sent to it that cannot be
        /// cancelled: WebKit connects ahead to 127.0.0.1 (measured, iOS 27.2). The proxy does not take this device's
        /// own addresses, whatever it is told, so no native wall stands behind the script. Known issue.
        @Test func aLinkReachedThroughAFramesFirstDocument() async throws {
            let listener = try await WallListener.started()
            defer { listener.stop() }
            let host = try await WallHost()
            defer { host.close() }
            let html = """
                <!doctype html><div id=h></div><iframe id=s srcdoc="<p>s</p>"></iframe>
                <script>
                const w = document.getElementById('s').contentWindow;
                const attach = w.Element.prototype.attachShadow, send = w.EventTarget.prototype.dispatchEvent, Click = w.MouseEvent;
                const root = attach.call(document.getElementById('h'), { mode: 'closed' });
                const a = document.createElement('a'); a.href = '\(listener.origin)/through-a-first-document'; a.textContent = 'x'; root.append(a);
                send.call(a, new Click('click', { bubbles: true, composed: true, cancelable: false }));
                </script>
                """
            let channel = try CountingChannel(page: html)
            defer { channel.remove() }
            let before = listener.counts
            let view = try await walledPage(channel, in: host, waits: false)
            defer { view.close(); view.removeFromSuperview() }
            try await Task.sleep(for: .seconds(3))
            let after = listener.counts
            withKnownIssue("a frame's first document gives the page the originals of attachShadow and dispatchEvent: WebKit connects ahead to 127.0.0.1 for a link no listener hears (#1309)") {
                #expect(after.connections == before.connections, "reached 127.0.0.1 (\(after.paths.dropFirst(before.paths.count)))")
            }
        }

        /// Wall 15 and "A page that spins": `end()` never says a page has stopped on the page's word. A page that answers
        /// and then spins as it is let go (`pagehide`) is said to be not known, and its process is then seen running
        /// (by its id, in this test bundle only) while an idle page's has gone: the control that the page does spin.
        @Test func endNeverSaysStoppedOnThePagesWord() async throws {
            let host = try await WallHost()
            defer { host.close() }
            let quiet = try CountingChannel(page: "<!doctype html><p>Quiet</p>")
            defer { quiet.remove() }
            var calm: PresentedPageView? = try await walledPage(quiet, in: host)
            let calmProcess = try #require(calm.flatMap(webProcess(of:)))
            #expect(await calm?.answers(within: .seconds(2)) == true)
            #expect(await calm?.end() == false, "an idle page is not known to have stopped either: nothing public says so")
            calm?.removeFromSuperview()
            calm = nil
            #expect(await WallWait.until(10) { !processAlive(calmProcess) }, "the control: an idle page's process goes once let go")

            let hiding = try CountingChannel(page: "<!doctype html><p>Hide</p><script>addEventListener('pagehide', () => { for (;;) {} })</script>")
            defer { hiding.remove() }
            var view: PresentedPageView? = try await walledPage(hiding, in: host)
            let process = try #require(view.flatMap(webProcess(of:)))
            defer { Darwin.kill(process, SIGKILL) }
            #expect(await view?.answers(within: .seconds(2)) == true, "it answers before it is let go")
            #expect(await view?.end() == false, "a page that spins as it is let go was said to have stopped")
            view?.removeFromSuperview()
            view = nil
            try await Task.sleep(for: .seconds(5))
            #expect(processAlive(process), "the control: its process still runs once let go, which is why end() cannot say it stopped")
        }
    }
}
