// A project's side chat on the conversation page (#1271; docs/projects.md, 6.7): Send to the Orchestrator on the person's
// messages and on the answer that ends each turn, in place of Fork; a message sent marked "Sent to the orchestrator"; a
// right-click on a message names it after the menu's `fileMenu`, so the app can put Send to the Orchestrator in the menu;
// and a side chat read in the Archive, or any other conversation, offering none of it. Then what the app reads of what the
// page posts of it (`SideChatAction`).

import AppKit
import TranscriptKit
import WebKit

/// A side chat as the app sends it: the brief's folded line as the engine makes it, a question, an answer of two parts
/// around a tool call, and a second question with its answer. `sideChat` is the `names` field, or nil for another
/// conversation.
func sideChatConversation(_ sideChat: [String: Any]?) -> String {
    var names: [String: Any] = ["conversationId": 31, "agentName": "", "mcp": [:], "agents": [], "apps": [:], "folder": false]
    if let sideChat { names["sideChat"] = sideChat }
    let message: [String: Any] = [
        "reset": true,
        "names": names,
        "items": [
            // The brief as the engine's transcript gives it (sidechat.ts, `sideChatItem`): a folded line opening to its text.
            ["id": 1, "kind": "marker", "text": "pi² told the side chat how the project stands (21:55)", "timestamp": 0,
             "details": ["wake": ["text": "[pi² — the project now, for this question, 2 December 21:55]\nWorking now: none."]]],
            ["id": 2, "kind": "user", "text": "What is #1264 waiting on?", "timestamp": 0],
            ["id": 3, "kind": "assistant", "text": "Let me look.", "timestamp": 0,
             "toolCalls": [["callId": "c1", "name": "project_read", "arguments": ["action": "item", "id": 1264]]]],
            ["id": 4, "kind": "tool", "callId": "c1", "name": "project_read", "text": "#1264: waiting on review", "timestamp": 0],
            ["id": 5, "kind": "assistant", "text": "It waits on review.", "timestamp": 0],
            ["id": 6, "kind": "user", "text": "Who reviews it?", "timestamp": 0],
            ["id": 7, "kind": "assistant", "text": "Scout does.", "timestamp": 0],
        ],
        "live": ["busy": false, "partial": NSNull(), "tools": [], "retrying": false],
    ]
    return String(data: try! JSONSerialization.data(withJSONObject: message), encoding: .utf8)!
}

@MainActor
final class SideChatPage {
    let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 520, height: 900), styleMask: [.borderless], backing: .buffered, defer: false)
    let view: TranscriptWebKitView
    var posted: [[String: Any]] = []

    init(folder: URL) {
        window.isReleasedWhenClosed = false
        view = TranscriptWebKitView(folder: folder, layout: .wide)
        view.frame = NSRect(x: 0, y: 0, width: 520, height: 900)
        window.contentView = view
        view.onMessage = { [weak self] body in
            if let message = body as? [String: Any] { self?.posted.append(message) }
        }
    }

    func load(_ sideChat: [String: Any]?) async -> Bool {
        guard await until("the page says it is ready", { view.isReady }) else { return false }
        await send(view, sideChatConversation(sideChat))
        return await until("it draws the side chat", { await js(view, "document.querySelectorAll('article.msg').length") as? Int ?? 0 >= 5 })
    }

    /// The labels of the buttons in each message's actions, by message, in order.
    func actions() async -> String {
        await js(view, """
            [...document.querySelectorAll('article.msg')].map((row) =>
                [...row.querySelectorAll('.actions button')].map((b) => b.getAttribute('aria-label')).join('+')).join(' | ')
            """) as? String ?? "(no page)"
    }

    func close() {
        view.close()
        window.close()
    }
}

