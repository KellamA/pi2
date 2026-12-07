// Teams (docs/projects.md, section 15; piece 2a, #1372): the document `pi2.teams`, the preview switch, the reads of a
// project's tree and lists, and the `teams` event with `teams.list` and `teams.setPreview`.
//
// The contract's 15.3 and 15.14 give the names and shapes, and later pieces are built against them side by side, so
// they are kept exactly. Nothing here makes a real team: no request writes one before piece 16. What this file holds:
//
// - Writes, each in the caller's commit: `putTeam` and `putMember`, through which every write of a team or a member goes,
//   each running every check of 15.3 and the ones later pieces wire in (`wireTeamCheck`); `addTeamNews`.
// - Reads, each from the documents as committed (the caches each feature keeps as commits are published), or, given
//   `tx`, inside that commit. The ones that start from a project, a conversation or an agent (`teamOf`, `teamOfAgent`,
//   `teamOfConversation`, `listsOf`) see a project where teams are not on (`teamsOn`: the preview off, or no team not
//   removed) as having no team at all, so that whoever asks them gets what sections 1 to 14 say for it, byte for byte
//   (15.2). `leadOf` reads the records whatever the preview, since a lead's standing is kept at every mutator (15.3);
//   the reads that start from a team or a list read the records as they are.
// - The `teams` event, to the Mac's own apps (a paired device is sent only the events remote.ts's `TO_A_DEVICE` names,
//   which `teams` is not until #1462), and its parts later pieces add (`wireTeamsPart`, `wireTeamRow`).
//
// A data folder where nothing of teams was done has no `pi2.teams` document, and a read never makes one: a session
// document read in a commit is stored by that commit even unchanged (pi durable), so a read in `tx` reads it only once
// this engine knows it exists (`stored`), and every write goes through `writable`, which marks it.

import type { Tx } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";
import type { Engine, Feature } from "./features.ts";
import type { Host } from "./extensions.ts";
import { addNews, allProjects, type News, type Project, Projects, type ProjectsDoc, SWITCH_NAMES, type SwitchName } from "./projects.ts";
import { type AgentProfile, Agents, Library, type Meta, runsAs } from "./state.ts";

// ---- The document (15.3)

export type TeamSwitch = SwitchName | "answerQuestions";
export const TEAM_SWITCHES: readonly TeamSwitch[] = [...SWITCH_NAMES, "answerQuestions"];

export type Team = {
	/** "t-" and a UUID. Never reused. */
	id: string;
	projectId: string;
	/**
	 * Its lead: an agent of `projectId`, not removed, not the project's orchestrator, leading no other team not removed, and
	 * a member of this team (`members[lead] === id`).
	 */
	lead: string;
	/** The team directly above: another team's id, or the project's id for the top team. Never makes a loop. */
	above: string;
	/** Its current conversation (15.11): null only between the team being made and its conversation (the same commit) and after it was deleted. */
	conversation: number | null;
	/** Earlier conversations with its lead, oldest first (Start fresh). */
	earlier: number[];
	/** Its own folder, by its real path. Absent: the folder of the team above, up to the project's (15.6). */
	folder?: string;
	/** Its work list: the list of the team above, its own kept by pi², or a repository's issues (15.6). */
	list: "above" | "own" | { owner: string; name: string };
	/** Its own switches. What holds is these and every one above (15.7). */
	withoutAsking: Record<TeamSwitch, boolean>;
	/**
	 * Whether its reports wake the lead above at once. Absent: true (the owner's answer 4 of 15.16): a report wakes as a
	 * sub-chat's report does today; false, it waits for the lead above's next turn. The person's alone, as `wakeOnReports` is.
	 */
	wakeAbove?: boolean;
	/** Who looks over its proposals while it is a watcher (decision 3; piece 20 acts on it). Absent: "turn". */
	lookOver?: "person" | "turn";
	/** Starting its conversation afresh by itself (decision 11). Absent: never. */
	startsFresh?: { every: "day" | "week" };
	/** The tools of its lead's MCP servers the person allowed it while it is a watcher (15.9), as `mcp__<server>__<tool>`. Absent: none. */
	watcherTools?: string[];
	/** Conversations of its lead that were given outside text (15.9). Absent: none. Written by piece 11, read to work out whether it is a watcher. */
	outsideTextIn?: number[];
	/** Paused, and by what (piece 21 writes it; pieces 10 and 12 hold its wakes while it is set). */
	paused?: { at: number; by: "person" | "team" | "all" | "preview" };
	/** Removed by the person (piece 21): kept whole for Restore, offered nothing, woken by nothing. */
	removedAt?: number;
	/** Who made it: the person, or a proposal the person accepted (piece 16), or Join as a Team (piece 26). */
	madeBy: { kind: "person" } | { kind: "proposal"; need: string; agentId: string; conversationId: number } | { kind: "joined"; project: string };
	createdAt: number;
	updatedAt: number;
};

