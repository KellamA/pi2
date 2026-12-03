import EngineKit
import Foundation
import Observation
import PiModels

// What an agent presented, on the phone (#1213, piece 2; docs/design/iphone-presenting.md, option A): the conversation's
// presentations as the Mac lists them, fed to the page; the page's asks for their pictures, checked against that list and
// answered with `presented.picture` one at a time; and the check that opens the phone's own answer card for a `present`
// question. Pictures are never kept here: each goes to the page as it comes, and the page holds it in memory only while
// the conversation is open (docs/iphone-app.md, "What an agent presented").

/// One item of one version of a presentation, as the page names it ("p2", version 2, item 0).
struct PresentedPictureRef: Hashable, Sendable {
    let presentation: String
    let version: Int
    let item: Int

    /// As the page's `image` message names it back.
    var json: [String: Any] { ["presentation": presentation, "version": version, "item": item] }
}

/// A presented picture as the Mac sent it for a phone, once it is checked: its type, and its bytes in base64 as the page
/// takes them.
struct PresentedPicture: Equatable, Sendable {
    let mimeType: String
    let data: String
}

/// What the phone takes, and what it refuses, of a presentation (docs/iphone.md 5.7, "What an agent presented").
enum PresentedForPhone {
    /// The pictures the Mac makes a phone's copy of: never an SVG, which is shown on the Mac only.
    static let sentTypes: Set<String> = ["image/png", "image/jpeg", "image/gif", "image/webp"]
    /// What `presented.picture` answers a phone: the Mac's copy, a PNG or a JPEG, nothing else.
    static let answerTypes: Set<String> = ["image/png", "image/jpeg"]
    /// The largest copy the Mac makes (8 MB), and so the longest answer: its base64.
    static let largestCopy = 8 * 1024 * 1024
    static let largestBase64 = (largestCopy + 2) / 3 * 4

    /// The item the page asked for, if the conversation's presentations as the Mac listed them have it and it is of a kind
    /// a phone is sent: a picture of a type the Mac copies, or a page whose picture the Mac has drawn.
    static func item(_ ref: PresentedPictureRef, in records: [String: PresentationRecord]) -> PresentedItem? {
        guard let version = records[ref.presentation]?.version(ref.version), version.items.indices.contains(ref.item) else { return nil }
        let item = version.items[ref.item]
        return isSent(item) ? item : nil
    }

    static func isSent(_ item: PresentedItem) -> Bool {
        switch item.kind {
        case .picture: sentTypes.contains(item.mimeType.lowercased())
        case .page: item.snapshot?.isDrawn == true
        }
    }

    /// The answer to `presented.picture`, if it is what the contract says it is: a PNG or a JPEG of at most 8 MB, in
    /// base64, whose first bytes are of the type it names. Anything else is refused, before it reaches the page.
    static func picture(from answer: JSONValue) -> PresentedPicture? {
        picture(mimeType: answer["mimeType"]?.stringValue, data: answer["data"]?.stringValue)
    }

    static func picture(mimeType: String?, data: String?) -> PresentedPicture? {
        // The length first, so that an answer far too long is never decoded.
        guard let mimeType, answerTypes.contains(mimeType), let data, !data.isEmpty, data.utf8.count <= largestBase64,
              let bytes = Data(base64Encoded: data), bytes.count <= largestCopy, starts(bytes, as: mimeType) else { return nil }
        return PresentedPicture(mimeType: mimeType, data: data)
    }

    private static let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
    private static let jpegSignature: [UInt8] = [0xFF, 0xD8, 0xFF]

    /// Whether `bytes` begin as a picture of `type` does.
    static func starts(_ bytes: Data, as type: String) -> Bool {
        let signature = type == "image/png" ? pngSignature : type == "image/jpeg" ? jpegSignature : []
        return !signature.isEmpty && bytes.count > signature.count && bytes.prefix(signature.count).elementsEqual(signature)
    }
}

