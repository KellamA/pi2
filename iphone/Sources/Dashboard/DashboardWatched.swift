import Foundation
import Observation
import PiModels
import SwiftUI

/// Which projects the phone shows, independently of its Mac's Dashboard. Without a paired store (e.g. in the demo),
/// edits last only while the app runs.
@MainActor
@Observable
final class DashboardWatched {
    static let shared = DashboardWatched()

    @MainActor
    struct Storage {
        let store: PhoneStore
        let pairing: String
        let generation: Int

        init(store: PhoneStore, pairing: String) {
            self.store = store
            self.pairing = pairing
            generation = store.dashboardGeneration
        }

        static func paired(_ link: PhoneLink?, connection: AppSession.Connection) -> Storage? {
            guard connection != .demo, let link, link.paired, let record = link.record else { return nil }
            return Storage(store: link.store, pairing: PushNoticePairing.of(pairing: record.pairing, device: record.device))
        }
    }

    private var transient: DashboardProjectChoice

    init(chosen: Set<String>? = nil) {
        transient = DashboardProjectChoice(chosen: chosen)
    }

    private func choice(in storage: Storage?) -> DashboardProjectChoice {
        guard let storage else { return transient }
        return storage.store.dashboardProjects(for: storage.pairing)
    }

    private func edit(in storage: Storage?, _ edit: @escaping PhoneStore.DashboardEdit) {
        if let storage {
            storage.store.editDashboardProjects(for: storage.pairing, generation: storage.generation, edit)
        } else {
            edit(&transient)
        }
    }

    /// New projects follow the old rule: watched by default until the person makes an explicit selection.
    func watched(_ listed: [ProjectRow], in storage: Storage? = nil) -> [ProjectRow] {
        let choice = choice(in: storage)
        let byID = Dictionary(listed.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return Self.arranged(listed.map(\.id), order: choice.order)
            .filter { choice.chosen?.contains($0) ?? true }.compactMap { byID[$0] }
    }

    private static func arranged(_ ids: [String], order: [String]) -> [String] {
        let present = Set(ids)
        let ranked = Set(order)
        return order.filter { present.contains($0) } + ids.filter { !ranked.contains($0) }
    }

    func watching(_ id: String, listed: [ProjectRow], in storage: Storage? = nil) -> Bool {
        choice(in: storage).chosen?.contains(id) ?? listed.contains { $0.id == id }
    }

    func toggle(_ id: String, listed: [ProjectRow], in storage: Storage? = nil) {
        setWatching(id, to: !watching(id, listed: listed, in: storage), listed: listed, in: storage)
    }

    /// Keep what the switch was set to, not a toggle of a possibly different saved value after unlock.
    func setWatching(_ id: String, to watching: Bool, listed: [ProjectRow], in storage: Storage? = nil) {
        let ids = listed.map(\.id)
        edit(in: storage) { choice in
            var set = choice.chosen ?? Set(ids)
            if watching { set.insert(id) } else { set.remove(id) }
            choice.chosen = set
        }
    }

    /// Move the displayed projects without throwing away the positions of ones that were unticked or archived.
    func move(from source: IndexSet, to destination: Int, listed: [ProjectRow], in storage: Storage? = nil) {
        var visible = watched(listed, in: storage).map(\.id)
        guard !source.isEmpty, source.allSatisfy(visible.indices.contains), (0...visible.count).contains(destination) else { return }
        let moving = source.map { visible[$0] }
        let original = visible
        visible.move(fromOffsets: source, toOffset: destination)
        guard visible != original, let start = visible.firstIndex(of: moving[0]) else { return }
        let following = Array(visible.dropFirst(start + moving.count))
        let preceding = Array(visible.prefix(start).reversed())
        let ids = listed.map(\.id)
        let moved = Set(moving)
        edit(in: storage) { choice in
            // Replay the drag relative to its neighbours in the open store's order. Keep the other projects in
            // their saved relative order, and do not turn a move into a change to their watch switches.
            let slots = Self.arranged(ids, order: choice.order).filter { moved.contains($0) || (choice.chosen?.contains($0) ?? true) }
            var rest = slots.filter { !moved.contains($0) }
            let next = following.lazy.compactMap { rest.firstIndex(of: $0) }.first
            let previous = preceding.lazy.compactMap { rest.firstIndex(of: $0) }.first
            let index = next ?? previous.map { $0 + 1 } ?? (preceding.isEmpty ? 0 : rest.count)
            rest.insert(contentsOf: moving, at: index)
            let ranked = Set(choice.order)
            let all = choice.order + ids.filter { !ranked.contains($0) }
            let replacing = Set(slots)
            var reordered = rest.makeIterator()
            choice.order = all.map { replacing.contains($0) ? (reordered.next() ?? $0) : $0 }
        }
    }

    /// The page to open on: the project asked for when it is watched, else the first.
    static func opening(_ projectID: String?, in pages: [ProjectRow]) -> String? {
        if let projectID, pages.contains(where: { $0.id == projectID }) { return projectID }
        return pages.first?.id
    }
}
