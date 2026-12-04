
import Foundation

/// One file of a presented page's copy (docs/design/presenting.md, "A page an agent wrote is untrusted"): its path in
/// the copy, normalised (`index.html`, `css/site.css`), its size in bytes and its type. A page is drawn from these files
/// alone: any other path is a 404.
public struct PresentedFile: Sendable, Hashable {
    public let path: String
    public let size: Int
    public let mimeType: String

    public init(path: String, size: Int, mimeType: String) {
        self.path = path
        self.size = size
        self.mimeType = mimeType
    }
}

/// A presented page: the manifest of its copy, and the HTML file in it that is loaded first.
public struct PresentedPage: Sendable {
    public let entry: String
    public let files: [PresentedFile]

    public init(entry: String, files: [PresentedFile]) {
        self.entry = entry
        self.files = files
    }
}

/// Where a page's files come from: in the app, the engine's `presented.file` for a copy it made; in pi2-presented-check,
/// a folder. Asked only for a file of the manifest, by its entry. What it answers is served only if it is exactly as
/// long as the manifest says.
public protocol PresentedFiles: Sendable {
    func bytes(of file: PresentedFile) async throws -> Data
}

/// What drawing a page offscreen found, for the agent's answer (`present.drawn` in the design).
public struct PresentedPageFindings: Sendable {
    /// Whether the page loaded at all; `reason` says why not.
    public var ok = false
    public var reason: String?
    /// From asking for the page to WebKit's saying it had loaded.
    public var loadMs = 0
    /// Nothing but its background was drawn, and its body has no text.
    public var blank = false
    /// The page's own size as laid out, in points: taller than the view when it scrolls.
    public var width = 0
    public var height = 0
    /// Its console's lines and its script errors, at most 50 of 500 characters.
    public var console: [String] = []
    /// Addresses it tried to reach and was refused, the network being off: at most 20.
    public var blocked: [String] = []
    /// Of those, the ones the app saw refused itself; the rest are the page's own report, which it can make up.
    public var blockedSeen: [String] = []
    /// Paths it asked for that are not in the copy: at most 20.
    public var notFound: [String] = []
    /// What it asked of the person and was answered without anything shown: an alert, a window, a file, a camera.
    public var answered: [String] = []
    /// The view as drawn, a PNG.
    public var snapshot: Data?

    public init() {}

    static let consoleLines = 50
    static let lineLength = 500
    static let addresses = 20
}

#if os(macOS)
/// The rules a presented page is drawn under, shared by the live view and the offscreen one. The Mac's alone: the phone
/// never runs a presented page (docs/design/iphone-presenting.md, "Stage 2"), so neither these rules nor the script
/// taken away are in its build.
public enum PresentedPagePolicy {
    /// The scheme a page is loaded from: `pi2-presented://<origin>/<path>`.
    public static let scheme = "pi2-presented"

    /// The longest path the scheme handler looks up, in bytes as asked for; anything longer is a 404 at once.
    static let longestPath = 1024

    /// What every response of the scheme handler carries. Scripts and styles of the copy run, inline ones too (a mockup
    /// is often one file); nothing is fetched but from the scheme itself; no form goes anywhere; no `<base>` moves its
    /// addresses. The content rule list holds the same for every load, and for what this cannot name.
    public static let contentSecurityPolicy =
        "default-src pi2-presented: data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src pi2-presented:; form-action 'none'; base-uri 'none'"

    /// Whether "Allow network for this page" exists at all: the one switch for all of it (#946). False, and no view is
    /// made with the network whatever it is asked (`PresentedPageView.makeLive`), the window shows "Network off" with no
    /// way to change it, and the engine's record of the person's choice is not read.
    public static let networkCanBeAllowed = true

    /// The same with the person's "Allow network for this page" (a live view made with `network: true`): the page may also
    /// load and connect over https and secure WebSockets, and nothing else: no plain http or ws, so that a service on this
    /// Mac or the local network reached through a public name that points at it must also pass a certificate check for
    /// that name. Forms still go nowhere and `<base>` still moves nothing, and the network rule list below still refuses
    /// this Mac and the local network as written.
    public static let contentSecurityPolicyWithNetwork =
        "default-src pi2-presented: data: blob: https: 'unsafe-inline' 'unsafe-eval'; connect-src pi2-presented: https: wss:; form-action 'none'; base-uri 'none'"

