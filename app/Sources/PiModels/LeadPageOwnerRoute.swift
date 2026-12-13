import Foundation

package extension LeadPageRoute {
    enum Entry { case name, menu, row }
    enum Target: Equatable { case page, conversation(Int) }

    func target(_ entry: Entry, preview: Bool, in project: TeamsRow?) -> Target? {
        guard case .page(let team) = destination(preview: preview, in: project) else { return nil }
        switch entry {
        case .name, .menu: return .page
        case .row: return team.conversation.map(Target.conversation)
        }
    }

    enum NameChoice: Equatable { case page(LeadPageRoute), missing, ambiguous }

    static func named(_ name: String, projectID: String, preview: Bool, in project: TeamsRow?,
                      agentName: (String) -> String?) -> NameChoice {
        guard preview, let project else { return .missing }
        let matches = project.activeTeams.filter {
            $0.projectId == projectID && TeamWords.name(of: $0, leadName: agentName($0.lead))
                .caseInsensitiveCompare(name) == .orderedSame
        }
        guard matches.count <= 1 else { return .ambiguous }
        return matches.first.map { .page(Self(projectID: projectID, teamID: $0.id)) } ?? .missing
    }

    func isDrawn(_ drawn: Self?, preview: Bool, in project: TeamsRow?) -> Bool {
        drawn == self && target(.name, preview: preview, in: project) == .page
    }

    struct Return: Equatable {
        package let toNow: Bool
        package let notice: String?
    }

    /// A last tombstone isn't visible as a board row, but still explains the return to Now.
    func returnFromPage(preview: Bool, visible: TeamsRow?, record: TeamsRow?) -> Return? {
        let last = record.flatMap { $0.activeTeams.isEmpty ? $0 : nil }
        switch destination(preview: preview, in: visible ?? last) {
        case .page: return nil
        case .now: return Return(toNow: true, notice: nil)
        case .teams(let words): return Return(toNow: visible == nil, notice: words)
        }
    }
}
