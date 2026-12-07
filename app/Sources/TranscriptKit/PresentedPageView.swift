// The Mac's alone: the phone shows a presented page as the picture the Mac drew of it and never runs one (the owner's
// decision of 2 December 2026, docs/design/iphone-presenting.md, "Stage 2"), so none of this is in the phone's build,
// nor the names of the WebKit calls that are not public that `end` uses.
#if os(macOS)
import AppKit
import Foundation
import Network
import WebKit

/// The view a presented page is drawn in, live in its window and offscreen for its snapshot (docs/design/presenting.md,
/// "A page an agent wrote is untrusted"). A page an agent wrote is drawn as a hostile page would have to be:
///
/// - its own web view, so its own web content process, and a data store of its own that keeps nothing on disk;
/// - loaded from `pi2-presented://<origin>/<path>`, a new origin each time, served from the manifest of its copy alone
///   (`PresentedSchemeHandler`), never from a `file:` address or with read access to a folder;
/// - no message handler on the live view; the offscreen one has `pi2log`, which takes strings for the console lines of
///   its answer and nothing else;
/// - the network off: a content rule list that blocks every load but the scheme's own, a Content-Security-Policy on
///   every response, a proxy where nothing listens for whatever WebKit connects to by itself, links to http followed
///   by a script so that WebKit connects to nothing ahead of them, and WebRTC and the APIs that ask for a permission or
///   put up the system's own panels taken away before the page's scripts run: those WebKit has a switch for turned off
///   for every document of the page (`switchedOff`), the rest by the script in every frame;
/// - no navigation away from its origin, no new windows, no downloads, no full screen, no panels: an alert, a
///   confirmation, a prompt, a file picker, a camera, a microphone are each answered at once without anything shown.
///
/// Scripts run: what makes them safe here is everything above.
///
/// "Allow network for this page" is a live view made with `network: true`, the person's choice in the window alone,
/// for one view: its rule list lets https and secure WebSockets through (never plain http or ws) but to this Mac and the
/// local network as written, its policy lets them load, and it has no dead-end proxy. All of it hangs on one constant,
/// `PresentedPagePolicy.networkCanBeAllowed`. Everything else holds as above: no message handler, no
/// navigation away, no new windows, downloads or panels, WebRTC and what asks for a permission taken away. A view made
/// without it, and every offscreen one, has the network off as above, and nothing can turn it on afterwards: allowing
/// it is making a new view.
public final class PresentedPageView: WKWebView, WKNavigationDelegate, WKUIDelegate {
    public enum Mode: Sendable {
        /// In the window: no message handler at all.
        case live
        /// Offscreen, for the snapshot and the findings: the `pi2log` handler, for its console lines.
        case drawing
    }

    public let page: PresentedPage
    public let mode: Mode
    /// Whether this view's page may reach the network (not this Mac or the local network): false unless the live view
    /// was made with `network: true`.
    public let network: Bool
    /// This page's origin, made as it was made: `pi2-presented://<origin>/`.
    public let origin: String
    /// A link or a script tried to take the page away from its origin, and was stopped: for the window's bar.
    public var onBlockedNavigation: (URL) -> Void = { _ in }
    /// The page's process ended a second time; it is not drawn again.
    public var onProcessEnded: () -> Void = {}
    /// What the page did that the findings report: its console, what was refused, what it asked for.
    public private(set) var record = PresentedPageRecord()
    /// The page's process ended and it was loaded again; once only.
    public private(set) var reloads = 0

    private let schemeHandler: PresentedSchemeHandler
    /// What of WebKit's the view relies on: as this WebKit has it, unless the check takes a part away.
    let webKit: WebKitShape
    private let log: PresentedLog?
    /// Set only between asking for the entry and WebKit asking whether it may load it.
    private var expecting: URL?
    /// A page of this origin asked for in the main frame that is not among the files.
    private var missingPage: URL?
    /// The first load of the entry ended: nil if it loaded, else why not. For drawing offscreen.
    var loadEnded: ((String?) -> Void)?

    /// The world of the app's own, which the page's scripts cannot reach.
    static let world = WKContentWorld.world(name: "pi2-presented")

    /// The world `PresentedPagePolicy.linkGuard` runs in: the app's own, which the page cannot reach, where every shadow
    /// root is open, closed ones too, so that a link the page hid in one is seen (#1328). WebKit's public configuration
    /// from macOS 27 (`WKContentWorldConfiguration.allowAccessingClosedShadowRoots`), else its own before that
    /// (`_WKContentWorldConfiguration.allowAccessToClosedShadowRoots`, not public); both looked up when it runs, so that
    /// the app builds with an older SDK too. Nil where neither is: the page's script is then the only guard of links, and
    /// a link in a closed shadow root it never saw made is connected to ahead (docs/design/presenting.md, "Network off").
    /// Made once and kept: a world made from a configuration cannot be found again.
    public static let linkWorld: WKContentWorld? = openShadowRootWorld("WKContentWorldConfiguration", "allowAccessingClosedShadowRoots", "worldWithConfiguration:")
        ?? openShadowRootWorld("_WKContentWorldConfiguration", "allowAccessToClosedShadowRoots", "_worldWithConfiguration:")

