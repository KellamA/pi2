import ImageIO
import PiModels
import Testing
import UIKit
@testable import pi2

@MainActor
struct NeedPicturesTests {
    @Test func usesTheVersionAskedAboutAndItsConversation() async throws {
        let mac = Mac(records: [record(version(1, [item("Earlier")]), version(2, [item("Newest")]))])
        let pictures = NeedPictures()
        pictures.show(try presentation(), requests: mac.requests)
        await pictures.worker?.value
        #expect(pictures.items.map(\.label) == ["Earlier"])
        #expect(mac.lists == [29])
        #expect(mac.asked.isEmpty, "the list coming is not itself a request for any picture")

        pictures.seeing([0])
        await pictures.worker?.value
        #expect(mac.asked == [ref(0)])
        #expect(mac.pictureConversations == [29])
        guard case .drawn(let picture) = pictures.pictures[0] else { Issue.record("no picture drawn"); return }
        #expect(max(picture.thumbnail.width, picture.thumbnail.height) == NeedPicture.thumbnailLimit)
        let full = try #require(picture.fullScreen())
        #expect(max(full.width, full.height) == NeedPicture.fullScreenLimit)
    }

    @Test func anItemOutsideTheListedVersionIsNeverAskedFor() async throws {
        let mac = Mac(records: [record(version(1, [item("A")]), version(2, [item("A"), item("B")]))])
        let pictures = NeedPictures()
        pictures.show(try presentation(), requests: mac.requests)
        pictures.seeing([-1, 1])
        await pictures.worker?.value
        #expect(mac.asked.isEmpty)
        #expect(pictures.pictures.isEmpty)
    }

    @Test func neverAsksForSVGOrAnUndrawnPageButTakesADrawnPage() async throws {
        let mac = Mac(records: [record(version(1, [
            item("SVG", mimeType: "image/svg+xml"), item("Pending", page: .pending),
            item("Drawn", page: .drawn(sha256: "sample")), item("GIF", mimeType: "image/gif"), item("WebP", mimeType: "image/webp"),
        ]))])
        let pictures = NeedPictures()
        pictures.show(try presentation(), requests: mac.requests)
        pictures.seeing([0, 1, 2, 3, 4])
        await pictures.worker?.value
        #expect(mac.asked == [ref(2), ref(3), ref(4)])
        #expect(pictures.items.map(\.label) == ["SVG", "Pending", "Drawn", "GIF", "WebP"])
    }

    @Test func oneRequestAtATimeAndOnlyForItemsStillVisibleAtTheirTurn() async throws {
        let mac = Mac(records: [record(version(1, [item("A"), item("B"), item("C")]))])
        let (held, release) = AsyncStream<Void>.makeStream()
        defer { release.finish() }
        mac.beforeAnswer = { index in if index == 0 { for await _ in held {} } }
        let pictures = NeedPictures()
        pictures.show(try presentation(), requests: mac.requests)
        pictures.seeing([0, 1])
        try await waitUntil { mac.asked == [ref(0)] }
        pictures.seeing([2])
        release.finish()
        await pictures.worker?.value
        #expect(mac.asked == [ref(0), ref(2)])
        #expect(mac.mostInFlight == 1)
    }

    @Test func unsupportedWrongSignatureAndOverlargeAnswersNeverReachImageIO() async throws {
        var overlarge = Self.png
        overlarge.append(Data(count: PresentedForPhone.largestCopy - overlarge.count + 1))
        let mac = Mac(records: [record(version(1, [item("A"), item("B"), item("C")]))])
        mac.answers = [
            0: answer("image/gif", Self.png),
            1: answer("image/jpeg", Self.png),
            2: answer("image/png", overlarge),
        ]
        let pictures = NeedPictures(prepare: { _ in Issue.record("unchecked bytes reached ImageIO"); return nil })
        pictures.show(try presentation(), requests: mac.requests)
        pictures.seeing([0, 1, 2])
        await pictures.worker?.value
        #expect(mac.asked == [ref(0), ref(1), ref(2)])
        for index in 0..<3 {
            if case .refused = pictures.pictures[index] {} else { Issue.record("item \(index) was not refused") }
        }
    }

