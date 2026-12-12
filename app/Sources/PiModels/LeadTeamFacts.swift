/// Read-only words for 29.2–3. The event is the source of placement; these labels confer no authority.
public enum LeadTeamFacts {
    public static func job(team: TeamRow, lead: AgentProfile?) -> String? {
        guard let lead, lead.id == team.lead, lead.projectId == team.projectId, lead.removedAt == nil else { return nil }
        return lead.instructions
    }

    /// Edit changes the page, not the profile. Use the live team and profile, not the row the button was drawn with.
    public static func edit(preview: Bool, route: LeadPageRoute, in project: TeamsRow?,
                            agent: (String) -> AgentProfile?, open: (String, String) -> Void) {
        guard case .page(let team) = route.destination(preview: preview, in: project),
              job(team: team, lead: agent(team.lead)) != nil else { return }
        open(team.lead, route.projectID)
    }

    public enum Part: Equatable, Sendable {
        case plain(String), agentName(String)

        public var text: String {
            switch self { case .plain(let text), .agentName(let text): text }
        }
    }

    public struct Line: Sendable {
        public let parts: [Part]
        public var text: String { parts.map(\.text).joined() }
        public var spoken: String {
            parts.map { part in
                if case .agentName(let name) = part { return "in \(name)'s words, \(name)" }
                return part.text
            }.joined()
        }
    }

    public static func rows(team: TeamRow, project: TeamsRow, name: (String) -> String?) -> [String] {
        lines(team: team, project: project, name: name, folderName: { $0 }).map(\.text)
    }

    public static func lines(team: TeamRow, project: TeamsRow, name: (String) -> String?,
                             folderName: (String) -> String) -> [Line] {
        let teams = project.activeTeams.filter { $0.projectId == team.projectId }
        func teamRow(_ id: String) -> TeamRow? { teams.first { $0.id == id } }
        func teamName(_ id: String) -> Part? {
            if id == team.projectId { return .plain(TeamWords.orchestrator) }
            guard let row = teamRow(id) else { return nil }
            let lead = name(row.lead)
            let words = TeamWords.name(of: row, leadName: lead)
            return row.confirmedName == nil && lead != nil ? .agentName(words) : .plain(words)
        }
        var lines: [Line] = []
        func add(_ parts: [Part]) { lines.append(Line(parts: parts)) }
        func list(_ parts: [Part]) -> [Part] {
            parts.enumerated().flatMap { $0.offset == 0 ? [$0.element] : [.plain(", "), $0.element] }
        }

        let folder = team.folderNow.map { folderName($0) + (team.folder == nil ? " (the folder above)" : "") }
        add([.plain("Folder: \(folder ?? "No folder")")])

        let owner = listOwner(team, teams: teams)
        let ownerName = owner.flatMap(teamName)
        let id = team.listNow
        let listName: [Part]
        if id.hasPrefix("gh:") { listName = [.plain(String(id.dropFirst(3)))] }
        else if id == "pi2:\(team.projectId)", owner == team.projectId { listName = [.plain("Project list")] }
        else if id.hasPrefix("pi2:") {
            if let ownerName, owner != team.id { listName = [ownerName, .plain(" · kept by pi²")] }
            else { listName = [.plain("Kept by pi²")] }
        } else { listName = [.plain(id)] }
        add([.plain("Work list: ")] + listName + (ownerName.map { [.plain(" ("), $0, .plain("'s)")] }
                                                  ?? [.plain(" (owner unavailable)")]))

        if team.watcher != nil { add([.plain("A watcher has no agents.")]) }
        else {
            let members = project.members.keys.filter { $0 != team.lead && project.members[$0] == team.id }
            let names = members.compactMap(name).sorted()
            if members.isEmpty { add([.plain("Agents: none yet")]) }
            else {
                let missing: [Part] = names.count < members.count ? [.plain("agent names unavailable")] : []
                add([.plain("Agents: ")] + list(names.map(Part.agentName) + missing))
            }
        }

        for file in team.sharedFiles ?? [] {
            let readers = file.readers.map { teamName($0) ?? .plain("unknown reader") }
            let path = Part.plain("Shared files: \(file.path)")
            add(readers.isEmpty ? [path] : [path, .plain(" with ")] + list(readers))
        }
        if let incoming = team.sharedWithYou {
            for file in incoming {
                add([.plain("\(file.path), shared by "), teamName(file.ownerTeam) ?? .plain("an unknown team")])
            }
        } else { add([.plain("Incoming shared files are not available.")]) }
        return lines
    }

    private static func listOwner(_ team: TeamRow, teams: [TeamRow]) -> String? {
        let list = team.listNow
        var seen: Set<String> = []
        var row = team
        while row.listNow == list, seen.insert(row.id).inserted {
            // Join keeps the source project's exact local list id, not pi2:<new team id>.
            if let owned = row.ownedListId, owned == list { return row.id }
            switch row.list {
            case .named("own"): return row.ownedListId == nil && list == "pi2:\(row.id)" ? row.id : nil
            case .repository(let repo): return list.lowercased() == "gh:\(repo.owner)/\(repo.name)".lowercased() ? row.id : nil
            case .named("above"):
                if row.above == team.projectId {
                    return list == "pi2:\(team.projectId)" || list.hasPrefix("gh:") ? team.projectId : nil
                }
                guard let above = teams.first(where: { $0.id == row.above }) else { return nil }
                row = above
            default: return nil
            }
        }
        return nil
    }
}
