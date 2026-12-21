import Foundation

/// A key the wire requires even when it has no value. Decoding an Optional property would also accept a missing key.
private struct TeamNullable<Value: Decodable & Equatable & Sendable>: Decodable, Equatable, Sendable {
    let value: Value?
    init(from decoder: any Decoder) throws { value = try decoder.singleValueContainer().decode(Value?.self) }
}

private struct OrderedTeamRows<Row: Decodable & Equatable & Sendable>: Decodable, Equatable, Sendable {
    let items: [Row]
    init(from decoder: any Decoder) throws {
        items = try decoder.singleValueContainer().decode([TeamWireRow<Row>].self).compactMap(\.value)
    }
}

/// A bounded reading. Only the engine counts omissions; a bad row never changes that count.
public struct TeamEventRows<Row: Decodable & Equatable & Sendable>: Decodable, Equatable, Sendable {
    public let rows: [Row]
    public let omitted: Int

    private enum CodingKeys: String, CodingKey { case rows, omitted }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        rows = try fields.decode(OrderedTeamRows<Row>.self, forKey: .rows).items
        omitted = try fields.teamEventCount(.omitted)
    }
}

public enum TeamTextAttribution: String, Decodable, Equatable, Sendable {
    case agent
}

private extension KeyedDecodingContainer {
    func teamEventCount(_ key: Key) throws -> Int {
        try teamInteger(key, in: 0...9_007_199_254_740_991)
    }

    func teamPreviewCut(_ key: Key) throws -> Bool? {
        guard let cut = try teamOptional(Bool.self, key) else { return nil }
        guard cut else { throw teamInvalid(key) }
        return cut
    }
}

public struct HandoffRow: Decodable, Equatable, Identifiable, Sendable {
    public let id, projectId, from, to, title, state: String
    public let titleBy: TeamTextAttribution
    public let thread: [String]
    public let earlierMessages: Int
    public let createdAt, updatedAt: Double
    public var closedAt: Double? { close.value }
    public var refs: [TeamWorkRef] { references.items }
    public var messages: [HandoffMessage] { history.items }
    /// An observation of the work, not what the lead reported.
    public var evidence: [HandOffEvidence]? { observations?.items }

    private let close: TeamNullable<Double>
    private let references: OrderedTeamRows<TeamWorkRef>
    private let history: OrderedTeamRows<HandoffMessage>
    private let observations: OrderedTeamRows<HandOffEvidence>?
    private enum CodingKeys: String, CodingKey {
        case id, projectId, from, to, title, titleBy, state, thread, earlierMessages, createdAt, updatedAt
        case close = "closedAt", references = "refs", history = "messages", observations = "evidence"
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        projectId = try fields.decode(String.self, forKey: .projectId)
        from = try fields.decode(String.self, forKey: .from)
        to = try fields.decode(String.self, forKey: .to)
        title = try fields.decode(String.self, forKey: .title)
        titleBy = try fields.decode(TeamTextAttribution.self, forKey: .titleBy)
        state = try fields.decode(String.self, forKey: .state)
        thread = try fields.decode([String].self, forKey: .thread)
        earlierMessages = try fields.teamEventCount(.earlierMessages)
        createdAt = try fields.decode(Double.self, forKey: .createdAt)
        updatedAt = try fields.decode(Double.self, forKey: .updatedAt)
        close = try fields.decode(TeamNullable<Double>.self, forKey: .close)
        references = try fields.decode(OrderedTeamRows<TeamWorkRef>.self, forKey: .references)
        history = try fields.decode(OrderedTeamRows<HandoffMessage>.self, forKey: .history)
        observations = try? fields.decode(OrderedTeamRows<HandOffEvidence>.self, forKey: .observations)
    }
}

public struct HandoffMessage: Decodable, Equatable, Identifiable, Sendable {
    public let id, kind, text: String
    public let textBy: TeamTextAttribution
    public let textCut: Bool?
    public let outcome: String?
    public let at: Double
    public let given: TeamMessageDelivery?

