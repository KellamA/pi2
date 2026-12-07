import PiModels
import SwiftUI

extension View {
    func dashboardProjects(isPresented: Binding<Bool>, watched: DashboardWatched) -> some View {
        sheet(isPresented: isPresented) { DashboardProjects(watched: watched) }
    }
}

/// The same watch picker for choosing pages and placing the watched ones in order.
struct DashboardProjects: View {
    let watched: DashboardWatched

    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @Environment(\.dismiss) private var dismiss

    static func isOffered(in session: AppSession) -> Bool { !session.engine.hubListedProjects.isEmpty }

    static func choose(in session: AppSession, showing: Binding<Bool>) {
        if isOffered(in: session) { showing.wrappedValue = true }
    }

    var body: some View {
        let listed = session.engine.hubListedProjects
        let storage = DashboardWatched.Storage.paired(link, connection: session.connection)
        let pages = watched.watched(listed, in: storage)
        let shown = Set(pages.map(\.id))
        let hidden = listed.filter { !shown.contains($0.id) }
        NavigationStack {
            List {
                Section {
                    ForEach(Array(pages.enumerated()), id: \.element.id) { index, project in
                        if pages.count > 1 {
                            toggle(project, listed: listed, storage: storage)
                                .accessibilityActions {
                                    if index > 0 {
                                        Button("Move Up") { watched.move(from: [index], to: index - 1, listed: listed, in: storage) }
                                    }
                                    if index < pages.count - 1 {
                                        Button("Move Down") { watched.move(from: [index], to: index + 2, listed: listed, in: storage) }
                                    }
                                }
                        } else {
                            toggle(project, listed: listed, storage: storage).moveDisabled(true)
                        }
                    }
                    .onMove { watched.move(from: $0, to: $1, listed: listed, in: storage) }
                    if pages.isEmpty { Text("Nothing watched").foregroundStyle(.secondary) }
                } header: {
                    Text("Watched")
                } footer: {
                    if pages.count > 1 { Text("Drag the handles to change the order of the Dashboard’s pages.") }
                }
                if !hidden.isEmpty {
                    Section("Not watched") {
                        ForEach(hidden) { toggle($0, listed: listed, storage: storage) }
                    }
                }
            }
            .environment(\.editMode, .constant(.active))
            .navigationTitle("Projects")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityHint("Closes the Dashboard project picker")
                }
            }
        }
    }

    private func toggle(_ project: ProjectRow, listed: [ProjectRow], storage: DashboardWatched.Storage?) -> some View {
        Toggle(project.name, isOn: Binding(
            get: { watched.watching(project.id, listed: listed, in: storage) },
            set: { watched.setWatching(project.id, to: $0, listed: listed, in: storage) }
        ))
        .accessibilityHint("Shows or hides this project on the Dashboard")
    }
}
