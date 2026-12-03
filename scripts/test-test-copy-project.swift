import Foundation

@main
struct CheckProjectCopyView {
    static func main() throws {
        let launch = try ProjectCopyView(show: "project:Demo project#now", hub: "conversation-folded")
        precondition(ProjectCopyView.launch == launch)
        precondition(launch.project == "Demo project" && launch.tab == .now && launch.hub == .conversationFolded)
        for tab in ["now", "work", "agents", "rules", "notes", "branches", "settings"] {
            let view = try ProjectCopyView(show: "project:p-123#\(tab)", hub: "both")
            precondition(view.project == "p-123" && view.tab?.rawValue == tab && view.hub == .both && view.agent == nil)
        }
        let project = try ProjectCopyView(show: "project:Demo project", hub: nil)
        precondition(project.project == "Demo project" && project.hub == nil && project.tab == nil)
        let agent = try ProjectCopyView(show: "project:p-123#agent:Sample Agent", hub: "board-folded")
        precondition(agent.agent == "Sample Agent" && agent.hub == .boardFolded && agent.tab == nil)
        // The side chat's pane (#1271): asked of the engine, or a conversation standing in for it.
        let side = try ProjectCopyView(show: "project:Demo project#side-chat", hub: "board-folded")
        precondition(side.opensSideChat && side.sideChatStandIn == nil && side.tab == nil && side.agent == nil && side.project == "Demo project")
        let standIn = try ProjectCopyView(show: "project:p-123#side-chat:42", hub: nil)
        precondition(standIn.opensSideChat && standIn.sideChatStandIn == 42 && standIn.tab == nil)
        precondition(!project.opensSideChat && !agent.opensSideChat)
        let sideWire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(standIn)) as? [String: String]
        precondition(sideWire == ["show": "project:p-123#side-chat:42", "project": "p-123", "sideChat": "side-chat:42"])
        let dashboard = try ProjectCopyView(show: "dashboard", hub: nil)
        precondition(dashboard.show == "dashboard" && dashboard.project == nil)
        let page = try ProjectCopyView(show: "activity", hub: nil)
        precondition(page.show == nil)
        for value in ["project:", "project: #now", "project:p-123#", "project:p-123#bogus", "project:p-123#agent:", "project:p-123#side-chat:", "project:p-123#side-chat:x", "project:p-123#side-chat:0", "project:p-123#side-chats"] {
            precondition((try? ProjectCopyView(show: value, hub: nil)) == nil)
        }
        precondition((try? ProjectCopyView(show: "project:p-123", hub: "invalid")) == nil)
        let wire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(agent)) as? [String: String]
        precondition(wire == ["show": "project:p-123#agent:Sample Agent", "project": "p-123", "agent": "Sample Agent", "hub": "board-folded"])
        print("ok: app reads PI2_SHOW and PI2_HUB and encodes a parsed project view")
    }
}
