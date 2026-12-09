/// The shared words of teams (docs/projects.md 15.19). Neither client assigns authority from these labels.
public enum TeamWords {
    public static let title = "Teams"
    public static let switchTitle = "Teams (Preview)"
    public static let beingBuilt = "Leads and teams are being built. You cannot make a lead or a team yet."
    public static let downgrade = "Do not open this data folder in a version from before teams. It cannot enforce watcher isolation; removing a watcher does not erase its retained history."
    public static let widens = "Your Mac will show that this was done from this iPhone."
    public static let needsYourMac = "Needs your Mac"
    public static let noSpend = "—"
    public static let orchestrator = "Orchestrator"
    public static let outsideText = "outside text"
    public static let turnOnTitle = "Turn On Teams?"
    public static let turnOnMessage = "Each project's Orchestrator is offered the team tool, to propose a lead to you. Nothing else changes until you make a lead. Do not open this data folder in a version from before teams: it cannot enforce watcher isolation."
    public static let turnOn = "Turn On"
    public static let turnOffTitle = "Turn Off Teams?"
    public static let turnOff = "Turn Off"
    public static let cancel = "Cancel"

    public static func turnOffMessage(leads: Int) -> String {
        leads == 1
            ? "1 lead is paused, its turns and checks stop, and nothing of teams is shown until you turn this on again. It comes back paused."
            : "\(leads) leads are paused, their turns and checks stop, and nothing of teams is shown until you turn this on again. They come back paused."
    }

    public static func name(of team: TeamRow, leadName: String?) -> String {
        team.confirmedName ?? leadName ?? confirmedName(of: team)
    }

    /// For statements made by pi², do not substitute a profile name supplied by an agent (T44).
    public static func confirmedName(of team: TeamRow) -> String {
        team.confirmedName ?? String(team.id.prefix(8))
    }

    public static func switchTitle(_ key: String, top: Bool = false) -> String {
        switch key {
        case "startAgents": "Start agents"
        case "fileWork": "File work"
        case "closeWork": "Close work"
        case "makeAgents": "Make and change agents"
        case "addRules": "Add rules"
        case "merge": "Merge pull requests"
        case "release": "Release"
        case "passLimits": "Go past limits"
        case "answerQuestions": top ? "Answer its own sub-chats' questions for you" : "Answer its team's questions for you"
        default: key
        }
    }

    /// For the top team pass a pause only when `topPaused` is true; a wake hold is never a pause.
    public static func state(pausedBy: String? = nil, working: Bool, needs: Bool, held: String? = nil, watcher: Bool = false) -> String {
        if let pausedBy {
            switch pausedBy {
            case "team": return "paused with its team"
            case "all": return "paused with all leads"
            case "preview": return "paused while teams were off"
            default: return "paused"
            }
        }
        if working { return "working" }
        if needs { return "needs you" }
        if let held { return held }
        return watcher ? "asleep" : "idle"
    }

    /// `time` formats the engine's millisecond timestamp as local hh:mm.
    public static func hold(_ hold: WakeHold, time: (Double) -> String) -> String? {
        switch hold.why {
        case "limit": hold.until.map { "held: the project's limit until \(time($0))" }
        case "stopped": "held: you stopped it"
        case "budget": "held: today's budget"
        case "cap": hold.until.map { "held: woken 30 times this hour, until \(time($0))" }
        default: nil
        }
    }

    public static func state(_ row: TeamOverview, held: String? = nil) -> String {
        state(pausedBy: row.team.paused?.by, working: row.working > 0, needs: row.needs > 0, held: held, watcher: row.isWatcher)
    }

    public static func activity(_ row: TeamOverview) -> String {
        let state = state(row)
        if state == "working" { return "\(row.working) working" }
        return row.working > 0 ? "\(state) · \(row.working) working" : state
    }

    public static func marks(_ row: TeamOverview) -> [String] {
        [row.isWatcher ? "watcher" : nil, row.isPaused ? "paused" : nil].compactMap { $0 }
    }

    public static func spoken(_ row: TeamOverview) -> String {
        var words = "\(row.name), Level \(row.team.level), \(state(row)), \(row.needs) need you, \(row.working) working"
        if row.isWatcher { words += ", watcher" }
        return words
    }
}
