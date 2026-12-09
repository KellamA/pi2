import SwiftUI

/// Add or edit a wake-up (37).
struct WakeUpEditView: View {
    let teamID: String
    let wakeUpID: String?

    var body: some View {
        TeamEntryPlaceholder(screen: "Wake-up Editor", issue: 1407)
    }
}
