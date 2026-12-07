import Foundation

#if PI2_DEVELOPMENT
/// The project selection handed to a development app. Keep selection separate from the view that will draw it (#470 on).
struct ProjectCopyView: Encodable, Equatable {
    enum Hub: String, Encodable { case both, conversationFolded = "conversation-folded", boardFolded = "board-folded" }
    enum Tab: String, Encodable { case now, teams, work, agents, rules, notes, branches, settings }

    let show: String?
    let project: String?
    let tab: Tab?
    let agent: String?
    let hub: Hub?
    /// `side-chat`: the project's side chat in its pane, asked of the engine with `sideChat.open` (#1271); or
    /// `side-chat:<id>`: that conversation shown in the side chat's pane in its place, a stand-in for checking the pane
    /// on an engine that has no side chat (development builds only, as all of this is). Nil when not asked for.
    let sideChat: String?

    var opensSideChat: Bool { sideChat != nil }
    var sideChatStandIn: Int? { sideChat.flatMap { $0.hasPrefix("side-chat:") ? Int($0.dropFirst("side-chat:".count)) : nil } }

    static let launch = try? ProjectCopyView(
        show: ProcessInfo.processInfo.environment["PI2_SHOW"], hub: ProcessInfo.processInfo.environment["PI2_HUB"]
    )

    static func reserves(_ value: String) -> Bool { value == "dashboard" || value.hasPrefix("project:") }

    enum Invalid: String, LocalizedError {
        case project = "Give a project name or id after project:."
        case tab = "Use #now, #teams, #work, #agents, #rules, #notes, #branches, #settings, #agent:<name>, #side-chat or #side-chat:<id>."
        case hub = "Use both, conversation-folded or board-folded for the hub."
        var errorDescription: String? { rawValue }
    }

    init(show value: String?, hub fold: String?) throws {
        show = value.flatMap { Self.reserves($0) ? $0 : nil }
        hub = fold.flatMap(Hub.init(rawValue:))
        if fold != nil, hub == nil { throw Invalid.hub }
        if let show, show.hasPrefix("project:") {
            let parts = show.dropFirst("project:".count).split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
            guard let name = parts.first, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw Invalid.project }
            project = String(name)
            if parts.count > 1, parts[1] == "side-chat" || parts[1].hasPrefix("side-chat:") {
                if parts[1].hasPrefix("side-chat:") {
                    guard let id = Int(parts[1].dropFirst("side-chat:".count)), id > 0 else { throw Invalid.tab }
                }
                sideChat = String(parts[1])
            } else {
                sideChat = nil
            }
            if parts.count == 1 || sideChat != nil {
                tab = nil
                agent = nil
            } else if parts[1].hasPrefix("agent:"), !parts[1].dropFirst("agent:".count).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                tab = nil
                agent = String(parts[1].dropFirst("agent:".count))
            } else if let chosen = Tab(rawValue: String(parts[1])) {
                tab = chosen
                agent = nil
            } else {
                throw Invalid.tab
            }
        } else {
            project = nil
            tab = nil
            agent = nil
            sideChat = nil
        }
    }
}
#endif