/// The page's asks for presented pictures, answered one at a time (#1213). Each is checked against the conversation's
/// presentations as the Mac listed them before it is asked for; asked before the list has come, it waits for it. Every
/// ask is answered once, with the picture or without it (the page's failed picture), and nothing is asked again unless
/// the page asks again: a refusal is never retried here.
@MainActor
final class PresentedPictureQueue {
    /// What the asks are checked against.
    enum Records: Equatable {
        /// The Mac's list has not come yet: asks wait for it.
        case loading
        /// The conversation's presentations, by id, as the Mac listed them and then changed them.
        case read([String: PresentationRecord])
        /// The list could not be read (an older Mac, a refusal): nothing can be checked, so every ask is refused.
        case unread
    }

    /// Asks waiting at once, at most: the page asks only for what is on screen, so this is far more than it needs.
    static let waitingLimit = 64

    private let fetch: @MainActor (PresentedPictureRef) async -> PresentedPicture?
    private let deliver: @MainActor (PresentedPictureRef, PresentedPicture?) -> Void
    private var records = Records.loading
    /// Asked before the list came.
    private var held: [PresentedPictureRef] = []
    /// Checked, and waiting their turn.
    private var waiting: [PresentedPictureRef] = []
    private var running: PresentedPictureRef?
    /// Which conversation's asks these are: an answer for one before `reset` goes nowhere.
    private var generation = 0

    init(fetch: @escaping @MainActor (PresentedPictureRef) async -> PresentedPicture?, deliver: @escaping @MainActor (PresentedPictureRef, PresentedPicture?) -> Void) {
        self.fetch = fetch
        self.deliver = deliver
    }

    /// The page asked for this picture.
    func ask(_ ref: PresentedPictureRef) {
        switch records {
        case .loading:
            guard !held.contains(ref) else { return }
            guard held.count < Self.waitingLimit else { return deliver(ref, nil) }
            held.append(ref)
        case .unread:
            deliver(ref, nil)
        case .read(let records):
            guard PresentedForPhone.item(ref, in: records) != nil else { return deliver(ref, nil) }
            guard running != ref, !waiting.contains(ref) else { return }
            guard waiting.count < Self.waitingLimit else { return deliver(ref, nil) }
            waiting.append(ref)
            next()
        }
    }

    /// What the asks are checked against now. Those held for the list are checked once it has come, or refused.
    func take(_ records: Records) {
        guard records != self.records else { return }
        self.records = records
        guard records != .loading, !held.isEmpty else { return }
        let held = self.held
        self.held = []
        for ref in held { ask(ref) }
    }

    /// Another conversation, or the page loaded again: what was asked goes nowhere. The request on its way, if any, ends
    /// before the next is made.
    func reset() {
        generation += 1
        held = []
        waiting = []
        records = .loading
    }

    private func next() {
        guard running == nil, !waiting.isEmpty else { return }
        let ref = waiting.removeFirst()
        // Checked again as its turn comes: the list may have changed since it was asked for.
        guard case .read(let records) = records, PresentedForPhone.item(ref, in: records) != nil else {
            deliver(ref, nil)
            return next()
        }
        running = ref
        let generation = generation
        Task { [weak self, fetch] in
            let picture = await fetch(ref)
            guard let self else { return }
            running = nil
            if generation == self.generation { deliver(ref, picture) }
            next()
        }
    }
}

/// A conversation's presentations as the Mac lists them (`presented.list`) and then changes them
/// (`conversation.presented`), for the page's cards and for checking what the page asks. Only this live list authorizes
/// picture requests. The store keeps records separately for drawing the cards when the Mac can't be reached.
@MainActor
@Observable
final class ConversationPresentations {
    enum Reading: Equatable {
        case notYet
        case read
        /// The Mac refused the list, or no answer came: an older Mac, or a dropped line.
        case refused
    }

    private(set) var records: [String: PresentationRecord] = [:]
    private(set) var reading = Reading.notYet
    @ObservationIgnored private var followed: Int?

    /// What the page can draw. A sealed snapshot is not authority to fetch a picture; only the live list is.
    func forPage(_ conversation: Int, reachable: Bool, store: PhoneStore?) -> [String: PresentationRecord] {
        if !reachable, let store { return store.presentations(in: conversation) }
        return followed == conversation ? records : [:]
    }