export type ProjectTeams = {
	/**
	 * The deepest level a lead may be at (15.1): a whole number, 1 to 10. Absent: 3. No request of this part writes it, so
	 * it is 3 for every project; piece 16 adds the person's request that changes it (15.18).
	 */
	depth?: number;
	/** By team id. Removed teams are kept, with `removedAt` (piece 21), for Restore. */
	teams: Record<string, Team>;
	/** The team each agent of the project belongs to, by agent id. An agent not here belongs to the top team. */
	members: Record<string, string>;
	/** By team id: what its lead has not been told yet (piece 14 delivers it). The top team's news is the project's own `news` (3.2). */
	news: Record<string, News[]>;
	/**
	 * The orchestrator's switch to answer its own team's questions for the person (the owner's answer 6 of 15.16). Absent:
	 * off. The person's alone; piece 16's request sets it, by the project's id; piece 13 reads it.
	 */
	answerQuestions?: boolean;
};

export type TeamsDoc = {
	/** The preview switch (15.2). Absent: off. */
	preview?: { on: boolean; at: number };
	/** By project id: only projects with a team record have an entry. */
	projects: Record<string, ProjectTeams>;
	/**
	 * MCP servers the person said, on the Mac, read only their own data (15.9), by server id, with when: a lead connected to
	 * one of these is not a watcher for it. The Mac's alone (decision 13); never sent to a device.
	 */
	ownData?: Record<string, number>;
	/** The next number of a piece of team news, across all teams: "t" and the number. */
	nextNews?: number;
};

const emptyTeams = (): TeamsDoc => ({ projects: {} });

/** The preview, teams, membership, the depth limit, teams' news (15.3). Made by the first commit that writes it. */
export const Teams = defineDoc<TeamsDoc>({
	kind: "pi2.teams",
	version: 1,
	scope: "session",
	initial: emptyTeams,
	checkpointWhen: () => true,
});

/** The depth limit of a project that never set one (15.1, T19). */
export const DEFAULT_DEPTH = 3;
/** The most pieces of news kept for one team until piece 14 delivers them (15.3). */
export const MAX_TEAM_NEWS = 200;

// ---- Words (15.2, 15.3)

/** `teams.setPreview { on: false }` while a team not removed exists, until piece 21 can put leads away (15.2). */
export const PREVIEW_STAYS_ON = "Leads cannot be put away in this version, so the teams preview stays on while this Mac has any.";
/** Turning the preview on, or `teams.list`, while the teams stored cannot be read (a restored or damaged document). */
export const PREVIEW_UNREADABLE = "The teams stored on this Mac cannot be read, so the teams preview stays off.";
const unknownTeam = (id: string) => `Unknown team: ${id}`;
const unknownProject = (id: string) => `Unknown project: ${id}`;

// ---- What the reads read

/** The documents a read needs, as committed or in a commit. */
type View = { teams: TeamsDoc; projects: Record<string, Project>; agents: Record<string, AgentProfile>; conversations: Record<string, Meta> };

/** `pi2.teams` as last stored. Read again after every commit that changes it. */
let current: TeamsDoc = emptyTeams();
/**
 * Whether `pi2.teams` exists in the store: found at start, or written by this engine since. Never goes back to false. It
 * is set as a write begins, so a commit that then fails leaves it set, and a later read in a commit may store the empty
 * document: never a team.
 */
let stored = false;
/** The engine's host and the engine, for the conversations and agents as committed. Set as the feature is made. */
let wired: { host: Host; engine: Engine } | undefined;

/**
 * The documents as committed, or in commit `tx`: `pi2.teams` and `pi2.projects` always, the agents and the conversations
 * only when asked for, so that a read in a commit reads no more of the store than it needs.
 */
async function viewOf(tx: Tx | undefined, also: { agents?: true; conversations?: true } = {}): Promise<View> {
	if (tx === undefined) {
		return { teams: current, projects: allProjects(), agents: also.agents ? (wired?.engine.agents() ?? {}) : {}, conversations: also.conversations ? (wired?.host.conversations() ?? {}) : {} };
	}
	return {
		teams: stored ? ((await tx.doc(Teams)) as TeamsDoc) : emptyTeams(),
		projects: ((await tx.doc(Projects)) as ProjectsDoc).projects,
		agents: also.agents ? ((await tx.doc(Agents)).agents as Record<string, AgentProfile>) : {},
		conversations: also.conversations ? ((await tx.doc(Library)).conversations as Record<string, Meta>) : {},
	};
}

/** `pi2.teams` in commit `tx`, to change: the one way to it, which marks it as stored. */
async function writable(tx: Tx): Promise<TeamsDoc> {
	stored = true;
	return (await tx.doc(Teams)) as TeamsDoc;
}

