import Foundation
import PiModels

/// The endpoint editor in Settings › Providers (#1735): what it reads of a saved endpoint's models, and what it sends
/// back to `endpoints.save` once the person has changed a model's context window, pictures or thinking, or nothing.
func checkEndpointEditor() {
    let saved: EndpointConfig
    do {
        // As the engine's providers event gives an endpoint: one model with nothing said of it, one with false said,
        // and one a refresh found, with its name and context window from the server and fields the app does not read.
        saved = try JSONDecoder().decode(EndpointConfig.self, from: Data(#"""
        {"id":"custom-box","name":"Box","baseUrl":"http://127.0.0.1:9/v1","api":"openai-completions","models":[
          {"id":"plain"},
          {"id":"said","contextWindow":32768,"reasoning":false,"vision":false},
          {"id":"found","name":"Found Model","contextWindow":65536,"reasoning":true,"vision":true,"maxTokens":8192,"thinkingLevels":["low","high"],"found":"refresh","new":true}
        ]}
        """#.utf8))
    } catch {
        fail("endpoint editor: cannot read a saved endpoint: \(error)")
    }
    let ids = saved.models.map(\.id)

    func save(_ ids: [String], from models: [EndpointModel], _ edits: [String: EndpointModelEdit]) -> [EndpointModel] {
        switch EndpointModelEdit.models(ids, saved: models, edits: edits) {
        case .success(let models): return models
        case .failure(let problem): fail("endpoint editor: \(problem.message)")
        }
    }
    func json(_ model: EndpointModel) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: model.payload, options: [.sortedKeys]) else {
            fail("endpoint editor: the payload of \(model.id) is not JSON")
        }
        return String(decoding: data, as: UTF8.self)
    }

    // Saved again with nothing changed: every field as it was, an unset one still unset and a false one still false.
    let untouched = save(ids, from: saved.models, [:])
    guard untouched == saved.models, untouched.map(json) == [
        #"{"id":"plain"}"#,
        #"{"contextWindow":32768,"id":"said","reasoning":false,"vision":false}"#,
        #"{"contextWindow":65536,"id":"found","name":"Found Model","reasoning":true,"vision":true}"#,
    ] else { fail("endpoint editor: a model saved with no change differs: \(untouched.map(json))") }

    // A field touched and put back as it was changes nothing; one switched off is sent as false, not left out.
    let edits: [String: EndpointModelEdit] = [
        "plain": EndpointModelEdit(contextWindow: "131,072", reasoning: true, vision: false),
        "said": EndpointModelEdit(contextWindow: " 32768 "),
        "found": EndpointModelEdit(contextWindow: "", vision: false),
        "new-one": EndpointModelEdit(vision: true),
    ]
    let edited = save(ids + ["new-one"], from: saved.models, edits)
    guard edited.map(json) == [
        #"{"contextWindow":131072,"id":"plain","reasoning":true,"vision":false}"#,
        #"{"contextWindow":32768,"id":"said","reasoning":false,"vision":false}"#,
        #"{"id":"found","name":"Found Model","reasoning":true,"vision":false}"#,
        #"{"id":"new-one","vision":true}"#,
    ] else { fail("endpoint editor: edited models were sent as \(edited.map(json))") }

    // Read back as the engine gives them, and saved again with nothing changed, they are the same.
    guard let back = try? JSONDecoder().decode([EndpointModel].self, from: Data("[\(edited.map(json).joined(separator: ","))]".utf8)),
          back == edited, save(back.map(\.id), from: back, [:]) == edited else {
        fail("endpoint editor: edited models do not survive a round trip")
    }

    // Unticked, a model is not saved; ticked again, its edits are there still. A refresh that changed a model while the
    // editor was open gives its new values to the fields the person left alone, and none to those they changed.
    guard save(["said"], from: saved.models, edits).map(\.id) == ["said"],
          save(["plain"], from: saved.models, edits).first?.contextWindow == 131_072 else {
        fail("endpoint editor: edits do not survive a model unticked and ticked again")
    }
    var refreshed = saved.models
    refreshed[2].contextWindow = 262_144
    refreshed[2].reasoning = false
    let afterRefresh = save(["found"], from: refreshed, ["found": EndpointModelEdit(vision: false)])
    guard afterRefresh.map(json) == [#"{"contextWindow":262144,"id":"found","name":"Found Model","reasoning":false,"vision":false}"#] else {
        fail("endpoint editor: a refresh while editing gave \(afterRefresh.map(json))")
    }

    // The context window as typed: blank is the default, grouping is allowed, and anything else is refused with a
    // reason, never cut to fit.
    let readings: [(String, EndpointContextWindow.Reading)] = [
        ("", .blank), ("   ", .blank), (",", .blank),
        ("1", .tokens(1)), ("0032768", .tokens(32_768)), ("131 072", .tokens(131_072)), ("1_000_000", .tokens(1_000_000)),
        ("9007199254740991", .tokens(9_007_199_254_740_991)),
    ]
    for (typed, reading) in readings where EndpointContextWindow.read(typed) != reading {
        fail("endpoint editor: \"\(typed)\" was read as \(EndpointContextWindow.read(typed)), not \(reading)")
    }
    let refused: [(String, String)] = [
        ("0", "at least 1"), ("000", "at least 1"),
        ("9007199254740992", "at most"), ("99999999999999999999999999999", "at most"),
        ("-5", "whole number"), ("+5", "whole number"), ("32k", "whole number"), ("1.5", "whole number"),
        ("32.768", "whole number"), ("1e6", "whole number"), ("١٢٨", "whole number"), ("abc", "whole number"),
    ]
    for (typed, why) in refused {
        guard case .invalid(let said) = EndpointContextWindow.read(typed), said.contains(why) else {
            fail("endpoint editor: \"\(typed)\" was read as \(EndpointContextWindow.read(typed)), not refused as \(why)")
        }
    }
    guard EndpointContextWindow.range == 1...9_007_199_254_740_991 else { fail("endpoint editor: context window range") }

    // A model whose context window cannot be saved stops the save, naming it, and changes nothing of the others.
    switch EndpointModelEdit.models(ids, saved: saved.models, edits: ["found": EndpointModelEdit(contextWindow: "lots")]) {
    case .success: fail("endpoint editor: a context window of \"lots\" was saved")
    case .failure(let problem):
        guard problem.model == "found", problem.message.hasPrefix("found: "), problem.errorDescription == problem.message else {
            fail("endpoint editor: the problem with \"lots\" says \(problem)")
        }
    }
    print("pi2-client-check: endpoint models keep unset and false through the editor; context windows from 1 to 9,007,199,254,740,991 tokens, refused outside it")
}
