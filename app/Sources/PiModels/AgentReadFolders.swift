/// Editing the folder list on an agent's page. The picker is supplied by the caller, so testing it needs no panel.
public enum AgentReadFolders {
    public static let limit = 20

    public static func isVisible(access: String) -> Bool { access == "read" }

    public static func adding(to folders: [String], pick: () -> String?) -> [String] {
        guard folders.count < limit, let path = pick(), !folders.contains(path) else { return folders }
        return folders + [path]
    }

    public static func removing(_ path: String, from folders: [String]) -> [String] {
        folders.filter { $0 != path }
    }
}
