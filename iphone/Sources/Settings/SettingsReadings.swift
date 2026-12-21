import Foundation
import PiModels

// What the settings screens read of the engine's events that the client keeps as they were sent (`extras`), each read
// as the Mac's views read it (app/Sources/pi2: AwakeSettings, CoauthorSettings, ChatSettings, CompactionSettings,
// AgentDefaultSettings, LimitsView). Each is nil until the engine has sent its event, so that a screen shows "not known
// yet" rather than a default the Mac may not have. The Mac's readers live in the Mac app's target; these are the phone's
// until they move to `PiModels` beside the types they read (#669).

/// Keeping the Mac awake while agents work: the `awake` event (engine/src/keepawake.ts).
struct SettingsAwake: Equatable {
    var keep: Bool
    var battery: Bool

    init(keep: Bool, battery: Bool) {
        self.keep = keep
        self.battery = battery
    }

    init?(_ event: JSONValue?) {
        guard let event, case .object = event else { return nil }
        // As the Mac reads it: on, and off on battery, until the engine says otherwise.
        keep = event["keep"].flag ?? true
        battery = event["battery"].flag ?? false
    }
}

/// The co-author line agents are asked to end their commits with: the `coauthor` event (docs/commits.md).
struct SettingsCoauthor: Equatable {
    static let fallback = "Co-authored-by: pi² <noreply@pi2.invalid>"
    var enabled: Bool
    var line: String
    var defaultLine: String

    init(enabled: Bool, line: String, defaultLine: String = Self.fallback) {
        self.enabled = enabled
        self.line = line
        self.defaultLine = defaultLine
    }

    init?(_ event: JSONValue?) {
        guard let event, case .object = event else { return nil }
        enabled = event["enabled"].flag ?? false
        line = event["line"]?.stringValue ?? Self.fallback
        defaultLine = event["defaultLine"]?.stringValue ?? Self.fallback
    }
}

/// Chat mode's settings: the `chat` event (docs/chat.md#settings).
struct SettingsChat: Equatable {
    var instructions: String
    var defaultModel: ModelRef?
    var web: Bool
    var memory: Bool

    init(instructions: String = "", defaultModel: ModelRef? = nil, web: Bool = true, memory: Bool = true) {
        self.instructions = instructions
        self.defaultModel = defaultModel
        self.web = web
        self.memory = memory
    }

    init?(_ event: JSONValue?) {
        guard let event, case .object = event else { return nil }
        instructions = event["instructions"]?.stringValue ?? ""
        defaultModel = SettingsModelRef.read(event["defaultModel"])
        web = event["web"].flag ?? true
        memory = event["memory"].flag ?? true
    }

    /// What is said under the model for new chats when it ran on the Mac and is not set up there now (#1736).
    func heldWords(_ models: [ModelInfo]) -> String? {
        guard let held = defaultModel, LocalModelGone.isGone(held, in: models) else { return nil }
        return LocalModelGone.words(held, .chatDefault, onPhone: true)
    }
}

/// The default size at which a conversation's earlier messages are summarised: the `compactionSettings` event
/// (docs/compaction.md). `tokens` nil is off.
struct SettingsCompaction: Equatable {
    var tokens: Int?

    init(tokens: Int?) {
        self.tokens = tokens
    }

    init?(_ event: JSONValue?) {
        guard let event, case .object = event else { return nil }
        tokens = event["defaultCompactionTokens"]?.intValue
    }

    /// The sizes the Mac offers (`CompactionSize.choices`), with one set elsewhere among them, so it is never silently
    /// replaced.
    static func choices(including value: Int?) -> [Int] {
        let usual = [50_000, 100_000, 200_000, 300_000, 500_000]
        guard let value, value > 0, !usual.contains(value) else { return usual }
        return (usual + [value]).sorted()
    }

    static func label(_ tokens: Int) -> String { "\(tokens.formatted()) tokens" }
}

/// The model every agent with none of its own starts on: the `agentDefault` event (#617).
struct SettingsAgentDefault: Equatable {
    /// What the person chose; nil for the model used last.
    var model: ModelRef?
    /// The thinking level chosen with it; nil for the model's own.
    var thinkingLevel: String?
    /// What such an agent starts on now.
    var using: ModelRef?
    /// The chosen model is switched off or its provider is gone, so agents start on `using` instead.
    var fellBack: Bool

    init(model: ModelRef?, thinkingLevel: String? = nil, using: ModelRef?, fellBack: Bool = false) {
        self.model = model
        self.thinkingLevel = thinkingLevel
        self.using = using
        self.fellBack = fellBack
    }

    init?(_ event: JSONValue?) {
        guard let event, case .object = event else { return nil }
        model = SettingsModelRef.read(event["model"])
        thinkingLevel = event["thinkingLevel"]?.stringValue
        using = SettingsModelRef.read(event["using"])
        fellBack = event["fellBack"].flag ?? false
    }

    /// What the picker calls the choice of none, as the Mac's Settings › General does, with the model it is now.
    @MainActor
    static func usedLast(_ source: SettingsSource) -> String {
        "The model used last" + (source.agentDefault.flatMap { source.modelName($0.using) }.map { " (\($0))" } ?? "")
    }

    /// The picker's row for the chosen model when its menu does not list it now, marked as the Mac's picker marks it
    /// (`ChatModelPicker`): "(not connected)" when the Mac does not list it at all, "(hidden)" when it is switched off.
    /// Without it the picker's selection matches no row, and its closed label shows blank.
    @MainActor
    static func notOfferedRow(_ state: SettingsAgentDefault, _ source: SettingsSource) -> (ref: ModelRef, label: String)? {
        guard let model = state.model else { return nil }
        guard let chosen = source.allModels.first(where: { $0.ref == model }) else { return (model, "\(model.modelId) (not connected)") }
        return chosen.hidden == true ? (model, "\(chosen.providerName) · \(chosen.name) (hidden)") : nil
    }

