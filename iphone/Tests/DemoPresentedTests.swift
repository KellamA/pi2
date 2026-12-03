import EngineKit
import Foundation
import PiModels
import Testing
@testable import pi2

@MainActor
struct DemoPresentedTests {
    private func eventually(_ condition: () -> Bool) async throws {
        let deadline = Date(timeIntervalSinceNow: 30)
        while !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        try #require(condition())
    }

    private func start() async throws -> (AppSession, DemoTransport, ProjectRow, Int) {
        let demo = try #require(DemoTransport.recorded())
        demo.world.pace = 0
        let session = AppSession()
        session.start(demo, as: .demo)
        try await eventually { !session.engine.projects.isEmpty && !session.engine.needs.isEmpty }
        let project = try #require(session.engine.projects.first { $0.name == "Demo project" })
        return (session, demo, project, try #require(project.conversation))
    }

    @Test func theDemoListsTwoVersionsAndServesEveryPhonePicture() async throws {
        let (session, demo, _, id) = try await start()
        defer { demo.cancel() }
        let engine = session.engine
        let list = try await engine.call("presented.list", ["id": id])
        guard case .object(let listFields) = list else { Issue.record("expected a list result object"); return }
        #expect(Set(listFields.keys) == ["items"])
        let records = PresentationRecord.list(from: try JSONEncoder().encode(list))
        try #require(records.count == 1)
        let record = try #require(records.first)
        #expect(record.versions.map(\.version) == [1, 2])
        #expect(record.versions.first?.question == nil)
        let other = try #require(engine.projects.first { $0.name == "Demo project 2" }?.conversation)
        let otherRequests = ConversationRequests(engine: engine, conversationID: other)
        #expect(try await otherRequests.presentedList().isEmpty)
        var copies: Set<Data> = []
        for version in record.versions {
            #expect(version.items.map(\.label) == ["A", "B", "C"])
            for (index, item) in version.items.enumerated() {
                #expect(item.kind == .picture)
                #expect(item.caption?.isEmpty == false)
                let answer = try await engine.call("presented.picture", ["id": id, "presentation": record.id, "version": version.version, "item": index])
                guard case .object(let pictureFields) = answer else { Issue.record("expected a picture result object"); continue }
                #expect(Set(pictureFields.keys) == ["mimeType", "data"])
                let picture = try #require(PresentedForPhone.picture(from: answer))
                let bytes = try #require(Data(base64Encoded: picture.data))
                #expect(bytes.count == item.bytes && bytes.count < 60_000)
                #expect(copies.insert(bytes).inserted, "every layout and version is a different picture")
                let needPicture = try #require(NeedPicture(picture))
                let full = try #require(needPicture.fullScreen())
                // These sketches fit below the full-screen decoder's limit without downsampling.
                #expect(full.width == item.width && full.height == item.height)
                #expect(full.width < NeedPicture.fullScreenLimit && full.height < NeedPicture.fullScreenLimit)
            }
        }

        func refusal(_ method: String, _ params: [String: Any]) async throws -> String? {
            do { _ = try await engine.call(method, params); return nil }
            catch let e as EngineError { return e.message }
        }
        let good: [String: Any] = ["id": id, "presentation": record.id, "version": 2, "item": 0]
        let absent = "This conversation has no such presentation."
        for (field, value) in [("presentation", "p999" as Any), ("version", 3), ("item", 3), ("id", other)] {
            #expect(try await refusal("presented.picture", good.merging([field: value]) { _, new in new }) == absent)
        }
        #expect(try await refusal("presented.list", ["id": 999_999]) == "Unknown conversation: 999999")
        #expect(try await refusal("presented.picture", good.merging(["id": 999_999]) { _, new in new }) == "Unknown conversation: 999999")
        let invalid: [(String, Any, String)] = [
            ("id", "9", "id must be a conversation's number"),
            ("presentation", "p0", "presentation must be a presentation's id, such as p2"),
            ("version", 1.5, "version must be a whole number, from 1"),
            ("item", true, "item must be a whole number, from 0"),
        ]
        for (field, value, message) in invalid {
            #expect(try await refusal("presented.picture", good.merging([field: value]) { _, new in new }) == message)
        }
    }

    @Test(arguments: [true, false]) func answeringAQuestionUpdatesTheOpenCardAndItsCounts(byChoice: Bool) async throws {
        let (session, demo, project, id) = try await start()
        defer { demo.cancel() }
        let engine = session.engine
        func listedNeeds() async throws -> [NeedItem] {
            let answer = try await engine.call("needs.list", ["projectId": project.id])
            return try JSONDecoder().decode(NeedItemsEvent.self, from: JSONEncoder().encode(answer)).items
        }
        let listed = try await listedNeeds()
        let need = try #require(listed.first { $0.presentation != nil })
        let ref = try #require(need.presentation)
        let all = engine.needs.count
        let inProject = engine.hubNeeds(project.id).count
        let onHome = try #require(HomeLists.projects(engine).first { $0.id == project.id }?.needs)
        #expect(ref.conversationId == id && need.conversationId == id)
        #expect(need.kind == "decision" && !need.blocking)
        #expect(need.question == "Which one should I build?")
        #expect(need.choices?.map(\.label) == ["Use A", "Use B", "Use C"])
        #expect(need.words == true)
        #expect(ConversationQuestion.waiting(need.id, in: id, needs: engine.needs) == need)

        engine.openConversation(id)
        try await eventually { engine.open[id]?.state != nil }
        let requests = ConversationRequests(engine: engine, conversationID: id)
        let presentations = ConversationPresentations()
        let following = Task { await presentations.follow(id, list: { try await requests.presentedList() }, events: session.presentedEvents) }
        defer { following.cancel() }
        try await eventually { presentations.reading == .read }
        let record = try #require(presentations.records[ref.presentation])
        let latest = try #require(record.latest)
        #expect(latest.version == ref.version && ref.version == 2)
        #expect(latest.question?.need == need.id && latest.question?.answer == nil)
        let calls = engine.open[id]?.items.filter { $0.kind == "tool" && $0.name == "present" }.compactMap(\.callId)
        #expect(calls == record.versions.map(\.callId), "both versions have matching transcript tool results")

        let words = "Build C, with B’s headline."
        let reply: NeedReply = byChoice ? .choice("c2") : .decisionWords(words)
        #expect(await NeedAnswering.send(reply, to: need.id, through: engine) == nil)
        let expected: PresentedAnswer = byChoice ? .chose("Use B") : .words(words)
        try await eventually { presentations.records[record.id]?.latest?.question?.answer == expected }
        #expect(presentations.records[record.id]?.versions.first == record.versions.first)
        #expect(engine.needs.count == all - 1)
        #expect(engine.hubNeeds(project.id).count == inProject - 1)
        #expect(HomeLists.projects(engine).first { $0.id == project.id }?.needs == onHome - 1)
        #expect(try await listedNeeds().count == listed.count - 1)
        #expect(ConversationQuestion.waiting(need.id, in: id, needs: engine.needs) == nil)
        #expect(try await requests.presentedList().first?.latest?.question?.answer == expected, "reopening lists the same answer")
        let said = byChoice ? "The person chose B." : "The person answered: \(words)"
        try await eventually { engine.open[id]?.items.last?.text.contains(said) == true }
        #expect(await NeedAnswering.send(reply, to: need.id, through: engine) == "This is no longer waiting: it was answered or withdrawn.")
    }
}
