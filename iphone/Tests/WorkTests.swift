import EngineKit
import Foundation
import PiModels
import Testing
@testable import pi2

/// A project's work on the phone (#694): what the Work screens read of the engine's state, as the Mac's Work tab reads
/// the `work` and `github` events, and the requests they send, each as the Mac app makes it.
@MainActor
struct WorkTests {
    /// Waits for `condition`, polling, for at most `seconds`.
    private func eventually(_ seconds: Double = 30, _ condition: () -> Bool) async throws -> Bool {
        let end = Date(timeIntervalSinceNow: seconds)
        while !condition() {
            if Date() > end { return false }
            try await Task.sleep(for: .milliseconds(20))
        }
        return true
    }

    private func replaySession() async throws -> AppSession {
        let session = AppSession()
        session.start(try #require(ReplayTransport.recording()), as: .connected(.home))
        #expect(try await eventually {
            session.engine.projects.count == 2 && session.engine.extras["work"] != nil && !session.engine.allAgents.isEmpty
        })
        return session
    }

    private func json(_ text: String) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
    }

    @Test func readsTheRecordedWorkAsTheMacDoes() async throws {
        let session = try await replaySession()
        let engine = session.engine
        let project = try #require(engine.projects.first { $0.name == "Demo project" })
        #expect(engine.workProject(project.id) == project)
        #expect(engine.workProject("no-such-project") == nil)

        // The recording settles on its last `work` event: the list pi² keeps, every state of the table in it.
        #expect(try await eventually { engine.workListing(project).item(4)?.state == "blocked" })
        let listing = engine.workListing(project)
        #expect(listing.source == .kept)
        #expect(listing.arrived && !listing.firstRead && !listing.troubled)
        #expect(listing.items.map(\.id).sorted() == [1, 2, 3, 4, 5, 6])
        #expect(listing.sections(.open).map(\.id) == ["open", "in_progress", "waiting", "blocked"])
        #expect(listing.sections(.waiting).map(\.id) == ["waiting", "blocked"])
        #expect(listing.sections(.done).map(\.id) == ["done", "dropped"])
        #expect(listing.count(.open) == 4)

        let waiting = try #require(listing.item(3))
        #expect(waiting.title == "Confirm the walkthrough date")
        #expect(waiting.held && !waiting.givable && !waiting.closed)
        #expect(waiting.holderConversation == 17)
        #expect(engine.agent(waiting.holderAgentId)?.name == "Atlas")
        #expect(waiting.notes.map(\.text) == ["Waiting on the walkthrough date."])
        #expect(engine.agent(waiting.notes.first?.agentId)?.name == "Atlas")
        #expect(try #require(listing.item(1)).givable)
        #expect(try #require(listing.item(5)).result == "The notes are ready to share.")

        // Work is given to the project's workers, not its orchestrator, in the order the Agents tab shows them.
        let agents = engine.workAgents(project)
        #expect(agents.map(\.name) == ["Atlas", "Forge", "Scout", "Beacon"])
        #expect(!agents.contains { $0.id == project.orchestratorId })
        #expect(agents.allSatisfy { $0.projectId == project.id })
    }

    @Test func aRepositorysIssuesAndPullRequestsReadAsTheMacs() throws {
        let now = Date(timeIntervalSince1970: 1_795_359_600)
        let ms = now.timeIntervalSince1970 * 1000
        let event = try json("""
            {"projects": {"p-1": {"state": "ok", "readAt": \(ms - 180_000), "reading": true, "error": null,
              "issues": [
                {"id": 7, "title": "Open one", "text": "", "state": "open", "tier": 4, "takenBy": null, "notes": [], "updatedAt": \(ms - 60_000)},
                {"id": 8, "title": "Newer open one", "text": "", "state": "open", "takenBy": null, "notes": [], "updatedAt": \(ms - 1000)},
                {"id": 9, "title": "Held", "state": "in_progress", "takenBy": {"agentId": "forge", "conversationId": 21}, "notes": [], "updatedAt": \(ms)},
                {"id": 3, "title": "Closed", "state": "done", "takenBy": null, "notes": [], "result": "Shipped.", "updatedAt": \(ms), "partial": true}],
              "pulls": [
                {"number": 12, "title": "Ready", "state": "open", "draft": false, "checks": "passing", "failingChecks": [], "mergeable": "yes",
                 "findings": [{"agentName": "Scout", "verdict": "changes", "at": \(ms - 9000), "url": "", "text": ""},
                              {"agentName": "Reviewer", "verdict": "approve", "at": \(ms - 1000), "url": "", "text": ""}], "work": 7},
                {"number": 14, "title": "Failing", "state": "open", "draft": false, "checks": "failing",
                 "failingChecks": [{"name": "engine", "url": ""}, {"name": "app", "url": ""}], "mergeable": "yes", "findings": []},
                {"number": 10, "title": "Merged", "state": "merged", "draft": false, "checks": "passing", "failingChecks": [], "mergeable": "unknown", "findings": []}],
              "unknown": [{"intent": "merge:12", "summary": "merging pull request #12", "at": \(ms - 600_000)}]}}}
            """)
        let listing = WorkListing.github(event, project: "p-1", repository: "octo/sample")
        #expect(listing.onGitHub && listing.noun == "issue" && listing.noteWord == "comment")
        #expect(!listing.firstRead && !listing.troubled && listing.reading)
        #expect(listing.readAt == now.addingTimeInterval(-180))

        // The open pull requests first, newest first; the open issues by state, newest-changed first; what was merged or
        // closed after the closed work.
        let open = listing.sections(.open)
        #expect(open.map(\.id) == ["pulls", "open", "in_progress"])
        #expect(open[0].rows.map(\.id) == ["pull:14", "pull:12"])
        #expect(open[1].rows.map(\.id) == ["item:8", "item:7"])
        #expect(listing.sections(.done).map(\.id) == ["done", "closedPulls"])
        #expect(listing.sections(.waiting).isEmpty)

        let ready = try #require(listing.pulls.first { $0.number == 12 })
        #expect(ready.newestFinding?.agentName == "Reviewer")
        #expect(ready.standing == "ready")
        #expect(ready.checksWords == "Checks passing")
        #expect(ready.work == 7)
        let failing = try #require(listing.pulls.first { $0.number == 14 })
        #expect(failing.standing == "checks failing")
        #expect(failing.checksWords == "2 checks failing")
        #expect(try #require(listing.pulls.first { $0.number == 10 }).standing == "merged")
        #expect(GitHubPull.verdictWords("changes") == "asked for changes")

        #expect(listing.unknown.map(\.summary) == ["merging pull request #12"])
        #expect(try #require(listing.item(3)).partial)
        #expect(try #require(listing.item(7)).tier == 4)
        #expect(try #require(listing.item(7)).tierLabel == "Tier 4")
    }

    @Test func gitHubOutOfReachKeepsTheLastReadAndSaysWhy() throws {
        let now = Date(timeIntervalSince1970: 1_795_359_600)
        let ms = now.timeIntervalSince1970 * 1000
        func listing(_ state: String, readAt: Double?, error: String? = nil) throws -> WorkListing {
            let value: [String: Any] = ["projects": ["p-1": [
                "state": state, "readAt": readAt.map { $0 as Any } ?? NSNull(), "error": error.map { $0 as Any } ?? NSNull(),
                "issues": [], "pulls": [],
            ]]]
            let event = try JSONDecoder().decode(JSONValue.self, from: JSONSerialization.data(withJSONObject: value))
            return WorkListing.github(event, project: "p-1", repository: "octo/sample")
        }
        let signedOut = try listing("signed_out", readAt: ms - 7_200_000)
        #expect(signedOut.troubled && !signedOut.firstRead)
        #expect(signedOut.troubleWords(now: now) == "gh is not signed in to GitHub on the Mac. The last read, 2 h ago, is below; nothing here can change until it is.")
        let missing = try listing("signed_out", readAt: nil, error: "gh: command not found")
        // Nothing read, and GitHub out of reach: the list shows, empty, under the words, as on the Mac.
        #expect(!missing.firstRead && missing.items.isEmpty)
        #expect(missing.troubleWords(now: now)?.hasPrefix("GitHub's command-line tool gh is not installed on the Mac. Nothing has been read yet") == true)
        #expect(try listing("unreachable", readAt: ms).troubleWords(now: now)?.hasPrefix("GitHub cannot be reached.") == true)
        #expect(try listing("rate_limited", readAt: ms).troubleWords(now: now)?.hasPrefix("GitHub's rate limit is reached.") == true)

        // The first read under way, and the event not come at all, both show the frame and a wait.
        let first = try listing("loading", readAt: nil)
        #expect(first.firstRead && !first.troubled && first.troubleWords() == nil)
        #expect(WorkListing.github(nil, project: "p-1", repository: "octo/sample").firstRead)
        #expect(WorkListing.kept(nil, project: "p-1").firstRead)
        // A project the `work` event does not name has nothing yet: an empty list, not a wait.
        let none = WorkListing.kept(try json(#"{"projects": {}}"#), project: "p-1")
        #expect(!none.firstRead && none.items.isEmpty && none.sections(.open).isEmpty)
    }

    /// Found against a copy (#694's second part): an issue's screen asked `github.show` as it opened, while the app still
    /// showed the store's last state (refused there as "Your Mac can't be reached"), and again for every issue read over a
    /// minute before, which the engine then took from the Mac alone. Since #1363 a phone may send it, 30 a minute; the
    /// screen still asks only on the channel, only for what the list holds briefly or not at all, and says the Mac's
    /// words where the text would be when it did not read one.
    @Test func anIssueIsReadWholeOnlyOnTheChannelAndOnlyWhenTheListHoldsLess() throws {
        let ms = Date().timeIntervalSince1970 * 1000
        let event = try json("""
            {"projects": {"p-1": {"state": "ok", "readAt": \(ms - 3_600_000), "reading": false, "error": null,
              "issues": [
                {"id": 2, "title": "Whole", "text": "Read whole.", "state": "open", "takenBy": null, "notes": [], "updatedAt": \(ms)},
                {"id": 3, "title": "Brief", "state": "done", "takenBy": null, "notes": [], "updatedAt": \(ms), "partial": true}],
              "pulls": []}}}
            """)
        let listing = WorkListing.github(event, project: "p-1", repository: "example/widgets")
        // Whole, even read an hour ago: nothing to ask.
        #expect(!WorkItemScreen.wantsWholeRead(listing, itemID: 2, live: true))
        // Brief, or not in the list: asked, but only on the channel.
        #expect(WorkItemScreen.wantsWholeRead(listing, itemID: 3, live: true))
        #expect(WorkItemScreen.wantsWholeRead(listing, itemID: 40, live: true))
        #expect(!WorkItemScreen.wantsWholeRead(listing, itemID: 3, live: false))
        // Nothing read yet, or the list pi² keeps: nothing to ask either.
        #expect(!WorkItemScreen.wantsWholeRead(.github(nil, project: "p-1", repository: "example/widgets"), itemID: 3, live: true))
        #expect(!WorkItemScreen.wantsWholeRead(.kept(try json(#"{"projects": {}}"#), project: "p-1"), itemID: 3, live: true))

        #expect(WorkItemScreen.unreadWords("This phone asked for more than 30 issues or pull requests in a minute. Wait a minute, then try again.\n") ==
            "Its text and comments were not read for this iPhone. Your Mac answered: “This phone asked for more than 30 issues or pull requests in a minute. Wait a minute, then try again.” You can also read it on GitHub or on your Mac.")
    }

    @Test func tryAgainReadsTheSameIssueAfterARefusal() async throws {
        let words = "Your Mac cannot reach GitHub now. Try again later."
        let transport = WorkRecordingTransport(refusal: words)
        let session = AppSession()
        session.start(transport, as: .connected(.home))
        #expect(try await eventually { session.engine.status == .connected })

        var reads = WorkWholeReads()
        #expect(reads.request(project: "p-1", item: 3, retry: true) == nil)
        let opened = try #require(reads.request(project: "p-1", item: 3, retry: false))
        let refused = await opened(session.engine)
        #expect(refused == words)
        reads.took(refused, project: "p-1", item: 3, cancelled: false)
        #expect(reads.request(project: "p-1", item: 3, retry: false) == nil)
        #expect(reads.request(project: "p-2", item: 3, retry: true) == nil)
        #expect(reads.request(project: "p-1", item: 4, retry: true) == nil)
        let retry = try #require(reads.request(project: "p-1", item: 3, retry: true))
        #expect(await retry(session.engine) == words)
        #expect(transport.sent.map(\.method) == ["github.show", "github.show"])
        for request in transport.sent {
            #expect(Set(request.params.keys) == ["projectId", "number"])
            #expect(request.params["projectId"] as? String == "p-1")
            #expect(request.params["number"] as? Int == 3)
        }
    }

    @Test func aChangeOnItsWayShowsAtOnce() throws {
        let item = try #require(WorkPiece(try json("""
            {"id": 4, "title": "Held", "text": "", "state": "waiting", "takenBy": {"agentId": "forge", "conversationId": 23}, "notes": []}
            """)))
        let closing = item.showing(.of("close", as: "dropped"))
        #expect(closing.state == "dropped" && closing.holderAgentId == nil && closing.holderConversation == nil)
        #expect(WorkChange.of("close").state == "done")
        #expect(item.showing(.of("resume")).state == "in_progress")
        #expect(item.showing(.of("resume")).holderAgentId == "forge")
        #expect(item.showing(.of("note")) == item)
        let giving = item.showing(WorkChange(word: "Giving to Atlas", state: "in_progress", holderAgentId: "atlas"))
        #expect(giving.state == "in_progress" && giving.holderAgentId == "atlas" && giving.holderConversation == nil)
        #expect(WorkPiece(try json(#"{"id": 1}"#)) == nil)
        #expect(WorkState.name("in_progress") == "In progress")
        #expect(WorkState.name("someday") == "someday")
    }

    @Test func requestsAreTheMacsAndARefusalIsSaid() async throws {
        let transport = WorkRecordingTransport(refusal: "Refused for the test.")
        let session = AppSession()
        session.start(transport, as: .connected(.home))
        let engine = session.engine
        #expect(try await eventually { engine.status == .connected })

        #expect(await WorkRequests.create(engine, project: "p-1", title: "File it", text: "Why") == "Refused for the test.")
        #expect(await WorkRequests.act(engine, project: "p-1", item: 3, "close", ["as": "dropped"]) == "Refused for the test.")
        #expect(await WorkRequests.act(engine, project: "p-1", item: 3, "classify", WorkItemScreen.tierParameters(nil)) == "Refused for the test.")
        #expect(await WorkRequests.assign(engine, project: "p-1", item: 1, agent: "atlas") == .refused("Refused for the test."))
        #expect(await WorkRequests.refresh(engine, project: "p-1") == "Refused for the test.")
        #expect(await WorkRequests.show(engine, project: "p-1", number: 600) == "Refused for the test.")
        #expect(await WorkRequests.settle(engine, project: "p-1", intent: "merge:12", happened: false) == "Refused for the test.")

        let sent = transport.sent
        #expect(sent.map(\.method) == ["work.create", "work.act", "work.act", "work.act", "github.refresh", "github.show", "github.settle"])
        #expect(sent[0].params["projectId"] as? String == "p-1")
        #expect(sent[0].params["title"] as? String == "File it")
        #expect(sent[0].params["text"] as? String == "Why")
        #expect(sent[1].params["id"] as? Int == 3)
        #expect(sent[1].params["action"] as? String == "close")
        #expect(sent[1].params["as"] as? String == "dropped")
        #expect(sent[2].params["tier"] is NSNull)
        #expect(sent[3].params["action"] as? String == "assign")
        #expect(sent[3].params["agentId"] as? String == "atlas")
        // No folder of its own: the engine gives the same default an agent's `assign` gets, as from the Mac's Give.
        #expect(sent[3].params["worktree"] == nil && sent[3].params["confirmLimit"] == nil)
        #expect(sent[5].params["number"] as? Int == 600)
        // By the project and the number alone, the two the engine's row takes from a phone (#1363).
        #expect(Set(sent[5].params.keys) == ["projectId", "number"])
        #expect(sent[6].params["intent"] as? String == "merge:12")
        #expect(sent[6].params["happened"] as? Bool == false)

        // Taken, each answers nil.
        transport.refusal = nil
        #expect(await WorkRequests.create(engine, project: "p-1", title: "File it", text: "") == nil)
        #expect(await WorkRequests.assign(engine, project: "p-1", item: 1, agent: "atlas") == .given)
    }

    @Test func aStartPastTheLimitIsHeldThenConfirmedOnce() async throws {
        let transport = WorkRecordingTransport(refusal: "Starting it goes past the project's daily spending limit.",
                                               data: ["limit": ["id": "reading-7", "limit": "dailySpend", "reason": "$5.10 of $5.00 spent"]])
        let session = AppSession()
        session.start(transport, as: .connected(.home))
        let engine = session.engine
        #expect(try await eventually { engine.status == .connected })
        let item = try #require(WorkPiece(try json(#"{"id": 1, "title": "Write the release checklist", "state": "open", "notes": []}"#)))
        let agent = try JSONDecoder().decode(AgentProfile.self, from: Data(#"""
            {"id": "atlas", "name": "Atlas", "description": "", "color": "blue", "instructions": "", "access": "full", "delegates": [], "createdAt": 0}
            """#.utf8))

        let desk = WorkDesk()
        await desk.assign(engine, project: "p-1", item: item, to: agent)
        let held = try #require(desk.held)
        #expect(held.limit.id == "reading-7")
        #expect(held.limit.name == "daily spending limit")
        #expect(held.title == "Past the project's daily spending limit")
        #expect(held.message == "Starting Atlas on “Write the release checklist” goes past it: $5.10 of $5.00 spent. Work already running carries on. Start it anyway?")
        #expect(desk.problem == nil)
        #expect(desk.pending.isEmpty)

        // Start Anyway confirms that one reading, and the engine takes it.
        transport.refusal = nil
        await desk.assign(engine, project: "p-1", item: item, to: agent, confirming: held.limit)
        #expect(transport.sent.last?.params["confirmLimit"] as? String == "reading-7")
        #expect(desk.held == nil && desk.problem == nil)

        // Any other refusal is said, and the piece is as it was.
        transport.refusal = "Atlas is busy."
        transport.data = nil
        #expect(await desk.act(engine, project: "p-1", item: item, "release") == false)
        #expect(desk.problem == "Atlas is busy.")
        #expect(desk.pending.isEmpty)
        #expect(await desk.note(engine, project: "p-1", item: item, text: "A note") == "Atlas is busy.")
        #expect(desk.sending.isEmpty)
    }

    @Test func theWorkTabIsWatchedFromTheFirstScreenInToTheLastOut() async throws {
        let transport = WorkRecordingTransport(refusal: nil)
        let session = AppSession()
        session.start(transport, as: .connected(.home))
        let engine = session.engine
        #expect(try await eventually { engine.status == .connected })

        // The list, then a piece pushed over it, which appears before the list goes.
        WorkWatch.shows("w-1", engine: engine)
        WorkWatch.shows("w-1", engine: engine)
        WorkWatch.hides("w-1", engine: engine)
        #expect(HubTabWatch.shared.parameters["projectId"] as? String == "w-1")
        #expect(HubTabWatch.shared.parameters["tabs"] as? [String] == ["work"])
        WorkWatch.hides("w-1", engine: engine)
        WorkWatch.hides("w-1", engine: engine)
        #expect(HubTabWatch.shared.parameters["projectId"] is NSNull)
        #expect(try await eventually { transport.sent.count == 2 })
        #expect(transport.sent.map(\.method) == ["projects.watch", "projects.watch"])
        #expect(transport.sent.map { $0.params["tabs"] as? [String] } == [["work"], []])
    }

    /// #1363's security read: the Mac's words for an issue it did not read whole are kept by project and item, so a screen
    /// shown for another item, or the same number in another project, never shows them; a read cancelled leaves nothing.
    @Test func anIssuesUnreadWordsAreItsOwn() {
        var reads = WorkWholeReads()
        reads.took("GitHub did not answer your Mac clearly. Try again.", project: "p-1", item: 3, cancelled: false)
        #expect(reads.words(project: "p-1", item: 3) == "GitHub did not answer your Mac clearly. Try again.")
        #expect(reads.words(project: "p-1", item: 4) == nil, "another item")
        #expect(reads.words(project: "p-2", item: 3) == nil, "the same number in another project")
        reads.took("Your Mac cannot reach GitHub now. Try again later.", project: "p-1", item: 4, cancelled: true)
        #expect(reads.words(project: "p-1", item: 4) == nil, "a cancelled read's completion is not taken")
        reads.took(nil, project: "p-1", item: 3, cancelled: false)
        #expect(reads.words(project: "p-1", item: 3) == nil, "read whole at last: its words go")
    }

    /// #1363: a phone may have an issue read whole, by the project and its number alone. In the demo, Demo site's closed
    /// issue, listed in brief, is read whole into the listing, its text there, and the screen asks for it no more.
    @Test func theDemoReadsAClosedIssueWhole() async throws {
        let transport = try #require(DemoTransport.recorded())
        transport.world.pace = 0.02
        let session = AppSession()
        session.start(transport, as: .demo)
        let engine = session.engine
        #expect(try await eventually { engine.projects.contains { $0.name == "Demo site" } && engine.extras["github"] != nil })
        let site = try #require(engine.projects.first { $0.name == "Demo site" })
        let closed = try #require(engine.workListing(site).items.first { $0.partial })
        #expect(WorkItemScreen.wantsWholeRead(engine.workListing(site), itemID: closed.id, live: true))
        #expect(await WorkRequests.show(engine, project: site.id, number: closed.id) == nil)
        #expect(try await eventually { engine.workListing(site).item(closed.id)?.partial == false })
        let whole = try #require(engine.workListing(site).item(closed.id))
        #expect(!whole.text.isEmpty)
        #expect(!WorkItemScreen.wantsWholeRead(engine.workListing(site), itemID: closed.id, live: true))
        #expect(transport.world.asked.contains { $0.method == "github.show" && $0.refusal == nil })
        #expect(transport.world.unanswered.isEmpty)
    }

    @Test func theDemoFilesAndChangesWorkAsTheEngineDoes() async throws {
        let transport = try #require(DemoTransport.recorded())
        transport.world.pace = 0.02
        let session = AppSession()
        session.start(transport, as: .demo)
        let engine = session.engine
        #expect(try await eventually { !engine.projects.isEmpty && engine.extras["work"] != nil && !engine.allAgents.isEmpty })
        let project = try #require(engine.projects.first { $0.name == "Demo project" })
        let before = engine.workListing(project).items.count
        #expect(before > 0)

        // Filing adds an open piece, numbered after the last, and the `work` event brings it.
        #expect(await WorkRequests.create(engine, project: project.id, title: "  Check the walkthrough slides ", text: "Both decks.") == nil)
        #expect(try await eventually { engine.workListing(project).items.count == before + 1 })
        let filed = try #require(engine.workListing(project).items.max { $0.id < $1.id })
        #expect(filed.title == "Check the walkthrough slides" && filed.state == "open" && filed.text == "Both decks.")
        #expect(await WorkRequests.create(engine, project: project.id, title: " ", text: "") == "title must be 1 to 200 characters")

        // The person's actions, each from the states the table allows.
        #expect(await WorkRequests.act(engine, project: project.id, item: filed.id, "note", ["text": "Friday at ten."]) == nil)
        #expect(await WorkRequests.act(engine, project: project.id, item: filed.id, "classify", WorkItemScreen.tierParameters(2)) == nil)
        #expect(await WorkRequests.act(engine, project: project.id, item: filed.id, "resume") == "#\(filed.id) is open. Take or assign it first.")
        #expect(await WorkRequests.act(engine, project: project.id, item: filed.id, "close", ["as": "dropped"]) == nil)
        #expect(try await eventually { engine.workListing(project).item(filed.id)?.state == "dropped" })
        let dropped = try #require(engine.workListing(project).item(filed.id))
        #expect(dropped.notes.map(\.text) == ["Friday at ten."] && dropped.notes.first?.agentId == nil)
        #expect(dropped.tierLabel == "Tier 2")
        #expect(await WorkRequests.act(engine, project: project.id, item: filed.id, "close", ["as": "done"]) == "#\(filed.id) is dropped. Reopen it first.")
        #expect(await WorkRequests.act(engine, project: project.id, item: filed.id, "reopen") == nil)
        #expect(await WorkRequests.act(engine, project: project.id, item: 999, "note", ["text": "x"]) == "Unknown work item: #999")
        #expect(await WorkRequests.act(engine, project: project.id, item: filed.id, "take") == "The person cannot use take. Ask the agent holding the work, or use release or close.")

        // Held work goes back to open with nobody on it.
        let held = try #require(engine.workListing(project).items.first { $0.state == "waiting" })
        #expect(await WorkRequests.act(engine, project: project.id, item: held.id, "release") == nil)
        #expect(try await eventually { engine.workListing(project).item(held.id)?.state == "open" })
        #expect(engine.workListing(project).item(held.id)?.holderAgentId == nil)

        // Giving work to an agent starts it in a sub-chat, which the demo cannot make: it says so, and changes nothing.
        let agent = try #require(engine.workAgents(project).first)
        let given = await WorkRequests.assign(engine, project: project.id, item: filed.id, agent: agent.id)
        guard case .refused(let words) = given else { Issue.record("assign was not refused: \(given)"); return }
        #expect(words.hasPrefix("The demo does not start agents"))
        #expect(engine.workListing(project).item(filed.id)?.state == "open")

        // Watching the Work tab is answered, and everything the screens sent was.
        _ = try await engine.call("projects.watch", ["projectId": project.id, "tabs": ["work"]])
        #expect(transport.world.unanswered.isEmpty)
        #expect(DemoScript.answeredTwice.isEmpty)
    }

    @Test func difficultyTierReadingAndActions() throws {
        for tier in 1...4 {
            let item = try #require(WorkPiece(.object(["id": .number(1), "title": .string("Example"), "tier": .number(Double(tier))])))
            #expect(item.tierLabel == "Tier \(tier)")
            #expect(WorkItemScreen.tierParameters(item.tier)["tier"] as? Int == tier)
        }
        let oldItem: [String: JSONValue] = ["id": .number(1), "title": .string("Old issue"), "class": .string("cloud")]
        #expect(try #require(WorkPiece(.object(oldItem))).tierLabel == "No tier")
        for invalid in [JSONValue.null, .number(0), .number(5), .number(2.5), .string("2"), .bool(true)] {
            let item = try #require(WorkPiece(.object(oldItem.merging(["tier": invalid]) { _, new in new })))
            #expect(item.tierLabel == "No tier")
            #expect(WorkItemScreen.tierParameters(item.tier)["tier"] is NSNull)
        }
    }

    @Test func wordsReadAsTheMacs() {
        let now = Date(timeIntervalSince1970: 1_795_359_600)
        #expect(WorkTime.ago(now.addingTimeInterval(-20), now: now) == "just now")
        #expect(WorkTime.ago(now.addingTimeInterval(-300), now: now) == "5 min ago")
        #expect(WorkTime.ago(now.addingTimeInterval(-3 * 3600), now: now) == "3 h ago")
        #expect(WorkTime.ago(now.addingTimeInterval(-50 * 3600), now: now) == "2 d ago")
        #expect(WorkComposer.oneLine("  Two\nlines \n") == "Two lines")
        #expect(WorkFilter.allCases.map(\.name) == ["Open", "Waiting", "Done"])
        // Where a piece given on the Mac is worked on: its sub-chat, and the branch of the worktree made for it, on a
        // line of its own under the tag (a branch named after the title wrapped beside it, against a copy).
        #expect(WorkItemScreen.whereWorked(conversation: 166, branch: "work-1-widgets-wobble-on-narrow-screens")
            == "In sub-chat 166, on work-1-widgets-wobble-on-narrow-screens")
        #expect(WorkItemScreen.whereWorked(conversation: 17, branch: nil) == "In sub-chat 17")
    }
}

/// A stand-in for a Mac that keeps every request a Work screen sends it and answers each with `refusal` as the engine's
/// error (with `data` beside it, as a limit's refusal carries its reading), or with an empty result when it is nil.
@MainActor
final class WorkRecordingTransport: EngineTransport {
    struct Request {
        let method: String
        let params: [String: Any]
    }

    var refusal: String?
    var data: [String: Any]?
    private(set) var sent: [Request] = []
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?

    init(refusal: String?, data: [String: Any]? = nil) {
        self.refusal = refusal
        self.data = data
    }

    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
        self.handler = handler
        Task { @MainActor [weak self] in self?.handler?(.ready) }
    }

    func send(_ data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? Int, let method = object["method"] as? String else { return }
        // What the session says by itself on connecting, which no screen sends, is answered and not kept.
        if method != "conversations.shown" {
            sent.append(Request(method: method, params: object["params"] as? [String: Any] ?? [:]))
        }
        var answer: [String: Any] = ["id": id]
        if let refusal {
            answer["error"] = refusal
            if let data = self.data { answer["data"] = data }
        } else {
            answer["result"] = [String: Any]()
        }
        var line = (try? JSONSerialization.data(withJSONObject: answer)) ?? Data()
        line.append(0x0A)
        Task { @MainActor [weak self] in self?.handler?(.received(line)) }
    }

    func cancel() {
        handler = nil
    }
}
