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
        guard let count = entry.count, count > 1 else { return entry.summary }
        return "\(entry.summary) · \(count) times, the last at \(when(entry.lastAt ?? entry.at, now: now))"
    }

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
    static let waiting = "Your Mac keeps this log. It is read once your Mac can be reached."
    static let nothingOlder = "Nothing older."
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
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
    /// The Mac's words when it did not answer.
    private(set) var problem: String?

    /// The newest page, in place of what was read; or, `older`, the page before the oldest entry read.
    func load(_ engine: EngineSession<MessageField>, older: Bool = false) async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        var params: [String: Any] = [:]
        if older, let last = entries.last { params["before"] = last.at }
        do {
            let page = try Self.page(try await engine.call("devices.selfLog", params))
            entries = older ? entries + page : page
            more = !page.isEmpty
            problem = nil
            loaded = true
        } catch {
            problem = error.localizedDescription
        }
    }

    /// The entries of an answer, newest first as the Mac sends them.
    static func page(_ answer: JSONValue) throws -> [PhoneLogEntry] {
        let data = try JSONEncoder().encode(answer["entries"] ?? .array([]))
        return try JSONDecoder().decode([PhoneLogEntry].self, from: data)
    }
}

/// Settings › This iPhone › What It Did…: this iPhone's log as the Mac keeps it, newest first, with Show Older at its
/// foot, in the words of the Mac's own (#1363). Read only while the Mac is reached; nothing here changes anything.
struct SettingsPhoneLog: View {
    @Environment(AppSession.self) private var session
    @State private var book = PhoneLogBook()

    private var reached: Bool {
        switch session.connection {
        case .connected, .demo: true
        case .notPaired, .connecting, .outOfReach: false
        }
    }

    var body: some View {
        List {
            if let problem = book.problem {
                Section { SettingsProblem(text: problem) }
            }
            if !book.loaded {
                Section {
                    if reached {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("Reading it from your Mac…").foregroundStyle(.secondary)
                        }
                    } else {
                        Text(PhoneLogWords.waiting).foregroundStyle(.secondary)
                    }
                }
            } else if book.entries.isEmpty {
                Section { Text(PhoneLogWords.empty).foregroundStyle(.secondary) }
            } else {
                Section {
                    ForEach(book.entries) { entry in
                        SettingsPhoneLogRow(entry: entry)
                    }
                    if book.more {
                        Button(book.loading ? "Reading…" : "Show Older") {
                            Task { await book.load(session.engine, older: true) }
                        }
                        .disabled(book.loading || !reached)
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
        .refreshable { if reached { await book.load(session.engine) } }
        // Read when the Mac is reached, and again if it comes back while the screen shows.
        .task(id: reached) { if reached { await book.load(session.engine) } }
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
