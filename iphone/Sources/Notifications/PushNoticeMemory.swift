import Foundation

/// Records of notices kept in memory (`PushNoticeRecords`): the demo's, for the local notifications it schedules
/// itself, so that its buttons answer through the same check as a real push's (#1084), and the tests'. Bounded as the
/// Keychain's are; gone when the app ends, which leaves the demo's notifications with nothing to answer.
final class PushNoticeMemory: PushNoticeRecords, @unchecked Sendable {
    private let lock = NSLock()
    private var records: [String: PushNoticeRecord] = [:]

    init() {}

    func keep(_ record: PushNoticeRecord, as token: String) throws {
        guard PushNoticeToken.isWellFormed(token) else { return }
        lock.withLock {
            records = records.filter { record.kept.timeIntervalSince($0.value.kept) <= PushNoticeCheck.keptFor }
            for oldest in records.sorted(by: { $0.value.kept < $1.value.kept }) where records.count >= PushNoticeCheck.most {
                records[oldest.key] = nil
            }
            records[token] = record
        }
    }

    func read(_ token: String) throws -> PushNoticeRecord? {
        lock.withLock { records[token] }
    }

    func forget(_ token: String) {
        lock.withLock { records[token] = nil }
    }

    func forget(needs: Set<String>) {
        lock.withLock { records = records.filter { $0.value.need.map { !needs.contains($0) } ?? true } }
    }

    func wipe() {
        lock.withLock { records = [:] }
    }

    /// How many are kept, for the tests.
    var count: Int { lock.withLock { records.count } }
}

/// Seen as text or in a debugger, the records are a count: their keys are tokens, never shown (#1084).
extension PushNoticeMemory: CustomStringConvertible, CustomReflectable {
    var description: String { "PushNoticeMemory(\(count) records)" }
    var customMirror: Mirror { Mirror(self, children: ["count": count]) }
}
