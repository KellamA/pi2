import Foundation
import PiModels

/// The Dashboard's readings of the same events as Usage, Work and the Mac's Dashboard.
enum DashboardReading {
    /// As on the Mac, stop parents before their sub-chats, so a report does not wake a parent as it is stopping.
    static func stoppingIDs(_ activity: [ActivityRun], in projects: Set<String>) -> [Int] {
        let runs = activity.filter { $0.chat != true && $0.projectId.map(projects.contains) == true }
        let byID = Dictionary(runs.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var seen: Set<Int> = []
        var ordered: [Int] = []
        for run in runs {
            var chain: [Int] = []
            var next: ActivityRun? = run
            while let current = next, seen.insert(current.id).inserted {
                chain.append(current.id)
                next = current.parent.flatMap { byID[$0] }
            }
            ordered.append(contentsOf: chain.reversed())
        }
        return ordered
    }

    static func needsCount(_ projects: Set<String>, needProjects: [String?]) -> Int {
        needProjects.count { $0.map(projects.contains) == true }
    }

    /// The aggregate is the whole Mac's spending, not a subtotal of the watched projects.
    static func spending(_ usage: UsageReading, project: ProjectRow? = nil) -> String? {
        guard let project else { return "\(Formats.cost(usage.usage?.today.cost ?? 0)) today" }
        let spent = usage.usage?.projects?.first { $0.id == project.id }?.today.cost ?? 0
        if let limit = project.settings?.limits.dailySpend {
            return "\(Formats.cost(spent)) of \(Formats.cost(limit)) today"
        }
        return spent > 0 ? "\(Formats.cost(spent)) today" : nil
    }

    static func windows(_ provider: PlanLimits.Provider, now: Date) -> [UsageWindowState] {
        (provider.windows ?? []).map { UsageWindowState($0, now: now) }.filter { !$0.stale }
    }

    struct Plan: Identifiable {
        let id: String
        let title: String
        let windows: [UsageWindowState]
        let refusal: String?
    }

    static func plans(_ providers: [PlanLimits.Provider], notices: [PlanLimits.Notice], runs: [ActivityRun], now: Date) -> [Plan] {
        let reached = notices.filter { $0.currentStage == "reached" }
        func until(_ ms: Double) -> String {
            "Refuses until \(LimitsFormat.date(ms).formatted(date: .omitted, time: .shortened))"
        }
        var plans = providers.compactMap { provider -> Plan? in
            let windows = windows(provider, now: now)
            let notice = reached.first { $0.provider == provider.id }
            guard !windows.isEmpty || notice != nil else { return nil }
            return Plan(id: provider.id, title: provider.title, windows: windows,
                        refusal: notice.map { $0.until.map(until) ?? "Refuses for its limit" })
        }
        let named = Set(plans.map(\.id))
        let waits = runs.compactMap(\.limit).filter { $0.kind == "rate_limit" && !named.contains($0.provider) }
        let byProvider = Dictionary(grouping: waits, by: \.provider)
        for provider in byProvider.keys.sorted() {
            guard let end = byProvider[provider]?.map(\.until).max() else { continue }
            plans.append(Plan(id: "wait:\(provider)", title: provider, windows: [], refusal: until(end)))
        }
        return plans
    }

    /// “To merge” is the Mac's open PR list, not a claim that GitHub would let each PR merge.
    static func pulls(_ listing: WorkListing) -> [GitHubPull] {
        guard listing.onGitHub else { return [] }
        return listing.pulls.filter { $0.state == "open" }.sorted { $0.number > $1.number }
    }

    static func recoveryCounts(_ report: RecoveryReport) -> String {
        let resumed = report.conversations.count
        let commands = report.background?.count ?? 0
        let setups = report.setups?.count ?? 0
        let left = [commands == 0 ? nil : commands == 1 ? "1 background command" : "\(commands) background commands",
                    setups == 0 ? nil : setups == 1 ? "1 set-up" : "\(setups) set-ups"].compactMap(\.self)
        return [resumed == 0 ? nil : resumed == 1 ? "1 conversation picked up" : "\(resumed) conversations picked up",
                left.isEmpty ? nil : "\(left.joined(separator: " and ")) cut off"].compactMap(\.self).joined(separator: " · ")
    }

    static func recoveryOutcome(_ outcome: String, group: Int?, background: Bool) -> String {
        let group = group.map { " (process group \($0))" } ?? ""
        return switch outcome {
        case "stopped": "stopped"
        case "partly": "stopped in part; the rest may still be running\(group)"
        case "gone": background ? "had already ended" : "cut off"
        case "unsure", "unknown": "left alone; it may still be running\(group)"
        default: "ended"
        }
    }
}
