import Foundation

/// A stored choice of a model that an earlier pi² ran on this Mac itself (`local/<id>`) (#1736). pi² runs no models
/// itself now (#1738), so no such model is ever offered again, and no sign-in or setting-up brings one back. The engine
/// holds such a choice where it was made rather than putting another model in its place, and what runs on it stops
/// before anything is sent (`localChoice` in engine/src/defaultmodel.ts). These are the words both apps show beside such a
/// choice, so that the person knows to choose another model. The choice, and the label it has always had, are left as
/// they are: only the person changes it. A phone may be paired to a Mac whose pi² is older than the hold and puts another
/// model in its place, and cannot tell from what it is sent, so the phone's words promise the hold only of a Mac whose pi²
/// is up to date, and say to update it and to choose an offered model before sending.
public enum LocalModelGone {
    /// The provider of the models an earlier pi² ran on this Mac.
    public static let provider = "local"

    /// Where the choice is kept, which says what stops on it and where another is chosen.
    public enum Place: Sendable {
        /// The default model for agents (Settings › General), chosen or the model used last.
        case agentDefault
        /// The model new chats start on (Settings › Chat).
        case chatDefault
        /// An agent's own model, in its settings.
        case agent
        /// A conversation's model, in its model menu.
        case conversation
        /// A project's orchestrator's model, in the menu in its hub's bar and on its Settings tab, which has no Continue.
        case orchestrator
        /// A project's side chat's model, in its model menu.
        case sideChat
    }

    /// Whether `ref` is a model that ran on this Mac that `models`, the Mac's whole list (switched-off models included),
    /// does not have now. A model of any other provider is not: those keep their own words ("not connected", "hidden").
    /// An empty list is one not sent yet, since the engine always lists its demo model, so nothing is said from it.
    public static func isGone(_ ref: ModelRef?, in models: [ModelInfo]) -> Bool {
        guard let ref, ref.provider == provider, !models.isEmpty else { return false }
        return !models.contains { $0.ref == ref }
    }

    /// The model an agent with none of its own stops on, from the `agentDefault` event's `using`: one that ran on this Mac
    /// and is gone, whether it was chosen, is the model used last, or is what the engine went to from a chosen model not
    /// available (`fellBack`), since the model used last is held too. Its words then come in place of saying agents start
    /// on it instead, which they do not: they stop. Nil when agents start on `using`.
    public static func heldDefault(_ using: ModelRef?, in models: [ModelInfo]) -> ModelRef? {
        isGone(using, in: models) ? using : nil
    }

    /// The side chat's model the engine holds, trying no other in its place: one that ran on this Mac and the Mac's list
    /// does not have. Either `gone` with `from` "none", or `next` itself, which the engine still names before its first
    /// check of what is offered (after a restart, while it counts every model as offered) and holds once it has checked.
    /// Nil for any other side chat, whose words say what to sign in to or choose as before, and for a list not sent yet.
    public static func heldBySideChat(_ source: SideChatModelSource?, in models: [ModelInfo]) -> ModelRef? {
        guard let source else { return nil }
        let held = source.from == "none" ? source.gone : source.next?.ref
        guard let held, isGone(held, in: models) else { return nil }
        return held
    }

    /// What is said beside the choice: that an earlier pi² ran the model and pi² runs none now, that nothing takes its
    /// place, and where to choose another. On a phone, which lists only the models the Mac offers, it says that only of a
    /// Mac whose pi² is up to date (an older one may use another model), to update it and choose another model before
    /// sending, and where a model not listed is connected.
    public static func words(_ ref: ModelRef, _ place: Place, onPhone: Bool = false) -> String {
        if onPhone { return phoneWords(ref, place) }
        let held = "\(ref.modelId) was run on this Mac by an earlier pi². pi² runs no models itself now, and puts no other model in its place"
        let then = switch place {
        case .agentDefault: ", so agents with no model of their own stop before anything is sent until you choose another model above."
        case .chatDefault: ", so a chat that starts on it stops before anything is sent until you choose another model above or in the chat."
        case .agent: ", so this agent stops before anything is sent until you choose another model above."
        case .conversation: ": choose another model here, then press Continue."
        case .orchestrator: ", so the orchestrator stops before anything is sent until you choose another model in this menu."
        case .sideChat: ", so the side chat answers nothing until you choose another model below, then ask again."
        }
        return held + then
    }

    /// The phone's `words`: the hold said as what a Mac with pi² up to date does, since an older pi² there may use another
    /// model in its place, which the phone cannot tell; then what to do whichever it is.
    private static func phoneWords(_ ref: ModelRef, _ place: Place) -> String {
        let (stops, there) = switch place {
        case .agentDefault: ("agents with no model of their own stop before anything is sent", "above")
        case .chatDefault: ("a chat that starts on it stops before anything is sent", "above or in the chat")
        case .agent: ("this agent stops before anything is sent", "above")
        case .conversation: ("this conversation stops before anything is sent", "here, then press Continue")
        case .orchestrator: ("the orchestrator stops before anything is sent", "in this menu")
        case .sideChat: ("the side chat answers nothing", "below, then ask again")
        }
        return "\(ref.modelId) was run on your Mac by an earlier pi², and pi² runs no models itself now. With pi² up to date on your Mac, \(stops), and no other model is used in its place; an older pi² there may use another model. Update pi² on your Mac before relying on this, and choose a model your Mac offers before you send anything: choose it \(there). " + connectOnTheMac
    }

    /// Where the side chat's model comes from, in its menu's help, when the engine held such a model: in place of "None
    /// it could use is offered now.", which another model offered would make untrue. On a phone, held only by a Mac
    /// whose pi² is up to date (`phoneWords`).
    public static func sideChatOrigin(onPhone: Bool = false) -> String {
        onPhone
            ? "The one picked was run on your Mac by an earlier pi². With pi² up to date there, no other is used in its place."
            : "The one picked was run on this Mac by an earlier pi², and no other is used in its place."
    }

    /// Where the side chat's model comes from, in its menu's help, when the engine ended its next question on no model
    /// (`from` "none") and has not shown it held one that ran on this Mac: a choice held for another reason (one added by
    /// hand that pi² cannot set up now), a model of this Mac's before the Mac's list is sent, or every choice not offered.
    /// The client cannot tell which, so it says neither that no other model is offered nor that a sign-in brings it back.
    public static let sideChatNoneOrigin = "The model it would take is not offered now, and no other is used in its place."

    /// The side chat's line beside a choice not offered when the engine runs no other in its place (`from` "none") and
    /// has not shown it held one that ran on this Mac (`sideChatNoneOrigin` says why it is neutral). Choosing a model
    /// offered is what is sure to answer the next question.
    public static func sideChatNotOffered(_ name: String, onPhone: Bool = false) -> String {
        let line = "\(name) is not offered now, and the side chat uses no other model in its place: choose one that is offered in the menu below, then ask again."
        return line + (onPhone ? " " + connectOnTheMac : "")
    }

    /// The phone's line under a model menu's title, where there is no room for the whole of `words`.
    public static let phoneMenuNote = "An earlier pi² ran it on your Mac. Choose another model."

    /// Where a model the phone does not list is connected.
    public static let connectOnTheMac = "A model your Mac does not offer yet is connected on the Mac, in Settings › Providers."
}
