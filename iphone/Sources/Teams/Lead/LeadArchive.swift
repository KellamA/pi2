import PiModels

enum LeadArchive {
    static func override(
        _ listing: ArchiveListing, archived: [ArchivedConversation], projects: [ProjectRow], agents: [AgentProfile]
    ) -> ArchiveListing? {
        nil
    }
}