const notRemoved = (team: Team | undefined): team is Team => team !== undefined && team.removedAt === undefined;
const live = (project: ProjectTeams | undefined): Team[] => Object.values(project?.teams ?? {}).filter(notRemoved);

/** A team or a project (the top team), by id: its project, and its record when it is a team under the top. */
function resolve(view: View, id: string): { projectId: string; team?: Team } {
	if (Object.hasOwn(view.projects, id)) return { projectId: id };
	for (const [projectId, project] of Object.entries(view.teams.projects)) {
		if (Object.hasOwn(project.teams, id)) return { projectId, team: project.teams[id]! };
	}
	throw new Error(unknownTeam(id));
}

function project(view: View, id: string): Project {
	const found = Object.hasOwn(view.projects, id) ? view.projects[id] : undefined;
	if (found === undefined) throw new Error(unknownProject(id));
	return found;
}

function on(view: View, projectId: string): boolean {
	return view.teams.preview?.on === true && live(view.teams.projects[projectId]).length > 0;
}

/** Top first: the project's id, then each team down to `id`. A loop in what is stored (never written) is refused. */
function path(view: View, id: string): string[] {
	const { projectId, team } = resolve(view, id);
	const teams = view.teams.projects[projectId]?.teams ?? {};
	const out: string[] = [];
	for (let at: Team | undefined = team; at !== undefined; at = at.above === projectId ? undefined : teams[at.above]) {
		if (out.includes(at.id)) throw new Error(`The teams above ${id} make a loop`);
		out.unshift(at.id);
		if (at.above !== projectId && teams[at.above] === undefined) throw new Error(unknownTeam(at.above));
	}
	return [projectId, ...out];
}

