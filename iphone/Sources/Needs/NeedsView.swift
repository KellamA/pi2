import EngineKit
import PiModels
import SwiftUI

/// What needs the person: every card waiting, newest first, answered in place (docs/design/iphone.md, "A card that needs
/// the person"; docs/iphone.md P17). Drawn as a screen of its own, and inline at the top of the projects list
/// (`RouteView(.needs(), placement: .inline)`), where it draws the cards alone, under the header the screen around it
/// draws ("Needs you · N"), and nothing at all when nothing waits.
/// A card whose call is taller than its box opens on a screen of its own, with the whole call.
/// A screen opened from outside — a tap on a widget or a notification that names a card — opens scrolled to that card
/// (`needID`, #1209, #699).
struct NeedsView: View {
    /// The project whose cards it shows, as `ProjectRow.id`; nil for every project's.
    let projectID: String?
    /// The card to open at, by its need's id: the one a widget or a notification named. Nil for the top of the list.
    let needID: String?

    init(projectID: String? = nil, needID: String? = nil) {
        self.projectID = projectID
        self.needID = needID
    }

    @Environment(AppSession.self) private var session
    @Environment(PhoneSurfaces.self) private var surfaces: PhoneSurfaces?
    @Environment(\.placement) private var placement
    /// The card opened on a screen of its own, by its need's id.
    @State private var opened: OpenedNeed?
    /// Whether the screen has already gone to the card it was opened at: the list is drawn again as the Mac's needs
    /// change, and the person's own scrolling is not taken back after the first look.
    @State private var wentToCard = false

    private var source: NeedsSource { NeedsSource(session.engine) }
    private var needs: [NeedItem] { source.shown(in: projectID) }
    private var projectName: String? { projectID.flatMap { id in session.engine.projects.first { $0.id == id }?.name } }

    /// The card the screen opens at, once it is among those drawn: the one named, or nil when nothing named one, or it is
    /// not there (answered or withdrawn since, which says so at the top of the list).
    static func card(_ needID: String?, among ids: [String]) -> String? {
        guard let needID, !needID.isEmpty, ids.contains(needID) else { return nil }
        return needID
    }

    var body: some View {
        Group {
            if placement == .screen {
                screen
            } else {
                inline
            }
        }
        .sheet(item: $opened) { opened in
            NeedOpenedCard(needID: opened.id)
                .environment(session)
        }
        #if DEBUG
        .onChange(of: needs.map(\.id), initial: true) { _, ids in
            // `PI2_NEEDS_OPEN` (`NeedsSamples`): that card on a screen of its own, once it is shown.
            guard placement == .screen, !NeedsSamples.opened, let id = NeedsSamples.open, ids.contains(id) else { return }
            NeedsSamples.opened = true
            opened = OpenedNeed(id: id)
        }
        #endif
    }

    // MARK: - A screen of its own

    private var screen: some View {
        ScrollViewReader { scroll in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let projectName {
                        Text("In \(projectName)")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    NeedsConnectionLine(status: session.engine.status, connection: session.connection)
                    if let notSent = surfaces?.notificationNotSent {
                        // A notification's button did nothing (#1084, #1077): said here, where the real cards are.
                        Label(notSent.words, systemImage: "exclamationmark.shield")
                            .font(.subheadline)
                            .foregroundStyle(.orange)
                    }
                    #if DEBUG
                    NeedsSamples.note
                    #endif
                    cards
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .onChange(of: needs.map(\.id), initial: true) { _, ids in
                goToCard(among: ids, in: scroll)
            }
            .onDisappear { surfaces?.notificationNotSent = nil }
            .background(Color(.systemGroupedBackground))
            #if DEBUG
            .defaultScrollAnchor(NeedsSamples.bottom ? .bottom : .top)
            #endif
            .overlay {
                if needs.isEmpty {
                    ContentUnavailableView {
                        Label("Nothing needs you", systemImage: "checkmark.circle")
                    } description: {
                        Text(projectName.map { "Nothing in \($0) waits for an answer." } ?? "No agent waits for an answer.")
                    }
                }
            }
            .navigationTitle("Needs you")
            .navigationBarTitleDisplayMode(.large)
        }
    }

    /// Opens at the card a widget or a notification named, once it is drawn (#1209): the first time only, so that a card
    /// answered while the screen is open does not move the person. The list is laid out from the scroll view's first pass,
    /// which can come after this is asked for, so the scroll is asked for again a moment later; the second lands where the
    /// first did when it landed.
    private func goToCard(among ids: [String], in scroll: ScrollViewProxy) {
        guard !wentToCard, placement == .screen, let card = Self.card(needID, among: ids) else { return }
        wentToCard = true
        Task { @MainActor in
            for attempt in 0..<2 {
                if attempt > 0 { try? await Task.sleep(for: .milliseconds(250)) }
                withAnimation { scroll.scrollTo(card, anchor: .center) }
            }
        }
    }

    // MARK: - Inline, at the top of another screen

    @ViewBuilder
    private var inline: some View {
        if !needs.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                cards
            }
            // The space between cards above the first and below the last too: a list's section clips its first and last
            // row to its own corners, rounder than a card's, which cut the corners of a card flush with them (#830).
            .padding(.vertical, 10)
        }
    }

    private var cards: some View {
        ForEach(needs) { need in
            NeedCard(
                need: need,
                item: source.item(for: need),
                projectName: projectID == nil ? source.projectName(need.projectId) : nil,
                open: { opened = OpenedNeed(id: need.id) }
            )
            // Where a widget's or a notification's tap lands (#1209).
            .id(need.id)
        }
    }
}

/// The card opened on a screen of its own: given by its need's id, so that it shows the need as the engine has it now,
/// and says so when it no longer waits (answered here, on the Mac, or on another device).
struct OpenedNeed: Identifiable, Hashable {
    let id: String
}

struct NeedOpenedCard: View {
    let needID: String

    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let source = NeedsSource(session.engine)
        NavigationStack {
            ScrollView {
                if let need = source.need(needID) {
                    NeedCard(need: need, item: source.item(for: need), projectName: source.projectName(need.projectId), opened: true)
                        .padding(16)
                } else {
                    ContentUnavailableView("This is no longer waiting", systemImage: "checkmark.circle", description: Text("It was answered or withdrawn."))
                        .padding(.top, 60)
                }
            }
            .background(Color(.systemGroupedBackground))
            #if DEBUG
            .defaultScrollAnchor(NeedsSamples.bottom ? .bottom : .top)
            #endif
            .navigationTitle("Needs you")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}

/// A line over the cards when answers cannot reach the Mac now: the connection bar itself is the projects list's.
struct NeedsConnectionLine: View {
    let status: EngineSession<MessageField>.Status
    let connection: AppSession.Connection

    var body: some View {
        if let words {
            Label(words, systemImage: "wifi.exclamationmark")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var words: String? {
        switch connection {
        case .outOfReach:
            return "Your Mac cannot be reached: an answer cannot be sent until it can."
        case .connecting:
            return "Reaching your Mac: an answer can be sent once it is connected."
        default:
            return status == .connected ? nil : "Not connected to the engine: an answer cannot be sent yet."
        }
    }
}
