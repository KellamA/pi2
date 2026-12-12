#if PI2_DEVELOPMENT
import PiModels
import SwiftUI

@MainActor
struct LeadPageConversation: View {
    let model: AppModel
    let team: TeamRow
    let isSelected: () -> Bool

    private struct Ask {
        let confirmation: LeadFreshConfirmation
        let name: String
    }
    private struct Refusal {
        let name: String
        let words: String
    }

    @State private var expanded = false
    @State private var asked: Ask?
    @State private var sending: Task<Void, Never>?
    @State private var refusal: Refusal?
    @State private var picture: Picture?
    @State private var readPicture = false

    private var engine: EngineClient { model.engine }
    private var name: String { TeamWords.name(of: team, leadName: engine.agent(team.lead)?.name) }
    private var route: LeadPageRoute { LeadPageRoute(projectID: team.projectId, teamID: team.id) }
    private var onPage: Bool {
        isSelected() && model.shownProject == route.projectID && model.hubs.tab(route.projectID) == .teams
    }

    private var liveTeam: TeamRow? {
        // Pictures can display synthetic rows; only the engine's event can authorise an action.
        guard onPage, picture == nil, let event = engine.session.teams,
              case .page(let live) = route.destination(preview: event.preview, in: event.visibleProject(route.projectID)) else { return nil }
        return live
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Conversation").font(.headline).accessibilityAddTraits(.isHeader)
            if let tokens = LeadConversationFacts.tokens(team: team, context: { id in
                picture?.context ?? engine.open[id]?.state?.context
            }) {
                Text(tokens)
            } else {
                Text(team.conversation == nil ? "No current conversation." : "Conversation state is not available.")
                    .foregroundStyle(Theme.tx2)
            }
            Button(LeadConversationFacts.earlierLabel(team)) { expanded.toggle() }
                .disabled(team.earlier.isEmpty)
                .help("Show the earlier conversations. They can be read, but take no more messages.")
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            if expanded {
                ForEach(team.earlier, id: \.self) { id in
                    Button("#\(id)") {
                        LeadConversationFacts.openEarlier(id, in: liveTeam) { model.openAgent($0, in: $1) }
                    }
                    .help("Open this earlier conversation to read it.")
                }
            }
            Text(LeadConversationFacts.timing(team))
            Button("Start Fresh…") { askFresh() }
                .disabled(sending != nil || LeadFreshConfirmation(team: team) == nil)
                .help(team.paused != nil ? "\(name) is paused: resume it first." : "Start a fresh conversation with \(name).")
        }
        .alert("Start Fresh With \(asked?.name ?? name)?", isPresented: presenting($asked), presenting: asked) { ask in
            Button("Start Fresh") { startFresh(ask) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text(ProjectHubView.freshWords)
        }
        .alert("Could not start fresh with \(refusal?.name ?? name)", isPresented: presenting($refusal), presenting: refusal) { _ in
            Button("OK", role: .cancel) {}
        } message: { problem in
            Text(verbatim: problem.words)
        }
        .onAppear { showPicture() }
        .onDisappear {
            sending?.cancel()
            asked = nil
            refusal = nil
        }
    }

    private func presenting<Value>(_ item: Binding<Value?>) -> Binding<Bool> {
        Binding(get: { item.wrappedValue != nil }, set: { if !$0 { item.wrappedValue = nil } })
    }

    private func askFresh() {
        guard sending == nil, asked == nil, let live = liveTeam, let confirmation = LeadFreshConfirmation(team: live) else { return }
        asked = Ask(confirmation: confirmation, name: TeamWords.name(of: live, leadName: engine.agent(live.lead)?.name))
    }

    private func startFresh(_ ask: Ask) {
        guard sending == nil else { return }
        sending = Task { @MainActor in
            defer { sending = nil }
            guard !Task.isCancelled, let request = LeadFreshConfirmation.request(ask.confirmation, in: liveTeam) else { return }
            do {
                try await engine.call(request.method, request.parameters)
            } catch {
                if !Task.isCancelled, let words = ask.confirmation.refusal(error.localizedDescription, in: liveTeam) {
                    refusal = Refusal(name: ask.name, words: words)
                }
            }
        }
    }

    private struct Picture: Decodable {
        let teamID: String
        let context: ContextSize?
        let expanded: Bool?
        let confirm: Bool?
        let refusal: String?
    }

    private func showPicture() {
        guard !readPicture, onPage, engine.session.teams?.preview == true,
              Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-") == true else { return }
        readPicture = true
        let url = engine.dataFolder.appendingPathComponent("lead-page-p4.json")
        guard let data = try? Data(contentsOf: url), let test = try? JSONDecoder().decode(Picture.self, from: data),
              test.teamID == team.id else { return }
        picture = test
        expanded = test.expanded == true
        if test.confirm == true, let confirmation = LeadFreshConfirmation(team: team) {
            asked = Ask(confirmation: confirmation, name: name)
        } else if let words = test.refusal {
            refusal = Refusal(name: name, words: words)
        }
    }
}
#endif
