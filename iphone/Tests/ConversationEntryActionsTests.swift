import Foundation
import PiModels
import Testing
import TranscriptKit
@testable import pi2

@MainActor
struct ConversationEntryActionsTests {
    private func context(chat: Bool, busy: Bool = false, archived: Bool = false) throws -> ConversationEntryContext {
        let state = try decode(ConversationState.self, """
        {"busy":\(busy),"archived":\(archived),"chat":\(chat),"tools":[],"queued":[],"compacting":false,
         "agent":{"access":"ask"},"usage":{"cost":0,"tokens":0},"context":{"used":0},
         "projectChanges":[{"id":8,"summary":"Added a rule","undone":false,"canUndo":true},
                           {"id":9,"summary":"Earlier rule","undone":true,"canUndo":false}],
         "versions":[{"after":null,"index":1,"count":3},{"after":2,"index":0,"count":2}]}
        """)
        let items = try decode([Item].self, """
        [{"id":1,"kind":"user","text":"Original words"},
         {"id":2,"kind":"assistant","text":"See bg-7","details":{"background":{"id":"bg-7"}},
          "toolCalls":[{"callId":"c1","name":"project_settings","arguments":{}}]},
         {"id":3,"kind":"tool","name":"bash","text":"started","details":{"background":{"id":"bg-1"}}},
         {"id":4,"kind":"tool","name":"background","text":"read","details":{"id":"bg-2"}},
         {"id":5,"kind":"marker","text":"ended","details":{"background":{"id":"bg-3"}}},
         {"id":6,"kind":"user","text":"","images":1},
         {"id":7,"kind":"tool","name":"project_settings","text":"Added a rule","callId":"c1","details":{"change":8}}]
        """)
        return .init(items: items, state: state)
    }

    @Test func onlyKnownTargetsOpenTheNativeSheetAndPageChoicesNeverReachIt() throws {
        let agent = try context(chat: false)
        let chat = try context(chat: true)
        let forgedModel = ModelRef(provider: "unoffered", modelId: "unoffered")
        let agentCases: [(TranscriptAction, ConversationPageResponse)] = [
            (.undo(change: 8), .openEntry(.undo(8))), (.undo(change: 9), .ignore),
            (.fork(entry: 2), .openEntry(.fork(2))), (.fork(entry: 1), .ignore),
            (.retry(entry: 2, model: nil), .ignore), (.edit(entry: 1, text: "forged"), .ignore),
            (.version(after: nil, index: 0), .ignore),
            (.output("bg-1"), .openEntry(.output("bg-1"))), (.output("bg-2"), .openEntry(.output("bg-2"))),
            (.output("bg-3"), .openEntry(.output("bg-3"))), (.output("bg-7"), .ignore),
        ]
        let chatCases: [(TranscriptAction, ConversationPageResponse)] = [
            (.fork(entry: 2), .ignore),
            (.retry(entry: 2, model: forgedModel), .openEntry(.retry(2))), (.retry(entry: 1, model: nil), .ignore),
            (.edit(entry: 1, text: "forged"), .openEntry(.edit(1))), (.edit(entry: 2, text: "forged"), .ignore),
            (.version(after: nil, index: 0), .openEntry(.versions(nil))),
            (.version(after: nil, index: 2), .openEntry(.versions(nil))),
            (.version(after: 2, index: 1), .openEntry(.versions(2))),
            (.version(after: nil, index: 1), .ignore), (.version(after: nil, index: 3), .ignore),
            (.version(after: 1, index: 1), .ignore),
        ]
        for (source, cases) in [(agent, agentCases), (chat, chatCases)] {
            for (action, expected) in cases {
                #expect(ConversationPagePolicy.response(to: action, subChats: [], items: source.items, state: source.state) == expected, "\(action)")
            }
        }
        guard case .edit(let item) = chat.target(.edit(1)) else { Issue.record("No editable message"); return }
        #expect(item.text == "Original words")
    }

