import Foundation
import PiModels

/// What the screen shows around the transcript, read from what the engine sent of the conversation: what the run is
/// doing, what was sent and waits, what waits for the person, and whether the conversation can be written to. The
/// lines and labels are the Mac's (`ChatView`), so that both say the same thing.
struct ConversationStatus: Equatable {
    /// A message on its way, or waiting in the conversation's queue: the outgoing and queued chips above the field.
    struct Chip: Identifiable, Equatable {
        enum Kind: Equatable {
            /// Handed to the client, not yet taken by the engine; `macAway` while the engine is not connected.
            case sending(macAway: Bool)
            /// The engine has it; the conversation does not show it yet.
            case sent
            /// In the conversation's queue, to be read later; it can be taken back by its submission.
            case queued(submission: Int)
            /// Kept in the phone's Outbox, written while the Mac could not be reached (#1284): it opens the Outbox.
            case kept(Kept)
        }

        /// Where a message the Outbox keeps stands, as its card in the Outbox says.
        enum Kept: Equatable {
            /// Not yet taken by the Mac: waiting, or being handed over.
            case waiting
            /// Left in the Mac's mailbox at pi²'s relay, with no receipt from the Mac yet.
            case inRelay
            /// Not sent: the Mac refused it, or it waited too long without leaving the phone. Its text is in the Outbox, to
            /// send again.
            case notSent
            /// Handed to the Mac's mailbox, or over the channel with no answer, and the Mac can no longer take it, with no
            /// word from it (`OutboxItem.takenNotKnown`): the Mac may have taken it, so it is not said to be not sent
            /// (#1254, items 123 and 129).
            case notKnown
        }

        let id: String
        let kind: Kind
        /// What it waits for ("Queued until the answer"), or what is happening to it ("Sending").
        let label: String
        /// Its text, or what it carries.
        let summary: String
    }

    /// A line about the run: summarising, a provider's limit, a retry.
    struct Banner: Identifiable, Equatable {
        enum Tone: Equatable { case accent, warning }
        enum Action: Equatable {
            /// `tryAgain` is nil when it is not offered, false while the conversation is busy.
            case summary(tryAgain: Bool?, errorID: Int?)
            case carryOn(since: Double, groups: [ConversationModelGroup])
        }
        let id: String
        let text: String
        let symbol: String
        let tone: Tone
        var action: Action? = nil
    }

    /// How the last run ended without an answer.
    struct Failure: Equatable {
        let message: String
        /// The person stopped it.
        let stopped: Bool
        /// Continue resumes it.
        let canContinue: Bool
    }

    /// Something waiting for the person in this conversation or its sub-chats, answered under Needs you.
    struct Waiting: Identifiable, Equatable {
        let id: String
        let text: String
    }

    enum Archived: Equatable {
        /// It is in the archive.
        case itself
        /// It is a sub-chat of this archived conversation.
        case parent(Int)
    }

    var agentName = "the agent"
    /// A chat with pi²'s own assistant: no agent to name, and a message sent while it answers waits for the answer.
    var isChat = false
    /// A project's side chat (#1364): asked about the project, its questions steered or queued as the Mac's pane words them.
    var isSideChat = false
    var busy = false
    /// A sub-chat: a message to it goes to the agent directly, and the orchestrator is told.
    var isSubChat = false
    var archived: Archived?
    var banners: [Banner] = []
    var failure: Failure?
    /// While it works: what a message sent now would wait for, steered or queued.
    var arrivalSteered: String?
    var arrivalQueued: String?
    var chips: [Chip] = []
    var waiting: [Waiting] = []
    /// The conversation's model, when it is known not to take pictures.
    var blindModel: String?

    /// The field's placeholder, as the Mac's.
    func placeholder(steer: Bool) -> String {
        if isChat { return busy ? "Write your next message…" : "Ask anything" }
        if isSideChat {
            if busy { return steer ? "Add to your question while it answers…" : "Ask next, once it has answered…" }
            return "Ask about the project. The orchestrator is not told."
        }
        if busy { return steer ? "Steer \(agentName) while it works…" : "Queue a follow-up for \(agentName)…" }
        return isSubChat ? "Message \(agentName) directly…" : "Message \(agentName)…"
    }

