import Foundation

/// A rule of a project, as the `projectRules` event sends it (docs/projects.md, 3.7). The array's order is the order
/// the prompt and this tab show, numbered from 1.
public struct ProjectRule: Decodable, Equatable, Identifiable, Sendable {
    /// Whom it binds.
    public enum Binds: String, Decodable, CaseIterable, Identifiable, Sendable {
        case orchestrator, everyone

        public var id: String { rawValue }

        public var title: String {
            switch self {
            case .orchestrator: "Orchestrator"
            case .everyone: "Every agent"
            }
        }
    }

    /// Who put it there: the person by hand, the orchestrator as the person dictated it, or an agent's proposal the
    /// person accepted (docs/projects.md, 3.7).
    public enum AddedBy: Equatable, Sendable {
        case person
        case agent(agentId: String, conversationId: Int)
        case proposal(agentId: String, conversationId: Int, need: String)
    }

    public let id: String
    public let text: String
    public let binds: Binds
    public let addedBy: AddedBy
    /// Milliseconds since 1970.
    public let createdAt: Double

    private enum CodingKeys: String, CodingKey { case id, text, binds, addedBy, createdAt }
    private enum AddedKeys: String, CodingKey { case kind, agentId, conversationId, need }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        text = try values.decode(String.self, forKey: .text)
        binds = try values.decode(Binds.self, forKey: .binds)
        let added = try values.nestedContainer(keyedBy: AddedKeys.self, forKey: .addedBy)
        let kind = try added.decode(String.self, forKey: .kind)
        switch kind {
        case "person":
            addedBy = .person
        case "agent":
            addedBy = .agent(
                agentId: try added.decode(String.self, forKey: .agentId),
                conversationId: try added.decode(Int.self, forKey: .conversationId))
        case "proposal":
            addedBy = .proposal(
                agentId: try added.decode(String.self, forKey: .agentId),
                conversationId: try added.decode(Int.self, forKey: .conversationId),
                need: try added.decode(String.self, forKey: .need))
        default:
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Unknown addedBy kind: \(kind)"))
        }
        createdAt = try values.decode(Double.self, forKey: .createdAt)
    }
}

public struct ProjectRulesEvent: Decodable, Sendable {
    public let projects: [String: [ProjectRule]]
}

/// One thing waiting under Needs you, as the `needs` event sends it (docs/projects.md, 3.9): a discriminated union, with
/// the fields of the kinds that do not use them left out. The Rules tab reads a proposed rule from it, and the Now tab
/// the card of every kind; the sidebar counts what it holds by `projectId`. The whole array decodes whatever kinds are
/// in it, so a kind this app knows nothing of cannot take the list, a tab or the cards down.
public struct NeedItem: Decodable, Equatable, Identifiable, Sendable {
    public struct Choice: Decodable, Equatable, Sendable {
        public let id: String
        public let label: String
    }

    /// A reach request's change, as the person reads it (7.2): what it would let agents do.
    public struct ReachChange: Decodable, Equatable, Sendable {
        public let summary: String
    }

    /// The start the project's limit stopped (8.3), as the person reads it.
    public struct Start: Decodable, Equatable, Sendable {
        public let agentName: String?
        public let title: String?
        public let task: String?
    }

    /// What was over when the start was refused: `reason` is the sentence the person reads.
    public struct LimitReading: Decodable, Equatable, Sendable {
        public let reason: String
    }

    /// The presentation a `present` question is about (#946): the conversation that keeps it, as the app names it, the
    /// presentation's id and the version asked about.
    public struct Presentation: Decodable, Equatable, Sendable {
        public let conversationId: Int
        public let presentation: String
        public let version: Int
    }