    /// WebKit's own switches for what a page could use to ask the person or put up the system's own sheets: sharing, the
    /// asynchronous clipboard, notifications, speech recognition, the location, and passkeys and other credentials
    /// (#1328, on the owner's word: refused, never measured); and service workers, whose registration could show a
    /// notification and which `takenAway` took away already. Turned off, the API is not there in any document of the
    /// page, a frame's first document included, where WebKit runs no user script and `takenAway` cannot reach; so a
    /// page cannot get it back. They are not public (`WKPreferences._features`, `_setEnabled:forFeature:`) and are
    /// looked up when the view is made: one this WebKit lacks is left to `takenAway`, which takes the same away in every
    /// frame but a first document.
    public static let switchedOff = [
        "WebShareEnabled", "WebShareFileAPIEnabled", "AsyncClipboardAPIEnabled", "NotificationsEnabled", "SpeechRecognitionEnabled",
        "GeolocationAPIEnabled", "WebAuthenticationEnabled", "WebAuthenticationASEnabled", "DigitalCredentialsEnabled",
        "ServiceWorkersEnabled",
        // What `takenAway` took away already, as a page loses it on the phone, which a frame's first document still had
        // (#1334's security read, measured): speech, the wake lock, the media session, and WebKit's paste prompt for a
        // page's own paste.
        "SpeechSynthesisAPIEnabled", "ScreenWakeLockAPIEnabled", "MediaSessionEnabled", "DOMPasteAccessRequestsEnabled",
        // WebKit's connection ahead of a clicked link (#1334's security read, measured): what the link guards cannot stop
        // when a page changes a link's address after they have read it, or clicks one where they never run. Off, a
        // clicked link is connected to only once the navigation delegate allows it, which it never does for another host.
        "LinkPreconnect",
    ]

    /// Turns `switchedOff` off in `preferences`, and says which of them are off now. Every call it makes to WebKit is
    /// one it is not given publicly, so each is first looked up with its types (`answers`), and what it is handed is an
    /// object of WebKit's own feature class from WebKit's own list: a WebKit that lacks one has that switch missing,
    /// which is said and leaves `takenAway` to stand; one that WebKit lists but is left on, an entry of the list that
    /// cannot be read, or a list that cannot be read at all, and no page is loaded (`switches`, `unverified`, #1340). (What the runtime cannot say is the class
    /// of an object a method takes, so a WebKit whose call took an object of another class under the same name would
    /// still be called: `answers` says why.)
    @discardableResult
    public static func switchOff(_ preferences: WKPreferences, as webKit: WebKitShape = .this) -> [String] {
        guard let (kind, features) = webKitFeatures(webKit) else { return [] }
        return switchOff(preferences, among: features, of: kind)
    }

    /// The same with the list of WebKit's features, and the class each must be of, given: pi2-presented-check feeds it
    /// features and preferences of another shape, to see each skipped, never called.
    @discardableResult
    public static func switchOff(_ preferences: AnyObject, among features: [Any], of kind: AnyClass) -> [String] {
        guard let calls = switchCalls(preferences) else { return [] }
        var off: [String] = []
        for item in features {
            guard let (feature, name) = feature(item, of: kind), switchedOff.contains(name) else { continue }
            calls.set(feature, false)
            if !calls.isOn(feature) { off.append(name) }
        }
        return off.sorted()
    }

    /// Every switch WebKit's own list has, by its name, and whether it is on in `preferences`: empty where WebKit gives
    /// no such list or no way to read one, and where any entry of it cannot be read (#1340): an entry whose class or name
    /// cannot be read may be a switch of `switchedOff`, so it is never taken for one WebKit lacks. Read from WebKit, not
    /// from `switchedOff`, so that pi2-presented-check can tell a switch WebKit has but the view leaves on from one
    /// WebKit lacks.
    public static func switches(in preferences: WKPreferences, as webKit: WebKitShape = .this) -> [String: Bool] {
        guard let (kind, features) = webKitFeatures(webKit), let calls = switchCalls(preferences) else { return [:] }
        var found: [String: Bool] = [:]
        for item in features {
            guard let (feature, name) = feature(item, of: kind) else { return [:] }
            found[name] = calls.isOn(feature)
        }
        return found
    }

