/// The project, conversation and orchestrator shown by a Start Fresh confirmation (docs/projects.md, 6.5).
/// Keep this when asking, not when the person confirms: the project's current conversation may have changed by then.
public struct StartFreshConfirmation: Sendable {
    public let projectId: String
    public let conversation: Int
    public let orchestratorId: String

    public init?(project: ProjectRow) {
        guard let conversation = project.conversation else { return nil }
        self.projectId = project.id
        self.conversation = conversation
        self.orchestratorId = project.orchestratorId
    }

    public var parameters: [String: Any] {
        ["id": projectId, "conversation": conversation, "orchestratorId": orchestratorId]
    }
}
