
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
    nonisolated static let development = BuildInfo.isDebug

    /// The last `teams` event, kept copy included, or nil where teams show nothing: a Release build, or no event.
    static func event(in session: AppSession, development: Bool = development) -> TeamsEvent? {
        guard development else { return nil }
        return session.engine.teams
    }

    /// The Teams screen belongs to a visible hub, even before the `teams` event has an entry for it (T46).
    static func screen(_ id: String, in session: AppSession, development: Bool = development) -> (project: ProjectRow, teams: TeamsEvent)? {
        guard let teams = event(in: session, development: development), teams.preview,
              let project = session.engine.hubProject(id) else { return nil }
        return (project, teams)
    }

    /// Lead actions and Now still need a live team in the visible project.
    static func project(_ id: String, in session: AppSession, development: Bool = development) -> TeamsRow? {
        screen(id, in: session, development: development)?.teams.visibleProject(id)
    }

    /// Whether a request teams add may be sent now: only on the live channel to the Mac, never from the kept copy or
    /// to the Outbox (iphone.md 4.6, T57).
    static func reachesTheMac(_ session: AppSession) -> Bool {
        guard session.engine.status == .connected else { return false }
        if case .connected = session.connection { return true }
        return false
    }
}

/// The rows of 35.3: the Orchestrator from the visible project, and leads from the wire tree, if there is one.
@MainActor
struct TeamsScreenReading {
    let tree: TeamsRow?
    let orchestrator: TeamsOrchestratorRow
    let leads: [TeamsScreenRow]

    init?(_ projectID: String, in session: AppSession, development: Bool = TeamsShown.development) {
        guard let (project, teams) = TeamsShown.screen(projectID, in: session, development: development) else { return nil }
        let tree = teams.visibleProject(projectID)
        self.tree = tree
        let work = TeamsWorkReading(project: project, tree: tree, engine: session.engine)
        orchestrator = TeamsOrchestratorRow.read(project, topPaused: teams.projects[projectID]?.topPaused,
                                                 engine: session.engine, work: work)
        leads = tree.map { TeamsScreenRow.rows($0, engine: session.engine, work: work) } ?? []
    }
}

/// The "Its work" part of 28.6 / 35.3. Only an owner gets counts; a sharer needs an unbroken path to that owner.
struct TeamsWorkReading {
    let top: String?
    private let leads: [String: String]

    subscript(teamID: String) -> String? { leads[teamID] }

    @MainActor
    init(project: ProjectRow, tree: TeamsRow?, engine: EngineSession<MessageField>) {
        self.init(project: project, tree: tree, work: engine.extras["work"], github: engine.extras["github"],
                  agentName: { engine.agent($0)?.name })
    }