    /// WebKit's own list of its features (`WKPreferences._features`), and the class each is of (`_WKFeature`): nil where
    /// this WebKit has either in another shape or not at all.
    private static func webKitFeatures(_ webKit: WebKitShape) -> (kind: AnyClass, features: [Any])? {
        let list = NSSelectorFromString("_features")
        guard let name = webKit.featureClass, let kind = NSClassFromString(name), answers(WKPreferences.self, list, returning: "@", taking: []),
              let features = WKPreferences.perform(list)?.takeUnretainedValue() as? [Any] else { return nil }
        guard webKit == .withUnreadableEntry else { return (kind, features) }
        // The entry of the connection ahead of a link made one that cannot be read, as a WebKit that changed it would give.
        return (kind, features.map { item in feature(item, of: kind)?.1 == "LinkPreconnect" ? NSObject() : item })
    }

    /// One of WebKit's features and its name, if it is an object of `kind` whose name (`key`) is text.
    private static func feature(_ item: Any, of kind: AnyClass) -> (AnyObject, String)? {
        let key = NSSelectorFromString("key")
        guard let feature = item as? NSObject, feature.isKind(of: kind), answers(feature, key, returning: "@", taking: []),
              let name = feature.perform(key)?.takeUnretainedValue() as? String else { return nil }
        return (feature, name)
    }

    /// The calls that set a switch of `preferences` and read it, each called as what the runtime says it is; nil if
    /// either is missing or of another shape.
    private static func switchCalls(_ preferences: AnyObject) -> (set: (AnyObject, Bool) -> Void, isOn: (AnyObject) -> Bool)? {
        typealias SetEnabled = @convention(c) (AnyObject, Selector, Bool, AnyObject) -> Void
        typealias IsEnabled = @convention(c) (AnyObject, Selector, AnyObject) -> Bool
        let set = NSSelectorFromString("_setEnabled:forFeature:"), get = NSSelectorFromString("_isEnabledForFeature:")
        guard answers(preferences, set, returning: "v", taking: ["B", "@"]), answers(preferences, get, returning: "B", taking: ["@"]),
              let type = object_getClass(preferences) else { return nil }
        let setEnabled = unsafeBitCast(class_getMethodImplementation(type, set), to: SetEnabled.self)
        let isEnabled = unsafeBitCast(class_getMethodImplementation(type, get), to: IsEnabled.self)
        return ({ setEnabled(preferences, set, $1, $0) }, { isEnabled(preferences, get, $0) })
    }

    /// Whether `object` (an instance, or a class for its class methods) has a method for `selector` of these types, as
    /// the Objective-C runtime writes them: what it returns and each argument after the receiver and the selector. A
    /// BOOL is `B` on Apple silicon and `c` on Intel; both are taken for `B`. The runtime writes every object as `@`,
    /// whatever its class, so this cannot tell an object of one class from another's: a caller that hands WebKit an
    /// object checks that it is of WebKit's own class first (`switchOff`'s features, `linkWorld`'s configuration).
    static func answers(_ object: AnyObject, _ selector: Selector, returning: String, taking arguments: [String]) -> Bool {
        guard object.responds(to: selector), let type = object_getClass(object),
              let method = class_getInstanceMethod(type, selector),
              method_getNumberOfArguments(method) == UInt32(2 + arguments.count) else { return false }
        func plain(_ written: UnsafeMutablePointer<CChar>) -> String {
            defer { free(written) }
            let text = String(cString: written).drop { "rnNoORV".contains($0) }
            return text == "c" ? "B" : String(text)
        }
        guard plain(method_copyReturnType(method)) == returning else { return false }
        for (index, wanted) in arguments.enumerated() {
            guard let written = method_copyArgumentType(method, UInt32(index + 2)), plain(written) == wanted else { return false }
        }
        return true
    }

    /// A world made from the configuration class `type` with its switch `key` on, by WebKit's factory `factory`; nil if
    /// any of them is missing, has another shape, or the switch did not take. Each is looked up with its types first.
    private static func openShadowRootWorld(_ type: String, _ key: String, _ factory: String) -> WKContentWorld? {
        let make = NSSelectorFromString(factory)
        let setter = NSSelectorFromString("set" + key.prefix(1).uppercased() + key.dropFirst() + ":")
        let getter = NSSelectorFromString(key)
        guard let configurationType = NSClassFromString(type) as? NSObject.Type,
              answers(WKContentWorld.self, make, returning: "@", taking: ["@"]) else { return nil }
        let configuration = configurationType.init()
        guard answers(configuration, setter, returning: "v", taking: ["B"]), answers(configuration, getter, returning: "B", taking: []) else { return nil }
        configuration.setValue(true, forKey: key)
        guard (configuration.value(forKey: key) as? Bool) == true else { return nil }
        return WKContentWorld.perform(make, with: configuration)?.takeUnretainedValue() as? WKContentWorld
    }