    /// What the page's asks are checked against.
    var forAsks: PresentedPictureQueue.Records {
        switch reading {
        case .notYet: .loading
        case .read: .read(records)
        case .refused: .unread
        }
    }

    /// No list will come for `conversation` (the demo): what the page asks for is refused.
    func unread(_ conversation: Int) {
        followed = conversation
        records = [:]
        reading = .refused
    }

    /// Reads the list and follows its changes until the task is cancelled (the screen goes, or the Mac is out of reach).
    /// The changes are followed before the list is asked for, so that one made while it is read is not missed: what they
    /// bring is newer than the list.
    func follow(
        _ conversation: Int, list: () async throws -> [PresentationRecord], events: ConversationPresentedEvents,
        keep: ([String: PresentationRecord]) -> Void = { _ in }
    ) async {
        if followed != conversation {
            followed = conversation
            records = [:]
            reading = .notYet
        } else if reading == .refused {
            // Asked again, once the Mac is reached again: what the page asks meanwhile waits for this answer, rather than
            // being refused for the last one.
            reading = .notYet
        }
        let updates = events.follow(conversation)
        do {
            let listed = try await list()
            guard !Task.isCancelled else { return }
            records = Dictionary(listed.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
            reading = .read
            keep(records)
        } catch {
            guard !Task.isCancelled else { return }
            // A list read before stays: it is the Mac's, and the changes that follow still come.
            if reading != .read { reading = .refused }
        }
        for await record in updates {
            guard !Task.isCancelled else { return }
            records[record.id] = record
            // The store's recording transport also sees events. An event buffered while the list was read may have
            // arrived at the store first; put the newer records back after keeping the list.
            if reading == .read { keep(records) }
        }
    }
}

/// Who follows which conversation's `conversation.presented`, as the session's host hears it (`AppSession.handle`).
@MainActor
final class ConversationPresentedEvents {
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

    /// One `conversation.presented` event, as sent: `{ id, record }`. A record the phone cannot read is dropped.
    func take(_ line: Data) {
        struct Event: Decodable {
            let id: Int
            let record: PresentationRecord
        }
        guard let event = try? JSONDecoder().decode(Event.self, from: line), let listening = followers[event.id] else { return }
        for continuation in listening.values { continuation.yield(event.record) }
    }
}

/// Whether the page is told its Mac can be reached (`macReachable`): connected to it, by any path, or the demo, and the
/// client connected. Reaching for it, or out of reach with the store's last state, is not: no picture could come.
enum PresentedReach {
    static func macReachable(_ connection: AppSession.Connection, engineConnected: Bool) -> Bool {
        switch connection {
        case .connected, .demo: engineConnected
        case .notPaired, .connecting, .outOfReach: false
        }
    }

    /// Whether the screen asks for the conversation's presentations: from a Mac, not from the demo, whose script does
    /// not answer `presented.list` yet (#1213's piece 5 adds it, and this case with it). In the demo the list counts as
    /// not read, so a picture asked for there is refused at once rather than waiting.
    static func asksForTheList(_ connection: AppSession.Connection) -> Bool {
        if case .demo = connection { false } else { true }
    }
}

/// The check before the phone opens its own answer card for a `present` question the page named (#1213): the need must
/// be one the Mac's own list of what waits has, a `present` question (a decision with a presentation), waiting in this
/// conversation. The page names only the need's id; everything the card shows is read from the Mac's list.
enum ConversationQuestion {
    static func waiting(_ need: String, in conversation: Int, needs: [NeedItem]) -> NeedItem? {
        needs.first { candidate in
            guard candidate.id == need, candidate.kind == "decision", let presentation = candidate.presentation else { return false }
            return candidate.conversationId == conversation || presentation.conversationId == conversation
        }
    }

    /// What the page shows for a question that is not one waiting here: answered, withdrawn, another conversation's, or
    /// never one.
    static let notWaiting = "This question is no longer waiting."
}

/// When the screen reads its conversation's presentations again: another conversation, or the Mac reached again.
struct PresentedFollow: Equatable {
    let conversation: Int
    let reachable: Bool
}
