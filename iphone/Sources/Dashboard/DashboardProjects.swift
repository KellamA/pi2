import PiModels
import SwiftUI

/// The same watch picker for choosing pages and placing the watched ones in order.
struct DashboardProjects: View {
    let watched: DashboardWatched

    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let listed = session.engine.hubListedProjects
        let pages = watched.watched(listed)
        let hidden = listed.filter { !watched.watching($0.id, listed: listed) }
        NavigationStack {
            List {
                Section {
                    ForEach(Array(pages.enumerated()), id: \.element.id) { index, project in
                        if pages.count > 1 {
                            toggle(project, listed: listed)
                                .accessibilityActions {
                                    if index > 0 {
                                        Button("Move Up") { watched.move(from: [index], to: index - 1, listed: listed) }
                                    }
                                    if index < pages.count - 1 {
                                        Button("Move Down") { watched.move(from: [index], to: index + 2, listed: listed) }
                                    }
                                }
                        } else {
                            toggle(project, listed: listed).moveDisabled(true)
                        }
                    }
                    .onMove { watched.move(from: $0, to: $1, listed: listed) }
                    if pages.isEmpty { Text("Nothing watched").foregroundStyle(.secondary) }
                } header: {
                    Text("Watched")
                } footer: {
                    if pages.count > 1 { Text("Drag the handles to change the order of the Dashboard’s pages.") }
                }
                if !hidden.isEmpty {
                    Section("Not watched") {
                        ForEach(hidden) { toggle($0, listed: listed) }
                    }
                }
            }
            .environment(\.editMode, .constant(.active))
            .navigationTitle("Projects")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityHint("Returns to the Dashboard")
                }
            }
        }
    }

    private func toggle(_ project: ProjectRow, listed: [ProjectRow]) -> some View {
        Toggle(project.name, isOn: Binding(
            get: { watched.watching(project.id, listed: listed) },
            set: { _ in watched.toggle(project.id, listed: listed) }
        ))
        .accessibilityHint("Shows or hides this project on the Dashboard")
    }
}
