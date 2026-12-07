#if PI2_DEVELOPMENT
import SwiftUI

/// This switch is a development build's alone until Mac and phone can ship the preview together.
struct TeamsPreviewSettings: View {
    let engine: EngineClient

    var body: some View {
        let session = engine.session
        Section {
            Toggle("Teams (Preview)", isOn: Binding(
                get: { session.teams?.preview ?? false },
                set: { on in Task { await session.setTeamsPreview(on) } }
            ))
            .toggleStyle(.switch)
            .disabled(engine.status != .connected || session.teams == nil || session.teamsPreviewChanging)
            if let problem = session.teamsPreviewProblem {
                Text(problem).font(.callout).foregroundStyle(Theme.bad)
            }
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                Text("Do not open this data folder in a version from before teams. It cannot enforce watcher isolation; removing a watcher does not erase its retained history.")
                Text("Leads and teams are being built. You cannot make a lead or a team yet.")
            }
            .font(.callout)
            .multilineTextAlignment(.leading)
            .foregroundStyle(Theme.tx2)
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
#endif