/** The teams not removed directly under `id`, by when they were made. */
function under(view: View, id: string): Team[] {
	const { projectId } = resolve(view, id);
	return live(view.teams.projects[projectId])
		.filter((team) => team.above === id)
		.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Every team not removed under `id`, at every level, in tree order: each before the teams under it. */
function allUnder(view: View, id: string): Team[] {
	return under(view, id).flatMap((team) => [team, ...allUnder(view, team.id)]);
}

function memberTeam(view: View, projectId: string, agentId: string): string {
	if (!on(view, projectId)) return projectId;
	const team = view.teams.projects[projectId]?.members[agentId];
	return team !== undefined && Object.hasOwn(view.teams.projects[projectId]!.teams, team) ? team : projectId;
}

const listId = (projectId: string, list: Project["repository"]) => (list === null ? `pi2:${projectId}` : `gh:${list.owner}/${list.name}`);

function listOf(view: View, id: string): string {
	const { projectId, team } = resolve(view, id);
	if (team === undefined) return listId(projectId, project(view, projectId).repository);
	if (team.list === "own") return `pi2:${team.id}`;
	if (team.list === "above") return listOf(view, team.above);
	return listId(projectId, team.list);
}

function folderOf(view: View, id: string): string | null {
	const { projectId, team } = resolve(view, id);
	if (team === undefined) return project(view, projectId).folder;
	return team.folder ?? folderOf(view, team.above);
}

function switchesOf(view: View, id: string): Record<TeamSwitch, boolean> {
	const [projectId, ...below] = path(view, id);
	const teams = view.teams.projects[projectId!]?.teams ?? {};
	const own = project(view, projectId!).settings.withoutAsking;
	const effective = {} as Record<TeamSwitch, boolean>;
	for (const name of SWITCH_NAMES) effective[name] = own[name] === true && below.every((team) => teams[team]!.withoutAsking[name] === true);
	// The project's settings have no such switch: the orchestrator's is its own, in `pi2.teams` (the owner's answer 6), and
	// it is not one of the switches above a lead (the owner's word of 7 December 2026, which corrects 15.7 and T15 as first
	// merged). A lead's is its own and that of every lead between it and the top.
	effective.answerQuestions = below.length === 0 ? view.teams.projects[projectId!]?.answerQuestions === true : below.every((team) => teams[team]!.withoutAsking.answerQuestions === true);
	return effective;
}

function nameOf(view: View, id: string): string {
	const { projectId, team } = resolve(view, id);
	const agentId = team?.lead ?? project(view, projectId).orchestratorId;
	return view.agents[agentId]?.name ?? agentId;
}

// ---- Reads (15.14): each from the documents as committed, or in commit `tx`

/** Whether teams are on for project `projectId` (15.1): the preview is on and it has a team record not removed. */
export async function teamsOn(projectId: string, tx?: Tx): Promise<boolean> {
	return on(await viewOf(tx), projectId);
}

/**
 * The team of the agent conversation `conversationId` runs as (`runsAs`): a team's id, or the project's id for the top
 * team; undefined for a conversation in no project. Where teams are not on, the project's id.
 */
export async function teamOf(conversationId: number, tx?: Tx): Promise<string | undefined> {
	const view = await viewOf(tx, { agents: true, conversations: true });
	const meta = view.conversations[String(conversationId)];
	const projectId = meta?.projectId;
	if (projectId === undefined || !Object.hasOwn(view.projects, projectId)) return undefined;
	const agentId = runsAs(meta, view.agents);
	return agentId === undefined ? projectId : memberTeam(view, projectId, agentId);
}

/** The team agent `agentId` belongs to (15.1): a team's id, or its project's for the top team; undefined for an agent of no project. */
export async function teamOfAgent(agentId: string, tx?: Tx): Promise<string | undefined> {
	const view = await viewOf(tx, { agents: true });
	const projectId = view.agents[agentId]?.projectId;
	if (projectId === undefined || !Object.hasOwn(view.projects, projectId)) return undefined;
	return memberTeam(view, projectId, agentId);
}

/** The team not removed that agent `agentId` leads, whatever the preview (15.3); undefined if it leads none. */
export async function leadOf(agentId: string, tx?: Tx): Promise<string | undefined> {
	const view = await viewOf(tx);
	for (const project of Object.values(view.teams.projects)) {
		const team = live(project).find((one) => one.lead === agentId);
		if (team !== undefined) return team.id;
	}
	return undefined;
}

/**
 * Whose conversation `conversationId` is: a team's current or earlier one, or the orchestrator's, with the project's id
 * as `team` (3.5, 15.3). Undefined for any other. Only teams not removed of a project where teams are on.
 */
export async function teamOfConversation(conversationId: number, tx?: Tx): Promise<{ team: string; current: boolean } | undefined> {
	const view = await viewOf(tx);
	for (const project of Object.values(view.projects)) {
		if (project.conversation === conversationId) return { team: project.id, current: true };
		if (project.earlier.includes(conversationId)) return { team: project.id, current: false };
	}
	for (const [projectId, project] of Object.entries(view.teams.projects)) {
		if (!on(view, projectId)) continue;
		for (const team of live(project)) {
			if (team.conversation === conversationId) return { team: team.id, current: true };
			if (team.earlier.includes(conversationId)) return { team: team.id, current: false };
		}
	}
	return undefined;
}

/** The team directly above `teamId`: another team's id or the project's; null for the top team. */
export async function aboveOf(teamId: string, tx?: Tx): Promise<string | null> {
	return resolve(await viewOf(tx), teamId).team?.above ?? null;
}

/** The teams from the top down to `teamId`, top first: the project's id, then each team. */
export async function pathOf(teamId: string, tx?: Tx): Promise<string[]> {
	return path(await viewOf(tx), teamId);
}

/** The level of `teamId` (15.1): the top team 0, a team directly under it 1, and so on. */
export async function levelOf(teamId: string, tx?: Tx): Promise<number> {
	return path(await viewOf(tx), teamId).length - 1;
}

/** The teams not removed directly under `teamId`, by when they were made. */
export async function directlyUnder(teamId: string, tx?: Tx): Promise<string[]> {
	return under(await viewOf(tx), teamId).map((team) => team.id);
}

/** Every team not removed under `teamId`, at every level, each before the teams under it. */
export async function teamsUnder(teamId: string, tx?: Tx): Promise<string[]> {
	return allUnder(await viewOf(tx), teamId).map((team) => team.id);
}

/** The list team `teamId` uses now (15.6), by its id: its own, its repository's, or, with "above", the team above's. */
export async function listNow(teamId: string, tx?: Tx): Promise<string> {
	return listOf(await viewOf(tx), teamId);
}

/**
 * The team that owns list `list` (15.6): the one that has it as its own, the project's id for the project's list;
 * undefined for a list no project or team has. A list kept by pi² stays its team's after the team chose another.
 */
export async function listOwner(list: string, tx?: Tx): Promise<string | undefined> {
	const view = await viewOf(tx);
	if (list.startsWith("pi2:")) {
		const id = list.slice(4);
		if (Object.hasOwn(view.projects, id)) return id;
		return Object.values(view.teams.projects).some((project) => Object.hasOwn(project.teams, id)) ? id : undefined;
	}
	if (!list.startsWith("gh:")) return undefined;
	const repository = list.slice(3).toLowerCase();
	const same = (given: { owner: string; name: string } | null) => given !== null && `${given.owner}/${given.name}`.toLowerCase() === repository;
	const top = Object.values(view.projects).find((one) => one.deletedAt === undefined && same(one.repository));
	if (top !== undefined) return top.id;
	for (const project of Object.values(view.teams.projects)) {
		const team = live(project).find((one) => typeof one.list === "object" && same(one.list));
		if (team !== undefined) return team.id;
	}
	return undefined;
}

/** Every list of project `projectId` (15.6): its own first, then each team's own in tree order. Where teams are not on, its own alone. */
export async function listsOf(projectId: string, tx?: Tx): Promise<string[]> {
	const view = await viewOf(tx);
	const lists = [listOf(view, project(view, projectId).id)];
	if (!on(view, projectId)) return lists;
	for (const team of allUnder(view, projectId)) {
		if (team.list === "above") continue;
		const list = listOf(view, team.id);
		if (!lists.includes(list)) lists.push(list);
	}
	return lists;
}

/** The folder team `teamId` works in now (15.6): its own, else the team above's, up to the project's (null for none). */
export async function folderNow(teamId: string, tx?: Tx): Promise<string | null> {
	return folderOf(await viewOf(tx), teamId);
}

/** A team's name (15.1): its lead's, the orchestrator's for the top team. */
export async function teamName(teamId: string, tx?: Tx): Promise<string> {
	return nameOf(await viewOf(tx, { agents: true }), teamId);
}

/**
 * What holds of each switch for team `teamId` (15.7): its own and every one above it, up to the project's. For the top
 * team, the project's switches. `answerQuestions` is the orchestrator's own alone (off when absent), and a lead's its own
 * and that of every lead between it and the top, the orchestrator's not among them (the owner's answer).
 */
export async function effectiveSwitches(teamId: string, tx?: Tx): Promise<Record<TeamSwitch, boolean>> {
	return switchesOf(await viewOf(tx), teamId);
}

// ---- Writes (15.3)

/** A check later pieces add to every write of a team or a member (piece 11's for watchers): words refuse the commit. */
export type TeamCheck = (tx: Tx, projectId: string) => Promise<string | undefined>;
const checks: TeamCheck[] = [];

/** Add a check `putTeam` and `putMember` run in their commit, after their own (15.14). */
export function wireTeamCheck(check: TeamCheck): void {
	checks.push(check);
}

async function runChecks(tx: Tx, projectId: string): Promise<void> {
	for (const check of checks) {
		const refusal = await check(tx, projectId);
		if (refusal !== undefined) throw new Error(refusal);
	}
}

/** A project that exists and was not deleted, in commit `tx`. */
async function liveProject(tx: Tx, projectId: unknown): Promise<Project> {
	const { projects } = (await tx.doc(Projects)) as ProjectsDoc;
	const found = typeof projectId === "string" && Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
	if (found === undefined || found.deletedAt !== undefined) throw new Error(unknownProject(String(projectId)));
	return found;
}

/**
 * The teams from `id` up, as `teams` would hold them, `id` first: null if they make a loop. A team whose `above` is
 * neither the project nor one of `teams` ends the way up there.
 */
function wayUp(teams: Record<string, Team>, projectId: string, id: string): string[] | null {
	const up: string[] = [];
	for (let at = Object.hasOwn(teams, id) ? teams[id] : undefined; at !== undefined; at = at.above === projectId || !Object.hasOwn(teams, at.above) ? undefined : teams[at.above]) {
		if (up.includes(at.id)) return null;
		up.push(at.id);
	}
	return up;
}

const agentName = (agents: Record<string, AgentProfile>, id: string) => agents[id]?.name ?? id;

/**
 * Write team `team` in commit `tx`, after every check of 15.3, refusing the whole commit with the first that fails: the
 * project exists and is not deleted; for a team not removed, its lead is an agent of the project, not removed, not its
 * orchestrator and leading no other team not removed; `above` is the project or a team of it not removed, and following
 * it reaches the project with no loop; neither the team nor any team under it would be deeper than the depth limit; and
 * every check wired in. Its lead is put in the team it leads, in the same commit. A removed team is kept as it is given
 * (piece 21), with no check of its lead or its place.
 */
export async function putTeam(tx: Tx, team: Team): Promise<void> {
	const owner = await liveProject(tx, team.projectId);
	if (typeof team.id !== "string" || !/^t-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(team.id)) throw new Error(`A team's id is "t-" and a UUID: ${String(team.id)}`);
	const doc = await writable(tx);
	for (const [projectId, other] of Object.entries(doc.projects)) {
		if (projectId !== owner.id && Object.hasOwn(other.teams, team.id)) throw new Error(unknownTeam(team.id));
	}
	const before = doc.projects[owner.id];
	if (team.removedAt === undefined) {
		const { agents } = await tx.doc(Agents);
		const name = agentName(agents, team.lead);
		const lead = Object.hasOwn(agents, team.lead) ? agents[team.lead] : undefined;
		if (lead === undefined || lead.projectId !== owner.id) throw new Error(`${name} is not an agent of this project.`);
		if (lead.removedAt !== undefined) throw new Error(`${name} was removed from this project: it cannot lead a team.`);
		if (owner.orchestratorId === team.lead) throw new Error(`${name} is this project's orchestrator: it cannot also lead a team.`);
		if (live(before).some((other) => other.id !== team.id && other.lead === team.lead)) throw new Error(`${name} leads another team already.`);
		if (team.above !== owner.id && !notRemoved(before !== undefined && Object.hasOwn(before.teams, team.above) ? before.teams[team.above] : undefined)) throw new Error(unknownTeam(team.above));
		// The tree as it would be: the team written, and every team not removed whose way up passes through it, each at the
		// level it would then be at.
		const would: Record<string, Team> = { ...before?.teams, [team.id]: team };
		const up = wayUp(would, owner.id, team.id);
		if (up === null) throw new Error("A team cannot be under itself, or under a team that is under it.");
		const depth = before?.depth ?? DEFAULT_DEPTH;
		for (const one of Object.values(would).filter(notRemoved)) {
			const way = wayUp(would, owner.id, one.id);
			if (way === null || !way.includes(team.id)) continue;
			if (way.length > depth) throw new Error(`${agentName(agents, one.lead)} would be at level ${way.length}; this project's leads go ${depth} levels deep.`);
		}
	}
	doc.projects[owner.id] ??= { teams: {}, members: {}, news: {} };
	const into = doc.projects[owner.id]!;
	// A copy as JSON, so that a team read from a commit's draft is written as plain data.
	into.teams[team.id] = JSON.parse(JSON.stringify(team)) as Team;
	if (team.removedAt === undefined) into.members[team.lead] = team.id;
	await runChecks(tx, owner.id);
}

/**
 * Put agent `agentId` of project `projectId` in team `teamId` (the project's id: the top team), in commit `tx`, after the
 * checks of 15.3: the project exists and is not deleted; the agent is one of its own and not its orchestrator; the team
 * is the project's or one of its teams not removed; an agent that leads a team not removed stays in it; and every check
 * wired in. Putting an agent in the top team takes its entry away, and makes no document where there is none.
 */
export async function putMember(tx: Tx, projectId: string, agentId: string, teamId: string): Promise<void> {
	const owner = await liveProject(tx, projectId);
	const { agents } = await tx.doc(Agents);
	const name = agentName(agents, agentId);
	if (agents[agentId]?.projectId !== owner.id) throw new Error(`${name} is not an agent of this project.`);
	const top = teamId === owner.id;
	if (!top && owner.orchestratorId === agentId) throw new Error(`${name} is this project's orchestrator: it belongs to the top team.`);
	const teams = stored ? (await tx.doc(Teams)).projects[owner.id] : undefined;
	if (!top && !notRemoved(teams !== undefined && Object.hasOwn(teams.teams, teamId) ? (teams.teams[teamId] as Team) : undefined)) throw new Error(unknownTeam(teamId));
	const leads = live(teams as ProjectTeams | undefined).find((team) => team.lead === agentId);
	if (leads !== undefined && leads.id !== teamId) throw new Error(`${name} leads a team: it belongs to the team it leads.`);
	if (top) {
		if (teams?.members[agentId] === undefined) return;
		delete (await writable(tx)).projects[owner.id]!.members[agentId];
	} else (await writable(tx)).projects[owner.id]!.members[agentId] = teamId;
	await runChecks(tx, owner.id);
}

/**
 * Store one piece of news for team `teamId`'s lead, in the commit `tx` that makes what it tells of (15.3). For the top
 * team, the project's own news (`addNews`); for a team, its id is "t" and a number, and the team keeps at most 200, the
 * oldest going first. Piece 14 delivers it.
 */
export async function addTeamNews(tx: Tx, teamId: string, news: { kind: News["kind"]; text: string; ref: string; keep?: true; at?: number }): Promise<News> {
	if (Object.hasOwn((await tx.doc(Projects)).projects, teamId)) return addNews(tx, teamId, news);
	const doc = stored ? await writable(tx) : undefined;
	const project = Object.values(doc?.projects ?? {}).find((one) => Object.hasOwn(one.teams, teamId));
	if (doc === undefined || project === undefined) throw new Error(unknownTeam(teamId));
	const next = doc.nextNews ?? 1;
	const item: News = { id: `t${next}`, at: news.at ?? Date.now(), kind: news.kind, text: news.text, ref: news.ref, ...(news.keep === true ? { keep: true as const } : {}) };
	doc.nextNews = next + 1;
	const kept = [...(project.news[teamId] ?? []), item];
	project.news[teamId] = kept.slice(Math.max(0, kept.length - MAX_TEAM_NEWS));
	return item;
}

// ---- The `teams` event (15.4)

export type TeamRow = Omit<Team, "outsideTextIn"> & {
	level: number;
	/** The list it uses now, and the folder it works in now (15.6). */
	listNow: string;
	folderNow: string | null;
	/** Its switches as they hold now: its own and every one above (15.7), from `effectiveSwitches`. */
	effective: Record<TeamSwitch, boolean>;
	/** Whether it is a watcher now, and why, in words: piece 11 fills it; null until then. */
	watcher: { why: string[] } | null;
};

/** The parts of a project's row later pieces add (15.4), in the order they are sent. */
export const TEAMS_PARTS = ["handoffs", "reports", "wakeups", "proposals", "answered"] as const;
export type TeamsPart = (typeof TEAMS_PARTS)[number];

export type TeamsRow = {
	depth: number;
	/** The orchestrator's switch to answer its own team's questions for the person (15.3; the owner's answer 6). */
	answerQuestions: boolean;
	/** Every team not removed, in tree order: each team before the teams under it, siblings by when they were made. */
	teams: TeamRow[];
	members: Record<string, string>;
} & Partial<Record<TeamsPart, unknown[]>>;

export type TeamsEvent = { event: "teams"; preview: boolean; projects: Record<string, TeamsRow> };

type PartRead = (projectId: string) => Promise<unknown[] | undefined> | unknown[] | undefined;
type RowFill = (team: Team) => Promise<{ why: string[] } | null> | { why: string[] } | null;
const parts = new Map<TeamsPart, PartRead>();
let fillWatcher: RowFill | undefined;
let announce = async (): Promise<void> => {};

/**
 * A part of each project's row of the `teams` event (15.4), from the piece that keeps it: `read` answers it for a
 * project, or undefined to leave it out. Answers what sends the event again, for when what it reads changes.
 */
export function wireTeamsPart(name: TeamsPart, read: PartRead): () => void {
	parts.set(name, read);
	return () => void announce();
}

/** A field of each team's row worked out by a later piece: `watcher` (piece 11). Answers what sends the event again. */
export function wireTeamRow(name: "watcher", fill: RowFill): () => void {
	if (name === "watcher") fillWatcher = fill;
	return () => void announce();
}

/** The event with the preview off: the only thing of teams an app is sent then (15.2). */
const previewOff = (): TeamsEvent => ({ event: "teams", preview: false, projects: {} });

/** What the event is made of that `pi2.teams` and `pi2.projects` alone say, each project's rows without what later pieces add. */
function treeOf(view: View): { projectId: string; row: TeamsRow; teams: { team: Team; row: TeamRow }[] }[] {
	const out: { projectId: string; row: TeamsRow; teams: { team: Team; row: TeamRow }[] }[] = [];
	for (const [projectId, teams] of Object.entries(view.teams.projects)) {
		if (Object.keys(teams.teams).length === 0 || !Object.hasOwn(view.projects, projectId)) continue;
		const rows = allUnder(view, projectId).map((team) => {
			const { outsideTextIn: _, ...kept } = JSON.parse(JSON.stringify(team)) as Team;
			return { team, row: { ...kept, level: path(view, team.id).length - 1, listNow: listOf(view, team.id), folderNow: folderOf(view, team.id), effective: switchesOf(view, team.id), watcher: null } };
		});
		const row: TeamsRow = { depth: teams.depth ?? DEFAULT_DEPTH, answerQuestions: teams.answerQuestions === true, teams: rows.map((one) => one.row), members: JSON.parse(JSON.stringify(teams.members)) };
		out.push({ projectId, row, teams: rows });
	}
	return out;
}

/**
 * Why the teams stored in `teams` cannot be read, with the preview on, beside the projects of `projects`: what making the
 * event from them throws (a restored or damaged document, a team with no switches, say), or undefined when they can be.
 * The one check of whether the stored tree can be read, for turning the preview on and off and for the event.
 */
function unreadable(teams: TeamsDoc, projects: Record<string, Project>): string | undefined {
	try {
		// Plain copies: a commit's draft is read as the data it holds.
		const view: View = { teams: { ...(JSON.parse(JSON.stringify(teams)) as TeamsDoc), preview: { on: true, at: 0 } }, projects: JSON.parse(JSON.stringify(projects)) as Record<string, Project>, agents: {}, conversations: {} };
		treeOf(view);
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Whether no project in `teams` has a team record, which `treeOf` would show; false when that cannot be told. */
function noTeamRecord(teams: TeamsDoc): boolean {
	try {
		return Object.values(teams.projects).every((project) => Object.keys(project.teams).length === 0);
	} catch {
		return false;
	}
}

/** The `teams` event, from `pi2.teams` and `pi2.projects` as committed. With the preview off, nothing of any team (15.2). */
async function teamsEventOf(view: View): Promise<TeamsEvent> {
	if (view.teams.preview?.on !== true) return previewOff();
	const projects: Record<string, TeamsRow> = {};
	for (const { projectId, row, teams } of treeOf(view)) {
		for (const one of teams) one.row.watcher = (await fillWatcher?.(one.team)) ?? null;
		for (const name of TEAMS_PARTS) {
			const value = await parts.get(name)?.(projectId);
			if (value !== undefined) row[name] = value;
		}
		projects[projectId] = row;
	}
	return { event: "teams", preview: true, projects };
}

// ---- The feature

export const teams: Feature = (host, engine) => {
	wired = { host, engine };
	let event: TeamsEvent = { event: "teams", preview: false, projects: {} };
	/** The last event broadcast, so that a change that changes nothing in it sends none. */
	let sent = JSON.stringify(event);
	/** Counts reads, so that a slow one never replaces a later one's. */
	let reads = 0;

	/** The reason last logged that the stored teams cannot be read, so that the log says it once. */
	let logged: string | undefined;
	/**
	 * The event as committed now: from the store itself, which a commit observed here may have changed before the caches.
	 * With the preview on and the stored teams unreadable (an engine that started so), the event for the preview off, and
	 * why, which the log says once; nothing stored is changed. Turning the preview off is the way out.
	 */
	const build = async (): Promise<{ event: TeamsEvent; unreadable?: string }> => {
		const projects = ((await engine.harness().snapshot(Projects, engine.context()))?.projects ?? {}) as Record<string, Project>;
		const why = current.preview?.on === true ? unreadable(current, projects) : undefined;
		if (why !== undefined) {
			if (why !== logged) engine.log(`the teams stored on this Mac cannot be read, so they are shown as if the teams preview were off: ${why}`);
			logged = why;
			return { event: previewOff(), unreadable: why };
		}
		logged = undefined;
		return { event: await teamsEventOf({ teams: current, projects: JSON.parse(JSON.stringify(projects)) as Record<string, Project>, agents: {}, conversations: {} }) };
	};
	const send = async () => {
		const read = ++reads;
		const { event: next } = await build();
		if (read !== reads) return;
		event = next;
		const line = JSON.stringify(next);
		if (line === sent) return;
		sent = line;
		engine.broadcast(next);
	};
	announce = () => send().catch((error) => engine.log("could not send the teams event:", error instanceof Error ? error.message : error));
	/** Read `pi2.teams` again, as stored, and tell the apps if what they are sent changed. */
	const reload = async () => {
		const found = await engine.harness().snapshot(Teams, engine.context());
		if (found !== undefined) stored = true;
		current = found === undefined ? emptyTeams() : (JSON.parse(JSON.stringify(found)) as TeamsDoc);
		await announce();
	};

	return {
		start: async () => {
			await reload();
			// A team's switches, folder and list follow the project's (15.6, 15.7): its commits are read back too.
			engine.harness().observeCommits({
				advance: ({ changes }) => {
					const kinds = new Set(changes.flatMap((one) => (one.type === "document" || one.type === "document.copy" ? [one.record.kind] : [])));
					if (kinds.has("pi2.teams")) void reload().catch((error) => engine.log("could not read the teams again:", error instanceof Error ? error.message : error));
					else if (kinds.has("pi2.projects")) void announce();
				},
				end: () => {},
			});
		},
		greeting: () => [event],
		handlers: {
			/** `{}`: exactly the `teams` event's content, for a script that does not read events. */
			"teams.list": async () => {
				const built = await build();
				if (built.unreadable !== undefined) throw new Error(PREVIEW_UNREADABLE);
				const { event: _, ...content } = built.event;
				return content;
			},
			/** `{ on }`: the preview switch (15.2), the person's both ways (T4). The same value again changes nothing. */
			"teams.setPreview": async (params) => {
				if (typeof params.on !== "boolean") throw new Error("on must be true or false");
				const on = params.on;
				const changed = await engine.harness().commit(async (tx) => {
					const doc = stored ? ((await tx.doc(Teams)) as TeamsDoc) : emptyTeams();
					if ((doc.preview?.on === true) === on) return false;
					// One check of whether the stored teams can be read, from this commit's own documents: on, refused if not, so the
					// preview is never on with nothing shown; off, allowed if not, the way out. Nothing stored of the teams changes.
					// With no team record, there is nothing to read, and `pi2.projects` is not opened: a document read in a commit is
					// stored by it, and a data folder with no project may have none. A team record was made with its project, so
					// where there is one, `pi2.projects` exists and reading it stores nothing new.
					const why = stored && !noTeamRecord(doc) ? unreadable(doc, ((await tx.doc(Projects)) as ProjectsDoc).projects) : undefined;
					if (on && why !== undefined) {
						engine.log(`the teams preview stays off: the teams stored on this Mac cannot be read: ${why}`);
						throw new Error(PREVIEW_UNREADABLE);
					}
					if (!on && why === undefined && Object.values(doc.projects).some((project) => live(project).length > 0)) throw new Error(PREVIEW_STAYS_ON);
					(await writable(tx)).preview = { on, at: Date.now() };
					return true;
				}, engine.context());
				if (changed) {
					await reload();
					engine.log(`teams preview turned ${on ? "on" : "off"}`);
				}
				return {};
			},
		},
	};
};
