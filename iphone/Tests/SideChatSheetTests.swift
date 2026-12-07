import EngineKit
import Foundation
import PiModels
import Testing
@testable import pi2

@MainActor
struct SideChatSheetTests {
    private let projectID = "demo-project"
    private let chatID = 1460

    @Test func hubButtonAndSearchCommandRequireTheLiveMacsNumber() async throws {
        let session = AppSession()
        let presentation = SideChatPresentation(capability: SideChatCapability(session: session, attachedNow: { true }))
        let project = try JSONDecoder().decode(ProjectRow.self, from: DemoWorld.line(["id": projectID, "name": "Demo project", "orchestratorId": "orchestrator"]))
        func offers(_ expected: Bool) {
            #expect(HubView.offersSideChat(presentation, project: project) == expected)
            let commands = HomeSearchCommand.sideChats("demo side chat", projects: [project], presentation: presentation)
            #expect(commands.map(\.title) == (expected ? ["Demo project › Side Chat"] : []))
        }
        offers(false)
        let oldMac = SheetWire(info: [:])
        session.start(oldMac, as: .connected(.home))
        try await eventually { oldMac.methods.contains("engine.info") && presentation.capability.availability == .live(0) }
        offers(false)
        let newMac = SheetWire(info: ["sideChat": 1])
        session.start(newMac, as: .connected(.relay))
        offers(false)
        try await eventually { presentation.capability.availability == .live(1) }
        offers(true)
        session.connection = .outOfReach(lastSeen: nil)
        #expect(presentation.capability.availability == .keptCopyOnly)
        offers(false)
        let replacement = SheetWire(info: [:])
        session.start(replacement, as: .connected(.home))
        try await eventually { replacement.methods.contains("engine.info") && presentation.capability.availability == .live(0) }
        offers(false)
    }

    @Test func searchHandOffOpensOneHubAndDoneClosesWithoutPuttingAway() async throws {
        let session = AppSession()
        let wire = SheetWire(info: ["sideChat": 2], chatID: chatID)
        let presentation = SideChatPresentation.shared(in: session, link: nil)
        #expect(SideChatPresentation.shared(in: session, link: nil) === presentation)
        #expect(SideChatPresentation.shared(in: AppSession(), link: nil) !== presentation)
        session.start(wire, as: .demo)
        try await eventually { presentation.canOffer }
        let opening = try #require(presentation.opening(for: projectID, in: session, link: nil))
        var route: Route?
        presentation.selectFromSearch(opening, open: OpenRoute { route = $0 })
        #expect(route == .project(projectID))
        #expect(presentation.takeSearchOpening(for: "other-project") == nil)
        #expect(!wire.methods.contains("sideChat.open"))
        let handOff = try #require(presentation.takeSearchOpening(for: projectID))
        #expect(presentation.takeSearchOpening(for: projectID) == nil)

        let sheet = HubSideChat()
        await sheet.open(handOff, in: session, link: nil)?.value
        #expect(sheet.id == chatID && wire.openedProjects == [projectID])
        #expect(session.engine.keptFromIdleSweep.contains(chatID))
        try await eventually { wire.methods.contains("conversation.open") }
        session.engine.open[chatID]?.draft.text = "A draft, not sent"
        sheet.hide(in: session, link: nil)
        #expect(sheet.id == nil && session.engine.open[chatID] == nil)
        #expect(!session.engine.keptFromIdleSweep.contains(chatID))
        try await eventually { wire.methods.contains("conversation.close") }
        #expect(!wire.methods.contains("conversation.archive"))

        let again = try #require(presentation.opening(for: projectID, in: session, link: nil))
        await sheet.open(again, in: session, link: nil)?.value
        #expect(wire.openedProjects == [projectID, projectID] && sheet.id == chatID)
        #expect(session.engine.open[chatID]?.draft.text == "A draft, not sent")
        session.connection = .outOfReach(lastSeen: nil)
        sheet.hide(in: session, link: nil)
        #expect(sheet.id == nil && session.engine.open[chatID] == nil)
        #expect(wire.methods.count(where: { $0 == "conversation.close" }) == 1)
        #expect(wire.methods.count(where: { $0 == "engine.info" }) == 1)
    }

    @Test func openKeepsTheMacsRefusalAndDiscardsAReplyAfterTheHubIsLeft() async throws {
        let session = AppSession()
        let wire = SheetWire(info: ["sideChat": 2], chatID: chatID)
        let presentation = SideChatPresentation.shared(in: session, link: nil)
        session.start(wire, as: .demo)
        try await eventually { presentation.canOffer }
        let opening = try #require(presentation.opening(for: projectID, in: session, link: nil))
        let sheet = HubSideChat()
        wire.refusal = "This project's side chat needs to be put away on your Mac."
        await sheet.open(opening, in: session, link: nil)?.value
        #expect(sheet.refusal == wire.refusal && sheet.id == nil)
        #expect(!wire.methods.contains("conversation.open"))

        wire.refusal = nil
        wire.holdOpen = true
        let waiting = try #require(sheet.open(opening, in: session, link: nil))
        try await eventually { wire.openedProjects.count == 2 }
        sheet.hide(in: session, link: nil)
        wire.replyToOpen()
        await waiting.value
        #expect(sheet.id == nil && sheet.refusal == nil)
        #expect(session.engine.open[chatID] == nil && !session.engine.keptFromIdleSweep.contains(chatID))
        #expect(!wire.methods.contains("conversation.open"))

        wire.holdOpen = false
        let notSent = try #require(sheet.open(opening, in: session, link: nil))
        sheet.hide(in: session, link: nil)
        await notSent.value
        #expect(wire.openedProjects.count == 2)
    }

    private func eventually(_ condition: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(30)
        while !condition(), ContinuousClock.now < end { try await Task.sleep(for: .milliseconds(20)) }
        try #require(condition())
    }
}

@MainActor
private final class SheetWire: EngineTransport {
    let info: [String: Any]
    let chatID: Int
    var refusal: String?
    var holdOpen = false
    private var handler: (@MainActor (EngineTransportEvent) -> Void)?
    private var sent: [DemoRequest] = []
    var methods: [String] { sent.map(\.method) }
    var openedProjects: [String] { sent.filter { $0.method == "sideChat.open" }.compactMap { $0.string("projectId") } }

    init(info: [String: Any], chatID: Int = 0) { self.info = info; self.chatID = chatID }
    func start(_ handler: @escaping @MainActor (EngineTransportEvent) -> Void) { self.handler = handler; handler(.ready) }
    func cancel() { handler = nil }
    func send(_ data: Data) {
        guard let request = DemoRequest(line: data) else { return }
        sent.append(request)
        switch request.method {
        case "engine.info": event(["id": request.id, "result": info])
        case "sideChat.open": if !holdOpen { replyToOpen() }
        default: event(["id": request.id, "result": [String: Any]()])
        }
    }
    func replyToOpen() {
        guard let request = sent.last(where: { $0.method == "sideChat.open" }) else { return }
        if let refusal { event(["id": request.id, "error": refusal]) }
        else { event(["id": request.id, "result": ["id": chatID, "made": openedProjects.count == 1]]) }
    }
    private func event(_ object: [String: Any]) { handler?(.received(DemoWorld.line(object))) }
}
