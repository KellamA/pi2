import Foundation

/// The service extension's own small file (docs/iphone.md 3.6, section 7): every notice it showed, kept for the app to
/// merge into its store when the phone is unlocked, since the extension runs while the phone may be locked and never
/// writes the store. One file for each notice, each made with `completeUnlessOpen`: a file of that class can be made
/// while the phone is locked but not opened again until it is unlocked, so the extension never appends to one. Out of
/// backups, as everything the phone keeps (3.6).
///
/// A notice appears whole or not at all (#1231): it is written under a name of its own ending `.writing`, which nothing
/// reads as a notice, then renamed to `<item>.json` in one step that never replaces a file, so the app's merge never
/// reads half of one. What reads the folder takes only plain files of at most `largestNotice` bytes, opened without
/// following a link, and removes anything else under a notice's name (a link, a folder, a file too large) unread.
///
/// It lives in the app group's container, which the app and the extension share: none until #682 gives them the app
/// group (no entitlement reaches an unsigned build), so there `shared` is nil and nothing is kept; the tests give a
/// folder of their own.
struct PushInbox: Sendable {
    /// The app group the app and its extensions share, from `AppGroup` (`Common/`); #682 makes it, and the contract
    /// does not name it yet.
    static let appGroup = AppGroup.id
    /// The most notices kept at once: past it a new one is not kept (the mailbox holds the need anyway, 5.3).
    static let limit = 200
    /// The most bytes a notice's file may hold. A push carries 4 KB at most, so a notice is far smaller, even with
    /// every character of it escaped.
    static let largestNotice = 64 * 1_024
    /// The end of the name a notice is written under before it is renamed whole.
    static let writingSuffix = ".writing"
    /// How long a notice may stay under its writing name before `take` removes it, as one whose extension stopped while
    /// writing it: far past the 30 seconds iOS gives the service extension.
    static let writingFor: TimeInterval = 10 * 60

    let folder: URL

