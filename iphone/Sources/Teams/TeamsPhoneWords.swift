
import Foundation
import PiModels

/// The phone's words for teams that PiModels does not hold yet (docs/projects.md 15.19, "Words" and "Common to every
/// view"; 28's confirmations; T45, T49, T57, T58). Kept in this one file so that 35's seams can move them into the
/// shared `TeamWords` both clients read, unchanged.
enum TeamsPhoneWords {
    static let title = "Teams"
    static let switchTitle = "Teams (Preview)"
    /// Until piece 30 merges, in the place of New Lead (28.8) and under the Settings switch, as on the Mac.
    static let beingBuilt = "Leads and teams are being built. You cannot make a lead or a team yet."
    /// 15.9's downgrade warning, as the Mac's Settings has it.
    static let downgrade = "Do not open this data folder in a version from before teams. It cannot enforce watcher isolation; removing a watcher does not erase its retained history."
    /// T58: under a control whose request widens from a phone (iphone.md 4.6: `teams.setPreview { on: true }`).
    static let widens = "Your Mac will show that this was done from this iPhone."
    /// T57: a request teams add goes only on the live channel.
    static let needsYourMac = "Needs your Mac"
    /// A row's third line while the engine sends no `spend` (piece 22).
    static let noSpend = "—"

    // MARK: The preview's confirmations (28, T49)

    static let turnOnTitle = "Turn On Teams?"
    static let turnOnMessage = "Each project's Orchestrator is offered the team tool, to propose a lead to you. Nothing else changes until you make a lead. Do not open this data folder in a version from before teams: it cannot enforce watcher isolation."
    static let turnOn = "Turn On"
    static let turnOffTitle = "Turn Off Teams?"
    static let turnOff = "Turn Off"
    static let cancel = "Cancel"

    /// `<n>` from the `teams` event: every lead of every project.
    static func turnOffMessage(leads: Int) -> String {
        leads == 1
            ? "1 lead is paused, its turns and checks stop, and nothing of teams is shown until you turn this on again. It comes back paused."
            : "\(leads) leads are paused, their turns and checks stop, and nothing of teams is shown until you turn this on again. They come back paused."
    }

    // MARK: A lead's row (35.3)

    /// A team's state in one word, the first that holds (T45), of what the engine sends today: paused, working, needs
    /// you, else asleep for a watcher and idle for any other lead. "Held" waits for `wakes`' holds of a lead (piece 14).
    static func state(_ row: TeamOverview) -> String {
        if let pause = row.team.paused {
            switch pause.by {
            case "team": return "paused with its team"
            case "all": return "paused with all leads"
            case "preview": return "paused while teams were off"
            default: return "paused"
            }
        }
        if row.working > 0 { return "working" }
        if row.needs > 0 { return "needs you" }
        return row.isWatcher ? "asleep" : "idle"
    }

    /// The row's second line: the state word, or "<n> working" in its place (35.3). Its work (28.6) waits for piece 6.
    static func activity(_ row: TeamOverview) -> String {
        let state = state(row)
        if state == "working" { return "\(row.working) working" }
        return row.working > 0 ? "\(state) · \(row.working) working" : state
    }

    /// The marks beside the name, in 15.19's words.
    static func marks(_ row: TeamOverview) -> [String] {
        [row.isWatcher ? "watcher" : nil, row.isPaused ? "paused" : nil].compactMap { $0 }
    }

    /// What VoiceOver reads for a row (15.19's VoiceOver, cut to what the phone's row shows), a watcher's mark after it.
    static func spoken(_ row: TeamOverview) -> String {
        var words = "\(row.name), Level \(row.team.level), \(state(row)), \(row.needs) need you, \(row.working) working"
        if row.isWatcher { words += ", watcher" }
        return words
    }
}
