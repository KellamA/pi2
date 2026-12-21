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
        ("9007199254740991", .tokens(9_007_199_254_740_991)), ("131\u{A0}072", .tokens(131_072)), ("\u{3000}", .blank),
    ]
    for (typed, reading) in readings where EndpointContextWindow.read(typed) != reading {
        fail("endpoint editor: \"\(typed)\" was read as \(EndpointContextWindow.read(typed)), not \(reading)")
    }
    let refused: [(String, String)] = [
        ("0", "at least 1"), ("000", "at least 1"),
        ("9007199254740992", "at most"), ("99999999999999999999999999999", "at most"),
        ("-5", "whole number"), ("+5", "whole number"), ("32k", "whole number"), ("1.5", "whole number"),
        ("32.768", "whole number"), ("1e6", "whole number"), ("١٢٨", "whole number"), ("abc", "whole number"),
        // A digit with a combining mark on it is one character that sorts among the digits: it is not one, and is not
        // too large either. A mark on a space or a comma is no grouping.
        ("1\u{301}", "whole number"), ("32768\u{301}", "whole number"), ("5\u{20E3}", "whole number"),
        ("1 \u{301}2", "whole number"), ("1,\u{301}000", "whole number"), ("\u{301}", "whole number"),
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
    checkEndpointEditorChoices(saved)
}

