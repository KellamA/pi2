import EngineKit
import Foundation
import PiModels

@MainActor
func checkModelsRefresh() {
    do {
        let decoder = JSONDecoder()
        let reply = try decoder.decode(ModelsRefresh.self, from: Data(#"""
        {"at":1796995200000,"providers":[
          {"id":"codex","name":"OpenAI Codex","asked":"https://chatgpt.com","outcome":"new","added":[{"id":"astra","name":"GPT-6.3-Astra"}],"unplaced":[]},
          {"id":"anthropic","name":"Anthropic","asked":"https://api.anthropic.com","outcome":"same","added":[],"unplaced":[]},
          {"id":"copilot","name":"GitHub Copilot","asked":null,"outcome":"cannot","added":[],"unplaced":[]},
          {"id":"mistral","name":"Mistral","asked":"https://api.mistral.ai","outcome":"failed","added":[],"unplaced":[],"why":"HTTP 403"},
          {"id":"ollama","name":"Ollama","asked":null,"outcome":"failed","added":[],"unplaced":[],"why":"pi² could not save this endpoint's key. Save the endpoint with its key again."},
          {"id":"radius","name":"Radius","asked":null,"outcome":"failed","added":[],"unplaced":[],"why":"pi² could not refresh its list of models."},
          {"id":"many","name":"Many","asked":null,"outcome":"new","added":[{"id":"a","name":"A"},{"id":"b","name":"B"},{"id":"c","name":"C"},{"id":"d","name":"D"},{"id":"e","name":"E"},{"id":"f","name":"F"},{"id":"g","name":"G"}],"unplaced":[{"id":"unknown-id","name":"Unknown Model"}],"leftOut":21},
          {"id":"three","name":"Three","asked":null,"outcome":"new","added":[{"id":"a","name":"A"},{"id":"b","name":"B"},{"id":"c","name":"C"}],"unplaced":[]},
          {"id":"unplaced-only","name":"Unplaced Only","asked":null,"outcome":"new","added":[],"unplaced":[{"id":"embed","name":"Embeddings"},{"id":"speech","name":"Speech"}]}
        ]}
        """#.utf8))
        let lines: [String?] = [
            "OpenAI Codex: 1 new model (GPT-6.3-Astra)",
            "Anthropic: up to date",
            "GitHub Copilot cannot be asked; add a model by its ID",
            "Mistral could not be asked: HTTP 403",
            "Ollama: pi² could not save this endpoint's key. Save the endpoint with its key again.",
            "Radius: pi² could not refresh its list of models.",
            "Many: 7 new models (A, B, C and 4 more)",
            "Three: 3 new models (A, B, C)",
            nil,
        ]
        guard reply.providers.map(\.line) == lines else { fail("model refresh result wording") }
        guard reply.at == 1_796_995_200_000, reply.providers[0].asked == "https://chatgpt.com",
              reply.providers[2].asked == nil, reply.providers[6].leftOutLine == "21 more were left out.",
              reply.providers[0].leftOutLine == nil else { fail("model refresh date, origin or left-out line") }
        let many = reply.providers[6]
        let unplacedOnly = reply.providers[8]
        guard many.unplaced.map(many.unplacedLine(for:)) == ["Many: pi² could not set up unknown-id by itself."],
              unplacedOnly.unplaced.map(unplacedOnly.unplacedLine(for:)) == [
                "Unplaced Only: pi² could not set up embed by itself.",
                "Unplaced Only: pi² could not set up speech by itself.",
              ] else { fail("model refresh unplaced lines") }

        let session = EngineSession<NoDraft>()
        let transport = Loopback()
        session.connect(transport)
        // A wire line must be a single line, as on the engine's socket.
        transport.play(#"""
        {"event":"providers","providers":[
          {"id":"endpoint","name":"Endpoint","kind":"custom","keyAuth":false,"modelCount":2,"refreshedAt":1796995200000,"refreshFailed":"Could not connect."},
          {"id":"demo","name":"Demo","kind":"demo","keyAuth":false,"modelCount":1}
        ],"models":[
          {"provider":"endpoint","providerName":"Endpoint","id":"a","name":"A","thinkingLevels":[],"found":"refresh","new":true,"unlisted":true,"hidden":true},
          {"provider":"endpoint","providerName":"Endpoint","id":"b","name":"B","thinkingLevels":[],"addedByHand":true},
          {"provider":"demo","providerName":"Demo","id":"c","name":"C","thinkingLevels":[],"hidden":true},
          {"provider":"endpoint","providerName":"Endpoint","id":"d","name":"D","thinkingLevels":[],"found":"refresh","hidden":true}
        ]}
        """#.replacingOccurrences(of: "\n", with: " "))
        let providers = session.providers
        guard providers.count == 2, providers[0].refreshedAt == reply.at, providers[0].refreshFailed == "Could not connect.",
              providers[1].refreshedAt == nil, providers[1].refreshFailed == nil else { fail("model refresh provider event fields") }

        // Which round's words a provider's Models… shows (#1751): a failure the provider reports now, such as added models
        // that can no longer be read, comes before an older success or other failure; never before a newer round.
        let unread = "pi² cannot read the list it saved of the models added to Anthropic, so it has changed nothing."
        let round = try decoder.decode(ModelsRefresh.self, from: Data(#"""
        {"at":1796995200000,"providers":[
          {"id":"anthropic","name":"Anthropic","asked":"https://api.anthropic.com","outcome":"same","added":[],"unplaced":[]},
          {"id":"mistral","name":"Mistral","asked":"https://api.mistral.ai","outcome":"failed","added":[],"unplaced":[],"why":"HTTP 403"},
          {"id":"radius","name":"Radius","asked":null,"outcome":"failed","added":[],"unplaced":[],"why":"\#(unread)"}
        ]}
        """#.utf8))
        func row(_ id: String, at: Double?, failed: String?) throws -> ProviderInfo {
            var fields: [String: Any] = ["id": id, "name": id, "kind": "builtin", "keyAuth": true, "modelCount": 1]
            if let at { fields["refreshedAt"] = at }
            if let failed { fields["refreshFailed"] = failed }
            return try decoder.decode(ProviderInfo.self, from: JSONSerialization.data(withJSONObject: fields))
        }
        let at = round.at
        let cases: [(String, ProviderInfo, ModelsRefresh.Provider.Outcome?)] = [
            ("a round that went well", try row("anthropic", at: at, failed: nil), .same),
            ("added models unreadable after a round that went well", try row("anthropic", at: at, failed: unread), nil),
            ("added models unreadable, said by an engine started since", try row("anthropic", at: nil, failed: unread), nil),
            ("a failure from before a round that went well", try row("anthropic", at: at - 1, failed: "Could not connect."), .same),
            ("a later round", try row("anthropic", at: at + 1, failed: nil), nil),
            ("the round's own failure", try row("mistral", at: at, failed: "HTTP 403"), .failed),
            ("added models unreadable after another failure", try row("mistral", at: at, failed: unread), nil),
            ("added models unreadable during the round", try row("radius", at: at, failed: unread), .failed),
            ("a provider the round did not ask", try row("codex", at: at, failed: nil), nil),
        ]
        for (name, provider, outcome) in cases {
            let shown = round.shown(for: provider)
            guard shown?.outcome == outcome, shown.map({ $0.id == provider.id }) ?? true else { fail("model refresh shown: \(name)") }
        }
        let models = session.allModels
        guard models.count == 4, models[0].found == "refresh", models[0].new == true, models[0].unlisted == true,
              models[0].hidden == true, models[0].listName == "A", models[1].listName == "B (added by hand)",
              models[2].found == nil, models[2].new == nil, models[2].unlisted == nil,
              models[2].hidden == true, models[2].listName == "C",
              session.models.map(\.id) == ["b"] else { fail("model refresh event marks, menu eligibility or naming") }

        // The match might be only B, but both requests name every row of that provider in the snapshot.
        let hidden = ModelVisibilityChange.hidden(["b", "d", "not-in-window"]).parameters(provider: "endpoint", rows: models)
        let newest = ModelVisibilityChange.newest.parameters(provider: "endpoint", rows: models)
        for params in [hidden, newest] {
            guard params["id"] as? String == "endpoint", params["known"] as? [String] == ["a", "b", "d"] else {
                fail("visibility changes must send all and only the provider's known model ids")
            }
        }
        guard hidden["hidden"] as? [String] == ["b", "d"], hidden["newest"] == nil,
              newest["newest"] as? Bool == true, newest["hidden"] == nil else { fail("model visibility change payloads") }
    } catch {
        fail("model refresh decoding: \(error)")
    }
}
