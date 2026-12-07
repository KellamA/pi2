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
        #expect(ConversationHandoff.menuRefusal(chat: 18, in: session) == ConversationHandoff.unavailable)
        let result = await ConversationHandoff.send(chat: 18, project: "p", otherAgent: nil, text: "Next", in: session)
        #expect(result == .refused(ConversationHandoff.unavailable))
        #expect(writes == 0)
        // Even a connection label changing before the client leaves its cache is not a live line.
        session.connection = .connected(.home)
        let racing = await ConversationHandoff.send(chat: 18, project: "p", otherAgent: nil, text: "Next", in: session)
        #expect(racing == .refused(ConversationHandoff.unavailable))
        #expect(writes == 0)
    }

    @Test func lostHandoffReplyLocksContinueUntilEdited() async throws {
        let session = AppSession()
        let transport = HandoffWithoutReply()
        session.start(transport, as: .connected(.home))
        var submission: ConversationHandoff.Submission = .ready
        let started = submission.begin()
        #expect(started)
        #expect(!submission.canSend)
        let outcome = await ConversationHandoff.send(chat: 18, project: "p", otherAgent: nil, text: "Next", in: session)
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
        let sent = await file.deliver(in: session)
        #expect(sent == .sent)
        try await waitUntil { demo.world.conversations[chat]?.items.contains { $0["kind"] as? String == "assistant" } == true }
        let toAgent = await ConversationHandoff.send(chat: chat, project: project.id, otherAgent: agent.id, text: "Next step", in: session)
        guard case .opened(let destination) = toAgent else { Issue.record("\(toAgent)"); return }
        try await waitUntil { session.engine.conversations.contains { $0.id == destination } }
        let newRow = try #require(session.engine.conversations.first { $0.id == destination })
        #expect(newRow.agentId == agent.id)
        #expect(ConversationHandoff.links(newRow).map(\.id) == [chat])
        let turn = try #require(demo.world.conversations[destination]?.items.first)
        let attachments = DemoAttachments.forHandoff(entry: try #require(turn["id"] as? Int), world: demo.world)
        #expect(attachments.contains { ($0["text"] as? String)?.contains("A test chat") == true })
        #expect(attachments.contains { $0["name"] as? String == "Plan.md" && $0["text"] as? String == "Demo only" })
        let toOrchestrator = await ConversationHandoff.send(chat: chat, project: project.id, otherAgent: nil, text: "", in: session)
        #expect(toOrchestrator == .opened(orchestrator))
        let source = try #require(session.engine.conversations.first { $0.id == chat })
        #expect(Set(ConversationHandoff.links(source).map(\.id)) == [orchestrator, destination])
        // A project may be archived between choosing it and sending. The engine's refusal is not reworded.
        DemoProjects.change(project.id, world: demo.world) { $0["archivedAt"] = demo.world.now }
        let refusal = await ConversationHandoff.send(chat: chat, project: project.id, otherAgent: nil, text: "", in: session)
        #expect(refusal == .refused("This project is archived. Restore it first."))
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
