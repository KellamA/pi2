@MainActor
enum LeadConversationActions {
    static func override(_ reading: ConversationMenuReading, in session: AppSession) -> ConversationMenuReading? {
        nil
    }
}
