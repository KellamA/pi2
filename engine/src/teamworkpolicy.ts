// The team work tool's authority (projects.md 15.6–15.7), not yet wired to any tool or request.
import type { Tx } from "@earendil-works/pi-durable";
import { isPutAway } from "./archive.ts";
import { checkSwitchIn, PERMISSION_CHANGED, PROJECT_ARCHIVED, Projects, switchSiteIn, type SwitchName, type SwitchPermission, type Who } from "./projects.ts";
import { Agents, Library, runsAs } from "./state.ts";
import { aboveOf, isWatcher, listNow, listOwner, listsOf, pathOf, retainedTeamConversationIn, storedProjectTeamsIn, teamOf, teamOfConversation, teamsOn, unavailableTeamPlacement, type ProjectTeams } from "./teams.ts";
import type { LocalWorkTarget } from "./teamwork.ts";
import { canWrite, writeRefusal, type PullAction, type WorkAction } from "./work.ts";

export type TeamWorkAction = "list" | "show" | WorkAction | PullAction;
const actions = {
	list: "read", show: "read", file: "below", note: "below",
	take: "own", release: "own", wait: "own", block: "own", resume: "own", finish: "own",
	pull_request: "repo", update_pull_request: "repo", review: "repo",
	assign: "owner", close: "owner", reopen: "owner", edit: "owner", classify: "owner", merge: "owner", send_back: "owner",
} as const satisfies Record<TeamWorkAction, string>;
const switches: Partial<Record<TeamWorkAction, SwitchName>> = { file: "fileWork", assign: "startAgents", finish: "closeWork", close: "closeWork", merge: "merge" };
const agentOnly: ReadonlySet<TeamWorkAction> = new Set(["take", "wait", "block", "finish", "pull_request", "update_pull_request", "review"]);
const currentConversation = "Use work from a current conversation in this project.";
const changed = () => new Error(PERMISSION_CHANGED);

export type TeamWorkSite = Readonly<{
	target: LocalWorkTarget;
	by: Who;
	action: TeamWorkAction;
	caller?: Readonly<{ team: string; list: string; role: "top" | "lead" | "watcher" | "own" | "sub-chat" }>;
	/** The owner row's current lead, not the lead of a team sharing the list. Null conversation is not a launchable parent. */
	lead: Readonly<{ agentId: string; conversationId: number | null }>;
	canSetTier: boolean;
	switchName?: SwitchName;
	/** Commit binding: includes both paths and, for agent writes, the switch site on the caller's own list. */
	binding: string;
}>;

type CallPermission = { task: string; call: string; permission: SwitchPermission };
type OwnedList = { list: string; owner: string; name: string; path: string[] };

function selection(value: unknown): string {
	// Keep the existing work-reference bound, and never quote malformed input or coerce an object.
	if (typeof value !== "string" || value.length > 200 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) || value.trim() === "") throw new Error("Unknown list.");
	return value.trim();
}

function select(readable: OwnedList[], asked: string, agent: boolean): OwnedList {
	const exact = readable.find(({ list }) => list === asked);
	if (exact !== undefined) return exact;
	// Requests name IDs. Tool names are matched only among readable lists.
	if (agent) {
		const named = readable.filter(({ name }) => name.toLowerCase() === asked.toLowerCase());
		if (named.length === 1) return named[0]!;
		if (named.length > 1) throw new Error(`"${asked.slice(0, 60)}" names more than one list of this project: name it by its id.`);
	}
	throw new Error(`Unknown list: ${asked}`);
}

/** Check standing before reading any action payload, then repeat with the returned site in the writing commit.
 * No approval is asked here. An agent write under a switch needs the exact call's permission at the second check.
 * Item state and holder rules remain the backend's job; strip a filing tier when `canSetTier` is false.
 */
export async function checkTeamWorkIn(tx: Tx, projectId: string, by: Who, action: TeamWorkAction, requestedList?: unknown, expected?: TeamWorkSite, authorization?: CallPermission): Promise<TeamWorkSite> {
	try {
		const site = await workSiteIn(tx, projectId, by, action, requestedList);
		if (expected !== undefined) {
			if (site.binding !== expected.binding) throw changed();
			if (site.switchName !== undefined && by.kind === "agent") {
				if (authorization === undefined) throw changed();
				await checkSwitchIn(tx, { conversationId: by.conversationId, task: authorization.task, call: authorization.call }, site.switchName, authorization.permission);
			}
		}
		return site;
	} catch (error) {
		if (expected !== undefined) throw changed();
		throw error;
	}
}

