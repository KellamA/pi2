import SwiftUI

/// The Outbox (docs/design/iphone.md, "The phone when the Mac is asleep or out of reach"): what the person wrote while
/// the Mac was out of reach, each saying whether it went. The entry view for the route `.outbox`: `OutboxView()`. It
/// reads the Outbox from the environment (`.environment(outbox)` at the root while the store is open); without one, as
/// before Face ID opens the session, it says the Outbox opens with Face ID, or, while the store is there and cannot be
/// read with the phone unlocked, says so (`closed`, #1254).
///
/// Drawn `.inline` (`RouteView(.outbox, placement: .inline)`, under the projects list, where a tap opens the screen), it
/// is one line that counts what waits, and nothing when nothing does.
///
/// What the share sheet could not send (`drop.notSent`) is shown beside the Outbox's own, in the same line and on the
/// same screen (#1209): it is the same kind of thing, and the person finds it where they look for what did not go.
struct OutboxView: View {
    @Environment(Outbox.self) private var outbox: Outbox?
    @Environment(PhoneSurfaces.self) private var surfaces: PhoneSurfaces?
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @Environment(\.placement) private var placement

    /// What the screen says while there is no Outbox to show: that the store cannot be read now, in words that agree with
    /// `Outbox.storeUnreadable`, while `store.cannotReadUnlocked`; else that the Outbox opens with Face ID (#1254).
    static func closed(_ store: PhoneStore?) -> (title: String, detail: String) {
        if store?.cannotReadUnlocked == true {
            return (
                "The Outbox can't be read right now",
                "pi² can't read what it keeps on this iPhone right now. It tries again each time you come back to it. \(Outbox.storeRecovery)")
        }
        return ("The Outbox opens with Face ID", "What you write while your Mac can't be reached is kept here until it takes it.")
    }

    var body: some View {
        if let outbox {
            if placement == .inline {
                OutboxLine(outbox: outbox, sharesNotSent: surfaces?.sharesNotSent.count ?? 0)
            } else {
                OutboxScreen(outbox: outbox, sharesNotSent: surfaces?.sharesNotSent ?? [], dismissShare: { id in
                    surfaces?.dismissNotSentShare(id)
                })
            }
        } else if placement == .screen {
            let words = Self.closed(link?.store)
            ContentUnavailableView(words.title, systemImage: "tray.and.arrow.up", description: Text(words.detail))
                .navigationTitle("Outbox")
        }
    }
}

/// The Outbox as a screen of its own.
struct OutboxScreen: View {
    let outbox: Outbox
    /// What the share sheet handed the app that did not go, with why (#1209).
    var sharesNotSent: [ShareDraft] = []
    /// Forgets one of those, once the person has read why it did not go.
    var dismissShare: (String) -> Void = { _ in }
    /// An error from the last thing the person did here, in their words.
    @State private var problem: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Written while your Mac couldn't be reached. Each goes, oldest first, once it can be: answers and short messages through pi²'s relay while your Mac sleeps, the rest when it wakes.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                if let problem {
                    Text(problem)
                        .font(.subheadline)
                        .foregroundStyle(.red)
                }
                if !sharesNotSent.isEmpty {
                    Text("Shared, not sent")
                        .font(.headline)
                        .padding(.top, 6)
                    ForEach(sharesNotSent) { draft in
                        NotSentShareCard(draft: draft, dismiss: { dismissShare(draft.id) })
                    }
                }
                if outbox.items.isEmpty && sharesNotSent.isEmpty {
                    ContentUnavailableView("Nothing waits for your Mac", systemImage: "tray", description: Text("What you write while it can't be reached waits here."))
                        .padding(.top, 40)
                } else {
                    // As shown now: one past its lifetime says so before the next round marks it (#1254, item 124).
                    ForEach(outbox.shown) { item in
                        OutboxCard(item: item, problem: $problem, outbox: outbox)
                    }
                }
            }
            .padding(20)
            .frame(maxWidth: 640, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .navigationTitle("Outbox")
    }
}

/// One item: what it is, what it says, and whether it went.
struct OutboxCard: View {
    let item: OutboxItem
    @Binding var problem: String?
    let outbox: Outbox