    /// The extension's file in the app group's container, or nil without one.
    static var shared: PushInbox? {
        guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) else { return nil }
        return PushInbox(folder: container.appending(path: "Push", directoryHint: .isDirectory))
    }

    /// What is kept of a notice: what it showed, what the store needs to find its card, and the pairing it was opened
    /// under.
    struct Entry: Codable, Equatable, Sendable {
        /// The pairing whose keys opened it (`PushNoticePairing`, #1128): only the pairing of now's notices are taken
        /// into the store, so that one the extension kept as a pairing ended is never shown under the next. Nil in an
        /// entry a build before this one kept, which no pairing takes.
        let pairing: String?
        let item: String
        let at: Int64
        let kind: String?
        let title: String
        /// The project's name (#689's shape); none in a notice kept before it.
        let subtitle: String?
        let body: String
        let whole: Bool
        let need: String?
        let projectId: String?
        let conversationId: Int?

        init(_ notice: PushNotice, pairing: String) {
            self.pairing = pairing
            item = notice.id
            at = notice.at
            kind = notice.kind?.rawValue
            title = notice.title
            subtitle = notice.subtitle
            body = notice.body
            whole = notice.whole
            need = notice.need
            projectId = notice.projectId
            conversationId = notice.conversationId
        }
    }

    /// Keeps a notice, opened under `pairing`, in a file of its own named after its item's id. The same item twice is
    /// kept once. The file appears whole or not at all: written beside, then renamed without replacing.
    func keep(_ notice: PushNotice, pairing: String) throws {
        // The id names the file, so it must be an item's id as RemoteKit writes it, and nothing that could name another.
        guard (1...64).contains(notice.id.count), PushBase64URL.decode(notice.id) != nil else { return }
        let data = try JSONEncoder().encode(Entry(notice, pairing: pairing))
        guard data.count <= Self.largestNotice else { throw POSIXError(.EFBIG) }
        let manager = FileManager.default
        if !manager.fileExists(atPath: folder.path) {
            try manager.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.completeUnlessOpen])
            var url = folder
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try url.setResourceValues(values)
        }
        guard try manager.contentsOfDirectory(atPath: folder.path).count < Self.limit else { return }
        let file = folder.appending(path: "\(notice.id).json")
        // A name of this write's own, so two extensions writing the same item never write one file.
        let writing = folder.appending(path: ".\(notice.id).\(UUID().uuidString)\(Self.writingSuffix)")
        try data.write(to: writing, options: [.withoutOverwriting, .completeFileProtectionUnlessOpen])
        if renamex_np(writing.path, file.path, UInt32(RENAME_EXCL)) != 0 {
            let failure = errno
            try? manager.removeItem(at: writing)
            if failure == EEXIST { return }
            throw POSIXError(POSIXErrorCode(rawValue: failure) ?? .EIO)
        }
    }

    /// The notices kept under `pairing`, the pairing of now, oldest first, for the app to merge into its store,
    /// unlocked. Remove the files only after the merge succeeds, so a failed store write can be retried. Notices
    /// of another pairing or of none are removed unshown (#1128), and so is what is not a notice's file (a link, a
    /// folder, a file too large, one that does not decode) and a write an extension left unfinished.
    @discardableResult
    func take(pairing: String, now: Date = Date(), merging: ([Entry]) throws -> Void = { _ in }) throws -> [Entry] {
        let manager = FileManager.default
        guard manager.fileExists(atPath: folder.path) else { return [] }
        var entries: [Entry] = []
        var files: [URL] = []
        for name in try manager.contentsOfDirectory(atPath: folder.path) {
            let file = folder.appending(path: name)
            if name.hasSuffix(Self.writingSuffix) {
                // One being written now is left; one left far longer than an extension runs is removed.
                let written = (try? manager.attributesOfItem(atPath: file.path))?[.modificationDate] as? Date
                if (written ?? .distantPast) < now.addingTimeInterval(-Self.writingFor) { try? manager.removeItem(at: file) }
                continue
            }
            guard name.hasSuffix(".json") else { continue }
            switch Self.read(file) {
            case .unreadable:
                // A file that could not be read (for example, if the phone locked) has not been taken.
                continue
            case .refused:
                try? manager.removeItem(at: file)
                continue
            case .read(let data):
                if let entry = try? JSONDecoder().decode(Entry.self, from: data), entry.pairing == pairing {
                    entries.append(entry)
                }
                files.append(file)
            }
        }
        entries.sort { ($0.at, $0.item) < ($1.at, $1.item) }
        try merging(entries)
        for file in files {
            do { try manager.removeItem(at: file) }
            catch CocoaError.fileNoSuchFile { continue } // The extension can forget a file as the pairing ends.
        }
        return entries
    }

    /// Removes the notices of every pairing but `pairing` (any, with none now), and those that name none: as pi² comes
    /// to the foreground (#1128), for one the extension kept as a pairing ended, after the end's `wipe`. What is not a
    /// notice's file goes too; a file that does not read is left (the phone may be locked), and `take` removes one that
    /// reads but does not decode.
    func forgetOthers(than pairing: String?) throws {
        let manager = FileManager.default
        guard manager.fileExists(atPath: folder.path) else { return }
        for name in try manager.contentsOfDirectory(atPath: folder.path) where name.hasSuffix(".json") {
            let file = folder.appending(path: name)
            switch Self.read(file) {
            case .unreadable:
                continue
            case .refused:
                try? manager.removeItem(at: file)
            case .read(let data):
                guard let entry = try? JSONDecoder().decode(Entry.self, from: data) else { continue }
                if pairing == nil || entry.pairing != pairing { try manager.removeItem(at: file) }
            }
        }
    }

    /// Removes one notice, by its item's id: the extension's own, kept as the pairing ended (`PushDelivery`).
    func forget(item: String) {
        guard (1...64).contains(item.count), PushBase64URL.decode(item) != nil else { return }
        try? FileManager.default.removeItem(at: folder.appending(path: "\(item).json"))
    }

    /// Removes everything kept: on unpairing and on a revocation (3.6).
    func wipe() throws {
        guard FileManager.default.fileExists(atPath: folder.path) else { return }
        try FileManager.default.removeItem(at: folder)
    }

    /// What reading a notice's file found.
    enum Read: Equatable {
        /// Its bytes: a plain file, at most `largestNotice` long.
        case read(Data)
        /// Not a notice's file: a link, a folder or anything but a plain file, or one too large. Removed unread.
        case refused
        /// Not readable now (the phone is locked, or it went): left for another time.
        case unreadable
    }

    /// Reads `file` without following a link, if it is a plain file of at most `largestNotice` bytes.
    static func read(_ file: URL) -> Read {
        var found = stat()
        guard lstat(file.path, &found) == 0 else { return .unreadable }
        guard found.st_mode & S_IFMT == S_IFREG, found.st_size <= off_t(largestNotice) else { return .refused }
        // No link followed, and no wait on anything that is not a file, should it have changed since.
        let descriptor = open(file.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else { return errno == ELOOP ? .refused : .unreadable }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var opened = stat()
        guard fstat(descriptor, &opened) == 0 else { return .unreadable }
        guard opened.st_mode & S_IFMT == S_IFREG, opened.st_size <= off_t(largestNotice) else { return .refused }
        let data: Data
        do { data = try handle.read(upToCount: largestNotice + 1) ?? Data() } catch { return .unreadable }
        return data.count <= largestNotice ? .read(data) : .refused
    }
}