    @Test func imageIOThatCannotNameTheTypeNeverReadsPropertiesOrDraws() throws {
        // One byte past the PNG signature is enough for the transport check, but not for ImageIO to name it.
        let bytes = Data(Self.png.prefix(9))
        let checked = try #require(PresentedForPhone.picture(from: answer("image/png", bytes)))
        let source = try #require(CGImageSourceCreateWithData(bytes as CFData, nil))
        #expect(CGImageSourceGetType(source) == nil)
        let picture = NeedPicture(checked, readProperties: { _, _, _ in
            Issue.record("properties were read for a source with no recognized type")
            return [kCGImagePropertyPixelWidth: 1, kCGImagePropertyPixelHeight: 1] as CFDictionary
        }, draw: { _, _ in
            Issue.record("a source with no recognized type reached the pixel decoder")
            return nil
        })
        #expect(picture == nil)
    }

    @Test func unreadableAndOversizedHeadersNeverReachThePixelDecoder() throws {
        for bytes in [Data(Self.png.prefix(9)), Self.png(width: 4_097, height: 1), Self.png(width: 1, height: 4_097)] {
            // The PNG reply passes the transport check. A dimension above the bound or absent must still stop it.
            let checked = try #require(PresentedForPhone.picture(from: answer("image/png", bytes)))
            #expect(NeedPicture(checked, draw: { _, _ in Issue.record("the pixel decoder was called"); return nil }) == nil)
        }
        let atLimit = try #require(PresentedForPhone.picture(from: answer("image/png", Self.png(width: 4_096, height: 1))))
        #expect(NeedPicture(atLimit) != nil)
    }

    @Test func refusedListLeavesNoRowOrPictureRequest() async throws {
        let mac = Mac(records: [])
        mac.refuseList = true
        let pictures = NeedPictures()
        pictures.show(try presentation(), requests: mac.requests)
        pictures.seeing([0])
        await pictures.worker?.value
        #expect(mac.lists == [29])
        #expect(mac.asked.isEmpty)
        #expect(pictures.state == .unavailable)
    }

    @Test func noRequestsOutOfReachOrWithoutAPresentation() async throws {
        let mac = Mac(records: [record(version(1, [item("A")]))])
        let pictures = NeedPictures()
        mac.reachable = false
        pictures.show(try presentation(), requests: mac.requests)
        pictures.seeing([0])
        await pictures.worker?.value
        #expect(mac.lists.isEmpty && mac.asked.isEmpty)
        #expect(pictures.state == .unavailable)

        mac.reachable = true
        pictures.show(nil, requests: mac.requests)
        pictures.seeing([0])
        await pictures.worker?.value
        #expect(mac.lists.isEmpty && mac.asked.isEmpty)
    }

    @Test func leavingOrLosingReachDropsDrawingsAndDoesNotUseAnInFlightAnswer() async throws {
        let mac = Mac(records: [record(version(1, [item("A"), item("B"), item("C")]))])
        let pictures = NeedPictures()
        pictures.show(try presentation(), requests: mac.requests)
        pictures.seeing([0])
        await pictures.worker?.value
        #expect(pictures.pictures[0] != nil)

        let (held, release) = AsyncStream<Void>.makeStream()
        defer { release.finish() }
        mac.beforeAnswer = { index in if index == 1 { for await _ in held {} } }
        pictures.seeing([1, 2])
        try await waitUntil { mac.asked == [ref(0), ref(1)] }
        mac.reachable = false
        pictures.stop()
        #expect(pictures.pictures.isEmpty && pictures.items.isEmpty)
        release.finish()
        await pictures.worker?.value
        #expect(mac.asked == [ref(0), ref(1)])
        #expect(pictures.pictures.isEmpty)
    }

    @Test func leavingWhileDecodingDiscardsTheDrawing() async throws {
        let mac = Mac(records: [record(version(1, [item("A")]))])
        let (held, release) = AsyncStream<Void>.makeStream()
        defer { release.finish() }
        var decoding = false
        let pictures = NeedPictures(prepare: { picture in
            decoding = true
            for await _ in held {}
            return await NeedPictureDecoder.shared.thumbnail(picture)
        })
        pictures.show(try presentation(), requests: mac.requests)
        pictures.seeing([0])
        try await waitUntil { decoding }
        pictures.stop()
        release.finish()
        await pictures.worker?.value
        #expect(pictures.pictures.isEmpty && pictures.items.isEmpty)
    }

