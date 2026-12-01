#if DEBUG
import SwiftUI

/// Where each Keychain item is, against where docs/iphone.md 3.2 puts it (#1086): what a debug build shows in Settings,
/// so the owner can see on a signed phone that the device key, the presence key, the channel key, the cache key and the
/// Face ID marks are in the app's own group and only the record key, the Mac's record and the notice records (counted,
/// never named, #1084) in the one the notification extension reads. An unsigned simulator build has no Keychain groups to show; it says so. Reads attributes only, never
/// a key, and is not compiled into a release build.
enum KeychainGroupCheck {
    enum Verdict: Equatable {
        /// In the group 3.2 puts it in.
        case right
        /// In another group: `expected` is the one it belongs in.
        case wrong(expected: String)
        /// The store reports no group: the simulator's file, which has none.
        case noGroup
        /// Not one of pi²'s items (left by something else the app can reach).
        case notOurs
    }

    struct Line: Equatable, Identifiable {
        let name: String
        let group: String?
        let verdict: Verdict
        var id: String { "\(name) \(group ?? "")" }
    }

    /// One line for each item, except the notice records the notification extension keeps (#1084), which are counted, a
    /// line for each group they are in, and never named: a record's account is its token, the proof that a notification
    /// was verified, and this section is one to read out or send back. A name with a token's shape is counted with them
    /// too, whatever store it came from.
    static func lines(_ placements: [KeyPlacement], groups: KeychainGroups?) -> [Line] {
        let isRecord = { (placement: KeyPlacement) in
            placement.name == KeyPlacement.noticeRecord || PushNoticeToken.isWellFormed(placement.name)
        }
        var records: [String?: Int] = [:]
        for placement in placements where isRecord(placement) { records[placement.group, default: 0] += 1 }
        let counted = records.sorted { ($0.key ?? "") < ($1.key ?? "") }.map { group, count in
            let name = count == 1 ? "1 notice record" : "\(count) notice records"
            guard let group else { return Line(name: name, group: nil, verdict: .noGroup) }
            guard let groups else { return Line(name: name, group: group, verdict: .wrong(expected: "none: this build writes no record")) }
            return Line(name: name, group: group, verdict: group == groups.shared ? .right : .wrong(expected: groups.shared))
        }
        return placements.filter { !isRecord($0) }.map { placement in
            guard let item = KeyItem(rawValue: placement.name) else {
                return Line(name: placement.name, group: placement.group, verdict: .notOurs)
            }
            guard let found = placement.group else { return Line(name: placement.name, group: nil, verdict: .noGroup) }
            guard let groups else {
                // A store with groups but a build that knows none of its own: nothing it wrote could be here.
                return Line(name: placement.name, group: found, verdict: .wrong(expected: "none: this build writes no key"))
            }
            let expected = SystemKeychain.group(of: item, in: groups)
            return Line(name: placement.name, group: found, verdict: found == expected ? .right : .wrong(expected: expected))
        } + counted
    }

    /// One sentence for the whole list, the one to send back.
    static func summary(_ lines: [Line], groups: KeychainGroups?) -> String {
        if lines.isEmpty {
            return groups == nil
                ? "No Keychain items, and this build knows no Keychain groups (an unsigned build): check on a signed phone."
                : "No Keychain items."
        }
        if lines.allSatisfy({ $0.verdict == .noGroup }) {
            return "\(lines.count) items, in a store with no Keychain groups (the simulator's file): check on a signed phone."
        }
        let wrong = lines.filter { if case .wrong = $0.verdict { true } else { false } }
        let others = lines.filter { $0.verdict == .notOurs }.count
        var words = wrong.isEmpty
            ? "Keychain groups: all \(lines.count - others) of pi²'s items are where 3.2 puts them."
            : "Keychain groups: WRONG for \(wrong.map(\.name).joined(separator: ", "))."
        if others > 0 { words += " \(others) other item(s) the app can reach." }
        return words
    }

    /// Which of the two groups a group is, in words.
    static func role(of group: String?, groups: KeychainGroups?) -> String {
        guard let group else { return "no group" }
        if group == groups?.own { return "the app's own" }
        if group == groups?.shared { return "shared with the notification extension" }
        return "another group"
    }
}

/// The debug build's section in Settings, while a Mac is paired: each item, its group, and whether that is the group 3.2
/// names.
struct KeychainGroupsDebugSection: View {
    @Environment(PhoneLink.self) private var link: PhoneLink?
    @State private var lines: [KeychainGroupCheck.Line]?
    @State private var failure: String?

    private var groups: KeychainGroups? { KeychainGroups.app }

    var body: some View {
        if let link, link.paired {
            Section {
                if let failure {
                    Text(failure).foregroundStyle(.red)
                } else if let lines {
                    ForEach(lines) { line in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(line.name).font(.body.monospaced())
                            Text("\(line.group ?? "no group") (\(KeychainGroupCheck.role(of: line.group, groups: groups)))")
                                .font(.footnote.monospaced())
                                .foregroundStyle(.secondary)
                            Text(Self.words(line.verdict))
                                .font(.footnote)
                                .foregroundStyle(line.verdict == .right ? Color.secondary : Color.red)
                        }
                        .textSelection(.enabled)
                    }
                } else {
                    Text("Reading…").foregroundStyle(.secondary)
                }
                Button("Read Again") { read(link) }
            } header: {
                Text("Keychain groups (debug build)")
            } footer: {
                Text(lines.map { KeychainGroupCheck.summary($0, groups: groups) } ?? "")
                    .textSelection(.enabled)
            }
            .task { read(link) }
        }
    }

    private func read(_ link: PhoneLink) {
        do {
            lines = KeychainGroupCheck.lines(try link.keyring.keys.itemPlacements(), groups: groups)
            failure = nil
        } catch {
            failure = error.localizedDescription
        }
    }

    private static func words(_ verdict: KeychainGroupCheck.Verdict) -> String {
        switch verdict {
        case .right: "Where 3.2 puts it."
        case .wrong(let expected): "WRONG: it belongs in \(expected)."
        case .noGroup: "No group: this store has none."
        case .notOurs: "Not one of pi²'s items."
        }
    }
}
#endif
