#if PI2_DEVELOPMENT || DEBUG
import Foundation

/// Presentation only. Nothing here authorizes a change; the review must gate on the live preview.
public enum TeamPlanChanges {
    public enum Direction: String, Sendable { case widens, narrows, consequence, neutral }

    public struct Line: Equatable, Sendable {
        public let target, field, label, before, after: String
        public let direction: Direction
    }

    public static func lines(_ change: TeamPlanChange, name: (String) -> String?, listName: (String) -> String?) -> [Line] {
        // P7 expands move snapshots by principal and splits mixed gains and losses.
        guard change.field != "move" else { return [] }
        let field = change.field
        let title: String = switch field {
        case "name": "Name"
        case "folder": "Folder"
        case "list": "Work list"
        case "wakeAbove": "Its reports wake the team above at once"
        case "lookOver": "Look-over"
        case "startsFresh": "Start fresh by itself"
        case "watcherTools": "Tools it may use as a watcher"
        case "lead": "Lead"
        case "members": "Agents"
        case "mcpServers": "Tool servers"
        case "sharedFiles": "Shared files"
        case "above": "Reports to"
        case "answerQuestions": TeamWords.switchTitle(field, top: true)
        case _ where field.hasPrefix("withoutAsking."):
            switchTitle(field)
        case "release": "Release"
        case "adoption": "Adoption"
        case "endedHandoff": "Ended hand-off"
        default: field
        }
        func named(_ id: String) -> String { name(id) ?? id }
        func listed(_ id: String) -> String { listName(id) ?? id }
        func path(_ value: String) -> String { (value as NSString).abbreviatingWithTildeInPath }
        func joined(_ words: [String]) -> String { words.isEmpty ? "none" : words.joined(separator: ", ") }
        func words(_ side: Side) -> String {
            switch side {
            case .omitted: "not sent"
            case .null: "none"
            case .value(.unrecognized), .value(.move): "not available"
            case .value(.text(let value)):
                switch field {
                case "folder": path(value)
                case "above", "lead": named(value)
                case "lookOver" where value == "person": "you"
                case "lookOver" where value == "turn": "a turn of the team above"
                default: value
                }
            case .value(.flag(let value)): value ? "on" : "off"
            case .value(.depth(let value)): String(value)
            case .value(.timestamp(let value)):
                Date(timeIntervalSince1970: value / 1000).formatted(date: .abbreviated, time: .shortened)
            case .value(.list(.named("above"))): "Share the work list above"
            case .value(.list(.named("own"))): "Kept by pi²"
            case .value(.list(.named(let id))): listed(id)
            case .value(.list(.repository(let repo))): "\(repo.owner)/\(repo.name)"
            case .value(.startsFresh(let schedule)):
                switch schedule.every {
                case "day": "each day"
                case "week": "each week"
                default: schedule.every
                }
            case .value(.strings(let values)): joined(values)
            case .value(.members(let members)):
                joined(members.map { "\(named($0.agentId)) → \(named($0.teamId))" })
            case .value(.sharedFiles(let files)):
                joined(files.map { "\(path($0.path)) with \(joined($0.readers.map(named)))" })
            case .value(.release(let release)):
                "\(listed(release.ref.list)) #\(release.ref.number): \(release.state)"
            case .value(.adoption(let adoption)):
                adoptionWords(adoption, name: named, path: path)
            }
        }
        return [Line(target: change.target, field: field, label: title,
                     before: words(change.before), after: words(change.after), direction: direction(change))]
    }

    private typealias Side = TeamWireValue<TeamPlanChange.Value>

    private static func switchTitle(_ field: String) -> String {
        let key = String(field.dropFirst("withoutAsking.".count))
        let title = TeamWords.switchTitle(key)
        return title == key ? field : title
    }

    private static func adoptionWords(_ row: TeamPlanChange.Adoption, name: (String) -> String,
                                      path: (String) -> String) -> String {
        let location = row.kind == "folder" || row.kind == "worktree" ? path : { $0 }
        let held = row.held == true ? " (held)" : ""
        return "\(name(row.sourceProject)) → \(name(row.destinationProject)): \(row.kind) \(location(row.id)), \(location(row.from)) → \(location(row.to))\(held)"
    }

    private static func direction(_ change: TeamPlanChange) -> Direction {
        let (before, after) = (change.before, change.after)
        switch change.field {
        case "release", "adoption", "endedHandoff": return .consequence
        default: break
        }
        if change.widens == true { return .widens }
        guard before != .omitted, after != .omitted else { return .neutral }
        // Unknown payloads can compare equal after decoding; the old table treats their records as widening.
        if before == .value(.unrecognized) || after == .value(.unrecognized) { return .widens }
        guard before != after else { return .neutral }

        let (gain, loss): (Bool, Bool) = switch change.field {
        case "answerQuestions": flags(before, after, default: false)
        case _ where change.field.hasPrefix("withoutAsking."): flags(before, after, default: false)
        case "wakeAbove": flags(before, after, default: true)
        case "lookOver": (before == .value(.text("person")) && after == .value(.text("turn")),
                          before == .value(.text("turn")) && after == .value(.text("person")))
        case "startsFresh": (after != .null, after == .null)
        case "watcherTools": differences(tools(before), tools(after))
        case "sharedFiles": differences(shares(before), shares(after))
        case "mcpServers": (true, differences(tools(before), tools(after)).1)
        case "paused": flags(after, before, default: false)
        case "removedAt": (after == .null, before == .null)
        case "depth": depth(before, after)
        default: (true, false)
        }
        return gain && change.widens == nil ? .widens : loss ? .narrows : .neutral
    }

    private static func flags(_ before: Side, _ after: Side, default fallback: Bool) -> (Bool, Bool) {
        func on(_ side: Side) -> Bool {
            if case .value(.flag(let value)) = side { return value }
            return fallback
        }
        return (!on(before) && on(after), on(before) && !on(after))
    }

    private static func depth(_ before: Side, _ after: Side) -> (Bool, Bool) {
        guard case .value(.depth(let first)) = before, case .value(.depth(let last)) = after else { return (false, false) }
        return (first < last, last < first)
    }

    private static func differences<T>(_ before: Set<T>, _ after: Set<T>) -> (Bool, Bool) {
        (!after.isSubset(of: before), !before.isSubset(of: after))
    }

    private static func tools(_ value: Side) -> Set<String> {
        if case .value(.strings(let ids)) = value { return Set(ids) }
        return []
    }

    private struct Share: Hashable {
        let path: String
        let reader: String?
    }

    private static func shares(_ value: Side) -> Set<Share> {
        guard case .value(.sharedFiles(let files)) = value else { return [] }
        return Set(files.flatMap { file in
            [Share(path: file.path, reader: nil)] + file.readers.map { Share(path: file.path, reader: $0) }
        })
    }
}
#endif
