import EngineKit
import PiModels
import SwiftUI

/// The Mac keeps these settings per device. Read with no parameters; write only the switch the person changed.
struct SettingsPushPreferences: Decodable, Equatable {
    let needs: Bool
    let limits: Bool
    let answers: Bool
    let quiet: [String]

    enum Change {
        case needs(Bool), limits(Bool), answers(Bool), quiet(project: String, Bool)

        var params: [String: Any] {
            switch self {
            case .needs(let on): ["needs": on]
            case .limits(let on): ["limits": on]
            case .answers(let on): ["answers": on]
            case .quiet(let id, let on): ["project": ["id": id, "quiet": on]]
            }
        }
    }

    @MainActor
    static func request(through engine: EngineSession<MessageField>, change: Change? = nil) async throws -> Self {
        let result = try await engine.call("pushes.set", change?.params ?? [:])
        return try JSONDecoder().decode(Self.self, from: JSONEncoder().encode(result))
    }
}

/// The device's switches, or one project's quiet switch. Never read or write them through the offline store.
struct SettingsPushSection: View {
    var projectID: String? = nil

    @Environment(AppSession.self) private var session
    @State private var confirmed: (transport: ObjectIdentifier, preferences: SettingsPushPreferences)?
    @State private var pending: UUID?
    @State private var problem: String?

    private var transport: ObjectIdentifier? {
        guard HubRequests.isLive(session), let transport = session.engine.transport else { return nil }
        return ObjectIdentifier(transport)
    }

    var body: some View {
        let live = transport
        Section {
            if let live, let confirmed, confirmed.transport == live {
                let preferences = confirmed.preferences
                Group {
                    if let projectID {
                        Toggle("Quiet this project", isOn: Binding(
                            get: { preferences.quiet.contains(projectID) },
                            set: { update(on: live, change: .quiet(project: projectID, $0)) }
                        ))
                    } else {
                        Toggle("Needs you", isOn: Binding(get: { preferences.needs }, set: { update(on: live, change: .needs($0)) }))
                        Toggle("Provider limits", isOn: Binding(get: { preferences.limits }, set: { update(on: live, change: .limits($0)) }))
                        Toggle("Orchestrator answers", isOn: Binding(get: { preferences.answers }, set: { update(on: live, change: .answers($0)) }))
                    }
                }
                .disabled(pending != nil)
            } else if live == nil {
                Text("Connect to your Mac to see or change these settings.")
                    .foregroundStyle(.secondary)
            } else if pending != nil || problem == nil {
                ProgressView("Reading notification settings…")
            } else if let live {
                Button("Try Again") { update(on: live) }
            }
            if live != nil { SettingsProblem(text: problem) }
        } header: {
            Text("Notifications on This iPhone")
        } footer: {
            if projectID != nil {
                Text("Stops Needs you and answer notifications for this project on this iPhone. Provider limit notifications are not quieted.")
            } else {
                Text("Answer notifications are only for messages you send with “Tell me when it answers” on. iOS’s notification settings still apply.")
            }
        }
        .task(id: live) {
            confirmed = nil
            pending = nil
            problem = nil
            if let live { await request(on: live) }
        }
    }

    private func update(on live: ObjectIdentifier, change: SettingsPushPreferences.Change? = nil) {
        guard pending == nil else { return }
        Task { await request(on: live, change: change) }
    }

    private func request(on live: ObjectIdentifier, change: SettingsPushPreferences.Change? = nil) async {
        guard transport == live, pending == nil, !Task.isCancelled else { return }
        let request = UUID()
        pending = request
        problem = nil
        defer { if pending == request { pending = nil } }
        do {
            let preferences = try await SettingsPushPreferences.request(through: session.engine, change: change)
            guard transport == live, pending == request, !Task.isCancelled else { return }
            confirmed = (live, preferences)
        } catch {
            guard transport == live, pending == request, !Task.isCancelled else { return }
            // On an unconfirmed write, only a fresh read can tell which state the Mac kept.
            if (error as? EngineError)?.unanswered != false { confirmed = nil }
            let lead = change == nil ? "Could not read notification settings." : "Could not confirm the change."
            problem = "\(lead) \(error.localizedDescription)"
        }
    }
}
