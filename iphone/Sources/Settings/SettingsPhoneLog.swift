import EngineKit
import Foundation
import PiModels
import SwiftUI

/// One entry of this iPhone's log as the Mac keeps it (docs/iphone.md 4.4, `DeviceLogEntry`), as `devices.selfLog` sends
/// it (#1363): what the iPhone sent or did, how it came, and how it ended, with the words the iPhone was answered.
struct PhoneLogEntry: Decodable, Equatable, Identifiable {
    let at: Double
    let path: String
    let method: String
    let summary: String
    /// The session or item was opened under Face ID.
    let presence: Bool
    /// `done`, `refused` or `failed`.
    let outcome: String
    let why: String?
    /// Refusals of the same request for the same reason within a minute, made one entry: how many, and the last's time.
    let count: Int?
    let lastAt: Double?
    /// A request that widened what agents may do, of which the Mac told the person.
    let widens: Bool?

    var id: String { "\(at)-\(method)-\(path)-\(outcome)-\(summary)" }
}

/// What the log screen says, in the words of the Mac's What It Did… (`DeviceLogSheet` in app/Sources/pi2), for the
/// iPhone's width.
enum PhoneLogWords {
    /// How an entry ended, with the words the iPhone was answered where it was refused or failed.
    static func outcome(_ entry: PhoneLogEntry) -> String {
        let why = entry.why?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        switch entry.outcome {
        case "refused": return "Refused" + (why.map { ": \($0)" } ?? "")
        case "failed": return "Failed" + (why.map { ": \($0)" } ?? "")
        default: return why ?? "Done"
        }
    }

    /// How it came to the Mac.
    static func path(_ path: String) -> String? {
        switch path {
        case "relay": "through pi²’s relay"
        case "home": "at home"
        case "direct": "direct"
        case "mailbox": "from the relay’s mailbox"
        default: nil
        }
    }

    /// The entry's summary, with how many times a refusal came within its minute and when the last did.
    static func what(_ entry: PhoneLogEntry, now: Date = Date()) -> String {
        let words = label(entry)
        guard let count = entry.count, count > 1 else { return words }
        return "\(words) · \(count) times, the last at \(when(entry.lastAt ?? entry.at, now: now))"
    }

    /// An entry in words. The Mac sends a request by its method's name, never the summary it stored, which an entry written
    /// before #1313 could have an open side chat's title in; what the engine did of its own comes in words ("Paired").
    static func label(_ entry: PhoneLogEntry) -> String {
        guard entry.summary == entry.method else { return entry.summary }
        return requests[entry.method] ?? entry.method
    }

    /// The requests a phone sends, in the words of the Mac's own log, with nothing of what they named.
    static let requests: [String: String] = [
        "submit": "Sent a message",
        "continue": "Continued",
        "abort": "Stopped a conversation",
        "withdraw": "Took back a message",
        "conversation.create": "Started a conversation",
        "conversation.export": "Exported a conversation",
        "conversation.rename": "Renamed a conversation",
        "conversation.pin": "Pinned a conversation",
        "conversation.archive": "Archived a conversation",
        "conversation.unarchive": "Restored a conversation",
        "conversation.delete": "Deleted a conversation",
        "conversation.configure": "Changed a conversation’s settings",
        "conversation.compact": "Summarised a conversation",
        "conversation.reset": "Started a conversation afresh",
        "conversation.fork": "Forked a conversation",
        "conversation.retry": "Tried an answer again",
        "conversation.edit": "Edited a message",
        "inbox.decide": "Answered an approval",
        "inbox.answer": "Answered a question",
        "needs.answer": "Answered under Needs you",
        "agents.save": "Changed an agent’s settings",
        "agents.allowEverything": "Changed Allow everything",
        "github.merge": "Merged a pull request",
        "github.sendBack": "Sent back a pull request",
        "work.create": "Filed work",
        "work.act": "Acted on work",
        "files.preview": "Showed a file",
        "projects.create": "Made a project",
        "projects.set": "Changed a project’s settings",
        "schedules.save": "Saved a schedule",
        "pushes.set": "Changed its notifications",
        "pushes.follow": "Changed a Live Activity",
        "settings.setAgentDefault": "Chose the default model for new agents",
        "devices.forgetSelf": "Unpaired itself",
        "unknown": "A request your Mac does not know",
    ]

