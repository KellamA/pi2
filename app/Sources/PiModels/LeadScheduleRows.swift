import Foundation

public enum LeadScheduleRows {
    public static func forLead(_ lead: String, schedules: [Schedule], runsAs: (Schedule) -> String) -> [Schedule] {
        schedules.filter { runsAs($0) == lead }
    }

    /// Pass the stored schedule to the existing editor, not a copy with the displayed agent substituted.
    public static func originalForEdit(_ id: String, in rows: [Schedule]) -> Schedule? {
        rows.first { $0.id == id }
    }

    public static func runHelp(_ row: Schedule, paused: String?) -> String? {
        if let paused { return "\(paused) is paused: resume it first." }
        if let hold = row.holdReason { return hold }
        if !row.enabled { return "Turn it on and allow it first." }
        return nil
    }

    public static func run(_ row: Schedule, paused: String?, confirmLimit: String?) -> (method: String, params: [String: Any])? {
        guard runHelp(row, paused: paused) == nil else { return nil }
        return ("schedules.runNow", LeadWakeActions.run(row.id, confirmLimit: confirmLimit))
    }
}