    private enum CodingKeys: String, CodingKey { case id, kind, text, textBy, textCut, outcome, at, given }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        kind = try fields.decode(String.self, forKey: .kind)
        text = try fields.decode(String.self, forKey: .text)
        textBy = try fields.decode(TeamTextAttribution.self, forKey: .textBy)
        textCut = try fields.teamPreviewCut(.textCut)
        outcome = try fields.decodeIfPresent(String.self, forKey: .outcome)
        at = try fields.decode(Double.self, forKey: .at)
        given = try fields.decode(TeamMessageDelivery?.self, forKey: .given)
    }
}

public struct TeamMessageDelivery: Decodable, Equatable, Sendable {
    public let by: String
    public let at: Double
    public let conversationId: Int
}

public struct HandOffEvidence: Decodable, Equatable, Sendable {
    public struct Pull: Decodable, Equatable, Sendable {
        public let list, checks: String
        public let number: Int
        public var merged: Bool? { merge.value }
        private let merge: TeamNullable<Bool>
        private enum CodingKeys: String, CodingKey { case list, checks, number, merge = "merged" }
    }

    public let ref: TeamWorkRef
    public let state: String
    public var pulls: [Pull] { linked.items }
    public var at: Double? { observed.value }
    private let linked: OrderedTeamRows<Pull>
    private let observed: TeamNullable<Double>
    private enum CodingKeys: String, CodingKey { case ref, state, linked = "pulls", observed = "at" }
}

/// The shared “Hand-offs open” reading (28.7 / 35.5) of the bounded event, not a fresh listing of the work.
public struct TeamHandoffReading: Sendable {
    public let rows: [Row]
    public let more: String?

    /// Both clients read a visible project's bounded part with its live leads, through the same rules.
    public init?(_ project: TeamsRow, projectID: String, now: Date = .now, agentName: (String) -> String?) {
        guard let part = project.handoffs else { return nil }
        self.init(part, projectID: projectID, teams: project.activeTeams, leadName: agentName, now: now)
    }

    /// `teams` are the visible leads; only those of `projectID` are named, and the top is synthetic. A heading may fall
    /// back to the lead agent's name (T44), but what pi² saw names a lead's list by its confirmed name or id alone.
    public init?(_ part: TeamEventRows<HandoffRow>, projectID: String, teams: [TeamRow], leadName: (String) -> String?,
                 now: Date) {
        var names: [String: String] = [:], owners: [String: String] = [:]
        for team in teams where team.projectId == projectID && team.id != projectID {
            names[team.id] = TeamWords.name(of: team, leadName: leadName(team.lead))
            owners[team.id] = TeamWords.confirmedName(of: team)
        }
        names[projectID] = TeamWords.orchestrator
        func listName(_ list: String) -> String {
            if list.hasPrefix("gh:") { return String(list.dropFirst(3)) }
            if list == "pi2:\(projectID)" { return "Project list" }
            if list.hasPrefix("pi2:"), let owner = owners[String(list.dropFirst(4))] { return owner }
            return list
        }
        rows = part.rows.sorted { $0.createdAt > $1.createdAt }.compactMap { handoff in
            guard handoff.projectId == projectID, handoff.state == "open" || handoff.state == "blocked",
                  let from = names[handoff.from], let to = names[handoff.to] else { return nil }
            return Row(handoff, from: from, to: to, now: now, listName: listName)
        }
        // This counts omissions from the bounded wire part, not rows filtered out by this screen.
        more = part.omitted > 0 ? "and \(part.omitted) more" : nil
        if rows.isEmpty && more == nil { return nil }
    }

    public struct Row: Identifiable, Sendable {
        public let id, heading, title, from: String
        public let opened: Date
        public let blocked: Bool
        public let report, earlier: String?
        public let evidence: [String]

        fileprivate init(_ handoff: HandoffRow, from: String, to: String, now: Date, listName: (String) -> String) {
            id = handoff.id
            heading = "\(id) · \(from) → \(to)"
            // The decoder accepts only an agent-attributed title. Never substitute text from the thread.
            title = handoff.title
            self.from = from
            opened = Self.date(handoff.createdAt)
            blocked = handoff.state == "blocked"
            let count = handoff.earlierMessages
            earlier = count == 1 ? "1 earlier message" : count > 1 ? "\(count) earlier messages" : nil
            if let last = handoff.messages.last(where: { $0.kind == "report" }) {
                report = last.outcome.map { "\(to) reports \($0) at \(Self.time(last.at))" }
            } else {
                // With an incomplete thread, do not claim a report was never made.
                report = count == 0 ? "no report yet" : nil
            }
            evidence = handoff.evidence?.map { Self.observation($0, now: now, list: listName($0.ref.list)) } ?? []
        }

