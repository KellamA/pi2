
import EngineKit
import PiModels
import SwiftUI

/// What the Settings switch "Teams (Preview)" does (35.1, 28.1): it reads `preview` from the `teams` event, never the
/// reply, and sends `teams.setPreview { on }` through the session's client, after 28's confirmation where one is asked.
/// Turning it on widens from a phone (iphone.md 4.6), so the Mac is told; turning it off asks only while a lead exists.
@MainActor
struct TeamsPreviewSwitch {
    /// The confirmation shown before a change is sent.
    enum Ask: Hashable, Identifiable {
        case turnOn
        case turnOff(leads: Int)

        var id: Self { self }

        var title: String {
            switch self {
            case .turnOn: TeamsPhoneWords.turnOnTitle
            case .turnOff: TeamsPhoneWords.turnOffTitle
            }
        }

        var message: String {
            switch self {
            case .turnOn: TeamsPhoneWords.turnOnMessage
            case .turnOff(let leads): TeamsPhoneWords.turnOffMessage(leads: leads)
            }
        }

        var button: String {
            switch self {
            case .turnOn: TeamsPhoneWords.turnOn
            case .turnOff: TeamsPhoneWords.turnOff
            }
        }

        var on: Bool { self == .turnOn }
    }

    let session: AppSession
    var development = TeamsShown.development

    private var engine: EngineSession<MessageField> { session.engine }
    private var event: TeamsEvent? { TeamsShown.event(in: session, development: development) }

    /// Whether Settings shows the switch at all: in a development build, once the Mac has sent the `teams` event.
    var shown: Bool { event != nil }
    /// The switch's state: the last event's, whatever was asked or answered since.
    var isOn: Bool { event?.preview ?? false }
    /// Whether a change can be sent now: on the live channel to the Mac, not the kept copy, one change at a time.
    var reachable: Bool { TeamsShown.reachesTheMac(session) }
    var available: Bool { shown && reachable && !engine.teamsPreviewChanging }
    /// The engine's refusal of the last change, as it worded it.
    var problem: String? { engine.teamsPreviewProblem }
    /// T58's line, while the switch's next act is to turn it on.
    var widens: Bool { !isOn }
    /// Every lead of every project, from the event.
    var leads: Int { event?.projects.values.reduce(0) { $0 + $1.activeTeams.count } ?? 0 }

    /// What turning the switch to `on` asks first; nil for turning it off with no lead, which asks nothing.
    func ask(_ on: Bool) -> Ask? {
        if on { return .turnOn }
        return leads > 0 ? .turnOff(leads: leads) : nil
    }

    /// The person turned the switch to `on`: the confirmation to show, and nothing sent yet; or, where none is asked,
    /// nil, and the change is sent.
    func toggled(_ on: Bool) -> Ask? {
        if let ask = ask(on) { return ask }
        Task { await send(on) }
        return nil
    }

    /// The person confirmed `ask`: its change is sent.
    func confirmed(_ ask: Ask) async {
        await send(ask.on)
    }

    /// Sends `teams.setPreview { on }` on the live channel; nothing out of reach. A refusal is `problem`.
    private func send(_ on: Bool) async {
        guard available else { return }
        await engine.setTeamsPreview(on)
    }
}

/// Settings' section for the preview (35.1), shown in a development build while the Mac sends the `teams` event: the
/// switch, T58's line under it while turning it on would widen, a refusal as the engine worded it, "Needs your Mac" while
/// the Mac is out of reach or the screen shows the kept copy, and the Mac's footer lines.
struct TeamsPreviewSection: View {
    @Environment(AppSession.self) private var session
    @State private var asking: TeamsPreviewSwitch.Ask?

    init() {}

    /// For a picture of a confirmation, which is otherwise shown only after a tap.
    init(asking: TeamsPreviewSwitch.Ask?) {
        _asking = State(initialValue: asking)
    }

    var body: some View {
        let control = TeamsPreviewSwitch(session: session)
        if control.shown {
            Section {
                Toggle(TeamsPhoneWords.switchTitle, isOn: Binding(
                    get: { control.isOn },
                    set: { asking = control.toggled($0) }
                ))
                .disabled(!control.available)
                if !control.reachable {
                    Text(TeamsPhoneWords.needsYourMac).font(.footnote).foregroundStyle(.secondary)
                } else if control.widens {
                    Text(TeamsPhoneWords.widens).font(.footnote).foregroundStyle(.secondary)
                }
                if let problem = control.problem {
                    Text(problem).font(.footnote).foregroundStyle(.red)
                }
            } header: {
                Text(TeamsPhoneWords.title)
            } footer: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(TeamsPhoneWords.downgrade)
                    Text(TeamsPhoneWords.beingBuilt)
                }
            }
            .alert(asking?.title ?? "", isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }),
                   presenting: asking) { ask in
                Button(ask.button, role: ask.on ? nil : .destructive) {
                    Task { await control.confirmed(ask) }
                }
                Button(TeamsPhoneWords.cancel, role: .cancel) {}
            } message: { ask in
                Text(ask.message)
            }
            #if DEBUG
            // `PI2_SETTINGS_PRESS=teams-preview` turns the switch over once the Mac is reached, as a tap and its
            // confirmation would, so that the Mac's answer to it can be seen.
            .task(id: control.available) {
                guard control.available, SettingsSamples.shouldPress("teams-preview") else { return }
                let on = !control.isOn
                if let ask = control.toggled(on) { await control.confirmed(ask) }
            }
            #endif
        }
    }
}
