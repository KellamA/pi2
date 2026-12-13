import Foundation
#if os(macOS) && (PI2_DEVELOPMENT || DEBUG)
import Observation
#endif

/// The read-only words of 29.4. None of these labels confer authority to run a wake-up.
public enum LeadWakeWords {
    public static let cost = "pi² runs checks itself, without the model: a look that finds nothing uses no model. A tool's own service may still count the call."

    public static func builtIn(above: String?) -> String {
        let sender = above.map { " or from \($0)" } ?? ""
        return "Built in: a message from you\(sender), a report from a lead under it, the answer to its own question."
    }

    public static func rows(in project: TeamsRow, team: TeamRow) -> [WakeUpRow] {
        (project.wakeups ?? []).filter { $0.projectId == team.projectId && $0.team == team.id }
    }

    #if os(macOS) && (PI2_DEVELOPMENT || DEBUG)
    public static func detailRows(in reply: TeamsEvent, project: String, team: String) -> [WakeUpRow] {
        let route = LeadPageRoute(projectID: project, teamID: team)
        guard let project = reply.visibleProject(project),
              case .page(let lead) = route.destination(preview: reply.preview, in: project) else { return [] }
        return rows(in: project, team: lead).filter {
            switch ($0.kind, $0.spec) {
            case ("command", .command), ("tool", .tool): true
            default: false
            }
        }
    }

    #endif

    public static func isCheck(_ row: WakeUpRow) -> Bool { row.kind == "command" || row.kind == "tool" }

    public static func kind(_ row: WakeUpRow) -> String {
        switch row.kind {
        case "command": "command check"
        case "tool": "tool check"
        case "work": "work-list wake-up"
        default: row.kind
        }
    }

    public static func tell(_ row: WakeUpRow) -> String? {
        guard isCheck(row) else { return nil }
        switch row.tell {
        case "found": return "passes what it found"
        case "fired": return "says only that it fired"
        default: return nil
        }
    }

    public static func every(_ row: WakeUpRow) -> String {
        "\(row.every) \(row.every == 1 ? "minute" : "minutes")"
    }

    public static func standing(_ row: WakeUpRow) -> String { standing(row, details: nil) }

    public static func standing(_ row: WakeUpRow, details: WakeUpRow?) -> String {
        if let reason = row.offBecause { return "Off: \(details?.offBecause ?? reason)" }
        if !row.on { return "Off" }
        if row.asking != nil { return "Waits for your Allow under Needs you" }
        if !row.allowed { return "Not allowed: turn it off and on to be asked again" }
        return "On"
    }

    public static func detail(_ row: WakeUpRow, folder: String?, name: (String) -> String?) -> String? {
        switch row.spec {
        case .command(let spec):
            guard let folder else { return nil }
            let when: String
            switch spec.when {
            case "nonempty": when = "is not empty"
            case "changed": when = "changes"
            default: return nil
            }
            let variables = spec.variables.isEmpty ? "no variables" : spec.variables.joined(separator: ", ")
            return "Runs “\(spec.command)” in \(folder), with \(variables), when its output \(when)"
        case .tool(let spec):
            return "Calls \(name(spec.serverId) ?? spec.serverId) › \(spec.tool) with \(spec.argumentCount) arguments"
        case .work(let spec):
            let events = spec.events.compactMap { event -> String? in
                switch event {
                case "itemOpened": "an issue is opened"
                case "pullOpened": "a pull request is opened"
                case "labelAdded": "a label is added"
                default: nil
                }
            }
            guard !events.isEmpty, events.count == spec.events.count else { return nil }
            return "Wakes it when \(events.joined(separator: ", ")) on \(name(spec.list) ?? spec.list)"
        default: return nil // No Mac spec, or a projection that cannot supply the Mac's words.
        }
    }

    public static func lastLook(_ row: WakeUpRow, timeZone: TimeZone = .current) -> String? {
        lastLook(row, timeZone: timeZone, details: nil)
    }

    public static func lastLook(_ row: WakeUpRow, timeZone: TimeZone = .current, details: WakeUpRow?) -> String? {
        guard let run = row.lastRun else { return nil }
        let outcome: String
        switch run.outcome {
        case "nothing": outcome = "nothing new"
        case "found": outcome = "found something"
        case "failed":
            let stored = details?.lastRun
            let why = stored?.at == run.at && stored?.outcome == run.outcome ? stored?.why ?? run.why : run.why
            outcome = why.map { "failed: \($0)" } ?? "failed"
        default: return nil
        }
        let clock = DateFormatter()
        clock.locale = Locale(identifier: "en_US_POSIX")
        clock.timeZone = timeZone
        clock.dateFormat = "HH:mm"
        let time = clock.string(from: Date(timeIntervalSince1970: run.at / 1000))
        return "Last looked \(time): \(outcome)"
    }

    public static func hour(_ row: WakeUpRow) -> String { "woke it \(row.wokenThisHour) times this hour" }

    public static func pending(_ row: WakeUpRow, lead: String) -> String? {
        row.pending > 0 ? "\(row.pending) finds wait for \(lead)" : nil
    }
}

#if os(macOS) && (PI2_DEVELOPMENT || DEBUG)
// PiModels' debug target is shared with the client check, which has no development define.
/// A single page reading. Invalidate on mutation (not on the next redraw) so that
/// an intervening change cannot make an older reply current again.
@MainActor
public final class LeadWakeDetailRead {
    public static let method = "teams.list"
    public static let params: [String: String] = [:]

    public struct Input: Equatable, Sendable {
        public let route: LeadPageRoute
        private let event: TeamsEvent
        private let arrival: UInt64
        private let connection: ObjectIdentifier

        public init?(route: LeadPageRoute, event: TeamsEvent?, arrival: UInt64, connection: ObjectIdentifier?, selected: Bool) {
            guard selected, let connection, let event,
                  case .page = route.destination(preview: event.preview, in: event.visibleProject(route.projectID))
            else { return nil }
            self.route = route
            self.event = event
            self.arrival = arrival
            self.connection = connection
        }
    }

    public private(set) var input: Input?
    private var changed = false

    public init(watching current: () -> Input?, onChange: @escaping @MainActor @Sendable () -> Void) {
        input = withObservationTracking(current) { [weak self] in
            // The sources of a page reading are all main-actor observable properties.
            MainActor.assumeIsolated { self?.changed = true }
            Task { @MainActor [weak self] in
                if self != nil { onChange() }
            }
        }
    }

    public func accepts(_ current: Input?) -> Bool { !changed && input != nil && input == current }

    public static func decode(_ reply: JSONValue, for route: LeadPageRoute) -> [WakeUpRow] {
        guard let data = try? JSONEncoder().encode(reply),
              let event = try? TeamWireAudience.mac.decoder().decode(TeamsEvent.self, from: data) else { return [] }
        return LeadWakeWords.detailRows(in: event, project: route.projectID, team: route.teamID)
    }
}
#endif