    /// What Settings says under the picker when the chosen model is not what agents start on, in the Mac's words. Nil
    /// when what it fell back to is held (`heldWords`), since agents then stop on it rather than start on it.
    @MainActor
    static func fellBackWords(_ state: SettingsAgentDefault, _ source: SettingsSource) -> String? {
        guard state.fellBack, let model = state.model, LocalModelGone.heldDefault(state.using, in: source.allModels) == nil else { return nil }
        let chosen = source.allModels.first { $0.ref == model }
        let name = chosen.map { "\($0.providerName) · \($0.name)" } ?? model.modelId
        let why = chosen?.hidden == true ? "switched off" : "not available, as its provider is signed out or no longer offers it"
        return "\(name) is \(why), so agents start on \(source.modelName(state.using) ?? "the demo model") instead until it is back."
    }

    /// What Settings says when agents stop on a model that ran on the Mac and is not set up there now, chosen, the model
    /// used last, or the model used last that a chosen model not available fell back to: the Mac holds it rather than
    /// putting another in its place (#1736), as the Mac's Settings › General says.
    @MainActor
    static func heldWords(_ state: SettingsAgentDefault, _ source: SettingsSource) -> String? {
        guard let held = LocalModelGone.heldDefault(state.using, in: source.allModels) else { return nil }
        return LocalModelGone.words(held, .agentDefault, onPhone: true)
    }
}

/// How long unused conversations wait before they are archived on their own (`settings.setAutoArchive`), with the
/// Mac's choices and words (app/Sources/pi2/ArchiveViews.swift).
enum SettingsAutoArchive {
    /// The usual choices, with whatever is set when it is not one of them.
    static func choices(including set: Int?) -> [Int] {
        var days = [7, 30, 90, 365]
        if let set, set > 0, !days.contains(set) { days = (days + [set]).sorted() }
        return days
    }

    static func label(_ days: Int?) -> String {
        switch days {
        case nil, 0?: "Never"
        case 7?: "A week"
        case 30?: "A month"
        case 90?: "Three months"
        case 365?: "A year"
        case let days?: "\(days) days"
        }
    }
}

/// One window of a plan, as the `limits` event sends it (engine/src/limits.ts; the Mac's `PlanLimits`): how much of it is
/// used, and when it starts again.
struct SettingsPlanWindow: Equatable, Identifiable {
    var providerName: String
    var plan: String?
    var label: String
    /// 0 to 100.
    var usedPercent: Double
    /// When it starts again; nil when the provider does not say.
    var resetsAt: Date?

    var id: String { "\(providerName)·\(plan ?? "")·\(label)" }

    init(providerName: String, plan: String?, label: String, usedPercent: Double, resetsAt: Date?) {
        self.providerName = providerName
        self.plan = plan
        self.label = label
        self.usedPercent = usedPercent
        self.resetsAt = resetsAt
    }

    /// Every window the event names, of every provider.
    static func read(_ event: JSONValue?) -> [SettingsPlanWindow] {
        (event?["providers"]?.arrayValue ?? []).flatMap { provider -> [SettingsPlanWindow] in
            let name = provider["name"]?.stringValue ?? provider["id"]?.stringValue ?? "A provider"
            let plan = provider["plan"]?.stringValue
            return (provider["windows"]?.arrayValue ?? []).compactMap { window in
                guard let label = window["label"]?.stringValue, let used = window["usedPercent"].number else { return nil }
                let resets = window["resetsAt"].number.map { Date(timeIntervalSince1970: $0 / 1000) }
                return SettingsPlanWindow(providerName: name, plan: plan, label: label, usedPercent: used, resetsAt: resets)
            }
        }
    }

    /// The most-used window that still counts at `now` (one whose reset has passed does not), as a project's plan limit
    /// counts them; nil when none has been read.
    static func mostUsed(_ windows: [SettingsPlanWindow], at now: Date) -> SettingsPlanWindow? {
        windows.filter { $0.resetsAt.map { $0 > now } ?? true }.max { $0.usedPercent < $1.usedPercent }
    }

    /// "Anthropic Max, week: 41% used, resets Mon 09:00".
    func line(at now: Date) -> String {
        let percent = Int(usedPercent.rounded())
        let resets = resetsAt.map { ", resets \($0.formatted(date: Calendar.current.isDate($0, inSameDayAs: now) ? .omitted : .abbreviated, time: .shortened))" } ?? ""
        return "\(providerName)\(plan.map { " \($0)" } ?? ""), \(label): \(percent)% used\(resets)"
    }
}

enum SettingsModelRef {
    static func read(_ value: JSONValue?) -> ModelRef? {
        guard let provider = value?["provider"]?.stringValue, let modelId = value?["modelId"]?.stringValue else { return nil }
        return ModelRef(provider: provider, modelId: modelId)
    }
}

/// Dollars as the Mac's Usage shows them: "$0.42", "$12.50", "$0" for nothing.
enum SettingsMoney {
    static func text(_ dollars: Double) -> String {
        if dollars == 0 { return "$0" }
        if dollars < 0.01 { return "less than $0.01" }
        return dollars.formatted(.currency(code: "USD").locale(Locale(identifier: "en_US")))
    }
}

extension Optional where Wrapped == JSONValue {
    /// A JSON true or false, or nil for anything else.
    fileprivate var flag: Bool? {
        if case .bool(let value)? = self { return value }
        return nil
    }

    /// A JSON number, or nil for anything else.
    fileprivate var number: Double? {
        if case .number(let value)? = self { return value }
        return nil
    }
}