    private init(project: ProjectRow, tree: TeamsRow?, work: JSONValue?, github: JSONValue?, agentName: (String) -> String?) {
        let topList = project.repository.map { "gh:\($0.owner)/\($0.name)" } ?? "pi2:\(project.id)"
        let teams = Dictionary(grouping: (tree?.activeTeams ?? []).filter { $0.projectId == project.id && $0.id != project.id }, by: \.id)
        var claims = [Self.identity(topList): [project.id]]
        for team in teams.values.joined() where team.watcher == nil {
            if let list = Self.claim(team) { claims[Self.identity(list), default: []].append(team.id) }
        }

        func summary(_ list: String, owner: String) -> String? {
            let isTop = owner == project.id
            if list.hasPrefix("pi2:") {
                guard let raw = isTop ? work?["projects"]?[project.id] : work?["lists"]?[list] else { return nil }
                let model: ProjectWork?
                if isTop {
                    guard Self.safeLegacyItems(raw) else { return nil }
                    model = ProjectWork(raw)
                } else { model = WorkLists(Self.scopedList(raw, list)).lists?[list] }
                guard let items = model?.items, let states = Self.states(raw, items: items) else { return nil }
                return Self.counts(states.values)
            }
            guard let raw = isTop ? github?["projects"]?[project.id] : github?["lists"]?[list],
                  raw["state"] == .string("ok"), case .number(let readAt)? = raw["readAt"],
                  readAt.isFinite, readAt > 0 else { return nil }
            // A queued or kept event for the old attachment is not evidence about the new repository.
            if isTop || raw["repository"] != nil {
                guard let repo = raw["repository"], let owner = repo["owner"]?.stringValue, let name = repo["name"]?.stringValue,
                      Self.identity("gh:\(owner)/\(name)") == Self.identity(list) else { return nil }
            }
            let model: GitHubWork
            if isTop {
                guard Self.safeLegacyItems(raw["issues"]), raw["pulls"]?.arrayValue?.allSatisfy({
                    Self.validID($0["number"]) && Self.validOptionalID($0["openedBy"]?["conversationId"]) && Self.validOptionalID($0["work"])
                }) == true else { return nil }
                model = GitHubWork(raw)
            } else {
                guard let listing = GitHubWorkLists(Self.scopedList(raw, list)).lists?[list], listing.projectId == project.id else { return nil }
                model = listing.work
            }
            guard let issues = Self.states(raw["issues"], items: model.issues),
                  let pulls = Self.states(raw["pulls"], ids: model.pulls.map(\.number), states: model.pulls.map(\.state),
                                          idKey: "number", known: ["open", "merged", "closed"]) else { return nil }
            return Self.counts(issues.values) + " · \(pulls.values.count { $0 == "open" }) PR"
        }

        func owner(_ team: TeamRow) -> String? {
            let list = Self.identity(team.listNow)
            guard let owners = claims[list], owners.count == 1, let claimedBy = owners.first else { return nil }
            var row = team
            var seen: Set<String> = []
            while Self.identity(row.listNow) == list, seen.insert(row.id).inserted {
                if row.id == claimedBy { return claimedBy }
                guard row.list == .named("above") else { return nil }
                if row.above == project.id { return claimedBy == project.id ? claimedBy : nil }
                guard let above = teams[row.above], above.count == 1, let parent = above.first, parent.watcher == nil else { return nil }
                row = parent
            }
            return nil
        }

        top = claims[Self.identity(topList)] == [project.id] ? summary(topList, owner: project.id) : nil
        var lines: [String: String] = [:]
        for team in teams.values.joined() where teams[team.id]?.count == 1 {
            if team.watcher != nil {
                lines[team.id] = Self.leftForYou(team, tree?.proposals)
            } else if let owner = owner(team) {
                if owner == team.id { lines[team.id] = summary(team.listNow, owner: owner) }
                else if owner == project.id { lines[team.id] = "shares \(TeamWords.orchestrator)'s work list" }
                else if let lead = teams[owner]?.first {
                    lines[team.id] = "shares \(TeamWords.name(of: lead, leadName: agentName(lead.lead)))'s work list"
                }
            }
        }
        leads = lines
    }

    /// Repository claims compare case-insensitively (15.6); the listing lookup still uses the owner's exact wire key.
    private static func identity(_ list: String) -> String { list.hasPrefix("gh:") ? list.lowercased() : list }

    private static func claim(_ team: TeamRow) -> String? {
        switch team.list {
        case .named("own"):
            let expected = team.ownedListId ?? "pi2:\(team.id)"
            return expected.hasPrefix("pi2:") && expected.count > 4 && team.listNow == expected ? expected : nil
        case .repository(let repo):
            let expected = "gh:\(repo.owner)/\(repo.name)"
            return !repo.owner.isEmpty && !repo.name.isEmpty && identity(team.listNow) == identity(expected) ? team.listNow : nil
        default: return nil
        }
    }

    // Pass only the already-selected list to the shared decoder; unrelated rows are not evidence about this list.
    private static func scopedList(_ raw: JSONValue, _ list: String) -> JSONValue { .object(["lists": .object([list: raw])]) }

    // The legacy project models convert these numbers to Int while decoding.
    private static func safeLegacyItems(_ raw: JSONValue?) -> Bool {
        raw?.arrayValue?.allSatisfy { validID($0["id"]) && validOptionalID($0["takenBy"]?["conversationId"]) } == true
    }

    private static func validID(_ field: JSONValue?) -> Bool {
        guard case .number(let number)? = field, let id = Int(exactly: number) else { return false }
        return (1...9_007_199_254_740_991).contains(id)
    }

    private static func validOptionalID(_ field: JSONValue?) -> Bool {
        field == nil || field == .null || validID(field)
    }

    // Legacy decoders default a missing state to open; team-list decoders can drop bad rows. Neither proves a total.
    private static func states(_ raw: JSONValue?, items: [WorkPiece]) -> [Int: String]? {
        states(raw, ids: items.map(\.id), states: items.map(\.state), idKey: "id", known: Set(ProjectWork.groups.map(\.state)))
    }

    private static func states(_ raw: JSONValue?, ids: [Int], states: [String], idKey: String, known: Set<String>) -> [Int: String]? {
        guard let rows = raw?.arrayValue, rows.count == ids.count else { return nil }
        var byID: [Int: String] = [:]
        for (row, (id, state)) in zip(rows, zip(ids, states)) {
            guard row[idKey] == .number(Double(id)), row["state"] == .string(state), known.contains(state),
                  byID[id].map({ $0 == state }) != false else { return nil }
            byID[id] = state
        }
        return byID
    }