    /// The content rule list: every load is blocked but those of the scheme itself and of what is in the page already
    /// (`data:`, `blob:`, an empty frame's `about:`). A load of another presentation's origin goes to this view's own
    /// scheme handler, which serves its own origin alone. WebKit asks this list too before it looks up a name for
    /// `<link rel="dns-prefetch">` or opens a connection for `<link rel="preconnect">`.
    static let contentRules = """
        [
          {"trigger": {"url-filter": ".*"}, "action": {"type": "block"}},
          {"trigger": {"url-filter": "^pi2-presented:"}, "action": {"type": "ignore-previous-rules"}},
          {"trigger": {"url-filter": "^data:"}, "action": {"type": "ignore-previous-rules"}},
          {"trigger": {"url-filter": "^blob:"}, "action": {"type": "ignore-previous-rules"}},
          {"trigger": {"url-filter": "^about:"}, "action": {"type": "ignore-previous-rules"}}
        ]
        """

    /// The hosts that are this Mac or the local network as an address is written, as pi²'s browser blocks them
    /// (BrowserKit's `BrowserPolicy.contentRules`, which TranscriptKit, shared with the phone, does not depend on):
    /// loopback, the private, shared and link-local ranges, and names only a local network answers.
    static let privateHosts = [
        "localhost", "[^/:]*\\.localhost", "[^/:]*\\.local", "[^/:]*\\.internal", "[^/:]*\\.lan", "[^/:]*\\.home\\.arpa", "[^/:]*\\.localdomain", "[^/:.]+",
        "0\\.[0-9.]+", "10\\.[0-9.]+", "127\\.[0-9.]+", "169\\.254\\.[0-9.]+", "192\\.168\\.[0-9.]+",
        "172\\.1[6-9]\\.[0-9.]+", "172\\.2[0-9]\\.[0-9.]+", "172\\.3[01]\\.[0-9.]+",
        "100\\.6[4-9]\\.[0-9.]+", "100\\.[7-9][0-9]\\.[0-9.]+", "100\\.1[01][0-9]\\.[0-9.]+", "100\\.12[0-7]\\.[0-9.]+",
        "22[4-9]\\.[0-9.]+", "2[3-5][0-9]\\.[0-9.]+",
        // IPv6: anything that begins with `::` (unspecified, loopback, an IPv4 address carried inside), unique local,
        // link-local, multicast, and the IPv4 translation prefix.
        "\\[::[0-9a-f:.]*\\]", "\\[f[cd][0-9a-f]*:[0-9a-f:.]*\\]", "\\[fe[89ab][0-9a-f]*:[0-9a-f:.]*\\]", "\\[ff[0-9a-f]*:[0-9a-f:.]*\\]",
        "\\[64:ff9b::[0-9a-f:.]*\\]", "\\[64:ff9b:1:[0-9a-f:.]*\\]", "\\[fe[c-f][0-9a-f]*:[0-9a-f:.]*\\]",
        // A user or password before the host hides the host from the patterns above: refused whatever it is.
        "[^/?#]*@[^/]*",
    ]

    /// The rule list of a live view whose page the person allowed the network: every load is still blocked but those of
    /// the scheme itself, what is in the page already, and https and secure WebSockets (never plain http or ws); and of
    /// those, every one to this Mac or the local network as written is blocked again. A public name that resolves to
    /// such an address is not seen here: https's certificate check for that name is what stands in its way. What the page could not do before (a `file:` address, another scheme, an
    /// app's own scheme) it still cannot.
    static let contentRulesWithNetwork: String = {
        var rules: [[String: Any]] = [["trigger": ["url-filter": ".*"], "action": ["type": "block"]]]
        for allowed in ["^pi2-presented:", "^data:", "^blob:", "^about:", "^https://", "^wss://"] {
            rules.append(["trigger": ["url-filter": allowed], "action": ["type": "ignore-previous-rules"]])
        }
        // The pattern language has no "or", so each range and scheme is its own rule; after the ones above, so that they
        // block again. An http address as WebKit gives it always has a port's colon or a slash after its host, and a name
        // may end in a dot (`localhost.` is localhost).
        for scheme in ["https", "wss"] {
            for host in privateHosts {
                rules.append(["trigger": ["url-filter": "^\(scheme)://\(host)\\.?[:/]"], "action": ["type": "block"]])
            }
        }
        let data = (try? JSONSerialization.data(withJSONObject: rules)) ?? Data("[{\"trigger\": {\"url-filter\": \".*\"}, \"action\": {\"type\": \"block\"}}]".utf8)
        return String(decoding: data, as: UTF8.self)
    }()

