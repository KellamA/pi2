import PiModels
import SwiftUI

/// Where the tokens and money went, and the daily budget.
struct UsageView: View {
    @Bindable var model: AppModel
    @State private var budgetText = ""
    private var engine: EngineClient { model.engine }

    var body: some View {
        ScrollView {
            if let usage = engine.usage {
                VStack(alignment: .leading, spacing: 22) {
                    HStack(spacing: 12) {
                        spendTile("Today", usage.today)
                        spendTile("All time", usage.total)
                        tile("Models used", "\(usage.models.count)", usage.models.first.map { "most: \(modelName($0))" } ?? "none yet")
                    }
                    LimitsSection(engine: engine)
                    budget(usage)
                    bars("By model", usage.models.map { (modelName($0), nil, $0.tokens, modelDetail($0), Color.piAccent) })
                    bars("By agent", usage.agents.map { row in
                        let agent = engine.agent(row.agentId)
                        return (agent?.name ?? "Deleted agent", projectName(of: agent), row.tokens, Formats.usage(tokens: row.tokens, cost: row.cost), AgentColor.color(agent?.color))
                    })
                    TeamsUsage.section(model: model)
                    // The engine counts each project's spend for today only, for its daily limit (`usage`'s `projects`,
                    // docs/projects.md, 8.3), so this one says so where the others above are of all time (#655).
                    if let projects = usage.projects {
                        bars("By project, today", projectRows(projects))
                    }
                    days(usage)
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Conversations that used the most").font(.system(size: 13, weight: .semibold))
                        if usage.conversations.isEmpty { Text("Nothing yet.").foregroundStyle(.secondary) }
                        ForEach(usage.conversations) { row in
                            HStack {
                                Button(row.title.isEmpty ? "New conversation" : row.title) { model.openConversation(row.id) }
                                    .buttonStyle(.plain)
                                    .foregroundStyle(Theme.acc)
                                    .lineLimit(1)
                                Spacer()
                                Text(Formats.usage(tokens: row.tokens, cost: row.cost)).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                            }
                        }
                    }
                    Text("Cost is an estimate for models billed by use. Subscriptions and use with no known price are shown in tokens only and do not count towards the daily budget. Your provider or hosted server may still charge you, including for pictures whose price pi² does not know.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                .padding(.horizontal, 28).padding(.vertical, 22)
                .frame(maxWidth: 800, alignment: .leading)
                .frame(maxWidth: .infinity)
            } else {
                ProgressView().padding(40)
            }
        }
        .background(Theme.window)
        .navigationTitle("Usage")
        .onAppear { budgetText = engine.usage?.budget.daily.map { String(format: "%.2f", $0) } ?? "" }
    }

    /// "Ollama · Llama 3.3" for the engine's "custom-ollama/llama3.3"; the key itself for a model no longer connected.
    private func modelName(_ row: UsageSummary.ModelRow) -> String {
        if let pictureName = row.pictureName { return pictureName }
        if let lookName = row.lookName { return lookName }
        guard let model = engine.allModels.first(where: { "\($0.provider)/\($0.id)" == row.key }) else { return row.key }
        return "\(model.providerName) · \(model.name)"
    }

    /// The project an agent belongs to, for the By agent list: every project's orchestrator is "Orchestrator" unless
    /// renamed, so its name alone does not say which (#752). Always shown, so the list keeps one shape whether one project
    /// spent or several. Nil for a template, which belongs to none. A deleted project is still in the `projects` event, by
    /// name, for the Archive; "Deleted project" only when the app has no project of that id at all.
    private func projectName(of agent: AgentProfile?) -> String? {
        guard let id = agent?.projectId else { return nil }
        return engine.projects.first { $0.id == id }?.name ?? "Deleted project"
    }

    /// Today's spend of each project that spent anything, the most first, in its orchestrator's colour, with its side
    /// chats' part of it noted when they spent anything.
    private func projectRows(_ projects: [UsageSummary.ProjectSpend]) -> [(name: String, note: String?, value: Int, detail: String, color: Color)] {
        projects
            .filter { $0.today.tokens > 0 || $0.today.cost > 0 }
            .sorted { $0.today.cost != $1.today.cost ? $0.today.cost > $1.today.cost : $0.today.tokens > $1.today.tokens }
            .map { row in
                let project = engine.projectStore.project(row.id)
                let name = project.map { $0.archivedAt == nil ? $0.name : "\($0.name) (archived)" } ?? "Deleted project"
                // How much of it the project's side chats spent (docs/projects.md, 6.7, #1271), beside its name.
                let side = row.sideChat.flatMap { $0.tokens > 0 || $0.cost > 0 ? "side chat \(Formats.usage(tokens: $0.tokens, cost: $0.cost))" : nil }
                return (name, side, row.today.tokens, Formats.usage(tokens: row.today.tokens, cost: row.today.cost), AgentColor.color(engine.agent(project?.orchestratorId)?.color))
            }
    }

    /// A model's tokens, and its cost when it has one; why it has none when that is not plain.
    private func modelDetail(_ row: UsageSummary.ModelRow) -> String {
        if row.subscription == true { return "\(Formats.tokens(row.tokens)) tokens · subscription" }
        if row.unpriced == true {
            if row.cost == 0 {
                return row.tokens == 0 ? "price unknown" : "\(Formats.tokens(row.tokens)) · price unknown"
            }
            if row.pictureName != nil || row.lookName != nil { return "\(Formats.usage(tokens: row.tokens, cost: row.cost)) (partial)" }
        }
        return Formats.usage(tokens: row.tokens, cost: row.cost)
    }

    /// Money when some of the use was metered; otherwise the tokens, since a subscription or a local model has no bill.
    private func spendTile(_ title: String, _ spend: Spend) -> some View {
        spend.cost > 0
            ? tile(title, spend.costText, "\(spend.tokensText) tokens")
            : tile(title, spend.tokensText, spend.tokens > 0 ? "tokens · nothing metered" : "tokens")
    }

    private func tile(_ title: String, _ value: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).sectionLabel()
            Text(value).font(.system(size: 22, weight: .semibold).monospacedDigit()).tracking(-0.3)
            Text(detail).font(.system(size: 11.5)).foregroundStyle(Theme.tx3).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14).padding(.vertical, 12)
        .panel()
        .accessibilityElement(children: .combine)
    }

    private func budget(_ usage: UsageSummary) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Daily budget").font(.system(size: 13, weight: .semibold))
            HStack {
                Text("$")
                TextField("No limit", text: $budgetText)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 100)
                    .onSubmit(saveBudget)
                    .accessibilityLabel("Daily budget in dollars")
                Button("Set") { saveBudget() }
                if usage.budget.daily != nil {
                    Button("Remove Limit") {
                        budgetText = ""
                        engine.perform("usage.setBudget", ["daily": NSNull()])
                    }
                }
                Spacer()
            }
            if let daily = usage.budget.daily {
                ProgressView(value: min(usage.today.cost, daily), total: daily)
                    .tint(usage.overBudget ? Theme.bad : Theme.acc)
                Text(usage.overBudget
                    ? "Today's budget is used up. New messages and scheduled runs wait until you raise it or tomorrow comes. Work already running carries on."
                    : "\(usage.today.costText) of \(Formats.cost(daily)) used today.")
                    .font(.callout)
                    .foregroundStyle(usage.overBudget ? Theme.bad : Theme.tx2)
            } else {
                Text("With a limit, new messages and scheduled runs are held once the day's spend reaches it.").font(.callout).foregroundStyle(.secondary)
            }
        }
    }

    private func saveBudget() {
        let cleaned = budgetText.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "$", with: "")
        guard let value = Double(cleaned), value >= 0.01 else {
            engine.lastError = "Enter an amount of at least $0.01, or use Remove Limit."
            return
        }
        engine.perform("usage.setBudget", ["daily": value])
    }

    /// A list of bars, each with its name and, after it in small grey, its `note` (an agent's project).
    private func bars(_ title: String, _ rows: [(name: String, note: String?, value: Int, detail: String, color: Color)]) -> some View {
        let most = max(rows.map(\.value).max() ?? 1, 1)
        return VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.system(size: 13, weight: .semibold))
            if rows.isEmpty { Text("Nothing yet.").foregroundStyle(.secondary) }
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                HStack(spacing: 10) {
                    let label = row.note.map { "\(row.name) · \($0)" } ?? row.name
                    barName(row.name, note: row.note).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                        .frame(width: 190, alignment: .leading).help(label)
                        .accessibilityLabel(row.note.map { "\(row.name), \($0)" } ?? row.name)
                    GeometryReader { geometry in
                        ZStack(alignment: .leading) {
                            RoundedRectangle(cornerRadius: 5).fill(Theme.line)
                            RoundedRectangle(cornerRadius: 5)
                                .fill(row.color)
                                .frame(width: max(4, geometry.size.width * CGFloat(row.value) / CGFloat(most)))
                        }
                    }
                    .frame(height: 10)
                    Text(row.detail).font(.callout.monospacedDigit()).foregroundStyle(.secondary).frame(width: 130, alignment: .trailing)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    /// One Text, so that a long name and its note wrap together within the name's two lines.
    private func barName(_ name: String, note: String?) -> Text {
        guard let note else { return Text(name) }
        return Text(name) + Text("  " + note).font(.system(size: 11.5)).foregroundStyle(Theme.tx3)
    }

    private func days(_ usage: UsageSummary) -> some View {
        let most = max(usage.days.map(\.tokens).max() ?? 1, 1)
        return VStack(alignment: .leading, spacing: 8) {
            Text("Last 14 days").font(.system(size: 13, weight: .semibold))
            HStack(alignment: .bottom, spacing: 6) {
                ForEach(usage.days) { day in
                    VStack(spacing: 4) {
                        RoundedRectangle(cornerRadius: 3)
                            .fill(LinearGradient(colors: [Theme.acc, Theme.acc.opacity(0.55)], startPoint: .top, endPoint: .bottom))
                            .frame(width: 22, height: max(3, 80 * CGFloat(day.tokens) / CGFloat(most)))
                        Text(String(day.day.suffix(2))).font(.caption2).foregroundStyle(.secondary)
                    }
                    .help("\(day.day): \(Formats.tokens(day.tokens)) tokens, \(Formats.cost(day.cost))")
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(day.day): \(Formats.tokens(day.tokens)) tokens, \(Formats.cost(day.cost))")
                }
            }
            .frame(height: 100, alignment: .bottom)
        }
    }
}
