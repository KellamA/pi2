import LoginItemKit
import Observation
import PiModels
import SwiftUI

/// The tabs of the Settings window, by the names a development build can open it on with `PI2_SHOW=settings:<name>`
/// (docs/development.md). In the order they appear.
enum SettingsTab: String, CaseIterable {
    case general, chat, providers, tools, storage, devices
}

/// The sections of those tabs, by the short names `PI2_SHOW=settings:<tab>#<name>` brings to the top of a tab.
enum SettingsSection: String {
    // General
    case appearance, notifications, agents, summaries, awake, background, updates
    #if PI2_DEVELOPMENT
    case teams
    #endif
    // Chat
    case instructions, newChats = "new-chats", memory, agentNotes = "agent-notes"
    // Providers
    case subscriptions, endpoints, keys
    // Tools
    case servers, commits, priority
    // Storage
    case folder, backup
    // Devices
    case reach, paired
}

#if PI2_DEVELOPMENT
extension SettingsSection: CaseIterable {
    /// The tab the section is on, for a running copy's `show` to name the ones a tab has when refusing another.
    var tab: SettingsTab {
        switch self {
        case .appearance, .notifications, .agents, .summaries, .awake, .background, .updates, .teams: .general
        case .instructions, .newChats, .memory, .agentNotes: .chat
        case .subscriptions, .endpoints, .keys: .providers
        case .servers, .commits, .priority: .tools
        case .folder, .backup: .storage
        case .reach, .paired: .devices
        }
    }
}

/// The Settings window as a development build was last asked for it (`ShowAsked`: `PI2_SHOW` at launch, or a test
/// copy's `show` while it runs): "settings", "settings:<tab>" or "settings:<tab>#<section>". A tab it does not know is
/// General, and a section the tab does not have leaves the tab at its top.
struct SettingsLaunch {
    var tab = SettingsTab.general
    var section: SettingsSection?
    /// On Providers, `#models=<provider>` opens that provider's Models sheet, and `#add-model=<provider>/<id>` its sheet
    /// for adding a model by id, with the id typed and looked up: the provider and, when asked, the id.
    var modelsSheet: (provider: String, adding: String?)?
    /// On Tools, `#variables=<server id>` opens that MCP server's Variables sheet.
    var variablesSheet: String?
    /// On Devices, `#pair` opens the pairing sheet, which asks the engine for a code, `#log=<device's name or id>`
    /// a device's log, and `#start-again` the confirmation of Start Again at This Relay… while the page offers it (#917).
    var devicesSheet: String?

    init?(_ value: String?) {
        guard let value, value == "settings" || value.hasPrefix("settings:") else { return nil }
        let asked = value.dropFirst("settings:".count).split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
        if let name = asked.first, let tab = SettingsTab(rawValue: String(name)) { self.tab = tab }
        if asked.count > 1 {
            let part = String(asked[1])
            section = SettingsSection(rawValue: part)
            if part.hasPrefix("models=") {
                modelsSheet = (String(part.dropFirst("models=".count)), nil)
            } else if part.hasPrefix("add-model=") {
                let target = part.dropFirst("add-model=".count).split(separator: "/", maxSplits: 1)
                if let provider = target.first { modelsSheet = (String(provider), target.count > 1 ? String(target[1]) : "") }
            } else if part.hasPrefix("variables=") {
                variablesSheet = String(part.dropFirst("variables=".count))
            } else if part == "pair" || part == "start-again" || part.hasPrefix("log=") {
                devicesSheet = part
            }
        }
    }

    /// Each sheet asked for opens once per request: the request whose sheet was last taken, as `ShowAsked` counts them.
    /// A request's sheet opens as its tab is drawn, so one asked for while that tab already shows waits until it is
    /// drawn again.
    @MainActor private static var sheetShown = -1
    @MainActor private static var variablesShown = -1
    @MainActor private static var devicesShown = -1
    @MainActor private static var addingShown = -1

    /// The provider whose Models sheet was asked for, once.
    @MainActor static func takeModelsSheet() -> String? {
        guard let sheet = asked?.modelsSheet, asked?.tab == .providers, ShowAsked.shared.take(&sheetShown) else { return nil }
        return sheet.provider
    }

    /// The MCP server whose Variables sheet was asked for, once.
    @MainActor static func takeVariablesSheet() -> String? {
        guard let server = asked?.variablesSheet, asked?.tab == .tools, ShowAsked.shared.take(&variablesShown) else { return nil }
        return server
    }

    /// The Devices tab's sheet that was asked for, once: "pair", "start-again", or "log=<device's name or id>".
    @MainActor static func takeDevicesSheet() -> String? {
        guard let sheet = asked?.devicesSheet, asked?.tab == .devices, ShowAsked.shared.take(&devicesShown) else { return nil }
        return sheet
    }

    /// The id to add to `provider` in its Models sheet, once: empty to open the form with none typed.
    @MainActor static func takeAdding(_ provider: String) -> String? {
        guard let sheet = asked?.modelsSheet, sheet.provider == provider, let adding = sheet.adding,
              ShowAsked.shared.take(&addingShown) else { return nil }
        return adding
    }

    /// What was last asked for, when it was Settings.
    @MainActor static var asked: SettingsLaunch? { SettingsLaunch(ShowAsked.shared.value) }
    /// The request that last opened the window, and the one whose section was last scrolled to: each happens once per
    /// request, so opening Settings again later, or coming back to the tab, shows it as usual.
    @MainActor private static var opened = -1
    @MainActor private static var scrolled = -1

    /// True the first time it is asked, when `PI2_SHOW` asked for Settings at launch. A test copy's `show` opens the
    /// window itself.
    @MainActor static func takeWindow() -> Bool {
        asked != nil && ShowAsked.shared.take(&opened)
    }

    /// Why a running copy's `show` refuses a value: a section after "settings:<tab>#" that the tab does not have. The
    /// forms that open a sheet are left to the tab, which opens it once it has what the sheet needs.
    static func refusal(_ value: String) -> String? {
        guard let asked = SettingsLaunch(value), let hash = value.firstIndex(of: "#") else { return nil }
        let part = String(value[value.index(after: hash)...])
        if ["models=", "add-model=", "variables=", "log="].contains(where: part.hasPrefix) || part == "pair" || part == "start-again" { return nil }
        if let section = asked.section, section.tab == asked.tab { return nil }
        let sections = SettingsSection.allCases.filter { $0.tab == asked.tab }.map { "#\($0.rawValue)" }.joined(separator: ", ")
        return "Settings' \(asked.tab.rawValue.capitalized) tab has no section #\(part); use \(sections)"
    }