    /// What of WebKit's the view relies on and does not get publicly: as this WebKit has it (`this`), or with one part
    /// taken away, for pi2-presented-check to see such a WebKit refused (#1340). Every other case only ever takes
    /// something away; none can add to or replace what `this` looks up.
    public enum WebKitShape: Sendable {
        case this
        /// No class for WebKit's features: its switches can be neither turned off nor read.
        case withoutFeatureClass
        /// No call to end the view's process.
        case withoutEnding
        /// A call by the ending's place of another shape: WebKit's process id's, which gives a number.
        case endingOfAnotherShape
        /// The list of WebKit's features readable in part: the entry of a switch of `switchedOff` (`LinkPreconnect`)
        /// is an object that cannot be read as one, so that switch can be neither turned off nor read.
        case withUnreadableEntry

        var featureClass: String? { self == .withoutFeatureClass ? nil : "_WKFeature" }
        var ending: String? {
            switch self {
            case .this, .withoutFeatureClass, .withUnreadableEntry: "_killWebContentProcessAndResetState"
            case .withoutEnding: nil
            case .endingOfAnotherShape: "_webProcessIdentifier"
            }
        }
    }

    /// A view for a page, its files from `source`, loading it. Throws if the network rules cannot be made, or if this
    /// WebKit's walls cannot be verified (`PresentedPageRefusal`): a page is never drawn without them.
    public static func make(page: PresentedPage, source: any PresentedFiles, mode: Mode, as webKit: WebKitShape = .this) async throws -> PresentedPageView {
        try await make(page: page, source: source, mode: mode, network: false, webKit: webKit, loadEnded: nil)
    }

    /// A live view whose page may reach the network if `network` is true: the person's "Allow network for this page".
    public static func makeLive(page: PresentedPage, source: any PresentedFiles, network: Bool) async throws -> PresentedPageView {
        try await make(page: page, source: source, mode: .live, network: network, webKit: .this, loadEnded: nil)
    }

    /// The same, told when the first load of the entry ends, from before it starts.
    static func make(page: PresentedPage, source: any PresentedFiles, mode: Mode, webKit: WebKitShape, loadEnded: ((String?) -> Void)?) async throws -> PresentedPageView {
        try await make(page: page, source: source, mode: mode, network: false, webKit: webKit, loadEnded: loadEnded)
    }

    private static func make(page: PresentedPage, source: any PresentedFiles, mode: Mode, network: Bool, webKit: WebKitShape, loadEnded: ((String?) -> Void)?) async throws -> PresentedPageView {
        // Only a live view, in the window, is ever drawn with the network: never one drawn offscreen for the engine.
        let network = network && mode == .live && PresentedPagePolicy.networkCanBeAllowed
        let rules = try await PresentedRules.shared(network: network)
        let deadEnd = PresentedDeadEnd.port
        guard network || deadEnd != nil else { throw PresentedRulesError.noDeadEnd }
        let view = PresentedPageView(page: page, source: source, mode: mode, network: network, rules: rules, deadEnd: network ? nil : deadEnd,
                                     webKit: webKit, loadEnded: loadEnded)
        // Drawn only where the walls are verified on this WebKit, before anything of the page is asked for (#1340).
        if let missing = view.unverified() {
            view.close()
            throw PresentedPageRefusal(what: missing)
        }
        view.loadEntry()
        return view
    }

    /// What of the walls this view cannot verify on this WebKit, or nil if it can: WebKit's list of its switches must
    /// be readable, every switch of `switchedOff` that it lists must be off in the view's own preferences (one it does
    /// not list is left to `takenAway`, as before), and WebKit's calls that read and end the view's process must be
    /// there in the shape they are called in, so that the page's process can be ended and seen gone.
    func unverified() -> String? {
        let switches = Self.switches(in: configuration.preferences, as: webKit)
        if switches.isEmpty { return "WebKit's switches could not be read" }
        let leftOn = Self.switchedOff.filter { switches[$0] == true }
        if !leftOn.isEmpty { return "WebKit's switches were left on: \(leftOn.joined(separator: ", "))" }
        guard let ending = webKit.ending, Self.answers(self, NSSelectorFromString(ending), returning: "v", taking: []) else {
            return "WebKit has no call to end the page's process"
        }
        guard Self.answers(self, NSSelectorFromString("_webProcessIdentifier"), returning: "i", taking: []) else {
            return "WebKit does not say which process is the page's"
        }
        return nil
    }

