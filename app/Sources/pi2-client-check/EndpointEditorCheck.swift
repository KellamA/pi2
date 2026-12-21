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
    checkKeyEntryMarks(saved)
}

/// What Settings says of an endpoint key, a tool server's token and its variables the engine cannot confirm (#1747): only
/// when the engine marks them, read from its fields alone, and gone once a later event no longer marks them. An engine
/// from before #1747 sends no marks, and nothing changes for it.
private func checkKeyEntryMarks(_ old: EndpointConfig) {
    func endpoint(_ marks: String) -> EndpointConfig {
        do {
            return try JSONDecoder().decode(EndpointConfig.self, from: Data(#"{"id":"custom-box","name":"Box","baseUrl":"http://127.0.0.1:9/v1","api":"openai-completions","models":[{"id":"plain"}]\#(marks)}"#.utf8))
        } catch {
            fail("key marks: cannot read an endpoint marked \(marks): \(error)")
        }
    }
    let keep = "Leave empty to keep the one saved"

    // An older engine's endpoint: no marks, nothing said, the prompt as it was, and encoded again with no mark added.
    guard old.keyNeedsEntry == nil, old.keyMayNeedEntry == nil, EndpointKeyEntry(old) == .none, EndpointKeyEntry(old).notice == nil,
          EndpointKeyEntry(old).editorNotice == nil, EndpointKeyEntry.prompt(editing: old) == keep,
          EndpointKeyEntry.prompt(editing: nil) == "Optional", EndpointKeyEntry(nil) == .none,
          let encoded = try? JSONEncoder().encode(old), !String(decoding: encoded, as: UTF8.self).contains("NeedsEntry"),
          !String(decoding: encoded, as: UTF8.self).contains("MayNeedEntry") else {
        fail("key marks: an endpoint with no marks reads as \(EndpointKeyEntry(old)), prompt \(EndpointKeyEntry.prompt(editing: old))")
    }

    // Marked as needing its key: said in the list and the editor, and never that a blank field keeps it.
    let needed = endpoint(#","keyNeedsEntry":true"#)
    let neededEntry = EndpointKeyEntry(needed)
    guard neededEntry == .needed, let list = neededEntry.notice, let editor = neededEntry.editorNotice,
          list.contains("Edit…"), editor.contains("stays unused"),
          [list, editor, EndpointKeyEntry.prompt(editing: needed)].allSatisfy({ text in
              ["keep the", "keeps the key", "remove", "Remove"].allSatisfy { !text.contains($0) }
          }),
          EndpointKeyEntry.prompt(editing: needed) != keep else {
        fail("key marks: an endpoint that needs its key reads as \(neededEntry): \(String(describing: neededEntry.notice))")
    }
    // Not known: a hint for a server that needs a key, which neither says a blank keeps one nor that it must go without.
    let unknown = endpoint(#","keyMayNeedEntry":true"#)
    let unknownEntry = EndpointKeyEntry(unknown)
    guard unknownEntry == .mayBeNeeded, let hint = unknownEntry.notice, let editorHint = unknownEntry.editorNotice,
          hint.hasPrefix("If "), editorHint.hasPrefix("If "), EndpointKeyEntry.prompt(editing: unknown) != keep,
          [hint, editorHint, EndpointKeyEntry.prompt(editing: unknown)].allSatisfy({ text in
              ["keep the", "no key", "without", "remove", "Remove"].allSatisfy { !text.contains($0) }
          }) else {
        fail("key marks: an endpoint whose key may be needed reads as \(unknownEntry): \(String(describing: unknownEntry.notice))")
    }
    // Both marks: the stronger one. Marks the engine took off, or says are false, leave nothing behind.
    guard EndpointKeyEntry(endpoint(#","keyNeedsEntry":true,"keyMayNeedEntry":true"#)) == .needed,
          EndpointKeyEntry(endpoint(#","keyNeedsEntry":false,"keyMayNeedEntry":false"#)) == .none,
          EndpointKeyEntry(endpoint("")) == .none, EndpointKeyEntry.prompt(editing: endpoint("")) == keep else {
        fail("key marks: marks together or taken off are not read as the engine gives them")
    }

    checkEndpointKeyField(endpoint)

    func servers(_ json: String) -> [McpServer] {
        do {
            return try JSONDecoder().decode(McpEvent.self, from: Data(json.utf8)).servers
        } catch {
            fail("key marks: cannot read the servers \(json): \(error)")
        }
    }
    let http = #"{"id":"web","name":"Web","transport":"http","url":"https://mcp.example.invalid/mcp","hasToken":true,"enabled":true,"status":"connected","error":null,"tools":[]"#
    let stdio = #"{"id":"prog","name":"Prog","transport":"stdio","command":"prog","args":[],"variables":[{"name":"GH_TOKEN","set":true},{"name":"OTHER","set":false}],"enabled":true,"status":"error","error":null,"tools":[]"#
    func event(_ httpMarks: String, _ stdioMarks: String) -> [McpServer] {
        servers(#"{"servers":[\#(http)\#(httpMarks)},\#(stdio)\#(stdioMarks)}]}"#)
    }
    let listed: [AgentVariable] = servers(#"{"servers":[\#(stdio)}]}"#)[0].variables ?? []

    // An older engine's servers: nothing said, and the variables shown as the engine lists them.
    let older = event("", "")
    guard older.allSatisfy({ $0.tokenNeedsEntry == nil && $0.tokenMayNeedEntry == nil && $0.variablesUnconfirmed == nil && $0.entryNotice == nil && $0.variablesNotice == nil }),
          older[1].variablesAsShown == listed, listed.map(\.set) == [true, false],
          older[1].unsetVariableText == "no value: the server does not get it" else {
        fail("key marks: servers with no marks read as \(older)")
    }
    // Marked: the token of the one at a URL, the variables of the one run as a program, each not confirmed.
    let marked = event(#","tokenNeedsEntry":true"#, #","variablesUnconfirmed":true"#)
    guard let token = marked[0].entryNotice, token.contains("Enter Token…"), marked[0].variablesNotice == nil,
          let variables = marked[1].entryNotice, variables.contains("Variables…"), variables.contains("only the ones"),
          // Not started at all while one is listed: said so, with what puts it right, setting again or removing names.
          variables.contains("not started"), variables.contains("remove the ones it does not"),
          marked[1].variablesNotice?.contains("only the ones") == true, marked[1].variablesNotice?.contains("not started") == true,
          marked[1].variablesNotice?.contains("remove the ones it does not") == true,
          [variables, marked[1].variablesNotice ?? ""].allSatisfy({ !$0.contains("not used") && !$0.contains("none is used") }),
          marked[1].variablesAsShown.map(\.name) == ["GH_TOKEN", "OTHER"], marked[1].variablesAsShown.allSatisfy({ !$0.set }),
          marked[1].unsetVariableText.contains("not confirmed"),
          [token, variables, marked[1].variablesNotice ?? "", marked[1].unsetVariableText].allSatisfy({ text in
              ["GH_TOKEN", "keep the", "Remove", "each one", "every"].allSatisfy { !text.contains($0) }
          }) else {
        fail("key marks: marked servers read as \(marked.map { String(describing: $0.entryNotice) })")
    }
    // Each mark goes only with its own transport: a token mark on a program, or a variables mark on a URL, says nothing.
    let crossed = event(#","variablesUnconfirmed":true"#, #","tokenNeedsEntry":true,"tokenMayNeedEntry":true"#)
    guard crossed.allSatisfy({ $0.entryNotice == nil && $0.variablesNotice == nil }), crossed[1].variablesAsShown == listed else {
        fail("key marks: a mark for another transport was shown: \(crossed.map { String(describing: $0.entryNotice) })")
    }
    // Set again, the engine's next event takes a mark off, or says false: the warnings go and each variable is as listed.
    let cleared = event(#","tokenNeedsEntry":false,"tokenMayNeedEntry":false"#, "")
    guard cleared.allSatisfy({ $0.entryNotice == nil && $0.variablesNotice == nil }), cleared[1].variablesAsShown == listed,
          cleared[1].unsetVariableText == older[1].unsetVariableText else {
        fail("key marks: warnings stayed once the marks were taken off: \(cleared.map { String(describing: $0.entryNotice) })")
    }
    print("pi2-client-check: endpoint keys, server tokens and server variables pi² cannot confirm are said so only while the engine marks them")
    checkTokenEntry(event: event, servers: servers, http: http)
}

/// The editor's key field against the address and API style typed (#1747): at the saved ones a blank field keeps the key;
/// at others it is never said to, and is refused here only where the engine says the endpoint needs its key.
private func checkEndpointKeyField(_ endpoint: (String) -> EndpointConfig) {
    let home = "http://127.0.0.1:9/v1", other = "http://127.0.0.1:10/v1", chat = "openai-completions"
    let plain = endpoint(""), needed = endpoint(#","keyNeedsEntry":true"#), unknown = endpoint(#","keyMayNeedEntry":true"#)
    func field(_ saved: EndpointConfig?, _ address: String, _ api: String = "openai-completions", key: String = "") -> EndpointKeyField {
        EndpointKeyField(saved: saved, baseUrl: address, api: api, key: key)
    }

    // A new endpoint, and one at its saved address however it is written, read as their marks say, and may be saved.
    guard field(nil, other).prompt == "Optional", field(nil, other).notice == nil, field(nil, other).problem == nil else {
        fail("key field: a new endpoint reads as \(field(nil, other))")
    }
    for saved in [plain, needed, unknown] {
        for address in [home, " \(home)//\n"] {
            let shown = field(saved, address)
            guard shown.prompt == EndpointKeyEntry.prompt(editing: saved), shown.notice == EndpointKeyEntry(saved).editorNotice, shown.problem == nil else {
                fail("key field: an endpoint at its saved address \(address.debugDescription) reads as \(shown)")
            }
        }
    }

    // Another address, or another API style at the same one: never said to keep the key, and how to go without one said.
    // An endpoint not known to have a key may be saved with the field empty, for the engine to take or refuse.
    let moves = [(other, chat), (home, "openai-responses"), (home, "anthropic-messages"), ("\(home)/x", chat)]
    for (address, api) in moves {
        for saved in [plain, unknown] {
            let shown = field(saved, address, api)
            guard let notice = shown.notice, notice.contains("not carried over"), notice.contains("if it has none, leave this empty"),
                  notice.contains("remove this endpoint and add it again"), !shown.prompt.contains("keep"), shown.problem == nil else {
                fail("key field: an endpoint moved to \(address), \(api) reads as \(shown)")
            }
        }
        // One the engine says needs its key is not saved elsewhere without one; white space is no key.
        for blank in ["", "  ", "\n\t\u{FEFF}"] where field(needed, address, api, key: blank).problem == nil {
            fail("key field: an endpoint that needs its key could be moved with the key \(blank.debugDescription)")
        }
        let given = field(needed, address, api, key: "fixture")
        guard given.problem == nil, let notice = given.notice, !notice.contains("leave this empty"), !given.prompt.contains("keep") else {
            fail("key field: an endpoint that needs its key, moved with one, reads as \(given)")
        }
    }

    // The endpoint was moved while the editor was open: the address the editor opened with is now another one, and the
    // one it moved to is the saved one. Put back as it was, a blank field keeps the key again.
    guard let moved = try? JSONDecoder().decode(EndpointConfig.self, from: Data(#"{"id":"custom-box","name":"Box","baseUrl":"\#(other)","api":"\#(chat)","models":[{"id":"plain"}]}"#.utf8)) else {
        fail("key field: cannot read an endpoint moved while the editor was open")
    }
    guard field(moved, home).notice?.contains("not carried over") == true, field(moved, other).notice == nil,
          field(moved, other).prompt == field(plain, home).prompt else {
        fail("key field: an endpoint moved while the editor was open reads as \(field(moved, home)) and \(field(moved, other))")
    }

    // Addresses are told apart as the engine tells them, byte by byte: an accented letter is not a letter and its accent.
    guard !EndpointAddress.same("http://host.invalid/\u{E9}", "http://host.invalid/e\u{301}"),
          !EndpointKeyField.isGiven(" \n"), EndpointKeyField.isGiven(" x ") else {
        fail("key field: an address or a key is not read as the engine reads it")
    }
    guard EndpointKeyField.fetchNote.contains("never the saved one"), EndpointKeyField.fetchNote.contains("without a key") else {
        fail("key field: fetching says \(EndpointKeyField.fetchNote)")
    }
    print("pi2-client-check: a blank key field keeps the saved key only at the saved address and API style, and is refused for a move known to need the key")
    checkEndpointTypedKey(home: home, other: other, chat: chat)
}

/// A key typed in the editor goes only to the address and API style shown as it was typed (#1747): a change of either
/// clears it and says so, the same address written otherwise does not, and opening the editor clears and says nothing.
private func checkEndpointTypedKey(home: String, other: String, chat: String) {
    func at(_ address: String, _ api: String = "openai-completions") -> EndpointDestination { EndpointDestination(baseUrl: address, api: api) }

    // The editor opens with empty fields, then fills in the endpoint's.
    var opened = EndpointTypedKey()
    opened.moved(to: at(home))
    guard opened.text.isEmpty, !opened.cleared, opened.given(for: at(home)).isEmpty else {
        fail("typed key: opening the editor cleared a key or said so: \(opened)")
    }

    var typed = EndpointTypedKey()
    typed.type("fixture", for: at(home))
    for same in [home, " \(home)//\n", "\u{FEFF}\(home)/"] {
        typed.moved(to: at(same))
        guard typed.text == "fixture", !typed.cleared, typed.given(for: at(same)) == "fixture" else {
            fail("typed key: the same address written \(same.debugDescription) cleared it")
        }
    }

    // Another address or API style: not given for it even before it is cleared, then cleared, and not brought back.
    for elsewhere in [at(other), at("\(home)/x"), at(""), at(home, "openai-responses"), at(home, "anthropic-messages")] {
        var key = typed
        key.type("fixture", for: elsewhere)
        guard key.given(for: elsewhere).isEmpty else { fail("typed key: given for \(elsewhere), which it was not typed for") }
        key.moved(to: elsewhere)
        guard key.text.isEmpty, key.cleared, key.given(for: elsewhere).isEmpty else { fail("typed key: not cleared for \(elsewhere)") }
        key.type("", for: elsewhere)
        key.moved(to: at(home))
        guard key.cleared, key.given(for: at(home)).isEmpty else { fail("typed key: brought back, or no longer said to be cleared, after \(elsewhere)") }
        key.type("again", for: at(home))
        guard !key.cleared, key.given(for: at(home)) == "again", key.given(for: elsewhere).isEmpty else {
            fail("typed key: one entered again after \(elsewhere) is not used, or is still said to be cleared")
        }
    }

    // White space is no key, so nothing is said of it.
    var blank = EndpointTypedKey()
    blank.type(" ", for: at(home))
    blank.moved(to: at(other))
    guard blank.text.isEmpty, !blank.cleared, EndpointKeyField.clearedNote.contains("enter it again"),
          EndpointAddress.same("\(home)/\u{600}", "\(home)/\u{600}/") else {
        fail("typed key: white space was said to be a key, or a slash at the end is not cut as the engine cuts it")
    }
    print("pi2-client-check: a typed endpoint key is cleared, and said to be, when the address or API style changes, and never when the editor opens")
}

/// Enter Token… (#1747): offered only for a server at a URL the engine marked, and it sends one `mcp.save` for that server
/// with its id, name, address and on or off exactly as listed, and the token; nothing when the token is blank, or when
/// the engine no longer lists exactly one row under the id as it was when the sheet opened.
private func checkTokenEntry(event: (String, String) -> [McpServer], servers: (String) -> [McpServer], http: String) {
    func json(_ request: Result<[String: Any], McpTokenEntry.Refusal>) -> String {
        switch request {
        case .failure(let refusal): return "refused: \(refusal)"
        case .success(let params):
            guard let data = try? JSONSerialization.data(withJSONObject: params, options: [.sortedKeys]) else { fail("token entry: not JSON") }
            return String(decoding: data, as: UTF8.self)
        }
    }
    let marked = event(#","tokenNeedsEntry":true"#, #","tokenNeedsEntry":true,"variablesUnconfirmed":true"#)
    guard McpTokenEntry(event("", "")[0]) == nil, McpTokenEntry(event(#","tokenNeedsEntry":false"#, "")[0]) == nil,
          McpTokenEntry(marked[1]) == nil, let entry = McpTokenEntry(marked[0]) else {
        fail("token entry: offered for a server that is not marked, or one run as a program, or not for a marked one")
    }
    // The full address, as listed, and the request with nothing but what the save needs.
    let sent = json(entry.request(token: " tok ", servers: marked))
    guard entry.url == "https://mcp.example.invalid/mcp",
          sent == #"{"enabled":true,"id":"web","name":"Web","token":" tok ","transport":"http","url":"https:\/\/mcp.example.invalid\/mcp"}"# else {
        fail("token entry: sent \(sent) for \(entry)")
    }
    // A server switched off stays off.
    let off = http.replacingOccurrences(of: #""enabled":true"#, with: #""enabled":false"#) + #","tokenNeedsEntry":true"#
    let offServers = servers(#"{"servers":[\#(off)}]}"#)
    guard let offEntry = McpTokenEntry(offServers[0]), json(offEntry.request(token: "tok", servers: offServers)).contains(#""enabled":false"#) else {
        fail("token entry: a server switched off was not kept off")
    }
    // Nothing goes for a blank token, a row gone, twice, renamed, moved, switched, or no longer marked; or with no
    // word of whether it is on, which an engine that marks always sends.
    let other = event(#","tokenNeedsEntry":true"#, "")
    let changed: [(String, [McpServer])] = [
        ("gone", [other[1]]),
        ("twice", marked + [marked[0]]),
        ("renamed", servers(#"{"servers":[\#(http.replacingOccurrences(of: #""name":"Web""#, with: #""name":"Web 2""#)),"tokenNeedsEntry":true}]}"#)),
        ("moved", servers(#"{"servers":[\#(http.replacingOccurrences(of: "/mcp\"", with: "/mcp/\"")),"tokenNeedsEntry":true}]}"#)),
        ("switched off", offServers),
        ("unmarked", event("", "")),
        ("no word of on", servers(#"{"servers":[\#(http.replacingOccurrences(of: #""enabled":true,"#, with: "")),"tokenNeedsEntry":true}]}"#)),
    ]
    for blank in ["", "  ", "\n\t"] where entry.request(token: blank, servers: marked).failureValue != .blank {
        fail("token entry: a blank token \(blank.debugDescription) gave \(json(entry.request(token: blank, servers: marked)))")
    }
    for (why, now) in changed where entry.request(token: "tok", servers: now).failureValue != .changed {
        fail("token entry: a server \(why) gave \(json(entry.request(token: "tok", servers: now)))")
    }
    guard McpTokenEntry.Refusal.changed.message.contains("nothing was sent"), !McpTokenEntry.isGiven(" \n"), McpTokenEntry.isGiven("x") else {
        fail("token entry: refusals are not said as they should be")
    }
    // Restored with no token listed (tokenMayNeedEntry): offered too, the same save for the same server, said as not
    // known, never as a token kept; on a program, or said false, nothing. Both marks: said as the one listed.
    let unknown = event(#","tokenMayNeedEntry":true"#, #","tokenMayNeedEntry":true"#)
    guard let maybe = McpTokenEntry(unknown[0]), maybe == entry, McpTokenEntry(unknown[1]) == nil, unknown[1].entryNotice == nil,
          let said = unknown[0].entryNotice, said.contains("If the server needs one"), said.contains("Enter Token…"), said.contains("cannot tell whether"),
          // Also a restore at the same address whose index lists none: whether one is kept at all is not known.
          said.contains("whether one is kept for it"),
          !said.contains("Its token is not sent"), unknown[0].variablesNotice == nil,
          json(maybe.request(token: " tok ", servers: unknown)) == sent,
          McpTokenEntry(event(#","tokenMayNeedEntry":false"#, "")[0]) == nil,
          event(#","tokenNeedsEntry":true,"tokenMayNeedEntry":true"#, "")[0].entryNotice == marked[0].entryNotice else {
        fail("token entry: a restored server with no token listed reads as \(String(describing: unknown[0].entryNotice))")
    }
    // Switched off, it stays off; and nothing goes once the engine no longer says it, or for a blank token.
    let offUnknown = servers(#"{"servers":[\#(http.replacingOccurrences(of: #""enabled":true"#, with: #""enabled":false"#)),"tokenMayNeedEntry":true}]}"#)
    guard let offMaybe = McpTokenEntry(offUnknown[0]), json(offMaybe.request(token: "tok", servers: offUnknown)).contains(#""enabled":false"#),
          maybe.request(token: "tok", servers: event("", "")).failureValue == .changed,
          maybe.request(token: " ", servers: unknown).failureValue == .blank else {
        fail("token entry: a restored server switched off, no longer said, or given a blank token was not refused or kept off")
    }
    print("pi2-client-check: Enter Token… sends one save for the marked server as listed, never for a blank token or a server changed meanwhile")
    print("pi2-client-check: a restored server at a URL with no token listed is offered Enter Token… in case it needs one, said as not known")
}

private extension Result {
    var failureValue: Failure? {
        if case .failure(let failure) = self { return failure }
        return nil
    }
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
