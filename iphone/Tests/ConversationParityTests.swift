import EngineKit
import Foundation
import PiModels
import Testing
@testable import pi2

@MainActor
struct ConversationParityTests {
    @Test func handoffParametersMatchTheMacWithoutFolderOrConfirmation() {
        let toOrchestrator = ConversationHandoff.parameters(chat: 18, project: "p", otherAgent: nil, text: " \n ")
        #expect(Set(toOrchestrator.keys) == ["id", "projectId"])
        #expect(toOrchestrator["id"] as? Int == 18)
        #expect(toOrchestrator["projectId"] as? String == "p")
        let toAgent = ConversationHandoff.parameters(chat: 18, project: "p", otherAgent: "a", text: "  Start here.\n")
        #expect(Set(toAgent.keys) == ["id", "projectId", "agentId", "text"])
        #expect(toAgent["agentId"] as? String == "a")
        #expect(toAgent["text"] as? String == "Start here.")
    }

    @Test func unreachableHandoffDoesNotEvenAskTheCacheToWrite() async throws {
        let session = AppSession()
        var writes = 0
        let cache = CachedTransport(StateCache()) { _, _ in
            writes += 1
            return .kept("must not go to the Outbox")
        }
        session.start(cache, as: .outOfReach(lastSeen: nil))
        try await waitUntil { session.engine.status == .connected }
        #expect(ConversationHandoff.menuRefusal(on: .init(session: session, conversationID: 18)) == ConversationHandoff.unavailable)
        let result = await ConversationHandoff.send(on: .init(session: session, conversationID: 18), project: "p", otherAgent: nil, text: "Next")
        #expect(result == .refused(ConversationMenuRequests.notOnItsConnection))
        #expect(writes == 0)
        // Even a connection label changing before the client leaves its cache is not a live line.
        session.connection = .connected(.home)
        let racing = await ConversationHandoff.send(on: .init(session: session, conversationID: 18), project: "p", otherAgent: nil, text: "Next")
        #expect(racing == .refused(ConversationMenuRequests.notOnItsConnection))
        #expect(writes == 0)
    }

    @Test func menuHandoffAndFileAskTheConnectionItselfAtTheAction() async {
        let session = AppSession()
        let transport = ParityRecordingTransport()
        session.start(transport, as: .connected(.home))
        var attached = true
        let requests = ConversationMenuRequests(session: session, conversationID: 18, attachedNow: { attached })
        #expect(ConversationHandoff.menuRefusal(on: requests) != ConversationHandoff.unavailable)
        attached = false
        #expect(ConversationMenuRequests.channel(in: session) === transport, "the mirror still says connected")
        #expect(ConversationHandoff.menuRefusal(on: requests) == ConversationHandoff.unavailable)
        #expect(await ConversationHandoff.send(on: requests, project: "p", otherAgent: nil, text: "Next") == .refused(ConversationMenuRequests.notOnItsConnection))
        #expect(await fileMessage.deliver(on: requests) == .refused(AppShareSender.waitsForTheMac))
        #expect(transport.methods.isEmpty)

        // The file sender found it live, but the connection's own state changed by the time its call went.
        var looks = 0
        let goneAtSend = ConversationMenuRequests(session: session, conversationID: 18, attachedNow: {
            looks += 1
            return looks == 1
        })
        #expect(await fileMessage.deliver(on: goneAtSend) == .refused(AppShareSender.waitsForTheMac))
        #expect(transport.methods.isEmpty)
        attached = true
        #expect(await ConversationHandoff.send(on: requests, project: "p", otherAgent: nil, text: "Next") == .opened(27))
        #expect(await fileMessage.deliver(on: requests) == .sent)
        #expect(transport.methods == ["chat.continueWithAgent", "submit"])
    }

    @Test func anOpenHandoffCannotMoveToAReplacementConnection() async {
        let session = AppSession()
        let original = ParityRecordingTransport(), replacement = ParityRecordingTransport()
        session.start(original, as: .connected(.home))
        let openedOn = ConversationMenuRequests(session: session, conversationID: 18)
        session.start(replacement, as: .connected(.home))
        #expect(ConversationHandoff.menuRefusal(on: openedOn) == ConversationHandoff.unavailable)
        #expect(await ConversationHandoff.send(on: openedOn, project: "p", otherAgent: nil, text: "Next") == .refused(ConversationMenuRequests.notOnItsConnection))
        #expect(await fileMessage.deliver(on: openedOn) == .refused(AppShareSender.waitsForTheMac))
        #expect(original.methods.isEmpty && replacement.methods.isEmpty)
    }

