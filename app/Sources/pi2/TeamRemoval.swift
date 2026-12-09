import PiModels
import SwiftUI

@MainActor
enum TeamRemoval {
    static func controls(model: AppModel, project: TeamsRow, team: TeamRow) -> some View {
        EmptyView()
    }

    static func proposal(model: AppModel, need: NeedItem, answer: @escaping (NeedItem, [String: Any]) -> Void) -> some View {
        EmptyView()
    }
}
