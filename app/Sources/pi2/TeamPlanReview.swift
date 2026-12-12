#if PI2_DEVELOPMENT
import PiModels
import SwiftUI

extension EnvironmentValues {
    @Entry var teamPlanReviewPreview = false
}

@MainActor
struct TeamPlanReview: View {
    let plan: TeamPlanRow
    let needs: [NeedItem]
    let name: (String) -> String?
    let listName: (String) -> String?
    // Includes attribution when proposed; for Join, supply “<source project> to <project>”.
    let targetTitle: Text
    let itemCard: (NeedItem) -> AnyView
    let apply: (String, Int) async throws -> Void
    let reviewAgain: () -> Void
    let cancel: () -> Void

    @Environment(\.teamPlanReviewPreview) private var preview
    @State private var applying: Task<Void, Never>?
    @State private var refusal: String?
    private typealias Reading = TeamPlanReadiness

    var body: some View {
        if preview, let words = Reading.words(for: plan.knownAction) {
            let expiry = Reading.expiry(plan)
            TimelineView(.explicit([Date(), expiry].sorted())) { context in
                let now = max(context.date, Date())
                VStack(alignment: .leading, spacing: 12) {
                    Text("\(Text(verbatim: words.prefix))\(targetTitle)\(Text(verbatim: words.suffix))")
                        .font(.title2.bold()).accessibilityAddTraits(.isHeader)
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            changes
                            items
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Text("This plan is kept until \(expiry.formatted(Self.clock)).").foregroundStyle(Theme.tx2)
                    if now >= expiry, refusal != Reading.unavailable { Text(verbatim: Reading.unavailable) }
                    if let refusal { Text(verbatim: refusal).foregroundStyle(.red) }
                    HStack {
                        if Reading.offersReviewAgain(plan, needs: needs, now: now, refusal: refusal) {
                            Button(Reading.Control.reviewAgain.rawValue) { perform(.reviewAgain) }
                                .help("Go back to the draft with its fields unchanged.")
                        }
                        Spacer()
                        Button(Reading.Control.cancel.rawValue, role: .cancel) { perform(.cancel) }
                            .help("Close the review without applying the plan.")
                        Button(words.apply) { perform(.apply) }
                            .buttonStyle(.borderedProminent)
                            .disabled(Reading.stale(refusal) || !Reading.canApply(plan, needs: needs, now: now))
                            .help("Apply this exact plan.")
                    }
                    .disabled(applying != nil)
                }
                .padding(16)
            }
            .onDisappear { applying?.cancel(); applying = nil }
        }
    }

    private static let clock = Date.VerbatimFormatStyle(
        format: "\(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits)",
        locale: Locale.current, timeZone: .current, calendar: .current)

    private typealias Line = TeamPlanChanges.Line

    @ViewBuilder private var changes: some View {
        let blocks = plan.changes.map { TeamPlanChanges.lines($0, name: name, listName: listName) }.filter { !$0.isEmpty }
        let comparisons = blocks.filter { $0.first?.direction != .consequence }
        let consequences = blocks.filter { $0.first?.direction == .consequence }
        if !comparisons.isEmpty {
            heading("What changes")
            groups(comparisons)
        }
        if !consequences.isEmpty {
            heading("What else happens")
            groups(consequences)
        }
    }

    private func groups(_ blocks: [[Line]]) -> some View {
        let byTarget = Dictionary(grouping: blocks, by: { $0[0].target })
        var seen = Set<String>()
        let targets = blocks.map { $0[0].target }.filter { seen.insert($0).inserted }
        return ForEach(targets, id: \.self) { target in
            let entries = byTarget[target, default: []]
            VStack(alignment: .leading, spacing: 4) {
                heading(name(target) ?? target)
                ForEach(entries.indices, id: \.self) { i in
                    let block = entries[i]
                    if block.first?.field == "move" {
                        let gains = block.filter { $0.direction == .widens }
                        let losses = block.filter { $0.direction == .narrows }
                        rows(block.filter { $0.direction == .neutral })
                        if !gains.isEmpty { heading("Gains"); rows(gains) }
                        if !losses.isEmpty { heading("Losses"); rows(losses) }
                    } else {
                        rows(block)
                    }
                }
            }
        }
    }

    private func rows(_ lines: [Line]) -> some View {
        ForEach(lines.indices, id: \.self) { i in
            let line = lines[i]
            let before = value(line.before, attributed: line.field == "lead")
            let after = value(line.after, attributed: line.field == "lead" || line.field == "name")
            let label = Text(verbatim: line.label)
            let comparison = Text("\(label): \(before) → \(after)")
            if line.direction == .widens || line.direction == .narrows {
                Text("\(line.direction.rawValue) · \(comparison)")
            } else {
                comparison
            }
        }
    }

