import SwiftUI
import UIKit

/// pi²'s page in the share sheet (docs/design/iphone.md, "What a phone adds"): what is being shared, where it goes (a
/// project's orchestrator, an agent's conversation or a chat), a line of instructions, and Save for pi², which keeps
/// the draft for the app to send. In this shared folder so that the app can draw it too.
struct SharePage: View {
    @Bindable var model: ShareModel
    /// Closes the share sheet: `true` once the message is kept for the app.
    let finish: (Bool) -> Void

    @FocusState private var writing: Bool
    @AccessibilityFocusState private var readingConfirmation: Bool

    var body: some View {
        NavigationStack {
            Group {
                if let saved = model.confirmation {
                    confirmation(saved)
                } else {
                    form
                }
            }
            .navigationTitle("Share")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if model.confirmation == nil {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { finish(false) }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if model.confirmation != nil {
                        Button("Done") { finish(true) }
                            .disabled(model.savingReminder)
                    } else {
                        Button(ShareModel.saveLabel) {
                            writing = false
                            Task { await model.save() }
                        }
                        .disabled(!model.canSave)
                        .accessibilityHint(ShareModel.nextOpen)
                    }
                }
            }
        }
        .tint(.shareAccent)
    }

    private var form: some View {
        Form {
            sampleNotice
            if model.destinations?.destinations.isEmpty == false {
                Section { Label(ShareModel.nextOpen, systemImage: "clock") }
            }
            sharing
            if model.destinations?.destinations.isEmpty == false {
                Section("Instructions") {
                    TextField("Add a line of instructions (optional)", text: $model.instructions, axis: .vertical)
                        .lineLimit(1...6)
                        .focused($writing)
                        .accessibilityLabel("Instructions")
                }
            }
            destination
            if let problem = model.saveProblem {
                Section {
                    Label(problem, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                }
            }
        }
    }

    private func confirmation(_ saved: ShareModel.Confirmation) -> some View {
        Form {
            sampleNotice
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    Label(saved.message, systemImage: "checkmark.circle.fill")
                        .font(.headline)
                    if let reachability = saved.reachability {
                        Text(reachability)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 8)
                .accessibilityElement(children: .combine)
                .accessibilityFocused($readingConfirmation)
                .onAppear { readingConfirmation = true }
            }
        }
    }

    @ViewBuilder
    private var sampleNotice: some View {
        if model.isSample {
            Section {
                Label("A sample, for a picture of this page: nothing here was shared by another app, and nothing came from your Mac.", systemImage: "info.circle")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }

    // MARK: - What is shared

    @ViewBuilder
    private var sharing: some View {
        Section("Sharing") {
            switch model.loading {
            case .reading:
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Reading what was shared…")
                        .foregroundStyle(.secondary)
                }
            case .ready(let content):
                if content.pieces.isEmpty {
                    Label("Nothing was shared that pi² can send.", systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                }
                ForEach(Array(content.pieces.enumerated()), id: \.offset) { _, piece in
                    SharePieceRow(piece: piece)
                }
            }
        }
    }

    // MARK: - Where it goes

    @ViewBuilder
    private var destination: some View {
        if let list = model.destinations?.destinations, !list.isEmpty {
            Section {
                ForEach(list) { place in
                    Button {
                        model.choice = place
                    } label: {
                        ShareDestinationRow(destination: place, chosen: model.choice == place)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(model.choice == place ? .isSelected : [])
                }
            } header: {
                Text(model.destinations?.macName.map { "To, on \($0)" } ?? "To")
            }
        } else {
            Section("To") {
                VStack(alignment: .leading, spacing: 6) {
                    Text("pi² doesn’t know your Mac’s projects yet.")
                        .font(.headline)
                    Text("Open pi² while it can reach your Mac, then share this again.")
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 4)
                .accessibilityElement(children: .combine)
            }
        }
    }

}

/// One thing shared, as the page lists it.
struct SharePieceRow: View {
    let piece: ShareContent.Piece

    var body: some View {
        switch piece {
        case .link(let url, let title):
            row(symbol: "link", title: title ?? url.host() ?? url.absoluteString, detail: url.absoluteString)
        case .text(let text):
            row(symbol: "text.quote", title: String(text.prefix(300)), detail: ShareMessage.inline(text) ? nil : "Goes as an attachment: \(text.count.formatted()) characters", lines: 4)
        case .file(let name, let text):
            row(symbol: "doc.text", title: name, detail: "Its text, \(text.utf16.count.formatted()) characters")
        case .picture(let picture):
            HStack(spacing: 12) {
                if let image = UIImage(data: picture.thumbnail) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 64, height: 64)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(picture.name)
                    Text("\(picture.width) × \(picture.height) · \(picture.data.count.formatted(.byteCount(style: .file)))")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .accessibilityElement(children: .combine)
        case .problem(let why):
            Label(why, systemImage: "exclamationmark.triangle.fill")
                .foregroundStyle(.red)
        }
    }

    private func row(symbol: String, title: String, detail: String?, lines: Int = 2) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .lineLimit(lines)
                if let detail {
                    Text(detail)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
        } icon: {
            Image(systemName: symbol)
                .foregroundStyle(Color.shareAccent)
        }
        .accessibilityElement(children: .combine)
    }
}

/// A place a share can go, with a check when it is the one chosen.
struct ShareDestinationRow: View {
    let destination: ShareDestination
    let chosen: Bool
    /// The symbol's column, growing with the text so that a large symbol does not run into the words.
    @ScaledMetric(relativeTo: .body) private var symbolWidth: CGFloat = 28

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol)
                .foregroundStyle(Color.shareAccent)
                .frame(width: symbolWidth)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(destination.label)
                Text(destination.detail)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if chosen {
                Image(systemName: "checkmark")
                    .fontWeight(.semibold)
                    .foregroundStyle(Color.shareAccent)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private var symbol: String {
        switch destination.kind {
        case .orchestrator: "point.3.connected.trianglepath.dotted"
        case .agent: "person.crop.circle"
        case .chat: "bubble.left"
        }
    }
}

extension Color {
    /// pi²'s accent, the app's own (`Color.pi2Accent` in `Common/`, which every extension builds too).
    static let shareAccent = Color.pi2Accent
}