    /// Brings the section asked for to the top of `tab`'s form, if `tab` is the one asked for. Parts of a tab fill in
    /// after it first appears (the providers, the MCP servers), which moves the sections below them, so it scrolls
    /// again while the tab settles.
    @MainActor static func scroll(_ tab: SettingsTab, with proxy: ScrollViewProxy) async {
        guard let asked, asked.tab == tab, let section = asked.section, ShowAsked.shared.take(&scrolled) else { return }
        for delay in [100, 400, 1000, 2000] {
            try? await Task.sleep(for: .milliseconds(delay))
            proxy.scrollTo(section, anchor: .top)
        }
    }
}
#endif

extension View {
    /// For the form of a Settings tab, whose sections carry a `SettingsSection` as their id: lets a development build
    /// open the tab with one of them at the top.
    func settingsPage(_ tab: SettingsTab) -> some View {
        #if PI2_DEVELOPMENT
        ScrollViewReader { proxy in
            // Again for each request of a test copy's `show`, so a section asked for on the tab already shown is
            // brought up too (#768).
            task(id: ShowAsked.shared.count) { await SettingsLaunch.scroll(tab, with: proxy) }
        }
        #else
        self
        #endif
    }
}

struct SettingsView: View {
    let engine: EngineClient
    let model: AppModel
    @State private var refresh = ModelsRefreshState()
    @State private var tab: SettingsTab = {
        #if PI2_DEVELOPMENT
        if let asked = SettingsLaunch.asked { return asked.tab }
        #endif
        return .general
    }()

    var body: some View {
        TabView(selection: $tab) {
            GeneralSettings(engine: engine, home: engine.dataFolder.path)
                .tabItem { Label("General", systemImage: "gearshape") }
                .tag(SettingsTab.general)
            ChatSettingsView(engine: engine)
                .tabItem { Label("Chat", systemImage: "bubble.left.and.bubble.right") }
                .tag(SettingsTab.chat)
            ProvidersSettings(engine: engine, refresh: refresh)
                .tabItem { Label("Providers", systemImage: "key") }
                .tag(SettingsTab.providers)
            ToolsSettings(engine: engine)
                .tabItem { Label("Tools", systemImage: "wrench.and.screwdriver") }
                .tag(SettingsTab.tools)
            StorageSettings(engine: engine)
                .tabItem { Label("Storage", systemImage: "externaldrive") }
                .tag(SettingsTab.storage)
            // Behind the iPhone preview (docs/iphone.md decision 19): with it off, the tab holds its switch alone. In
            // every build, a release build too (#1158; a development build's alone from #679 until then).
            DevicesSettings(engine: engine)
                .tabItem { Label("Devices", systemImage: "iphone") }
                .tag(SettingsTab.devices)
        }
        .frame(width: 660, height: 600)
        .onDisappear { refresh = ModelsRefreshState() }
        #if PI2_DEVELOPMENT
        // The tab `scripts/test-copy show <suffix> settings:<tab>` asked for while the app runs (#553): taken when the
        // window opens, and moved to when it is already open.
        .onAppear { if let live = model.settingsTabLive { tab = live } }
        .onChange(of: model.settingsTabLive) { _, live in if let live { tab = live } }
        #endif
    }
}

struct GeneralSettings: View {
    let engine: EngineClient
    /// This copy's data folder.
    let home: String
    @AppStorage(Notifier.defaultsKey) private var notify = false
    @AppStorage(Notifier.limitsKey) private var notifyLimits = true
    @AppStorage(AppAppearance.key) private var appearance = AppAppearance.dark.rawValue
    @State private var denied = false

    var body: some View {
        Form {
            Section {
                Picker("Appearance", selection: $appearance) {
                    ForEach(AppAppearance.allCases) { Text($0.title).tag($0.rawValue) }
                }
                .onChange(of: appearance) { _, value in AppAppearance.apply(AppAppearance(rawValue: value) ?? .dark) }
            } footer: {
                Text("pi² is designed dark first. Light follows the same palette.").formFooter()
            }
            .id(SettingsSection.appearance)
            Section {
                Toggle("Notify me when an agent needs me", isOn: $notify)
                    .onChange(of: notify) { _, on in
                        guard on else { return }
                        Task {
                            if await !Notifier.shared.requestPermission() {
                                notify = false
                                denied = true
                            }
                        }
                    }
                Toggle("Notify me when a subscription’s limit is reached, and when work carries on", isOn: $notifyLimits)
                    .onChange(of: notifyLimits) { _, on in
                        guard on else { return }
                        Task {
                            if await !Notifier.shared.requestPermission() {
                                notifyLimits = false
                                denied = true
                            }
                        }
                    }
                if denied {
                    Text("macOS is not allowing notifications from pi². Turn them on in System Settings › Notifications.")
                        .font(.callout).foregroundStyle(.orange)
                }
            } footer: {
                Text("Approvals and questions are shown as notifications while pi² is in the background. The Dock icon always shows how many are waiting. A run a provider refuses for its limit waits and carries on by itself; the Dashboard says so either way, and the second switch adds a notification once when the limit is reached and once when work carries on.").formFooter()
            }
            .id(SettingsSection.notifications)
            #if PI2_DEVELOPMENT
            TeamsPreviewSetting(engine: engine).id(SettingsSection.teams)
            #endif
            AgentDefaultSettings(engine: engine)
                .id(SettingsSection.agents)
            CompactionDefaultSettings(engine: engine)
                .id(SettingsSection.summaries)
            AwakeSettings(engine: engine)
                .id(SettingsSection.awake)
            BackgroundSettings(home: home)
                .id(SettingsSection.background)
            UpdateSettings()
                .id(SettingsSection.updates)
        }
        .formStyle(.grouped)
        .settingsPage(.general)
    }
}

/// How long the engine lives: with the app, after it quits, or from login.
struct BackgroundSettings: View {
    static let keepEngineKey = "keepEngineAfterQuit"
    @AppStorage(BackgroundSettings.keepEngineKey) private var keepEngine = false
    /// This copy's data folder. Only the copy whose data folder the login item serves may change it.
    let home: String
    @State private var loginItem = EngineLoginItem.installedItem
    @State private var error: String?

    var body: some View {
        Section {
            Toggle("Keep agents running after I quit pi²", isOn: $keepEngine)
            let atLogin = EngineLoginItem.switchState(loginItem, home: home)
            // A closure, not the method itself: Swift 6.3 (Xcode 26) crashes turning a method into a binding's setter.
            Toggle("Start the engine when I log in", isOn: Binding(get: { atLogin == .on }, set: { setLoginItem($0) }))
                .disabled(atLogin.isUnavailable)
            if case .unavailable(let why) = atLogin { Text(why).font(.callout).foregroundStyle(.secondary) }
            if let error { Text(error).font(.callout).foregroundStyle(.red) }
        } header: {
            Text("In the background")
        } footer: {
            Text("Closing the window always leaves pi² in the menu bar with agents running. These settings cover quitting the app and restarting the Mac, so schedules and long runs carry on.\(EngineClient.isSelfContained ? " If you move the app or it updates, the engine and the login item follow it the next time pi² opens." : " This development build runs the engine from its source folder, so that folder must stay where it is.")").formFooter()
        }
    }