        private static func observation(_ seen: HandOffEvidence, now: Date, list: String) -> String {
            guard ["open", "in_progress", "waiting", "blocked", "done", "dropped"].contains(seen.state) else {
                return "pi² has no verified listing for this item."
            }
            // A time ahead of this clock is not proof of a fresh listing.
            guard let at = seen.at, (0...24 * 60 * 60).contains(now.timeIntervalSince(date(at))) else {
                return "pi² saw this when it was last listed"
            }
            let state = seen.state.replacingOccurrences(of: "_", with: " ")
            let pulls = seen.pulls.map { pull in
                let merge = pull.merged.map { $0 ? "merged" : "not merged" } ?? "merge unknown"
                let checks = ["passed", "failed", "pending"].contains(pull.checks) ? pull.checks : "unknown"
                return "PR #\(pull.number) \(merge); checks \(checks)"
            }
            return (["pi² saw at \(time(at)): \(list) #\(seen.ref.number) \(state)"] + pulls).joined(separator: "; ")
        }

        private static func date(_ milliseconds: Double) -> Date {
            Date(timeIntervalSince1970: milliseconds / 1000)
        }

        private static func time(_ milliseconds: Double) -> String {
            date(milliseconds).formatted(.dateTime.hour().minute())
        }
    }
}

/// A watcher report preview in the event, not the full `teams.report` reply.
public struct WatcherReportRow: Decodable, Equatable, Identifiable, Sendable {
    public struct Sender: Decodable, Equatable, Sendable {
        public let team, agentId, callId: String
        public let conversationId: Int
    }

    public let id, projectId, to, kind, text: String
    public let from: Sender
    public let textBy: TeamTextAttribution
    public let textCut: Bool?
    public let outcome: String?
    public let at: Double
    public let handoff: String?
    public let given: TeamMessageDelivery?

    private enum CodingKeys: String, CodingKey { case id, projectId, from, to, kind, text, textBy, textCut, outcome, at, handoff, given }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        projectId = try fields.decode(String.self, forKey: .projectId)
        from = try fields.decode(Sender.self, forKey: .from)
        to = try fields.decode(String.self, forKey: .to)
        kind = try fields.decode(String.self, forKey: .kind)
        text = try fields.decode(String.self, forKey: .text)
        textBy = try fields.decode(TeamTextAttribution.self, forKey: .textBy)
        textCut = try fields.teamPreviewCut(.textCut)
        outcome = try fields.decodeIfPresent(String.self, forKey: .outcome)
        at = try fields.decode(Double.self, forKey: .at)
        handoff = try fields.decode(String?.self, forKey: .handoff)
        given = try fields.decode(TeamMessageDelivery?.self, forKey: .given)
    }
}

public enum TeamWireAudience: Sendable {
    case mac, device

    fileprivate static let key = CodingUserInfoKey(rawValue: "pi2.teams.audience")!
    fileprivate static let macSummaryKey = CodingUserInfoKey(rawValue: "pi2.teams.mac-summary")!

    /// Use for the unwrapped `teams.list` result, or for either device projection.
    public func decoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.userInfo[Self.key] = self
        return decoder
    }

    /// The Mac's `teams` event omits command and tool specs; its authenticated list reply does not.
    public static func macSummaryDecoder() -> JSONDecoder {
        let decoder = Self.mac.decoder()
        decoder.userInfo[Self.macSummaryKey] = true
        return decoder
    }
}

