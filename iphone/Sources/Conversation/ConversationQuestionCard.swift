import EngineKit
import PiModels
import SwiftUI

/// The phone's own answer card for a `present` question, opened over the conversation from the card's buttons (#1213;
/// docs/design/iphone-presenting.md, "Answering a question from the phone"): Needs you's card for that need
/// (`NeedCard`), drawn from the Mac's list of what waits, never from the page. The person answers there, as any decision
/// is answered, into the Outbox and the relay's mailbox while the Mac is out of reach. It reads the list again as it
/// changes, and says so once the question waits here no more (answered here, on the Mac or on another device, or
/// withdrawn), as Needs you's opened card does.
struct ConversationQuestionCard: View {
    let needID: String
    let conversationID: Int
    /// A debug build's sample needs, beside the Mac's list (`ConversationSample.presented`); none otherwise.
    var samples: [NeedItem] = []

    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let source = NeedsSource(session.engine)
        NavigationStack {
            ScrollView {
                if let need = ConversationQuestion.waiting(needID, in: conversationID, needs: source.needs + samples) {
                    NeedCard(
                        need: need, item: source.item(for: need), projectName: source.projectName(need.projectId), opened: true,
                        samplePictures: samples.contains { $0.id == need.id && $0.presentation == need.presentation }
                    )
                    .padding(16)
                } else {
                    ContentUnavailableView(
                        ConversationQuestion.notWaiting, systemImage: "checkmark.circle",
                        description: Text("It was answered or withdrawn.")
                    )
                    .padding(.top, 60)
                }
            }
            .background(Color(.systemGroupedBackground))
            .navigationTitle("Answer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

/// The question whose answer card is open over the conversation, by its need's id.
struct OpenedQuestion: Identifiable, Hashable {
    let id: String
}