    /// The line under it: when, how it came, and whether Face ID opened it, and that the Mac told you if it widened.
    static func detail(_ entry: PhoneLogEntry, now: Date = Date()) -> String {
        var parts = [when(entry.at, now: now)]
        if let path = path(entry.path) { parts.append(path) }
        if entry.presence { parts.append("under Face ID") }
        if entry.widens == true { parts.append("your Mac told you") }
        return parts.joined(separator: " · ")
    }

    /// A time as the Mac's log shows it: the time alone today, else the day too.
    static func when(_ at: Double, now: Date = Date()) -> String {
        let date = Date(timeIntervalSince1970: at / 1000)
        return Calendar.current.isDate(date, inSameDayAs: now)
            ? date.formatted(date: .omitted, time: .shortened)
            : date.formatted(.dateTime.day().month(.abbreviated).hour().minute())
    }

    static let footer = "What this iPhone sent your Mac and how each ended, as your Mac keeps it for 90 days and shows it in pi² › Settings › Devices › What It Did…. Only this iPhone’s own, never another device’s; reading it here adds nothing to it."
    static let empty = "Nothing yet."
    static let nothingOlder = "Nothing older."
    static let reading = "Reading it from your Mac…"
    /// While the app reaches for the Mac, as the pull request page waits for its diff.
    static let waiting = "Waiting for your Mac…"
    /// Out of reach, or a read the Mac never answered: in the words the pull request page says it, not the client's own
    /// ("The engine is not running yet."), which a person cannot act on.
    static let unreachable = "Your Mac can't be reached: this iPhone’s log shows once it is."
    static let tryAgain = "Try again"

    /// What the screen says of a read the Mac refused, with its words, as the pull request page says a diff refused.
    static func refused(_ words: String) -> String {
        "Your Mac did not send this iPhone’s log: \(words.trimmingCharacters(in: .whitespacesAndNewlines))"
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}

/// What the log screen shows, one of these at a time: never a refusal and "Reading…" together.
enum PhoneLogState: Equatable {
    /// Out of reach, before anything was read.
    case unreachable
    /// The app reaches for the Mac, or the session is not answering yet.
    case waiting
    /// The first page is being read.
    case reading
    /// The first page was not read, in these words, with Try again.
    case failed(String)
    /// Read, and there is nothing.
    case empty
    /// Read: the entries, with what a later read said above them if it failed.
    case entries
}

/// This iPhone's own log, a page at a time as the Mac's is (`devices.selfLog { before? }`, #1363): the first page, then
/// each older page under the last, until one comes back empty. The Mac pages by time and leaves out its own acts on the
/// iPhone, so a page can hold fewer than the Mac's 200 with more before it: only an empty page says there is nothing older.
@MainActor @Observable
final class PhoneLogBook {
    private(set) var entries: [PhoneLogEntry] = []
    /// The first page has come.
    private(set) var loaded = false
    private(set) var loading = false
    /// An older page may be there.
    private(set) var more = false
    /// What the screen says of the last read when it failed; nil from the moment another read starts.
    private(set) var problem: String?
    /// The read that failed was of an older page, so Try again reads that page again.
    private(set) var failedOlder = false

    /// The newest page, in place of what was read; or, `older`, the page before the oldest entry read. A read under way
    /// clears what the last one said; one the Mac never answered (out of reach, or the session not yet up) is said as
    /// the pull request page says it.
    func load(_ engine: EngineSession<MessageField>, older: Bool = false) async {
        guard !loading else { return }
        loading = true
        problem = nil
        defer { loading = false }
        var params: [String: Any] = [:]
        if older, let last = entries.last { params["before"] = last.at }
        do {
            let page = try Self.page(try await engine.call("devices.selfLog", params))
            entries = older ? entries + page : page
            more = !page.isEmpty
            loaded = true
        } catch let error as EngineError where error.unanswered {
            problem = PhoneLogWords.unreachable
            failedOlder = older
        } catch {
            problem = PhoneLogWords.refused(error.localizedDescription)
            failedOlder = older
        }
    }