    @Test func archivedChatLikeTheMacNeedsItsLoadedTranscript() async throws {
        let demo = try #require(DemoTransport.recorded())
        defer { demo.cancel() }
        let world = demo.world
        let chat = DemoLibrary.makeChat(world)
        world.append([["id": world.newItemID(), "kind": "user", "text": "A chat to continue", "attachments": [], "images": 0]], to: chat) { _ in }
        DemoLibrary.touch(chat, title: "A chat to continue", world: world)
        let oldRow = try #require(DemoLibrary.row(chat, world: world))
        DemoLibrary.archive(chat, world: world)
        // The Archive has arrived but the old library entry is still visible. Its title is not enough to hand off.
        world.change("library") { library in
            library["conversations"] = [oldRow] + (library["conversations"] as? [[String: Any]] ?? [])
        }
        let session = AppSession()
        session.start(demo, as: .demo)
        try await waitUntil { session.engine.archived.contains { $0.id == chat } }
        let requests = ConversationMenuRequests(session: session, conversationID: chat)
        #expect(ConversationHandoff.menuRefusal(on: requests) != nil)
        session.engine.openConversation(chat)
        try await waitUntil { session.engine.open[chat]?.items.isEmpty == false }
        #expect(ConversationHandoff.menuRefusal(on: requests) == nil, "the Mac offers handoff from the header once the archived chat has loaded")
    }

    @Test(arguments: [true, false]) func endingTheSessionDismissesHandoffAndDropsLateNavigation(locked: Bool) throws {
        let requests = ConversationMenuRequests(session: AppSession(), conversationID: 18)
        var presentation = ConversationHandoffPresentation()
        presentation.show(on: requests, paired: true)
        let old = try #require(presentation.opening)
        // Ending the pairing can look open again: a phone with nothing paired has no Face ID gate.
        presentation.sessionChanged(open: !locked, paired: locked)
        #expect(presentation.opening == nil)
        presentation.finish(old.id, destination: 27, open: true, paired: true)
        #expect(presentation.takeDestination(open: true, paired: true) == nil)
        presentation.show(on: requests, paired: true)
        let new = try #require(presentation.opening)
        presentation.finish(old.id, destination: 28, open: true, paired: true)
        #expect(presentation.opening?.id == new.id)
        presentation.finish(new.id, destination: 29, open: true, paired: true)
        #expect(presentation.takeDestination(open: !locked, paired: locked) == nil)
    }

    @Test func lostHandoffReplyLocksContinueUntilEdited() async throws {
        let session = AppSession()
        let transport = HandoffWithoutReply()
        session.start(transport, as: .connected(.home))
        var submission: ConversationHandoff.Submission = .ready
        let started = submission.begin()
        #expect(started)
        #expect(!submission.canSend)
        let outcome = await ConversationHandoff.send(on: .init(session: session, conversationID: 18), project: "p", otherAgent: nil, text: "Next")
        #expect(outcome == .unconfirmed)
        submission.finished(outcome)
        #expect(submission.problem == "The chat may have gone to the agent. Check the project before continuing it again.")
        #expect(!submission.canSend)
        let repeated = submission.begin()
        #expect(!repeated)
        #expect(transport.handoffs == 1)
        submission.edited()
        #expect(submission.canSend)
        #expect(submission.problem == nil)
    }

    @Test func fileRowsStayReadableAndRemoveTheSelectedDuplicateByID() throws {
        let first = ShareAttachment.text(name: "Notes.txt", text: "First")
        let second = ShareAttachment.text(name: "Notes.txt", text: "Second")
        let last = ShareAttachment.text(name: "Plan.txt", text: "Last")
        var files = ConversationDraftFiles()
        files.append([first, second, last])
        let rowsDrawn = files.entries
        let firstRow = try #require(rowsDrawn.first)
        let secondRow = try #require(rowsDrawn.dropFirst().first)
        let lastRow = try #require(rowsDrawn.last)
        #expect(Set(rowsDrawn.map(\.id)).count == 3)
        files.remove(secondRow.id)
        #expect(files.entries.map(\.attachment) == [first, last])
        // SwiftUI may still draw the last row or run an old button after the array shrinks.
        #expect(lastRow.attachment == last)
        files.remove(secondRow.id)
        #expect(files.entries == [firstRow, lastRow])
        files.remove(lastRow.id)
        #expect(files.entries == [firstRow])
    }

