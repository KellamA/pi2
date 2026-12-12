#if PI2_DEVELOPMENT
import PiModels
import SwiftUI

@MainActor
struct WakeUpEditor: View {
    let model: AppModel
    let project: TeamsRow
    let team: TeamRow
    let original: WakeUpRow?
    @State private var draft: LeadWakeDraft
    @State private var saveState: LeadWakeSave = .editing
    @State private var sending: Task<Void, Never>?
    @Environment(\.dismiss) private var dismiss

    init(model: AppModel, project: TeamsRow, team: TeamRow, original: WakeUpRow?,
         toolDefinition: ToolDefinitionRead? = nil) {
        self.model = model
        self.project = project
        self.team = team
        self.original = original
        let sample = Self.picture(model, team)
        let fixtureRead = sample?.tool.map { fixture -> ToolDefinitionRead in { try fixture.definition($0, $1) } }
        let work = sample?.work.map {
            LeadWakeDraft.WorkDraft(team: team, in: project, local: WorkLists($0.local), github: GitHubWorkLists($0.github))
        }
        var draft = LeadWakeDraft(team: team, original: original, lead: sample?.lead ?? model.engine.agent(team.lead),
                                 servers: sample?.tool?.servers ?? model.engine.mcpServers,
                                 toolDefinition: fixtureRead ?? toolDefinition, work: work)
        if let kind = sample?.kind.flatMap(LeadWakeDraft.Kind.init(rawValue:)) { draft.newKind = kind }
        if original == nil, let tool = sample?.tool {
            draft.title = "Release queue"
            draft.words = "Look for new releases."
            draft.tool?.selectServer(tool.serverId)
            draft.tool?.selectTool(tool.toolName)
            draft.tool?.arguments = tool.tooDeep == true ? #"{"tags":[[[[[[[[]]]]]]]]}"# : "{}"
        }
        if original == nil, let work = sample?.work {
            draft.title = "Release queue"
            draft.words = "Keep track of new issues and releases."
            draft.work?.selectList(work.list)
            for event in work.events ?? [] { draft.work?.setEvent(event, selected: true) }
        }
        _draft = State(initialValue: draft)
    }

    private var engine: EngineClient { model.engine }
    private var picture: Picture? { Self.picture(model, team) }
    private var name: String { TeamWords.name(of: team, leadName: engine.agent(team.lead)?.name) }
    private var lead: AgentProfile? { picture?.lead ?? engine.agent(team.lead) }
    private var connection: ObjectIdentifier? { engine.session.transport.map(ObjectIdentifier.init) }
    private var liveTeam: TeamRow? {
        guard model.shownProject == team.projectId, model.hubs.tab(team.projectId) == .teams,
              let event = engine.session.teams, event.preview else { return nil }
        let source = picture == nil ? event.visibleProject(team.projectId) : project
        let route = LeadPageRoute(projectID: team.projectId, teamID: team.id)
        guard case .page(let current) = route.destination(preview: true, in: source), current.lead == team.lead else { return nil }
        return current
    }

