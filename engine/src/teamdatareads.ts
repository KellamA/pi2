// Team rules and notes (#1393): select from caller-supplied data, without reading or registering anything.
import type { ProjectNote } from "./projectnotes.ts";
import type { ProjectRule } from "./projectrules.ts";

export type TeamRule = Omit<ProjectRule, "binds"> & { binds: "team" | { agentId: string } };
export type TeamNote = ProjectNote;
export type TeamOwnDataRow = {
	rules?: { revision: number; items: TeamRule[] };
	notes?: { revision: number; items: TeamNote[] };
};

/** The caller supplies only the viewer's branch, in ancestor-to-own order. IDs are local to each team. */
export function selectTeamRules(path: readonly (readonly TeamRule[])[], agentId: string): TeamRule[] {
	return path.flatMap((rules) => rules.filter((rule) => rule.binds === "team" || rule.binds.agentId === agentId));
}

/** The caller supplies one team's notes and the viewer's standing in that team. */
export function selectTeamNotes(items: readonly TeamNote[], viewer: { agentId: string; direct: boolean; memory: boolean; watcher: boolean }): TeamNote[] {
	if (!viewer.direct || !viewer.memory || viewer.watcher) return [];
	return items.filter((note) => note.audience === null || note.audience === viewer.agentId);
}

/** Shape the human row; deciding which teams and items a recipient may see is separate. */
export function ownDataRow(data: TeamOwnDataRow): TeamOwnDataRow {
	const row: TeamOwnDataRow = {};
	if (data.rules !== undefined) row.rules = { revision: data.rules.revision, items: data.rules.items };
	if (data.notes !== undefined) row.notes = { revision: data.notes.revision, items: data.notes.items };
	return row;
}
