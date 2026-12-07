import EngineKit
import Foundation

/// The Mac's words when it did not read an issue whole for the phone (`github.show`), kept by project and item, as the
/// pull request page keeps its by project and number (`PullRequestStore.wholes`): an issue's screen shown again for
/// another item never shows the last one's words, and a read cancelled meanwhile (the screen left, or its item changed)
/// leaves nothing (#1363's security read).
struct WorkWholeReads: Equatable {
    private(set) var refused: [String: String] = [:]

    static func key(project: String, item: Int) -> String { "\(project)#\(item)" }

    /// The words of the read of `item` of `project`; nil when it was read, or not asked.
    func words(project: String, item: Int) -> String? {
        refused[Self.key(project: project, item: item)]
    }

    /// An opening does not repeat a refusal on its own; a retry asks for just that refused issue.
    func request(project: String, item: Int, retry: Bool) -> (@MainActor (EngineSession<MessageField>) async -> String?)? {
        guard retry == (words(project: project, item: item) != nil) else { return nil }
        return { engine in await WorkRequests.show(engine, project: project, number: item) }
    }

    /// What the read of `item` of `project` came back with: nil when it was read, else the Mac's words. A read whose task
    /// was cancelled is not taken.
    mutating func took(_ words: String?, project: String, item: Int, cancelled: Bool) {
        guard !cancelled else { return }
        refused[Self.key(project: project, item: item)] = words
    }
}