    public let id: String
    /// Null for an approval or question of a conversation in no project.
    public let projectId: String?
    public let kind: String
    /// The conversation that asks, its root, and their titles, for "in …".
    public let conversationId: Int
    public let rootConversationId: Int
    public let title: String
    public let rootTitle: String
    /// The agent the conversation that asks runs as, and its name.
    public let agentId: String?
    public let agentName: String?
    /// Whether the agent is held until it is answered: true for approvals and ask_user questions only.
    public let blocking: Bool
    /// Milliseconds since 1970.
    public let createdAt: Double
    /// A proposed rule's text and whom it would bind, and why the agent proposes it.
    public let text: String?
    public let binds: ProjectRule.Binds?
    public let why: String?
    /// A question's or a decision's words, its choices, and whether it takes an answer in the person's own words.
    public let question: String?
    public let choices: [Choice]?
    public let words: Bool?
    /// An approval's call, and the switch of the project that asked when it is off (8.1): then it is answered with
    /// `once` or `deny` only.
    public let tool: String?
    public let arguments: JSONValue?
    public let projectSwitch: String?
    /// More reach, and a start the project's limit stopped.
    public let change: ReachChange?
    public let start: Start?
    public let limit: LimitReading?
    /// A worker's question or decision: the work item its run was handed, when it was handed one (#507).
    public let work: Int?
    /// The engine's mark of an approval whose call it partly kept from a device (#776; iphone.md 5.7): a key masked as
    /// `[key hidden]`, or a value nested too deep to send, which leaves nothing in the call a phone could notice. Such
    /// an approval can be allowed only on the Mac; a phone reads `isPartlyHidden` and offers Deny only. The key is
    /// absent when nothing was hidden, and a value of the wrong type fails the item's decoding, as every other field
    /// does.
    public let partHidden: Bool?
    /// A decision a `present` call put (#946): what it is about, for its pictures on the card. Absent for every other
    /// need, a `needs_you` decision among them.
    public let presentation: Presentation?
    /// Who asks, for an item of a team under the top (15.10): only when the key reads whole. Absent, and also null, of
    /// the wrong type, or with a field missing or mistyped, it is nil, and the item is read as ever.
    public let askedIn: AskedIn?
    /// Whether the item carried an `askedIn` key at all, whole or not (#1405). The engine sends it only on a team's item,
    /// and 15.4 sends an optional key absent, never null, so any value counts, null included. Nothing of a value that does
    /// not read is kept: no team, name, line or path, so this attributes the item to no one and makes nothing visible.
    /// It is evidence for one thing alone: that a notification of the item must fall back to a team card's status-only
    /// words (32.2, T55), never the card's own.
    public let askedInPresent: Bool
    public let forPerson: Bool?
    public let revision: Int?
    public let teamPayload: TeamNeedPayload?

    public struct AskedIn: Decodable, Equatable, Sendable {
        public let team, line: String
        public let watcher: Bool
    }

    private enum Keys: String, CodingKey {
        case id, projectId, kind, conversationId, rootConversationId, title, rootTitle, agentId, agentName, blocking, createdAt
        case text, binds, why, question, choices, words, tool, arguments, projectSwitch, change, start, limit, work
        case partHidden, presentation, askedIn, forPerson, revision
    }

    public init(from decoder: any Decoder) throws {
        let f = try decoder.container(keyedBy: Keys.self)
        id = try f.decode(String.self, forKey: .id)
        kind = try f.decode(String.self, forKey: .kind)
        conversationId = try f.decode(Int.self, forKey: .conversationId)
        rootConversationId = try f.decode(Int.self, forKey: .rootConversationId)
        title = try f.decode(String.self, forKey: .title)
        rootTitle = try f.decode(String.self, forKey: .rootTitle)
        blocking = try f.decode(Bool.self, forKey: .blocking)
        createdAt = try f.decode(Double.self, forKey: .createdAt)
        let teamKind = TeamNeedPayload.Kind(rawValue: kind)
        func framed(_ key: Keys) throws -> String? {
            if teamKind != nil { return try f.decode(String?.self, forKey: key) }
            return try f.decodeIfPresent(String.self, forKey: key)
        }
        projectId = try framed(.projectId)
        agentId = try framed(.agentId)
        agentName = try framed(.agentName)
        let hidden = try f.decodeIfPresent(Bool.self, forKey: .partHidden)
        partHidden = hidden
        askedIn = try? f.decode(AskedIn.self, forKey: .askedIn)
        askedInPresent = f.contains(.askedIn)
        forPerson = (kind == "question" || kind == "decision") && (try? f.decode(Bool.self, forKey: .forPerson)) == true ? true : nil
        revision = try teamKind.map { _ in try f.teamRevision(.revision) }
        teamPayload = teamKind.flatMap { try? TeamNeedPayload(from: decoder, kind: $0, partial: hidden == true) }
        let legacy = ["approval", "question", "decision", "reach", "rule", "limit"].contains(kind)
        func prior<T: Decodable>(_ type: T.Type, _ key: Keys) throws -> T? {
            guard teamKind == nil else { return nil }
            if legacy { return try f.decodeIfPresent(type, forKey: key) }
            return try? f.decodeIfPresent(type, forKey: key)
        }
        text = try prior(String.self, .text)
        binds = try prior(ProjectRule.Binds.self, .binds)
        why = try prior(String.self, .why)
        question = try prior(String.self, .question)
        choices = try prior([Choice].self, .choices)
        words = try prior(Bool.self, .words)
        tool = try prior(String.self, .tool)
        arguments = try prior(JSONValue.self, .arguments)
        projectSwitch = try prior(String.self, .projectSwitch)
        change = try prior(ReachChange.self, .change)
        start = try prior(Start.self, .start)
        limit = try prior(LimitReading.self, .limit)
        work = try prior(Int.self, .work)
        presentation = try prior(Presentation.self, .presentation)
    }