    enum Action: Hashable { case sendAgain, sendNow, remove }

    var actions: [Action] {
        if item.state == .alreadyTaken { return [.remove] }
        if item.state.isSettled { return [.sendAgain, .remove] }
        if outbox.offersSendNow(item) { return [.sendNow, .remove] }
        return item.state == .waiting ? [.remove] : []
    }

    var body: some View {
        let actions = actions
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Label(kindTitle, systemImage: kindSymbol)
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Text(item.writtenAt, format: .dateTime.hour().minute())
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel(Text("Written at \(item.writtenAt, format: .dateTime.hour().minute())"))
            }
            Text(item.summary)
                .font(.body)
                .lineLimit(item.kind == .message ? 6 : 2)
                .textSelection(.enabled)
            OutboxStateLine(state: item.state, widens: item.widens)
            if actions.contains(.sendNow) {
                // Each put in pi²'s relay asks Face ID here (4.3's fallback), so nothing goes there unless the person asks
                // (#1254, item 64): what is marked for the relay goes no other way, whether the Mac is away or not.
                Text(item.mailbox == true ? Self.waitsForTheRelay : Self.waitsForYou)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if !actions.isEmpty {
                HStack(spacing: 12) {
                    ForEach(actions, id: \.self) { action in
                        switch action {
                        case .sendAgain:
                            Button("Send again") { act { try outbox.sendAgain(item) } }
                                .buttonStyle(.borderedProminent)
                        case .sendNow:
                            Button("Send now") { act { try outbox.sendNow(item.id) } }
                                .buttonStyle(.borderedProminent)
                        case .remove:
                            Button("Remove", role: .destructive) { act { try outbox.remove(item.id) } }
                                .buttonStyle(.bordered)
                        }
                    }
                }
                .controlSize(.small)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 14))
        .accessibilityElement(children: .contain)
    }

    /// What a waiting item not marked for the relay says while each put in the relay asks Face ID and the Mac is out of
    /// reach (`Outbox.putsWaitForThePerson`): the channel carries it once the Mac can be reached.
    static let waitsForYou = "On this iPhone, Face ID is asked for each thing left in pi²’s relay, so this goes there only when you tap Send now. It also goes once your Mac can be reached."
    /// What an item marked for the relay says while each put there asks Face ID (`OutboxItem.mailbox`): it goes no other
    /// way, and may be there already, its put unanswered; the Mac takes it once either way.
    static let waitsForTheRelay = "pi² may already have left this in its relay, and it goes no other way. Face ID is asked for each thing left there, so tap Send now to leave it there again. Your Mac takes it only once."

    private var kindTitle: String {
        switch item.kind {
        case .message: "Message"
        case .stop: "Stop"
        case .answer: "Answer"
        }
    }

    private var kindSymbol: String {
        switch item.kind {
        case .message: "text.bubble"
        case .stop: "stop.circle"
        case .answer: "checkmark.bubble"
        }
    }

    private func act(_ change: () throws -> Void) {
        do {
            try change()
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// One share the share sheet could not send: what it says, where it was going, and why it did not go (#1209). Kept in the
/// shared folder (`ShareDrop`) until the person removes it here, since pi² cannot send it again by itself: sharing it
/// again from the other app is how it goes now.
struct NotSentShareCard: View {
    let draft: ShareDraft
    let dismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Label("Share", systemImage: "square.and.arrow.up")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Text(draft.writtenAt, format: .dateTime.hour().minute())
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel(Text("Shared at \(draft.writtenAt, format: .dateTime.hour().minute())"))
            }
            Text("To \(draft.destination.label)")
                .font(.footnote)
                .foregroundStyle(.secondary)
            Text(draft.summary)
                .font(.body)
                .lineLimit(6)
                .textSelection(.enabled)
            if case .notSent(let why) = draft.state {
                NotSentLine(why: why)
            }
            Button("Remove", role: .destructive, action: dismiss)
                .buttonStyle(.bordered)
                .controlSize(.small)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 14))
        .accessibilityElement(children: .contain)
    }
}

/// Whether an item went, in a line.
struct OutboxStateLine: View {
    let state: OutboxItem.State
    let widens: Bool

