import EngineKit
import Foundation
import PiModels

// An answer is matched to its call by request id alone, so a call must never outlive the transport it went on (#1254).
// The phone replaces its transport while one runs (from its cache to the live channel): a call the first carried was left
// waiting, and the second's answer under that id, which it was never sent, was taken as the call's answer; or, from a
// second that stayed quiet, nothing ended it until that one closed. A call is made on one transport, the session is
// connected to another, and the call must have failed already, as unanswered, before the second says anything; the
// second's answer under the same id then settles nothing, and a call on the second gets the second's answer.

@MainActor
func checkReplacedTransport() async {
    let session = EngineSession<NoDraft>()
    let first = Loopback()
    session.connect(first)
    var outcome: Result<JSONValue, any Error>?
    let call = Task { @MainActor in
        do { outcome = .success(try await session.call("needs.answer", ["id": "n1"])) } catch { outcome = .failure(error) }
    }
    for _ in 0..<100 where sentID(of: "needs.answer", on: first) == nil { await Task.yield() }
    guard let id = sentID(of: "needs.answer", on: first) else { fail("replaced transport: the call was not sent") }

    let second = Loopback()
    session.connect(second)
    // Let the failed call's task run; the second has said nothing yet.
    for _ in 0..<100 where outcome == nil { await Task.yield() }
    guard case .failure(let error)? = outcome else {
        fail("replaced transport: a call the first transport carried was still waiting once the session was on the second")
    }
    guard let engineError = error as? EngineError, engineError.unanswered else {
        fail("replaced transport: the call failed, but not as unanswered (\(error))")
    }
    await call.value

    // The second answers the first's id, which it was never sent: nothing takes it.
    second.play(#"{"id":\#(id),"error":"Words the second end made up"}"#)
    second.play(#"{"id":\#(id),"result":{"taken":true}}"#)
    for _ in 0..<20 { await Task.yield() }
    if case .success(let value)? = outcome { fail("replaced transport: the second's answer settled the call (\(Dump.text(value)))") }
    if session.lastError != nil { fail("replaced transport: the second's answer was read as something (\(session.lastError ?? ""))") }

    // The second's own call is answered by the second, under its own id.
    var answer: JSONValue?
    let next = Task { @MainActor in answer = try? await session.call("engine.info") }
    for _ in 0..<100 where sentID(of: "engine.info", on: second) == nil { await Task.yield() }
    guard let nextID = sentID(of: "engine.info", on: second) else { fail("replaced transport: a call on the second was not sent") }
    if nextID == id { fail("replaced transport: a call on the second reused the first's id \(id)") }
    second.play(#"{"id":\#(nextID),"result":{"build":"second"}}"#)
    await next.value
    if answer?["build"]?.stringValue != "second" { fail("replaced transport: a call on the second did not get the second's answer") }
    print("pi2-client-check: a call still waiting when its transport is replaced fails as unanswered, and no answer from the next transport settles it")
}

/// The id of the request for `method` that `transport` was sent, if it was: a session sends requests of its own as it
/// connects (`conversations.shown`), so the one the check made is found by its method.
@MainActor
private func sentID(of method: String, on transport: Loopback) -> Int? {
    for data in transport.sent.reversed() {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], object["method"] as? String == method else { continue }
        return object["id"] as? Int
    }
    return nil
}
