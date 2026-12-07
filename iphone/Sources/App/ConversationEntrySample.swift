#if DEBUG
import Foundation
import PiModels

/// Only for drawing transcript shortcuts and sheets on the simulator. Sample entries never send their requests.
enum ConversationEntrySample: String {
    case agent, chat, undo, fork, retry, edit, versions, output

    static var current: Self? {
        ProcessInfo.processInfo.environment["PI2_ENTRY_ACTIONS_SAMPLE"].flatMap(Self.init(rawValue:))
    }

    var shortcut: ConversationEntryShortcut? {
        switch self {
        case .agent, .chat: nil
        case .undo: .undo(1)
        case .fork: .fork(135_702)
        case .retry: .retry(135_702)
        case .edit: .edit(135_701)
        case .versions: .versions(nil)
        case .output: .output("bg-1")
        }
    }

    private var isChat: Bool {
        switch self {
        case .chat, .retry, .edit, .versions: true
        default: false
        }
    }

    static func content(_ content: ConversationPageContent) -> ConversationPageContent {
        guard let sample = current, var state = content.state else { return content }
        var shown = content
        state.chat = sample.isChat
        state.sideChat = nil
        state.versions = sample.isChat ? decode(#"[{"after":null,"index":1,"count":3}]"#, as: [VersionPoint].self) : nil
        state.projectChanges = sample.isChat ? nil : decode(#"[{"id":1,"summary":"Added the rule ‘Run the formatter before committing’","undone":false,"canUndo":true}]"#, as: [ProjectChangeLine].self)
        shown.state = state
        shown.earlier = 0
        shown.older = .none
        shown.items = decode("""
        [{"id":135701,"kind":"user","text":"Could you outline the next steps for the demo?"},
         {"id":135702,"kind":"assistant","text":"I’ll start with a short walkthrough, then leave time for questions."}]
        """, as: [Item].self) ?? []
        if !sample.isChat {
            shown.items[1].toolCalls = [.init(callId: "sample-rule", name: "project_settings", arguments: .object([:]))]
            shown.items += decode("""
            [{"id":135703,"kind":"tool","name":"project_settings","callId":"sample-rule","text":"Added a rule","details":{"change":1}},
             {"id":135704,"kind":"marker","text":"Preview build ended","details":{"background":{"id":"bg-1"}}}]
            """, as: [Item].self) ?? []
        }
        return shown
    }

    private static func decode<T: Decodable>(_ json: String, as type: T.Type) -> T? {
        try? JSONDecoder().decode(type, from: Data(json.utf8))
    }
}
#endif
