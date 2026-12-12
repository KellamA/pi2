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
        let field = change.field
        func listed(_ id: String) -> String { listName(id) ?? id }
        if field == "move" { return moveLines(change, listName: listed) }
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
        func line(_ before: String, _ after: String, _ direction: Direction) -> Line {
            Line(target: change.target, field: field, label: title, before: before, after: after, direction: direction)
        }
        if let (added, taken) = mixedWords(change, name: named) {
            return [line("none", added, gainDirection(change)), line(taken, "none", .narrows)]
        }
        return [line(words(change.before), words(change.after), direction(change))]
    }

    private typealias Side = TeamWireValue<TeamPlanChange.Value>
    private typealias Move = TeamPlanChange.Move

    private static func path(_ value: String) -> String { (value as NSString).abbreviatingWithTildeInPath }
    private static func joined(_ words: [String]) -> String { words.isEmpty ? "none" : words.joined(separator: ", ") }

    // Don't promote a record marked false to widening. Loss lines describe the
    // actual losses even when the record as a whole is marked as widening.
    private static func gainDirection(_ change: TeamPlanChange) -> Direction {
        change.widens == false ? .neutral : .widens
    }

    private static func mixedWords(_ change: TeamPlanChange, name: (String) -> String) -> (String, String)? {
        let added: [String], taken: [String]
        switch (change.field, change.before, change.after) {
        case ("sharedFiles", .value(.sharedFiles), .value(.sharedFiles)):
            added = shareWords(change.after, minus: change.before, name: name)
            taken = shareWords(change.before, minus: change.after, name: name)
        case ("watcherTools", .value(.strings(let before)), .value(.strings(let after))),
             ("mcpServers", .value(.strings(let before)), .value(.strings(let after))):
            added = subtract(after, before)
            taken = subtract(before, after)
        default: return nil
        }
        guard !added.isEmpty, !taken.isEmpty else { return nil }
        return (joined(added), joined(taken))
    }

    private static func subtract(_ values: [String], _ other: [String]) -> [String] {
        let excluded = Set(other)
        return values.filter { !excluded.contains($0) }
    }

    private static func shareWords(_ side: Side, minus other: Side, name: (String) -> String) -> [String] {
        guard case .value(.sharedFiles(let files)) = side else { return [] }
        let delta = shares(side).subtracting(shares(other))
        return files.compactMap { file in
            let readers = file.readers.filter { delta.contains(Share(path: file.path, reader: $0)) }
            guard !readers.isEmpty || delta.contains(Share(path: file.path, reader: nil)) else { return nil }
            return "\(path(file.path)) with \(joined(readers.map(name)))"
        }
    }

    private static func moveLines(_ change: TeamPlanChange, listName: (String) -> String) -> [Line] {
        func snapshot(_ side: Side) -> Move? {
            if case .value(.move(let move)) = side { return move }
            return nil
        }
        func missing(_ side: Side) -> String {
            switch side {
            case .omitted: "not sent"
            case .null: "none"
            case .value: "not available"
            }
        }
        let before = snapshot(change.before), after = snapshot(change.after)
        var lines: [Line] = []
        func add(_ label: String, _ first: String, _ last: String, _ direction: Direction) {
            lines.append(Line(target: change.target, field: change.field, label: label,
                              before: first, after: last, direction: direction))
        }
        guard before != nil || after != nil else {
            add(change.field, missing(change.before), missing(change.after), .neutral)
            return lines
        }
        let gain = gainDirection(change)
        func compare<T: Equatable>(_ label: String, _ first: T?, _ last: T?,
                                   words: (T) -> String, direction: (T) -> Direction) {
            guard first != last else { return }
            let mark = first == nil ? .neutral : last.map(direction) ?? .neutral
            add(label, first.map(words) ?? (before == nil ? missing(change.before) : "not sent"),
                last.map(words) ?? (after == nil ? missing(change.after) : "not sent"), mark)
        }
        let keys = Set(before?.switches.keys.map { $0 } ?? []).union(after?.switches.keys.map { $0 } ?? [])
        for key in keys.sorted() {
            compare(TeamWords.switchTitle(key), before?.switches[key], after?.switches[key],
                    words: { $0 ? "on" : "off" }, direction: { $0 ? gain : .narrows })
        }
        // Keep an explicit no-folder value distinct from a missing snapshot.
        compare("Folder", before.map(\.folder), after.map(\.folder), words: { $0.map(path) ?? "none" }, direction: { _ in gain })
        compare("Work list", before?.list, after?.list, words: listName, direction: { _ in gain })

        func actions(_ label: String, _ key: KeyPath<Move, [String]>) {
            let first = before?[keyPath: key], last = after?[keyPath: key]
            func words(_ ids: [String]) -> String { joined(ids.map(listName)) }
            guard let first, let last else {
                compare(label, first, last, words: words, direction: { _ in .neutral })
                return
            }
            let added = subtract(last, first), taken = subtract(first, last)
            if !added.isEmpty { add(label, "none", words(added), gain) }
            if !taken.isEmpty { add(label, words(taken), "none", .narrows) }
        }
        actions("Read", \.read)
        actions("File on", \.file)
        actions("Note on", \.note)
        actions("Owner's actions", \.ownerActions)
        return lines
    }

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
