import Foundation

/// The wake-up row's request shapes, shared with the client check. Only the live Mac view sends them.
public enum LeadWakeActions {
    public static func turnOn(_ row: WakeUpRow, shortSave: Bool) -> [String: Any]? {
        guard !row.on else { return nil }
        if shortSave && LeadWakeWords.isCheck(row) {
            return ["wakeup": ["id": row.id, "on": true]]
        }
        let spec: [String: Any]
        switch (row.kind, row.spec) {
        case ("command", .command(let value)):
            spec = ["command": value.command, "variables": value.variables, "when": value.when]
        case ("work", .work(let value)):
            spec = ["list": value.list, "events": value.events]
        default: return nil // A tool's saved arguments are never in the row.
        }
        return ["wakeup": ["id": row.id, "projectId": row.projectId, "team": row.team,
                           "title": row.title, "words": row.words, "kind": row.kind,
                           "spec": spec, "every": row.every, "tell": row.tell, "on": true]]
    }

    public static func run(_ id: String, confirmLimit: String?) -> [String: Any] {
        var params = ["id": id]
        params["confirmLimit"] = confirmLimit
        return params
    }

    public static func needsToolEditor(_ row: WakeUpRow, shortSave: Bool) -> Bool {
        !row.on && row.kind == "tool" && !shortSave
    }

    public static func runHelp(_ row: WakeUpRow, paused: String?) -> String? {
        if let paused { return "\(paused) is paused: resume it first." }
        if !row.on || row.offBecause != nil { return "Turn it on and allow it first." }
        if row.asking != nil { return "Allow it under Needs you first." }
        if !row.allowed { return "Turn it on and allow it first." }
        return nil
    }

    public enum Intent {
        case toggle(Bool), delete(confirmed: Bool), run(confirmLimit: String?)

        public func request(for row: WakeUpRow, paused: String?, shortSave: Bool = true) -> (method: String, params: [String: Any])? {
            switch self {
            case .toggle(true) where paused == nil:
                return turnOn(row, shortSave: shortSave).map { ("wakeups.save", $0) }
            case .toggle(false) where row.on: return ("wakeups.turnOff", ["id": row.id])
            case .delete(true): return ("wakeups.delete", ["id": row.id])
            case .run(let confirmation) where runHelp(row, paused: paused) == nil:
                return ("wakeups.runNow", LeadWakeActions.run(row.id, confirmLimit: confirmation))
            default: return nil
            }
        }

        public func limit(after error: any Error) -> WorkLimit? {
            guard case .run(nil) = self, let error = error as? EngineError else { return nil }
            return WorkLimit(error.data?["limit"])
        }

        public var refusal: String {
            switch self {
            case .toggle(true): "Could not turn on the wake-up"
            case .toggle(false): "Could not turn off the wake-up"
            case .delete: "Could not delete the wake-up"
            case .run: "Could not run the wake-up"
            }
        }
    }
}
