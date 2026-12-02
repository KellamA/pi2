import Foundation

/// The store's versions, and how a store of an older one is brought up to this build's.
///
/// Version 1 is the first: the manifest, the sealed cache and the sealed Outbox. Version 2 keeps the sealed parts' dates
/// as seconds since 2001, which read back exactly, where version 1 kept milliseconds since 1970 (#838); it has no step
/// from version 1, whose dates would be misread, so a store of version 1 is wiped. Each version after it adds one step
/// to `steps`, from the version before it, and raises `current`. What the store keeps is a copy of what the Mac holds, and
/// what the person wrote while it was away, so a store this build cannot read is never guessed at: it is wiped, as
/// one written by a newer build (after the app was put back to an older one) is, and the Mac sends its state again.
enum StoreMigrations {
    static let current = 2

    /// What to do with the folder as it was found.
    enum Plan: Equatable {
        /// Nothing there: start a new store.
        case fresh
        /// Written by this version.
        case upToDate
        /// Written by an older version: these steps, in order, then it is this version's.
        case migrate(from: Int)
        /// Not a store this build can read: wipe it, with why.
        case discard(String)
    }

    /// One step from version `n` to `n + 1`, by `n`. Each is given the folder, and may read and write what it holds
    /// unsealed; a step that needs the sealed parts runs when the store is next opened with its key.
    static let steps: [Int: @Sendable (StoreFolder) throws -> Void] = [:]

    /// The plan for the manifest found, nil when there is none it can read, with the names the folder listed. A manifest
    /// that is there and cannot be read while the phone is locked gets no plan at all: the store waits until it can read
    /// it (`PhoneStore`, #1240). No names is a new store only when the folder did list (#1254), which `PhoneStore` sees to
    /// before it asks: a folder that cannot be listed is not an empty one. So there is no form that lists the folder
    /// itself, which would have to answer for one that does not list (#1254).
    static func plan(_ manifest: StoreManifest?, names: [String]) -> Plan {
        guard let manifest else {
            return names.isEmpty ? .fresh : .discard("The store has no manifest it can read.")
        }
        if manifest.version == current { return .upToDate }
        if manifest.version > current { return .discard("The store was written by a newer build (version \(manifest.version)).") }
        guard manifest.version >= 1, (manifest.version..<current).allSatisfy({ steps[$0] != nil }) else {
            return .discard("The store's version \(manifest.version) has no way to this build's \(current).")
        }
        return .migrate(from: manifest.version)
    }

    /// Runs the steps from `version` to `current` on the folder.
    static func migrate(_ folder: StoreFolder, from version: Int) throws {
        for step in version..<current {
            guard let run = steps[step] else { throw StoreError("No step from the store's version \(step).") }
            try run(folder)
        }
    }
}
