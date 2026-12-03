import Foundation
import UserNotifications

@MainActor
protocol ShareReminderCentre {
    func authorizationStatus() async -> UNAuthorizationStatus
    func add(_ request: UNNotificationRequest) async throws
    func removePending(_ identifiers: [String])
    func removeDelivered(_ identifiers: [String])
}

@MainActor
struct SystemShareReminderCentre: ShareReminderCentre {
    func authorizationStatus() async -> UNAuthorizationStatus {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    func add(_ request: UNNotificationRequest) async throws {
        try await UNUserNotificationCenter.current().add(request)
    }

    func removePending(_ identifiers: [String]) {
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: identifiers)
    }

    func removeDelivered(_ identifiers: [String]) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
    }
}

enum ShareReminder {
    static let identifier = "dev.pi2.ios.share.waiting"

    /// Only the count and kind of the waiting drafts may appear on a locked phone. iOS replaces the last reminder
    /// with this identifier, even one already delivered. No category or payload: tapping just opens pi².
    @MainActor
    static func post(for saved: String, in drop: ShareDrop, at now: Date, on centre: any ShareReminderCentre) async {
        // Authorization belongs to the app. The extension never asks for it (including provisional authorization).
        guard await centre.authorizationStatus() == .authorized else { return }
        let waiting = drop.all().filter { $0.state == .waiting && !$0.isExpired(at: now) }
            .map { (id: $0.id, kind: $0.kind) }
        guard waiting.contains(where: { $0.id == saved }) else { return }
        let count = waiting.count
        let kind = waiting.first?.kind
        let sameKind = waiting.allSatisfy { $0.kind == kind }
        let subject = (sameKind ? kind : nil)?.words(count: count) ?? (count == 1 ? "1 share" : "\(count) shares")
        let content = UNMutableNotificationContent()
        content.body = "\(subject) \(count == 1 ? "waits" : "wait"). Open pi² to send \(count == 1 ? "it" : "them")."
        // A refusal by iOS does not undo the save or change the confirmation.
        try? await centre.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
        // The app may have picked up or wiped the drafts while iOS was adding the reminder.
        if !drop.all().contains(where: { $0.state == .waiting }) { clear(on: centre) }
    }

    @MainActor
    static func clear(on centre: any ShareReminderCentre) {
        centre.removePending([identifier])
        centre.removeDelivered([identifier])
    }
}
