// The unwired work-list wake-up source for lists kept by pi² (projects.md 15.8).
import type { Tx } from "@earendil-works/pi-durable";
import { Projects } from "./projects.ts";
import { listOwner, storedProjectTeamsIn } from "./teams.ts";
import { localWorkSnapshotIn, type LocalWorkTarget } from "./teamwork.ts";
import { checkTeamWorkIn } from "./teamworkpolicy.ts";
import { wakeTargetIn, type WakeTarget } from "./wakeadmission.ts";

export type LocalWorkSite = Readonly<{ projectId: string; list: string; owner: string; lead: string }>;
type Snapshot = { state: "complete"; items: readonly { number: number; open: boolean; recorded?: "person" | "agent" }[] } | { state: "failed" };

async function checkedListIn(tx: Tx, { projectId, team, lead, conversationId }: WakeTarget, list: string): Promise<LocalWorkTarget | undefined> {
	if (typeof list !== "string" || !/^pi2:[pt]-.+/u.test(list)) return undefined;
	// Binding is also used for settings; Pause is a launch gate, not loss of list reach.
	const standing = await wakeTargetIn(tx, conversationId, true);
	if (standing.kind !== "lead" || standing.target.projectId !== projectId || standing.target.team !== team ||
		standing.target.lead !== lead || standing.target.conversationId !== conversationId) return undefined;
	const checked = await checkTeamWorkIn(tx, projectId, { kind: "agent", agentId: lead, conversationId }, "list", list);
	// The work tool accepts display names; this source binds only the exact id of a currently readable list.
	const { target } = checked;
	if (checked.caller?.team !== team || target.list !== list || list !== `pi2:${target.owner}` ||
		await listOwner(list, tx) !== target.owner) return undefined;
	return target;
}

export async function bindLocalWorkSiteIn(tx: Tx, target: WakeTarget, list: string): Promise<LocalWorkSite | undefined> {
	try {
		const checked = await checkedListIn(tx, target, list);
		if (checked !== undefined) return { projectId: target.projectId, list, owner: checked.owner, lead: target.lead };
	} catch {
		return undefined;
	}
}

/** Re-prove live reach in the observing commit, which must not stage changes to the work list. */
export async function readLocalWorkSnapshotIn(tx: Tx, { projectId, list, owner, lead }: LocalWorkSite): Promise<Snapshot> {
	const failed = { state: "failed" } as const;
	try {
		const project = (await tx.doc(Projects)).projects[projectId];
		if (project === undefined) return failed;
		const { entry } = await storedProjectTeamsIn(tx, projectId);
		const rows = Object.values(entry?.teams ?? {}).filter((row) => row.lead === lead && row.removedAt === undefined);
		const top = project.orchestratorId === lead;
		if (rows.length !== (top ? 0 : 1)) return failed;
		const team = top ? projectId : rows[0]!.id;
		const conversationId = top ? project.conversation : rows[0]!.conversation;
		if (conversationId === null) return failed;
		const checked = await checkedListIn(tx, { projectId, team, lead, conversationId }, list);
		if (checked === undefined || checked.owner !== owner) return failed;
		const items = await localWorkSnapshotIn(tx, checked);
		return items === undefined ? failed : { state: "complete", items };
	} catch {
		return failed;
	}
}