@MainActor
func sideChat(folder: URL) async {
    await group("a side chat's page offers Send to the Orchestrator on the person's messages and each turn's answer, in place of Fork, and marks those sent") {
        let page = SideChatPage(folder: folder)
        defer { page.close() }
        guard await page.load(["canSend": true, "sent": [2]]) else { return }
        // Rows: the question 2, the answer 3 and 5 (5 ends its turn), the question 6, the answer 7.
        let actions = await page.actions()
        check("each message of the person's and each turn's last answer has it, and no answer has Fork",
              actions == "Copy+Send to the Orchestrator |  | Copy+Send to the Orchestrator | Copy+Send to the Orchestrator | Copy+Send to the Orchestrator", actions)
        let marked = await js(page.view, "[...document.querySelectorAll('.note.sent')].map((n) => n.closest('article').querySelector('.bubble')?.textContent ?? '').join('|')") as? String
        check("the message sent is marked, and only it", marked == "What is #1264 waiting on?", marked ?? "(none)")
        // The brief is a folded line, not the person's words: no bubble, no Send to the Orchestrator, its text folded.
        let brief = await js(page.view, "(() => { const row = document.querySelector('.tool.wake'); return row ? [row.textContent.includes('pi² told the side chat how the project stands'), !!row.closest('article.user'), row.querySelectorAll('button[aria-label=\"Send to the Orchestrator\"]').length, document.body.textContent.includes('Working now: none.')].join('/') : 'none' })()") as? String
        check("the brief shows as its folded line, not as a message of the person's", brief == "true/false/0/false", brief ?? "(none)")

        page.posted.removeAll()
        _ = await js(page.view, "document.querySelectorAll('article.msg')[2].querySelector('button[aria-label=\"Send to the Orchestrator\"]').click(); true")
        _ = await js(page.view, "document.querySelectorAll('article.msg')[3].querySelector('button[aria-label=\"Send to the Orchestrator\"]').click(); true")
        _ = await until("the page posts them", { page.posted.count >= 2 })
        let sent = page.posted.map { "\($0["type"] ?? "")/\($0["entry"] ?? "")" }
        check("each names its entry, the answer by the last of its turn: the text is the app's to work out", sent == ["sendToOrchestrator/5", "sendToOrchestrator/6"], "\(sent)")

        // A right-click on a turn's first answer: the menu's `fileMenu`, then the message it is on.
        page.posted.removeAll()
        _ = await js(page.view, "document.querySelectorAll('article.msg')[1].querySelector('.md').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); true")
        _ = await until("the page posts the menu's messages", { page.posted.count >= 2 })
        let menu = page.posted.map { "\($0["type"] ?? "")/\($0["entry"] ?? "-")" }
        check("a right-click on an answer names it after fileMenu", menu == ["fileMenu/-", "messageMenu/3"], "\(menu)")
        page.posted.removeAll()
        _ = await js(page.view, "document.querySelector('.tool.wake')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); true")
        try? await Task.sleep(for: .milliseconds(200))
        check("on anything else, fileMenu alone", page.posted.map { $0["type"] as? String ?? "" } == ["fileMenu"], "\(page.posted)")
    }

    await group("a side chat read in the Archive sends nothing and has no Fork; any other conversation has Fork and no Send") {
        let archived = SideChatPage(folder: folder)
        defer { archived.close() }
        guard await archived.load(["canSend": false, "sent": []]) else { return }
        let actions = await archived.actions()
        check("put away: Copy alone", actions == "Copy |  | Copy | Copy | Copy", actions)
        archived.posted.removeAll()
        _ = await js(archived.view, "document.querySelectorAll('article.msg')[0].querySelector('.bubble').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); true")
        try? await Task.sleep(for: .milliseconds(200))
        check("and a right-click names no message", archived.posted.map { $0["type"] as? String ?? "" } == ["fileMenu"], "\(archived.posted)")

        let other = SideChatPage(folder: folder)
        defer { other.close() }
        guard await other.load(nil) else { return }
        let otherActions = await other.actions()
        check("another conversation: Fork, no Send", otherActions == "Copy |  | Copy+Fork from here | Copy | Copy+Fork from here", otherActions)
    }

    await group("the app reads Send to the Orchestrator and a message's menu from the page, by entry, and nothing else of them") {
        check("Send to the Orchestrator", SideChatAction(message: ["type": "sendToOrchestrator", "entry": 5]) == .sendToOrchestrator(entry: 5))
        check("a message's menu", SideChatAction(message: ["type": "messageMenu", "entry": 3]) == .messageMenu(entry: 3))
        check("not without an entry", SideChatAction(message: ["type": "sendToOrchestrator"]) == nil)
        check("not with a fraction", SideChatAction(message: ["type": "sendToOrchestrator", "entry": 5.5]) == nil)
        check("not with a Boolean", SideChatAction(message: ["type": "sendToOrchestrator", "entry": true]) == nil)
        check("not with text in place of an entry", SideChatAction(message: ["type": "sendToOrchestrator", "entry": "Do it"]) == nil)
        check("nor any other message", SideChatAction(message: ["type": "fork", "entry": 5]) == nil)
        // Apart from the messages every page posts, which the phone's page answers too: they are not among them.
        check("which are not the page's other messages", TranscriptAction(message: ["type": "sendToOrchestrator", "entry": 5]) == nil)
    }
}