    /// Whether the engine marked this approval's call as shown in part: the safe side is hidden.
    public var isPartlyHidden: Bool { partHidden == true }

    /// Whether a worker asks, in a sub-chat, rather than an agent in a conversation of its own (#507).
    public var fromSubChat: Bool { conversationId != rootConversationId }

    /// Where it was asked, as a line names it: "sub-chat “Fix login”", or a conversation's title.
    public var placeWords: String {
        guard fromSubChat else { return title.isEmpty ? rootTitle : title }
        return title.isEmpty ? "sub-chat \(conversationId)" : "sub-chat “\(title)”"
    }

    /// Which switch asked, in words the person reads, or the switch's own name when the app does not know it.
    public var switchWords: String? {
        projectSwitch.map {
            switch $0 {
            case "startAgents": "starting agents without asking"
            case "fileWork": "filing work without asking"
            case "closeWork": "closing work without asking"
            case "makeAgents": "making agents without asking"
            case "addRules": "adding rules without asking"
            case "merge": "merging without asking"
            case "release": "releasing work without asking"
            case "passLimits": "going past the project's limits"
            default: $0
            }
        }
    }

    /// The line that says what it is, as the engine names the kinds to a person who answers the wrong one.
    public var named: String {
        switch kind {
        case "approval": "a request for approval"
        case "question": "a question"
        case "decision": "a decision"
        case "reach": "a request for more reach"
        case "rule": "a proposed rule"
        case "limit": "a start held back by the project's limit"
        default: "something that waits for you"
        }
    }

    /// What it asks, in one short line: the menu bar item's list of what waits and its notifications (#481).
    public var short: String {
        switch kind {
        case "approval":
            question ?? ToolCall(callId: "", name: tool ?? "", arguments: arguments ?? .null).summary
        case "question", "decision":
            question ?? ""
        case "reach":
            change?.summary ?? "Asks for more reach"
        case "rule":
            text.map { "Proposes a rule: \($0)" } ?? "Proposes a rule"
        case "limit":
            limitShort
        default:
            question ?? text ?? named
        }
    }

    /// A start held back by the limit, in one line: what it wanted to start, when the need says.
    private var limitShort: String {
        let what = [start?.title, start?.task].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ": ")
        return what.isEmpty ? "A start is held back by the project's limit" : "Held back by the limit: \(what)"
    }
}

public struct TeamNeedPayload: Equatable, Sendable {
    public enum Kind: String, Sendable {
        case teamLead, teamSettings, teamPlanItem, commandCheck, toolCheck, workWake, lookOver, teamRemoval, teamRule
    }
    public struct Check: Equatable, Sendable {
        public let teamId, lead, wakeupId, wakeupTitle, words, tell: String?
        public let every: Int?
    }
    public struct CommandSpec: Decodable, Equatable, Sendable {
        public let command, when: String
        public let variables: [String]
    }
    public struct ToolSpec: Decodable, Equatable, Sendable {
        public let serverId, tool: String
        public let arguments: [String: JSONValue]
        public let wakeForExisting: Bool
    }
    public enum Details: Equatable, Sendable {
        case teamLead(input: MakeProposalDraft?, why: String?)
        case teamSettings(teamId: String?, fields: TeamFields?, why: String?)
        case teamPlanItem(teamId: String?, change: TeamPlanChange?)
        case commandCheck(Check, folder: String?, spec: CommandSpec?)
        case toolCheck(Check, server: String?, definition: ToolCheckDefinition?, spec: ToolSpec?)
        case workWake(Check, spec: WorkWakeSpec?)
        case lookOver(proposal: String?, watcher: String?, watcherConversation: Int?, list: String?,
                      sameAs: TeamWorkRef?, proposalTitle: String?, text: String?)
        case teamRemoval(teamId: String?, why: String?)
        case teamRule(teamId: String?, collectionRevision: Int?, text: String?, why: String?)
    }
    public let kind: Kind
    /// The wire did not mark this partial, and every required part was read in full.
    public let isWhole: Bool
    public let details: Details

