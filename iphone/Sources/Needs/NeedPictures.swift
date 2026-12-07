import Foundation
import ImageIO
import Observation
import PiModels
import UniformTypeIdentifiers

/// A checked phone copy and its small drawing. Keep the compressed bytes for drawing the selected item again at a
/// larger size, not six decoded full-screen images.
struct NeedPicture: Sendable {
    static let thumbnailLimit = 320
    static let fullScreenLimit = 2_048
    static let headerLimit = 4_096

    let thumbnail: CGImage
    private let bytes: Data

    init?(
        _ picture: PresentedPicture,
        readProperties: (CGImageSource, Int, CFDictionary?) -> CFDictionary? = CGImageSourceCopyPropertiesAtIndex,
        draw: (CGImageSource, Int) -> CGImage? = Self.draw
    ) {
        // The reply's signature was checked, but ImageIO must also recognize it as PNG or JPEG before reading
        // properties. Do not hand it to a pixel decoder until both dimensions are bounded.
        guard let bytes = Data(base64Encoded: picture.data),
              let source = Self.source(bytes),
              let type = CGImageSourceGetType(source) as String?, type == UTType.png.identifier || type == UTType.jpeg.identifier,
              let properties = readProperties(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int, (1...Self.headerLimit).contains(width),
              let height = properties[kCGImagePropertyPixelHeight] as? Int, (1...Self.headerLimit).contains(height),
              let thumbnail = draw(source, Self.thumbnailLimit) else { return nil }
        self.bytes = bytes
        self.thumbnail = thumbnail
    }

    func fullScreen() -> CGImage? {
        Self.source(bytes).flatMap { Self.draw($0, limit: Self.fullScreenLimit) }
    }

    private static func source(_ bytes: Data) -> CGImageSource? {
        CGImageSourceCreateWithData(bytes as CFData, [kCGImageSourceShouldCache: false] as CFDictionary)
    }

    private static func draw(_ source: CGImageSource, limit: Int) -> CGImage? {
        CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: limit,
            kCGImageSourceShouldCacheImmediately: true,
        ] as CFDictionary)
    }
}

/// Serializes native decoding without blocking the main actor, including when the viewer changes items quickly.
actor NeedPictureDecoder {
    static let shared = NeedPictureDecoder()

    func thumbnail(_ picture: PresentedPicture) -> NeedPicture? {
        Task.isCancelled ? nil : NeedPicture(picture)
    }

    func fullScreen(_ picture: NeedPicture) -> CGImage? {
        Task.isCancelled ? nil : picture.fullScreen()
    }
}

/// One visit to a need's pictures. Only the live list for the need's own conversation can authorize a request, and
/// only the exact version asked about can be shown. The worker takes one visible item at a time, checking again as
/// its turn comes: scrolling a thumbnail away before then makes it cost nothing.
@MainActor @Observable
final class NeedPictures {
    struct Requests {
        let reachable: () -> Bool
        let list: (Int) async throws -> [PresentationRecord]
        let picture: (Int, PresentedPictureRef) async -> PresentedPicture?
    }

    enum State {
        case unavailable, loading, ready
    }

    enum Picture {
        case drawn(NeedPicture), refused
    }

    private struct Visit {
        let id = UUID()
        let presentation: NeedItem.Presentation
        let requests: Requests
    }

    private(set) var state = State.unavailable
    private(set) var items: [PresentedItem] = []
    private(set) var pictures: [Int: Picture] = [:]

    /// One item with the position it was at when the row was made. The row draws the item it was given and never
    /// looks one up by position again: a list that gets shorter between two draws (another card's pictures, a
    /// reload) then leaves no row reading past its end (#1417).
    struct Row: Identifiable {
        let index: Int
        let item: PresentedItem
        var id: Int { index }
    }

    /// The items with their positions, as they are now.
    var rows: [Row] { items.enumerated().map { Row(index: $0.offset, item: $0.element) } }

    /// The item at a position, or nil once the list has got shorter (#1417). Anything asking about a position
    /// rather than about an item goes through this, so an old position answers nothing instead of trapping.
    func item(at index: Int) -> PresentedItem? {
        items.indices.contains(index) ? items[index] : nil
    }

    @ObservationIgnored private var visit: Visit?
    @ObservationIgnored private var records: [String: PresentationRecord] = [:]
    @ObservationIgnored private var visible: Set<Int> = []
    @ObservationIgnored private(set) var worker: Task<Void, Never>?
    private let prepare: @MainActor (PresentedPicture) async -> NeedPicture?

    init() {
        prepare = { await NeedPictureDecoder.shared.thumbnail($0) }
    }

    init(prepare: @escaping @MainActor (PresentedPicture) async -> NeedPicture?) {
        self.prepare = prepare
    }

    func show(_ presentation: NeedItem.Presentation?, requests: Requests) {
        stop()
        guard let presentation, requests.reachable() else { return }
        visit = Visit(presentation: presentation, requests: requests)
        state = .loading
        work()
    }

    func stop() {
        visit = nil
        visible = []
        records = [:]
        items = []
        pictures = [:]
        state = .unavailable
        // The last request may still be on the wire. Discard its answer, but wait for it to end before asking again.
    }

    func seeing(_ indices: Set<Int>) {
        visible = indices
        work()
    }

    private func work() {
        guard worker == nil, visit != nil else { return }
        worker = Task { [weak self] in
            while await self?.step() == true {}
            self?.worker = nil
        }
    }

    private func step() async -> Bool {
        guard let visit, visit.requests.reachable() else { return false }
        let presentation = visit.presentation
        let conversation = presentation.conversationId
        if state == .loading {
            let listed = try? await visit.requests.list(conversation)
            guard visit.id == self.visit?.id, visit.requests.reachable() else { return true }
            if let record = listed?.last(where: { $0.id == presentation.presentation }),
               let version = record.version(presentation.version), (1...6).contains(version.items.count) {
                records = [record.id: record]
                items = version.items
                state = .ready
            } else {
                state = .unavailable
            }
            return true
        }

        guard state == .ready else { return false }
        for index in visible.sorted() where pictures[index] == nil {
            let ref = PresentedPictureRef(presentation: presentation.presentation, version: presentation.version, item: index)
            guard PresentedForPhone.item(ref, in: records) != nil else { continue }
            let picture = await visit.requests.picture(conversation, ref)
            guard visit.id == self.visit?.id, visit.requests.reachable() else { return true }
            let drawing: NeedPicture? = if let picture { await prepare(picture) } else { nil }
            if visit.id == self.visit?.id, visit.requests.reachable() {
                pictures[index] = drawing.map(Picture.drawn) ?? .refused
            }
            return true
        }
        return false
    }
}
