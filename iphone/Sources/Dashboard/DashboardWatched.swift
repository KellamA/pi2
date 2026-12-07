import Foundation
import Observation
import PiModels
import SwiftUI

/// Which projects the Dashboard shows a page for. On the Mac it is the app's own choice, kept in its preferences
/// (`dashboard.projects`, docs/projects.md 10.1). On the phone the choice and order are in memory, like the original
/// watch picker. Until the person chooses, every listed project is watched, as on the Mac.
@MainActor
@Observable
final class DashboardWatched {
    static let shared = DashboardWatched()

    /// The projects ticked, once the person has chosen; nil until then.
    private(set) var chosen: Set<String>?
    private var order: [String] = []

    init(chosen: Set<String>? = nil) {
        self.chosen = chosen
    }

    /// The projects to show a page for, in the person’s order. New ones come last, in the Mac's order.
    func watched(_ listed: [ProjectRow]) -> [ProjectRow] {
        arranged(listed).filter { watching($0.id, listed: listed) }
    }

    private func arranged(_ listed: [ProjectRow]) -> [ProjectRow] {
        let byID = Dictionary(listed.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let ranked = Set(order)
        return order.compactMap { byID[$0] } + listed.filter { !ranked.contains($0.id) }
    }

    func watching(_ id: String, listed: [ProjectRow]) -> Bool {
        chosen?.contains(id) ?? listed.contains { $0.id == id }
    }

    /// Ticks or unticks one project. The first choice starts from every listed project.
    func toggle(_ id: String, listed: [ProjectRow]) {
        var set = chosen ?? Set(listed.map(\.id))
        if set.contains(id) { set.remove(id) } else { set.insert(id) }
        chosen = set
    }

    /// Move the displayed projects without throwing away the positions of ones that were unticked or archived.
    func move(from source: IndexSet, to destination: Int, listed: [ProjectRow]) {
        var moving = watched(listed).map(\.id)
        guard !source.isEmpty, source.allSatisfy(moving.indices.contains), (0...moving.count).contains(destination) else { return }
        let movingIDs = Set(moving)
        moving.move(fromOffsets: source, toOffset: destination)
        let ranked = Set(order)
        let all = order + listed.map(\.id).filter { !ranked.contains($0) }
        var moved = moving.makeIterator()
        order = all.map { movingIDs.contains($0) ? (moved.next() ?? $0) : $0 }
    }

    /// The page to open on: the project asked for when it is watched, else the first.
    static func opening(_ projectID: String?, in pages: [ProjectRow]) -> String? {
        if let projectID, pages.contains(where: { $0.id == projectID }) { return projectID }
        return pages.first?.id
    }
}
