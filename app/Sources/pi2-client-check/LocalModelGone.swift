import Foundation
import PiModels

/// A stored choice of a model that ran on this Mac that the Mac no longer lists (#1736): both apps tell the person to
/// choose another, in the words checked here, and say nothing of a model the Mac still lists, a model of another provider
/// (which keeps its own words), or a list not sent yet.
func checkLocalModelGone() {
    let json = """
        [{"provider":"demo","providerName":"Demo","id":"demo-1","name":"Demo model","thinkingLevels":[]},
         {"provider":"local","providerName":"On this Mac","id":"kept-8b","name":"Kept 8B","thinkingLevels":[],"hidden":true}]
        """
    guard let models = try? JSONDecoder().decode([ModelInfo].self, from: Data(json.utf8)) else { fail("local model gone: the models did not decode") }
    let gone = ModelRef(provider: "local", modelId: "qwen3-8b")
    guard LocalModelGone.isGone(gone, in: models) else { fail("local model gone: a local model the Mac does not list is not said to be gone") }
    guard !LocalModelGone.isGone(ModelRef(provider: "local", modelId: "kept-8b"), in: models) else {
        fail("local model gone: a local model the Mac lists, switched off, is said to be gone")
    }
    guard !LocalModelGone.isGone(ModelRef(provider: "anthropic", modelId: "qwen3-8b"), in: models),
          !LocalModelGone.isGone(ModelRef(provider: "endpoint-1", modelId: "qwen3-8b"), in: models) else {
        fail("local model gone: a model of another provider, an endpoint's of the same id among them, is said to be gone")
    }
    guard !LocalModelGone.isGone(gone, in: []), !LocalModelGone.isGone(nil, in: models) else {
        fail("local model gone: said before the Mac sent its models, or of no choice")
    }
    // The default for agents: what both apps say comes from the model agents are on (`using`). Held, whether it was
    // chosen, the model used last, or the model used last that a chosen cloud model not available or switched off fell
    // back to, since agents stop on it rather than start on it; never a model the Mac lists, or an ordinary fallback.
    guard LocalModelGone.heldDefault(gone, in: models) == gone else {
        fail("local model gone: agents on a held model, chosen or fallen back to from a chosen cloud model, are not said to stop on it")
    }
    guard LocalModelGone.heldDefault(ModelRef(provider: "demo", modelId: "demo-1"), in: models) == nil,
          LocalModelGone.heldDefault(ModelRef(provider: "local", modelId: "kept-8b"), in: models) == nil,
          LocalModelGone.heldDefault(ModelRef(provider: "anthropic", modelId: "gone"), in: models) == nil,
          LocalModelGone.heldDefault(nil, in: models) == nil, LocalModelGone.heldDefault(gone, in: []) == nil else {
        fail("local model gone: agents on a model they start on (an ordinary fallback, one the Mac lists, switched off or not) are said to stop")
    }
    let mac = "qwen3-8b was run on this Mac by an earlier pi². pi² runs no models itself now, and puts no other model in its place"
    let connect = " A model your Mac does not offer yet is connected on the Mac, in Settings › Providers."
    // The phone may be paired to a Mac whose pi² is older than the hold and uses another model, which it cannot tell: it
    // promises the hold only of a Mac up to date, and says to update it and choose an offered model before sending.
    let phone = { (stops: String, there: String) in
        "qwen3-8b was run on your Mac by an earlier pi², and pi² runs no models itself now. With pi² up to date on your Mac, \(stops), and no other model is used in its place; an older pi² there may use another model. Update pi² on your Mac before relying on this, and choose a model your Mac offers before you send anything: choose it \(there)." + connect
    }
    let expected: [(LocalModelGone.Place, String, String)] = [
        (.agentDefault, ", so agents with no model of their own stop before anything is sent until you choose another model above.",
         phone("agents with no model of their own stop before anything is sent", "above")),
        (.chatDefault, ", so a chat that starts on it stops before anything is sent until you choose another model above or in the chat.",
         phone("a chat that starts on it stops before anything is sent", "above or in the chat")),
        (.agent, ", so this agent stops before anything is sent until you choose another model above.", phone("this agent stops before anything is sent", "above")),
        (.conversation, ": choose another model here, then press Continue.", phone("this conversation stops before anything is sent", "here, then press Continue")),
        (.orchestrator, ", so the orchestrator stops before anything is sent until you choose another model in this menu.",
         phone("the orchestrator stops before anything is sent", "in this menu")),
        (.sideChat, ", so the side chat answers nothing until you choose another model below, then ask again.", phone("the side chat answers nothing", "below, then ask again")),
    ]
    for (place, then, onPhone) in expected {
        guard LocalModelGone.words(gone, place) == mac + then else { fail("local model gone: the Mac's words for \(place) are \(LocalModelGone.words(gone, place))") }
        guard LocalModelGone.words(gone, place, onPhone: true) == onPhone else {
            fail("local model gone: the phone's words for \(place) are \(LocalModelGone.words(gone, place, onPhone: true))")
        }
    }
    for words in expected.flatMap({ [LocalModelGone.words(gone, $0.0), LocalModelGone.words(gone, $0.0, onPhone: true)] }) {
        // Neither app says another model is used in its place, nor that signing in brings it back.
        guard !words.contains("instead"), !words.contains("sign in"), !words.contains("demo") else { fail("local model gone: \(words) names a fallback") }
        // pi² runs no models itself now (#1738): nothing may suggest setting one up again, or that it may come back.
        guard !words.contains("set up"), !words.contains("until it is back"), !words.contains("is back") else { fail("local model gone: \(words) offers a retired way back") }
    }
    // Only a conversation has a Continue to press: the orchestrator's menu, in a project's bar, has none.
    for (place, _, _) in expected where place != .conversation {
        guard !LocalModelGone.words(gone, place).contains("Continue"), !LocalModelGone.words(gone, place, onPhone: true).contains("Continue") else {
            fail("local model gone: the words for \(place) name a Continue there is not")
        }
    }
    // Nothing the phone says of such a model promises the hold of whatever pi² its Mac runs.
    for words in expected.map({ LocalModelGone.words(gone, $0.0, onPhone: true) }) + [LocalModelGone.sideChatOrigin(onPhone: true)] {
        guard words.contains("With pi² up to date"), !words.contains("puts no other model") else { fail("local model gone: the phone's \(words) promises the hold of an older Mac") }
    }
    // The side chat: held only where the engine tried no other model in its place, and then its help says so, not "sign in".
    let source = { (json: String) -> SideChatModelSource in
        guard let read = try? JSONDecoder().decode(SideChatModelSource.self, from: Data(json.utf8)) else { fail("local model gone: \(json) did not decode") }
        return read
    }
    let none = source(#"{"from":"none","gone":{"provider":"local","modelId":"qwen3-8b"},"next":null}"#)
    guard LocalModelGone.heldBySideChat(none, in: models) == gone,
          LocalModelGone.heldBySideChat(source(#"{"from":"none","gone":{"provider":"anthropic","modelId":"gone"},"next":null}"#), in: models) == nil,
          LocalModelGone.heldBySideChat(source(#"{"from":"none","gone":null,"next":null}"#), in: models) == nil,
          LocalModelGone.heldBySideChat(source(#"{"from":"last","gone":{"provider":"local","modelId":"qwen3-8b"},"next":{"provider":"demo","modelId":"demo-1","thinkingLevel":null}}"#), in: models) == nil,
          LocalModelGone.heldBySideChat(none, in: []) == nil, LocalModelGone.heldBySideChat(nil, in: models) == nil else {
        fail("local model gone: the side chat's held model is not told apart from a model of another provider, an older engine's fallback or a list not sent")
    }
    // Before the engine's first check of what is offered, after a restart, it still names such a model as next: held once
    // asked, so both apps say the side chat's words (no Continue), never from a list not sent, a listed or another model.
    let unchecked = source(#"{"from":"project","gone":null,"next":{"provider":"local","modelId":"qwen3-8b","thinkingLevel":null}}"#)
    guard LocalModelGone.heldBySideChat(unchecked, in: models) == gone,
          LocalModelGone.heldBySideChat(source(#"{"from":"last","gone":null,"next":{"provider":"local","modelId":"qwen3-8b","thinkingLevel":null}}"#), in: models) == gone,
          LocalModelGone.heldBySideChat(unchecked, in: []) == nil,
          LocalModelGone.heldBySideChat(source(#"{"from":"project","gone":null,"next":{"provider":"local","modelId":"kept-8b","thinkingLevel":null}}"#), in: models) == nil,
          LocalModelGone.heldBySideChat(source(#"{"from":"orchestrator","gone":null,"next":{"provider":"anthropic","modelId":"qwen3-8b","thinkingLevel":null}}"#), in: models) == nil else {
        fail("local model gone: a side chat's next model that ran on this Mac, before the engine's first check, is not told apart")
    }
    guard LocalModelGone.sideChatOrigin() == "The one picked was run on this Mac by an earlier pi², and no other is used in its place.",
          LocalModelGone.sideChatOrigin(onPhone: true) == "The one picked was run on your Mac by an earlier pi². With pi² up to date there, no other is used in its place.",
          LocalModelGone.phoneMenuNote == "An earlier pi² ran it on your Mac. Choose another model." else {
        fail("local model gone: the side chat's origin or the phone's menu note is \(LocalModelGone.sideChatOrigin()) / \(LocalModelGone.phoneMenuNote)")
    }
    // Ended on no model for a reason the client cannot tell (an added model held, a list not sent, a sign-out): both apps
    // say so neutrally, neither that no other model is offered nor that signing in brings it back.
    let neutral = "Old model is not offered now, and the side chat uses no other model in its place: choose one that is offered in the menu below, then ask again."
    guard LocalModelGone.sideChatNoneOrigin == "The model it would take is not offered now, and no other is used in its place.",
          LocalModelGone.sideChatNotOffered("Old model") == neutral,
          LocalModelGone.sideChatNotOffered("Old model", onPhone: true) == neutral + " A model your Mac does not offer yet is connected on the Mac, in Settings › Providers." else {
        fail("local model gone: the side chat's neutral words are \(LocalModelGone.sideChatNoneOrigin) / \(LocalModelGone.sideChatNotOffered("Old model", onPhone: true))")
    }
    for words in [LocalModelGone.sideChatNoneOrigin, LocalModelGone.sideChatNotOffered("Old model"), LocalModelGone.sideChatNotOffered("Old model", onPhone: true)] {
        guard !words.contains("sign in"), !words.contains("could use is"), !words.contains("earlier pi²") else { fail("local model gone: \(words) is not neutral") }
    }
    print("pi2-client-check: a model that ran on this Mac and is gone is said to be held, with where to choose another, on the Mac and the phone")
}
