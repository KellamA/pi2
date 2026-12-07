import EngineKit
import Foundation
import Observation
import PiModels

/// What the side chat's menus and banners read. The next question's model is not necessarily the running model.
struct SideChatReading {
    enum Source: String {
        case project, last, orchestrator, none
    }

    struct ProviderGroup: Equatable {
        let provider: String
        let name: String
        let models: [ModelInfo]
    }

    let source: Source?
    let selectedModel: ModelRef?
    let modelLabel: String
    let modelHelp: String
    let goneLine: String?
    let thinkingLevel: String?
    let thinkingLabel: String?
    let thinkingLevels: [String]
    let modelGroups: [ProviderGroup]
    let carryOnGroups: [ProviderGroup]
    let putAway: Bool

    static let providersHelp = "Providers are signed in on your Mac, in Settings › Providers."
    static let putAwayWords = "This side chat was put away. You can read it in the Archive; to ask again, start a new side chat."

    init(id: Int, state: ConversationState?, archived: [ArchivedConversation], models: [ModelInfo]) {
        putAway = state?.archived == true || archived.contains { $0.id == id && $0.sideChat != nil }
        let choice = putAway ? nil : state?.sideChatModel
        let source = choice.flatMap { Source(rawValue: $0.from) }
        self.source = source
        let next = source == Source.none ? nil : choice?.next
        selectedModel = next?.ref
        func name(_ ref: ModelRef) -> String { models.first { $0.ref == ref }?.name ?? ref.modelId }
        modelLabel = source == Source.none ? "No model available" : next.map { name($0.ref) } ?? "Model"
        let origin = switch source {
        case .some(.project): "It is the one picked for this project’s side chats."
        case .some(.last): "None is picked for this project, so it is the one last picked for any side chat."
        case .some(.orchestrator): "None is picked, so it is the orchestrator’s."
        case .some(.none): "None it could use is offered now."
        case nil: ""
        }
        modelHelp = ["The model for this project’s side chats, from the next question.", origin].filter { !$0.isEmpty }.joined(separator: " ")
        if let gone = choice?.gone {
            let chosen = name(gone)
            if let next {
                goneLine = "\(chosen) is not offered now: its provider is signed out or the model was removed. The next question is answered on \(name(next.ref)) instead; choose another model below, or connect it in Settings on your Mac."
            } else {
                goneLine = "\(chosen) is not offered now, and no other model the side chat could use is: sign in to its provider again in Settings › Providers on your Mac, or choose a model that is offered below."
            }
        } else {
            goneLine = nil
        }
        let offered = models.filter { $0.hidden != true }
        let levels = next.flatMap { next in offered.first { $0.ref == next.ref }?.thinkingLevels } ?? []
        thinkingLevels = levels
        thinkingLevel = next?.thinkingLevel
        thinkingLabel = levels.isEmpty ? nil : next?.thinkingLevel.map { "Thinking: \($0.capitalized)" } ?? "Thinking"
        modelGroups = Self.groups(offered)
        if let wait = state?.limitWait, !putAway {
            let waitingModel = wait.model ?? state?.agent.model
            carryOnGroups = Self.groups(offered.filter { $0.ref != waitingModel })
        } else {
            carryOnGroups = []
        }
    }

    private static func groups(_ models: [ModelInfo]) -> [ProviderGroup] {
        Dictionary(grouping: models, by: \.provider)
            .compactMap { provider, rows in rows.first.map { ProviderGroup(provider: provider, name: $0.providerName, models: rows) } }
            .sorted { lhs, rhs in
                let order = lhs.name.localizedCaseInsensitiveCompare(rhs.name)
                return order == .orderedSame ? lhs.provider < rhs.provider : order == .orderedAscending
            }
    }
}

/// Start one reader for the session that owns the hub and search. A capability learned from one connection never
/// authorizes controls on the next. Out of reach, the last answer can only help draw a sheet already known to the phone.
@MainActor
@Observable
final class SideChatCapability {
    enum Availability: Equatable {
        case unavailable
        case keptCopyOnly
        case live(Int)

        var canOpen: Bool { if case .live(let version) = self { return version >= 1 }; return false }
        var hasExtendedMenu: Bool { if case .live(let version) = self { return version >= 2 }; return false }
    }

    private let session: AppSession
    private let attachedNow: @MainActor () -> Bool
    private var askedOn: (any EngineTransport)?
    @ObservationIgnored private var generation = 0
    private var answer: Int = 0
    private var canShowKeptCopy = false

    convenience init(session: AppSession, link: PhoneLink?) {
        self.init(session: session, attachedNow: SideChatRequests.attachmentCheck(session: session, link: link))
    }

    init(session: AppSession, attachedNow: @escaping @MainActor () -> Bool) {
        self.session = session
        self.attachedNow = attachedNow
        follow()
    }

    var availability: Availability {
        if let channel = liveChannel {
            return .live(channel === askedOn ? answer : 0)
        }
        return session.connection != .notPaired && session.connection != .demo && canShowKeptCopy ? .keptCopyOnly : .unavailable
    }

    private var liveChannel: (any EngineTransport)? {
        SideChatRequests.liveChannel(in: session, attachedNow: attachedNow)
    }

    private func follow() {
        let channel = withObservationTracking {
            _ = session.connection
            return liveChannel
        } onChange: { [weak self] in
            Task { @MainActor in self?.follow() }
        }
        if session.connection == .notPaired { canShowKeptCopy = false }
        guard channel !== askedOn else { return }
        answer = 0
        askedOn = channel
        generation += 1
        guard let channel else { return }
        let attempt = generation
        Task { [weak self, weak channel] in
            guard let self, let channel, self.generation == attempt, self.liveChannel === channel else { return }
            let info = try? await self.session.engine.call("engine.info")
            guard self.generation == attempt, self.liveChannel === channel else { return }
            let version = Self.version(in: info)
            self.answer = version
            if case .connected = self.session.connection { self.canShowKeptCopy = version > 0 }
        }
    }

    static func version(in info: JSONValue?) -> Int {
        guard case .number(let number)? = info?["sideChat"], let version = Int(exactly: number), version > 0 else { return 0 }
        return version
    }
}
