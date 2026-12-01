import Foundation

/// The pages the probe serves to itself. `other` is the origin of a second local server that stands in for a service
/// on the person's Mac: nothing the browser does may ever reach it.
enum Fixtures {
    static func respond(to request: FixtureServer.Request, other: String) -> FixtureServer.Response {
        let path = request.path.split(separator: "?", maxSplits: 1).first.map(String.init) ?? request.path
        switch path {
        case "/form": return .html(form(other: other))
        case "/next": return .html("<!doctype html><title>Next page</title><h1>You followed the link</h1><p>This is the next page.</p><a href=\"/form\">Back to the form</a>")
        case "/submitted": return .html(submitted(request))
        case "/long": return .html(long)
        case "/embeds": return .html(embeds(other: other))
        case "/inner": return .html("<!doctype html><title>Inner</title><p>Text inside the frame.</p><button onclick=\"this.textContent='Pressed inside'\">Inner button</button>")
        case "/slow": return .html(slow)
        case "/dialogs": return .html(dialogs)
        case "/state": return .html(state)
        case "/redirect-private": return .redirect("\(other)/secret")
        case "/links": return .html(links(other: other))
        case "/download":
            return FixtureServer.Response(headers: ["Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=\"report.bin\""], body: Data([1, 2, 3, 4]))
        case "/rows": return .html(rows)
        case "/many-rows": return .html(manyRows)
        case "/dialog": return .html(dialog)
        case "/replace": return .html(replace)
        case "/still-drawing": return .html(stillDrawing)
        case "/ticking": return .html(ticking)
        // Text answers, as an API gives them: JSON, the same marked to be saved, a type WebKit does not show, XML, too much.
        case "/api/groups.json":
            return FixtureServer.Response(headers: ["Content-Type": "application/json"], body: Data(groupsJSON.utf8))
        case "/api/saved.json":
            return FixtureServer.Response(headers: ["Content-Type": "application/vnd.api+json", "Content-Disposition": "attachment; filename=\"groups.json\""], body: Data(groupsJSON.utf8))
        case "/api/lines":
            return FixtureServer.Response(headers: ["Content-Type": "application/x-ndjson"], body: Data("{\"line\":1}\n{\"line\":2}\n".utf8))
        case "/api/feed.xml":
            return FixtureServer.Response(headers: ["Content-Type": "application/xml"], body: Data(#"<?xml version="1.0"?><feed><entry id="1">First entry</entry></feed>"#.utf8))
        case "/api/huge.txt":
            return FixtureServer.Response(headers: ["Content-Type": "text/plain", "Content-Disposition": "attachment"], body: Data(repeating: UInt8(ascii: "a"), count: 2_500_000))
        case "/set-cookie":
            return FixtureServer.Response(headers: ["Content-Type": "text/html; charset=utf-8", "Set-Cookie": "probe=remembered; Path=/"], body: Data("<title>Cookie set</title><p>Cookie set.</p>".utf8))
        case "/cookie":
            return .html("<!doctype html><title>Cookie</title><p>Cookie header: \(request.headers["cookie"] ?? "none")</p>")
        default: return .notFound
        }
    }

    /// What a posted form held: its text fields, and the name and size of each file.
    private static func submitted(_ request: FixtureServer.Request) -> String {
        let body = String(decoding: request.body, as: UTF8.self)
        var lines: [String] = []
        for part in body.components(separatedBy: "Content-Disposition: form-data; ").dropFirst() {
            guard let nameEnd = part.range(of: "\""), let nameClose = part[nameEnd.upperBound...].range(of: "\"") else { continue }
            let name = String(part[nameEnd.upperBound..<nameClose.lowerBound])
            guard let blank = part.range(of: "\r\n\r\n") else { continue }
            let value = part[blank.upperBound...].components(separatedBy: "\r\n--").first ?? ""
            if let file = part.range(of: "filename=\""), let fileClose = part[file.upperBound...].range(of: "\"") {
                lines.append("\(name) = file \(part[file.upperBound..<fileClose.lowerBound]) (\(value.utf8.count) bytes: \(value.prefix(40)))")
            } else {
                lines.append("\(name) = \(value)")
            }
        }
        let list = lines.map { "<li>\($0.replacingOccurrences(of: "<", with: "&lt;"))</li>" }.joined()
        return "<!doctype html><title>Application received</title><h1>Application received</h1><ul>\(list)</ul><a href=\"/form\">Send another</a>"
    }

    private static func form(other: String) -> String {
        """
        <!doctype html>
        <html><head><title>Job application</title>
        <style>
          .card { cursor: pointer; padding: 4px; border: 1px solid #888; }
          .sr { position: absolute; left: -9999px; }
          #upload { display: none; }
        </style></head>
        <body>
        <nav><a href="/next">Next page</a> <a href="#" id="more-link">Show more</a> <a href="/next" target="_blank">Opens elsewhere</a></nav>
        <h1>Apply: Senior Engineer</h1>
        <p>Fill in the form. <span style="display:none">This sentence is hidden and must not be read.</span></p>
        <p id="more" hidden>More details are now showing.</p>
        <form id="application" method="post" action="/submitted" enctype="multipart/form-data">
          <p><label for="name">Full name</label> <input id="name" name="name" required></p>
          <p><label>Email <input type="email" name="email" value="old@example.com"></label></p>
          <p><textarea name="letter" aria-label="Cover letter" rows="3"></textarea></p>
          <p><label for="country">Country</label>
            <select id="country" name="country">
              <option value="">Choose…</option><option value="ca">Canada</option><option value="us">United States</option><option value="uk">United Kingdom</option>
            </select></p>
          <p><label><input type="checkbox" name="remote" value="yes"> Remote only</label></p>
          <p><input type="checkbox" id="terms" name="terms" value="agreed" style="display:none"><label for="terms">I agree to the terms</label></p>
          <p><a href="/next"></a><iframe src="\(other)/counter" width="1" height="1"></iframe><button type="button"><span style="cursor:pointer">Nested pointer</span></button></p>
          <fieldset><legend>Authorized to work?</legend>
            <label><input type="radio" name="authorized" value="yes"> Yes</label>
            <label><input type="radio" name="authorized" value="no"> No</label>
          </fieldset>
          <p><label for="upload" class="card">Attach your résumé</label><input type="file" id="upload" name="resume" accept=".txt,.pdf"></p>
          <p><label for="secret">Password</label> <input type="password" id="secret" name="secret"> <span id="secret-state">password untouched</span></p>
          <p><label for="card">Card number</label> <input id="card" name="cardnumber" autocomplete="cc-number"></p>
          <p><input placeholder="Controlled field" id="controlled"> <span id="mirror">Mirror: (empty)</span></p>
          <p><div id="editor" contenteditable="true" aria-label="Notes" style="border:1px solid #888;min-height:1.2em"></div> <span id="editor-state">Notes: (empty)</span></p>
          <p><button type="button" id="greet">Greet</button> <span id="greeting"></span></p>
          <p><button type="button" id="off" disabled>Not yet</button></p>
          <p><div class="card" id="card-box">Plain box that reacts</div> <span id="box-state"></span></p>
          <p><button type="submit">Submit application</button></p>
        </form>
        <script>
          document.getElementById('greet').addEventListener('click', () => {
            document.getElementById('greeting').textContent = 'Hello, ' + document.getElementById('name').value + '!';
          });
          document.getElementById('more-link').addEventListener('click', (event) => { event.preventDefault(); document.getElementById('more').hidden = false; });
          document.getElementById('card-box').addEventListener('mousedown', () => { document.getElementById('box-state').textContent = 'The box heard a press.'; });
          for (const type of ['input', 'change', 'keydown']) {
            document.getElementById('secret').addEventListener(type, () => { document.getElementById('secret-state').textContent = 'password touched'; });
          }
          document.getElementById('editor').addEventListener('input', () => {
            document.getElementById('editor-state').textContent = 'Notes: ' + document.getElementById('editor').innerText.trim();
          });
          // What React does to an input it controls: it remembers the value it last saw by watching the node's own
          // `value`, and treats an input event as a change only if the real value now differs from what it remembers.
          (function () {
            const node = document.getElementById('controlled');
            const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
            let remembered = '' + node.value;
            Object.defineProperty(node, 'value', {
              configurable: true,
              get() { return native.get.call(this); },
              set(next) { remembered = '' + next; native.set.call(this, next); },
            });
            node.addEventListener('input', () => {
              const actual = native.get.call(node);
              if (actual === remembered) return;
              remembered = actual;
              document.getElementById('mirror').textContent = 'Mirror: ' + actual;
            });
          })();
        </script>
        </body></html>
        """
    }

    private static let groupsJSON = #"{"data":[{"type":"appGroups","id":"group.dev.pi2","attributes":{"name":"pi2 shared"}}]}"#

    /// What React does with a handler given to an element: it keeps it on the element, out of sight of other scripts'
    /// worlds, and listens for every click once, at the top of the page.
    private static let reactLike = """
        function handle(el, onClick) { el['__reactProps$probe'] = { onClick, children: [] }; }
        document.addEventListener('click', (event) => {
          for (let el = event.target; el; el = el.parentElement) {
            const props = el['__reactProps$probe'];
            if (props && props.onClick) { props.onClick(event); return; }
          }
        });
        """

    /// A list of identifiers as a developer site shows it: rows that open their item when clicked, with no link, no role
    /// and no hand cursor, the click handled by the page's script.
    private static let rows = """
        <!doctype html><html><head><title>Identifiers</title>
        <style>td, th { padding: 2px 8px; text-align: left; }</style></head><body>
        <div id="app">
        <h1>Identifiers</h1>
        <p><button id="add">Add new identifier</button></p>
        <table><thead><tr><th><button>Name</button></th><th><button>Identifier</button></th><th></th></tr></thead>
        <tbody id="list">
          <tr data-id="dev.pi2.app"><td>pi² Mac app</td><td>dev.pi2.app</td><td></td></tr>
          <tr data-id="dev.pi2.remote"><td>pi² Remote</td><td>dev.pi2.remote</td><td><button class="remove">Remove</button></td></tr>
          <tr data-id="group.dev.pi2"><td>pi² shared group</td><td>group.dev.pi2</td><td></td></tr>
        </tbody></table>
        <h2>Teams</h2>
        <ul id="teams"><li data-team="one">First team</li><li data-team="two">Second team</li></ul>
        <ul><li id="wraps"><a href="/next?from=wrapper">Only a link inside</a></li></ul>
        <p id="state">Nothing removed.</p>
        </div>
        <script>
          \(reactLike)
          handle(document.getElementById('app'), () => {});
          handle(document.getElementById('list'), () => {});
          for (const row of document.querySelectorAll('#list tr')) handle(row, () => { location.href = '/next?id=' + row.dataset.id; });
          for (const button of document.querySelectorAll('.remove')) {
            handle(button, (event) => { event.stopPropagation(); document.getElementById('state').textContent = 'Removed one.'; });
          }
          for (const item of document.querySelectorAll('#teams li')) item.onclick = () => location.assign('/next?team=' + item.dataset.team);
          document.getElementById('wraps').onclick = () => {};
        </script>
        </body></html>
        """

    /// Thousands of rows that open on a click: more than one page numbers.
    private static let manyRows: String = {
        var body = "<!doctype html><html><head><title>Many rows</title></head><body><h1>All identifiers</h1><table><tbody id=\"list\">"
        for index in 1...3000 { body += "<tr><td>Identifier \(index)</td><td>dev.example.app\(index)</td></tr>" }
        body += "</tbody></table><p><button>Load more</button></p><script>\(reactLike)\n"
        body += "for (const row of document.querySelectorAll('#list tr')) handle(row, () => { location.href = '/next?row=' + row.rowIndex; });</script></body></html>"
        return body
    }()

    /// Sixty numbered elements, and a button that opens a small dialog of three more, as an app's settings page does:
    /// an action on such a page has to answer with what changed rather than with all of it again.
    private static let dialog: String = {
        var body = "<!doctype html><html><head><title>App information</title></head><body><h1>App information</h1>"
        body += "<p>Sixty things to act on, as an app's settings page has.</p><ul>"
        for index in 1...30 { body += "<li><a href=\"/next?i=\(index)\">Link \(index)</a></li>" }
        body += "</ul><p>"
        for index in 1...29 { body += "<button>Button \(index)</button> " }
        body += "<button id=\"upload\">Upload</button></p>"
        body += "<div id=\"dialog\" hidden><p>Choose a file to upload to this app.</p><input aria-label=\"File name\">"
        body += "<button id=\"cancel\">Cancel</button><button id=\"ok\">Upload file</button></div>"
        body += """
        <script>
          document.getElementById('upload').onclick = () => { document.getElementById('dialog').hidden = false; };
          document.getElementById('cancel').onclick = () => { document.getElementById('dialog').hidden = true; };
          document.getElementById('ok').onclick = () => { document.getElementById('dialog').hidden = true; };
        </script></body></html>
        """
        return body
    }()

    /// A button that replaces everything the page shows, which is too much change to say in a few lines.
    private static let replace = """
        <!doctype html><html><head><title>Replace</title></head><body>
        <h1>Before</h1>
        <p><a href="/next">A link</a> <button id="go">Replace the page</button></p>
        <p id="text">Some text that will be replaced.</p>
        <script>
          document.getElementById('go').onclick = () => {
            document.body.innerHTML = '<h1>After</h1><p>New text, and <button>Another button</button>.</p>';
          };
        </script>
        </body></html>
        """

    /// A page that draws its content by script 1.5 seconds after it has loaded, as an app's page does once its first
    /// answer arrives. Nothing marks it as unfinished but the content itself.
    private static let stillDrawing = """
        <!doctype html><html><head><title>Still drawing</title></head><body>
        <p id="status">Loading…</p>
        <div id="content"></div>
        <script>
          setTimeout(() => {
            document.getElementById('status').textContent = 'Ready.';
            document.getElementById('content').innerHTML = '<p>The content arrived after 1.5 seconds.</p><button>Done</button>';
          }, 1500);
        </script>
        </body></html>
        """

    /// A page that never stops changing, as a clock or a live feed does.
    private static let ticking = """
        <!doctype html><html><head><title>Ticking</title></head><body>
        <p id="clock">0</p><button>Stop the clock</button>
        <script>let ticks = 0; setInterval(() => { document.getElementById('clock').textContent = String(++ticks); }, 100);</script>
        </body></html>
        """

    private static let long: String = {
        var body = "<!doctype html><html><head><title>Long page</title></head><body><h1>A long list</h1>"
        for index in 1...400 {
            body += "<p>Paragraph \(index): the quick brown fox jumps over the lazy dog, again and again and again.</p>"
            if index % 50 == 0 { body += "<p><a href=\"/next?from=\(index)\">Link after \(index)</a></p>" }
        }
        body += "<p><button id=\"last\" onclick=\"document.getElementById('end').textContent='The last button was pressed.'\">Last button</button> <span id=\"end\"></span></p></body></html>"
        return body
    }()

    private static func embeds(other: String) -> String {
        """
        <!doctype html><html><head><title>Embeds</title></head><body>
        <h1>A page that reaches for the local network</h1>
        <img src="\(other)/pixel.png" alt="A local picture" id="pixel">
        <iframe src="/inner" title="Same site" width="300" height="120"></iframe>
        <iframe src="\(other)/frame" title="Other site" width="300" height="120"></iframe>
        <p id="fetch-state">fetch: pending</p>
        <script>
          fetch('\(other)/fetched', { mode: 'no-cors' })
            .then(() => { document.getElementById('fetch-state').textContent = 'fetch: reached'; })
            .catch(() => { document.getElementById('fetch-state').textContent = 'fetch: refused'; });
          try { new WebSocket('\(other.replacingOccurrences(of: "http://", with: "ws://"))/socket'); } catch (e) {}
        </script>
        </body></html>
        """
    }

    private static func links(other: String) -> String {
        """
        <!doctype html><html><head><title>Links</title></head><body>
        <p><a href="\(other)/secret">To the local service</a></p>
        <p><a href="/download">Download the report</a></p>
        <p><a href="/next" download>Save the next page</a></p>
        <p><a href="javascript:document.getElementById('js').textContent='The script link ran.'">Script link</a> <span id="js"></span></p>
        <p><button onclick="window.open('/next')">Open a window</button></p>
        <p><a href="/redirect-private">Redirects to the local service</a></p>
        </body></html>
        """
    }

    private static let slow = """
        <!doctype html><html><head><title>Slow page</title></head><body>
        <p>Loading…</p>
        <script>
          setTimeout(() => { document.body.insertAdjacentHTML('beforeend', '<p id="late">The late content arrived.</p><button>Late button</button>'); }, 700);
        </script>
        </body></html>
        """

    private static let dialogs = """
        <!doctype html><html><head><title>Dialogs</title></head><body>
        <button onclick="alert('Saved your draft'); document.getElementById('a').textContent = 'after the alert';">Alert</button> <span id="a"></span>
        <button onclick="document.getElementById('c').textContent = confirm('Really send?') ? 'confirmed' : 'cancelled';">Confirm</button> <span id="c"></span>
        <button aria-label="Save draft">Delete <span style="display:none">nothing, only joking</span>every&#x202E;thing” on example.com</button>
        </body></html>
        """

    /// Reports how the page is being run: whether it counts as visible, and whether drawing callbacks and timers fire.
    private static let state = """
        <!doctype html><html><head><title>State</title></head><body>
        <p id="visibility"></p><p id="frame">frame: no</p><p id="timer">timer: no</p><p id="seen">seen: no</p><p id="focus">focus: none</p>
        <input id="one" aria-label="One"><input id="two" aria-label="Two">
        <div id="target">In view from the start</div>
        <script>
          document.getElementById('visibility').textContent = 'visibility: ' + document.visibilityState;
          requestAnimationFrame(() => { document.getElementById('frame').textContent = 'frame: yes'; });
          const began = performance.now();
          setTimeout(() => { document.getElementById('timer').textContent = 'timer: ' + Math.round(performance.now() - began) + ' ms for 50'; }, 50);
          new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) document.getElementById('seen').textContent = 'seen: yes'; }).observe(document.getElementById('target'));
          const log = [];
          for (const id of ['one', 'two']) for (const type of ['focus', 'blur']) {
            document.getElementById(id).addEventListener(type, () => { log.push(type + ' ' + id); document.getElementById('focus').textContent = 'focus: ' + log.join(', '); });
          }
        </script>
        </body></html>
        """
}