    @Test func picturesOnlyUseTheirLimitAndNeverBuildAFileMessage() {
        var files = ConversationDraftFiles()
        let photo = ConversationPicture(name: "Photo", data: Data([1]), mimeType: "image/jpeg", thumbnail: Data())
        let pictures = ConversationPictures()
        pictures.restore([photo])
        #expect(files.photoRoom(photos: pictures.entries.count) == ConversationPictureLimits.count - 1)
        #expect(files.photoRoom(photos: ConversationPictureLimits.count) == 0)
        var ordinarySends: [[ConversationPicture]] = []
        var fileMessages: [ConversationFileMessage] = []
        let ordinary = { ordinarySends.append(pictures.ready) }
        let withFiles: ([ShareAttachment]) -> Void = { attachments in
            fileMessages.append(ConversationFileMessage(id: 42, text: "", files: attachments, photos: pictures.ready,
                                                        steer: false, tellWhenAnswered: false))
        }
        files.send(ordinary: ordinary, withFiles: withFiles)
        #expect(ordinarySends == [[photo]])
        #expect(fileMessages.isEmpty)
        let attachment = ShareAttachment.text(name: "Plan.txt", text: "Plan")
        files.append([attachment])
        #expect(files.photoRoom(photos: pictures.entries.count) == min(ConversationPictureLimits.count - 1, ShareLimits.attachments - 2))
        files.send(ordinary: ordinary, withFiles: withFiles)
        #expect(ordinarySends == [[photo]])
        #expect(fileMessages.map(\.draft.attachments) == [[attachment, .picture(name: photo.name, mimeType: photo.mimeType, data: photo.data)]])
    }

