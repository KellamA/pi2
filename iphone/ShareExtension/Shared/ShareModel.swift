import Foundation
import Observation
import UIKit

/// What the share page holds: what was shared, as it is read and prepared; where it can go and where it goes; the
/// person's line of instructions; and, once Save for pi² is pressed, the draft written for the app (`ShareDrop`).
@MainActor
@Observable
final class ShareModel {
    enum Loading: Equatable {
        case reading
        case ready(ShareContent)
    }

    private(set) var loading: Loading = .reading
    /// Where a share can go, as the app last wrote it; nil when that is not known (no list yet, too old, or no shared
    /// folder at all, as in an unsigned build).
    private(set) var destinations: ShareDestinations?
    var choice: ShareDestination?
    var instructions = ""
    /// Why the draft could not be saved, in the person's words.
    private(set) var saveProblem: String?
    private(set) var confirmation: Confirmation?
    private(set) var savingReminder = false
    /// Whether what is shown is a debug build's sample, which the page says plainly.
    let isSample: Bool

    static let saveLabel = "Save for pi²"
    static let nextOpen = "pi² sends it to your Mac the next time you open pi²."

    struct Confirmation {
        let message = "Saved. It goes to your Mac when you next open pi²."
        let reachability: String?

        init(draft: ShareDraft) {
            reachability = draft.mayWaitInMailbox ? nil : "It goes only while your Mac can be reached, and waits on this iPhone for a day at most."
        }
    }

    @ObservationIgnored private let drop: ShareDrop?
    @ObservationIgnored private let reminderCentre: (any ShareReminderCentre)?
    @ObservationIgnored private let now: () -> Date

    init(drop: ShareDrop?, isSample: Bool = false, reminderCentre: (any ShareReminderCentre)? = nil, now: @escaping () -> Date = { Date() }) {
        self.drop = drop
        self.isSample = isSample
        self.reminderCentre = reminderCentre
        self.now = now
        destinations = drop?.destinations(at: now())
        if let list = destinations?.destinations {
            let last = drop?.lastConversation
            choice = list.first { $0.conversation == last } ?? list.first
        }
    }

    /// A debug build's sample list in place of the app's, for a picture; never in a release build.
    #if DEBUG
    func showSample(_ list: ShareDestinations?) {
        destinations = list
        choice = list?.destinations.first
    }
    #endif

    var content: ShareContent? {
        if case .ready(let content) = loading { content } else { nil }
    }

    /// Reads the extension context's items, then prepares them off the main thread.
    func load(_ items: [NSExtensionItem]) async {
        await prepare(await ShareItemLoader.load(items))
    }

    func load(_ providers: [NSItemProvider]) async {
        await prepare(await ShareItemLoader.load(providers))
    }

    func prepare(_ raw: [ShareRaw]) async {
        loading = .reading
        let content = await Task.detached(priority: .userInitiated) { ShareContent.prepare(raw) }.value
        loading = .ready(content)
    }

    /// Why the draft is not ready to save, if it is not.
    var holdBack: String? {
        guard let content else { return nil }
        if !content.hasContent { return "Nothing here can be sent." }
        if destinations?.destinations.isEmpty != false { return nil }
        if choice == nil { return "Choose where it goes." }
        return nil
    }

    var canSave: Bool {
        confirmation == nil && content?.hasContent == true && choice != nil && holdBack == nil
    }

    /// A successful write shows the confirmation, even if iOS cannot post the reminder.
    @discardableResult
    func save() async -> Bool {
        saveProblem = nil
        guard canSave, let content, let choice, let drop else { return false }
        guard let message = ShareMessage.compose(instructions: instructions, content: content) else {
            saveProblem = "Nothing here can be sent."
            return false
        }
        // The message's words are held to the engine's 1 MB from a phone (#924), in its words; the page stays open.
        if let tooLong = TypedTextLimit.refusal(message.text) {
            saveProblem = tooLong
            return false
        }
        let draft = ShareDraft(writtenAt: now(), destination: choice, text: message.text,
                               attachments: message.attachments, kind: ShareKind.of(content))
        guard draft.encodedSize <= ShareLimits.messageBytes else {
            saveProblem = "This is too large to send in one message. Share less of it at a time."
            return false
        }
        do {
            try drop.add(draft)
        } catch {
            saveProblem = error.localizedDescription
            return false
        }
        drop.rememberLast(choice.conversation)
        confirmation = Confirmation(draft: draft)
        if let reminderCentre {
            // Keep Done from closing the extension while its request is still in flight.
            savingReminder = true
            defer { savingReminder = false }
            await ShareReminder.post(for: draft.id, in: drop, at: now(), on: reminderCentre)
        }
        return true
    }
}
