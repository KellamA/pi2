
import EngineKit
import PiModels
import SwiftUI

/// The folders a Read files agent may read beside its conversation's own (#1464), on an agent's page as the Mac's
/// "Folders it may read" shows them (app/Sources/pi2/AgentViews.swift, `ReadFoldersSection`; `AgentReadFolders` in
/// PiModels): the list, a folder taken off it with a swipe, and Add Folder, which offers the folders the Mac offers for a
/// new project (`projects.folders`), since a phone cannot browse the Mac's disk. Shown for Read files alone. Edited as a
/// draft and sent with Save, as on the Mac; the Mac takes a folder added from a phone only if it offers it at the save
/// (docs/iphone.md 4.2), and says so in its own words otherwise.
struct BoardReadFoldersSection: View {
    @Binding var folders: [String]
    let data: BoardData

    @State private var adding = false

    var body: some View {
        Section {
            Text("The conversation’s folder is always included.")
                .foregroundStyle(.secondary)
            ForEach(folders, id: \.self) { path in
                BoardReadFolderRow(path: path)
                    .accessibilityAction(named: "Remove") { remove(path) }
            }
            .onDelete { offsets in
                for path in offsets.map({ folders[$0] }) { remove(path) }
            }
            // The sheet on the one row that opens it: a Section's modifiers are given to each of its rows.
            Button("Add Folder…", systemImage: "plus") { adding = true }
                .disabled(!BoardReadFolders.canAdd(folders) || !data.connected)
                .sheet(isPresented: $adding) {
                    BoardReadFolderPicker(added: folders) { path in
                        folders = BoardReadFolders.adding(path, to: folders)
                    }
                }
                #if DEBUG
                .task { await BoardDebugAct.readFolders(open: { adding = true }, remove: { if let first = folders.first { remove(first) } }) }
                #endif
        } header: {
            Text("Folders it may read")
        } footer: {
            Text(BoardReadFolders.footer(folders))
        }
    }

    private func remove(_ path: String) {
        folders = AgentReadFolders.removing(path, from: folders)
    }
}

/// One folder of the list: its name, and the folder it is in under it, as a reference file's row shows its path.
struct BoardReadFolderRow: View {
    let path: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Label(BoardReadFolders.name(path), systemImage: "folder")
            Text((path as NSString).deletingLastPathComponent)
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
                .lineLimit(2)
                .truncationMode(.head)
        }
        .accessibilityElement(children: .combine)
    }
}

/// What the section decides, apart from the view, for its tests.
enum BoardReadFolders {
    /// Whether the section is shown: for Read files alone, as on the Mac.
    static func isVisible(access: String) -> Bool { AgentReadFolders.isVisible(access: access) }

    /// Whether another folder may be added: at most `AgentReadFolders.limit`, as the engine keeps.
    static func canAdd(_ folders: [String]) -> Bool { folders.count < AgentReadFolders.limit }

    /// What a folder chosen in Add Folder adds to the list: the exact path the Mac sent, whatever its row shows (its name,
    /// where it is): the Mac takes a folder from a phone only by that text (docs/iphone.md 4.2).
    static func chosen(_ folder: NewProjectFolder) -> String { folder.path }

    /// The folders the Mac offers, asked afresh each time Add Folder opens, never kept: after the Mac refused a folder
    /// it no longer offers, the next Add Folder shows what it offers then, and nothing is sent again by itself.
    static func offered(_ engine: EngineSession<MessageField>) async -> Result<[NewProjectFolder], ConversationsProblem> {
        await ConversationsRequests.folders(engine)
    }

    /// The list with `path` added at its end, once, as the Mac's Add Folder… adds the folder its panel chose.
    static func adding(_ path: String, to folders: [String]) -> [String] {
        AgentReadFolders.adding(to: folders) { path }
    }

    /// A folder's name: its last part, or the path itself for `/`.
    static func name(_ path: String) -> String {
        let name = (path as NSString).lastPathComponent
        return name.isEmpty ? path : name
    }

    static func footer(_ folders: [String]) -> String {
        var text = "It may read, list, find and search in these folders too. A folder is added from those your Mac offers, as for a new project; any other is added on your Mac. "
        if !canAdd(folders) { text += "This is as many as an agent may have: \(AgentReadFolders.limit). " }
        return text + "Changes apply with Save, and adding a folder is told to your Mac."
    }

    /// The line under an offered folder's name: whose folder it is, its repository, and where it is.
    static func detail(_ folder: NewProjectFolder) -> String {
        [folder.project.map { "The folder of \($0)" }, folder.repository, folder.where].compactMap(\.self).joined(separator: " · ")
    }
}

/// Add Folder: the folders the Mac offers (`projects.folders`), asked when it opens, as New Project asks for them; one
/// already in the list is shown so and cannot be chosen again. Choosing one adds it to the draft and closes the sheet.
struct BoardReadFolderPicker: View {
    let added: [String]
    let pick: (String) -> Void

    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var folders: NewProjectFolders = .asking

    var body: some View {
        NavigationStack {
            List {
                Section {
                    switch folders {
                    case .asking:
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Asking your Mac for its folders…").foregroundStyle(.secondary)
                        }
                        .accessibilityElement(children: .combine)
                    case .refused(let message):
                        VStack(alignment: .leading, spacing: 8) {
                            Label("Your Mac did not offer its folders.", systemImage: "folder.badge.questionmark")
                            Text(message)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Button("Ask again") { Task { await ask() } }
                                .buttonStyle(.bordered)
                        }
                        .padding(.vertical, 4)
                    case .offered(let offered):
                        if offered.isEmpty {
                            Text("Your Mac has no folders to offer yet.").foregroundStyle(.secondary)
                        }
                        ForEach(offered) { folder in row(folder) }
                    }
                } footer: {
                    Text("Your Mac offers the folders you already use with pi²: those of its projects, its agents and your recent conversations. Any other folder is added on the Mac.")
                }
            }
            .navigationTitle("Add a Folder")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .task { await ask() }
        }
    }

    private func row(_ folder: NewProjectFolder) -> some View {
        let isAdded = added.contains(folder.path)
        return Button {
            pick(BoardReadFolders.chosen(folder))
            dismiss()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: folder.repository == nil ? "folder" : "folder.badge.gearshape")
                    .foregroundStyle(isAdded ? Color.secondary : Color.pi2Accent)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(folder.name)
                        .foregroundStyle(isAdded ? .secondary : .primary)
                    let detail = BoardReadFolders.detail(folder)
                    if !detail.isEmpty {
                        Text(detail)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 4)
                if isAdded {
                    Image(systemName: "checkmark")
                        .foregroundStyle(Color.pi2Accent)
                        .accessibilityHidden(true)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isAdded)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([folder.name, BoardReadFolders.detail(folder), isAdded ? "already in the list" : nil]
            .compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: ", "))
        .accessibilityAddTraits(isAdded ? [.isButton, .isSelected] : .isButton)
    }

    private func ask() async {
        #if DEBUG
        if let sample = BoardSample.offeredFolders {
            folders = .offered(sample)
            return
        }
        #endif
        folders = .asking
        switch await BoardReadFolders.offered(session.engine) {
        case .success(let offered): folders = .offered(offered)
        case .failure(let failure): folders = .refused(failure.message)
        }
    }
}
