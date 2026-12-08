import SwiftUI

/// The same buttons and prompt for an ordinary conversation and a side chat. The caller decides which actions its
/// conversation offers. Capture the live channel at the tap, so a summary prompt cannot answer on a later connection.
struct ConversationBannerNote: View {
    let conversationID: Int
    let banner: ConversationStatus.Banner
    let action: ConversationStatus.Banner.Action?
    let requests: () -> ConversationChannelRequests
    @Binding var problem: String?

    private struct SummaryPrompt {
        let id: Int
        let requests: ConversationChannelRequests
    }

    @State private var summaryPrompt: SummaryPrompt?
    @State private var summaryNote = ""

    var body: some View {
        ConversationNote(text: banner.text, symbol: banner.symbol, tint: banner.tone == .accent ? Color.pi2Accent : .orange) {
            actions
        }
        .alert("Summarise earlier messages?", isPresented: Binding(get: { summaryPrompt != nil }, set: { if !$0 { summaryPrompt = nil } }), presenting: summaryPrompt) { prompt in
            TextField("What should the summary keep? (optional)", text: $summaryNote)
            Button("Summarise") {
                let note = summaryNote
                run { await prompt.requests.compact(prompt.id, instructions: note) }
            }
            Button("Cancel", role: .cancel) {}
        }
        .onChange(of: conversationID) { summaryPrompt = nil }
    }

    @ViewBuilder
    private var actions: some View {
        switch action {
        case .summary(let tryAgain, let errorID):
            HStack(spacing: 8) {
                if let tryAgain {
                    Button("Try Again…") {
                        summaryNote = ""
                        summaryPrompt = SummaryPrompt(id: conversationID, requests: requests())
                    }
                    .disabled(!tryAgain)
                }
                if let errorID {
                    Button("Dismiss") {
                        let requests = requests()
                        run { await requests.dismissCompactionError(conversationID, errorId: errorID) }
                    }
                }
            }
            .buttonStyle(.bordered)
        case .carryOn(let since, let groups):
            Menu("Carry on with…") {
                ForEach(groups, id: \.provider) { group in
                    Section(group.name) {
                        ForEach(group.models, id: \.ref) { model in
                            Button(model.listName) {
                                let requests = requests()
                                run { await requests.carryOn(conversationID, model: model.ref, since: since) }
                            }
                        }
                    }
                }
            }
            .buttonStyle(.bordered)
            .accessibilityHint("Continue this run with a different model")
        case nil:
            EmptyView()
        }
    }

    private func run(_ request: @escaping @MainActor () async -> String?) {
        Task { @MainActor in
            if let why = await request() { problem = why }
        }
    }
}
