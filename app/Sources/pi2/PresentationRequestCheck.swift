#if PI2_DEVELOPMENT
import PiModels
import SwiftUI

/// Reopen a test copy on `presentation:request-check` with a sub-chat's `present` question waiting and the parent's
/// conversation showing with the board folded. Like the presentation bar check, this observes the laid-out views;
/// it doesn't click anything or capture the screen. Only the parent card reports, not the one under Needs you.
@MainActor
enum PresentationRequestCheck {
    static let asked = ProcessInfo.processInfo.environment["PI2_SHOW"] == "presentation:request-check"

    enum Part: Hashable {
        case choice(String), picture(Int), words
    }

    fileprivate static var drawn: [String: Set<Part>] = [:]

    static func run(engine: EngineClient, need: NeedItem) async {
        func report(_ result: String) {
            let line = "presentation request check: \(result)"
            engine.note(line)
            try? (line + "\n").write(to: engine.dataFolder.appendingPathComponent("presentation-request-check.txt"), atomically: true, encoding: .utf8)
        }
        guard let about = need.presentation, let choices = need.choices, !choices.isEmpty,
              let records = try? await engine.presentedList(conversation: about.conversationId),
              let version = records.first(where: { $0.id == about.presentation })?.version(about.version) else {
            report("FAIL — missing choices or presentation version")
            return
        }
        var expected = Set(choices.map { Part.choice($0.id) })
        expected.formUnion(version.items.indices.map(Part.picture))
        if need.words == true { expected.insert(.words) }
        let deadline = ContinuousClock.now + .seconds(8)
        repeat {
            if drawn[need.id] == expected { report("all passed"); return }
            try? await Task.sleep(for: .milliseconds(100))
        } while ContinuousClock.now < deadline && !Task.isCancelled
        let actual = drawn[need.id, default: []]
        report("FAIL — missing \(expected.subtracting(actual)); unexpected \(actual.subtracting(expected))")
    }
}

extension EnvironmentValues {
    @Entry var parentDecisionCheck: String? = nil
}

extension View {
    func reportDecisionPart(_ part: PresentationRequestCheck.Part) -> some View {
        modifier(ReportDecisionPart(part: part))
    }
}

private struct ReportDecisionPart: ViewModifier {
    let part: PresentationRequestCheck.Part
    @Environment(\.parentDecisionCheck) private var need

    func body(content: Content) -> some View {
        if let need {
            content.onGeometryChange(for: Bool.self) { $0.size.width > 0 && $0.size.height > 0 } action: { drawn in
                if drawn { PresentationRequestCheck.drawn[need, default: []].insert(part) }
            }
        } else {
            content
        }
    }
}
#endif
