import Foundation

@main
struct CheckProjectCopyView {
    static func main() throws {
        let launch = try ProjectCopyView(show: "project:Demo project#now", hub: "conversation-folded")
        precondition(ProjectCopyView.launch == launch)
        precondition(launch.project == "Demo project" && launch.tab == .now && launch.hub == .conversationFolded)
        for tab in ["now", "teams", "work", "agents", "rules", "notes", "branches", "settings"] {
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
        try checkLiveLeadSelectors()
    }

    /// Compile the live parser and show case verbatim, with stand-ins for publishing and opening but no app window.
    private static func checkLiveLeadSelectors() throws {
        let app = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("app/Sources/pi2")
        let source = try String(contentsOf: app.appendingPathComponent("TestCopyControl.swift"), encoding: .utf8)
        let projectView = try String(contentsOf: app.appendingPathComponent("ProjectCopyView.swift"), encoding: .utf8)
        func between(_ start: String, and end: String) throws -> Substring {
            guard let first = source.range(of: start),
                  let last = source.range(of: end, range: first.upperBound..<source.endIndex) else {
                throw CocoaError(.fileReadCorruptFile, userInfo: [NSLocalizedDescriptionKey: "Cannot find the live show handler: \(start)"])
            }
            return source[first.upperBound..<last.lowerBound]
        }
        let parse = try between("\n\n        private enum LeadSelector {\n", and: "        private func leadPageResponse(")
        let show = try between("            case \"show\":\n", and: "            case \"expose\":")
        let driver = #"""
        \#(projectView)
        final class ShowAsked {
            static let shared = ShowAsked()
            var calls: [String] = []
            func ask(_ value: String) { calls.append("publish: \(value)") }
        }
        enum AgentSection { static func refusal(_ page: String) -> String? { nil } }
        enum SettingsLaunch { static func refusal(_ page: String) -> String? { nil } }
        struct Request {
            let show: String?
            var hub: String? = nil
            let page: String? = nil
            let id: Int? = nil
        }
        struct Control {
            private enum LeadSelector {
        \#(parse)
            func show(_ request: Request, dir: URL = URL(fileURLWithPath: "/")) -> [String: String]? {
        \#(show)
            }
            func recordProjectView(_ view: ProjectCopyView, source: String) -> [String: String] {
                ShowAsked.shared.calls.append("record: \(view.show ?? "") via \(source)")
                return [:]
            }
            func showProject(_ view: ProjectCopyView, dir: URL) -> [String: String]? {
                ShowAsked.shared.calls.append("project: \(view.project ?? "") #\(view.tab?.rawValue ?? "")")
                return nil
            }
            func leadPageResponse(project: String, name: String, hub: String?, dir: URL) -> [String: String]? {
                ShowAsked.shared.calls.append("lead: \(project) / \(name) / \(hub ?? "")")
                return nil
            }
            func showPage(_ page: String, dir: URL) -> [String: String]? { fatalError("unexpected page route") }
            func showConversation(_ id: Int, dir: URL) -> [String: String]? { fatalError("unexpected conversation route") }
        }
        func check(_ holds: Bool, _ message: String) {
            guard holds else {
                FileHandle.standardError.write(Data("FAIL: \(message)\n".utf8))
                exit(1)
            }
        }
        let control = Control(), recorded = ShowAsked.shared
        let teams = "project:p-123#teams"
        check(control.show(Request(show: teams)) == nil, "#teams must wait for project routing")
        check(recorded.calls == ["publish: \(teams)", "record: \(teams) via show", "project: p-123 #teams"],
              "#teams must be published, recorded and routed as a Teams tab")
        recorded.calls = []
        let badProject = "Give a project name or id before #lead:."
        let badLead = "Give a lead name after #lead:."
        for (selector, error) in [("project:#lead:Atlas", badProject), ("project: #lead:Atlas", badProject),
                                  ("project:p-123#lead:", badLead), ("project:p-123#lead:  ", badLead)] {
            check(control.show(Request(show: selector)) == ["error": error], "malformed lead selector \(selector.debugDescription) was not refused")
            check(recorded.calls.isEmpty, "malformed lead selector \(selector.debugDescription) was published or routed")
        }
        check(control.show(Request(show: "project:p-123#lead: Sample Lead ", hub: "both")) == nil, "a valid lead selector must wait for lead routing")
        check(recorded.calls == ["lead: p-123 / Sample Lead / both"], "a valid lead selector must route only to leadPageResponse")
        print("ok: live #teams publishes and routes; malformed #lead refuses before either; valid #lead routes only to the lead")
        """#
        let input = Pipe()
        let swift = Process()
        swift.executableURL = URL(fileURLWithPath: "/usr/bin/swift")
        swift.arguments = ["-D", "PI2_DEVELOPMENT", "-"]
        swift.standardInput = input
        try swift.run()
        input.fileHandleForWriting.write(Data(driver.utf8))
        try input.fileHandleForWriting.close()
        swift.waitUntilExit()
        guard swift.terminationStatus == 0 else { exit(1) }
    }
}