    /// What the screen shows now. `ready`: the session answers (on the channel, or the demo, and its client connected);
    /// `outOfReach`: the connection bar says the Mac cannot be reached.
    func state(ready: Bool, outOfReach: Bool) -> PhoneLogState {
        if loaded { return entries.isEmpty ? .empty : .entries }
        if loading { return .reading }
        if let problem { return .failed(problem) }
        if ready { return .reading }
        return outOfReach ? .unreachable : .waiting
    }

    /// The entries of an answer, newest first as the Mac sends them.
    static func page(_ answer: JSONValue) throws -> [PhoneLogEntry] {
        let data = try JSONEncoder().encode(answer["entries"] ?? .array([]))
        return try JSONDecoder().decode([PhoneLogEntry].self, from: data)
    }
}

/// Settings › This iPhone › What It Did…: this iPhone's log as the Mac keeps it, newest first, with Show Older at its
/// foot, in the words of the Mac's own (#1363). Read once the session answers, and again when it comes back; a read
/// that fails says why with Try again, as the pull request page does for its diff. Nothing here changes anything.
struct SettingsPhoneLog: View {
    @Environment(AppSession.self) private var session
    @State private var book = PhoneLogBook()

    /// The session answers: on the channel or the demo, and its client connected, not only the connection bar's word.
    /// Read before that, the client refuses at once, so the screen waits for it.
    private var ready: Bool {
        switch session.connection {
        case .connected, .demo: session.engine.status == .connected
        case .notPaired, .connecting, .outOfReach: false
        }
    }

    private var outOfReach: Bool {
        if case .outOfReach = session.connection { true } else { false }
    }

    var body: some View {
        List {
            switch book.state(ready: ready, outOfReach: outOfReach) {
            case .unreachable:
                Section { Text(PhoneLogWords.unreachable).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
            case .waiting:
                Section { progress(PhoneLogWords.waiting) }
            case .reading:
                Section { progress(PhoneLogWords.reading) }
            case .failed(let words):
                Section { failed(words) }
            case .empty:
                if let problem = book.problem { Section { failed(problem) } }
                Section { Text(PhoneLogWords.empty).foregroundStyle(.secondary) }
            case .entries:
                if let problem = book.problem { Section { failed(problem) } }
                Section {
                    // By place: entries of one millisecond can read alike (a method's name, masked words), and pages only add below.
                    ForEach(Array(book.entries.enumerated()), id: \.offset) { _, entry in
                        SettingsPhoneLogRow(entry: entry)
                    }
                    if book.more {
                        Button(book.loading ? "Reading…" : "Show Older") {
                            Task { await book.load(session.engine, older: true) }
                        }
                        .disabled(book.loading || !ready)
                    } else {
                        Text(PhoneLogWords.nothingOlder).font(.footnote).foregroundStyle(.secondary)
                    }
                } footer: {
                    Text(PhoneLogWords.footer)
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("What It Did")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { if ready { await book.load(session.engine) } }
        // Read once the session answers, and again if it comes back while the screen shows.
        .task(id: ready) { if ready { await book.load(session.engine) } }
    }

    private func progress(_ words: String) -> some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(words).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    /// A read that failed, as the pull request page says its diff was not sent: the words, and Try again.
    private func failed(_ words: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label {
                Text(words).fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            }
            Button(PhoneLogWords.tryAgain) {
                Task { await book.load(session.engine, older: book.loaded && book.failedOlder) }
            }
            .buttonStyle(.bordered)
            .disabled(book.loading || !ready)
        }
        .padding(.vertical, 4)
    }
}

/// One entry: what it was, when and how, and how it ended, red where it was refused or failed.
private struct SettingsPhoneLogRow: View {
    let entry: PhoneLogEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(PhoneLogWords.what(entry))
            Text(PhoneLogWords.detail(entry))
                .font(.footnote)
                .foregroundStyle(.secondary)
                .monospacedDigit()
            Text(PhoneLogWords.outcome(entry))
                .font(.footnote)
                .foregroundStyle(entry.outcome == "done" ? Color.secondary : Color.red)
        }
        .accessibilityElement(children: .combine)
    }
}