    private init(page: PresentedPage, source: any PresentedFiles, mode: Mode, network: Bool, rules: WKContentRuleList, deadEnd: UInt16?,
                 webKit: WebKitShape, loadEnded: ((String?) -> Void)?) {
        self.page = page
        self.mode = mode
        self.network = network
        self.webKit = webKit
        let origin = PresentedPagePolicy.newOrigin()
        self.origin = origin
        let handler = PresentedSchemeHandler(page: page, source: source, origin: origin,
                                             policy: network ? PresentedPagePolicy.contentSecurityPolicyWithNetwork : PresentedPagePolicy.contentSecurityPolicy)
        schemeHandler = handler
        log = mode == .drawing ? PresentedLog() : nil

        let configuration = WKWebViewConfiguration()
        let store = WKWebsiteDataStore.nonPersistent()
        // Whatever WebKit itself connects to without asking the rule list (a link clicked or a page navigated to is
        // connected to ahead, while the navigation delegate is still to decide) goes to a proxy on this Mac where
        // nothing listens: refused at once, and no name looked up, since a proxy is given the name to look up.
        // With the network allowed there is none: the rule list alone keeps this Mac and the local network out.
        if let deadEnd {
            store.proxyConfigurations = [ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: deadEnd)!))]
        }
        configuration.websiteDataStore = store
        configuration.setURLSchemeHandler(handler, forURLScheme: PresentedPagePolicy.scheme)
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.preferences.isElementFullscreenEnabled = false
        Self.switchOff(configuration.preferences, as: webKit)
        // Safe Browsing's lookups go to the network; a page here loads nothing from it to look up.
        configuration.preferences.isFraudulentWebsiteWarningEnabled = false
        configuration.allowsAirPlayForMediaPlayback = false
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        let content = configuration.userContentController
        content.add(rules)
        content.addUserScript(WKUserScript(source: PresentedPagePolicy.takenAway, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: .page))
        if let linkWorld = Self.linkWorld {
            content.addUserScript(WKUserScript(source: PresentedPagePolicy.linkGuard, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: linkWorld))
        }
        if let log {
            content.add(log, contentWorld: .page, name: "pi2log")
            content.addUserScript(WKUserScript(source: PresentedPagePolicy.consoleScript, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
            content.addUserScript(WKUserScript(source: PresentedPagePolicy.quietScript, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: Self.world))
        }
        super.init(frame: CGRect(x: 0, y: 0, width: 1280, height: 800), configuration: configuration)
        handler.onNotFound = { [weak self] path in self?.record.notFound(path) }
        log?.view = self
        navigationDelegate = self
        uiDelegate = self
        allowsLinkPreview = false
        allowsBackForwardNavigationGestures = false
        allowsMagnification = false
        #if PI2_DEVELOPMENT
        isInspectable = true
        #endif
        self.loadEnded = loadEnded
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    /// The address of the page's entry at its origin.
    public var entryAddress: URL? { PresentedPagePolicy.address(of: page.entry, origin: origin) }

    private func loadEntry() {
        guard let url = entryAddress else {
            loadEnded?("its entry, \(page.entry), has no address")
            return
        }
        expecting = url
        load(URLRequest(url: url))
    }

    /// Stops listening to the page, for a view that is going away. Its web content process may outlive it: `end` ends it.
    public func close() {
        configuration.userContentController.removeAllScriptMessageHandlers()
        log?.view = nil
        // No file is served or asked of the engine from now on, whatever the page goes on doing: a page whose process
        // could not be ended (`end`) would otherwise go on asking (#1309).
        schemeHandler.isClosed = true
        stopLoading()
    }

    /// Whether `end` has been asked: the page is never loaded again after that.
    public private(set) var isEnding = false

    /// How the ending of a page's process went: whether it was seen gone, and the number it had, if one was read.
    public struct Ended: Sendable, Equatable {
        public let gone: Bool
        public let process: pid_t?
        public init(gone: Bool, process: pid_t?) {
            self.gone = gone
            self.process = process
        }
    }

    /// Closes the view and ends its web content process, and says whether it was seen gone. Call it whenever a page is
    /// done with: after drawing, when its window closes, before its window shows another item.
    ///
    /// WebKit keeps a page's process after its view is let go, closed, stopped, sent to a blank page or to another
    /// origin, and after `_killWebContentProcess`; a page whose script never yields keeps it at full speed (#1000's
    /// security read; each was measured). No public call ends it. So this uses WebKit's own
    /// `_killWebContentProcessAndResetState`, not public, called as the method returning nothing that it is, and sees
    /// the process gone by the number WebKit gives for it (`_webProcessIdentifier`). A view is made only where both are
    /// there in that shape (`unverified`), so this is never without them (#1340). Nothing else ends it: never a signal by
    /// number, which cannot be proved to reach this view's process. Not seen gone (which is not known to be alive): the
    /// caller keeps its place, as stuck, until it is (`PresentedProcesses`).
    public func end(wait: Duration = .seconds(5)) async -> Ended {
        isEnding = true
        close()
        let kill = webKit.ending.map { NSSelectorFromString($0) }
        return await Self.ending(read: { [weak self] in self.flatMap { Self.processIdentifier(of: $0) } },
                                 kill: { [weak self] in
                                     guard let self, let kill else { return false }
                                     return Self.killWebContentProcess(of: self, kill)
                                 }, wait: wait)
    }

    /// The ending of a process, with what reads its number (`read`) and asks it to end (`kill`, false if it could not
    /// be asked) given, so that pi2-presented-check can give stand-ins: `end` gives the view's own.
    ///
    /// The number is read before it is asked to end, since WebKit may forget it as it ends it. A process still being
    /// started reads as 0, so it is read again for `settle`; a number that never names one other process (`signallable`)
    /// is never taken as gone. Gone is a number seen to name no process any more (ESRCH) within `wait`; nothing is sent
    /// to it but the check for that, which sends no signal.
    public static func ending(read: () -> pid_t?, kill: () -> Bool, settle: Duration = .seconds(2), wait: Duration = .seconds(5)) async -> Ended {
        var pid = signallable(read())
        let settled = ContinuousClock.now + settle
        while pid == nil, ContinuousClock.now < settled {
            try? await Task.sleep(for: .milliseconds(20))
            pid = signallable(read())
        }
        // Asked whatever was read: a process with no number yet is still asked to end, though it cannot be seen gone.
        guard kill(), let pid else { return Ended(gone: false, process: pid) }
        return Ended(gone: await gone(pid, within: wait), process: pid)
    }

    /// Whether the process numbered `pid` is seen to be gone within `wait`.
    private static func gone(_ pid: pid_t, within wait: Duration) async -> Bool {
        let until = ContinuousClock.now + wait
        while true {
            if Darwin.kill(pid, 0) != 0 && errno == ESRCH { return true }
            guard ContinuousClock.now < until else { return false }
            try? await Task.sleep(for: .milliseconds(20))
        }
    }

    /// The id of the view's web content process: 0 for none, nil if WebKit does not say. `_webProcessIdentifier` is not
    /// public: it is looked up with its type first (`answers`) and called as what it is, so a WebKit without it, or with
    /// one of another shape, gives nil, never an exception (#1340).
    public static func processIdentifier(of view: NSObject) -> pid_t? {
        typealias Read = @convention(c) (AnyObject, Selector) -> Int32
        let read = NSSelectorFromString("_webProcessIdentifier")
        guard answers(view, read, returning: "i", taking: []), let type = object_getClass(view) else { return nil }
        return unsafeBitCast(class_getMethodImplementation(type, read), to: Read.self)(view, read)
    }

    /// The same as a line of a log says it: "?" where WebKit does not say.
    public static func processLabel(of view: NSObject) -> String {
        processIdentifier(of: view).map { String($0) } ?? "?"
    }

    /// Asks WebKit to end the view's web content process, with `_killWebContentProcessAndResetState`, not public: looked
    /// up with its type first and called as what it is, a method that returns nothing (#1340). False if this WebKit has
    /// no such method, or one of another shape, which is then not called.
    public static func killWebContentProcess(of view: NSObject) -> Bool {
        killWebContentProcess(of: view, NSSelectorFromString("_killWebContentProcessAndResetState"))
    }

    private static func killWebContentProcess(of view: NSObject, _ kill: Selector) -> Bool {
        typealias Kill = @convention(c) (AnyObject, Selector) -> Void
        guard answers(view, kill, returning: "v", taking: []), let type = object_getClass(view) else { return false }
        unsafeBitCast(class_getMethodImplementation(type, kill), to: Kill.self)(view, kill)
        return true
    }

    /// A number WebKit gave as its process's id, if it names one other process, to be watched for its going (`kill` with
    /// signal 0, which sends nothing). A number of 0 or below names no single process (a negative one is a group, -1
    /// every process of the person's), 1 is launchd, and this process's own is not the page's: each is taken as WebKit
    /// not saying.
    public static func signallable(_ number: pid_t?) -> pid_t? {
        guard let number, number > 1, number != getpid() else { return nil }
        return number
    }

    /// Whether an address is this page's own: its scheme and its origin.
    func isOwn(_ url: URL) -> Bool {
        url.scheme?.lowercased() == PresentedPagePolicy.scheme && url.host(percentEncoded: true)?.lowercased() == origin
            && url.user == nil && url.password == nil && url.port == nil
    }

    func logged(_ message: WKScriptMessage) {
        guard message.webView === self, message.frameInfo.isMainFrame, let url = message.frameInfo.request.url, isOwn(url),
              let line = message.body as? String else { return }
        if line.hasPrefix("blocked ") {
            // The page's own report of a refusal (its security-policy events, which it can make itself): kept apart from
            // what the app saw refused itself.
            record.blocked(String(line.dropFirst("blocked ".count)), byPage: true)
        } else if line.hasPrefix("console ") {
            record.console(String(line.dropFirst("console ".count)))
        }
    }

    // MARK: Navigation

    public func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url else { return .cancel }
        let main = navigationAction.targetFrame?.isMainFrame
        if navigationAction.shouldPerformDownload {
            record.answered("a download, not made")
            return .cancel
        }
        if let expecting, main == true, url == expecting {
            self.expecting = nil
            return .allow
        }
        // A link within the page's own origin (a mockup of several pages), or a frame of it; an empty frame of its own.
        if main != nil, isOwn(url) { return .allow }
        if main == false, url.scheme == "about", ["blank", "srcdoc"].contains(url.absoluteString.dropFirst("about:".count).prefix { $0 != "?" && $0 != "#" }) {
            return .allow
        }
        if !isOwn(url) { record.blocked(url.absoluteString) }
        if main == nil {
            record.answered("a new window, not opened")
            return .cancel
        }
        if main == true { onBlockedNavigation(url) }
        return .cancel
    }

    public func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        // A page of the origin that is not among the files is not drawn as one (WebKit gives a scheme's response
        // without its status here).
        if navigationResponse.isForMainFrame, let url = navigationResponse.response.url, isOwn(url),
           !(PresentedPagePolicy.manifestPath(of: url, origin: origin).map(schemeHandler.has) ?? false) {
            missingPage = url
            return .cancel
        }
        // What WebKit would not show itself, it would download: nothing is downloaded.
        guard navigationResponse.canShowMIMEType else {
            record.answered("a download, not made")
            return .cancel
        }
        return .allow
    }

    public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadEnded?(nil)
        loadEnded = nil
    }

    public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        loadEnded?("it did not load: \(error.localizedDescription)")
        loadEnded = nil
    }

    public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        if let missingPage {
            self.missingPage = nil
            loadEnded?("\(missingPage.path.dropFirst()) is not among the page's files")
        } else {
            loadEnded?("it did not load: \(error.localizedDescription)")
        }
        loadEnded = nil
    }

    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // Ended on purpose: never loaded again.
        if isEnding { return }
        if let loadEnded {
            self.loadEnded = nil
            loadEnded("its web content process ended")
            return
        }
        guard reloads == 0 else {
            onProcessEnded()
            return
        }
        reloads += 1
        loadEntry()
    }

    // MARK: Nothing that asks the person

    public func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        record.answered("a new window, not opened")
        if let url = navigationAction.request.url, url.absoluteString != "about:blank" { record.blocked(url.absoluteString) }
        return nil
    }

    public func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        record.answered("an alert, not shown")
    }

    public func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        record.answered("a confirmation, answered no")
        return false
    }

    public func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        record.answered("a prompt, answered with nothing")
        return nil
    }

    public func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin, initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision {
        record.answered("the camera or the microphone, denied")
        return .deny
    }

    /// The location, from macOS 27, where WebKit asks: denied without asking, behind `takenAway`'s removal of it.
    @available(macOS 27.0, *)
    public func webView(_ webView: WKWebView, requestGeolocationPermissionFor origin: WKSecurityOrigin, initiatedBy frame: WKFrameInfo) async -> WKPermissionDecision {
        record.answered("the location, denied")
        return .deny
    }

    public func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        record.answered("a file, not chosen")
        return nil
    }

    // MARK: Its menu

    private static let unwantedMenuItems: Set<String> = [
        "WKMenuItemIdentifierReload", "WKMenuItemIdentifierGoBack", "WKMenuItemIdentifierGoForward",
        "WKMenuItemIdentifierOpenLink", "WKMenuItemIdentifierOpenLinkInNewWindow", "WKMenuItemIdentifierDownloadLinkedFile",
        "WKMenuItemIdentifierOpenImageInNewWindow", "WKMenuItemIdentifierDownloadImage", "WKMenuItemIdentifierOpenFrameInNewWindow",
        "WKMenuItemIdentifierOpenMediaInNewWindow", "WKMenuItemIdentifierDownloadMedia", "WKMenuItemIdentifierShowHideMediaControls",
        "WKMenuItemIdentifierToggleFullScreen", "WKMenuItemIdentifierToggleEnhancedFullScreen", "WKMenuItemIdentifierInspectElement",
        "WKMenuItemIdentifierPaste", "WKMenuItemIdentifierCopyLink", "WKMenuItemIdentifierShareMenu",
    ]

    /// WebKit's menu for text (Copy, Look Up) and little else: nothing that reloads, opens, downloads or shares; Inspect
    /// Element in a development build only.
    override public func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        #if PI2_DEVELOPMENT
        let unwanted = Self.unwantedMenuItems.subtracting(["WKMenuItemIdentifierInspectElement"])
        #else
        let unwanted = Self.unwantedMenuItems
        #endif
        for item in menu.items where unwanted.contains(item.identifier?.rawValue ?? "") { menu.removeItem(item) }
        var previousWasSeparator = true
        for item in menu.items {
            if item.isSeparatorItem && previousWasSeparator { menu.removeItem(item) } else { previousWasSeparator = item.isSeparatorItem }
        }
        if let last = menu.items.last, last.isSeparatorItem { menu.removeItem(last) }
    }

    /// Nothing dropped on the page reaches it.
    override public func registerForDraggedTypes(_ newTypes: [NSPasteboard.PasteboardType]) {}
}