    @Test func nativeChoicesUseTheExistingRequestsAndRoutes() async throws {
        let agent = try context(chat: false)
        let chat = try context(chat: true)
        let model = ModelRef(provider: "demo", modelId: "demo-2")
        let rows: [(ConversationEntryContext, ConversationEntryShortcut, ConversationEntryChoice, String?, [String: JSONValue], Route?)] = [
            (agent, .undo(8), .undo, "changes.undo", ["id": .number(8)], nil),
            (agent, .fork(2), .fork, "conversation.fork", ["id": .number(42), "entryId": .number(2)], .conversation(43)),
            (chat, .retry(2), .retry(nil), "conversation.retry", ["id": .number(42), "entryId": .number(2)], nil),
            (chat, .retry(2), .retry(model), "conversation.retry",
             ["id": .number(42), "entryId": .number(2), "model": .object(["provider": .string("demo"), "modelId": .string("demo-2")])], nil),
            (chat, .edit(1), .edit("Native edit"), "conversation.edit", ["id": .number(42), "entryId": .number(1), "text": .string("Native edit")], nil),
            (chat, .edit(6), .edit(""), "conversation.edit", ["id": .number(42), "entryId": .number(6), "text": .string("")], nil),
            (chat, .versions(nil), .step(-1), "conversation.version", ["id": .number(42), "after": .null, "index": .number(0)], nil),
            (chat, .versions(2), .step(1), "conversation.version", ["id": .number(42), "after": .number(2), "index": .number(1)], nil),
            (agent, .output("bg-3"), .output, nil, [:], .backgroundCommands(output: "bg-3")),
        ]
        for (source, shortcut, choice, method, params, route) in rows {
            let target = try #require(source.target(shortcut))
            let opened = OpenedConversationEntry(conversation: 42, shortcut: shortcut, target: target)
            var calls = 0
            let result = try await opened.perform(choice, in: source, reachable: true, models: [model]) { actualMethod, actualParams in
                calls += 1
                #expect(actualMethod == method)
                #expect(actualParams == params)
                return .object(["id": .number(43)])
            }
            #expect(result == route)
            #expect(calls == (method == nil ? 0 : 1))
            await #expect(throws: ConversationEntryRefusal.self) {
                try await opened.perform(choice, in: source, reachable: false, models: [model]) { _, _ in
                    Issue.record("An out-of-reach action tried to send")
                    return .null
                }
            }
        }
    }

    @Test func staleBusyArchivedAndInvalidChoicesNeverSend() async throws {
        let agent = try context(chat: false)
        let chat = try context(chat: true)
        let busy = try context(chat: true, busy: true)
        let archived = try context(chat: false, archived: true)
        let unoffered = ModelRef(provider: "old", modelId: "old")
        let checks: [(ConversationEntryContext, ConversationEntryContext, ConversationEntryShortcut, ConversationEntryChoice)] = [
            (agent, chat, .fork(2), .fork), (agent, archived, .fork(2), .fork),
            (agent, .init(), .undo(8), .undo), (agent, .init(), .output("bg-1"), .output),
            (chat, busy, .versions(nil), .step(1)), (chat, chat, .versions(2), .step(-1)),
            (chat, chat, .retry(2), .retry(unoffered)),
            (chat, chat, .edit(1), .edit(" \n ")),
            (chat, chat, .edit(1), .edit(String(repeating: "é", count: 524_289))),
        ]
        for (before, after, shortcut, choice) in checks {
            let target = try #require(before.target(shortcut))
            let opened = OpenedConversationEntry(conversation: 42, shortcut: shortcut, target: target)
            await #expect(throws: ConversationEntryRefusal.self) {
                try await opened.perform(choice, in: after, reachable: true, models: []) { _, _ in
                    Issue.record("An unavailable action tried to send")
                    return .null
                }
            }
        }
    }

    @Test func actualTranscriptEditAndUndoAreOnlyLinksAndCanBeOpenedAgain() async throws {
        let folder = try #require(TranscriptPage.folder)
        let chat = try context(chat: true)
        let bridge = ConversationPageBridge()
        let view = bridge.makeView(folder: folder)
        defer { view.close() }
        var opened: [ConversationEntryShortcut] = []
        bridge.openEntry = { opened.append($0) }
        bridge.show(ConversationPageContent(conversationID: 42, items: chat.items, earlier: 0, state: chat.state,
                                            names: .init(conversationId: 42, agentName: "", mcp: [:], agents: [], apps: [:])))
        let deadline = Date(timeIntervalSinceNow: 300)
        var clicked = false
        while !clicked && Date() < deadline {
            if view.isReady {
                clicked = try await view.callAsyncJavaScript("""
                    const edit = document.querySelector('.msg.user button[aria-label="Edit"]');
                    const undo = document.querySelector('.undo-button');
                    if (!edit || !undo) return false;
                    edit.click();
                    undo.click();
                    undo.click();
                    return true;
                    """, contentWorld: .page) as? Bool == true
            }
            if !clicked { try await Task.sleep(for: .milliseconds(20)) }
        }
        try #require(clicked)
        while opened.count < 3 && Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        #expect(opened == [.edit(1), .undo(8), .undo(8)])
        #expect(try await view.callAsyncJavaScript("return !!document.querySelector('.edit-field')", contentWorld: .page) as? Bool == false)
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }
}
