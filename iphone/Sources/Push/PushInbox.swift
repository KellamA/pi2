import Foundation

/// The service extension's own small file (docs/iphone.md 3.6, section 7): every notice it showed, kept for the app to
/// merge into its store when the phone is unlocked, since the extension runs while the phone may be locked and never
/// writes the store. One file for each notice, each made with `completeUnlessOpen`: a file of that class can be made
/// while the phone is locked but not opened again until it is unlocked, so the extension never appends to one. Out of
/// backups, as everything the phone keeps (3.6).
///
/// A notice appears whole or not at all (#1231): it is written under a name of its own ending `.writing`, which nothing
/// reads as a notice, then renamed to `<item>.json` in one step that never replaces a file, so the app's merge never
/// reads half of one. Nothing here follows a link: the folder itself is opened without following one, and a link (or a
/// file) in its place is removed, never what it names, so nothing is read, written or removed through it; every file
/// is then reached from the folder opened, the one being written too (#1254), so a folder swapped for a link after the
/// open is never written through. What reads the folder takes only plain files of at most `largestNotice`
/// bytes, and removes anything else under a notice's name (a link, a folder, a file too large) unread, and whatever
/// else the inbox does not know (`sweep`), so that nothing left there by a writer in the app group stays for good: a
/// folder however deep among it (#1254).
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
        /// When the Mac sent it, in milliseconds since 1970. The store dates one sent ahead of the phone's clock when it
        /// takes it (#1254).
        var at: Int64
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
    /// kept once. The file appears whole or not at all: written beside, then renamed without replacing, within the
    /// folder opened without following a link. A folder whose names cannot be listed keeps nothing, since its 200 cannot
    /// be counted (#1254). For the tests alone: `listing` lists the folder opened, `beforeWrite` runs between the open
    /// and the write, and `beforeRename` between the write and the rename.
    func keep(
        _ notice: PushNotice, pairing: String, listing: (Int32) throws -> [String] = PushInbox.names(in:),
        beforeWrite: () -> Void = {}, beforeRename: () -> Void = {}
    ) throws {
        // The id names the file, so it must be an item's id as RemoteKit writes it, and nothing that could name another.
        guard Self.isItem(notice.id) else { return }
        let data = try JSONEncoder().encode(Entry(notice, pairing: pairing))
        guard data.count <= Self.largestNotice else { throw POSIXError(.EFBIG) }
        var found = stat()
        if lstat(folder.path, &found) == 0, found.st_mode & S_IFMT != S_IFDIR {
            // Not a real folder (a link, a file): it goes, the link itself and never what it names, and one is made.
            guard unlink(folder.path) == 0 else { throw Self.failure(errno) }
        }
        if lstat(folder.path, &found) != 0 {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.completeUnlessOpen])
            var url = folder
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try url.setResourceValues(values)
        }
        guard let directory = openFolder() else { throw POSIXError(.ENOTDIR) }
        defer { close(directory) }
        guard try listing(directory).count < Self.limit else { return }
        // A name of this write's own, so two extensions writing the same item never write one file.
        let writing = ".\(notice.id).\(UUID().uuidString)\(Self.writingSuffix)"
        beforeWrite()
        try Self.write(data, as: writing, in: directory, protection: Self.keptClass)
        beforeRename()
        // Renamed within the folder opened above: should the path have been made to name another since, the file is
        // not there and nothing is renamed.
        if renameatx_np(directory, writing, directory, "\(notice.id).json", UInt32(RENAME_EXCL)) != 0 {
            let failure = errno
            unlinkat(directory, writing, 0)
            if failure == EEXIST { return }
            throw Self.failure(failure)
        }
    }

    /// The notices kept under `pairing`, the pairing of now, oldest first, for the app to merge into its store,
    /// unlocked. Remove the files only after the merge succeeds, so a failed store write can be retried. Notices
    /// of another pairing or of none are removed unshown (#1128), and so is what the inbox does not know (`sweep`).
    /// `unlocked`, which only the store's merge in a session Face ID opened says: a notice's file that cannot be opened
    /// then, for any reason but the data protection's, is removed; otherwise it is left for a later merge.
    @discardableResult
    func take(pairing: String, now: Date = Date(), unlocked: Bool = false, merging: ([Entry]) throws -> Void = { _ in }) throws -> [Entry] {
        guard let directory = openFolder() else { return [] }
        defer { close(directory) }
        var entries: [Entry] = []
        var files: [String] = []
        sweep(directory, now: now, unlocked: unlocked) { name, data in
            if let entry = try? JSONDecoder().decode(Entry.self, from: data), entry.pairing == pairing {
                entries.append(entry)
            }
            files.append(name)
        }
        entries.sort { ($0.at, $0.item) < ($1.at, $1.item) }
        try merging(entries)
        for name in files where unlinkat(directory, name, 0) != 0 {
            // The extension can forget a file as the pairing ends.
            if errno != ENOENT { throw Self.failure(errno) }
        }
        return entries
    }

    /// Removes the notices of every pairing but `pairing` (any, with none now), and those that name none: as pi² comes
    /// to the foreground (#1128), for one the extension kept as a pairing ended, after the end's `wipe`. What the inbox
    /// does not know goes too (`sweep`); a notice's file that does not read is left (the phone may be locked), and `take`
    /// removes one that reads but does not decode.
    func forgetOthers(than pairing: String?, now: Date = Date()) throws {
        guard let directory = openFolder() else { return }
        defer { close(directory) }
        var failure: Int32?
        sweep(directory, now: now, unlocked: false) { name, data in
            guard let entry = try? JSONDecoder().decode(Entry.self, from: data) else { return }
            if pairing == nil || entry.pairing != pairing, unlinkat(directory, name, 0) != 0, errno != ENOENT { failure = errno }
        }
        if let failure { throw Self.failure(failure) }
    }

    /// Removes one notice, by its item's id: the extension's own, kept as the pairing ended (`PushDelivery`).
    func forget(item: String) {
        guard Self.isItem(item), let directory = openFolder() else { return }
        defer { close(directory) }
        unlinkat(directory, "\(item).json", 0)
    }

    /// Removes everything kept: on unpairing and on a revocation (3.6). A link in the folder's place goes, not what it
    /// names.
    func wipe() throws {
        var found = stat()
        guard lstat(folder.path, &found) == 0 else { return }
        try FileManager.default.removeItem(at: folder)
    }

    // MARK: - Reading the folder without following a link

    /// What reading a notice's file found.
    enum Read: Equatable {
        /// Its bytes: a plain file, at most `largestNotice` long.
        case read(Data)
        /// Not a notice's file: a link, a folder or anything but a plain file, or one too large. Removed unread.
        case refused
        /// Not opened, with the error: the phone is locked (`EPERM`, the data protection's), it went, or it may not be.
        case unreadable(Int32)
    }

    /// What a name in the folder is.
    enum Name: Equatable {
        /// `<item>.json`: a notice.
        case notice
        /// `.<item>.<uuid>.writing`: a notice being written.
        case writing
        /// Anything else, which the inbox does not keep.
        case unknown
    }

    static func name(_ name: String) -> Name {
        if name.hasSuffix(".json"), isItem(String(name.dropLast(5))) { return .notice }
        if name.hasPrefix("."), name.hasSuffix(writingSuffix) {
            let parts = name.dropFirst().dropLast(writingSuffix.count).split(separator: ".", omittingEmptySubsequences: false)
            if parts.count == 2, isItem(String(parts[0])), UUID(uuidString: String(parts[1])) != nil { return .writing }
        }
        return .unknown
    }

    /// The protection class of a notice's file, as `fcntl` names it: B, `completeUnlessOpen`, which a file can be made
    /// in while the phone is locked and not opened again until it is unlocked. (`PROTECTION_CLASS_B` in XNU's
    /// `sys/content_protection.h`, which the SDK does not publish: A is `complete`, C `completeUntilFirstUserAuthentication`.)
    static let protectionClass: Int32 = 2

    /// The class `keep` gives a notice's file: `protectionClass` on a phone, and none on the simulator. The simulator's
    /// kernel is the Mac's, which holds a file of class B set this way closed (`EPERM`) once it is closed, and has no
    /// unlock to open it again, so a notice kept so there would never be read. There the file keeps the class it is made
    /// with (C), as it did when `Data.write` was asked for `completeUnlessOpen`, which the simulator's Foundation does
    /// not set.
    static let keptClass: Int32? = {
        #if targetEnvironment(simulator)
        nil
        #else
        protectionClass
        #endif
    }()

    /// Writes `data` as the new file `name` in the folder opened (#1254): made there with `openat`, never following a
    /// link and never replacing a file, so a folder swapped for a link since the open is not written through, and given
    /// the class `protection` before a byte is written, if it did not inherit it from the folder. A file not written
    /// whole is removed; nothing reads one under its writing name meanwhile.
    ///
    /// Not `openat_dprotected_np`, which would make the file in its class from the start (#1254, item 35): Swift cannot
    /// call it (a variadic C function, with no `va_list` form), so it would need C of the app's own, which the targets do
    /// not have; the simulator could not run it (`keptClass` is nil there); and on a phone the folder's class B is
    /// inherited, so the `fcntl` below never runs, and when it does no byte is written before the class is B.
    static func write(_ data: Data, as name: String, in directory: Int32, protection: Int32?) throws {
        let file = openat(directory, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard file >= 0 else { throw failure(errno) }
        var written = false
        defer {
            close(file)
            if !written { unlinkat(directory, name, 0) }
        }
        // Set only when it differs: the folder is made `completeUnlessOpen`, so its new files are of that class already,
        // and a class set on a file of another is refused rather than left as it is.
        if let protection, fcntl(file, F_GETPROTECTIONCLASS) != protection, fcntl(file, F_SETPROTECTIONCLASS, protection) != 0 {
            throw failure(errno)
        }
        try data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            guard let start = bytes.baseAddress else { return }
            var done = 0
            while done < bytes.count {
                let count = Darwin.write(file, start + done, bytes.count - done)
                if count < 0 {
                    if errno == EINTR { continue }
                    throw failure(errno)
                }
                done += count
            }
        }
        written = true
    }

    /// Whether `id` is an item's id as RemoteKit writes it, which may name a file.
    static func isItem(_ id: String) -> Bool {
        (1...64).contains(id.count) && PushBase64URL.decode(id) != nil
    }

    /// The folder, opened without following a link (#1231), or nil when there is none. What is there in its place
    /// that is not a real folder (a link, a file) is removed, the link itself and never what it names, and nothing is
    /// read through it.
    private func openFolder() -> Int32? {
        var found = stat()
        guard lstat(folder.path, &found) == 0 else { return nil }
        guard found.st_mode & S_IFMT == S_IFDIR else {
            unlink(folder.path)
            return nil
        }
        let directory = open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        return directory >= 0 ? directory : nil
    }

    /// Goes through the folder: hands each notice's file that reads to `notice`, and removes what the inbox does not
    /// know: a name that is neither a notice's nor a write's, a write older than `writingFor` or dated further ahead
    /// than that (a clock does not run back that far within one), anything under a notice's name that is not a plain
    /// file of at most `largestNotice` bytes, and, when `unlocked`, one that cannot be opened but for the data
    /// protection. So nothing a writer in the app group leaves stays for good and fills the 200.
    private func sweep(_ directory: Int32, now: Date, unlocked: Bool, notice: (String, Data) -> Void) {
        for name in (try? Self.names(in: directory)) ?? [] {
            switch Self.name(name) {
            case .unknown:
                Self.remove(name, in: directory)
            case .writing:
                var found = stat()
                guard fstatat(directory, name, &found, AT_SYMLINK_NOFOLLOW) == 0 else { continue }
                let written = Date(timeIntervalSince1970: TimeInterval(found.st_mtimespec.tv_sec) + TimeInterval(found.st_mtimespec.tv_nsec) / 1e9)
                if found.st_mode & S_IFMT != S_IFREG || abs(written.timeIntervalSince(now)) > Self.writingFor {
                    Self.remove(name, in: directory)
                }
            case .notice:
                switch Self.read(name, in: directory) {
                case .read(let data):
                    notice(name, data)
                case .refused:
                    Self.remove(name, in: directory)
                case .unreadable(let failure):
                    if unlocked, failure != EPERM, failure != ENOENT { Self.remove(name, in: directory) }
                }
            }
        }
    }

    /// Reads `name` in the folder without following a link, if it is a plain file of at most `largestNotice` bytes.
    static func read(_ name: String, in directory: Int32) -> Read {
        var found = stat()
        guard fstatat(directory, name, &found, AT_SYMLINK_NOFOLLOW) == 0 else { return .unreadable(errno) }
        guard found.st_mode & S_IFMT == S_IFREG, found.st_size <= off_t(largestNotice) else { return .refused }
        // No link followed, and no wait on anything that is not a file, should it have changed since.
        let descriptor = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else { return errno == ELOOP ? .refused : .unreadable(errno) }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var opened = stat()
        guard fstat(descriptor, &opened) == 0 else { return .unreadable(errno) }
        guard opened.st_mode & S_IFMT == S_IFREG, opened.st_size <= off_t(largestNotice) else { return .refused }
        let data: Data
        do { data = try handle.read(upToCount: largestNotice + 1) ?? Data() } catch { return .unreadable(EIO) }
        return data.count <= largestNotice ? .read(data) : .refused
    }

    /// The names in the folder, `.` and `..` left out. Throws when the folder cannot be listed, which is not an empty
    /// folder (#1254).
    static func names(in directory: Int32) throws -> [String] {
        let copy = dup(directory)
        guard copy >= 0 else { throw failure(errno) }
        guard let listing = fdopendir(copy) else {
            let failed = errno
            close(copy)
            throw failure(failed)
        }
        defer { closedir(listing) }
        // A copy shares where the listing is: start at the beginning.
        rewinddir(listing)
        var names: [String] = []
        while true {
            // `readdir` answers nil at the end and on a failure alike, which only `errno` tells apart.
            errno = 0
            guard let entry = readdir(listing) else {
                if errno != 0 { throw failure(errno) }
                return names
            }
            let length = Int(entry.pointee.d_namlen)
            let name = withUnsafeBytes(of: entry.pointee.d_name) { String(decoding: $0.prefix(length), as: UTF8.self) }
            if name != "." && name != ".." { names.append(name) }
        }
    }

    /// How deep `remove` goes into a folder before it moves what lies deeper up to the inbox's own level, to be removed
    /// from there in turn: each level holds a descriptor open while it is gone through.
    static let deepest = 16
    /// The most folders `remove` moves up and goes through again in one call; what is left is removed at the next.
    static let movedUpAtMost = 1_000

    /// Removes `name` from the folder without following a link: a folder with what it holds, however deep (#1254),
    /// anything else itself.
    private static func remove(_ name: String, in directory: Int32) {
        var left = [name]
        var rounds = 0
        while rounds <= movedUpAtMost, let next = left.popLast() {
            rounds += 1
            remove(next, in: directory, top: directory, depth: 0, movedUp: &left)
        }
    }

    /// Removes `name` from `directory`, which is `depth` levels below `top`, the inbox's folder. A folder `deepest`
    /// levels down is not gone into: it is moved up into `top` under a name the inbox does not know, and named in
    /// `movedUp` for the caller to remove from there.
    private static func remove(_ name: String, in directory: Int32, top: Int32, depth: Int, movedUp: inout [String]) {
        var found = stat()
        guard fstatat(directory, name, &found, AT_SYMLINK_NOFOLLOW) == 0 else { return }
        guard found.st_mode & S_IFMT == S_IFDIR else {
            unlinkat(directory, name, 0)
            return
        }
        // Its own permissions let it be listed, emptied and moved.
        fchmodat(directory, name, 0o700, AT_SYMLINK_NOFOLLOW)
        guard depth < deepest else {
            let up = ".deeper-\(UUID().uuidString)"
            if renameatx_np(directory, name, top, up, UInt32(RENAME_EXCL)) == 0 { movedUp.append(up) }
            return
        }
        let inner = openat(directory, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard inner >= 0 else { return }
        for child in (try? names(in: inner)) ?? [] { remove(child, in: inner, top: top, depth: depth + 1, movedUp: &movedUp) }
        close(inner)
        unlinkat(directory, name, AT_REMOVEDIR)
    }

    private static func failure(_ code: Int32) -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
    }
}