public struct WakeUpRow: Decodable, Equatable, Identifiable, Sendable {
    public struct Command: Decodable, Equatable, Sendable {
        public let command, when: String
        public let variables: [String]
    }
    public struct DeviceCommand: Decodable, Equatable, Sendable {
        public let when: String
        public let variableCount: Int
        private enum CodingKeys: String, CodingKey { case when, variableCount }
        public init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            when = try fields.decode(String.self, forKey: .when)
            variableCount = try fields.decode(Int.self, forKey: .variableCount)
            guard (0...32).contains(variableCount) else {
                throw DecodingError.dataCorruptedError(forKey: .variableCount, in: fields, debugDescription: "Expected 0–32 variables.")
            }
        }
    }
    public struct Tool: Decodable, Equatable, Sendable {
        public let serverId, tool: String
        public let argumentCount: Int
        public let wakeForExisting: Bool
    }
    public struct DeviceTool: Decodable, Equatable, Sendable {
        public let server, tool: String
        public let argumentCount: Int
        public let wakeForExisting: Bool
    }
    public enum Spec: Equatable, Sendable {
        case command(Command), deviceCommand(DeviceCommand), tool(Tool), deviceTool(DeviceTool), work(WorkWakeSpec)
    }
    public struct Run: Decodable, Equatable, Sendable {
        public let at: Double
        public let outcome: String
        public let why: String?
    }
    public struct Creator: Decodable, Equatable, Sendable {
        public let kind: String
        public let need: String?
        private enum CodingKeys: String, CodingKey { case kind, need }
        public init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            kind = try fields.decode(String.self, forKey: .kind)
            need = kind == "proposal" ? try fields.decode(String.self, forKey: .need) : nil
        }
    }

    public let id, projectId, team, title, words, kind, tell: String
    public let spec: Spec?
    public let every, revision, failures, pending, wokenThisHour: Int
    public let on, allowed: Bool
    public let asking, offBecause: String?
    public let nextRunAt: Double?
    public let lastRun: Run?
    public let found: [Double]
    public let createdAt, updatedAt: Double
    public let createdBy: Creator

    private enum CodingKeys: String, CodingKey {
        case id, projectId, team, title, words, kind, spec, every, tell, on, allowed, asking, revision, offBecause
        case nextRunAt, lastRun, failures, found, pending, wokenThisHour, createdAt, updatedAt, createdBy
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        id = try fields.decode(String.self, forKey: .id)
        projectId = try fields.decode(String.self, forKey: .projectId)
        team = try fields.decode(String.self, forKey: .team)
        title = try fields.decode(String.self, forKey: .title)
        words = try fields.decode(String.self, forKey: .words)
        kind = try fields.decode(String.self, forKey: .kind)
        spec = try Self.spec(kind, audience: decoder.userInfo[TeamWireAudience.key] as? TeamWireAudience,
                             macSummary: decoder.userInfo[TeamWireAudience.macSummaryKey] as? Bool == true, fields: fields)
        every = try fields.decode(Int.self, forKey: .every)
        tell = try fields.decode(String.self, forKey: .tell)
        on = try fields.decode(Bool.self, forKey: .on)
        allowed = try fields.decode(Bool.self, forKey: .allowed)
        asking = try fields.decode(String?.self, forKey: .asking)
        revision = try fields.decode(Int.self, forKey: .revision)
        offBecause = try fields.decodeIfPresent(String.self, forKey: .offBecause)
        nextRunAt = try fields.decode(Double?.self, forKey: .nextRunAt)
        lastRun = try fields.decode(Run?.self, forKey: .lastRun)
        failures = try fields.decode(Int.self, forKey: .failures)
        found = try fields.decode([Double].self, forKey: .found)
        pending = try fields.decode(Int.self, forKey: .pending)
        wokenThisHour = try fields.decode(Int.self, forKey: .wokenThisHour)
        createdAt = try fields.decode(Double.self, forKey: .createdAt)
        updatedAt = try fields.decode(Double.self, forKey: .updatedAt)
        createdBy = try fields.decode(Creator.self, forKey: .createdBy)
    }

    private static func spec(_ kind: String, audience: TeamWireAudience?, macSummary: Bool,
                             fields: KeyedDecodingContainer<CodingKeys>) throws -> Spec? {
        switch (kind, audience) {
        case ("command", .mac): macSummary && !fields.contains(.spec) ? nil : .command(try fields.decode(Command.self, forKey: .spec))
        case ("tool", .mac): macSummary && !fields.contains(.spec) ? nil : .tool(try fields.decode(Tool.self, forKey: .spec))
        case ("command", .device): fields.contains(.spec) ? .deviceCommand(try fields.decode(DeviceCommand.self, forKey: .spec)) : nil
        case ("tool", .device): fields.contains(.spec) ? .deviceTool(try fields.decode(DeviceTool.self, forKey: .spec)) : nil
        case ("work", .mac), ("work", .device): .work(try fields.decode(WorkWakeSpec.self, forKey: .spec))
        case ("command", nil), ("tool", nil), ("work", nil):
            throw DecodingError.dataCorruptedError(forKey: .spec, in: fields, debugDescription: "A known wake-up kind requires an explicit audience.")
        default: nil
        }
    }
}