    private func setLoginItem(_ on: Bool) {
        error = nil
        if on {
            guard let (node, main) = EngineClient.enginePaths else {
                error = "This build does not know where its engine is."
                return
            }
            do {
                try EngineLoginItem.install(node: node, main: main, home: home)
            } catch {
                self.error = "Could not install the login item: \(error.localizedDescription)"
            }
        } else {
            do {
                try EngineLoginItem.remove(home: home)
            } catch {
                self.error = "Could not remove the login item: \(error.localizedDescription)"
            }
        }
        loginItem = EngineLoginItem.installedItem
    }
}

@MainActor @Observable
private final class ModelsRefreshState {
    private(set) var running = false
    private(set) var scope: String?
    private(set) var result: ModelsRefresh?

    func start(_ engine: EngineClient, id: String? = nil) {
        guard !running else { return }
        running = true
        scope = id
        result = nil
        Task {
            defer { running = false }
            do {
                let answer = try await engine.call("providers.refresh", id.map { ["id": $0] } ?? [:])
                result = try JSONDecoder().decode(ModelsRefresh.self, from: JSONEncoder().encode(answer))
            } catch {
                engine.lastError = error.localizedDescription
            }
        }
    }
}

private struct RefreshModelsButton: View {
    let running: Bool
    let at: Double?
    let action: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Button(running ? "Refreshing…" : "Refresh Models", action: action)
                .disabled(running)
            if let at {
                let when = Date(timeIntervalSince1970: at / 1000).formatted(date: .abbreviated, time: .shortened)
                Text("Last refreshed \(when)")
            } else {
                Text("Not refreshed yet")
            }
        }
        .font(.callout)
        .foregroundStyle(.secondary)
    }
}

private struct RefreshModelResults: View {
    let providers: [ModelsRefresh.Provider]
    let add: (String, String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(providers) { provider in
                if let line = provider.line { Text(verbatim: line) }
                ForEach(provider.unplaced) { model in
                    HStack(alignment: .firstTextBaseline) {
                        Text(verbatim: provider.unplacedLine(for: model))
                        Button("Add by ID…") { add(provider.id, model.id) }
                            .accessibilityLabel("Add \(model.id) by ID")
                    }
                }
                if let leftOut = provider.leftOutLine { Text(verbatim: leftOut) }
            }
        }
        .font(.callout)
        .textSelection(.enabled)
    }
}

private struct ModelsTarget: Identifiable {
    let provider: ProviderInfo
    var addingID: String?
    var id: String { provider.id }
}

private struct ProvidersSettings: View {
    let engine: EngineClient
    let refresh: ModelsRefreshState
    @State private var search = ""
    @State private var keyTarget: ProviderInfo?
    @State private var addingEndpoint = false
    @State private var editingEndpoint: ProviderInfo?
    @State private var modelsTarget: ModelsTarget?

    /// How many of a provider's models the pickers offer, and the button that changes it.
    @ViewBuilder
    private func modelsButton(_ provider: ProviderInfo) -> some View {
        let all = engine.allModels.filter { $0.provider == provider.id }
        let shown = all.filter { $0.hidden != true }.count
        Button(shown == all.count ? "Models…" : "Models (\(shown) of \(all.count))…") {
            modelsTarget = ModelsTarget(provider: provider)
        }
        .help("Choose which of \(provider.name)'s models appear in the model menus")
    }

    private var subscriptions: [ProviderInfo] {
        engine.providers.filter { $0.oauth?.subscription == true }
    }
    private var keyProviders: [ProviderInfo] {
        engine.providers
            .filter { $0.keyAuth && (search.isEmpty || $0.name.localizedCaseInsensitiveContains(search)) }
            .sorted { ($0.status != nil ? 0 : 1, $0.name.lowercased()) < ($1.status != nil ? 0 : 1, $1.name.lowercased()) }
    }
    private var endpoints: [ProviderInfo] { engine.providers.filter { $0.kind == "custom" } }
    private var connected: [ProviderInfo] {
        engine.providers.filter { ($0.kind == "builtin" && $0.status != nil) || $0.kind == "custom" }
    }

