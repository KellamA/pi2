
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

/// The three lines and badge both kinds of row draw. The top team is not a `TeamRow`.
protocol TeamsRowPresentation {
    var name: String { get }
    var color: String? { get }
    var indent: Int { get }
    var marks: [String] { get }
    var activity: String { get }
    var spend: String { get }
    var badge: Int? { get }
    var spoken: String { get }
}

/// One lead's row of the Teams screen (35.3), in the wire's tree order.
struct TeamsScreenRow: Identifiable, Equatable, TeamsRowPresentation {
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

/// The top row reads its identity from `projects`, not from a synthetic team or the first lead in the tree.
struct TeamsOrchestratorRow: Equatable, TeamsRowPresentation {
    let conversation: Int?
    let color: String?
    let working: Int
    let needs: Int
    private let paused: Bool
    private let held: String?

    var name: String { TeamWords.orchestrator }
    var indent: Int { 0 }
    var marks: [String] { paused ? ["paused"] : [] }
    var state: String { TeamWords.state(pausedBy: paused ? "person" : nil, working: working > 0, needs: needs > 0, held: held) }
    var activity: String { working == 0 ? state : paused ? "\(state) · \(working) working" : "\(working) working" }
    var spend: String { TeamWords.noSpend }
    var badge: Int? { needs > 0 ? needs : nil }
    var spoken: String { "\(name), \(state), \(needs) need you, \(working) working" }
    var route: Route? { conversation.map(Route.conversation) }

    init(project: ProjectRow, tree: TeamsRow, color: String?, activity: [ActivityRun], needs: [NeedItem], holds: [WakeHold]) {
        conversation = project.conversation
        self.color = color
        paused = tree.topPaused == true
        guard let current = project.conversation else {
            working = 0
            self.needs = 0
            held = nil
            return
        }
        // The current conversation is evidence even before pins or card frames are sent. Other unpinned runs and
        // unframed needs remain project-level readings: sharing a root or runs-as agent does not identify the top team.
        working = activity.contains {
            $0.conversationId == current && $0.status == "working" && $0.chat != true && $0.teamId == nil &&
                ($0.projectId == nil || $0.projectId == project.id)
        } ? 1 : 0
        self.needs = Set(needs.lazy.filter {
            $0.conversationId == current && $0.askedIn == nil && ($0.projectId == nil || $0.projectId == project.id)
        }.map(\.id)).count
        held = holds.lazy.filter { $0.conversationId == current }.compactMap { hold in
            TeamWords.hold(hold) { Date(timeIntervalSince1970: $0 / 1000).formatted(.dateTime.hour().minute()) }
        }.first
    }

    /// The caller already holds the visible tree. A missing project event supplies no Orchestrator to show or open.
    @MainActor
    static func read(_ projectID: String, tree: TeamsRow, engine: EngineSession<MessageField>) -> Self? {
        guard let project = engine.hubProject(projectID) else { return nil }
        return Self(project: project, tree: tree, color: engine.agent(project.orchestratorId)?.color,
                    activity: engine.activity, needs: engine.needs, holds: engine.wakeHolds)
    }
}

/// Actions for the row as drawn (35.4). Read the live tree again before acting so an open menu cannot follow a
/// replaced lead or stop a different conversation. The lead's page is only a placeholder until 36.
@MainActor
struct TeamsRowCommands {
    struct Stop {
        let conversation: Int
        let since: Double
        let channel: any EngineTransport
    }

    let row: TeamsScreenRow
    let projectID: String
    let session: AppSession
    var attachedNow: (@MainActor () -> Bool)? = nil
    var development = TeamsShown.development

    private var currentTeam: TeamRow? {
        TeamsShown.project(projectID, in: session, development: development)?.activeTeams.first {
            $0.id == row.id && $0.projectId == projectID && $0.lead == row.overview.team.lead && $0.conversation == row.conversation
        }
    }

    var openConversation: Route? {
        currentTeam?.conversation.map(Route.conversation)
    }

    var stopOffer: Stop? {
        guard let run = workingRun, let channel else { return nil }
        return Stop(conversation: run.conversationId, since: run.since, channel: channel)
    }

    func stop(_ offer: Stop) async -> String? {
        guard let run = workingRun, run.conversationId == offer.conversation, run.since == offer.since else { return nil }
        guard channel === offer.channel else { return ConversationMenuRequests.notOnItsConnection }
        return await HubRequests.stop(session.engine, conversation: offer.conversation)
    }

    private var channel: (any EngineTransport)? {
        guard TeamsShown.reachesTheMac(session), attachedNow?() ?? true else { return nil }
        return ConversationMenuRequests.channel(in: session)
    }

    private var workingRun: ActivityRun? {
        guard let team = currentTeam, team.paused == nil, let conversation = team.conversation else { return nil }
        return session.engine.activity.first {
            // A worker or sub-chat may share the team or the root, but must never enable Stop for the lead.
            $0.conversationId == conversation && $0.status == "working" && $0.limit == nil && $0.chat != true &&
                ($0.projectId == nil || $0.projectId == projectID)
        }
    }
}