    /// What the screen reads of the engine's view of the conversation, and of the Outbox's items (`kept`, the whole
    /// Outbox as it is shown now, `Outbox.shown`: this reads its messages to this conversation).
    static func make(
        conversationID: Int, state: ConversationState?, agentName: String?, outgoing: [OutgoingMessage], connected: Bool,
        inbox: [InboxItem], needs: [TranscriptFeed.Need], archivedInLibrary: Bool, models: [ModelInfo], chat: Bool = false,
        kept: [OutboxItem] = [], sideChat: Bool = false
    ) -> ConversationStatus {
        var status = ConversationStatus()
        status.isSideChat = sideChat || state?.sideChat != nil
        status.isChat = !status.isSideChat && (chat || state?.chat == true)
        let name = status.isSideChat ? "the side chat" : agentName ?? (status.isChat ? "pi²’s assistant" : "the agent")
        status.agentName = name
        status.busy = state?.busy ?? false
        status.isSubChat = state?.agent.parent != nil

        if archivedInLibrary {
            status.archived = .itself
        } else if state?.archived == true {
            status.archived = state?.agent.parent.map { .parent($0) } ?? .itself
        }

        if state?.compacting == true {
            status.banners.append(Banner(id: "compacting", text: "Summarising earlier messages to free up context…", symbol: "arrow.down.right.and.arrow.up.left", tone: .accent))
        }
        if let error = state?.compactionError, state?.compacting != true {
            let action: Banner.Action? = status.isSideChat || !connected ? nil : .summary(
                tryAgain: status.archived == nil ? !status.busy : nil, errorID: state?.compactionErrorId
            )
            status.banners.append(Banner(id: "compaction-error", text: error, symbol: "exclamationmark.triangle", tone: .warning, action: action))
        }
        if let wait = state?.limitWait {
            let groups = status.isSideChat || !connected || status.archived != nil ? [] : ConversationModelGroup.alternatives(
                to: wait.model ?? state?.agent.model, from: models
            )
            let action: Banner.Action? = groups.isEmpty ? nil : .carryOn(since: wait.since, groups: groups)
            status.banners.append(Banner(id: "limit", text: wait.sentence, symbol: "hourglass", tone: .warning, action: action))
        } else if let retry = state?.retry {
            let text = retry.closed == true ? "The provider closed the connection. Trying again…"
                : retry.network == true ? "No network just now. Trying again…"
                : "The request failed and will be retried: \(retry.error)"
            status.banners.append(Banner(id: "retry", text: text, symbol: "arrow.clockwise", tone: .warning))
        }
        // A chat whose web switch is off says so above its field, so an answer that reads no pages is understood (the
        // Mac's `ChatWebOffNote`, #1358).
        if status.isChat, state?.web == false {
            status.banners.append(Banner(id: "web-off", text: "The web is off for this chat. Answers come from what the model already knows.", symbol: "network.slash", tone: .accent))
        }

        if let failure = state?.failure, !status.busy {
            status.failure = Failure(
                message: failure.message, stopped: failure.reason == "aborted",
                canContinue: failure.reason != "nothing_to_answer" && status.archived == nil
            )
        }

        // A chat's message always waits for the answer, which the Mac does not say either.
        if status.busy, !status.isChat, let waits = state?.messageWaits {
            let agent = status.isSideChat ? "The side chat" : agentName ?? "The agent"
            status.arrivalSteered = waits.sentence(agent: agent, steer: true, limit: state?.limitWait)
            status.arrivalQueued = waits.sentence(agent: agent, steer: false, limit: state?.limitWait)
        }

        // A message the Outbox took is answered as taken (`CachedTransport`), so the client shows it "Sent" for a moment
        // and lets it go: it is the Outbox's chip that says where it is, for as long as the Outbox keeps it (#1284).
        let mine = kept.filter { $0.kind == .message && $0.conversation == conversationID }
        let keptRequests = Set(mine.compactMap { $0.parameters["requestId"] as? String })
        for message in outgoing where !keptRequests.contains(message.id) {
            let kind: Chip.Kind = message.submission == nil ? .sending(macAway: !connected) : .sent
            let label = message.submission != nil ? "Sent" : connected ? "Sending" : "Sending when your Mac is back"
            status.chips.append(Chip(id: "out-\(message.id)", kind: kind, label: label, summary: message.summary))
        }
        for item in mine {
            let chip: (Chip.Kept, String)? = switch item.state {
            case .waiting, .sending: (.waiting, "Waiting for your Mac")
            case .inMailbox: (.inRelay, "Left in pi²’s relay for your Mac")
            case .notKnown: (.notKnown, "Can’t tell if your Mac got it")
            case .notSent: (.notSent, "Not sent")
            case .alreadyTaken: nil
            }
            if let (kind, label) = chip {
                status.chips.append(Chip(id: "kept-\(item.id)", kind: .kept(kind), label: label, summary: item.summary))
            }
        }
        for item in state?.queued ?? [] {
            status.chips.append(Chip(id: "queued-\(item.id)", kind: .queued(submission: item.id), label: queuedLabel(item, state: state), summary: summary(of: item)))
        }

        for item in inbox where item.rootConversationId == conversationID {
            let who = item.agentName ?? name
            let what = item.kind == "approval" ? "\(who) needs approval: \(item.title)" : "\(who) asks: \(item.question ?? item.title)"
            status.waiting.append(Waiting(id: "inbox-\(item.id)", text: what))
        }
        for need in needs where need.conversationId == conversationID {
            let who = need.agentName ?? name
            let what = need.kind == "rule" ? "\(who) proposes a rule" : "\(who) asks for more reach"
            status.waiting.append(Waiting(id: "need-\(need.id)", text: need.change.map { "\(what): \($0.summary)" } ?? what))
        }

        if let ref = state?.agent.model, let model = models.first(where: { $0.ref == ref }), model.vision == false {
            status.blindModel = model.name
        }
        return status
    }

