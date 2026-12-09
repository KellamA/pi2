import PiModels
import SwiftUI

@MainActor
enum TeamProposalCards {
    static func card(model: AppModel, need: NeedItem, answer: @escaping (NeedItem, [String: Any]) -> Void) -> some View {
        EmptyView()
    }
}
