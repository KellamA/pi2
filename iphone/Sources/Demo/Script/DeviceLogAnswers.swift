import Foundation

/// This iPhone's own log, answered in the demo (#1363) as `devices.selfLog` answers it (devices.ts): `{ entries }`, newest
/// first, a page at a time by time (`before`), each entry in the shape the engine sends a device (`toldTheDevice`). The
/// demo keeps no log of what was done in it, so it answers with a few entries of a phone paired three days ago, dated
/// from now, of each kind the screen draws: done, refused in the words the phone was told, failed, a repeat counted, one
/// that widened and that the Mac told the person of, and the pairing and an attach, as the engine writes them.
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
        func entry(_ ago: Double, _ method: String, _ summary: String, path: String = "relay", presence: Bool = true,
                   outcome: String = "done", why: String? = nil, count: Int? = nil, widens: Bool = false) -> [String: Any] {
            var one: [String: Any] = ["at": now - ago * minute, "device": "dev_demo", "path": path, "method": method, "summary": summary,
                                      "presence": presence, "outcome": outcome]
            if let why { one["why"] = why }
            if let count {
                one["count"] = count
                one["lastAt"] = now - ago * minute + 20_000
            }
            if widens { one["widens"] = true }
            return one
        }
        return [
            entry(2, "attach", "Attached", path: "home"),
            entry(14, "inbox.decide", "Answered an approval: once"),
            entry(16, "submit", "Sent a message in “Plan the Friday walkthrough”"),
            entry(48, "github.merge", "Merged #4 (Demo site)", widens: true),
            entry(50, "agents.allowEverything", "Turned Allow everything on", outcome: "refused", why: "This can be done only on the Mac, in the pi² app.", count: 2),
            entry(52, "files.preview", "Showed the file “docs/walkthrough.md” in “Write the walkthrough”"),
            entry(65, "submit", "Sent a message", path: "mailbox", outcome: "refused", why: "Unknown conversation."),
            entry(70, "settings.setAgentDefault", "Set the default model for new agents to demo/demo-1"),
            entry(24 * 60, "resume", "Resumed", path: "direct"),
            entry(24 * 60 + 5, "work.act", "close work #3 (Demo project)", outcome: "failed", why: "That piece of work is closed already."),
            entry(3 * 24 * 60, "pair", "Paired", path: "home", presence: false),
        ]
    }
}