    /// What a queued message waits for, on its chip (the Mac's `queuedLabel`).
    static func queuedLabel(_ item: QueuedInput, state: ConversationState?) -> String {
        guard item.mode == "steer" else { return "Queued until the answer" }
        if let limit = state?.limitWait { return "After \(limit.provider)’s \(limit.kind == "overloaded" ? "overload" : "limit"), \(limit.untilText)" }
        return state?.messageWaits?.waitingFor.map { "After \($0)" } ?? "Steering"
    }

    /// One line for a queued message: what was typed, or what it carries.
    static func summary(of item: QueuedInput) -> String {
        let carried = item.attachments ?? []
        if carried.isEmpty { return item.text }
        let names = carried.count == 1 ? carried[0].name : "\(carried.count) attachments"
        return item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? names : "\(item.text) · \(names)"
    }
}

/// Models the Mac offers this device, in the provider groups used by the side chat and both kinds of wait banner.
struct ConversationModelGroup: Equatable {
    let provider: String
    let name: String
    let models: [ModelInfo]

    static func offered(_ models: [ModelInfo]) -> [Self] {
        Dictionary(grouping: models.filter { $0.hidden != true }, by: \.provider)
            .compactMap { provider, rows in rows.first.map { Self(provider: provider, name: $0.providerName, models: rows) } }
            .sorted { lhs, rhs in
                let order = lhs.name.localizedCaseInsensitiveCompare(rhs.name)
                return order == .orderedSame ? lhs.provider < rhs.provider : order == .orderedAscending
            }
    }

    static func alternatives(to waitingModel: ModelRef?, from models: [ModelInfo]) -> [Self] {
        offered(models.filter { $0.ref != waitingModel })
    }
}