    private func value(_ words: String, attributed: Bool) -> Text {
        let text = Text(verbatim: words)
        return attributed && !["none", "not sent", "not available"].contains(words) ? text.italic() : text
    }

    @ViewBuilder private var items: some View {
        if !plan.items.isEmpty { heading("What needs your Allow") }
        ForEach(plan.items.indices, id: \.self) { i in
            let item = plan.items[i]
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: item.state).foregroundStyle(Theme.tx2)
                if let card = Reading.card(for: item, in: needs) {
                    itemCard(card).id("\(card.id):\(card.revision ?? -1)")
                } else {
                    Text(verbatim: Reading.missingItem)
                }
                if item.state == "denied" {
                    Text("You denied \(item.key). Change the plan to leave it out, then review again.")
                }
            }
        }
    }

    private func heading(_ title: String) -> some View {
        Text(verbatim: title).font(.headline).accessibilityAddTraits(.isHeader)
    }

    private func perform(_ control: Reading.Control) {
        guard preview, applying == nil else { return }
        control.perform(plan, needs: needs, now: Date(), refusal: refusal, apply: { token, revision in
            refusal = nil
            applying = Task { @MainActor in
                guard !Task.isCancelled else { return }
                do { try await apply(token, revision) }
                catch { if !Task.isCancelled { refusal = error.localizedDescription } }
                if !Task.isCancelled { applying = nil }
            }
        }, reviewAgain: reviewAgain, cancel: cancel)
    }

    #if PI2_PLAN_REVIEW_PICTURE
    fileprivate func showingRefusal(_ words: String?) -> Self {
        var sample = self
        sample._refusal = State(initialValue: words)
        return sample
    }
    #endif
}

#if PI2_PLAN_REVIEW_PICTURE
// Compile only in the picture build. Interpose at the lead's conversation slot without editing the shared page.
private typealias UsualLeadConversation = LeadPageConversation

extension LeadPage {
    struct LeadPageConversation: View {
        let model: AppModel
        let team: TeamRow
        let isSelected: () -> Bool
        @State private var sample: Picture?

        private struct Picture: Decodable, Identifiable {
            let plan: TeamPlanRow
            let needs: NeedItemsEvent
            let refusal: String?
            var id: String { plan.plan }
        }

        var body: some View {
            UsualLeadConversation(model: model, team: team, isSelected: isSelected)
                .task { showPicture() }
                .sheet(item: $sample) { picture in
                    let target = Text(verbatim: name(picture.plan.target) ?? picture.plan.target)
                    TeamPlanReview(plan: picture.plan, needs: picture.needs.items, name: name, listName: name,
                                   targetTitle: picture.plan.knownAction == .make ? target.italic() : target,
                                   itemCard: { AnyView(card($0)) }, apply: { _, _ in },
                                   reviewAgain: { sample = nil }, cancel: { sample = nil })
                        .showingRefusal(picture.refusal)
                        .environment(\.teamPlanReviewPreview, model.engine.session.teams?.preview == true)
                        .frame(width: 530, height: 670)
                        .background(PictureWindowTitle())
                }
        }

        private struct PictureWindowTitle: NSViewRepresentable {
            final class Anchor: NSView {
                override func viewDidMoveToWindow() { window?.title = "Plan Review Picture" }
            }
            func makeNSView(context: Context) -> Anchor { Anchor() }
            func updateNSView(_ nsView: Anchor, context: Context) {}
        }

        private func showPicture() {
            guard isSelected(), model.engine.session.teams?.preview == true,
                  Bundle.main.bundleIdentifier?.hasPrefix("dev.pi2.app.test-") == true else { return }
            let url = model.engine.dataFolder.appendingPathComponent("lead-page-p8.json")
            guard let data = try? Data(contentsOf: url), let picture = try? TeamWireAudience.mac.decoder().decode(Picture.self, from: data),
                  picture.plan.target == team.id, picture.plan.projectId == team.projectId else { return }
            sample = picture
        }

        private func name(_ id: String) -> String? {
            ["t-api": "API", "t-web": "Web", "t-platform": "Platform", "api": "API", "web": "Web", "platform": "Platform"][id]
        }

        @ViewBuilder private func card(_ need: NeedItem) -> some View {
            if let live = TeamCards.card(model: model, need: need, compact: false, answer: { _, _ in }) { live }
            else if case .teamPlanItem(let team?, let change) = need.teamPayload?.details {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Allow this setting for team \(name(team) ?? team)?").font(.headline)
                    if let change, let line = TeamPlanChanges.lines(change, name: name, listName: name).first {
                        Text("\(line.label): \(line.before) → \(line.after)")
                    }
                    Button("Deny") {}.disabled(true)
                }
                .padding(8).background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
            }
        }
    }
}
#endif
#endif