    /// A new origin for one page as it is loaded: a name of letters and digits that nothing else has, so that two
    /// presentations, or two versions of one, never share an origin or what it stores.
    public static func newOrigin() -> String {
        "p" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }

    /// The manifest path an address asks for, if it is one the scheme handler may look up: this view's own scheme and
    /// origin, no user, password or port, a path no longer than `longestPath`, each of its parts decoded on its own and
    /// none of them empty, `.`, `..`, or holding a slash, a backslash or a NUL once decoded. The query and fragment are
    /// ignored. Nil for anything else, which is a 404; a path that passes is still served only if the manifest has it.
    public static func manifestPath(of url: URL, origin: String) -> String? {
        guard url.scheme?.lowercased() == scheme, url.host(percentEncoded: true)?.lowercased() == origin,
              url.user == nil, url.password == nil, url.port == nil else { return nil }
        let raw = url.path(percentEncoded: true)
        guard raw.utf8.count <= longestPath, raw.hasPrefix("/") else { return nil }
        var parts: [String] = []
        for encoded in raw.dropFirst().split(separator: "/", omittingEmptySubsequences: false) {
            guard let part = String(encoded).removingPercentEncoding, !part.isEmpty, part != ".", part != "..",
                  !part.contains("/"), !part.contains("\\"), !part.contains("\0") else { return nil }
            parts.append(part)
        }
        return parts.isEmpty ? nil : parts.joined(separator: "/")
    }

