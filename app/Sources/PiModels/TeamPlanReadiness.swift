#if PI2_DEVELOPMENT || DEBUG
import Foundation

public enum TeamPlanReadiness {
    public static func expiry(_ plan: TeamPlanRow) -> Date {
        Date(timeIntervalSince1970: plan.expiresAt / 1000)
    }

    /// The receipt state is in the plan; the card and its revision come only from the current needs event.
    public static func card(for item: TeamPlanItem, in needs: [NeedItem]) -> NeedItem? {
        needs.first { $0.id == item.need }
    }

    public static func canApply(_ plan: TeamPlanRow, needs: [NeedItem], now: Date) -> Bool {
        plan.ready && plan.partHidden != true && now < expiry(plan) && plan.items.allSatisfy { item in
            item.state == "allowed" && card(for: item, in: needs)?.isPartlyHidden == false
        }
    }

    public static func words(for action: TeamPlanRow.Action?) -> (prefix: String, suffix: String, apply: String)? {
        switch action {
        case .make: ("Make ", "", "Make Lead")
        case .set: ("Change ", "", "Apply")
        case .remove: ("Remove ", "", "Remove")
        case .removeTeam: ("Remove ", " and every lead under it", "Remove")
        case .restore: ("Restore ", "", "Restore")
        case .join: ("Join ", " as a team", "Join")
        case .makeProjectAgain: ("Make ", " a project again", "Make a Project Again")
        case nil: nil
        }
    }

    public static let missingItem = "An item of this plan is not here: review it again."
    public static let unavailable = "This plan is no longer available."
    public static let changed = "This plan changed. Review it again."

    public static func stale(_ refusal: String?) -> Bool {
        refusal == changed || refusal == unavailable
    }

    public static func offersReviewAgain(_ plan: TeamPlanRow, needs: [NeedItem], now: Date, refusal: String?) -> Bool {
        stale(refusal) || now >= expiry(plan) || plan.items.contains { $0.state == "denied" || card(for: $0, in: needs) == nil }
    }

    public enum Control: String {
        case cancel = "Cancel"
        case reviewAgain = "Review Again"
        case apply

        public func perform(_ plan: TeamPlanRow, needs: [NeedItem], now: Date, refusal: String? = nil,
                            apply: (String, Int) -> Void, reviewAgain: () -> Void, cancel: () -> Void) {
            switch self {
            case .cancel: cancel()
            case .reviewAgain:
                if TeamPlanReadiness.offersReviewAgain(plan, needs: needs, now: now, refusal: refusal) { reviewAgain() }
            case .apply:
                if !TeamPlanReadiness.stale(refusal), TeamPlanReadiness.canApply(plan, needs: needs, now: now) {
                    apply(plan.plan, plan.revision)
                }
            }
        }
    }
}
#endif