public struct WorkWakeSpec: Decodable, Equatable, Sendable {
    public let list: String
    public let events: [String]
}

public struct ProposalRow: Decodable, Equatable, Identifiable, Sendable {
    public struct Review: Decodable, Equatable, Sendable {
        public let above, need: String
        public let revision: Int
        public let turn: Int?
    }
    public struct Decision: Decodable, Equatable, Sendable {
        public let by: String
        public let at: Double
        public let ref: TeamWorkRef?
        public let intent, reason: String?
    }

    public let id, projectId, watcher, agentId, callId, list, title, text, state: String
    public let conversationId: Int
    public let at: Double
    public let review: Review?
    public let decision: Decision?
    public var sameAs: Int? { duplicate.value }
    private let duplicate: TeamNullable<Int>
    private enum CodingKeys: String, CodingKey {
        case id, projectId, watcher, agentId, callId, list, title, text, state, conversationId, at, review, decision, duplicate = "sameAs"
    }
}

public struct AnsweredRow: Decodable, Equatable, Sendable {
    public let need, kind, question, askedBy, lead, answer: String
    public let team, confirmedName: String?
    public let at: Double
}

public struct TeamLookOverRow: Decodable, Equatable, Sendable {
    public let watcher, state: String
    public let conversation: Int
    public let proposals: [String]
    public let at: Double
}

public struct TeamOwnDataRow: Decodable, Equatable, Sendable {
    public let rules: TeamCollection<TeamRuleRow>?
    public let notes: TeamCollection<TeamNoteRow>?
    private enum CodingKeys: String, CodingKey { case rules, notes }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        rules = try? fields.decode(TeamCollection<TeamRuleRow>.self, forKey: .rules)
        notes = try? fields.decode(TeamCollection<TeamNoteRow>.self, forKey: .notes)
    }
}

public struct TeamCollection<Row: Decodable & Equatable & Sendable>: Decodable, Equatable, Sendable {
    public let revision: Int
    public var items: [Row] { rows.items }
    private let rows: OrderedTeamRows<Row>
    private enum CodingKeys: String, CodingKey { case revision, rows = "items" }
}

public struct TeamRuleRow: Decodable, Equatable, Identifiable, Sendable {
    public enum Binding: Decodable, Equatable, Sendable {
        case team, agent(String)
        private enum CodingKeys: String, CodingKey { case agentId }
        public init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer()
            if (try? value.decode(String.self)) == "team" { self = .team }
            else { self = .agent(try decoder.container(keyedBy: CodingKeys.self).decode(String.self, forKey: .agentId)) }
        }
    }
    public struct Author: Decodable, Equatable, Sendable {
        public let kind: String
        public let agentId, need: String?
        public let conversationId: Int?
        private enum CodingKeys: String, CodingKey { case kind, agentId, need, conversationId }
        public init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            kind = try fields.decode(String.self, forKey: .kind)
            let fromAgent = kind == "agent" || kind == "proposal"
            agentId = fromAgent ? try fields.decode(String.self, forKey: .agentId) : nil
            conversationId = fromAgent ? try fields.decode(Int.self, forKey: .conversationId) : nil
            need = kind == "proposal" ? try fields.decode(String.self, forKey: .need) : nil
        }
    }

    public let id, text: String
    public let binds: Binding
    public let addedBy: Author
    public let createdAt, updatedAt: Double
}

public struct TeamNoteRow: Decodable, Equatable, Identifiable, Sendable {
    public struct Origin: Decodable, Equatable, Sendable { public let agentId, agentName, id: String }
    public let id, text: String
    public let createdAt: Double
    public let carriedFrom: Origin?
    public var conversation: Int? { source.value }
    public var agentId: String? { author.value }
    public var audience: String? { readers.value }
    private let source: TeamNullable<Int>
    private let author, readers: TeamNullable<String>
    private enum CodingKeys: String, CodingKey { case id, text, createdAt, carriedFrom, source = "conversation", author = "agentId", readers = "audience" }
}