/// Which models the endpoint editor switches on (#1735): a model a refresh of the saved address adds, or a list fetched
/// from an address, is never switched on for another address the person typed meanwhile, and nothing the person said is
/// overridden. A model ID pasted with white space around it is cut as the engine cuts it before it is listed.
private func checkEndpointEditorChoices(_ saved: EndpointConfig) {
    let home = saved.baseUrl, other = "http://127.0.0.1:10/v1"
    let opened = saved.models.map(\.id)
    var choices = EndpointModelChoices(saved: opened)
    func on(_ address: String) -> [String] { choices.on(at: address, savedAt: home) }
    func json(_ model: EndpointModel) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: model.payload, options: [.sortedKeys]) else {
            fail("endpoint editor: the payload of \(model.id) is not JSON")
        }
        return String(decoding: data, as: UTF8.self)
    }
    func save(_ ids: [String], from models: [EndpointModel], _ edits: [String: EndpointModelEdit]) -> [EndpointModel] {
        switch EndpointModelEdit.models(ids, saved: models, edits: edits) {
        case .success(let models): return models
        case .failure(let problem): fail("endpoint editor: \(problem.message)")
        }
    }
    guard choices.listed == opened, on(home) == opened, on(other) == opened else {
        fail("endpoint editor: an endpoint opened with \(opened) lists \(choices.listed), on \(on(home)) and \(on(other))")
    }

    // A refresh of the saved address adds a model while the address is still that one, however it is written: it is the
    // endpoint's own, and on.
    choices.saved(opened + ["fresh"])
    guard on(home) == opened + ["fresh"], on(" \(home)//\n") == opened + ["fresh"] else {
        fail("endpoint editor: a refresh of the same address left on \(on(home))")
    }
    // With another address typed, the previous server's models a refresh added, before or after, are listed but off;
    // those saved as the editor opened stay on. Put back, the address takes them again.
    choices.saved(opened + ["fresh", "late"])
    guard choices.listed == opened + ["fresh", "late"], on(other) == opened, on(home) == opened + ["fresh", "late"] else {
        fail("endpoint editor: a refresh while the address was changed left on \(on(other)), and \(on(home)) once put back")
    }
    // Saved at the other address, the endpoint has only the models the person kept, with their edits, unset and false
    // as they were.
    let refreshedModels = saved.models + [EndpointModel(id: "fresh", vision: false), EndpointModel(id: "late", reasoning: true)]
    guard case .success(let sent) = EndpointModelEdit.models(on(other), saved: refreshedModels, edits: ["plain": EndpointModelEdit(vision: false)]),
          sent.map(\.id) == opened, sent[0] == EndpointModel(id: "plain", vision: false), sent[1] == saved.models[1] else {
        fail("endpoint editor: saved at a changed address, the models were \(on(other))")
    }
    // A model the person switches on or off stays so at either address; one they switched off stays off when a later
    // refresh lists it again.
    choices.set("late", on: true)
    choices.set("fresh", on: false)
    choices.set("plain", on: false)
    choices.saved(opened + ["fresh", "late"])
    guard on(other) == ["said", "found", "late"], on(home) == ["said", "found", "late"] else {
        fail("endpoint editor: the person's own choices gave \(on(other)) and \(on(home))")
    }
    // With no saved address (a new endpoint), nothing is on that the person did not choose.
    guard EndpointModelChoices(saved: []).isOn("fresh", at: home, savedAt: nil) == false else {
        fail("endpoint editor: a new endpoint switched on a model nobody chose")
    }

    // A list fetched from one address arrives after the address was changed: it is dropped. Changed back before it
    // arrives, it is taken, and with nothing on, every model of it the person has said nothing of is switched on.
    var adding = EndpointModelChoices()
    adding.set("kept-off", on: false)
    guard !adding.fetched(["a", "b"], askedAt: home, at: other, savedAt: nil), adding.listed == ["kept-off"] else {
        fail("endpoint editor: a list asked of one address was taken at another: \(adding.listed)")
    }
    guard adding.fetched(["a", "kept-off", "b"], askedAt: home, at: "\(home)/", savedAt: nil),
          adding.listed == ["kept-off", "a", "b"], adding.on(at: home, savedAt: nil) == ["a", "b"] else {
        fail("endpoint editor: a list fetched at the same address gave \(adding.listed), on \(adding.on(at: home, savedAt: nil))")
    }
    // A second list, once something is on, adds what is new switched off.
    guard adding.fetched(["b", "c"], askedAt: home, at: home, savedAt: nil), adding.on(at: home, savedAt: nil) == ["a", "b"],
          adding.listed == ["kept-off", "a", "b", "c"] else {
        fail("endpoint editor: a second list gave \(adding.listed), on \(adding.on(at: home, savedAt: nil))")
    }
    // A fetched list is read as typed IDs are: white space around an ID is cut, an ID of nothing but white space is left
    // out, and an ID given twice, however it is spaced, is listed once. With nothing on, each is switched on once.
    var spaced = EndpointModelChoices()
    guard spaced.fetched([" ", "", "\n\t", "\u{FEFF}\u{3000}"], askedAt: home, at: home, savedAt: nil),
          spaced.listed.isEmpty, spaced.on(at: home, savedAt: nil).isEmpty else {
        fail("endpoint editor: a list of blank IDs gave \(spaced.listed), on \(spaced.on(at: home, savedAt: nil))")
    }
    guard spaced.fetched(["a", " a\n", "\u{FEFF}b\u{3000}", "b", "\r\na", "\u{85}c"], askedAt: home, at: home, savedAt: nil),
          spaced.listed == ["a", "b", "\u{85}c"], spaced.on(at: home, savedAt: nil) == ["a", "b", "\u{85}c"] else {
        fail("endpoint editor: a list with spaced and repeated IDs gave \(spaced.listed), on \(spaced.on(at: home, savedAt: nil))")
    }
    // A model the person switched off stays off when the list gives its ID with white space, and is not listed again; one
    // added by hand with its settings, then switched off, keeps them when switched on again after the fetch.
    var typedFirst = EndpointModelChoices()
    let typedEdits = ["kept-off": EndpointModelEdit(contextWindow: "4096", vision: true)]
    typedFirst.add(typed: " kept-off\n")
    typedFirst.set("kept-off", on: false)
    guard typedFirst.fetched([" kept-off\r\n", "\u{FEFF}kept-off", "y "], askedAt: home, at: home, savedAt: nil),
          typedFirst.listed == ["kept-off", "y"], typedFirst.on(at: home, savedAt: nil) == ["y"] else {
        fail("endpoint editor: a spaced ID switched on a model switched off: \(typedFirst.listed), on \(typedFirst.on(at: home, savedAt: nil))")
    }
    typedFirst.set("kept-off", on: true)
    guard save(typedFirst.on(at: home, savedAt: nil), from: [], typedEdits).map(json) == [#"{"contextWindow":4096,"id":"kept-off","vision":true}"#, #"{"id":"y"}"#] else {
        fail("endpoint editor: a model added by hand lost its settings through a fetch")
    }
    // An endpoint's saved models, fetched again with white space, are the same rows: nothing new is listed or switched,
    // and each is saved with what it was saved with and the person's edits.
    var again = EndpointModelChoices(saved: opened)
    again.set("plain", on: false)
    guard again.fetched(["\tsaid\n", " found", "plain ", "said", " "], askedAt: home, at: "\(home)/", savedAt: home),
          again.listed == opened, again.on(at: home, savedAt: home) == ["said", "found"] else {
        fail("endpoint editor: saved models fetched with white space gave \(again.listed), on \(again.on(at: home, savedAt: home))")
    }
    guard save(again.on(at: home, savedAt: home), from: saved.models, ["said": EndpointModelEdit(vision: true)]).map(json) == [
        #"{"contextWindow":32768,"id":"said","reasoning":false,"vision":true}"#,
        #"{"contextWindow":65536,"id":"found","name":"Found Model","reasoning":true,"vision":true}"#,
    ] else { fail("endpoint editor: saved models fetched with white space lost their settings") }

    // The previous server's list never reaches an endpoint being edited at another address either.
    choices = EndpointModelChoices(saved: opened)
    guard !choices.fetched(["elsewhere"], askedAt: home, at: other, savedAt: home), choices.listed == opened else {
        fail("endpoint editor: an edited endpoint took a list asked of its previous address")
    }

    // A model ID typed or pasted is cut as JavaScript's trim cuts it, then listed once.
    let ids: [(String, String?)] = [
        ("  qwen3:32b\n", "qwen3:32b"), ("\r\nqwen3:32b\r\n", "qwen3:32b"), ("\u{FEFF}qwen3:32b\u{3000}\u{A0}", "qwen3:32b"),
        ("\t\u{2028}qwen3:32b\u{2029}\u{0B}\u{0C}", "qwen3:32b"), ("\u{85}qwen3:32b\u{85}", "\u{85}qwen3:32b\u{85}"),
        ("\u{200B}qwen3:32b", "\u{200B}qwen3:32b"), ("a b", "a b"), (" \u{301}x", "\u{301}x"),
        ("", nil), (" \n\t\u{FEFF}\u{3000}", nil),
    ]
    for (typed, id) in ids where EndpointModelChoices.modelID(typed) != id {
        fail("endpoint editor: \(typed.debugDescription) was read as the ID \(String(describing: EndpointModelChoices.modelID(typed)?.debugDescription))")
    }
    var manual = EndpointModelChoices(saved: ["qwen3:32b"])
    manual.set("qwen3:32b", on: false)
    guard manual.add(typed: " qwen3:32b\n"), manual.add(typed: "\u{FEFF}other\r\n"), manual.add(typed: "other "),
          !manual.add(typed: " \n"), manual.listed == ["qwen3:32b", "other"], manual.on(at: home, savedAt: home) == ["qwen3:32b", "other"] else {
        fail("endpoint editor: IDs added by hand gave \(manual.listed), on \(manual.on(at: home, savedAt: home))")
    }

    // Addresses are the same when the engine would ask the same server: trimmed and without slashes at the end.
    guard EndpointAddress.normalized(" \u{FEFF}http://127.0.0.1:9/v1//\n") == home, EndpointAddress.same(home, "\(home)/"),
          !EndpointAddress.same(home, other), !EndpointAddress.same(home, "\(home)/x"), EndpointAddress.normalized("/") == "" else {
        fail("endpoint editor: addresses are not compared as the engine reads them")
    }
    print("pi2-client-check: the endpoint editor never switches on a model from a previous address; IDs pasted are trimmed as the engine trims them")
}
