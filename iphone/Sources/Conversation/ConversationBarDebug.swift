#if DEBUG
import OSLog
import SwiftUI

/// What a debug build's environment asks a conversation's bar to do (#1358), as a tap on its menus would, so that each
/// item, its prompt and the engine's answer can be pictured with no hand on the simulator (docs/iphone-app.md, "Launch
/// arguments"). Each goes through the item's own code and the real request. None of it is in a release build.
///
/// `PI2_CONVERSATION_BAR` holds one step or several separated by `|`, done in order once the Mac is reached and the
/// conversation's state has come:
/// - `menus`: draws the items of the context meter's menu and of the Conversation menu in a sheet, as a list, since a
///   menu cannot be opened without a tap; `menus:menu` the Conversation menu's alone.
/// - `summarise`, `summarise:<note>`: Summarise Earlier Messages, or with a note. `summarise-note` opens the prompt.
/// - `fresh-context`, `fresh-context:<note>`: opens Start Fresh Context…'s prompt, or starts afresh with the note.
/// - `fresh`, `fresh-go`: opens Start Fresh…'s confirmation, or confirms it; `fresh-stay` confirms it and stays on the
///   conversation it followed, which then links to the new one.
/// - `fork`: Fork From Last Answer. `parent`: Parent.
/// - `web:on`, `web:off`: a chat's web switch. `model:<model id>`, `thinking:<level>`: the model and thinking.
/// - `export:markdown`, `export:json`: Export, which opens the share sheet.
/// - `archive`: puts the conversation away (`conversation.archive`, as the lists' Archive sends it), to picture the bar
///   on a conversation put away.
enum ConversationBarDebug {
    struct Controls {
        /// Draws the menus' items; with `menuOnly`, the Conversation menu's alone.
        let menus: (_ menuOnly: Bool) -> Void
        let summarise: (String?) -> Void
        let askSummary: () -> Void
        let freshContext: (String?) -> Void
        /// Each answers why it could not be done, or nil.
        let fresh: (_ go: Bool, _ open: Bool) -> String?
        let fork: () -> String?
        let web: (Bool) -> String?
        let model: (String) -> String?
        let thinking: (String) -> String?
        let export: (ConversationMenuRequests.ExportFormat) -> Void
        let parent: () -> String?
        /// Puts the conversation away, as the lists' Archive does, so that the bar can be pictured on one put away.
        let archive: () -> Void
    }

    private static let log = Logger(subsystem: "dev.pi2.ios", category: "conversation")
    static let steps = (ProcessInfo.processInfo.environment["PI2_CONVERSATION_BAR"] ?? "").split(separator: "|").map(String.init)
    @MainActor private static var done = false

    /// Runs the steps once in the app's life, a second apart, on the first bar that can. Stops, saying so, when the bar's
    /// task is cancelled (the bar went away), rather than doing the rest on a bar that is gone.
    @MainActor
    static func run(_ controls: Controls) async {
        guard !steps.isEmpty, !done else { return }
        done = true
        for (index, step) in steps.enumerated() {
            do {
                try await Task.sleep(for: .seconds(1))
            } catch {
                log.notice("bar: stopped before \(step, privacy: .public), its bar gone; \(steps.count - index) steps not done")
                return
            }
            let (name, argument) = step.firstIndex(of: ":").map { (String(step[..<$0]), String(step[step.index(after: $0)...])) } ?? (step, nil)
            var why: String?
            switch name {
            case "menus": controls.menus(argument == "menu")
            case "summarise": controls.summarise(argument)
            case "summarise-note": controls.askSummary()
            case "fresh-context": controls.freshContext(argument)
            case "fresh": why = controls.fresh(false, true)
            case "fresh-go": why = controls.fresh(true, true)
            case "fresh-stay": why = controls.fresh(true, false)
            case "fork": why = controls.fork()
            case "parent": why = controls.parent()
            case "web": why = controls.web(argument == "on")
            case "model": why = controls.model(argument ?? "")
            case "thinking": why = controls.thinking(argument ?? "")
            case "export": controls.export(argument == "json" ? .json : .markdown)
            case "archive": controls.archive()
            default: why = "unknown step"
            }
            log.notice("bar \(step, privacy: .public): \(why ?? "done", privacy: .public)")
        }
    }
}

/// The bar's menus' items, drawn as a list in a sheet for a picture (`PI2_CONVERSATION_BAR=menus`): the same items, with
/// the same titles, lines under them and disabled states, that the menus hold.
struct ConversationBarMenusPicture<Meter: View, Menu: View>: View {
    let meter: Meter?
    let menu: Menu

    var body: some View {
        NavigationStack {
            List {
                // The items hold sections of their own, as the menus do: each list begins with a header of its own.
                if let meter {
                    Section {} header: { Text("Context meter").font(.headline) }
                    meter
                }
                Section {} header: { Text("Conversation Menu").font(.headline) }
                menu
            }
            .navigationTitle("The bar’s menus")
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}
#endif
