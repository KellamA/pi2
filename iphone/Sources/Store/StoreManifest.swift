import Foundation

/// What the store keeps unsealed, beside its sealed parts: its version, and the dates and the number it must read
/// without the cache key. The seven days without the Mac (docs/iphone.md 3.6) are counted from `lastHeard` at every
/// launch, Face ID or not, so the wipe does not wait for the person to open pi². It holds no text of the person's or
/// the Mac's: dates and a number. It is protected and out of backups as every file of the store is (`StoreFolder`).
struct StoreManifest: Codable, Equatable, Sendable {
    static let file = "manifest.json"

    /// The store's version, which `StoreMigrations` reads first.
    var version: Int
    /// When the phone last heard from its Mac: any line from it, on any path.
    var lastHeard: Date?
    /// When the Outbox last changed, so that an Outbox untouched for seven days goes with the cache, without its key.
    var outboxChangedAt: Date?
    /// The date of the newest notice kept, so an expired notices file can go without opening it.
    var newestNoticeAt: Date?
    /// When the relay mailbox's item memory was last written (#1254, item 28), so that it goes 25 hours later, once it
    /// remembers nothing a relay could still hand over, without opening it.
    var itemMemoryAt: Date?
    /// The highest number of a Mac's state the phone has shown (5.3, RemoteKit's `StateNumbers.shown`): a state with a
    /// lower one is refused, so a relay cannot hand back an old one, after a restart too.
    var shownState: Int64?

    init(version: Int = StoreMigrations.current, lastHeard: Date? = nil, outboxChangedAt: Date? = nil, shownState: Int64? = nil) {
        self.version = version
        self.lastHeard = lastHeard
        self.outboxChangedAt = outboxChangedAt
        self.shownState = shownState
    }

    /// What the folder holds in the manifest's place.
    enum Found: Equatable, Sendable {
        /// A manifest, of whatever version (`StoreMigrations` decides what it is to this build).
        case manifest(StoreManifest)
        /// No manifest file.
        case none
        /// A file that was read and is not a manifest: not a store this build reads.
        case notAManifest
        /// A file that is there and could not be read: while the phone is locked, or before its first unlock (#1240).
        case cannotRead
    }

    static func find(_ folder: StoreFolder) -> Found {
        switch folder.load(file) {
        case .missing: return .none
        case .unreadable: return .cannotRead
        case .data(let data):
            guard let manifest = try? decoder.decode(StoreManifest.self, from: data) else { return .notAManifest }
            return .manifest(manifest)
        }
    }

    /// The manifest, or nil when there is none it can read.
    static func read(_ folder: StoreFolder) -> StoreManifest? {
        if case .manifest(let manifest) = find(folder) { manifest } else { nil }
    }

    /// Do not let a future timestamp extend the memory's lifetime beyond 25 hours from this read.
    mutating func clampItemMemoryDate(to now: Date) -> Bool {
        guard let itemMemoryAt, itemMemoryAt > now else { return false }
        self.itemMemoryAt = now
        return true
    }

    func write(_ folder: StoreFolder) throws {
        try folder.write(try Self.encoder.encode(self), as: Self.file)
    }

    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }()

    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        return decoder
    }()
}