/// What a page did that its findings report, each list capped as the design says.
public struct PresentedPageRecord: Sendable {
    public private(set) var consoleLines: [String] = []
    /// Every address refused: those the app saw refused itself, and those the page reported.
    public private(set) var blockedAddresses: [String] = []
    /// Of those, the ones the app saw refused itself (the navigation delegate's), which the page cannot make up.
    public private(set) var blockedSeen: [String] = []
    public private(set) var notFoundPaths: [String] = []
    public private(set) var answeredRequests: [String] = []

    mutating func console(_ line: String) {
        guard consoleLines.count < PresentedPageFindings.consoleLines else { return }
        consoleLines.append(String(line.prefix(PresentedPageFindings.lineLength)))
    }

    mutating func blocked(_ address: String, byPage: Bool = false) {
        let address = String(address.prefix(PresentedPageFindings.lineLength))
        Self.add(address, to: &blockedAddresses)
        if !byPage, blockedAddresses.contains(address) { Self.add(address, to: &blockedSeen) }
    }

    mutating func notFound(_ path: String) {
        Self.add(String(path.prefix(PresentedPageFindings.lineLength)), to: &notFoundPaths)
    }

    mutating func answered(_ what: String) {
        Self.add(what, to: &answeredRequests)
    }

    private static func add(_ item: String, to list: inout [String]) {
        guard !item.isEmpty, !list.contains(item), list.count < PresentedPageFindings.addresses else { return }
        list.append(item)
    }
}

