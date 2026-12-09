import Foundation

/// This iPhone's own log, answered in the demo (#1363) as `devices.selfLog` answers it (devices.ts): `{ entries }`, newest
/// first, a page at a time by time (`before`), each entry in the shape the engine sends a device (`toldTheDevice`). The
/// demo keeps no log of what was done in it, so it answers with a few entries of a phone paired three days ago, dated
/// from now, of each kind the screen draws: done, refused in the words the phone was told, failed, a repeat counted, one
/// that widened, a recovered request with no saved outcome, and the pairing. New rows send the action and its marked
/// labels; the legacy pairing has no format marker. The projected summary is still the method for requests and fixed
/// words for lifecycle rows.
extension DemoScript {
    static let phoneLog: [String: DemoAnswer] = [
        "devices.selfLog": { request, world in
            for key in request.params.keys where key != "before" {
                throw DemoRefusal("This can be done only on the Mac, in the pi² app.")
            }
            let before = request.params["before"]
            if let before, !(before is NSNumber) || DemoSettings.isBool(before) { throw DemoRefusal("before must be a time") }
            let limit = (before as? NSNumber)?.doubleValue ?? .infinity
            return ["entries": DemoPhoneLog.entries(now: world.now).filter { ($0["at"] as? Double ?? 0) < limit }]
        },
    ]
}

/// The demo phone's log: what `devices.selfLog` would send a phone that did these things.
enum DemoPhoneLog {
    /// One page: the engine's are 200, and the demo has fewer, so an older page is empty.
    static func entries(now: Double) -> [[String: Any]] {
        let minute = 60_000.0
        func entry(_ ago: Double, _ method: String, summary: String? = nil, action: String? = nil, labels: [(String, String)] = [],
                   path: String = "relay", presence: Bool = true, outcome: String = "done", why: String? = nil,
                   count: Int? = nil, widens: Bool = false) -> [String: Any] {
            var one: [String: Any] = ["at": now - ago * minute, "device": "dev_demo", "path": path, "method": method,
                                      "summary": summary ?? method, "presence": presence, "outcome": outcome]
            if let action {
                one["logFormat"] = 1
                one["action"] = action
                if !labels.isEmpty { one["labels"] = labels.map { ["kind": $0.0, "value": $0.1] } }
            }
            if let why { one["why"] = why }
            if let count {
                one["count"] = count
                one["lastAt"] = now - ago * minute + 20_000
            }
            if widens { one["widens"] = true }
            return one
        }
        return [
            entry(2, "submit", action: "Asked the side chat in project p-6f0c1a", labels: [("projectName", "Harbor")]),
            entry(16, "conversation.export", action: "Exported conversation #42", labels: [("conversationTitle", "Weekly notes")]),
            entry(30, "agents.save", action: "Changed an agent's settings", outcome: "unknown",
                  why: "Not known: the Mac stopped.", widens: true),
            entry(50, "submit", action: "Sent a message", path: "mailbox", outcome: "refused", why: "Unknown conversation.", count: 2),
            entry(52, "agents.save", action: "Changed an agent's settings",
                  labels: [("foldersAdded", "Handbooks"), ("foldersRemoved", "Old drafts")], widens: true),
            entry(70, "github.merge", action: "Merged a pull request", outcome: "failed", why: "This pull request is closed. It cannot be merged."),
            entry(3 * 24 * 60, "pair", summary: "Paired", path: "home", presence: false),
        ]
    }
}
