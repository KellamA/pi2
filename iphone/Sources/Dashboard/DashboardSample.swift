#if DEBUG
import Foundation
import PiModels

/// Picture-only fixtures for the two notice types and plan windows absent from the demo recording.
/// This never changes the session's state or sends a request.
enum DashboardSample {
    static let act = ProcessInfo.processInfo.environment["PI2_DASHBOARD_ACT"]
    static let scroll = ProcessInfo.processInfo.environment["PI2_DASHBOARD_SCROLL"]
    static let enabled = ProcessInfo.processInfo.environment["PI2_DASHBOARD_SAMPLE"] == "1"
    private static let now = Date.now.timeIntervalSince1970 * 1000

    static let limits: PlanLimits? = {
        guard enabled else { return nil }
        let json = """
            {"providers":[{"id":"sample","name":"Example","plan":"Pro","reports":"usage","windows":[
              {"id":"5h","label":"5-hour window","usedPercent":100,"resetsAt":\(now + 4_500_000)},
              {"id":"week","label":"This week","usedPercent":64,"resetsAt":\(now + 259_200_000)}]}],
             "notices":[{"id":"sample-limit","provider":"sample","name":"Example","plan":"Pro","label":"5-hour window",
              "usedPercent":100,"stage":"reached","at":\(now),"waiting":1,"until":\(now + 4_500_000),"told":true,
              "runs":[{"conversationId":17,"rootConversationId":17,"title":"Check the walkthrough","agentName":"Atlas","subChat":false}]}]}
            """
        return PlanLimits(try? JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)))
    }()

    static let recovery: RecoveryReport? = {
        guard enabled else { return nil }
        let json = """
            {"at":\(now - 480_000),"conversations":[{"id":9,"title":"Review the walkthrough"}],
             "background":[{"id":"bg-1","conversationId":17,"rootConversationId":17,"title":"Check the walkthrough",
              "command":"make preview","outcome":"stopped"}]}
            """
        return try? JSONDecoder().decode(RecoveryReport.self, from: Data(json.utf8))
    }()
}
#endif