    var body: some View {
        switch state {
        case .waiting:
            Label(widens ? "Waiting for your Mac. It can take this for an hour after you wrote it." : "Waiting for your Mac. It can take this for a day after you wrote it.", systemImage: "clock")
                .font(.footnote)
                .foregroundStyle(.secondary)
        case .sending:
            Label("Sending…", systemImage: "arrow.up.circle")
                .font(.footnote)
                .foregroundStyle(.secondary)
        case .inMailbox(let since):
            Label {
                Text("In pi²'s relay since \(since, format: .dateTime.hour().minute()): your Mac takes it when it wakes.")
            } icon: {
                Image(systemName: "tray.and.arrow.up")
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
        case .notKnown:
            // Not known to be sent or not (`OutboxItem.takenNotKnown`, #1254, items 123 and 130): its words say so, and
            // so does its mark, which is not the one for what failed.
            NotSentLine(why: OutboxItem.unsaid, symbol: "questionmark.circle")
        case .notSent(let why):
            NotSentLine(why: why)
        case .alreadyTaken:
            Text(OutboxItem.alreadyTakenWords)
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }
}

/// Why something did not go, in a line: the Outbox's own, and a share the share sheet could not send (#1209).
struct NotSentLine: View {
    let why: String
    var symbol = "exclamationmark.triangle"

    var body: some View {
        Label(why, systemImage: symbol)
            .font(.footnote)
            .foregroundStyle(.orange)
    }
}

/// The Outbox drawn inside another screen: one line counting what waits, or nothing.
struct OutboxLine: View {
    let outbox: Outbox
    /// How many of the share sheet's drafts were not sent (#1209): counted with the Outbox's own.
    var sharesNotSent: Int = 0

    var body: some View {
        // Counted as shown now (`Outbox.shown`): one past its lifetime is counted as the next round will mark it (#1254,
        // item 124).
        let waiting = outbox.waitingCount
        let inRelay = outbox.inRelayCount
        let notSent = outbox.notSentCount
        let notKnown = outbox.notKnownCount
        let warns = notSent > 0 || notKnown > 0 || sharesNotSent > 0
        let hasCounts = waiting > 0 || inRelay > 0 || warns
        if hasCounts || outbox.items.contains(where: { $0.state == .alreadyTaken }) {
            HStack(spacing: 8) {
                Image(systemName: warns ? "exclamationmark.triangle" : "tray.and.arrow.up")
                    .foregroundStyle(warns ? .orange : .secondary)
                    .accessibilityHidden(true)
                Text(hasCounts ? Self.words(waiting: waiting, notSent: notSent, sharesNotSent: sharesNotSent, inRelay: inRelay, notKnown: notKnown) : "Outbox")
                    .font(.subheadline)
                Spacer(minLength: 0)
            }
            .padding(.vertical, 8)
            .padding(.horizontal, 12)
            .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 10))
            .accessibilityElement(children: .combine)
        }
    }

    /// `inRelay`: put in the Mac's mailbox at pi²'s relay, with no receipt from the Mac yet (#1284). The phone knows it
    /// left them there, not whether the Mac has taken them since, so the line says only that. `notKnown`: left there,
    /// and their lifetime ended with no word from the Mac (`OutboxItem.takenNotKnown`): not counted as not sent, since
    /// the Mac may have taken them (#1254, item 123).
    static func words(waiting: Int, notSent: Int, sharesNotSent: Int = 0, inRelay: Int = 0, notKnown: Int = 0) -> String {
        var parts: [String] = []
        if waiting > 0 { parts.append(waiting == 1 ? "1 waits for your Mac" : "\(waiting) wait for your Mac") }
        if inRelay > 0 { parts.append("\(inRelay) left in pi²’s relay for your Mac") }
        if notKnown > 0 { parts.append("\(notKnown) not known to have reached your Mac") }
        if notSent > 0 { parts.append("\(notSent) not sent") }
        if sharesNotSent > 0 { parts.append(sharesNotSent == 1 ? "1 share not sent" : "\(sharesNotSent) shares not sent") }
        return "Outbox: " + parts.joined(separator: ", ")
    }
}
