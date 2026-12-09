import Foundation
import PiModels

func checkDeviceLog() {
    let fixture = URL(fileURLWithPath: "Sources/pi2-client-check/Fixture")
    let golden = fixture.appendingPathComponent("device-log.txt")
    do {
        let data = try Data(contentsOf: fixture.appendingPathComponent("device-log.json"))
        let rows = try JSONDecoder().decode([DeviceLogEntry].self, from: data)
        guard let refusal = rows.first(where: { $0.outcome == "refused" }), refusal.count == 2, refusal.lastAt == 3200 else {
            fail("devices log: the refusal lost its repeat metadata")
        }
        let lines = rows.map { row in
            let outcome = DeviceLogWords.outcome(row.outcome, why: row.why)
            let words: String
            switch outcome {
            case .done: words = row.why ?? "done"
            case .refused: words = "refused" + (row.why.map { ": \($0)" } ?? "")
            case .failed: words = "failed" + (row.why.map { ": \($0)" } ?? "")
            case .waiting(let fixed), .notKnown(let fixed): words = fixed
            }
            // Array debug spelling keeps embedded newlines escaped in the golden without changing the label values.
            let original = row.originalWording.map { String(reflecting: $0) } ?? "(not offered)"
            return "\(Int(row.at)): \(row.actionLine) | labels: \(row.labelLines) | original: \(original) | \(outcome.isNeutral ? "neutral" : "red"): \(words)"
        }
        let output = lines.joined(separator: "\n") + "\n"
        if CommandLine.arguments.contains("--write") {
            try output.write(to: golden, atomically: true, encoding: .utf8)
        } else if try String(contentsOf: golden, encoding: .utf8) != output {
            fail("devices log: rows differ from \(golden.lastPathComponent); got:\n\(output)")
        }
        print("pi2-client-check: device log rows separate actions, labels, original wording and outcomes")
    } catch {
        fail("devices log: \(error)")
    }
}