    var body: some View {
        let choice = draft.kind == .tool ? draft.tool?.choice : nil
        return VStack(spacing: 0) {
            Form {
                Section {
                    if original == nil {
                        Picker("Kind", selection: Binding(get: { draft.newKind }, set: {
                            draft.newKind = $0
                            if $0 != .tool { draft.tool?.selectTool(nil) }
                        })) {
                            ForEach(LeadWakeDraft.Kind.allCases, id: \.self) { Text($0.title).tag($0) }
                        }
                    } else {
                        LabeledContent("Kind", value: draft.kind?.title ?? "—")
                    }
                    if original?.createdBy.kind == "proposal" {
                        Text("in an agent's words").italic().foregroundStyle(Theme.tx2)
                    }
                    TextField("Title", text: $draft.title)
                    LabeledContent("Every") {
                        TextField("Every", text: $draft.minutes).labelsHidden().multilineTextAlignment(.trailing).frame(width: 70)
                            .accessibilityHint("1 to 10,080 minutes")
                        Text(Int(draft.minutes) == 1 ? "minute" : "minutes")
                    }
                    if draft.kind != .work {
                        Picker("When it finds something", selection: $draft.tell) {
                            Text("Only say it fired").tag("fired")
                            Text("Pass on what it found").tag("found")
                        }
                    } else if draft.work != nil {
                        LabeledContent("When it finds something", value: "Only say it fired")
                    }
                }
                Section(wordsLabel) {
                    TextEditor(text: $draft.words).font(.body).frame(minHeight: 60).accessibilityLabel(wordsLabel)
                }
                switch draft.kind {
                case .command: commandFields
                case .tool:
                    if let tool = draft.tool { toolFields(tool) }
                    else { Text("Tool check settings are not available yet.").foregroundStyle(Theme.tx2) }
                case .work:
                    if let work = draft.work { workFields(work) }
                    else { Text("Work-list wake-up settings are not available yet.").foregroundStyle(Theme.tx2) }
                case nil: EmptyView()
                }
                if draft.kind != .work {
                    Text("pi² asks you to allow this check on a card of its own before it runs, and again whenever you change it.")
                        .font(.callout).foregroundStyle(Theme.tx2)
                } else if draft.work != nil {
                    Text("It is on once you save it: it runs nothing of yours and tells \(name) only pi²'s own words.")
                        .font(.callout).foregroundStyle(Theme.tx2)
                }
            }
            .formStyle(.grouped)
            .disabled(saveState == .saving)
            if case .refusal(let words) = saveState {
                Text(verbatim: words).font(.callout).foregroundStyle(.red).padding(.horizontal, 20)
            } else if draft.kind == .tool, let words = draft.tool?.refusal ?? draft.tool?.argumentRefusal {
                Text(verbatim: words).font(.callout).foregroundStyle(.red).padding(.horizontal, 20)
            }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { saveState.cancel(); dismiss() }.keyboardShortcut(.cancelAction)
                Button("Save", action: save).keyboardShortcut(.defaultAction)
                    .disabled(saveState == .saving || liveTeam == nil || liveTeam?.paused != nil || draft.parameters() == nil)
            }
            .padding(16)
        }
        .frame(width: 580, height: draft.kind == .tool && draft.tool != nil ? 800 : 660)
        .onChange(of: lead) { _, lead in draft.refreshVariables(lead); refreshTools() }
        .onChange(of: engine.mcpServers) { _, _ in refreshTools() }
        .onChange(of: liveTeam == nil, initial: true) { _, gone in if gone { dismiss() } }
        .onChange(of: connection) { _, _ in
            draft.tool?.selectTool(nil)
            if saveState == .saving { dismiss() }
        }
        .onDisappear { sending?.cancel(); saveState.cancel() }
        .task { if picture?.result != nil { save() } }
        .task(id: choice?.id) { if let choice { await readDefinition(choice) } }
    }

    private var wordsLabel: String {
        if draft.kind == .work {
            "Your note (not given to \(name): a work-list wake-up tells it only the kind of event, the list and the number)"
        } else {
            "What it tells \(name)"
        }
    }

    @ViewBuilder private var commandFields: some View {
        Section {
            TextField("Command", text: $draft.command, axis: .vertical).fontDesign(.monospaced).lineLimit(2...4)
            Picker("Wake it when", selection: $draft.when) {
                if draft.when == nil { Text("—").tag(nil as String?) }
                Text("its output is not empty").tag("nonempty" as String?)
                Text("its output changes").tag("changed" as String?)
            }
            if draft.team.folderNow == nil { Text("This check needs a folder.").foregroundStyle(Theme.tx2) }
        }
        Section("Variables it gets") {
            let names = draft.variableNames ?? []
            if draft.variableNames == nil { Text("Variable names are not available.").foregroundStyle(Theme.tx2) }
            if !names.isEmpty || !draft.variables.isEmpty {
                ForEach(Set(names).union(draft.variables).sorted(), id: \.self) { name in
                    Toggle(isOn: Binding(get: { draft.variables.contains(name) }, set: { chosen in
                        if chosen { draft.variables.insert(name) } else { draft.variables.remove(name) }
                    })) { Text(verbatim: name) }
                    .disabled(!draft.variables.contains(name) && (draft.variables.count >= 32 || !names.contains(name)))
                }
            } else if draft.variableNames != nil { Text("No variables.").foregroundStyle(Theme.tx2) }
        }
    }

    @ViewBuilder private func toolFields(_ tool: LeadWakeDraft.ToolDraft) -> some View {
        Section {
            Picker("Tool server", selection: Binding(get: { draft.tool?.serverId }, set: { draft.tool?.selectServer($0) })) {
                Text("—").tag(nil as String?)
                ForEach(tool.servers) { Text(verbatim: $0.name).tag($0.id as String?) }
            }
            if tool.servers.isEmpty { Text("No tool servers are available.").foregroundStyle(Theme.tx2) }
            Picker("Tool", selection: Binding(get: { draft.tool?.choice?.tool }, set: { draft.tool?.selectTool($0) })) {
                Text("—").tag(nil as String?)
                ForEach(tool.tools) { Text(verbatim: $0.name).tag($0.toolName as String?) }
            }
            .disabled(tool.tools.isEmpty)
            if tool.serverId != nil && tool.tools.isEmpty { Text("No tools are available.").foregroundStyle(Theme.tx2) }
            if let definition = tool.definition, let server = tool.servers.first(where: { $0.id == tool.serverId }) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("In \(Text(verbatim: server.name))'s words:").foregroundStyle(Theme.tx2)
                    Text(verbatim: definition.description).italic()
                    Text(definition.readOnly ? "Declared read-only" : "Not declared read-only")
                    Text(verbatim: JSONValue.object(definition.inputSchema).displayText)
                        .font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                }
                .fixedSize(horizontal: false, vertical: true)
            } else if tool.choice != nil && tool.refusal == nil {
                ProgressView().controlSize(.small).accessibilityLabel("Reading the tool definition")
            }
        }
        Section("Arguments") {
            if original != nil { Text("Enter the arguments again: pi² shows a check's arguments only on its card.") }
            TextEditor(text: Binding(get: { draft.tool?.arguments ?? "" }, set: { draft.tool?.arguments = $0 }))
                .font(.system(.body, design: .monospaced)).frame(height: 54).accessibilityLabel("Arguments")
            Toggle("Wake it for what is there already", isOn: Binding(get: { draft.tool?.wakeForExisting == true },
                                                                       set: { draft.tool?.wakeForExisting = $0 }))
        }
    }

    @ViewBuilder private func workFields(_ work: LeadWakeDraft.WorkDraft) -> some View {
        Section {
            Picker("Work list", selection: Binding(get: { draft.work?.list }, set: { draft.work?.selectList($0) })) {
                Text("—").tag(nil as String?)
                ForEach(work.lists) { list in workListName(list).tag(list.id as String?) }
            }
            .disabled(work.lists.isEmpty)
            if work.lists.isEmpty { Text("No work lists are available.").foregroundStyle(Theme.tx2) }
            else if work.missingLists { Text("Some work lists are not available.").foregroundStyle(Theme.tx2) }
            if case .work(let saved) = original?.spec, work.list == nil, !work.lists.contains(where: { $0.id == saved.list }) {
                Text("The saved work list is not available.").foregroundStyle(Theme.tx2)
            }
        }
        if !work.availableEvents.isEmpty {
            Section("When") {
                ForEach(work.availableEvents, id: \.self) { event in
                    Toggle(isOn: Binding(get: { draft.work?.events.contains(event.rawValue) == true },
                                         set: { draft.work?.setEvent(event, selected: $0) })) { Text(event.title) }
                }
            }
        }
    }

    private func workListName(_ list: LeadWakeDraft.WorkDraft.List) -> Text {
        if let repository = list.repository { return Text(verbatim: repository) }
        if list.owner.id == team.id { return Text("Kept by pi²") }
        let agentName = engine.agent(list.owner.lead)?.name
        let owner = Text(verbatim: TeamWords.name(of: list.owner, leadName: agentName))
        let attributed = list.owner.confirmedName == nil && agentName != nil ? owner.italic() : owner
        return Text("\(attributed) · kept by pi²")
    }

    private func refreshTools() {
        guard draft.tool != nil else { return }
        draft.tool?.refresh(lead?.id == team.lead ? lead : nil, servers: picture?.tool?.servers ?? engine.mcpServers)
    }

    private func readDefinition(_ choice: LeadWakeDraft.ToolDraft.Choice) async {
        refreshTools()
        guard !Task.isCancelled, liveTeam != nil, draft.kind == .tool, let read = draft.tool?.reading(for: choice) else { return }
        let link = connection
        let result: Result<ToolDefinitionReply, any Error>
        do { result = .success(try await read(choice.serverId, choice.tool)) }
        catch { result = .failure(error) }
        guard !Task.isCancelled, liveTeam != nil, connection == link, draft.kind == .tool else { return }
        refreshTools()
        draft.tool?.receive(result, for: choice)
    }

    private func save() {
        // P17t/P17w wire the live saves after registration. A fixture never sends a request.
        guard sending == nil, draft.kind != .tool || picture?.tool != nil,
              draft.kind != .work || picture?.work != nil else { return }
        let link = connection
        sending = Task {
            defer { sending = nil }
            guard !Task.isCancelled, connection == link, let live = liveTeam, live.paused == nil else { return }
            guard draft.kind != .command || live.folderNow == draft.team.folderNow else {
                saveState = .refusal("The lead's folder changed. Open this editor again.")
                return
            }
            if let original, picture == nil {
                let rows = engine.session.teams?.visibleProject(team.projectId)?.wakeups
                guard rows?.contains(where: { $0.id == original.id && $0.revision == original.revision && $0.team == live.id }) == true else {
                    saveState = .refusal("This wake-up changed. Open it again to edit it.")
                    return
                }
            }
            draft.refreshVariables(lead)
            refreshTools()
            guard let request = saveState.begin(draft, live: true) else { return }
            if picture?.result?.pending == true { return }
            let outcome: Result<JSONValue, any Error>
            if let picture {
                if let error = picture.result?.error { outcome = .failure(EngineError(message: error)) }
                else { outcome = .success(picture.result?.reply ?? .null) }
            } else {
                do { outcome = .success(try await engine.call(request.method, request.params)) }
                catch { outcome = .failure(error) }
            }
            guard !Task.isCancelled, liveTeam != nil, connection == link else { return }
            saveState.finish(outcome)
            if saveState == .closed { dismiss() }
        }
    }

    enum Selection: Identifiable {
        case add, edit(WakeUpRow), closed
        var original: WakeUpRow? { if case .edit(let row) = self { row } else { nil } }
        var id: String { original.map { "edit:\($0.id)" } ?? "add" }
    }

    static func presentation(_ selection: Binding<Selection?>, model: AppModel, team: TeamRow,
                             rows: [WakeUpRow]) -> Binding<Selection?> {
        Binding {
            guard model.engine.session.teams?.preview == true else { return nil }
            if case .closed = selection.wrappedValue { return nil }
            if let chosen = selection.wrappedValue { return chosen }
            guard let sample = picture(model, team) else { return nil }
            if let id = sample.wakeID { return rows.first { $0.id == id }.map(Selection.edit) }
            return .add
        } set: { selection.wrappedValue = $0 ?? .closed }
    }

    private struct Picture: Decodable {
        struct Reply: Decodable { let reply: JSONValue?; let error: String?; let pending: Bool? }
        struct Tool: Decodable {
            let servers: [McpServer]
            let serverId, toolName: String
            let definitions: [String: [String: JSONValue]]
            let tooDeep: Bool?

            func definition(_ serverId: String, _ tool: String) throws -> ToolDefinitionReply {
                guard let wire = definitions[serverId]?[tool] else { throw EngineError(message: "This tool server does not offer that tool now.") }
                return try ToolDefinitionReply.decode(from: JSONEncoder().encode(wire), audience: .mac)
            }
        }
        struct Work: Decodable {
            let local, github: JSONValue?
            let list: String?
            let events: [LeadWakeDraft.WorkDraft.Event]?
        }
        let teamID: String
        let wakeID, kind: String?
        let lead: AgentProfile
        let result: Reply?
        let tool: Tool?
        let work: Work?
    }

    private static var pictures: [URL: Picture?] = [:]

    private static func picture(_ model: AppModel, _ team: TeamRow) -> Picture? {
        guard model.engine.session.teams?.preview == true,
              Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-1399-") == true else { return nil }
        for file in ["lead-page-p15.json", "lead-page-p14.json", "lead-page-p13.json"] {
            let url = model.engine.dataFolder.appendingPathComponent(file)
            if pictures[url] == nil {
                pictures[url] = .some((try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode(Picture.self, from: $0) })
            }
            if let sample = pictures[url] ?? nil, sample.teamID == team.id { return sample }
        }
        return nil
    }
}
#endif