/// The offscreen view's `pi2log` handler, without the view's configuration keeping the view alive.
final class PresentedLog: NSObject, WKScriptMessageHandler {
    weak var view: PresentedPageView?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        MainActor.assumeIsolated { view?.logged(message) }
    }
}

/// The content rule list, compiled once a process, into a store in the temporary folder: nothing of it is kept with
/// the app's own data, and a store that cannot be written is an error, never a page drawn without it.
@MainActor
enum PresentedRules {
    private static var compiled: WKContentRuleList?
    private static var compiledWithNetwork: WKContentRuleList?

    /// The network-off list, or with `network` the list of a page the person allowed the network.
    static func shared(network: Bool = false) async throws -> WKContentRuleList {
        if let list = network ? compiledWithNetwork : compiled { return list }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("pi2-presented-rules", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        guard let store = WKContentRuleListStore(url: folder) else { throw PresentedRulesError.noStore }
        let list = try await store.compileContentRuleList(
            forIdentifier: network ? "presented-network-on" : "presented-network-off",
            encodedContentRuleList: network ? PresentedPagePolicy.contentRulesWithNetwork : PresentedPagePolicy.contentRules)
        guard let list else { throw PresentedRulesError.noStore }
        if network { compiledWithNetwork = list } else { compiled = list }
        return list
    }
}

/// A page not drawn because pi² could not verify, on this WebKit, that it can hold the page's walls (#1340): what is
/// missing is `what`, for the agent's answer and the log; the person is told the sentence alone.
public struct PresentedPageRefusal: LocalizedError, Sendable {
    public static let words = "pi² cannot show this page safely on this version of macOS."
    public let what: String
    public var errorDescription: String? { Self.words }
}

enum PresentedRulesError: Error {
    case noStore
    case noDeadEnd
}

/// A port on 127.0.0.1 where nothing listens, kept so for as long as the app runs: a socket bound to it that never
/// listens, so a connection to it is refused at once, and nothing else can take it.
enum PresentedDeadEnd {
    static let port: UInt16? = {
        let socket = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard socket >= 0 else { return nil }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        address.sin_port = 0
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(socket, $0, length) == 0 && getsockname(socket, $0, &length) == 0 }
        }
        guard bound, address.sin_port != 0 else {
            close(socket)
            return nil
        }
        return UInt16(bigEndian: address.sin_port)
    }()
}
#endif
