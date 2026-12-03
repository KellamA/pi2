import EngineKit
import Foundation
import PiModels

// What the client reads of a side chat (docs/projects.md, 6.7 and 4.3, #1271), from events that carry it, played to the
// client itself: a side chat put away among the `library` event's archived rows with `sideChat`, an open conversation's
// state with `sideChat`, and `usage`'s `projects` with the side chat's part of a project's day. The recorded session was
// made before the side chat, so these lines are written here as the contract gives them. And what Send to the
// Orchestrator sends of each kind of message (`SideChatSend`), and what a side chat's page is told (`Names.sideChat`).

@MainActor
func checkSideChat() async {
    let session = EngineSession<NoDraft>()
    let transport = Loopback()
    session.connect(transport)
    session.openConversation(31)
    let lines = [
        #"{"event":"library","conversations":[],"archived":[{"id":30,"title":"Side chat","archivedAt":1795378188000,"agentId":null,"subChats":0,"parent":null,"parentTitle":null,"chat":false,"projectId":null,"sideChat":{"projectId":"p-1"}},{"id":12,"title":"Old work","archivedAt":1795378188000,"agentId":"atlas","subChats":0,"parent":null,"parentTitle":null,"chat":false,"projectId":"p-1"}],"autoArchiveDays":null}"#,
        #"{"event":"usage","models":[],"agents":[],"chats":{"cost":0,"tokens":0},"projects":[{"id":"p-1","today":{"cost":0.5,"tokens":9000},"sideChat":{"cost":0.125,"tokens":2000}},{"id":"p-2","today":{"cost":0,"tokens":10}}],"conversations":[],"total":{"cost":0.5,"tokens":9010},"today":{"cost":0.5,"tokens":9010},"days":[],"budget":{"daily":null},"overBudget":false}"#,
        #"{"event":"conversation","id":31,"reset":true,"items":[],"state":{"busy":false,"partial":null,"retry":null,"tools":[],"failure":null,"usage":{"cost":0,"tokens":0},"context":{"used":0,"window":128000},"compacting":false,"compactionError":null,"title":"Side chat","chat":false,"archived":false,"queued":[],"agent":{"model":{"provider":"demo","modelId":"demo-1"},"thinkingLevel":null,"cwd":"/tmp","access":"read","agentId":null,"parent":null},"limitWait":null,"plan":null,"projectInstructions":null,"projectInstructionFiles":[],"setup":null,"local":null,"project":null,"sideChat":{"projectId":"p-1"}}}"#,
    ]
    for line in lines { transport.play(line) }
    for _ in 0..<20 { await Task.yield() }
    let put = session.archived.first { $0.id == 30 }
    if put?.sideChat != SideChatOf(projectId: "p-1") || put?.projectId != nil {
        fail("side chat: an archived side chat's row does not say whose it is (\(put.map(Dump.text) ?? "no row"))")
    }
    if session.archived.first(where: { $0.id == 12 })?.sideChat != nil { fail("side chat: an ordinary archived row reads as a side chat") }
    let projects = session.usage?.projects ?? []
    if projects.first(where: { $0.id == "p-1" })?.sideChat.map({ $0.cost == 0.125 && $0.tokens == 2000 }) != true {
        fail("side chat: usage's project row lost the side chat's part (\(Dump.text(projects)))")
    }
    if projects.first(where: { $0.id == "p-2" }).map({ $0.sideChat == nil }) != true { fail("side chat: a project row with no side chat's part reads one") }
    if session.open[31]?.state?.sideChat != SideChatOf(projectId: "p-1") {
        fail("side chat: a conversation's state does not say it is a side chat (\(session.open[31]?.state.map(Dump.text) ?? "no state"))")
    }

    // Send to the Orchestrator: the person's message as it is; an answer, the whole turn it ends, under its heading.
    func item(_ id: Int, _ kind: String, _ text: String) -> Item {
        try! JSONDecoder().decode(Item.self, from: Data(#"{"id":\#(id),"kind":"\#(kind)","text":\#(Dump.quoted(text))}"#.utf8))
    }
    let items = [
        // The brief, as the engine's transcript gives it (sidechat.ts, `sideChatItem`).
        item(1, "marker", "pi² told the side chat how the project stands (21:55)"),
        item(2, "user", "What is #1264 waiting on?"),
        item(3, "assistant", "Let me look."),
        item(4, "tool", "the work list"),
        item(5, "assistant", ""),
        item(6, "assistant", "It waits on review."),
        item(7, "user", "   "),
    ]
    let sends: [(Int, String?, String)] = [
        (2, "What is #1264 waiting on?", "the person's message"),
        (6, "From the side chat:\n\nLet me look.\n\nIt waits on review.", "an answer, its whole turn"),
        (3, "From the side chat:\n\nLet me look.\n\nIt waits on review.", "an answer from its turn's first part"),
        (1, nil, "the brief"),
        (4, nil, "a tool's result"),
        (7, nil, "a message with no words"),
        (99, nil, "an entry that is not there"),
    ]
    for (entry, want, what) in sends where SideChatSend.text(for: entry, in: items) != want {
        fail("side chat: Send to the Orchestrator for \(what) sends \(SideChatSend.text(for: entry, in: items).map(Dump.quoted) ?? "nothing")")
    }

    // A side chat's page is told it may send, and which were sent; any other page is told nothing of it.
    var feed = TranscriptFeed()
    let names = TranscriptFeed.Names(conversationId: 31, agentName: "", mcp: [:], agents: [], apps: [:], sideChat: TranscriptFeed.SideChatMarks(canSend: true, sent: [2]))
    let told = feed.update(items: [], state: nil, inbox: [], names: names, palette: [:]).flatMap(TranscriptFeed.json) ?? ""
    if !told.contains(#""sideChat":{"canSend":true,"sent":[2]}"#) { fail("side chat: the page is not told it shows a side chat (\(told.prefix(300)))") }
    var plain = TranscriptFeed()
    let other = plain.update(items: [], state: nil, inbox: [], names: TranscriptFeed.Names(conversationId: 9, agentName: "Ada", mcp: [:], agents: [], apps: [:]), palette: [:]).flatMap(TranscriptFeed.json) ?? ""
    if other.contains("sideChat") { fail("side chat: another conversation's page is told of a side chat") }
    print("pi2-client-check: a side chat's archived row, state and spend are read, and Send to the Orchestrator sends what 6.7 says")
}
