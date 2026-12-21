
import EngineKit
import Observation
import os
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

    /// One tap, with or without a confirmation. An observed change invalidates it synchronously, even if the
    /// connection or the event is back to the same value by the time the button's task runs.
    final class Offer {
        let on: Bool
        let ask: Ask?
        fileprivate let channel: any EngineTransport
        private let unused: OSAllocatedUnfairLock<Bool>

        fileprivate init(on: Bool, ask: Ask?, channel: any EngineTransport, unused: OSAllocatedUnfairLock<Bool>) {
            self.on = on
            self.ask = ask
            self.channel = channel
            self.unused = unused
        }

        func cancel() { unused.withLock { $0 = false } }
        fileprivate func take() -> Bool {
            unused.withLock { live in
                defer { live = false }
                return live
            }
        }
    }

    let session: AppSession
    var attachedNow: (@MainActor () -> Bool)? = nil
    var development = TeamsShown.development

    private var engine: EngineSession<MessageField> { session.engine }
    private var event: TeamsEvent? { TeamsShown.event(in: session, development: development) }

    /// Whether Settings shows the switch at all: in a development build, once the Mac has sent the `teams` event.
    var shown: Bool { event != nil }
    /// The switch's state: the last event's, whatever was asked or answered since.
    var isOn: Bool { event?.preview ?? false }
    /// Whether a change can be sent now: on the live channel to the Mac, not the kept copy, one change at a time, and
    /// only once that channel has said what the preview is.
    var reachable: Bool { channel != nil && fresh != nil }
    var available: Bool { shown && reachable && !engine.teamsPreviewChanging }
    /// The engine's refusal of the last change, as it worded it.
    var problem: String? { engine.teamsPreviewProblem }
    /// T58's line, while the switch's next act is to turn it on.
    var widens: Bool { !isOn }

    private var channel: (any EngineTransport)? {
        guard TeamsShown.reachesTheMac(session), attachedNow?() ?? true else { return nil }
        return ConversationMenuRequests.channel(in: session)
    }

    /// The `teams` event this connection sent, ready and live (`EngineSession.teamsThisConnection`, #1405): the only
    /// reading a change is offered or sent from. `event`, which the switch shows, can be one kept from a connection
    /// before, the kept copy's, or a line that came before ready; nil also from the moment a `teams` line of this
    /// connection, or a line that is no event at all, does not read, so an offer made before it is spent, even if the same
    /// event reads again. A malformed event of another kind leaves it, and the offer, as they were.
    private var fresh: TeamsEvent? {
        guard development else { return nil }
        return engine.teamsThisConnection
    }

    private func confirmation(_ on: Bool, from event: TeamsEvent) -> Ask? {
        if on { return .turnOn }
        let leads = event.projects.values.reduce(0) { $0 + $1.activeTeams.count }
        return leads > 0 ? .turnOff(leads: leads) : nil
    }

    /// Capture the committed reading and channel at the tap, before an alert or an immediate task can yield.
    func offer(_ on: Bool) -> Offer? {
        let unused = OSAllocatedUnfairLock(initialState: true)
        return withObservationTracking {
            guard let fresh, fresh.preview != on, let channel, !engine.teamsPreviewChanging else { return nil }
            return Offer(on: on, ask: confirmation(on, from: fresh), channel: channel, unused: unused)
        } onChange: {
            unused.withLock { $0 = false }
        }
    }

    /// The alert's affirmative button (or the tap itself when no confirmation is needed) spends this offer once.
    func send(_ offer: Offer) async {
        guard offer.take(), !Task.isCancelled, channel === offer.channel, !engine.teamsPreviewChanging,
              let fresh, fresh.preview != offer.on, confirmation(offer.on, from: fresh) == offer.ask else { return }
        // EngineKit sends before it first suspends, so the connection cannot change between this check and the send.
        await engine.setTeamsPreview(offer.on)
    }
}

/// Settings' section for the preview (35.1), shown in a development build while the Mac sends the `teams` event: the
/// switch, T58's line under it while turning it on would widen, a refusal as the engine worded it, "Needs your Mac" while
/// the Mac is out of reach, the screen shows the kept copy, or this connection has not yet sent its own `teams` event,
/// and the Mac's footer lines.
struct TeamsPreviewSection: View {
    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @State private var pending: TeamsPreviewSwitch.Offer?
    @State private var sampleAsk: TeamsPreviewSwitch.Ask?

    init() {}

    /// For a picture of a confirmation, without an offer that can be sent.
    init(asking: TeamsPreviewSwitch.Ask?) {
        _sampleAsk = State(initialValue: asking)
    }

    var body: some View {
        let control = TeamsPreviewSwitch(session: session, attachedNow: ConversationMenuRequests.parityAttachedNow(link))
        let offer = pending
        let ask = offer?.ask ?? sampleAsk
        if control.shown {
            Section {
                Toggle(TeamsPhoneWords.switchTitle, isOn: Binding(
                    get: { control.isOn },
                    set: { on in
                        guard pending == nil, let offer = control.offer(on) else { return }
                        if offer.ask != nil { pending = offer }
                        else { Task { await control.send(offer) } }
                    }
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
            .alert(ask?.title ?? "", isPresented: Binding(
                get: { pending != nil || sampleAsk != nil }, set: { if !$0 { dismiss() } }
            ), presenting: ask) { ask in
                Button(ask.button, role: ask.on ? nil : .destructive) {
                    guard let offer, pending === offer else { return }
                    // Take the presented offer before the alert dismisses. Only the affirmative button does this.
                    pending = nil
                    Task { await control.send(offer) }
                }
                Button(TeamsPhoneWords.cancel, role: .cancel) { dismiss() }
            } message: { ask in
                Text(ask.message)
            }
            .onDisappear { dismiss() }
            #if DEBUG
            // `PI2_SETTINGS_PRESS=teams-preview` turns the switch over once the Mac is reached, as a tap and its
            // confirmation would, so that the Mac's answer to it can be seen.
            .task(id: control.available) {
                guard control.available, SettingsSamples.shouldPress("teams-preview"),
                      let offer = control.offer(!control.isOn) else { return }
                await control.send(offer)
            }
            #endif
        }
    }

    private func dismiss() {
        pending?.cancel()
        pending = nil
        sampleAsk = nil
    }
}