    @Test func filePickerMatchesSharedFileURLForContentsRefusalsAndCount() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let good = folder.appendingPathComponent("Notes.txt")
        let binary = folder.appendingPathComponent("Binary.bin")
        let tooBig = folder.appendingPathComponent("Too long.txt")
        let blank = folder.appendingPathComponent("Blank.txt")
        let pdf = folder.appendingPathComponent("Broken.pdf")
        try Data("One, two, three".utf8).write(to: good)
        try Data([0, 1, 2]).write(to: binary)
        try Data(repeating: 0x61, count: ShareLimits.textCharacters + 1).write(to: tooBig)
        try Data("   \n".utf8).write(to: blank)
        try Data("not a PDF".utf8).write(to: pdf)
        let picked = await ConversationFileSelection.read([good, binary, tooBig, blank, pdf], alreadyAttached: 0)
        let shared = ShareContent.prepare([good, binary, tooBig, blank, pdf].map { ShareItemLoader.read(file: $0) })
        #expect(picked.attachments == ShareMessage.compose(instructions: "", content: shared)?.attachments)
        #expect(picked.attachments == [.text(name: "Notes.txt", text: "One, two, three")])
        #expect(picked.problems == shared.problems)
        #expect(picked.problems.count == 4)
        let atCapacity = await ConversationFileSelection.read([good, good], alreadyAttached: ShareLimits.attachments - 1)
        let fullShare = ShareContent.prepare(Array(repeating: ShareItemLoader.read(file: good), count: ShareLimits.attachments + 1))
        #expect(atCapacity.attachments == picked.attachments)
        #expect(atCapacity.problems == fullShare.problems)
    }

    @Test func composerUsesSharePayloadAndCannotSendAFileToTheMailbox() async throws {
        let attachment = ShareAttachment.text(name: "Plan.md", text: "Sample plan")
        let message = ConversationFileMessage(id: 42, text: "Read this", files: [attachment], photos: [], steer: true, tellWhenAnswered: true)
        let draft = ShareDraft(writtenAt: Date(), destination: .init(conversation: 42, kind: .agent, title: "", project: nil),
                               text: "Read this", attachments: [attachment])
        var sent: [String: Any]?
        let offline = await message.deliver(live: { false }) { _, params in sent = params }
        let sharedOffline = await AppShareSender(way: { .outbox }, call: { _, _ in Issue.record("Called the Mac") },
                                                 keep: { _ in Issue.record("Kept in the Outbox") }).deliver(draft)
        #expect(sharedOffline == .unreachable(AppShareSender.waitsForTheMac))
        #expect(offline == .refused(AppShareSender.waitsForTheMac))
        #expect(sent == nil)
        let live = await message.deliver(live: { true }) { method, params in
            #expect(method == "submit")
            sent = params
        }
        #expect(live == .sent)
        #expect(sent?["id"] as? Int == 42)
        #expect(sent?["text"] as? String == "Read this")
        #expect(sent?["mode"] as? String == "steer")
        #expect(sent?["tellWhenAnswered"] as? Bool == true)
        #expect(sent?["attachments"] as? [[String: String]] == draft.submitParameters["attachments"] as? [[String: String]])
        let refused = await message.deliver(live: { true }) { _, _ in throw EngineError(message: "Exact refusal") }
        #expect(refused == .refused("Exact refusal"))
        let cut = await message.deliver(live: { true }) { _, _ in throw EngineError(message: "Line cut", cut: true) }
        #expect(cut == .unconfirmed(ConversationFileMessage.unconfirmed))
    }

    @Test func composerChecksTheShareLineLimitForTheWholeMixedMessage() async {
        let photo = ConversationPicture(name: "Photo", data: Data(repeating: 0x61, count: ShareLimits.pictureBytes), mimeType: "image/jpeg", thumbnail: Data())
        let message = ConversationFileMessage(id: 42, text: "", files: [.text(name: "Plan.md", text: "Plan")],
                                              photos: [photo, photo, photo], steer: false, tellWhenAnswered: false)
        let result = await message.deliver(live: { true }) { _, _ in Issue.record("Sent over the share message limit") }
        #expect(result == .refused(ConversationFileMessage.tooLarge))
    }

    @Test func demoHandoffCarriesContextAndFilesAndOpensTheDestination() async throws {
        let demo = try #require(DemoTransport.recorded())
        defer { demo.cancel() }
        demo.world.pace = 0
        let session = AppSession()
        session.start(demo, as: .demo)
        try await waitUntil { !session.engine.projects.isEmpty }
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        let orchestrator = try #require(project.conversation)
        let agent = try #require(session.engine.allAgents.first { $0.projectId == project.id && $0.id != project.orchestratorId })
        let fresh = try await session.engine.call("conversation.create", ["chat": true])
        let chat = try #require(fresh["id"]?.intValue)
        let file = ConversationFileMessage(id: chat, text: "A test chat", files: [.text(name: "Plan.md", text: "Demo only")],
                                           photos: [], steer: false, tellWhenAnswered: false)
        let sent = await file.deliver(on: .init(session: session, conversationID: chat))
        #expect(sent == .sent)
        try await waitUntil { demo.world.conversations[chat]?.items.contains { $0["kind"] as? String == "assistant" } == true }
        let toAgent = await ConversationHandoff.send(on: .init(session: session, conversationID: chat), project: project.id, otherAgent: agent.id, text: "Next step")
        guard case .opened(let destination) = toAgent else { Issue.record("\(toAgent)"); return }
        try await waitUntil { session.engine.conversations.contains { $0.id == destination } }
        let newRow = try #require(session.engine.conversations.first { $0.id == destination })
        #expect(newRow.agentId == agent.id)
        #expect(ConversationHandoff.links(newRow).map(\.id) == [chat])
        let turn = try #require(demo.world.conversations[destination]?.items.first)
        let attachments = DemoAttachments.forHandoff(entry: try #require(turn["id"] as? Int), world: demo.world)
        #expect(attachments.contains { ($0["text"] as? String)?.contains("A test chat") == true })
        #expect(attachments.contains { $0["name"] as? String == "Plan.md" && $0["text"] as? String == "Demo only" })
        let toOrchestrator = await ConversationHandoff.send(on: .init(session: session, conversationID: chat), project: project.id, otherAgent: nil, text: "")
        #expect(toOrchestrator == .opened(orchestrator))
        let source = try #require(session.engine.conversations.first { $0.id == chat })
        #expect(Set(ConversationHandoff.links(source).map(\.id)) == [orchestrator, destination])
        // A project may be archived between choosing it and sending. The engine's refusal is not reworded.
        DemoProjects.change(project.id, world: demo.world) { $0["archivedAt"] = demo.world.now }
        let refusal = await ConversationHandoff.send(on: .init(session: session, conversationID: chat), project: project.id, otherAgent: nil, text: "")
        #expect(refusal == .refused("This project is archived. Restore it first."))
    }

    private var fileMessage: ConversationFileMessage {
        ConversationFileMessage(id: 18, text: "", files: [.text(name: "Plan.txt", text: "Plan")], photos: [],
                                steer: false, tellWhenAnswered: false)
    }

    @MainActor private final class ParityRecordingTransport: EngineTransport {
        private var handler: (@MainActor (EngineTransportEvent) -> Void)?
        private(set) var methods: [String] = []

        func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
            self.handler = handler
            handler(.ready)
        }

        func send(_ data: Data) {
            guard let request = DemoRequest(line: data), ["chat.continueWithAgent", "submit"].contains(request.method) else { return }
            methods.append(request.method)
            let result = request.method == "submit" ? ["submissionId": 42] : ["id": 27]
            handler?(.received(DemoWorld.line(["id": request.id, "result": result])))
        }

        func cancel() { handler = nil }
    }

    @MainActor private final class HandoffWithoutReply: EngineTransport {
        private var handler: (@MainActor (EngineTransportEvent) -> Void)?
        private(set) var handoffs = 0

        func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) {
            self.handler = handler
            handler(.ready)
        }

        func send(_ data: Data) {
            guard let request = DemoRequest(line: data), request.method == "chat.continueWithAgent" else { return }
            handoffs += 1
            // The request reached this transport. The line closes without sending a result or a refusal.
            handler?(.closed("The handoff answer was lost"))
        }

        func cancel() { handler = nil }
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(20)
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        try #require(condition())
    }
}
