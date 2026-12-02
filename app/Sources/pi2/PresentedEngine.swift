import Foundation
import PiModels
import TranscriptKit

// The engine's requests and event for what agents presented (docs/design/presenting.md, "Events and requests for the app
// and the phone"), on the app's engine client: the records of a conversation, a picture or a page's snapshot, a page's
// list of files and one file of it, the person's network switch, and `conversation.presented` as it comes, for whoever
// follows a conversation.

/// A picture or a file as the engine answers it: its type, and its bytes.
struct PresentedBytes: Sendable {
    let mimeType: String
    let data: Data
}

extension EngineClient {
    /// Every presentation of a conversation, every version: `presented.list`. A record the app cannot read is left out.
    func presentedList(conversation: Int) async throws -> [PresentationRecord] {
        let answer = try await call("presented.list", ["id": conversation])
        return PresentationRecord.list(from: try JSONEncoder().encode(answer))
    }

    /// A picture, or a page's snapshot once it is drawn: `presented.picture`.
    func presentedPicture(conversation: Int, presentation: String, version: Int, item: Int) async throws -> PresentedBytes {
        try Self.bytes(await call("presented.picture", ["id": conversation, "presentation": presentation, "version": version, "item": item]))
    }

    /// One file of a page, by its path in the page's manifest exactly: `presented.file`.
    func presentedFile(conversation: Int, presentation: String, version: Int, item: Int, path: String) async throws -> PresentedBytes {
        try Self.bytes(await call("presented.file", ["id": conversation, "presentation": presentation, "version": version, "item": item, "path": path]))
    }

    /// The person's Allow network for one version's pages: `presented.network`. The record comes back changed in
    /// `conversation.presented`.
    func presentedNetwork(conversation: Int, presentation: String, version: Int, allow: Bool) async throws {
        _ = try await call("presented.network", ["id": conversation, "presentation": presentation, "version": version, "allow": allow])
    }

    /// Each record of `conversation` that changes, whole, as `conversation.presented` brings it, until the stream is let
    /// go. The engine sends it only to a connection that has the conversation open, so whoever follows keeps it open.
    func presentedUpdates(conversation: Int) -> AsyncStream<PresentationRecord> {
        presentedFollowers.follow(conversation)
    }

    /// The list of a presented page's files, its manifest, for `PresentedPageView` before it asks `presented.file`:
    /// `presented.page`. The engine reads the manifest it kept, checked against its SHA-256 and through no link, and
    /// answers its entry and every file's path, size and type; the app never reads the data folder for it.
    func presentedPage(conversation: Int, presentation: String, version: Int, item: Int) async throws -> PresentedPage {
        let answer = try await call("presented.page", ["id": conversation, "presentation": presentation, "version": version, "item": item])
        return try PresentedListing.page(from: JSONEncoder().encode(answer))
    }

    private static func bytes(_ answer: JSONValue) throws -> PresentedBytes {
        guard let type = answer["mimeType"]?.stringValue, let base64 = answer["data"]?.stringValue,
              let data = Data(base64Encoded: base64) else { throw EngineError(message: "The engine's answer was not a file.") }
        return PresentedBytes(mimeType: type, data: data)
    }
}

/// Who follows which conversation's `conversation.presented`, for `presentedUpdates`.
@MainActor
final class PresentedFollowers {
    private var followers: [Int: [UUID: AsyncStream<PresentationRecord>.Continuation]] = [:]

    func follow(_ conversation: Int) -> AsyncStream<PresentationRecord> {
        let (stream, continuation) = AsyncStream<PresentationRecord>.makeStream(bufferingPolicy: .bufferingNewest(64))
        let id = UUID()
        followers[conversation, default: [:]][id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { @MainActor in
                self?.followers[conversation]?[id] = nil
                if self?.followers[conversation]?.isEmpty == true { self?.followers[conversation] = nil }
            }
        }
        return stream
    }

    /// One `conversation.presented` event, as sent: `{ id, record }`. A record the app cannot read is dropped.
    func take(_ line: Data) {
        struct Event: Decodable {
            let id: Int
            let record: PresentationRecord
        }
        guard let event = try? JSONDecoder().decode(Event.self, from: line), let listening = followers[event.id] else { return }
        for continuation in listening.values { continuation.yield(event.record) }
    }
}

/// A page's files for `PresentedPageView`, fetched from the engine with `presented.file`, by the manifest's path.
struct EnginePresentedFiles: PresentedFiles {
    let engine: EngineClient
    let conversation: Int
    let presentation: String
    let version: Int
    let item: Int

    func bytes(of file: PresentedFile) async throws -> Data {
        try await engine.presentedFile(conversation: conversation, presentation: presentation, version: version, item: item, path: file.path).data
    }
}

/// What `presented.page` answers, `{ entry, files: [{ path, bytes, type }] }`, as `PresentedPageView` takes it.
enum PresentedListing {
    private struct Listing: Decodable {
        struct File: Decodable {
            let path: String
            let bytes: Int
            let type: String
        }

        /// A file whose path, size or type cannot be read is left out, not the whole page.
        struct Kept: Decodable {
            let file: File?
            init(from decoder: any Decoder) throws { file = try? File(from: decoder) }
        }

        let entry: String
        let files: [Kept]
    }

    /// The page's entry and files, by path. A page whose entry is not among its files cannot be drawn.
    static func page(from data: Data) throws -> PresentedPage {
        guard let listing = try? JSONDecoder().decode(Listing.self, from: data) else {
            throw EngineError(message: "The page's list of files cannot be read.")
        }
        let files = listing.files.compactMap(\.file).filter { $0.bytes >= 0 }
            .map { PresentedFile(path: $0.path, size: $0.bytes, mimeType: $0.type) }
            .sorted { $0.path < $1.path }
        guard files.contains(where: { $0.path == listing.entry }) else { throw EngineError(message: "The page's list of files cannot be read.") }
        return PresentedPage(entry: listing.entry, files: files)
    }
}
