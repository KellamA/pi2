
import EngineKit
import Foundation
import PiModels

/// What the phone shows of teams, read from the session's client as the Mac's scaffold reads it (`TeamsSidebar.swift`):
/// the `teams` event and nothing else of it, never a reply. Nothing of teams shows in a Release build until pieces 41 to
/// 43 have merged (T67): a Release build is the one without `DEBUG` (`BuildInfo.isDebug`), the phone's way of telling a
/// development build, as the Mac's is `PI2_DEVELOPMENT`. The demo's recording holds no `teams` event (T68: its teams come
/// with piece 41), so it shows nothing either; nor does a Mac that sends none.
@MainActor
enum TeamsShown {
    /// Whether this build may show teams at all. Tests pass their own.
    static let development = BuildInfo.isDebug

    /// The last `teams` event, kept copy included, or nil where teams show nothing: a Release build, or no event.
    static func event(in session: AppSession, development: Bool = development) -> TeamsEvent? {
        guard development else { return nil }
        return session.engine.teams
    }

    /// A project's tree, only while the preview is on and the project has a live team (`TeamsEvent.visibleProject`).
    static func project(_ id: String, in session: AppSession, development: Bool = development) -> TeamsRow? {
        event(in: session, development: development)?.visibleProject(id)
    }

    /// Whether a request teams add may be sent now: only on the live channel to the Mac, never from the kept copy or
    /// to the Outbox (iphone.md 4.6, T57).
    static func reachesTheMac(_ session: AppSession) -> Bool {
        guard session.engine.status == .connected else { return false }
        if case .connected = session.connection { return true }
        return false
    }
}

/// One lead's row of the Teams screen (35.3), in the wire's tree order.
struct TeamsScreenRow: Identifiable, Equatable {
    let overview: TeamOverview
    /// The lead agent's colour, for its mark.
    let color: String?

    var id: String { overview.id }
    /// Confirmed name, then the lead agent's, then the id cut to "t-" and six characters; never "Lead" (T44).
    var name: String { overview.name }
    var level: Int { overview.team.level }
    /// One step in for each level below the top.
    var indent: Int { max(overview.indentLevel - 1, 0) }
    var marks: [String] { TeamsPhoneWords.marks(overview) }
    var state: String { TeamsPhoneWords.state(overview) }
    var activity: String { TeamsPhoneWords.activity(overview) }
    var spend: String { TeamsPhoneWords.noSpend }
    /// The needs-you count, a number in a badge; nil with none.
    var badge: Int? { overview.needs > 0 ? overview.needs : nil }
    var spoken: String { TeamsPhoneWords.spoken(overview) }
    /// The lead's current conversation, which the row opens; a row without one is not tappable.
    var conversation: Int? { overview.team.conversation }

    @MainActor
    static func rows(_ project: TeamsRow, engine: EngineSession<MessageField>) -> [TeamsScreenRow] {
        TeamOverview.rows(project, agentName: { engine.agent($0)?.name }, activity: engine.activity, needs: engine.needs)
            .map { TeamsScreenRow(overview: $0, color: engine.agent($0.team.lead)?.color) }
    }
}