    private static func counts(_ states: some Sequence<String>) -> String {
        let counts = states.reduce(into: [String: Int]()) { $0[$1, default: 0] += 1 }
        return "\(counts["open", default: 0]) open · \(counts["in_progress", default: 0]) in progress · \(counts["blocked", default: 0]) blocked"
    }

    private static func leftForYou(_ team: TeamRow, _ proposals: [ProposalRow]?) -> String? {
        // Like the Mac, count only the visible 32.5 rows. An empty bounded preview cannot prove zero.
        let ids = Set((proposals ?? []).lazy.filter {
            $0.projectId == team.projectId && $0.watcher == team.id && !$0.id.isEmpty &&
                ($0.state == "left" || ($0.state == "waiting" && team.lookOverActive == "person"))
        }.map(\.id))
        return ids.isEmpty ? nil : "\(ids.count) left for you"
    }
}

/// The three lines and badge both kinds of row draw. The top team is not a `TeamRow`.
protocol TeamsRowPresentation {
    var name: String { get }
    var color: String? { get }
    var indent: Int { get }
    var marks: [String] { get }
    var activity: String { get }
    var itsWork: String? { get }
    var wakeLine: String? { get }
    var spend: String { get }
    var badge: Int? { get }
    var spoken: String { get }
}

extension TeamsRowPresentation {
    var activityLine: String { [activity, itsWork, wakeLine].compactMap { $0 }.joined(separator: " · ") }
    var spokenLine: String { [spoken, itsWork, wakeLine].compactMap { $0 }.joined(separator: ", ") }
}

private func teamsWakeLine(_ conversation: Int?, counts: [String: LeadWakeCounts]?) -> String? {
    guard let conversation, let count = counts?[String(conversation)] else { return nil }
    return "\(count.thisHour) wakes this hour · \(count.today) today"
}

/// One lead's row of the Teams screen (35.3), in the wire's tree order.
struct TeamsScreenRow: Identifiable, Equatable, TeamsRowPresentation {
    let overview: TeamOverview
    /// The lead agent's colour, for its mark.
    let color: String?
    let itsWork: String?
    let wakeLine: String?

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
    static func rows(_ project: TeamsRow, engine: EngineSession<MessageField>, work: TeamsWorkReading? = nil) -> [TeamsScreenRow] {
        TeamOverview.rows(project, agentName: { engine.agent($0)?.name }, activity: engine.activity, needs: engine.needs)
            .map { TeamsScreenRow(overview: $0, color: engine.agent($0.team.lead)?.color, itsWork: work?[$0.id],
                                  wakeLine: teamsWakeLine($0.team.conversation, counts: engine.leadWakeCounts)) }
    }
}

/// The top row reads its identity from `projects`, not from a synthetic team or the first lead in the tree.
struct TeamsOrchestratorRow: Equatable, TeamsRowPresentation {
    let conversation: Int?
    let color: String?
    let working: Int
    let needs: Int
    let itsWork: String?
    let wakeLine: String?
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

    private init(project: ProjectRow, topPaused: Bool?, color: String?, activity: [ActivityRun], needs: [NeedItem], holds: [WakeHold],
                 itsWork: String?, wakeLine: String?) {
        conversation = project.conversation
        self.color = color
        self.itsWork = itsWork
        self.wakeLine = wakeLine
        paused = topPaused == true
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
        // Only the top team's items come without `askedIn` (15.10), so an item that carried the key at all, whole or not
        // (null or unreadable included), is a team's, even in the current conversation. An id sent with it anywhere
        // stays out too: a repeated id never counts by its unmarked copy.
        let teamItems = Set(needs.lazy.filter(\.askedInPresent).map(\.id))
        self.needs = Set(needs.lazy.filter {
            $0.conversationId == current && !$0.askedInPresent && ($0.projectId == nil || $0.projectId == project.id)
        }.map(\.id)).subtracting(teamItems).count
        held = holds.lazy.filter { $0.conversationId == current }.compactMap { hold in
            TeamWords.hold(hold) { Date(timeIntervalSince1970: $0 / 1000).formatted(.dateTime.hour().minute()) }
        }.first
    }

    @MainActor
    static func read(_ project: ProjectRow, topPaused: Bool?, engine: EngineSession<MessageField>, work: TeamsWorkReading) -> Self {
        Self(project: project, topPaused: topPaused, color: engine.agent(project.orchestratorId)?.color,
             activity: engine.activity, needs: engine.needs, holds: engine.wakeHolds, itsWork: work.top,
             wakeLine: teamsWakeLine(project.conversation, counts: engine.leadWakeCounts))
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
