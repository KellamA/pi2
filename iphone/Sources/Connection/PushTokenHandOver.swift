import Foundation
import RemoteKit

/// This phone's push token as the relay takes it, `token { apns, environment }` (docs/iphone.md 3.3 step 9, 5.3 and
/// section 7; `RelayClient.setPushToken(_:environment:)`): the device token iOS gave the app, as lowercase hex, and the
/// push service this build registered with (`PushEnvironment`). Nothing else of the phone goes with it.
struct RelayPushToken: Equatable, Sendable {
    let apns: String
    let environment: RelayPushEnvironment

    /// Nil without a device token, or when the build names no push environment: then the phone gives the relay none,
    /// rather than one the relay would send to the wrong service.
    init?(deviceToken: Data?, environment: RelayPushEnvironment?) {
        guard let deviceToken, !deviceToken.isEmpty, let environment else { return nil }
        apns = deviceToken.map { String(format: "%02x", $0) }.joined()
        self.environment = environment
    }
}

/// Where the connection reads the device token from (#1203): `deviceToken` is read on the main actor under observation
/// (`withObservationTracking`), so that a new token is handed on as soon as iOS gives it. The app's is
/// `RemoteNotificationRegistration`'s (`App/AppNotifications.swift`), which holds one only while a real pairing is kept,
/// never in the demo, and forgets it when the pairing ends; a test gives its own.
@MainActor
struct PushTokenSource {
    let deviceToken: @MainActor () -> Data?
    let environment: RelayPushEnvironment?

    static var registration: PushTokenSource {
        PushTokenSource(deviceToken: { RemoteNotificationRegistration.shared.deviceToken }, environment: PushEnvironment.current)
    }

    /// The token to give the relay now, read under the caller's observation.
    func current() -> RelayPushToken? {
        RelayPushToken(deviceToken: deviceToken(), environment: environment)
    }
}
