import PiModels
import SwiftUI

struct TeamCards: View {
    let model: AppModel
    let need: NeedItem
    let compact: Bool
    let answer: (NeedItem, [String: Any]) -> Void

    // No kind takes over NeedCard's existing rendering until its frame is built.
    static func card(model: AppModel, need: NeedItem, compact: Bool,
                     answer: @escaping (NeedItem, [String: Any]) -> Void) -> TeamCards? { nil }

    var body: some View {
        switch need.kind {
        case "teamLead", "teamSettings": TeamProposalCards.card(model: model, need: need, answer: answer)
        case "teamRemoval": TeamRemoval.proposal(model: model, need: need, answer: answer)
        default: EmptyView()
        }
    }
}