async function workSiteIn(tx: Tx, projectId: string, by: Who, action: TeamWorkAction, requestedList: unknown): Promise<TeamWorkSite> {
	const projects = (await tx.doc(Projects)).projects;
	const project = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
	const ability = actions[action];
	const read = ability === "read";
	if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${projectId}`);
	if (project.archivedAt !== undefined && (!read || by.kind === "agent")) throw new Error(PROJECT_ARCHIVED);
	// Never substitute the legacy top site for a retained or unreadable placement. Legacy callers do not enter this policy.
	const { preview, entry } = await storedProjectTeamsIn(tx, projectId);
	if (!preview) {
		if (by.kind === "agent") {
			const retained = await retainedTeamConversationIn(tx, by.conversationId);
			if (retained.lead || retained.marked || retained.lookOver) throw new Error("Teams are off. Turn on the teams preview to write to this conversation.");
		}
		throw new Error("Teams are off. Turn on the teams preview in Settings first.");
	}
	if (!await teamsOn(projectId, tx) || entry === undefined) throw changed();
	const agents = (await tx.doc(Agents)).agents;
	const rows = entry.teams;
	// Piece 16 will write this optional 15.6 field. A lineage pin is not a placement fence or a grant.
	const frozen = (entry as ProjectTeams & { frozenConversations?: Record<string, true> }).frozenConversations;
	const livePath = async (team: string) => {
		const path = await pathOf(team, tx);
		if (path[0] !== projectId || path.slice(1).some((id) => rows[id]?.projectId !== projectId || rows[id]?.removedAt !== undefined)) throw changed();
		return path;
	};
	const paused = (path: string[]) => path.slice(1).some((id) => rows[id]?.paused !== undefined);
	const leadOf = (owner: string) => owner === projectId ? { agentId: project.orchestratorId, conversationId: project.conversation }
		: { agentId: rows[owner]!.lead, conversationId: rows[owner]!.conversation };
	const leadName = (owner: string) => { const { agentId } = leadOf(owner); return agents[agentId]?.name ?? agentId; };
	let caller: TeamWorkSite["caller"], callerPath: string[] | undefined, access: string | undefined, switchSite: string | undefined, parent: number | undefined;
	let defaultList = await listNow(projectId, tx);
	if (by.kind === "agent") {
		const meta = (await tx.doc(Library)).conversations[String(by.conversationId)];
		const profile = agents[by.agentId];
		if (meta?.projectId !== projectId || isPutAway(meta) || runsAs(meta, agents) !== by.agentId || profile?.projectId !== projectId || profile.removedAt !== undefined) throw new Error(currentConversation);
		if (frozen?.[String(by.conversationId)] === true) throw new Error("This conversation began under another team's reach. Start a new one.");
		for (const id of new Set([by.agentId, meta.agentId, meta.projectAgentId])) {
			if (id !== undefined && await unavailableTeamPlacement(projectId, id, tx)) throw changed();
		}
		const team = await teamOf(by.conversationId, tx);
		if (team === undefined) throw new Error(currentConversation);
		callerPath = await livePath(team);
		const standing = await teamOfConversation(by.conversationId, tx);
		if ((standing !== undefined && (!standing.current || standing.team !== team || leadOf(team).agentId !== by.agentId || meta.parent !== undefined)) ||
			(standing === undefined && (await retainedTeamConversationIn(tx, by.conversationId)).lead)) throw new Error(currentConversation);
		const watcher = await isWatcher(team, tx);
		if (watcher && !read) throw new Error("A watcher only lists and shows its lead's work: propose an item with propose.");
		if (!read && !canWrite(meta.access)) throw new Error(writeRefusal);
		if (!read && paused(callerPath)) throw changed();
		const role = watcher ? "watcher" : standing !== undefined ? team === projectId ? "top" : "lead" : meta.parent === undefined ? "own" : "sub-chat";
		const own = await listNow(team, tx);
		defaultList = role === "watcher" ? await listNow((await aboveOf(team, tx))!, tx) : own;
		caller = { team, list: own, role };
		access = meta.access;
		parent = meta.parent;
	}
	const asked = requestedList === undefined ? defaultList : selection(requestedList);
	const isLead = caller?.role === "top" || caller?.role === "lead";
	const readable: OwnedList[] = [];
	for (const list of await listsOf(projectId, tx)) {
		const owner = await listOwner(list, tx);
		if (owner === undefined || (owner !== projectId && !Object.hasOwn(rows, owner))) continue;
		const path = await livePath(owner);
		if (await listNow(owner, tx) !== list) continue; // A historical owner is not an active attachment.
		if (caller !== undefined && list !== defaultList && !(isLead && path.includes(caller.team))) continue;
		const name = list.startsWith("gh:") ? list.slice(3) : owner === projectId ? project.name : leadName(owner);
		readable.push({ list, owner, name, path });
	}
	const { list, owner, name, path } = select(readable, asked, caller !== undefined);
	if (by.kind === "agent" && caller !== undefined && !read) {
		if (paused(path)) throw changed();
		if ((ability === "own" || ability === "repo") && list !== caller.list) throw new Error(`You take and finish work only on your team's list, ${readable.find((row) => row.list === caller.list)!.name}.`);
		if (ability === "owner" && (!isLead || owner !== caller.team)) {
			const lead = leadName(owner);
			if (isLead && list === caller.list) throw new Error(`Your team shares ${name}'s list: only ${lead} assigns, closes, reopens, edits, classifies, merges and sends back on it. Hand work to your agents with delegate.`);
			throw new Error(`Only ${lead} assigns work on ${name}'s list. ${isLead ? "Message it with team." : "Tell it in your report."}`);
		}
		switchSite = await switchSiteIn(tx, projectId, by.conversationId, by.agentId, ability === "owner", caller.list);
	}
	if (by.kind === "person" && agentOnly.has(action)) throw new Error(`The person cannot use ${action}. Ask the agent holding the work, or use release or close.`);
	if ((ability === "repo" || action === "merge" || action === "send_back") && !list.startsWith("gh:")) throw new Error("This project's work is kept by pi², which has no pull requests.");
	const lead = leadOf(owner);
	const switchName = by.kind === "agent" ? switches[action] : undefined;
	return {
		target: { project: JSON.parse(JSON.stringify(project)), list, owner }, by: { ...by }, action, caller, lead, canSetTier: by.kind === "person" || (isLead && caller?.team === owner), switchName,
		binding: JSON.stringify([projectId, list, path, owner, lead.agentId, lead.conversationId, action, by.kind,
			by.kind === "agent" ? [by.agentId, by.conversationId, caller!.role, caller!.list, callerPath, access, parent, switchSite] : null]),
	};
}
