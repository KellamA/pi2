import EngineKit
import Foundation
import PiModels

@MainActor
func checkStartFresh() async {
    let session = EngineSession<NoDraft>()
    let transport = Loopback()
    session.connect(transport)

    func project(conversation: String, orchestrator: String) -> ProjectRow {
        try! JSONDecoder().decode(ProjectRow.self, from: Data(#"{"id":"p-1","name":"Demo","conversation":\#(conversation),"orchestratorId":"\#(orchestrator)"}"#.utf8))
    }
    let shown = project(conversation: "9", orchestrator: "forge")
    guard let confirmed = StartFreshConfirmation(project: shown) else { fail("Start Fresh: no confirmation for the current conversation") }
    if StartFreshConfirmation(project: project(conversation: "null", orchestrator: "forge")) != nil {
        fail("Start Fresh: asked for confirmation with no conversation")
    }
    transport.play(#"{"event":"projects","projects":[{"id":"p-1","name":"Demo","conversation":12,"orchestratorId":"scout"}]}"#)
    let updated = await beforeDeadline { session.projects.first?.conversation == 12 }
    if !updated { fail("Start Fresh: the newer project state was not read") }

    func sentStartFresh() -> [String: Any]? {
        transport.sent.lazy.compactMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            .first { $0["method"] as? String == "projects.startFresh" }
    }
    session.perform("projects.startFresh", confirmed.parameters)
    let sent = await beforeDeadline { sentStartFresh() != nil }
    guard sent, let line = sentStartFresh(), let id = line["id"] as? Int,
          let params = line["params"] as? [String: Any], params.count == 3,
          params["id"] as? String == "p-1", params["conversation"] as? Int == 9,
          params["orchestratorId"] as? String == "forge"
    else { fail("Start Fresh: the request did not name the conversation and orchestrator shown in the confirmation") }

    let refusal = "This project's orchestrator has changed. Look at the project again before starting afresh."
    transport.play(#"{"id":\#(id),"error":"\#(refusal)"}"#)
    let refused = await beforeDeadline { session.lastError != nil }
    if !refused || session.lastError != refusal { fail("Start Fresh: the engine's refusal did not reach the window") }
    print("pi2-client-check: Start Fresh names the confirmed pair and shows the engine's refusal")
}

@MainActor
private func beforeDeadline(_ ready: () -> Bool) async -> Bool {
    let deadline = ContinuousClock.now + .seconds(30)
    while !ready() {
        if ContinuousClock.now >= deadline { return false }
        try? await Task.sleep(for: .milliseconds(20))
    }
    return true
}
