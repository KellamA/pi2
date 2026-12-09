import SwiftUI

enum TeamEditStart: Hashable, Sendable {
    case make(TeamEditTemplate)
    case makeFrom(String)
    case edit
    case join
    case proposal(String)
}

enum TeamEditTemplate: String, Hashable, Sendable {
    case watcher, lead, blank
}

/// A new or existing team's editor (37).
struct TeamEditView: View {
    let projectID: String
    let teamID: String?
    let start: TeamEditStart

    var body: some View {
        TeamEntryPlaceholder(screen: "Team Editor", issue: 1407)
    }
}

/// Until the entry bodies are built, the placeholder has only fixed copy, never names from the Mac.
struct TeamEntryPlaceholder: View {
    let screen: String
    let issue: Int
    var development = TeamsShown.development

    @Environment(AppSession.self) private var session

    var body: some View {
        if TeamsShown.event(in: session, development: development)?.preview == true {
            FeaturePlaceholder(screen: screen, issue: issue)
        }
    }
}
