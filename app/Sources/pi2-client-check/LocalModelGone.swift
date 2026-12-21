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
    let mac = "qwen3-8b ran on this Mac and is not set up here now. pi² puts no other model in its place"
    let phone = "qwen3-8b ran on your Mac and is not set up there now. pi² puts no other model in its place"
    let connect = " A model your Mac does not offer yet is connected on the Mac, in Settings › Providers."
    let expected: [(LocalModelGone.Place, String)] = [
        (.agentDefault, ", so agents with no model of their own stop before anything is sent until you choose another model above."),
        (.chatDefault, ", so a chat that starts on it stops before anything is sent until you choose another model above or in the chat."),
        (.agent, ", so this agent stops before anything is sent until you choose another model above."),
        (.conversation, ": choose another model here, then press Continue."),
        (.sideChat, ", so the side chat answers nothing until you choose another model below, then ask again."),
    ]
    for (place, then) in expected {
        guard LocalModelGone.words(gone, place) == mac + then else { fail("local model gone: the Mac's words for \(place) are \(LocalModelGone.words(gone, place))") }
        guard LocalModelGone.words(gone, place, onPhone: true) == phone + then + connect else {
            fail("local model gone: the phone's words for \(place) are \(LocalModelGone.words(gone, place, onPhone: true))")
        }
    }
    for words in expected.flatMap({ [LocalModelGone.words(gone, $0.0), LocalModelGone.words(gone, $0.0, onPhone: true)] }) {
        // Neither app says another model is used in its place, nor that signing in brings it back.
        guard !words.contains("instead"), !words.contains("sign in"), !words.contains("demo") else { fail("local model gone: \(words) names a fallback") }
    }
    print("pi2-client-check: a model that ran on this Mac and is gone is said to be held, with where to choose another, on the Mac and the phone")
}
