import Foundation
import PiModels

/// Home's Teams destinations (35.8). A tree is not required to open Teams (T46); lead destinations wait for 36.
enum TeamsSearchEntries {
    static func matching(_ needle: String, projects: [ProjectRow], teams: TeamsEvent?,
                         development: Bool = TeamsShown.development) -> [HomeSearchCommand] {
        guard development, teams?.preview == true, !needle.isEmpty else { return [] }
        return HomeSearch.activeProjects(projects).compactMap { project in
            let title = String(localized: "\(project.name) › \(TeamsPhoneWords.title)")
            guard HomeSearch.hasWords(needle, in: title) else { return nil }
            return HomeSearchCommand(id: "project-\(project.id)-teams", title: title, icon: "person.3",
                                     action: .open(.teams(project: project.id)))
        }
    }

    @MainActor
    static func canOpen(_ id: String, in session: AppSession) -> Bool {
        guard let (project, _) = TeamsShown.screen(id, in: session) else { return false }
        // Archived hubs can still be opened elsewhere, but aren't Home search projects.
        return project.archivedAt == nil
    }
}
