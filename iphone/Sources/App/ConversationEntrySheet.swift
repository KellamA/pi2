import PiModels
import SwiftUI

/// Every action that reaches the Mac starts at a button here, not at a transcript message.
struct ConversationEntrySheet: View {
    let opened: OpenedConversationEntry
    let context: () -> ConversationEntryContext
    let reachable: () -> Bool
    let groups: [(name: String, choices: [TranscriptFeed.ModelChoice])]
    let currentModel: ModelRef?
    let act: (ConversationEntryChoice) async throws -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var sending = false
    @State private var problem: String?

    init(opened: OpenedConversationEntry, context: @escaping () -> ConversationEntryContext, reachable: @escaping () -> Bool,
         groups: [(name: String, choices: [TranscriptFeed.ModelChoice])], currentModel: ModelRef?,
         act: @escaping (ConversationEntryChoice) async throws -> Void) {
        self.opened = opened
        self.context = context
        self.reachable = reachable
        self.groups = groups
        self.currentModel = currentModel
        self.act = act
        if case .edit(let message) = opened.target { _text = State(initialValue: message.text) }
        else { _text = State(initialValue: "") }
    }

    private var refusal: String? {
        context().refusal(for: opened.target, shortcut: opened.shortcut, reachable: reachable())
    }

    var body: some View {
        NavigationStack {
            Form {
                if let refusal {
                    Section { Label(refusal, systemImage: "info.circle") }
                }
                if let problem {
                    Section { Label(problem, systemImage: "exclamationmark.circle").foregroundStyle(.red) }
                }
                if sending { Section { ProgressView("Asking your Mac…") } }
                controls.disabled(refusal != nil || sending)
            }
            .navigationTitle(opened.target.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .accessibilityLabel("Cancel")
                        .disabled(sending)
                }
            }
        }
        .interactiveDismissDisabled(sending)
    }

    @ViewBuilder private var controls: some View {
        switch opened.target {
        case .undo(let change):
            Section {
                Text(change.summary)
                action("Undo", choice: .undo)
                    .accessibilityHint("What it changed goes back as it was")
            } footer: {
                Text("What it changed goes back as it was.")
            }
        case .fork(let entry):
            Section {
                excerpt(entry)
                action("Fork from here", choice: .fork)
            } footer: {
                Text("Opens a new conversation with the history up to and including this answer. It keeps the original’s access, agent and project.")
            }
        case .retry(let entry):
            Section {
                excerpt(entry)
                action("Try Again", choice: .retry(nil))
            }
            if !groups.isEmpty {
                Section("Try Again with Another Model") {
                    ForEach(groups.indices, id: \.self) { index in
                        let group = groups[index]
                        Text(group.name).font(.subheadline).foregroundStyle(.secondary).accessibilityAddTraits(.isHeader)
                        ForEach(group.choices.indices, id: \.self) { index in
                            let choice = group.choices[index]
                            let model = ModelRef(provider: choice.provider, modelId: choice.id)
                            Button { send(.retry(model)) } label: {
                                if model == currentModel { Label(choice.name, systemImage: "checkmark") }
                                else { Text(choice.name) }
                            }
                            .accessibilityLabel("Try again with \(choice.name)")
                            .accessibilityValue(model == currentModel ? "Current model" : "")
                        }
                    }
                }
            }
        case .edit(let entry):
            let editRefusal = ConversationEntryChoice.editRefusal(text, item: entry)
            Section {
                TextEditor(text: $text)
                    .font(.body)
                    .frame(minHeight: 120)
                    .accessibilityLabel("Your message, edited")
                if let files = entry.attachments, !files.isEmpty {
                    Text("Attachments kept: \(files.map(\.name).joined(separator: ", "))")
                        .font(.subheadline).foregroundStyle(.secondary)
                } else if let images = entry.images, images > 0 {
                    Text("Pictures from the original message are kept.")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
                action("Send", choice: .edit(text))
                    .disabled(editRefusal != nil)
                    .accessibilityHint("Sends the edited message as a new version")
            } footer: {
                Text(editRefusal ?? "Sends the edited message as a new version. You can still go back to the original.")
            }
        case .versions(let point):
            Section {
                Text("Version \(point.index + 1) of \(point.count)").accessibilityAddTraits(.isHeader)
                action("Previous version", choice: .step(-1)).disabled(point.index == 0)
                action("Next version", choice: .step(1)).disabled(point.index == point.count - 1)
            }
        case .output(let id):
            Section {
                Text("Command \(id)").font(.body.monospaced())
                action("Output", choice: .output)
                    .accessibilityHint("Opens what this command printed")
            }
        }
    }

    private func excerpt(_ entry: Item) -> some View {
        Text(entry.text.isEmpty ? "Answer" : entry.text)
            .foregroundStyle(.secondary)
            .lineLimit(4)
    }

    private func action(_ title: String, choice: ConversationEntryChoice) -> some View {
        Button(title) { send(choice) }.accessibilityLabel(title)
    }

    private func send(_ choice: ConversationEntryChoice) {
        guard !sending, refusal == nil else { return }
        sending = true
        problem = nil
        Task { @MainActor in
            defer { sending = false }
            do {
                try await act(choice)
                dismiss()
            } catch {
                problem = error.localizedDescription
            }
        }
    }
}