    @Test func aRowKeepsItsItemAndAnOldPositionAnswersNothingOnceTheListGetsShorter() async throws {
        let longer = Mac(records: [record(version(1, [item("A"), item("B"), item("C")]))])
        let pictures = NeedPictures()
        pictures.show(try presentation(), requests: longer.requests)
        await pictures.worker?.value
        #expect(pictures.item(at: 0)?.label == "A")
        #expect(pictures.item(at: 2)?.label == "C")
        #expect(pictures.item(at: 3) == nil, "a position past the end answers nothing")
        let rows = pictures.rows
        #expect(rows.map(\.id) == [0, 1, 2])

        // Another card's pictures, a reload or the demo's new chat can make the list shorter between two draws.
        let shorter = Mac(records: [record(version(1, [item("A")]))])
        pictures.show(try presentation(), requests: shorter.requests)
        await pictures.worker?.value
        #expect(pictures.rows.map(\.index) == [0])
        #expect(pictures.item(at: 1) == nil && pictures.item(at: 2) == nil,
                "an old position must answer nothing rather than read past the end")
        // A row drawn for the longer list still holds the item it was given: it draws that, not a lookup by position.
        #expect(rows.map(\.item.label) == ["A", "B", "C"])
    }

    @MainActor
    private final class Mac {
        let records: [PresentationRecord]
        var reachable = true
        var refuseList = false
        var lists: [Int] = []
        var asked: [PresentedPictureRef] = []
        var pictureConversations: [Int] = []
        var answers: [Int: JSONValue] = [:]
        var beforeAnswer: (Int) async -> Void = { _ in }
        var mostInFlight = 0
        private var inFlight = 0

        init(records: [PresentationRecord]) { self.records = records }

        @MainActor var requests: NeedPictures.Requests {
            .init(reachable: { self.reachable }, list: { conversation in
                self.lists.append(conversation)
                if self.refuseList { throw CocoaError(.fileReadUnknown) }
                return self.records
            }, picture: { conversation, ref in
                self.asked.append(ref)
                self.pictureConversations.append(conversation)
                self.inFlight += 1
                self.mostInFlight = max(self.mostInFlight, self.inFlight)
                defer { self.inFlight -= 1 }
                await self.beforeAnswer(ref.item)
                return PresentedForPhone.picture(from: self.answers[ref.item] ?? NeedPicturesTests.defaultAnswer)
            })
        }
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(10)
        while !condition(), clock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        try #require(condition())
    }

    private func presentation() throws -> NeedItem.Presentation {
        try JSONDecoder().decode(NeedItem.Presentation.self, from: Data(#"{"conversationId":29,"presentation":"p2","version":1}"#.utf8))
    }

    private func ref(_ index: Int) -> PresentedPictureRef {
        PresentedPictureRef(presentation: "p2", version: 1, item: index)
    }

    private func record(_ versions: PresentedVersion...) -> PresentationRecord {
        PresentationRecord(id: "p2", versions: versions)
    }

    private func version(_ number: Int, _ items: [PresentedItem]) -> PresentedVersion {
        PresentedVersion(version: number, callId: "sample", createdAt: 0, title: "Sample", items: items, question: nil,
                         network: PresentedNetwork(allowed: false, changes: []))
    }

    private func item(_ label: String, mimeType: String = "image/png", page: PresentedSnapshot? = nil) -> PresentedItem {
        PresentedItem(label: label, caption: nil, kind: page == nil ? .picture : .page, name: "mockup",
                      mimeType: page == nil ? mimeType : "text/html", sha256: "sample", bytes: 1, files: 1,
                      width: nil, height: nil, snapshot: page, drawn: nil)
    }

    private func answer(_ mimeType: String, _ bytes: Data) -> JSONValue {
        .object(["mimeType": .string(mimeType), "data": .string(bytes.base64EncodedString())])
    }

    private static let png = png(width: 2_200, height: 40)
    private static let defaultAnswer: JSONValue = .object(["mimeType": .string("image/png"), "data": .string(png.base64EncodedString())])

    private static func png(width: Int, height: Int) -> Data {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let size = CGSize(width: width, height: height)
        return UIGraphicsImageRenderer(size: size, format: format).pngData { context in
            UIColor.red.setFill()
            context.fill(CGRect(origin: .zero, size: size))
        }
    }
}
