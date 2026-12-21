import Foundation

/// A stored choice of a model that ran on this Mac (`local/<id>`) that the Mac does not have now (#1736): its pack
/// removed, or pi² no longer running models itself (#1737). The engine holds such a choice where it was made rather than
/// putting another model in its place, and what runs on it stops before anything is sent (`missingLocal` in
/// engine/src/defaultmodel.ts). These are the words both apps show beside such a choice, so that the person knows to
/// choose another model. The choice, and the label it has always had, are left as they are: only the person changes it.
public enum LocalModelGone {
    /// The provider of the models that ran on this Mac.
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

    /// What is said beside the choice: that the model is not set up, that nothing takes its place, and where to choose
    /// another. On a phone, which lists only the models the Mac offers, it also says where a model not listed is connected.
    public static func words(_ ref: ModelRef, _ place: Place, onPhone: Bool = false) -> String {
        let held = onPhone
            ? "\(ref.modelId) ran on your Mac and is not set up there now. pi² puts no other model in its place"
            : "\(ref.modelId) ran on this Mac and is not set up here now. pi² puts no other model in its place"
        let then = switch place {
        case .agentDefault: ", so agents with no model of their own stop before anything is sent until you choose another model above."
        case .chatDefault: ", so a chat that starts on it stops before anything is sent until you choose another model above or in the chat."
        case .agent: ", so this agent stops before anything is sent until you choose another model above."
        case .conversation: ": choose another model here, then press Continue."
        case .sideChat: ", so the side chat answers nothing until you choose another model below, then ask again."
        }
        return held + then + (onPhone ? " " + connectOnTheMac : "")
    }

    /// The phone's line under a model menu's title, where there is no room for the whole of `words`.
    public static let phoneMenuNote = "Not set up on your Mac now. Choose another model."

    /// Where a model the phone does not list is connected.
    public static let connectOnTheMac = "A model your Mac does not offer yet is connected on the Mac, in Settings › Providers."
}