    var body: some View {
        Form {
            Section {
                RefreshModelsButton(running: refresh.running, at: connected.compactMap(\.refreshedAt).max()) {
                    refresh.start(engine)
                }
                .disabled(connected.isEmpty)
                if refresh.scope == nil, let result = refresh.result, !result.providers.isEmpty {
                    RefreshModelResults(providers: result.providers) { id, model in
                        if let provider = engine.providers.first(where: { $0.id == id }) {
                            modelsTarget = ModelsTarget(provider: provider, addingID: model)
                        }
                    }
                }
            }

            Section {
                ForEach(subscriptions) { provider in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(provider.oauth?.name ?? provider.name)
                            Text(provider.status?.type == "oauth" ? "Signed in · \(provider.modelCount) models" : "Not signed in")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if provider.status?.type == "oauth" {
                            modelsButton(provider)
                            Button("Sign Out") { engine.perform("providers.logout", ["id": provider.id]) }
                        } else {
                            Button("Sign In…") { engine.startSignIn(provider) }
                        }
                    }
                }
            } header: {
                Text("Subscriptions")
            } footer: {
                Text("Sign-in uses your existing plan. Each provider decides whether its subscription may be used from other apps; check their terms.").formFooter()
            }
            .id(SettingsSection.subscriptions)

            Section {
                ForEach(endpoints) { provider in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(provider.name)
                            Text("\(provider.endpoint?.baseUrl ?? "") · \(provider.modelCount) model\(provider.modelCount == 1 ? "" : "s")")
                                .font(.caption).foregroundStyle(.secondary)
                            if let notice = EndpointKeyEntry(provider.endpoint).notice {
                                Text(notice)
                                    .font(.caption).foregroundStyle(Theme.warn)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        Spacer()
                        modelsButton(provider)
                        Button("Edit…") { editingEndpoint = provider }
                            .help("Change this endpoint's address or models, or say what each model can do: its context window, pictures and thinking")
                        Button("Remove", role: .destructive) { engine.perform("endpoints.remove", ["id": provider.id]) }
                    }
                }
                Button("Add Endpoint…") { addingEndpoint = true }
            } header: {
                Text("Hosted and local endpoints")
            } footer: {
                Text("Any server that speaks the OpenAI or Anthropic API: Ollama, LM Studio, vLLM, llama.cpp, or a gateway you run.").formFooter()
            }
            .id(SettingsSection.endpoints)

            Section("API keys") {
                TextField("Search providers", text: $search)
                ForEach(keyProviders) { provider in
                    HStack {
                        Circle().fill(provider.status != nil ? Color.green : Color.secondary.opacity(0.35)).frame(width: 8, height: 8)
                        Text(provider.name)
                        Spacer()
                        Text(provider.statusText).font(.caption).foregroundStyle(.secondary)
                        if provider.status != nil { modelsButton(provider) }
                        if provider.status?.source == "stored credential" {
                            Button("Remove") { engine.perform("providers.logout", ["id": provider.id]) }
                        } else if provider.status == nil {
                            Button("Add Key…") { keyTarget = provider }
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .id(SettingsSection.keys)
        }
        .formStyle(.grouped)
        .settingsPage(.providers)
        .sheet(item: $keyTarget) { provider in
            KeySheet(engine: engine, provider: provider)
        }
        .sheet(item: $modelsTarget) { target in
            ModelsSheet(engine: engine, target: target, refresh: refresh)
        }
        #if PI2_DEVELOPMENT
        .task {
            // The providers arrive a moment after the tab appears.
            guard let wanted = SettingsLaunch.takeModelsSheet() else { return }
            for _ in 0..<100 {
                if let provider = connected.first(where: { $0.id == wanted }) {
                    modelsTarget = ModelsTarget(provider: provider)
                    return
                }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
        #endif
        .sheet(isPresented: $addingEndpoint) {
            EndpointSheet(engine: engine)
        }
        .sheet(item: $editingEndpoint) { provider in
            EndpointSheet(engine: engine, existing: provider.endpoint)
        }
        .sheet(isPresented: Binding(get: { engine.signIn != nil }, set: { if !$0 { engine.cancelSignIn() } })) {
            SignInSheet(engine: engine)
        }
    }
}

/// Which of one provider's models the model menus offer.
private struct ModelsSheet: View {
    let engine: EngineClient
    let target: ModelsTarget
    let refresh: ModelsRefreshState
    @State private var error: String?
    @State private var query = ""
    @FocusState private var searching: Bool
    @Environment(\.dismiss) private var dismiss
    /// A model to add by its id (an empty id) or one added by hand to change.
    @State private var adding: AddModelTarget?
    @State private var removing: ModelInfo?
    @State private var newBadges: Set<String> = []
    @State private var opened = false

    /// The sheet's own copy of the choice, so quick ticks build on each other without waiting for the engine.
    @State private var hidden: Set<String> = []

    private var provider: ProviderInfo {
        engine.providers.first { $0.id == target.id } ?? target.provider
    }

    /// By name, those added by hand first, where they can be found again.
    private var models: [ModelInfo] {
        engine.allModels.filter { $0.provider == provider.id }.sorted {
            ($0.addedByHand == true) != ($1.addedByHand == true) ? $0.addedByHand == true : $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
    }
    private func isShown(_ model: ModelInfo) -> Bool { model.unlisted != true && !hidden.contains(model.id) }
    private var filtering: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }
    private var modelChoices: Set<String> { Set(models.filter { $0.unlisted != true }.map(\.id)) }
    private var newIDs: Set<String> { Set(models.filter { $0.new == true }.map(\.id)) }

    private var visibleResult: ModelsRefresh.Provider? {
        guard refresh.scope == provider.id else { return nil }
        return refresh.result?.shown(for: provider)
    }

    /// The models the search leaves: every word typed has to be in the model's name or its id.
    private func matching(_ rows: [ModelInfo]) -> [ModelInfo] {
        let words = query.split(whereSeparator: { $0.isWhitespace }).map { String($0) }
        guard !words.isEmpty else { return rows }
        return rows.filter { model in
            words.allSatisfy { word in
                model.name.range(of: word, options: [.caseInsensitive, .diacriticInsensitive]) != nil
                    || model.id.range(of: word, options: [.caseInsensitive, .diacriticInsensitive]) != nil
            }
        }
    }

    var body: some View {
        // Adding a model takes the sheet's place rather than opening a sheet over it, which SwiftUI does not always show.
        Group {
            if let target = adding {
                AddModelForm(engine: engine, provider: provider, editing: target.id.isEmpty ? nil : target.id, typed: target.typed) { adding = nil }
            } else {
                list
            }
        }
        .task {
            if let typed = target.addingID {
                adding = AddModelTarget(id: "", typed: typed)
                return
            }
            #if PI2_DEVELOPMENT
            if let typed = SettingsLaunch.takeAdding(provider.id) { adding = AddModelTarget(id: "", typed: typed) }
            #endif
        }
        .onChange(of: newIDs, initial: true) { _, ids in
            newBadges.formUnion(ids)
            // Keep the badges in this window even after the engine clears them for the next opening.
            if !opened || !ids.isEmpty {
                opened = true
                engine.perform("providers.seen", ["id": provider.id])
            }
        }
        .onChange(of: modelChoices, initial: true) { previous, current in
            // A refresh can add a hidden model while the sheet is open. Take the engine's setting for any new
            // choice, without rolling back quick ticks on other models while their own events are still in flight.
            for model in models where current.contains(model.id) && (previous == current || !previous.contains(model.id)) {
                if model.hidden == true { hidden.insert(model.id) } else { hidden.remove(model.id) }
            }
        }
        .confirmationDialog(
            "Remove \(removing?.name ?? "this model")?",
            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
            presenting: removing
        ) { model in
            Button("Remove", role: .destructive) { remove(model) }
        } message: { model in
            Text(removalNote(model))
        }
    }

    private var list: some View {
        // Send the same unfiltered snapshot the controls were drawn from, not a newer engine list.
        let rows = models
        let matches = matching(rows)
        let matchChoices = matches.filter { $0.unlisted != true }
        let shown = rows.filter(isShown).count
        return VStack(alignment: .leading, spacing: 12) {
            Text("\(provider.name) models").font(.headline)
            Text("Ticked models appear in the model menus. A hidden model that a conversation or agent already uses keeps working.")
                .font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6) {
                TextField("Search", text: $query, prompt: Text("Search by name or id"))
                    .textFieldStyle(.roundedBorder)
                    .focused($searching)
                    .accessibilityLabel("Search models")
                if !query.isEmpty {
                    Button("Clear Search", systemImage: "xmark.circle.fill") {
                        query = ""
                        searching = true
                    }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.borderless)
                    .help("Clear the search")
                }
            }
            HStack {
                // With a search typed, the two buttons act on what it found and leave the rest as it is.
                Button(filtering ? "Select Matches" : "Select All") { setShown(true, choices: matchChoices, rows: rows) }
                    .disabled(refresh.running || matchChoices.allSatisfy(isShown))
                    .help(filtering ? "Tick every model the search found" : "Tick every model")
                Button(filtering ? "Deselect Matches" : "Deselect All") { setShown(false, choices: matchChoices, rows: rows) }
                    .disabled(refresh.running || matchChoices.allSatisfy { !isShown($0) })
                    .help(filtering ? "Untick every model the search found" : "Untick every model, to then pick the few you want")
                Spacer()
                Button("Newest Only") { apply(.newest, rows: rows) }
                    .disabled(refresh.running || rows.allSatisfy { $0.unlisted == true })
                    .help("Keep the newest version of each model family, such as one Opus, one Sonnet and one Haiku")
            }
            List(matches) { model in modelRow(model, rows: rows) }
            .listStyle(.bordered)
            .frame(minHeight: 150, maxHeight: .infinity)
            .layoutPriority(-1)
            .overlay {
                if matches.isEmpty, filtering { ContentUnavailableView.search(text: query) }
            }
            if provider.kind == "builtin" {
                HStack(alignment: .firstTextBaseline) {
                    Button("Add a Model by ID…") { adding = AddModelTarget(id: "") }
                        .help("Add a model that pi² does not list yet, such as one released today, by the id \(provider.name) gives it")
                    Text("For a model newer than pi²'s list. It uses this \(provider.status?.type == "oauth" ? "sign-in" : "key").")
                        .font(.callout).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            refreshRow
            if shown == 0, !rows.isEmpty {
                Text("None are ticked, so \(provider.name) has no models in the model menus.")
                    .font(.callout).foregroundStyle(Theme.warn)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let error { Text(error).font(.callout).foregroundStyle(.red) }
            HStack {
                Text(filtering ? "\(matches.count) found · \(shown) of \(rows.count) showing" : "\(shown) of \(rows.count) showing")
                    .font(.callout).foregroundStyle(.secondary)
                    .monospacedDigit()
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 520, height: provider.kind == "builtin" ? 592 : 560)
        .onAppear { searching = true }
    }

    private func modelRow(_ model: ModelInfo, rows: [ModelInfo]) -> some View {
        HStack {
            Toggle(isOn: Binding(
                get: { isShown(model) },
                set: { show in
                    guard modelChoices.contains(model.id), !refresh.running else { return }
                    if show { hidden.remove(model.id) } else { hidden.insert(model.id) }
                    apply(.hidden(hidden), rows: rows)
                }
            )) {
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 6) {
                        Text(verbatim: model.name)
                        if model.new == true || newBadges.contains(model.id) { Tag("New", .acc) }
                    }
                    Text(verbatim: model.id).font(.caption.monospaced()).foregroundStyle(.secondary)
                    if model.found == "refresh" {
                        Text("from \(provider.name)'s list").font(.caption).foregroundStyle(.secondary)
                    }
                    if model.unlisted == true {
                        Text("No longer listed by \(provider.name)").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            .disabled(refresh.running || model.unlisted == true)
            Spacer(minLength: 0)
            if model.addedByHand == true {
                Tag("Added by hand", .acc)
                    .help("Added by its id. Its settings were taken from a model pi² knows; its price is not known.")
                Button("Edit…") { adding = AddModelTarget(id: model.id) }
                    .help("Change what pi² assumes about this model")
            }
            if model.addedByHand == true || model.found == "refresh" {
                Button("Remove") { removing = model }
                    .accessibilityLabel("Remove \(model.name)")
                    .help("Remove this model from pi²")
            }
        }
    }

    @ViewBuilder
    private var refreshRow: some View {
        RefreshModelsButton(running: refresh.running, at: provider.refreshedAt) { refresh.start(engine, id: provider.id) }
        if let ask = provider.ask, !ask.can, let why = ask.why {
            Text("\(why) Add a model by its id instead.")
                .font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        if let result = visibleResult {
            let lines = RefreshModelResults(providers: [result]) { _, id in
                adding = AddModelTarget(id: "", typed: id)
            }
            if result.unplaced.isEmpty {
                lines.fixedSize(horizontal: false, vertical: true)
            } else {
                ScrollView { lines.frame(maxWidth: .infinity, alignment: .leading) }
                    .frame(height: 104)
            }
        } else if let why = provider.refreshFailed {
            Text(verbatim: why)
                .font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        }
    }

    /// What removing an added model does to what uses it.
    private func removalNote(_ model: ModelInfo) -> String {
        let agents = engine.allAgents.filter { $0.model == model.ref }.map(\.name)
        let users = agents.isEmpty ? "" : " \(ListFormatter.localizedString(byJoining: agents)) \(agents.count == 1 ? "uses" : "use") it, and will start new conversations on the default model instead."
        return "A conversation that uses it stops with a message at its next turn, until another model is chosen.\(users) You can add it again later."
    }

    private func remove(_ model: ModelInfo) {
        Task {
            do {
                try await engine.call("providers.removeModel", ["provider": provider.id, "id": model.id])
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    /// Ticks or unticks every model the search leaves (all of them when nothing is typed) in one step.
    private func setShown(_ show: Bool, choices: [ModelInfo], rows: [ModelInfo]) {
        let ids = choices.map(\.id)
        if show { hidden.subtract(ids) } else { hidden.formUnion(ids) }
        apply(.hidden(hidden), rows: rows)
    }

    private func apply(_ change: ModelVisibilityChange, rows: [ModelInfo]) {
        let params = change.parameters(provider: target.id, rows: rows)
        Task {
            do {
                let result = try await engine.call("providers.setHiddenModels", params)
                // "Newest only" is worked out by the engine; take its answer.
                if case .newest = change, let chosen = result["hidden"]?.arrayValue { hidden = Set(chosen.compactMap(\.stringValue)) }
                error = nil
            } catch {
                self.error = error.localizedDescription
                hidden = Set(models.filter { $0.hidden == true && $0.unlisted != true }.map(\.id))
            }
        }
    }
}

struct AddModelTarget: Identifiable {
    /// The id of a model added by hand, to change it; empty to add a new one.
    let id: String
    /// For a new one, an id already typed and looked up.
    var typed: String?
}

/// Adds a model by its id to a built-in provider, or changes one added so: pi² proposes its settings from a model of
/// the provider it knows, shows them, and the person changes what they know better. Shown in the Models sheet's place.
struct AddModelForm: View {
    let engine: EngineClient
    let provider: ProviderInfo
    /// The model added by hand being changed; nil when adding one.
    let editing: String?
    /// For a new one, an id already typed, to look up at once.
    var typed: String?
    /// Back to the list of models, when added or cancelled.
    let close: () -> Void
    @State private var id = ""
    @State private var draft: ModelDraft?
    @State private var contextText = ""
    @State private var maxText = ""
    @State private var thinks = false
    @State private var levels: Set<String> = []
    @State private var error: String?
    @State private var working = false
    @FocusState private var typingId: Bool

    /// pi-ai's thinking levels, in order.
    private static let allLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
    private static let apiNames = [
        "openai-responses": "OpenAI Responses", "openai-codex-responses": "OpenAI Codex Responses", "openai-completions": "OpenAI chat completions",
        "anthropic-messages": "Anthropic Messages", "google-generative-ai": "Google Gemini", "google-vertex": "Google Vertex",
        "mistral-conversations": "Mistral", "bedrock-converse-stream": "Amazon Bedrock", "azure-openai-responses": "Azure OpenAI Responses",
    ]
    private func apiName(_ api: String) -> String { Self.apiNames[api] ?? api }

    private var trimmedId: String { id.trimmingCharacters(in: .whitespaces) }
    /// The draft is for what is typed, not an id typed before it.
    private var current: ModelDraft? { draft?.id == trimmedId ? draft : nil }
    private var contextWindow: Int? { Int(contextText.filter { $0 != "," && $0 != " " }) }
    private var maxTokens: Int? { Int(maxText.filter { $0 != "," && $0 != " " }) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Form {
                Section {
                    HStack {
                        TextField("Model ID", text: $id, prompt: Text("gpt-6.2-sol"))
                            .focused($typingId)
                            .onSubmit { lookUp() }
                            .disabled(editing != nil)
                        if editing == nil {
                            Button("Look Up") { lookUp() }
                                .disabled(trimmedId.isEmpty || working || current != nil)
                        }
                    }
                } header: {
                    Text(editing == nil ? "Add a model to \(provider.name)" : "Change a model added to \(provider.name)")
                } footer: {
                    Text("The id as \(provider.name) names it, as in its announcement or documentation, such as gpt-6.2-sol rather than GPT 6.2 Sol. pi² does not ask \(provider.name) about it until a conversation uses it.").formFooter()
                }
                if let draft = current {
                    Section {
                        Picker("Based on", selection: Binding(get: { draft.basedOn }, set: { redraft(["basedOn": $0]) })) {
                            ForEach(draft.templates) { Text("\($0.name) (\($0.id))").tag($0.id) }
                        }
                        if draft.apis.count > 1 {
                            Picker("API", selection: Binding(get: { draft.api }, set: { redraft(["api": $0]) })) {
                                ForEach(draft.apis, id: \.self) { Text(apiName($0)).tag($0) }
                            }
                        } else {
                            LabeledContent("API", value: apiName(draft.api))
                        }
                        TextField("Name", text: Binding(get: { self.draft?.name ?? "" }, set: { self.draft?.name = $0 }))
                        TextField("Context size, in tokens", text: $contextText)
                        TextField("Longest answer, in tokens", text: $maxText)
                        Toggle("Can see pictures", isOn: Binding(get: { self.draft?.vision ?? false }, set: { self.draft?.vision = $0 }))
                        Toggle("Thinks before answering", isOn: Binding(get: { thinks }, set: { on in
                            thinks = on
                            // Switched on with no level to think at: the usual three.
                            if on, levels.allSatisfy({ $0 == "off" }) { levels.formUnion(["low", "medium", "high"]) }
                        }))
                        if thinks {
                            LabeledContent("Thinking levels") {
                                HStack(spacing: 4) {
                                    ForEach(Self.allLevels, id: \.self) { level in
                                        Toggle(level.capitalized, isOn: Binding(
                                            get: { levels.contains(level) },
                                            set: { if $0 { levels.insert(level) } else { levels.remove(level) } }
                                        ))
                                        .toggleStyle(.button)
                                        .controlSize(.small)
                                    }
                                }
                            }
                        }
                    } header: {
                        Text(takenFrom(draft))
                    } footer: {
                        if !draft.editing, draft.told?.contains("thinking levels") != true {
                            Text("Thinking levels are copied from \(draft.basedOnName) and may not all work on this model.").formFooter()
                        }
                        Text("pi² does not know this model's price: Usage counts its tokens and shows no cost. It uses your \(provider.name) \(provider.status?.type == "oauth" ? "sign-in" : "key"). If \(provider.name) does not offer the model to it, a conversation that uses it stops and says so. Once pi²'s own list has the model, that entry takes this one's place.").formFooter()
                    }
                }
            }
            .formStyle(.grouped)

            if let error {
                Text(error).font(.callout).foregroundStyle(.red).padding(.horizontal, 20).padding(.bottom, 8)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { close() }.keyboardShortcut(.cancelAction)
                Button(editing == nil ? "Add Model" : "Save") { save() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(current == nil || contextWindow == nil || maxTokens == nil || working)
            }
            .padding(20)
        }
        .frame(width: 560, height: 560)
        .onAppear {
            if let start = editing ?? typed.flatMap({ $0.isEmpty ? nil : $0 }) {
                id = start
                lookUp()
            } else {
                typingId = true
            }
        }
    }

    private func takenFrom(_ draft: ModelDraft) -> String {
        if let told = draft.told, !told.isEmpty {
            let said = ListFormatter.localizedString(byJoining: told)
            return "\(said.prefix(1).uppercased() + said.dropFirst()) as \(draft.providerName) says; the rest taken from \(draft.basedOnName). Change anything you know is different."
        }
        return switch draft.match {
        case "family": "Taken from \(draft.basedOnName), the newest \(draft.providerName) model of the same family. Change anything you know is different."
        case "nearest": "pi² knows no \(draft.providerName) model of this family. Taken from \(draft.basedOnName), the closest: check these."
        default: "Taken from \(draft.basedOnName)."
        }
    }

    private func lookUp() {
        guard !trimmedId.isEmpty, current == nil else { return }
        redraft([:])
    }

    /// Asks the engine for its proposal for the id typed, based on another model or speaking another API if asked.
    private func redraft(_ choice: [String: String]) {
        working = true
        error = nil
        var params: [String: Any] = ["provider": provider.id, "id": trimmedId]
        for (key, value) in choice { params[key] = value }
        let name = draft?.name
        Task {
            defer { working = false }
            do {
                let result = try await engine.call("providers.draftModel", params)
                var proposed = try JSONDecoder().decode(ModelDraft.self, from: JSONEncoder().encode(result))
                // A name typed already is kept when only what it is based on changes.
                if !choice.isEmpty, let name, draft?.id == proposed.id { proposed.name = name }
                draft = proposed
                contextText = String(proposed.contextWindow)
                maxText = String(proposed.maxTokens)
                levels = Set(proposed.thinkingLevels)
                thinks = !proposed.thinkingLevels.filter { $0 != "off" }.isEmpty
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func save() {
        guard let draft = current, let contextWindow, let maxTokens else { return }
        working = true
        error = nil
        let chosen = thinks ? Self.allLevels.filter { levels.contains($0) } : []
        Task {
            defer { working = false }
            do {
                try await engine.call("providers.addModel", [
                    "provider": provider.id, "id": draft.id, "name": draft.name, "basedOn": draft.basedOn,
                    "contextWindow": contextWindow, "maxTokens": maxTokens, "vision": draft.vision, "thinkingLevels": chosen,
                ])
                close()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

struct KeySheet: View {
    let engine: EngineClient
    let provider: ProviderInfo
    @State private var key = ""
    @State private var error: String?
    @State private var saving = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("\(provider.name) API key").font(.headline)
            SecureField("Paste the key", text: $key)
                .textFieldStyle(.roundedBorder)
                .onSubmit(save)
            Text("Stored in your macOS Keychain. It is never written to pi²'s own files.")
                .font(.caption).foregroundStyle(.secondary)
            if let error { Text(error).font(.callout).foregroundStyle(.red) }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Save") { save() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(key.trimmingCharacters(in: .whitespaces).isEmpty || saving)
            }
        }
        .padding(20)
        .frame(width: 420)
    }

    private func save() {
        saving = true
        Task {
            do {
                try await engine.call("providers.setKey", ["id": provider.id, "key": key])
                dismiss()
            } catch {
                self.error = error.localizedDescription
                saving = false
            }
        }
    }
}

struct EndpointSheet: View {
    let engine: EngineClient
    /// The endpoint being changed; nil when adding one.
    var existing: EndpointConfig?
    @State private var name = ""
    @State private var baseUrl = ""
    @State private var api = "openai-completions"
    /// The key typed, for the address and API style shown as it was typed and no other (#1747).
    @State private var key = EndpointTypedKey()
    /// The models listed and which are on; see `EndpointModelChoices` for why one a refresh adds follows the address.
    @State private var choices = EndpointModelChoices()
    /// What the person changed of each model, by its id: its context window, whether it sees pictures and whether it
    /// thinks. A server cannot be asked the last two, so they are the person's to say. Kept for a model unticked and
    /// ticked again, and through a fetch of the server's list.
    @State private var edits: [String: EndpointModelEdit] = [:]
    @State private var manualModel = ""
    @State private var error: String?
    @State private var working = false
    @State private var fetching = false
    @Environment(\.dismiss) private var dismiss

    private let presets = [
        ("Ollama", "http://localhost:11434/v1"),
        ("LM Studio", "http://localhost:1234/v1"),
        ("llama.cpp", "http://localhost:8080/v1"),
        ("vLLM", "http://localhost:8000/v1"),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Form {
                Section {
                    Picker("Start from", selection: Binding(get: { "" }, set: { choice in
                        if let preset = presets.first(where: { $0.0 == choice }) {
                            name = preset.0
                            baseUrl = preset.1
                            api = "openai-completions"
                        }
                    })) {
                        Text("Custom").tag("")
                        ForEach(presets, id: \.0) { Text($0.0).tag($0.0) }
                    }
                    TextField("Name", text: $name, prompt: Text("Home GPU box"))
                    TextField("Base URL", text: $baseUrl, prompt: Text("http://localhost:11434/v1"))
                    Picker("API style", selection: $api) {
                        Text("OpenAI chat completions").tag("openai-completions")
                        Text("OpenAI responses").tag("openai-responses")
                        Text("Anthropic messages").tag("anthropic-messages")
                    }
                    SecureField("API key", text: Binding(get: { key.text }, set: { key.type($0, for: destination) }), prompt: Text(keyField.prompt))
                    if key.cleared {
                        Text(EndpointKeyField.clearedNote)
                            .font(.caption).foregroundStyle(Theme.warn)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let notice = keyField.notice {
                        Text(notice)
                            .font(.caption).foregroundStyle(Theme.warn)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Section {
                    ForEach(choices.listed, id: \.self) { model in
                        Toggle(model, isOn: Binding(
                            get: { choices.isOn(model, at: baseUrl, savedAt: savedAddress) },
                            set: { choices.set(model, on: $0) }
                        ))
                    }
                    HStack {
                        TextField("Add a model by ID", text: $manualModel)
                            .onSubmit(addManual)
                        Button("Add") { addManual() }.disabled(EndpointModelChoices.modelID(manualModel) == nil)
                    }
                    Button(fetching ? "Asking the server…" : "Fetch Models From Server") { fetch() }
                        .disabled(baseUrl.isEmpty || working)
                    if existing != nil {
                        Text(EndpointKeyField.fetchNote)
                            .font(.caption).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                } header: {
                    Text("Models")
                } footer: {
                    if !chosen.isEmpty {
                        Text("Each model switched on above has its settings below. A context window left blank uses pi²'s default. Switch on Can see pictures for models that take pictures, such as LLaVA, Llama Vision or Qwen-VL: pictures you attach and screenshots from computer use are sent only to those. Switch on Thinks before answering for models that reason, such as Qwen3 or DeepSeek-R1: only those offer thinking levels. pi² cannot ask the server about either, and a model switched on here that cannot do it will answer with an error or ignore it.").formFooter()
                    }
                }
                ForEach(chosen, id: \.self) { id in
                    modelSettings(id)
                }
            }
            .formStyle(.grouped)

            if let error {
                Text(error).font(.callout).foregroundStyle(.red).padding(.horizontal, 20).padding(.bottom, 8)
            }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { dismiss() }.keyboardShortcut(.cancelAction)
                Button(existing == nil ? "Add Endpoint" : "Save") { save() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(name.isEmpty || baseUrl.isEmpty || chosen.isEmpty || working || problem != nil || keyField.problem != nil)
            }
            .padding(20)
        }
        .frame(width: 520, height: 640)
        .onAppear {
            guard let existing else { return }
            name = existing.name
            baseUrl = existing.baseUrl
            api = existing.api
            choices = EndpointModelChoices(saved: saved.map(\.id))
        }
        .onChange(of: saved.map(\.id)) { _, ids in
            // A refresh added models to the endpoint while it was being edited: they are its own, so saving keeps them,
            // while the address is still the one that refresh asked.
            choices.saved(ids)
        }
        // Typed, picked or filled in by Start from alike. Opening the editor fills the fields in too, with no key typed yet.
        .onChange(of: destination) { _, now in key.moved(to: now) }
    }

    /// The address and API style shown, which a typed key is for.
    private var destination: EndpointDestination {
        EndpointDestination(baseUrl: baseUrl, api: api)
    }

    /// The endpoint as the engine has it now, whose marks a save while the editor is open may have taken off; nil when
    /// adding one.
    private var current: EndpointConfig? {
        guard let existing else { return nil }
        return engine.providers.first { $0.id == existing.id }?.endpoint ?? existing
    }

    /// What the key field asks for, by the address and API style typed against those the engine has now: an endpoint
    /// moved while the editor is open needs its key for the address still shown here, as one the person moves does.
    private var keyField: EndpointKeyField {
        EndpointKeyField(saved: current, baseUrl: baseUrl, api: api, key: key.given(for: destination))
    }

    /// Where the endpoint is saved now, and so the server a refresh while the editor is open asks; nil when adding one.
    private var savedAddress: String? {
        guard let existing else { return nil }
        return engine.providers.first { $0.id == existing.id }?.endpoint?.baseUrl ?? existing.baseUrl
    }

    /// The models switched on, in the order listed.
    private var chosen: [String] {
        choices.on(at: baseUrl, savedAt: savedAddress)
    }

    /// The endpoint's models as the engine has them now, which a refresh may have changed since the editor opened.
    private var saved: [EndpointModel] {
        guard let existing else { return [] }
        return engine.providers.first { $0.id == existing.id }?.endpoint?.models ?? existing.models
    }

    private func savedModel(_ id: String) -> EndpointModel {
        saved.first { $0.id == id } ?? EndpointModel(id: id)
    }

    /// The ticked models as they would be saved, in the order listed, or what keeps them from being saved.
    private var toSave: Result<[EndpointModel], EndpointModelProblem> {
        EndpointModelEdit.models(chosen, saved: saved, edits: edits)
    }

    private var problem: EndpointModelProblem? {
        if case .failure(let problem) = toSave { return problem }
        return nil
    }

    /// One ticked model's settings: a section of its own, named after it.
    @ViewBuilder
    private func modelSettings(_ id: String) -> some View {
        let model = savedModel(id)
        let named: String? = model.name.flatMap { name in name.isEmpty || name == id ? nil : name }
        let label: String = named.map { "\($0) (\(id))" } ?? id
        let typed = Binding<String>(
            get: { edits[id]?.contextWindow ?? model.contextWindow.map { String($0) } ?? "" },
            set: { edits[id, default: EndpointModelEdit()].contextWindow = $0 }
        )
        Section {
            TextField("Context window, in tokens", text: typed, prompt: Text("Default"))
                .accessibilityLabel("Context window of \(label), in tokens")
            if case .invalid(let why) = EndpointContextWindow.read(typed.wrappedValue) {
                Text(why.prefix(1).uppercased() + why.dropFirst())
                    .font(.caption).foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Toggle("Can see pictures", isOn: Binding(
                get: { edits[id]?.vision ?? model.vision ?? false },
                set: { edits[id, default: EndpointModelEdit()].vision = $0 }
            ))
            .accessibilityLabel("\(label) can see pictures")
            Toggle("Thinks before answering", isOn: Binding(
                get: { edits[id]?.reasoning ?? model.reasoning ?? false },
                set: { edits[id, default: EndpointModelEdit()].reasoning = $0 }
            ))
            .accessibilityLabel("\(label) thinks before answering")
        } header: {
            Text(label)
        }
    }

    private func addManual() {
        if choices.add(typed: manualModel) { manualModel = "" }
    }

    private func fetch() {
        working = true
        fetching = true
        error = nil
        // The address and the key as they are at the click, read together: the fields stay editable while the server is
        // asked, and a key typed meanwhile must never go to the address asked, nor this one's to an address typed since.
        let asked = baseUrl
        let askedKey = key.given(for: destination)
        Task {
            defer {
                working = false
                fetching = false
            }
            do {
                let result = try await engine.call("endpoints.probe", ["baseUrl": asked, "key": askedKey])
                let models = (result["models"]?.arrayValue ?? []).compactMap(\.stringValue)
                // The list of the address asked; dropped if the address was changed while it was asked.
                choices.fetched(models, askedAt: asked, at: baseUrl, savedAt: savedAddress)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func save() {
        working = true
        error = nil
        // Everything saved is read here, at the click, together: the fields stay editable until the engine answers, and
        // a key typed meanwhile must never be saved with an address it was not typed for, nor this one's with another.
        // What an endpoint already says about a model (its name, its context window, whether it sees pictures or
        // thinks, unset included) is kept when it is saved again, unless the person changed it here.
        let models: [EndpointModel]
        switch toSave {
        case .success(let all): models = all
        case .failure(let problem):
            self.error = problem.message
            working = false
            return
        }
        if let problem = keyField.problem {
            self.error = problem
            working = false
            return
        }
        // With no key typed none is sent, and the engine keeps the saved one only at the address and API style it has
        // when it saves; it refuses the rest, whatever changed since this sheet last heard from it.
        var params: [String: Any] = ["name": name, "baseUrl": baseUrl, "api": api, "models": models.map(\.payload)]
        if let existing { params["id"] = existing.id }
        let typedKey = key.given(for: destination)
        if EndpointKeyField.isGiven(typedKey) { params["key"] = typedKey }
        Task {
            defer { working = false }
            do {
                try await engine.call("endpoints.save", params)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

struct SignInSheet: View {
    @Bindable var engine: EngineClient
    @State private var answer = ""

    var body: some View {
        if let flow = engine.signIn {
            VStack(alignment: .leading, spacing: 14) {
                Text("Sign in to \(flow.providerName)").font(.headline)
                ForEach(Array(flow.messages.enumerated()), id: \.offset) { _, message in
                    Text(message).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if let code = flow.userCode {
                    HStack {
                        Text("Enter this code:")
                        Text(code).font(.system(.title3, design: .monospaced).weight(.semibold)).textSelection(.enabled)
                        Button("Copy") {
                            AppCopy.write(code, kind: .signInCode, engine: engine)
                        }
                    }
                }
                if let url = flow.openURL.flatMap(URL.init(string:)) {
                    HStack {
                        Text(flow.userCode == nil ? "Your browser was opened to finish signing in." : "Then approve it in your browser.")
                            .font(.callout)
                        Button(flow.userCode == nil ? "Open Again" : "Open Browser") { NSWorkspace.shared.open(url) }
                    }
                }
                if let prompt = flow.prompt {
                    Divider()
                    Text(prompt.message).font(.callout)
                    if prompt.type == "select", let options = prompt.options {
                        ForEach(options) { option in
                            Button {
                                engine.answerSignInPrompt(option.id)
                            } label: {
                                VStack(alignment: .leading) {
                                    Text(option.label)
                                    if let description = option.description { Text(description).font(.caption).foregroundStyle(.secondary) }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                    } else {
                        HStack {
                            if prompt.type == "secret" {
                                SecureField(prompt.placeholder ?? "", text: $answer).onSubmit(submitAnswer)
                            } else {
                                TextField(prompt.placeholder ?? "", text: $answer).onSubmit(submitAnswer)
                            }
                            Button("Continue") { submitAnswer() }.disabled(answer.isEmpty)
                        }
                        .textFieldStyle(.roundedBorder)
                    }
                } else if !flow.finished {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Waiting…").font(.callout).foregroundStyle(.secondary)
                    }
                }
                if let error = flow.error {
                    Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled)
                }
                HStack {
                    Spacer()
                    Button(flow.finished ? "Close" : "Cancel", role: .cancel) { engine.cancelSignIn() }
                        .keyboardShortcut(.cancelAction)
                }
            }
            .padding(20)
            .frame(width: 460)
        }
    }

    private func submitAnswer() {
        guard !answer.isEmpty else { return }
        engine.answerSignInPrompt(answer)
        answer = ""
    }
}
