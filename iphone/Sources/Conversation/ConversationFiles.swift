import EngineKit
import Foundation
import PiModels
import SwiftUI

/// The Files picker supplies the same security-scoped file URLs as a share by file URL. Use the share reader and
/// preparation, then carry the prepared attachments in the composer instead of saving a draft to the share folder.
@MainActor
struct ConversationFileSelection {
    let attachments: [ShareAttachment]
    let problems: [String]

    static func read(_ urls: [URL], alreadyAttached: Int) async -> Self {
        var raw: [ShareRaw] = []
        var room = max(0, ShareLimits.attachments - alreadyAttached)
        var overflow = false
        for url in urls {
            let file = ShareItemLoader.read(file: url)
            if case .problem = file {
                raw.append(file)
            } else if room > 0 {
                raw.append(file)
                room -= 1
            } else {
                overflow = true
            }
        }
        let content = await Task.detached(priority: .userInitiated) { [raw] in ShareContent.prepare(raw) }.value
        var problems = content.problems
        if overflow { problems.append(countRefusal) }
        return Self(attachments: ShareMessage.compose(instructions: "", content: content)?.attachments ?? [], problems: problems)
    }

    static let countRefusal = "A message carries at most \(ShareLimits.attachments) attachments; the rest were left out."
}

@MainActor
struct ConversationFileMessage {
    static let tooLarge = "This is too large to send in one message. Share less of it at a time."
    static let unconfirmed = "The message may have been sent. Check the conversation before sending it again."
    let draft: ShareDraft
    let steer: Bool
    let tellWhenAnswered: Bool

    init(id: Int, text: String, files: [ShareAttachment], photos: [ConversationPicture], steer: Bool, tellWhenAnswered: Bool) {
        let destination = ShareDestination(conversation: id, kind: .agent, title: "", project: nil)
        let pictures = photos.map { ShareAttachment.picture(name: $0.name, mimeType: $0.mimeType, data: $0.data) }
        draft = ShareDraft(writtenAt: Date(), destination: destination, text: text, attachments: files + pictures)
        self.steer = steer
        self.tellWhenAnswered = tellWhenAnswered
    }

    var parameters: [String: Any] {
        var params = draft.submitParameters
        params["mode"] = steer ? "steer" : "queue"
        if tellWhenAnswered { params["tellWhenAnswered"] = true }
        return params
    }

    func deliver(on requests: ConversationMenuRequests) async -> ConversationRequests.SendOutcome {
        await deliver(live: { requests.parityChannelIsCurrent }, call: { method, parameters in
            let reply: JSONValue
            do { reply = try await requests.callOnParityChannel(method, parameters) }
            catch is ConversationMenuRequests.ConnectionChanged {
                throw EngineError(message: AppShareSender.waitsForTheMac)
            }
            guard reply["submissionId"]?.intValue != nil else { throw MissingSubmission() }
        })
    }

    func deliver(live: @escaping @MainActor () -> Bool,
                 call: @escaping @MainActor (String, [String: Any]) async throws -> Void) async -> ConversationRequests.SendOutcome {
        if let why = TypedTextLimit.refusal(draft.text) { return .refused(why) }
        if draft.attachments.count > ShareLimits.attachments { return .refused(ConversationFileSelection.countRefusal) }
        let params = parameters
        guard let encoded = try? JSONSerialization.data(withJSONObject: params), encoded.count <= ShareLimits.messageBytes else {
            return .refused(Self.tooLarge)
        }
        // No retry in a cache session or a write into the share folder. The draft with attachments never takes the
        // Outbox branch of AppShareSender; a lost reply is not a definite refusal.
        var attempted = false
        let sender = AppShareSender(way: { live() ? .channel : .outbox }, call: { method, _ in
            attempted = true
            do { try await call(method, params) }
            catch is MissingSubmission { throw EngineError(message: Self.unconfirmed, unanswered: true) }
        }, keep: { _ in throw MissingSubmission() })
        switch await sender.deliver(draft) {
        case .taken: return .sent
        case .refused(let why): return .refused(why)
        case .unreachable(let why): return attempted ? .unconfirmed(Self.unconfirmed) : .refused(why)
        case .kept: return .unconfirmed(Self.unconfirmed)
        }
    }

    private struct MissingSubmission: Error {}
}

struct ConversationDraftFiles {
    struct Entry: Identifiable, Equatable {
        let id = UUID()
        let attachment: ShareAttachment
    }

    private(set) var entries: [Entry] = []
    var isEmpty: Bool { entries.isEmpty }

    func shareRoom(photos: Int) -> Int {
        max(0, ShareLimits.attachments - photos - entries.count)
    }

    func photoRoom(photos: Int) -> Int {
        // Photos alone use the conversation picture limit; a mixed message also has to fit the share limit.
        let pictureRoom = max(0, ConversationPictureLimits.count - photos)
        return isEmpty ? pictureRoom : min(pictureRoom, shareRoom(photos: photos))
    }

    mutating func append(_ attachments: some Sequence<ShareAttachment>) {
        entries += attachments.map { Entry(attachment: $0) }
    }

    mutating func remove(_ id: Entry.ID) {
        entries.removeAll { $0.id == id }
    }

    func send(ordinary: () -> Void, withFiles: ([ShareAttachment]) -> Void) {
        if isEmpty { ordinary() }
        else { withFiles(entries.map(\.attachment)) }
    }
}

struct ConversationFileStrip: View {
    let files: [ConversationDraftFiles.Entry]
    let remove: (ConversationDraftFiles.Entry.ID) -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack {
                ForEach(files) { entry in
                    let file = entry.attachment
                    HStack {
                        Label(file.name, systemImage: file.isPicture ? "photo" : "doc")
                            .lineLimit(1)
                        Button("Take off \(file.name)", systemImage: "xmark.circle.fill") { remove(entry.id) }
                            .labelStyle(.iconOnly)
                            .buttonStyle(.plain)
                    }
                    .font(.subheadline)
                    .padding(8)
                    .background(.fill.tertiary, in: RoundedRectangle(cornerRadius: 10))
                }
            }
            .padding(.horizontal, 16)
        }
        .scrollIndicators(.hidden)
    }
}
