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

    /// Run the live handler up to project routing, with a recording stand-in for ShowAsked and no app window.
    /// Compiling those lines verbatim lets this check see publication even if the project parser would later refuse.
    private static func checkLiveLeadSelectors() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("app/Sources/pi2/TestCopyControl.swift")
        let source = try String(contentsOf: file, encoding: .utf8)
        func between(_ start: String, and end: String) throws -> Substring {
            guard let first = source.range(of: start),
                  let last = source.range(of: end, range: first.upperBound..<source.endIndex) else {
                throw CocoaError(.fileReadCorruptFile, userInfo: [NSLocalizedDescriptionKey: "Cannot find the live show handler: \(start)"])
            }
            return source[first.upperBound..<last.lowerBound]
        }
        let parse = try between("        // #teams keeps using ProjectCopyView's existing tab. A lead page has no route until the finish.\n",
                                and: "        /// The answer to a request")
        let show = try between("            case \"show\":\n", and: "                if request.show != nil || request.hub != nil {")
        let driver = #"""
        import Foundation
        final class ShowAsked {
            static let shared = ShowAsked()
            var published: [String] = []
            func ask(_ value: String) { published.append(value) }
        }
        enum AgentSection { static func refusal(_ page: String) -> String? { nil } }
        enum SettingsLaunch { static func refusal(_ page: String) -> String? { nil } }
        struct Request {
            let show: String?
            let page: String? = nil
            let id: Int? = nil
        }
        enum Control {
        \#(parse)
            static func beginShow(_ request: Request) -> [String: String]? {
        \#(show)
                return nil
            }
        }
        func check(_ holds: Bool, _ message: String) {
            guard holds else {
                FileHandle.standardError.write(Data("FAIL: \(message)\n".utf8))
                exit(1)
            }
        }
        let teams = "project:p-123#teams"
        check(Control.beginShow(Request(show: teams)) == nil, "#teams must continue to project routing")
        check(ShowAsked.shared.published == [teams], "#teams must still be published")
        let lead = Control.beginShow(Request(show: "project:p-123#lead:Sample Lead"))
        check(lead?["result"] == "Parsed a lead page selector; nothing opened", "a valid lead selector must be parse-only")
        check(ShowAsked.shared.published == [teams], "the valid lead selector was published")
        for selector in ["project:#lead:Atlas", "project: #lead:Atlas", "project:p-123#lead:", "project:p-123#lead:  "] {
            let response = Control.beginShow(Request(show: selector))
            check(ShowAsked.shared.published == [teams], "malformed lead selector \(selector.debugDescription) was published")
            check(response?["error"] != nil, "malformed lead selector \(selector.debugDescription) was not refused before routing")
        }
        print("ok: live #teams reaches routing; valid and malformed #lead selectors never publish")
        """#
        let input = Pipe()
        let swift = Process()
        swift.executableURL = URL(fileURLWithPath: "/usr/bin/swift")
        swift.arguments = ["-"]
        swift.standardInput = input
        try swift.run()
        input.fileHandleForWriting.write(Data(driver.utf8))
        try input.fileHandleForWriting.close()
        swift.waitUntilExit()
        guard swift.terminationStatus == 0 else { exit(1) }
    }
}