    private enum Keys: String, CodingKey {
        case input, why, teamId, fields, change, lead, wakeupId, wakeupTitle, words, tell, every, folder, spec
        case server, definition, proposal, watcher, watcherConversation, list, sameAs, proposalTitle, text, collectionRevision
    }

    init(from decoder: any Decoder, kind: Kind, partial: Bool) throws {
        let f = try decoder.container(keyedBy: Keys.self)
        self.kind = kind
        if !partial && f.allKeys.isEmpty { throw f.teamInvalid(.input) } // Status frame, not an incomplete payload.
        var whole = !partial
        func read<T: Decodable>(_ type: T.Type, _ key: Keys, required: Bool = true) throws -> T? {
            if partial { return try? f.decode(type, forKey: key) }
            return required ? try f.decode(type, forKey: key) : try f.teamOptional(type, key)
        }
        // Keep the readable siblings, without calling the payload whole when a subtree failed.
        func nested<T: Decodable>(_ type: T.Type, _ key: Keys, complete: (T) -> Bool = { _ in true }) -> T? {
            let value = try? f.decode(type, forKey: key)
            if value.map(complete) != true { whole = false }
            return value
        }
        func check() throws -> Check {
            try Check(teamId: read(String.self, .teamId), lead: read(String.self, .lead),
                      wakeupId: read(String.self, .wakeupId), wakeupTitle: read(String.self, .wakeupTitle),
                      words: read(String.self, .words),
                      tell: nested(String.self, .tell) { $0 == "fired" || (kind != .workWake && $0 == "found") },
                      every: nested(Int.self, .every) { (1...10_080).contains($0) })
        }
        func why() throws -> String? { try read(String.self, .why, required: false) }
        details = switch kind {
        case .teamLead: .teamLead(input: nested(MakeProposalDraft.self, .input, complete: \.isComplete), why: try why())
        case .teamSettings: .teamSettings(teamId: try read(String.self, .teamId), fields: nested(TeamFields.self, .fields), why: try why())
        case .teamPlanItem: .teamPlanItem(teamId: try read(String.self, .teamId), change: nested(TeamPlanChange.self, .change, complete: \.isComplete))
        case .commandCheck: .commandCheck(try check(), folder: try read(String.self, .folder), spec: nested(CommandSpec.self, .spec) {
            ["nonempty", "changed"].contains($0.when) && $0.variables.count <= 32 && Set($0.variables).count == $0.variables.count
        })
        case .toolCheck: .toolCheck(try check(), server: try read(String.self, .server),
                                    definition: nested(ToolCheckDefinition.self, .definition), spec: nested(ToolSpec.self, .spec))
        case .workWake: .workWake(try check(), spec: nested(WorkWakeSpec.self, .spec, complete: \.validEvents))
        case .lookOver: .lookOver(proposal: try read(String.self, .proposal), watcher: try read(String.self, .watcher),
                                  watcherConversation: try read(Int.self, .watcherConversation), list: try read(String.self, .list),
                                  sameAs: f.contains(.sameAs) ? nested(TeamWorkRef.self, .sameAs) : nil,
                                  proposalTitle: try read(String.self, .proposalTitle), text: try read(String.self, .text))
        case .teamRemoval: .teamRemoval(teamId: try read(String.self, .teamId), why: try why())
        case .teamRule: .teamRule(teamId: try read(String.self, .teamId),
                                  collectionRevision: partial ? try? f.teamRevision(.collectionRevision) : try f.teamRevision(.collectionRevision),
                                  text: try read(String.self, .text), why: try why())
        }
        isWhole = whole
    }
}

public struct NeedItemsEvent: Decodable, Sendable {
    public let items: [NeedItem]

    private enum Keys: String, CodingKey { case items }
    public init(from decoder: any Decoder) throws {
        let f = try decoder.container(keyedBy: Keys.self)
        items = try f.decode([TeamWireRow<NeedItem>].self, forKey: .items).compactMap(\.value)
    }
}