    /// The address of a path of the copy at an origin, each part encoded.
    public static func address(of path: String, origin: String) -> URL? {
        let encoded = path.split(separator: "/").map { String($0).addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/;?#"))) ?? "" }
        return URL(string: "\(scheme)://\(origin)/" + encoded.joined(separator: "/"))
    }

    /// Taken away in every frame, before the page's own scripts: what the content rule list and the policy cannot stop
    /// (WebRTC reaches the network by itself), and what would put up something of the system's or ask for a permission
    /// (macOS asks for the camera or the microphone before the web view's delegate is asked, so a denial there comes too
    /// late). A frame the page makes empty (`about:blank`) gets this too, as WebKit injects it there.
    ///
    /// And, on the owner's word (#1294, "same on both"), what a presented page loses on the Mac as it would have on the
    /// phone, where WebKit has no public setting for it: copying, cutting and pasting by the page's script (the command
    /// is turned into text once, and that text is what WebKit is given), the page's own `copy` and `cut` listeners on the
    /// person's Copy, a video's own full screen and picture in picture, speech, the wake lock, push, the app badge, the
    /// media session and contacts. The file chooser and the page's full screen are held natively instead (the view's
    /// `runOpenPanelWith` answering nothing, `isElementFullscreenEnabled` off), and media still plays.
    ///
    /// **A wall held by this script stops a page that is not trying.** It runs first in the page's own world and trusts
    /// nothing the page can change afterwards: every built-in it calls is taken into its closure first, an element and an
    /// event are read only through saved getters, and what it puts in place cannot be replaced (a page's script that
    /// assigns one is ignored, and in strict mode throws a `TypeError`: presenting.md, "Scripts run"). But a frame's first
    /// document, the empty one a frame has before the page its `src` or `srcdoc` names arrives, is one WebKit runs no user
    /// script in, and a page that takes the originals from it gets past every wall here (measured, #1309).
    static let takenAway = """
        (() => {
          // The built-ins this script calls, taken before any script of the page's can change them.
          const apply = Reflect.apply;
          const describe = Object.getOwnPropertyDescriptor;
          const define = Object.defineProperty;
          const prototypeOf = Object.getPrototypeOf;
          const hasOwn = Object.prototype.hasOwnProperty;
          const text = String;
          const lower = String.prototype.toLowerCase;
          const slice = String.prototype.slice;
          const later = queueMicrotask;
          const get = (object, name) => { try { return describe(object, name).get; } catch { return undefined; } };
          const localNameOf = get(Element.prototype, "localName");
          const parentOf = get(Node.prototype, "parentNode");
          const hostOf = get(ShadowRoot.prototype, "host");
          const connected = get(Node.prototype, "isConnected");
          const anchorHref = get(HTMLAnchorElement.prototype, "href");
          const areaHref = get(HTMLAreaElement.prototype, "href");
          const baseOf = get(Node.prototype, "baseURI");
          const typeOf = get(Event.prototype, "type");
          const cancelableOf = get(Event.prototype, "cancelable");
          const preventedOf = get(Event.prototype, "defaultPrevented");
          const composedPath = Event.prototype.composedPath;
          const preventDefault = Event.prototype.preventDefault;
          const stopImmediately = Event.prototype.stopImmediatePropagation;
          const listen = EventTarget.prototype.addEventListener;
          const hasAttribute = Element.prototype.hasAttribute;
          const getAttribute = Element.prototype.getAttribute;
          const setAttribute = Element.prototype.setAttribute;
          const removeAttribute = Element.prototype.removeAttribute;
          const UrlOf = URL;
          const urlHref = get(URL.prototype, "href");
          const topWindow = top;
          const fixed = (object, name, value) => { try { define(object, name, { value, configurable: false, writable: false }); } catch {} };

          // Deleted wherever it is on the object or its prototypes: some are on the object, some on its interface's.
          const away = (object, name) => {
            for (let at = object; at; at = prototypeOf(at)) {
              try { if (apply(hasOwn, at, [name])) delete at[name]; } catch {}
            }
          };
          const gone = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription",
            "RTCIceCandidate", "RTCRtpSender", "RTCRtpReceiver", "RTCRtpTransceiver", "RTCDtlsTransport", "RTCIceTransport",
            "RTCSctpTransport", "RTCCertificate", "RTCDTMFSender", "RTCRtpScriptTransform", "MediaStreamTrackProcessor",
            "SpeechRecognition", "webkitSpeechRecognition", "Notification", "PaymentRequest", "ApplePaySession",
            "PublicKeyCredential", "IdentityCredential", "DigitalCredential", "showOpenFilePicker", "showSaveFilePicker",
            "showDirectoryPicker", "EyeDropper", "PushManager", "PushSubscription", "speechSynthesis",
            "SpeechSynthesisUtterance", "MediaMetadata", "ContactsManager", "WakeLock", "WakeLockSentinel"];
          for (let i = 0; i < gone.length; i++) away(globalThis, gone[i]);
          const fromNavigator = ["mediaDevices", "geolocation", "clipboard", "credentials", "share", "canShare", "getUserMedia",
            "webkitGetUserMedia", "requestMIDIAccess", "requestMediaKeySystemAccess", "serviceWorker", "wakeLock",
            "setAppBadge", "clearAppBadge", "mediaSession", "contacts"];
          for (let i = 0; i < fromNavigator.length; i++) away(navigator, fromNavigator[i]);
          const fromVideo = ["webkitEnterFullscreen", "webkitEnterFullScreen", "webkitSetPresentationMode", "requestPictureInPicture"];
          for (let i = 0; i < fromVideo.length; i++) away(HTMLVideoElement.prototype, fromVideo[i]);
          fixed(window, "print", () => {});

          // The pasteboard: no copy, cut or paste by a script, which WebKit counts as the person's when it follows a tap.
          // The command is turned into text once, and that text is what WebKit is given.
          const refused = (command) => {
            const name = apply(lower, command, []);
            return name === "copy" || name === "cut" || name === "paste";
          };
          const execCommand = Document.prototype.execCommand;
          fixed(Document.prototype, "execCommand", function (command, showUI, value) {
            const name = text(command);
            return refused(name) ? false : apply(execCommand, this, [name, showUI, value]);
          });
          const queries = ["queryCommandSupported", "queryCommandEnabled"];
          for (let i = 0; i < queries.length; i++) {
            const original = Document.prototype[queries[i]];
            fixed(Document.prototype, queries[i], function (command) {
              const asked = text(command);
              return refused(asked) ? false : apply(original, this, [asked]);
            });
          }
          // The person's Copy copies what is selected: the page's own listeners never hear it, so they cannot put
          // something else on the pasteboard in its place.
          const quiet = (event) => apply(stopImmediately, event, []);
          apply(listen, window, ["copy", quiet, true]);
          apply(listen, window, ["cut", quiet, true]);

          // What an element is, read through the getters saved above: never through the element, whose properties the
          // page can redefine. A getter refuses an element of another kind, which is then not that kind.
          const localName = (node) => { try { return apply(localNameOf, node, []); } catch { return null; } };
          const up = (node) => {
            try { const parent = apply(parentOf, node, []); if (parent) return parent; } catch {}
            try { return apply(hostOf, node, []); } catch { return null; }
          };

          // A link to http or https that is followed connects to its server ahead (WebKit's preconnect on a click), before
          // the navigation delegate is asked and without the rule list: the data store's proxy takes that for any host but
          // this Mac's own addresses, which no proxy is used for, whatever the proxy is told (measured, #1309). So such a
          // link is followed by a script's navigation of the top frame instead, which connects to nothing ahead, and which
          // the navigation delegate refuses and says. A link in a closed shadow root this script never sees made is seen
          // by `linkGuard` instead (#1328). Neither guard holds alone: a page can change a link's address after they have
          // read it (in its own click listener), or click a link where they never run (with the originals from a frame's
          // first document, or inside that document), and WebKit then connects ahead to this Mac's own address (#1334's
          // security read, measured on macOS 27.2). What stops that is WebKit's own switch for the connection ahead,
          // turned off for the view (`LinkPreconnect` in `PresentedPageView.switchedOff`); on a WebKit without it, those
          // ways still connect ahead (docs/design/presenting.md, "Network off").
          const addressOf = (link) => {
            try { return apply(anchorHref, link, []); } catch {}
            try { return apply(areaHref, link, []); } catch {}
            // An SVG link.
            try {
              const written = apply(getAttribute, link, ["href"]) ?? apply(getAttribute, link, ["xlink:href"]);
              return written === null ? "" : apply(urlHref, new UrlOf(written, apply(baseOf, link, [])), []);
            } catch { return ""; }
          };
          const outbound = (node) => {
            for (let at = node; at; at = up(at)) {
              const name = localName(at);
              if (name === "a" || name === "area") {
                if (!apply(hasAttribute, at, ["href"]) && !apply(hasAttribute, at, ["xlink:href"])) return null;
                const address = addressOf(at);
                const scheme = apply(lower, apply(slice, address, [0, 6]), []);
                return scheme === "https:" || apply(slice, scheme, [0, 5]) === "http:" ? { link: at, address } : null;
              }
            }
            return null;
          };
          const follow = (address) => { try { topWindow.location.href = address; } catch {} };
          // A click that cannot be cancelled would still be followed by WebKit: the link loses its address until the
          // click is over, so there is nothing to follow.
          const disarm = (link) => {
            const names = ["href", "xlink:href"];
            for (let i = 0; i < names.length; i++) {
              const name = names[i];
              const kept = apply(getAttribute, link, [name]);
              if (kept === null) continue;
              apply(removeAttribute, link, [name]);
              later(() => apply(setAttribute, link, [name, kept]));
            }
          };

          // The person's click or a script's on a link: seen first, in the capture phase at the window and at every shadow
          // root made, closed ones too, before anything of the page's.
          const guard = (event) => {
            // Prevented already, by `linkGuard`: nothing follows it, and it has been followed.
            if (apply(preventedOf, event, [])) return;
            const type = apply(typeOf, event, []);
            const path = apply(composedPath, event, []);
            const found = outbound(path.length > 0 ? path[0] : null);
            if (!found) return;
            apply(preventDefault, event, []);
            if (!apply(cancelableOf, event, [])) disarm(found.link);
            if (type === "click") follow(found.address);
          };
          const watch = (target) => {
            apply(listen, target, ["click", guard, true]);
            apply(listen, target, ["auxclick", guard, true]);
          };
          watch(window);
          const attachShadow = Element.prototype.attachShadow;
          fixed(Element.prototype, "attachShadow", function (options) {
            const root = apply(attachShadow, this, [options]);
            watch(root);
            return root;
          });

          // `click()` and a sent click reach a link that is not in the document, where no listener hears them, and a
          // click a script sends may not be cancelable.
          const click = HTMLElement.prototype.click;
          fixed(HTMLElement.prototype, "click", function () {
            let leaving = null;
            try { leaving = apply(connected, this, []) ? null : outbound(this); } catch {}
            if (leaving) return follow(leaving.address);
            return apply(click, this, []);
          });
          const dispatch = EventTarget.prototype.dispatchEvent;
          fixed(EventTarget.prototype, "dispatchEvent", function (event) {
            let type = null;
            try { type = apply(typeOf, event, []); } catch {}
            const found = type === "click" || type === "auxclick" ? outbound(this) : null;
            if (!found) return apply(dispatch, this, [event]);
            if (type === "click") follow(found.address);
            return false;
          });
        })();
        """

    /// The same guard of links as `takenAway`'s, in a world of the app's own where every shadow root is open, closed ones
    /// too (`PresentedPageView.linkWorld`), in every frame. A link in a closed shadow root that script never sees made (one
    /// the page wrote in its HTML, `<template shadowrootmode="closed">`, or made with `setHTMLUnsafe`, or with the
    /// original `attachShadow` from a frame's first document) is seen here in the click's path, whoever clicks it, the
    /// person included, and is followed by a script's navigation as `takenAway` follows the rest (#1328, measured on
    /// macOS 27.2 with the connection ahead still on). The page cannot reach this world: what it calls, and what it reads
    /// of an element or an event, are this world's own, whatever the page has replaced or redefined in its own. A click
    /// whose default is already prevented is left alone: nothing follows it, and `takenAway`'s guard has followed it if it
    /// was a link. What it does not hold (#1334's security read, measured): a link whose address the page changes after
    /// this has read it, in a listener that runs later; a click on a link in no document (no window hears it, and
    /// `takenAway`'s `click()` is bypassed with the original from a frame's first document); and a link in a frame's
    /// first document, where WebKit runs no user script in any world. For those, WebKit's connection ahead is switched
    /// off (`LinkPreconnect`, `PresentedPageView.switchedOff`).
    static let linkGuard = """
        (() => {
          const linkOf = (path) => {
            for (let i = 0; i < path.length; i++) {
              const at = path[i];
              if (!at || at.nodeType !== 1) continue;
              const name = at.localName;
              if (name !== "a" && name !== "area") continue;
              const written = at.getAttribute("href") ?? at.getAttribute("xlink:href");
              if (written === null) return null;
              let address = "";
              try { address = new URL(written, at.baseURI).href; } catch { return null; }
              const scheme = address.slice(0, 6).toLowerCase();
              return scheme === "https:" || scheme.slice(0, 5) === "http:" ? { link: at, address } : null;
            }
            return null;
          };
          // A click that cannot be cancelled would still be followed: the link loses its address until the click is over.
          const disarm = (link) => {
            for (const name of ["href", "xlink:href"]) {
              const kept = link.getAttribute(name);
              if (kept === null) continue;
              link.removeAttribute(name);
              queueMicrotask(() => link.setAttribute(name, kept));
            }
          };
          const guard = (event) => {
            if (event.defaultPrevented) return;
            const found = linkOf(event.composedPath());
            if (!found) return;
            event.preventDefault();
            if (!event.cancelable) disarm(found.link);
            if (event.type === "click") { try { top.location.href = found.address; } catch {} }
          };
          addEventListener("click", guard, true);
          addEventListener("auxclick", guard, true);
        })();
        """

    /// For drawing offscreen alone, in the page's main frame: its console's lines, its script errors and what the policy
    /// refused, posted as strings to `pi2log`. The page could post anything there too: it only ever adds to the agent's
    /// answer, which is the page's own untrusted text already.
    static let consoleScript = """
        (() => {
          const log = window.webkit?.messageHandlers?.pi2log;
          if (!log) return;
          const post = (line) => { try { log.postMessage(String(line).slice(0, 500)); } catch {} };
          const text = (value) => {
            if (typeof value === "string") return value;
            if (value instanceof Error) return `${value.name}: ${value.message}`;
            try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
          };
          for (const level of ["log", "info", "warn", "error", "debug"]) {
            const original = console[level];
            console[level] = function (...values) {
              post(`console ${level}: ${values.map(text).join(" ")}`);
              return original.apply(this, values);
            };
          }
          addEventListener("error", (event) => {
            if (!(event instanceof ErrorEvent)) return;
            const where = event.filename ? ` at ${event.filename.replace(/^pi2-presented:\\/\\/[^/]*\\//, "")}:${event.lineno}` : "";
            post(`console error: ${event.message}${where}`);
          });
          addEventListener("unhandledrejection", (event) => post(`console error: unhandled rejection: ${text(event.reason)}`));
          addEventListener("securitypolicyviolation", (event) => post(`blocked ${event.blockedURI}`), true);
        })();
        """

    /// In a world of the app's own, which the page cannot reach: when the page's document last changed, for waiting
    /// until it has been quiet before it is pictured.
    static let quietScript = """
        (() => {
          globalThis.lastChange = performance.now();
          new MutationObserver(() => { globalThis.lastChange = performance.now(); })
            .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        })();
        """
}
#endif
