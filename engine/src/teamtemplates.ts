// Teams, piece 15 (#1385; docs/projects.md 15.7). Expansion is data only; piece 16 prepares and applies plans.
import type { Team, TeamSwitch } from "./teams.ts";
import type { WakeDraft as ScopedWakeDraft } from "./wakeups.ts";

/** The fields of `make`; fields reserved for `set` or the top team are not creation fields. */
type MakeFields = Partial<Pick<Team, "list" | "wakeAbove" | "lookOver" | "watcherTools"> & {
	folder: string | null;
	withoutAsking: Partial<Record<TeamSwitch, boolean>>;
	startsFresh: Team["startsFresh"] | null;
	mcpServers: string[];
	sharedFiles: { path: string; readers: string[] }[];
}>;

/** `make` without placement, with unfilled fields absent. This describes a draft, not an allowed plan. */
export type TeamDraft = {
	template: "watcher" | "lead" | "blank";
	lead?: { agentId: string } | { name: string; job: string; model?: { provider: string; modelId: string } };
	fields?: MakeFields;
	workers?: { role: "worker" | "reviewer"; name: string; job: string }[];
	wakeups?: Omit<ScopedWakeDraft, "id" | "projectId" | "team">[];
};

export function expandTeamTemplate(template: TeamDraft["template"]): TeamDraft {
	switch (template) {
		case "watcher":
			// An empty check selection is not a wake-up draft. The form supplies the timer and tell mode for the chosen check.
			return { template, fields: { lookOver: "turn" } };
		case "lead":
			// Neither the own-folder offer nor the unnamed worker and reviewer are selections yet.
			return { template, fields: { list: "own" } };
		case "blank":
			return { template };
		default:
			throw new Error("Unknown team template.");
	}
}
