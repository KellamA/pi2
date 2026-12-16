// Teams (docs/projects.md, section 15; pieces 2a, #1372, and 2b, #1462): the document `pi2.teams`, the preview switch,
// the reads of a project's tree and lists, the `teams` event with `teams.list` and `teams.setPreview`, what a paired
// device may see of them, and the seams later pieces build on.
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
// - The `teams` event, to the Mac's own apps and, through one projection (`teamsForDevice`, which remote.ts's
//   `forDevice` applies to the event and to `teams.list`'s answer alike), to a paired device; and its parts later pieces
//   add (`wireTeamsPart`, `wireTeamRow`), each left out for a device unless its piece gives it a projection.
// - What a device may see of a team, a list or a wake-up (15.13): one lookup, `deviceSees` as committed and
//   `deviceSeesIn` in a commit; and the teams fields of other events and answers to a device (`teamsFieldsForDevice`).
// - The seams of 15.14 that later pieces fill (piece 2b): `isWatcher` (`wireWatcher`), `freshMoved` (`wireFreshMoved`),
//   references (`parseRef`, `refLine`), the item resolver (`resolveItem`, `wireItemResolver`), `leadRefusal`, the
//   check of a prospective top lead (`topRefusalIn`, `wireTopCheck`), and which team a wake-up is of
//   (`wireWakeupTeam`), for `deviceSees`. And the feature's own checks in an agent's commits (15.3): a lead is not
//   deleted, a member deleted leaves its team, a copy of a team agent stays in its team.
//
// A data folder where nothing of teams was done has no `pi2.teams` document, and a read never makes one: a session
// document acquired in a commit is stored by that commit even unchanged (pi durable). News checks `tx.hasDoc` first;
// the other reads in `tx` (`viewOf`, `storedIn`) take `stored`, which every write through `writable` marks, or else ask
// `tx.hasDoc`, so that a commit made before the feature starts still sees a document stored by an earlier engine (#1693).
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { CommitObservation, DocumentReader, Tx } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";
import type { Client } from "./clients.ts";
import type { Engine, Feature } from "./features.ts";
import type { Host } from "./extensions.ts";
import { addNews, allProjects, type News, type NewsInput, type NewsSource, type Project, Projects, type ProjectsDoc, SWITCH_NAMES, type SwitchName } from "./projects.ts";
import { type AgentProfile, Agents, Library, type Meta, runsAs, scheduleRunsAs } from "./state.ts";

// ---- The document (15.3)

export type TeamSwitch = SwitchName | "answerQuestions";
/**
 * SWITCH_NAMES (projects.ts) and `answerQuestions`, written out: this file is reached while projects.ts is still being
 * loaded (it re-exports projectlimits.ts, whose imports reach devices.ts, which asks `deviceSees`), so nothing here may
 * read projects.ts's values as the file loads. engine/test/teams.ts checks the two lists agree.
 */
export const TEAM_SWITCHES: readonly TeamSwitch[] = ["startAgents", "fileWork", "closeWork", "makeAgents", "addRules", "merge", "release", "passLimits", "answerQuestions"];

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
	/** Ordinary rows evicted for room, by team id. Absent until the first eviction (6.4, 15.11). */
	newsOverflow?: Record<string, number>;
	/**
	 * The orchestrator's switch to answer its own team's questions for the person (the owner's answer 6 of 15.16). Absent:
	 * off. The person's alone; piece 16's request sets it, by the project's id; piece 13 reads it.
	 */
	answerQuestions?: boolean;
	/**
	 * The team under the top each conversation was made in, by its decimal id (15.11; #1485): written once, in the commit
	 * that makes it (`pinTeamIn`), and read by `pinnedTeamOf`. Absent until the first pin. Lineage alone: no standing, no
	 * wake and no authority follows from it.
	 */
	conversationTeams?: Record<string, string>;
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
/** The most ordinary rows kept for one team; `keep` rows do not count toward this limit (15.11). */
export const MAX_TEAM_NEWS = 200;

// ---- Words (15.2, 15.3)

/** `teams.setPreview { on: false }` while a team not removed exists, until piece 21 can put leads away (15.2). */
export const PREVIEW_STAYS_ON = "Leads cannot be put away in this version, so the teams preview stays on while this Mac has any.";
/** `teams.list` with any parameter, and `teams.setPreview` with any but `on`: refused, nothing read or written (#1462). */
export const TEAMS_LIST_TAKES_NOTHING = "teams.list takes no parameters.";
export const SET_PREVIEW_TAKES_ON = "teams.setPreview takes on alone, true or false.";
const TEAMS_REPORT_TAKES_ID = "teams.report takes only an id.";
/** Turning the preview on, or a teams read, while the teams stored cannot be read (a restored or damaged document). */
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
let wired: { host: Host; engine: Engine; stop(): void } | undefined;

/**
 * Whether `pi2.teams` is there in commit `tx`, as stored or as staged in it, for a read made before this engine found or
 * wrote it (`stored`, which its callers check first, so that a read after adds no wait): `tx.hasDoc`, which makes
 * nothing. At a restart other features commit before this one starts (a summary's end placing queued input, say), and a
 * paused lead's input must not then look like a flat project's (#1693). What is found is not kept in `stored`: the commit
 * may yet fail. A failed read throws, never reading as none. A test's stand-in commit with no `hasDoc` keeps to `stored`
 * alone, as every read did before.
 */
async function foundIn(tx: Tx): Promise<boolean> {
	return typeof tx.hasDoc === "function" && await tx.hasDoc(Teams);
}

/**
 * The documents as committed, or in commit `tx`: `pi2.teams` and `pi2.projects` always, the agents and the conversations
 * only when asked for, so that a read in a commit reads no more of the store than it needs.
 */
async function viewOf(tx: Tx | undefined, also: { agents?: true; conversations?: true } = {}): Promise<View> {
	if (tx === undefined) {
		return { teams: current, projects: allProjects(), agents: also.agents ? (wired?.engine.agents() ?? {}) : {}, conversations: also.conversations ? (wired?.host.conversations() ?? {}) : {} };
	}
	return {
		teams: (stored || await foundIn(tx)) ? ((await tx.doc(Teams)) as TeamsDoc) : emptyTeams(),
		projects: ((await tx.doc(Projects)) as ProjectsDoc).projects,
		agents: also.agents ? ((await tx.doc(Agents)).agents as Record<string, AgentProfile>) : {},
		conversations: also.conversations ? ((await tx.doc(Library)).conversations as Record<string, Meta>) : {},
	};
}

/** `pi2.teams` in commit `tx`, to change, creating it if needed and marking it as stored. */
async function writable(tx: Tx): Promise<TeamsDoc> {
	stored = true;
	return (await tx.doc(Teams)) as TeamsDoc;
}

const notRemoved = (team: Team | undefined): team is Team => team !== undefined && team.removedAt === undefined;
/**
 * The teams not removed of a project's entry, as kept under their keys: a record whose own id is not its key, or that is
 * not a record, is left out whole, never read under another id (#1462's read).
 */
const live = (project: ProjectTeams | undefined): Team[] =>
	Object.entries(recordOf(project?.teams) ?? {}).flatMap(([key, team]) => (recordOf(team)?.id === key && notRemoved(team as Team) ? [team as Team] : []));

/** A team or a project (the top team), by id: its project, and its record when it is a team under the top. */
function resolve(view: View, id: string): { projectId: string; team?: Team } {
	if (Object.hasOwn(view.projects, id)) return { projectId: id };
	for (const [projectId, project] of Object.entries(view.teams.projects)) {
		// An entry whose team map cannot be read holds no team: it never stops the lookup of another project's.
		const teams = recordOf(recordOf(project)?.teams);
		if (teams !== undefined && Object.hasOwn(teams, id)) return { projectId, team: teams[id] as Team };
	}
	throw new Error(unknownTeam(id));
}

function project(view: View, id: string): Project {
	const found = Object.hasOwn(view.projects, id) ? view.projects[id] : undefined;
	if (found === undefined) throw new Error(unknownProject(id));
	return found;
}

/**
 * Whether teams are on for `projectId` in `view` (15.1): the preview on and a team reached from the top through teams not
 * removed, by their keys; a team under a removed one, or one that cannot be read, makes nothing on.
 */
function on(view: View, projectId: string): boolean {
	if (view.teams.preview?.on !== true) return false;
	try {
		return reached(view, projectId).length > 0;
	} catch {
		return false;
	}
}

/** The teams not removed reached from project `projectId`'s top, by their keys, in tree order (`allUnder`). */
function reached(view: View, projectId: string): Team[] {
	return Object.hasOwn(view.teams.projects, projectId) ? allUnder(view, projectId) : [];
}

/** Top first: the project's id, then each team down to `id`. A loop in what is stored (never written) is refused. */
function path(view: View, id: string): string[] {
	// With no document the view has an empty tree; a stored document without a readable project map is damaged.
	if (recordOf(view.teams?.projects) === undefined) throw new Error(STANDING_UNREADABLE);
	const { projectId, team } = resolve(view, id);
	const teams = view.teams.projects[projectId]?.teams ?? {};
	const out: string[] = [];
	// By the keys records are kept under: a record whose own id is not its key is no link.
	for (let key: string | undefined = team === undefined ? undefined : id; key !== undefined; ) {
		const at = Object.hasOwn(teams, key) ? teams[key] : undefined;
		if (at === undefined || recordOf(at)?.id !== key) throw new Error(unknownTeam(key));
		if (out.includes(key)) throw new Error(`The teams above ${id} make a loop`);
		out.unshift(key);
		// A link that is not there, or not text, is not the top: the way up cannot be read (#1485).
		if (typeof at.above !== "string") throw new Error(`The teams above ${id} cannot be read`);
		key = at.above === projectId ? undefined : at.above;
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
	// Only a team reached from the top through teams not removed: one under a removed team is no active team.
	return team !== undefined && reached(view, projectId).some((one) => one.id === team) ? team : projectId;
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

/** Part 10(k)'s schedule gate. Before the ask it routes only; the save reads standing again in its own commit. */
export async function scheduleLead(schedule: Parameters<typeof scheduleRunsAs>[0], tx?: Tx): Promise<string | undefined> {
	const view = await viewOf(tx, { agents: true });
	const id = scheduleRunsAs(schedule, view.agents, (project) => project !== undefined && view.projects[project]?.deletedAt !== undefined);
	const agent = view.agents[id];
	const project = agent?.projectId;
	if (project === undefined || agent?.removedAt !== undefined || !Object.hasOwn(view.projects, project) || view.projects[project]!.deletedAt !== undefined) return;
	if (standingUnreadable(view.teams, project, id)) throw new Error(STANDING_UNREADABLE);
	if (view.teams.preview?.on !== true) return;
	const entry = view.teams.projects[project];
	const team = live(entry).find((one) => one.lead === id);
	if (team === undefined) return;
	if (team.id === project) throw new Error(STANDING_UNREADABLE);
	let lineage: string[];
	try { lineage = path(view, team.id); }
	catch { throw new Error(STANDING_UNREADABLE); }
	const [root, ...under] = lineage;
	if (root !== project || under.some((member) => entry?.teams[member]?.projectId !== project)) throw new Error(STANDING_UNREADABLE);
	return teamSeen(view, team.id) ? team.id : undefined;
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
	return ownerOf(await viewOf(tx), list);
}

function ownerOf(view: View, list: string): string | undefined {
	if (list.startsWith("pi2:")) {
		const id = list.slice(4);
		if (Object.hasOwn(view.projects, id)) return id;
		// An entry whose team map cannot be read holds no team: it never stops the lookup of another project's (#1485).
		return Object.values(view.teams.projects).some((project) => {
			const teams = recordOf(recordOf(project)?.teams);
			return teams !== undefined && Object.hasOwn(teams, id) && recordOf(teams[id])?.id === id;
		})
			? id
			: undefined;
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
	return namedLists(await viewOf(tx), projectId).map((list) => list.id);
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

/**
 * Every seam here is wired once, by the one piece that owns it, as its feature is made: a second registration of the
 * same part, field, resolver or check throws, so that the engine stops at its start rather than one silently replacing
 * or doubling another. A check or hook asked inside a commit may be run again with it, and must have no effect outside
 * it (no file, process, network or Keychain), only reads and writes through `tx`.
 */
const wiredAlready = (what: string) => new Error(`${what} is wired already: one piece owns it.`);

/** A check later pieces add to every write of a team or a member (piece 11's for watchers): words refuse the commit. */
export type TeamCheck = (tx: Tx, projectId: string) => Promise<string | undefined>;
const checks: TeamCheck[] = [];

/** Add a check `putTeam` and `putMember` run in their commit, after their own (15.14). */
export function wireTeamCheck(check: TeamCheck): void {
	if (checks.includes(check)) throw wiredAlready("This team check");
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

/** Write piece 11's mark on the current lead, without replacing the tree or dropping any earlier mark. */
export async function recordOutsideTextIn(tx: Tx, teamId: string, conversationId: number): Promise<boolean> {
	const doc = await storedIn(tx);
	const team = recordIn(doc, teamId);
	if (team === undefined || team.removedAt !== undefined || team.conversation !== conversationId) return false;
	if (team.outsideTextIn?.includes(conversationId)) return true;
	const draft = (await writable(tx)).projects[team.projectId]!.teams[teamId]!;
	draft.outsideTextIn = [...(team.outsideTextIn ?? []), conversationId];
	return true;
}

/** A copy of the team as stored in this commit, regardless of preview or removal. This is not a standing check. */
export async function storedTeamIn(tx: Tx, teamId: string): Promise<Team | undefined> {
	// Kept under its own key and of the project it is kept under (piece 3, #1373): the one read of a record in a commit.
	return recordIn(await storedIn(tx), teamId);
}

/** A project's stored tree (a copy), including retained teams and depth; the preview alone also applies to a first Join. */
export async function storedProjectTeamsIn(tx: Tx, projectId: string): Promise<{ preview: boolean; entry: ProjectTeams | undefined }> {
	const doc = await storedIn(tx);
	if (standingUnreadable(doc, projectId, "")) throw new Error(STANDING_UNREADABLE);
	return { preview: doc?.preview?.on === true, entry: Object.hasOwn(doc?.projects ?? {}, projectId) ? doc!.projects[projectId] : undefined };
}

/** Recorded membership, even with preview off or the team removed. No entry means top; this read grants no standing. */
export async function storedTeamOfAgentIn(tx: Tx, projectId: string, agentId: string): Promise<string | undefined> {
	return storedTeamOfAgent(await storedIn(tx), projectId, agentId);
}

function storedTeamOfAgent(doc: TeamsDoc | undefined, projectId: string, agentId: string): string | undefined {
	const projects = recordOf(recordOf(doc)?.projects);
	const entry = projects !== undefined && Object.hasOwn(projects, projectId) ? recordOf(projects[projectId]) : undefined;
	const members = recordOf(entry?.members);
	// Let the standing check diagnose an unreadable map, but do not ask it to resolve a recorded link for this read.
	if (members === undefined && standingUnreadable(doc, projectId, agentId)) throw new Error(STANDING_UNREADABLE);
	if (members === undefined || !Object.hasOwn(members, agentId)) return undefined;
	const link = members[agentId];
	if (!isText(link)) throw new Error(STANDING_UNREADABLE);
	return link;
}

/** A retained placement whose team is no longer reached from the top never grants top-team standing, even with the preview off. */
export async function unavailableTeamPlacement(projectId: string, agentId: string, tx?: Tx): Promise<boolean> {
	const view = await viewOf(tx);
	const placed = storedTeamOfAgent(view.teams, projectId, agentId);
	return placed !== undefined && !reached(view, projectId).some((team) => team.id === placed);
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

/** News can run before the feature starts: check the transaction, not `stored`, and never create the document. */
async function newsDraftIn(tx: Tx): Promise<TeamsDoc | undefined> {
	if (!await tx.hasDoc(Teams)) return undefined;
	return (await tx.doc(Teams)) as TeamsDoc;
}

/** Find the exact stored recipient; a top team has no team record. This lookup grants no standing. */
function newsProjectOf(doc: TeamsDoc | undefined, teamId: string): ProjectTeams | undefined {
	for (const [projectId, entry] of Object.entries(recordOf(doc?.projects) ?? {})) {
		if (projectId === teamId) continue;
		const project = recordOf(entry);
		const teams = recordOf(project?.teams);
		const team = teams !== undefined && Object.hasOwn(teams, teamId) ? recordOf(teams[teamId]) : undefined;
		if (team?.id === teamId && team.projectId === projectId && recordOf(project?.news) !== undefined) {
			return entry as ProjectTeams;
		}
	}
	return undefined;
}

/** Copy only the typed ids, not extra properties that a producer's object might carry. */
function newsSource(source: NewsSource): NewsSource {
	const event = { eventKey: source.eventKey, projectId: source.projectId };
	switch (source.kind) {
		case "workerReport":
		case "personMessage": return { ...event, kind: source.kind, conversationId: source.conversationId, submissionId: source.submissionId };
		case "leadReport": return { ...event, kind: source.kind, teamId: source.teamId, messageId: source.messageId, handoffId: source.handoffId };
		case "change": return { ...event, kind: source.kind, teamId: source.teamId, changeId: source.changeId };
		case "work": return { ...event, kind: source.kind, list: source.list, number: source.number };
		case "limit": return { ...event, kind: source.kind, needId: source.needId };
		case "need": return { ...event, kind: source.kind, needId: source.needId, conversationId: source.conversationId };
		case "watcherProposal": return { ...event, kind: source.kind, teamId: source.teamId, proposalId: source.proposalId };
		case "watcherReport": return { ...event, kind: source.kind, teamId: source.teamId, messageId: source.messageId };
		case "watcherQuestion":
		case "lookOver": return { ...event, kind: source.kind, teamId: source.teamId, needId: source.needId };
		case "handoffEnded": return { ...event, kind: source.kind, teamId: source.teamId, handoffId: source.handoffId };
	}
}

/** A draft may hold proxies even in a freshly filtered array. Copy them as JSON, not with structuredClone. */
const copyNews = <T extends News | News[]>(news: T): T => JSON.parse(JSON.stringify(news)) as T;

/**
 * Store one piece of news in the producer's commit (15.11). Below the top, dedup is only for a key still queued for this
 * recipient, before allocating an id or counting overflow. The producer must prevent replay after delivery or eviction.
 * Top news still goes through `addNews`, which ignores source and uses the existing w ids, text and retention.
 */
export async function addTeamNews(tx: Tx, teamId: string, news: NewsInput): Promise<News> {
	if (Object.hasOwn((await tx.doc(Projects)).projects, teamId)) return addNews(tx, teamId, news);
	const doc = await newsDraftIn(tx);
	// Check and update the live queue without yielding: another operation in this transaction can replace it.
	const project = newsProjectOf(doc, teamId);
	if (doc === undefined || project === undefined) throw new Error(unknownTeam(teamId));
	const previous = project.news[teamId] ?? [];
	const inputSource = news.source;
	if (inputSource !== undefined) {
		const queued = previous.find((row) => row.source?.eventKey === inputSource.eventKey);
		if (queued !== undefined) return copyNews(queued);
	}
	const source = inputSource === undefined ? undefined : newsSource(inputSource);
	stored = true;
	const next = doc.nextNews ?? 1;
	const item: News = {
		id: `t${next}`, at: news.at ?? Date.now(), kind: news.kind, text: source === undefined ? news.text : "", ref: news.ref,
		...(news.keep === true ? { keep: true as const } : {}), ...(source === undefined ? {} : { source }),
	};
	const queued = [...copyNews(previous), item];
	const dropped = Math.max(0, queued.filter((row) => row.keep !== true).length - MAX_TEAM_NEWS);
	let remaining = dropped;
	project.news[teamId] = dropped === 0 ? queued : queued.filter((row) => {
		if (row.keep === true || remaining === 0) return true;
		remaining--;
		return false;
	});
	if (dropped > 0) {
		project.newsOverflow ??= {};
		project.newsOverflow[teamId] = (project.newsOverflow[teamId] ?? 0) + dropped;
	}
	doc.nextNews = next + 1;
	return copyNews(item);
}

/** Detached queue in insertion order, even for retained teams. This is storage only, not an eligibility or preview check. */
export async function teamNewsIn(tx: Tx, teamId: string): Promise<{ news: News[]; overflow: number }> {
	const project = newsProjectOf(await newsDraftIn(tx), teamId);
	return { news: copyNews(project?.news[teamId] ?? []), overflow: project?.newsOverflow?.[teamId] ?? 0 };
}

/** Take only ids represented in this commit's entry. The caller checks delivery eligibility. This never takes overflow. */
export async function takeTeamNewsIn(tx: Tx, teamId: string, ids: readonly string[]): Promise<void> {
	if (ids.length === 0) return;
	const project = newsProjectOf(await newsDraftIn(tx), teamId);
	if (project === undefined) return;
	const queued = project.news[teamId];
	if (queued === undefined) return;
	const taking = new Set(ids);
	const kept = queued.filter((row) => !taking.has(row.id));
	if (kept.length === queued.length) return;
	stored = true;
	if (kept.length === 0) delete project.news[teamId];
	else project.news[teamId] = copyNews(kept);
}

/**
 * Acknowledge only the exact overflow count printed for an authorized live recipient in this placement commit (15.11).
 * The caller must verify the recipient and read, pack and place its notice in that commit; no acknowledgement on a read.
 * A count is not an id: never cache or replay it, since a later batch of evictions can reach the same count.
 */
export async function acknowledgeTeamNewsOverflowIn(tx: Tx, teamId: string, printedCount?: number): Promise<void> {
	if (printedCount === undefined || !Number.isSafeInteger(printedCount) || printedCount <= 0) return;
	const project = newsProjectOf(await newsDraftIn(tx), teamId);
	// Recheck and delete on the live draft without yielding: another operation can add overflow in this commit.
	const overflow = recordOf(project?.newsOverflow);
	if (overflow !== undefined && Object.hasOwn(overflow, teamId) && overflow[teamId] === printedCount) delete overflow[teamId];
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
	/** Incoming shared files (piece 16) and the look-over route in effect (piece 20), each absent until its piece wires it (`wireTeamRow`). */
	sharedWithYou?: { ownerTeam: string; path: string }[];
	lookOverActive?: "person" | "turn";
};

/**
 * The parts of a project's row later pieces add (15.4), in the order they are sent: 9's `handoffs` and `reports`, 10's
 * `wakeups`, 11's `proposals`, 13's `answered`, and those the second part names, so that no later piece edits this file
 * to wire one.
 */
export const TEAMS_PARTS = ["handoffs", "reports", "wakeups", "proposals", "answered", "lookOvers", "removed", "releases", "loops", "spend", "data", "adoptions"] as const;
export type TeamsPart = (typeof TEAMS_PARTS)[number];

export type TeamsRow = {
	depth: number;
	/** The orchestrator's switch to answer its own team's questions for the person (15.3; the owner's answer 6). */
	answerQuestions: boolean;
	/** Every team not removed, in tree order: each team before the teams under it, siblings by when they were made. */
	teams: TeamRow[];
	members: Record<string, string>;
} & Partial<Record<TeamsPart, unknown>>;

export type TeamsEvent = { event: "teams"; preview: boolean; projects: Record<string, TeamsRow> };

/** A part's value for a project (a list of rows, or `spend`'s and `data`'s record), or undefined to leave it out. */
type PartSite = Readonly<{ projectId: string; now: number }>;
type PartRead = (projectId: string, site: PartSite) => Promise<unknown> | unknown;
/**
 * What a device is sent of a part (15.13): built from the Mac's value field by field, never a spread of it, with every
 * reference it carries filtered through `sees` (`deviceSees`); undefined leaves the part out.
 */
export type PartForDevice = (value: unknown, sees: (target: DeviceTarget) => boolean, site: PartSite) => unknown;
/** The fields of a team's row a later piece works out (15.4): `watcher` (11), `sharedWithYou` (16), `lookOverActive` (20). */
export const TEAM_ROW_FIELDS = ["watcher", "sharedWithYou", "lookOverActive"] as const;
export type TeamRowField = (typeof TEAM_ROW_FIELDS)[number];
type RowFill = (team: Team) => unknown;
const parts = new Map<TeamsPart, { read: PartRead; forDevice?: PartForDevice }>();
const rowFills = new Map<TeamRowField, RowFill>();

export type TeamsViewer = "mac" | "socket" | "device";
type SnapshotPart = (tx: Tx, viewer: TeamsViewer, projectId: string, row: Readonly<TeamsRow>) => unknown | Promise<unknown>;
const snapshotParts = new Map<TeamsPart, SnapshotPart>();
type TeamsReadFor = (connection?: object) => Promise<TeamsEvent | undefined>;
let readFor: TeamsReadFor | undefined;

/** The recipient-specific stored parts on teams.list. No stored part enters the shared greeting or broadcast. */
export function wireTeamsReadFor(read: TeamsReadFor): () => void {
	if (readFor !== undefined) throw wiredAlready("The teams recipient read");
	readFor = read;
	return () => { if (readFor === read) readFor = undefined; };
}

type TeamsReportRead = (id: unknown, view: TeamsEvent, fromDevice: boolean) => Promise<{ id: string; at: number; text: string; textBy: "agent" } | undefined>;
let reportRead: TeamsReportRead | undefined;

/** The hand-offs store owns the full report read; teams owns the recipient view and preview fence. */
export function wireTeamsReport(read: TeamsReportRead): () => void {
	if (reportRead !== undefined) throw wiredAlready("The watcher report read");
	reportRead = read;
	return () => { if (reportRead === read) reportRead = undefined; };
}

/** A stored part is built for its recipient, after the recipient's tree projection, not from a Mac payload. */
export function wireTeamsPartIn(name: TeamsPart, read: SnapshotPart): () => void {
	if (snapshotParts.has(name) || parts.has(name)) throw wiredAlready(`The teams event's part ${name}`);
	snapshotParts.set(name, read);
	return () => { if (snapshotParts.get(name) === read) snapshotParts.delete(name); };
}

type PreviewWrite = { in(tx: Tx, on: boolean): Promise<void>; commit<T>(write: (tx: Tx) => Promise<T>): Promise<T>; changed?(on: boolean): void };
let previewWrite: PreviewWrite | undefined;
/** Only the invalidation hook (including its preparation) can ask for the off-only fallback. */
export class PreviewInvalidationError extends Error {
	constructor(cause: unknown) { super("Could not invalidate wake-ups.", { cause }); }
}
/** Wrap the preview change in the ticket gate, and invalidate inside the preview's own write. */
export function wirePreviewWrite(write: PreviewWrite): () => void {
	if (previewWrite !== undefined) throw wiredAlready("The teams preview write");
	previewWrite = write;
	return () => { if (previewWrite === write) previewWrite = undefined; };
}
let announce = async (_force?: boolean): Promise<void> => {};

/**
 * A part of each project's row of the `teams` event (15.4), from the piece that keeps it: `read(projectId)` answers it,
 * or undefined to leave it out. A device is sent what `forDevice(value, deviceSees)` makes of it, and nothing of a part
 * wired without one. Answers what sends the event again, for when what it reads changes.
 */
export function wireTeamsPart(name: TeamsPart, read: PartRead, forDevice?: PartForDevice): (force?: boolean) => void {
	if (parts.has(name) || snapshotParts.has(name)) throw wiredAlready(`The teams event's part ${name}`);
	parts.set(name, { read, ...(forDevice === undefined ? {} : { forDevice }) });
	// A separately bounded device part can change even when the Mac's prefix and omitted count do not.
	return (force) => void announce(force);
}

/**
 * A field of each team's row worked out by a later piece: `watcher` (piece 11), `sharedWithYou` (16), `lookOverActive`
 * (20). `teamsForDevice` projects each for a device by the shape 15.4 gives it. Answers what sends the event again.
 */
export function wireTeamRow(name: TeamRowField, fill: RowFill): () => void {
	if (rowFills.has(name)) throw wiredAlready(`A team row's ${name}`);
	if ((TEAM_ROW_FIELDS as readonly string[]).includes(name)) rowFills.set(name, fill);
	return () => void announce();
}

/** The event with the preview off: the only thing of teams an app is sent then (15.2). */
const previewOff = (): TeamsEvent => ({ event: "teams", preview: false, projects: {} });

/** What the event is made of that `pi2.teams` and `pi2.projects` alone say, each project's rows without what later pieces add. */
function treeOf(view: View): { projectId: string; row: TeamsRow; teams: { team: Team; row: TeamRow }[] }[] {
	const out: { projectId: string; row: TeamsRow; teams: { team: Team; row: TeamRow }[] }[] = [];
	for (const [projectId, teams] of Object.entries(view.teams.projects)) {
		// A project missing or deleted (3.6) has no teams to show, on the Mac or a device: nothing of it acts again (#1462).
		if (Object.keys(teams.teams).length === 0 || !Object.hasOwn(view.projects, projectId) || view.projects[projectId]!.deletedAt !== undefined) continue;
		const rows = allUnder(view, projectId).map((team) => {
			// Never `outsideTextIn`, nor piece 20's receipt of the look-over route (`lookOverAllowed`, 15.4); and none of what
			// is worked out for the row, which a stored record may hold too (a restore, a mistake): only its filler sets those.
			const kept = JSON.parse(JSON.stringify(team)) as Record<string, unknown>;
			for (const key of ["outsideTextIn", "lookOverAllowed", "level", "listNow", "folderNow", "effective", ...TEAM_ROW_FIELDS]) delete kept[key];
			return { team, row: { ...(kept as Omit<Team, "outsideTextIn">), level: path(view, team.id).length - 1, listNow: listOf(view, team.id), folderNow: folderOf(view, team.id), effective: switchesOf(view, team.id), watcher: null } };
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

/**
 * Whether `teams` holds a sound live lead beside `projects`: a team of a project there and not deleted, reached from its
 * top through teams not removed, by their keys, whose row can be made. Each project, and each team, is judged on its
 * own, apart from the event's assembly: one entry that cannot be read neither hides another project's sound lead nor
 * counts as one, so a tree with no sound live lead can still be turned off, the way out.
 */
function liveLeads(teams: TeamsDoc, projects: Record<string, Project>): boolean {
	let view: View;
	try {
		view = { teams: { ...(JSON.parse(JSON.stringify(teams)) as TeamsDoc), preview: { on: true, at: 0 } }, projects: JSON.parse(JSON.stringify(projects)) as Record<string, Project>, agents: {}, conversations: {} };
	} catch {
		return false;
	}
	for (const projectId of Object.keys(recordOf(view.teams.projects) ?? {})) {
		const owner = Object.hasOwn(view.projects, projectId) ? view.projects[projectId] : undefined;
		if (owner === undefined || owner.deletedAt !== undefined) continue;
		let teamsOf: Team[];
		try {
			teamsOf = reached(view, projectId);
		} catch {
			continue;
		}
		for (const team of teamsOf) {
			try {
				// The row the event would make of it: its level, list, folder and switches.
				path(view, team.id);
				listOf(view, team.id);
				folderOf(view, team.id);
				switchesOf(view, team.id);
				return true;
			} catch {
				// This team cannot be read: no sound lead.
			}
		}
	}
	return false;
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
		for (const one of teams) {
			one.row.watcher = ((await rowFills.get("watcher")?.(one.team)) ?? null) as TeamRow["watcher"];
			for (const name of ["sharedWithYou", "lookOverActive"] as const) {
				const filled = rowFills.get(name);
				const value = filled === undefined ? undefined : await filled(one.team);
				if (value !== undefined) (one.row as Record<string, unknown>)[name] = value;
			}
		}
		const site = { projectId, now: Date.now() };
		for (const name of TEAMS_PARTS) {
			const value = await parts.get(name)?.read(projectId, site);
			if (value !== undefined) row[name] = value;
		}
		projects[projectId] = row;
	}
	return { event: "teams", preview: true, projects };
}

/** Used by the client-specific send path. Legacy parts keep their existing projection. */
export async function teamsEventIn(tx: Tx, viewer: TeamsViewer, withParts = true): Promise<TeamsEvent> {
	const stored = await storedIn(tx);
	if (stored?.preview?.on !== true) return previewOff();
	if (noTeamRecord(stored)) return { event: "teams", preview: true, projects: {} };
	const view = await viewOf(tx);
	const event = await teamsEventOf(view);
	if (viewer === "device") {
		for (const [id, row] of Object.entries(event.projects)) {
			const shown = seesIn(view, { team: id }) ? projectRowForDevice(id, row, (target) =>
				"wakeup" in target ? deviceSees(target) : seesIn(view, target)) : undefined;
			if (shown === undefined) delete event.projects[id];
			else event.projects[id] = shown as TeamsRow;
		}
	}
	if (withParts) for (const [projectId, row] of Object.entries(event.projects)) {
		for (const name of TEAMS_PARTS) {
			const value = await snapshotParts.get(name)?.(tx, viewer, projectId, row);
			if (value !== undefined) row[name] = value;
		}
	}
	return event;
}

// ---- What a paired device may see (15.13; piece 2b)

/** A team (the project's id for the top team), a list by its id, or a wake-up by its id. */
export type DeviceTarget = { team: string; projectId?: string } | { list: string } | { wakeup: string };

/**
 * The team a wake-up is of, from piece 10, which keeps them (`wireWakeupTeam`): without `tx` as committed, and then
 * synchronously (a promise there is read as unresolved); with `tx`, in that commit. Undefined for a wake-up it does not
 * know. Until it is wired, no wake-up resolves, so none is seen.
 */
export type WakeupTeam = (id: string, tx?: Tx) => string | undefined | Promise<string | undefined>;
let wakeupTeam: WakeupTeam | undefined;

/** How `deviceSees` finds a wake-up's team (piece 10). */
export function wireWakeupTeam(read: WakeupTeam): void {
	if (wakeupTeam !== undefined) throw wiredAlready("Which team a wake-up is of");
	wakeupTeam = read;
}

/**
 * Whether a device may see team `id` in `view`: the top team (a project's id) of a project there and not deleted; a team
 * under it only with the preview on, of a project there and not deleted, with it and every team above it there, of that
 * project, not removed and with no loop. The way up is walked by the keys records are kept under, from the team to the
 * top, and a record whose own id is not its key, of another project, or not a record at all, is not seen, nor anything
 * under it. Anything that cannot be read is not seen.
 */
function teamSeen(view: View, id: unknown): boolean {
	if (typeof id !== "string") return false;
	if (Object.hasOwn(view.projects, id)) return view.projects[id]!.deletedAt === undefined;
	if (view.teams.preview?.on !== true) return false;
	const { projectId } = resolve(view, id);
	const owner = Object.hasOwn(view.projects, projectId) ? view.projects[projectId] : undefined;
	if (owner === undefined || owner.deletedAt !== undefined) return false;
	const teams = recordOf(view.teams.projects[projectId]?.teams);
	if (teams === undefined) return false;
	const walked = new Set<string>();
	for (let key: unknown = id; key !== projectId; ) {
		if (typeof key !== "string" || walked.has(key) || !Object.hasOwn(teams, key)) return false;
		walked.add(key);
		const record = recordOf(teams[key]);
		if (record === undefined || record.id !== key || record.projectId !== projectId || record.removedAt !== undefined) return false;
		key = record.above;
	}
	return true;
}

/** Whether a device may see `target` in `view`, its wake-up's team given as `ofWakeup` (15.13). Never throws. */
function seesIn(view: View, target: DeviceTarget, ofWakeup?: string): boolean {
	try {
		if (typeof target !== "object" || target === null) return false;
		if ("team" in target) return teamSeen(view, target.team) &&
			(target.projectId === undefined || resolve(view, target.team).projectId === target.projectId);
		if ("list" in target) return typeof target.list === "string" && teamSeen(view, ownerOf(view, target.list));
		if ("wakeup" in target) return typeof target.wakeup === "string" && teamSeen(view, ofWakeup);
		return false;
	} catch {
		return false;
	}
}

/**
 * Whether a paired device may see a team, a list or a wake-up (15.13), from the documents as committed: the one lookup
 * every read, event and change of a device's uses. A deleted project's, a removed team's or one under it, anything with
 * the preview off but a project's own top team and lists, and what cannot be resolved are not seen; what it may not see
 * is answered and logged as what does not exist. Synchronous, for `forDevice` and the devices' log (`summarize`).
 */
export function deviceSees(target: DeviceTarget): boolean {
	let ofWakeup: string | undefined;
	if (typeof target === "object" && target !== null && "wakeup" in target) {
		try {
			const found = typeof target.wakeup === "string" ? wakeupTeam?.(target.wakeup) : undefined;
			if (typeof found !== "string") return false;
			ofWakeup = found;
		} catch {
			return false;
		}
	}
	return seesIn({ teams: current, projects: allProjects(), agents: {}, conversations: {} }, target, ofWakeup);
}

/**
 * Whether a device's `work.*` or `github.*` request naming a `list` is refused before its handler (15.6, 15.13; #1462):
 * until pieces 6 and 7 route those requests by list, a device may name only its project's own list as it is now, by its
 * exact id, which the handler acts on as with no `list`; any other, one it may not see, or one that is not text, is
 * refused as a list that does not exist (devices.ts's `unknownListWords` says so). A request with no `list` is not this
 * check's.
 */
const workView = (): View => ({ teams: current, projects: allProjects(), agents: {}, conversations: {} });

export const teamWorkOnNow = (projectId: string): boolean => on(workView(), projectId);

function seesWorkList(view: View, projectId: unknown, list: unknown): boolean {
	if (typeof projectId !== "string" || typeof list !== "string" || !seesIn(view, { list })) return false;
	const owner = ownerOf(view, list);
	return owner !== undefined && resolve(view, owner).projectId === projectId && listOf(view, owner) === list;
}

export async function deviceSeesWorkListIn(tx: Tx, projectId: string, list: unknown): Promise<boolean> {
	try { return seesWorkList(await viewOf(tx), projectId, list); }
	catch { return false; }
}

export function deviceListRefused(method: string, params: Record<string, unknown>): boolean {
	if (!(method.startsWith("work.") || method.startsWith("github.")) || !Object.hasOwn(params, "list")) return false;
	const list = params.list;
	const projectId = params.projectId;
	try {
		const view = workView();
		if (method.startsWith("work.") && typeof projectId === "string" && on(view, projectId)) return !seesWorkList(view, projectId, list);
		const owner = typeof projectId === "string" && Object.hasOwn(view.projects, projectId) ? view.projects[projectId] : undefined;
		return !(typeof list === "string" && owner !== undefined && owner.deletedAt === undefined && listOf(view, owner.id) === list && seesIn(view, { list }));
	} catch {
		// Unresolved is unseen.
		return true;
	}
}

/**
 * `deviceSees` in commit `tx`, from what that commit holds: a device's request that names a team, a list or a wake-up
 * asks it again in the commit that would act, after the device's own standing, and refuses as for one that does not
 * exist ("Unknown team: <id>", "Unknown list: <list>", "Unknown wake-up: <id>").
 */
export async function deviceSeesIn(tx: Tx, target: DeviceTarget): Promise<boolean> {
	try {
		let ofWakeup: string | undefined;
		if (typeof target === "object" && target !== null && "wakeup" in target) {
			const found = typeof target.wakeup === "string" ? await wakeupTeam?.(target.wakeup, tx) : undefined;
			if (typeof found !== "string") return false;
			ofWakeup = found;
		}
		return seesIn(await viewOf(tx), target, ofWakeup);
	} catch {
		return false;
	}
}

const recordOf = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const isText = (value: unknown): value is string => typeof value === "string";
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
/** The switches of a row, each by name, true only where it is exactly true. */
const switchesShown = (value: unknown): Record<TeamSwitch, boolean> | undefined => {
	const given = recordOf(value);
	return given === undefined ? undefined : (Object.fromEntries(TEAM_SWITCHES.map((name) => [name, given[name] === true])) as Record<TeamSwitch, boolean>);
};

/** Who made a team, as a device is sent it: one of the three kinds, each with its own fields alone. */
function madeByShown(value: unknown): Team["madeBy"] | undefined {
	const made = recordOf(value);
	if (made?.kind === "person") return { kind: "person" };
	if (made?.kind === "proposal" && isText(made.need) && isText(made.agentId) && isWhole(made.conversationId)) return { kind: "proposal", need: made.need, agentId: made.agentId, conversationId: made.conversationId };
	if (made?.kind === "joined" && isText(made.project)) return { kind: "joined", project: made.project };
	return undefined;
}

/**
 * A team's row as a device is sent it (15.4, 15.13): each field of `TeamRow` named and checked, never the row spread, so
 * a property the record holds that is not named here never reaches a device; undefined, so left out, for a team the
 * device does not see or a row that cannot be read.
 */
function teamRowForDevice(projectId: string, given: unknown, sees: (target: DeviceTarget) => boolean): Record<string, unknown> | undefined {
	const row = recordOf(given);
	if (row === undefined || !isText(row.id) || row.projectId !== projectId || !sees({ team: row.id })) return undefined;
	if (!isText(row.lead) || !isText(row.above) || !(row.conversation === null || isWhole(row.conversation)) || !Array.isArray(row.earlier) || !row.earlier.every(isWhole)) return undefined;
	if (!(row.above === projectId || sees({ team: row.above }))) return undefined;
	const list = row.list === "above" || row.list === "own" ? row.list : recordOf(row.list) !== undefined && isText(recordOf(row.list)!.owner) && isText(recordOf(row.list)!.name) ? { owner: recordOf(row.list)!.owner as string, name: recordOf(row.list)!.name as string } : undefined;
	// Every list the row names is looked up as any list is: its own kept by pi², or its repository's. A row whose list the
	// device may not see is left out whole.
	if (list === "own" && !sees({ list: `pi2:${row.id}` })) return undefined;
	if (typeof list === "object" && !sees({ list: `gh:${list.owner}/${list.name}` })) return undefined;
	const withoutAsking = switchesShown(row.withoutAsking);
	const effective = switchesShown(row.effective);
	const madeBy = madeByShown(row.madeBy);
	if (list === undefined || withoutAsking === undefined || effective === undefined || madeBy === undefined || !isTime(row.createdAt) || !isTime(row.updatedAt) || !isWhole(row.level)) return undefined;
	if (!(row.folderNow === null || isText(row.folderNow))) return undefined;
	// The list it uses now: a row whose list cannot be resolved or seen is left out whole.
	if (!isText(row.listNow) || !sees({ list: row.listNow })) return undefined;
	const startsFresh = recordOf(row.startsFresh);
	const paused = recordOf(row.paused);
	const shown: Record<string, unknown> = {
		id: row.id,
		projectId,
		lead: row.lead,
		above: row.above,
		conversation: row.conversation,
		earlier: [...row.earlier],
		...(isText(row.folder) ? { folder: row.folder } : {}),
		list,
		withoutAsking,
		...(typeof row.wakeAbove === "boolean" ? { wakeAbove: row.wakeAbove } : {}),
		...(row.lookOver === "person" || row.lookOver === "turn" ? { lookOver: row.lookOver } : {}),
		...(startsFresh?.every === "day" || startsFresh?.every === "week" ? { startsFresh: { every: startsFresh.every } } : {}),
		...(Array.isArray(row.watcherTools) && row.watcherTools.every(isText) ? { watcherTools: [...row.watcherTools] } : {}),
		...(paused !== undefined && isTime(paused.at) && ["person", "team", "all", "preview"].includes(paused.by as string) ? { paused: { at: paused.at, by: paused.by } } : {}),
		madeBy,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		level: row.level,
		listNow: row.listNow,
		folderNow: row.folderNow,
		effective,
	};
	// What later pieces work out of a row (15.4), each by its shape: a watcher's reasons are piece 11's words, naming a
	// server by its name only; a shared file only from a team the device sees; the look-over route, one of its two.
	const watcher = recordOf(row.watcher);
	shown.watcher = watcher === undefined ? null : { why: Array.isArray(watcher.why) ? watcher.why.filter(isText) : [] };
	if (Array.isArray(row.sharedWithYou)) {
		shown.sharedWithYou = row.sharedWithYou.flatMap((one) => {
			const shared = recordOf(one);
			return shared !== undefined && isText(shared.ownerTeam) && isText(shared.path) && insideFolder(shared.path) && sees({ team: shared.ownerTeam }) ? [{ ownerTeam: shared.ownerTeam, path: shared.path }] : [];
		});
	}
	if (row.lookOverActive === "person" || row.lookOverActive === "turn") shown.lookOverActive = row.lookOverActive;
	return shown;
}

/** A project's row as a device is sent it, field by field; undefined for one that cannot be read. */
function projectRowForDevice(projectId: string, given: unknown, sees: (target: DeviceTarget) => boolean): Record<string, unknown> | undefined {
	const row = recordOf(given);
	if (row === undefined || !Array.isArray(row.teams)) return undefined;
	const teams = row.teams.flatMap((one) => {
		try {
			const shown = teamRowForDevice(projectId, one, sees);
			return shown === undefined ? [] : [shown];
		} catch {
			return [];
		}
	});
	const seen = new Set(teams.map((one) => one.id as string));
	// Each member only where it names a team the device is sent.
	const members: Record<string, string> = {};
	for (const [agentId, team] of Object.entries(recordOf(row.members) ?? {})) if (isText(team) && seen.has(team)) members[agentId] = team;
	const shown: Record<string, unknown> = { depth: isWhole(row.depth) ? row.depth : DEFAULT_DEPTH, answerQuestions: row.answerQuestions === true, teams, members };
	const site = { projectId, now: Date.now() };
	for (const name of TEAMS_PARTS) {
		const forDevice = parts.get(name)?.forDevice;
		if (forDevice === undefined || row[name] === undefined) continue;
		try {
			const value = forDevice(row[name], sees, site);
			if (value !== undefined) shown[name] = value;
		} catch {
			// Unresolved is unseen: the part is left out.
		}
	}
	return shown;
}

/**
 * The `teams` event's content, or `teams.list`'s answer, as a paired device is sent it (15.4, 15.13): the one projection
 * for both, applied by remote.ts before the masks. Field by field, never a spread of what is stored: only projects the
 * device sees (not deleted), only teams it sees (not removed, nor under a removed one, with the preview on), members
 * only of those teams, the parts later pieces add only through their own projection, and nothing that cannot be read.
 * With the preview off, nothing of any team.
 */
export function teamsForDevice(content: unknown): { preview: boolean; projects: Record<string, unknown> } {
	const given = recordOf(content);
	// The preview as stored now, not the bit a payload carries: one made before the preview went off shows nothing of it.
	const preview = given?.preview === true && current.preview?.on === true;
	const projects: Record<string, unknown> = {};
	if (!preview) return { preview, projects };
	for (const [projectId, row] of Object.entries(recordOf(given!.projects) ?? {})) {
		if (!deviceSees({ team: projectId })) continue;
		try {
			const shown = projectRowForDevice(projectId, row, deviceSees);
			if (shown !== undefined) projects[projectId] = shown;
		} catch {
			// A row that cannot be read is left out.
		}
	}
	return { preview, projects };
}

/** `fields` without `key` where `keep` says no. */
function dropUnless(fields: Record<string, unknown>, key: string, keep: (value: unknown) => boolean): void {
	if (!Object.hasOwn(fields, key)) return;
	let kept = false;
	try {
		kept = keep(fields[key]);
	} catch {
		kept = false;
	}
	if (!kept) delete fields[key];
}

/**
 * `deviceSees` for a field only teams add: with the preview off as stored now, none survives, whatever it names, the top
 * team included (a flat project's own list keeps its lookup, `deviceSees`, for what a device asks of it).
 */
const seenWithTeams = (target: DeviceTarget): boolean => current.preview?.on === true && deviceSees(target);

// ---- What is shown of a team, one rule (piece 3, #1373): a team's ref in another event, and a device's request

/** By team id, its project: each team row of the `teams` event as last made, on the Mac and as a device was sent it. */
let shownOnMac = new Map<string, string>();
let shownToDevice = new Map<string, string>();
const shownListeners: (() => void)[] = [];

/** The team rows of a `teams` event's content, by id, with their project. */
function rowsOf(content: unknown): Map<string, string> {
	const rows = new Map<string, string>();
	for (const [projectId, row] of Object.entries(recordOf(recordOf(content)?.projects) ?? {})) {
		const teams = recordOf(row)?.teams;
		if (!Array.isArray(teams)) continue;
		for (const team of teams) {
			const id = recordOf(team)?.id;
			if (isText(id)) rows.set(id, projectId);
		}
	}
	return rows;
}

/** The event made now: what it shows of each team, on the Mac and to a device; told to who asked when it changes. */
function updateShown(next: TeamsEvent): void {
	const mac = rowsOf(next);
	let device: Map<string, string>;
	try {
		device = rowsOf(teamsForDevice(JSON.parse(JSON.stringify(next))));
	} catch {
		device = new Map();
	}
	const same = (a: Map<string, string>, b: Map<string, string>) => JSON.stringify([...a]) === JSON.stringify([...b]);
	const changed = !same(mac, shownOnMac) || !same(device, shownToDevice);
	shownOnMac = mac;
	shownToDevice = device;
	if (changed) for (const listener of shownListeners) listener();
}

/** Be told each time what the `teams` event shows of the teams changes (piece 3: a lead's conversations read again). */
export function wireTeamsShown(listener: () => void): void {
	if (shownListeners.includes(listener)) throw wiredAlready("This listener of the teams shown");
	shownListeners.push(listener);
}

/**
 * Whether team `teamId`, named as of project `projectId`, is shown now: a team under the top only where the `teams` event
 * as last made holds its row, of that same project (on the Mac's event, or as a device was sent it); the top team (the
 * project's own id) where teams are shown at all and the project is seen. A team whose row is left out, an event that
 * fell back to the preview off, another project's team, or anything that is not text is not shown: the one rule for a
 * team's ref in `library` and a conversation's state, and for a device's request naming a team and its log line.
 */
export function teamShown(teamId: unknown, projectId: unknown, to: "mac" | "device"): boolean {
	if (!isText(teamId) || !isText(projectId) || current.preview?.on !== true) return false;
	if (teamId === projectId) return deviceSees({ team: projectId });
	return (to === "mac" ? shownOnMac : shownToDevice).get(teamId) === projectId;
}

/**
 * A `lead: { teamId, current }` (library rows, a conversation's state) a device is shown, of the conversation's own project
 * `projectId`, rebuilt with those two alone.
 */
function leadForDevice(fields: Record<string, unknown>, projectId: unknown): void {
	dropUnless(fields, "lead", (value) => {
		const lead = recordOf(value);
		return lead !== undefined && isText(lead.teamId) && typeof lead.current === "boolean" && teamShown(lead.teamId, projectId, "device");
	});
	const lead = recordOf(fields.lead);
	if (lead !== undefined) fields.lead = { teamId: lead.teamId, current: lead.current };
}

/** A need's `askedIn: { team, line, watcher }` (piece 13) a device sees, rebuilt with those three alone. */
function askedInForDevice(item: unknown): void {
	const fields = recordOf(item);
	if (fields === undefined) return;
	dropUnless(fields, "askedIn", (value) => {
		const asked = recordOf(value);
		return asked !== undefined && isText(asked.team) && isText(asked.line) && typeof asked.watcher === "boolean" && seenWithTeams({ team: asked.team });
	});
	const asked = recordOf(fields.askedIn);
	if (asked !== undefined) fields.askedIn = { team: asked.team, line: asked.line, watcher: asked.watcher };
}

/** How `work`'s or `github`'s `lists` reach a device: given by piece 6 or 7, from the entries it keeps, through `sees`. */
export type ListsForDevice = (lists: Record<string, unknown>, sees: (target: DeviceTarget) => boolean) => Record<string, unknown> | undefined;
const listsProjections = new Map<"work" | "github", ListsForDevice>();

/**
 * Piece 6's projection of `work`'s `lists` for a device, or piece 7's of `github`'s, each built from its own entries'
 * fields. Until one is wired, a device is sent no `lists` of that event. One a piece: a second throws.
 */
export function wireListsForDevice(event: "work" | "github", project: ListsForDevice): void {
	if (listsProjections.has(event)) throw wiredAlready(`The device's projection of ${event}'s lists`);
	listsProjections.set(event, project);
}

/** `lists` by list id (`work`'s and `github`'s, pieces 6 and 7): through the event's piece's projection, else left out. */
function listsForDevice(event: "work" | "github", fields: Record<string, unknown>): void {
	if (!Object.hasOwn(fields, "lists")) return;
	const project = listsProjections.get(event);
	const lists = recordOf(fields.lists);
	let shown: Record<string, unknown> | undefined;
	try {
		shown = project === undefined || lists === undefined || current.preview?.on !== true ? undefined : project(lists, deviceSees);
	} catch {
		shown = undefined;
	}
	if (recordOf(shown) === undefined) delete fields.lists;
	else fields.lists = shown;
}

/** A path relative to its owner's folder and inside it: no root, home, "..", ".", empty part, backslash or NUL. */
const insideFolder = (path: string): boolean =>
	path !== "" && path.length <= 4_096 && !path.startsWith("/") && !path.startsWith("~") && !/[\0\\]/.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/**
 * The teams fields of the events and answers a device is sent besides `teams` (15.4, 15.13), changed in place before the
 * masks: `library`'s rows' and a conversation's state's `lead` and `team`, `needs`' items' `askedIn` (and `needs.list`'s
 * answer's, `{ items }`), each left out where it names what the device does not see or what cannot be resolved, and all
 * of them with the preview off; and `work`'s and `github`'s `lists`, left out until pieces 6 and 7 give their projections
 * (`wireListsForDevice`). Each is absent for a project with no team, so nothing else changes.
 */
export function teamsFieldsForDevice(message: Record<string, unknown>): void {
	switch (message.event) {
		case "library":
			for (const key of ["conversations", "archived"]) {
				const rows = message[key];
				if (!Array.isArray(rows)) continue;
				for (const row of rows) {
					const fields = recordOf(row);
					if (fields === undefined) continue;
					// Each ref checked against the row it is sent on: a team shown to the device, of the row's own project.
					leadForDevice(fields, fields.projectId);
					dropUnless(fields, "team", (team) => teamShown(team, fields.projectId, "device"));
				}
			}
			return;
		case "conversation": {
			const state = recordOf(message.state);
			if (state === undefined) return;
			// The conversation's own project, as its state says it (`project.id`).
			const projectId = recordOf(state.project)?.id;
			leadForDevice(state, projectId);
			dropUnless(state, "team", (team) => teamShown(team, projectId, "device"));
			return;
		}
		case "work":
		case "github":
			listsForDevice(message.event, message);
			return;
		default:
			// `needs`, and `needs.list`'s answer, which has no event: their items.
			if ((message.event === "needs" || message.event === undefined) && Array.isArray(message.items)) {
				message.items = message.items.filter((item) => {
					if (!deviceSeesNeedItem(item)) return false;
					askedInForDevice(item);
					return true;
				});
			}
	}
}

/**
 * Whether a paired device is sent `needs` item `item` at all, as the projection above keeps it, reading it and changing
 * nothing (15.13): a limit card holding a start on a team's own list (`pi2:t-…`) only where that list is one the device
 * may see in the card's project; every other item. What cannot be resolved is not seen. The pushes ask it of the Mac's
 * own items (pushes.ts), so it never changes what it is given.
 */
export function deviceSeesNeedItem(item: unknown): boolean {
	const row = recordOf(item);
	const list = row?.kind === "limit" ? recordOf(row.start)?.list : undefined;
	return !(typeof list === "string" && list.startsWith("pi2:t-") && deviceListRefused("work.list", { projectId: row?.projectId, list }));
}

// ---- Seams later pieces fill (15.14; piece 2b)

/** Whether a team is a watcher (15.9): piece 11's working out, given `tx` in that commit. */
export type WatcherCheck = (teamId: string, tx?: Tx) => boolean | Promise<boolean>;
let watcherCheck: WatcherCheck | undefined;

/** Piece 11's working out of who is a watcher, behind `isWatcher`. */
export function wireWatcher(check: WatcherCheck): void {
	if (watcherCheck !== undefined) throw wiredAlready("Who is a watcher");
	watcherCheck = check;
}

/**
 * Whether team `teamId` (a project's id for the top team) is a watcher now (15.9), from the documents as committed, or
 * in commit `tx`: false until piece 11 wires its working out in, so pieces 6 and 9 ask it already.
 */
export async function isWatcher(teamId: string, tx?: Tx): Promise<boolean> {
	return watcherCheck === undefined ? false : (await watcherCheck(teamId, tx)) === true;
}

export type FreshMove = (tx: Tx, teamId: string, conversation: number) => Promise<void>;
let freshMove: FreshMove | undefined;

/** Piece 11's mark of a conversation that a find Start fresh moved reaches (15.9), behind `freshMoved`. */
export function wireFreshMoved(move: FreshMove): void {
	if (freshMove !== undefined) throw wiredAlready("What Start fresh moves");
	freshMove = move;
}

/**
 * Start fresh for team `teamId` made `conversation` its current one, in commit `tx` (piece 3 calls it there): what moved
 * into it is marked by piece 11. Nothing until piece 11 wires it.
 */
export async function freshMoved(tx: Tx, teamId: string, conversation: number): Promise<void> {
	await freshMove?.(tx, teamId, conversation);
}

/** A reference to a work item (15.6): the list it is on, by its id, and its number there. */
export type WorkRef = { list: string; number: number };

/** Each list of a project, by its id, with its name as answers show it (15.6). */
function namedLists(view: View, projectId: string): { id: string; name: string }[] {
	project(view, projectId);
	const ids = [listOf(view, projectId)];
	if (on(view, projectId)) {
		for (const team of allUnder(view, projectId)) {
			if (team.list === "above") continue;
			const list = listOf(view, team.id);
			if (!ids.includes(list)) ids.push(list);
		}
	}
	return ids.map((id) => ({ id, name: listName(view, id) ?? id }));
}

/** A list's name as answers show it (15.6): the project's name, a lead's, or a repository's `owner/name`. */
function listName(view: View, list: string): string | undefined {
	if (list.startsWith("gh:")) return list.slice(3);
	const owner = ownerOf(view, list);
	if (owner === undefined) return undefined;
	if (Object.hasOwn(view.projects, owner)) return view.projects[owner]!.name;
	return nameOf(view, owner);
}

/** The documents as committed, with the agents, for the references' names. */
const committedView = (): View => ({ teams: current, projects: allProjects(), agents: wired?.engine.agents() ?? {}, conversations: {} });

/**
 * A reference as a model or the person wrote it, in project `projectId`, read by `caller` (its team: a team's id, or the
 * project's): "#12" for an item of the caller's list, or a list named as answers show it ("API #45", "acme/shop-api #45",
 * "Shop #12") or by its id ("pi2:t-… #45"), among the project's lists (`listsOf`), from the documents as committed.
 * Refused: "Unknown list: <list>", a list two of the project's share the name of, and anything but a name and a number.
 */
export function parseRef(projectId: string, caller: string, text: string): WorkRef {
	const view = committedView();
	const found = /^\s*(?:(.*?\S)\s*)?#(\d{1,15})\s*$/u.exec(typeof text === "string" ? text : "");
	const number = found === null ? Number.NaN : Number(found[2]);
	if (found === null || !Number.isSafeInteger(number) || number < 1) throw new Error(`A work item is named by its list and its number, as "#12" or "API #12": ${String(text).slice(0, 60)}`);
	const { projectId: callerProject } = resolve(view, caller);
	// A caller under the top only of an active team: the preview on, nothing above it removed (`teamSeen`).
	if (callerProject !== projectId || (caller !== projectId && !teamSeen(view, caller))) throw new Error(unknownTeam(caller));
	if (found[1] === undefined) return { list: listOf(view, caller), number };
	const asked = found[1];
	const lists = namedLists(view, projectId);
	const byId = lists.find((list) => list.id === asked);
	if (byId !== undefined) return { list: byId.id, number };
	const named = lists.filter((list) => list.name.toLowerCase() === asked.toLowerCase());
	if (named.length === 1) return { list: named[0]!.id, number };
	if (named.length > 1) throw new Error(`"${asked.slice(0, 60)}" names more than one list of this project: name it by its id.`);
	throw new Error(`Unknown list: ${asked.slice(0, 200)}`);
}

/**
 * A reference as answers show it (15.6): "API #45", "acme/shop-api #45", "Shop #12"; "#12" in a project with one list,
 * as today; a list that cannot be resolved by its id. From the documents as committed.
 */
export function refLine(ref: WorkRef): string {
	const view = committedView();
	try {
		const owner = ownerOf(view, ref.list);
		const projectId = owner === undefined ? undefined : resolve(view, owner).projectId;
		if (projectId === undefined) return `${ref.list} #${ref.number}`;
		if (namedLists(view, projectId).length === 1) return `#${ref.number}`;
		return `${listName(view, ref.list) ?? ref.list} #${ref.number}`;
	} catch {
		return `${ref.list} #${ref.number}`;
	}
}

/** What a work item is, for a reference to it: its title and its state. */
export type ItemFound = { title: string; state: import("./work.ts").WorkState };
export type ItemResolver = (tx: Tx, ref: WorkRef) => Promise<ItemFound | undefined>;
let itemResolver: ItemResolver | undefined;

/** Piece 6's resolver of an item of any list, in place of this file's, which knows the project's own list alone. */
export function wireItemResolver(resolver: ItemResolver): void {
	if (itemResolver !== undefined) throw wiredAlready("The item resolver");
	itemResolver = resolver;
}

/**
 * The item `ref` names, read in commit `tx`, or undefined for none: until piece 6 fills it (`wireItemResolver`), an item
 * of a project's own list as today (work.ts's backend, as `readWork` reads it), and none of any other list. So piece 9,
 * beside 6, refuses a reference to no item through it.
 */
export async function resolveItem(tx: Tx, ref: WorkRef): Promise<ItemFound | undefined> {
	if (itemResolver !== undefined) return itemResolver(tx, ref);
	try {
		const view = await viewOf(tx);
		const owner = ownerOf(view, ref.list);
		if (owner === undefined || !Object.hasOwn(view.projects, owner) || !Number.isSafeInteger(ref.number)) return undefined;
		const project = view.projects[owner]!;
		if (project.deletedAt !== undefined || listOf(view, owner) !== ref.list) return undefined;
		// Imported here, not at the top: work.ts reaches, through what it imports, the features that import this file.
		const { Work, githubWorkBackend } = await import("./work.ts");
		if (project.repository === null) {
			// Read in the commit only where pi2.work exists, so that no commit makes it for a read.
			if (wired === undefined || (await wired.engine.harness().snapshot(Work, wired.engine.context())) === undefined) return undefined;
			const item = (await tx.doc(Work)).projects[owner]?.items[String(ref.number)];
			return item === undefined ? undefined : { title: item.title, state: item.state };
		}
		const item = await githubWorkBackend(project)?.show(project, ref.number);
		return item === undefined ? undefined : { title: item.title, state: item.state };
	} catch {
		return undefined;
	}
}

/**
 * What conversation `id` is or was in a tree of teams (15.12's preview-off fence, 15.9, 15.14), from the records as
 * stored, whatever the preview, removed teams included: whether the preview is on; whether it is or was a team's current
 * or earlier lead conversation (`lead`; never the orchestrator's, which flat projects keep); whether it is a look-over
 * conversation (`lookOver`, piece 20's marker, `wireRetainedLookOver`); whether a team's `outsideTextIn` holds it
 * (`marked`). Never the reads that see no team with the preview off (`teamOf`, `teamOfConversation`, `listsOf`). A
 * record that cannot be read is passed over, field by field, and nothing here throws.
 */
export type RetainedConversation = { preview: boolean; lead: boolean; lookOver: boolean; marked: boolean };
/** Piece 20's stored look-over marker, from the documents `read` holds as committed or in commit `tx`. */
export type RetainedLookOver = (conversationId: number, from: { tx: Tx } | { read: DocumentReader }) => boolean | Promise<boolean>;
let retainedLookOver: RetainedLookOver | undefined;

/** Piece 20's check of a look-over conversation, behind `retainedTeamConversation` and its `In`. */
export function wireRetainedLookOver(check: RetainedLookOver): void {
	if (retainedLookOver !== undefined) throw wiredAlready("The look-over marker");
	retainedLookOver = check;
}

function retainedOf(doc: unknown, id: number): Omit<RetainedConversation, "lookOver"> {
	const found = { preview: false, lead: false, marked: false };
	try {
		const stored = recordOf(doc);
		found.preview = recordOf(stored?.preview)?.on === true;
		for (const project of Object.values(recordOf(stored?.projects) ?? {})) {
			for (const team of Object.values(recordOf(recordOf(project)?.teams) ?? {})) {
				const one = recordOf(team);
				if (one === undefined) continue;
				if (one.conversation === id || (Array.isArray(one.earlier) && one.earlier.includes(id))) found.lead = true;
				if (Array.isArray(one.outsideTextIn) && one.outsideTextIn.includes(id)) found.marked = true;
			}
		}
	} catch {
		// What could be read is kept.
	}
	return found;
}

const lookOverOf = async (id: number, from: { tx: Tx } | { read: DocumentReader }): Promise<boolean> => {
	try {
		return (await retainedLookOver?.(id, from)) === true;
	} catch {
		return false;
	}
};

/** `RetainedConversation` of conversation `id`, from the documents `read` holds as committed. */
export async function retainedTeamConversation(id: number, read: DocumentReader): Promise<RetainedConversation> {
	let doc: unknown;
	try {
		doc = await read.snapshot(Teams, wired?.engine.context() ?? BACKGROUND_CONTEXT);
	} catch {
		doc = undefined;
	}
	return { ...retainedOf(doc, id), lookOver: await lookOverOf(id, { read }) };
}

/** `RetainedConversation` of conversation `id` in commit `tx`, after its last reads; it makes no `pi2.teams` there. */
export async function retainedTeamConversationIn(tx: Tx, id: number): Promise<RetainedConversation> {
	return { ...retainedOf(await storedIn(tx), id), lookOver: await lookOverOf(id, { tx }) };
}

/** The teams document in commit `tx` as plain data, without making it: undefined where it is not there (`foundIn`). */
async function storedIn(tx: Tx): Promise<TeamsDoc | undefined> {
	return (stored || await foundIn(tx)) ? (JSON.parse(JSON.stringify(await tx.doc(Teams))) as TeamsDoc) : undefined;
}

/**
 * The team not removed agent `agentId` leads in `doc`, read with care: a record that cannot be read leads nothing, and
 * nothing here throws, so that a damaged tree never breaks an ordinary decision.
 */
function ledIn(doc: TeamsDoc | undefined, agentId: string): Team | undefined {
	for (const project of Object.values(recordOf(recordOf(doc)?.projects) ?? {})) {
		for (const team of Object.values(recordOf(recordOf(project)?.teams) ?? {})) {
			const one = recordOf(team);
			if (one !== undefined && one.lead === agentId && one.removedAt === undefined) return one as unknown as Team;
		}
	}
	return undefined;
}

/**
 * What a mutator of an agent's standing (its delete, its becoming the orchestrator) answers when the teams stored for its
 * project cannot be read, so whether it leads or belongs to a team cannot be told: it refuses, and nothing changes.
 */
export const STANDING_UNREADABLE = "The teams stored for this project cannot be read, so pi² cannot tell where this agent stands in them. Nothing was changed.";

/**
 * Whether agent `agentId`'s standing in project `projectId` cannot be read from `doc` (15.3): with no `pi2.teams`, or no
 * entry for the project, there is none to read (a flat project, as today); a document whose root is not a record, or an
 * entry whose teams, any team record (its id not its key, a lead that is not text, a removal that is not a time), its
 * members (or no members map beside team rows), or the agent's own link to a team that is not there, cannot be read. A
 * template (no project) has none.
 */
function standingUnreadable(doc: TeamsDoc | undefined, projectId: string | undefined, agentId: string): boolean {
	if (doc === undefined || projectId === undefined) return false;
	// A document whose root is not a record says nothing that can be read.
	const root = recordOf(doc);
	if (root === undefined) return true;
	const projects = recordOf(root.projects);
	if (projects === undefined) return true;
	if (!Object.hasOwn(projects, projectId)) return false;
	const entry = recordOf(projects[projectId]);
	const teams = recordOf(entry?.teams);
	if (entry === undefined || teams === undefined) return true;
	for (const [key, team] of Object.entries(teams)) {
		const record = recordOf(team);
		if (record === undefined || record.id !== key || !isText(record.lead) || !(record.removedAt === undefined || isTime(record.removedAt))) return true;
	}
	// No members map is no standing to read only where there is no team: with team rows, membership cannot be told.
	if (entry.members === undefined) return Object.keys(teams).length > 0;
	const members = recordOf(entry.members);
	if (members === undefined) return true;
	if (!Object.hasOwn(members, agentId)) return false;
	const link = members[agentId];
	return !isText(link) || !Object.hasOwn(teams, link);
}

/** `standingUnreadable` for agent `agentId` of the project it is in, in commit `tx`. */
async function standingUnreadableIn(tx: Tx, doc: TeamsDoc | undefined, agentId: string): Promise<boolean> {
	if (doc === undefined) return false;
	const { agents } = await tx.doc(Agents);
	return standingUnreadable(doc, Object.hasOwn(agents, agentId) ? agents[agentId]!.projectId : undefined, agentId);
}

/** An agent's name in commit `tx`, or its id. */
async function agentNameIn(tx: Tx, agentId: string): Promise<string> {
	const { agents } = await tx.doc(Agents);
	return Object.hasOwn(agents, agentId) ? agents[agentId]!.name : agentId;
}

/**
 * The words of 15.3 for an agent that leads a team not removed, in commit `tx`, whatever the preview (a lead's standing
 * is kept at every mutator), or undefined: "Web leads a team: remove its team first." Where the teams stored for the
 * agent's project cannot be read, it cannot be told, and the answer is STANDING_UNREADABLE; with no record, none.
 */
export async function leadRefusal(tx: Tx, agentId: string): Promise<string | undefined> {
	const doc = await storedIn(tx);
	if (await standingUnreadableIn(tx, doc, agentId)) return STANDING_UNREADABLE;
	if (ledIn(doc, agentId) === undefined) return undefined;
	return `${await agentNameIn(tx, agentId)} leads a team: remove its team first.`;
}

/** A check of an agent that would become a project's orchestrator, the top team's lead (piece 11's source check). */
export type TopCheck = (tx: Tx, projectId: string, agentId: string) => Promise<string | undefined>;
const topChecks: TopCheck[] = [];

/** Add a check `topRefusalIn` runs, in the commit that changes a project's roles, after its own (15.3). */
export function wireTopCheck(check: TopCheck): void {
	if (topChecks.includes(check)) throw wiredAlready("This check of a prospective top lead");
	topChecks.push(check);
}

/**
 * Why agent `agentId` may not become project `projectId`'s orchestrator, in the commit `orchestrator.ts`'s `startFresh`
 * makes when it changes the roles (15.3), or undefined: it leads a team not removed ("Web leads a team: it cannot also
 * be the orchestrator."), or is a member of a team under the top that is not removed ("Forge works under Web: move it
 * to the Orchestrator's team first."), each whatever the preview, as stored; then every check wired in. Where the teams
 * stored for the project cannot be read, STANDING_UNREADABLE; with no record, no refusal of teams'.
 */
export async function topRefusalIn(tx: Tx, projectId: string, agentId: string): Promise<string | undefined> {
	const doc = await storedIn(tx);
	if (standingUnreadable(doc, projectId, agentId)) return STANDING_UNREADABLE;
	if (ledIn(doc, agentId) !== undefined) return `${await agentNameIn(tx, agentId)} leads a team: it cannot also be the orchestrator.`;
	const entry = recordOf(recordOf(doc?.projects)?.[projectId]);
	const member = recordOf(entry?.members)?.[agentId];
	const team = isText(member) ? recordOf(recordOf(entry?.teams)?.[member]) : undefined;
	if (team !== undefined && team.removedAt === undefined) {
		const project = ((await tx.doc(Projects)) as ProjectsDoc).projects[projectId];
		const lead = isText(team.lead) ? await agentNameIn(tx, team.lead) : String(member);
		const orchestrator = project === undefined ? "the orchestrator" : await agentNameIn(tx, project.orchestratorId);
		return `${await agentNameIn(tx, agentId)} works under ${lead}: move it to the ${orchestrator}'s team first.`;
	}
	for (const check of topChecks) {
		const refused = await check(tx, projectId, agentId);
		if (refused !== undefined) return refused;
	}
	return undefined;
}

/**
 * Whether team `teamId` of project `projectId` is active in commit `tx`, for a gate that lets something happen: the
 * preview on, the project there and not deleted, and the team and every team above it there and not removed (note 3 of
 * 2a's read). Never throws: a tree that cannot be read is not active.
 */
export async function activeIn(tx: Tx, projectId: string, teamId: string): Promise<boolean> {
	try {
		const view = await viewOf(tx);
		if (!on(view, projectId) || teamId === projectId) return false;
		return teamSeen(view, teamId) && resolve(view, teamId).projectId === projectId;
	} catch {
		return false;
	}
}

/**
 * The feature's check in `agents.delete`'s commit (15.3): an agent that leads a team not removed is refused; any other
 * agent with a member's entry leaves its team in the same commit, whatever the preview, so no entry names an agent gone.
 */
async function agentDeletingIn(tx: Tx, agentId: string): Promise<string | undefined> {
	const refused = await leadRefusal(tx, agentId);
	if (refused !== undefined) return refused;
	const doc = await storedIn(tx);
	for (const [projectId, project] of Object.entries(recordOf(doc?.projects) ?? {})) {
		const members = recordOf(recordOf(project)?.members);
		if (members === undefined || !Object.hasOwn(members, agentId)) continue;
		const into = (await writable(tx)).projects[projectId];
		if (into !== undefined) delete into.members[agentId];
	}
	return undefined;
}

/**
 * The feature's check in `agents.duplicate`'s commit (15.3): a copy of an agent of an active team (`activeIn`) is put in
 * the same team in the same commit, refused where that team is a watcher (15.9). Where teams are not on, the copy is of
 * the top team, as today, and nothing is written.
 */
async function agentDuplicatingIn(tx: Tx, sourceId: string, copyId: string): Promise<string | undefined> {
	const doc = await storedIn(tx);
	if (doc === undefined) return undefined;
	const { agents } = await tx.doc(Agents);
	const projectId = Object.hasOwn(agents, sourceId) ? agents[sourceId]!.projectId : undefined;
	if (projectId === undefined) return undefined;
	const member = recordOf(recordOf(recordOf(doc.projects)?.[projectId])?.members)?.[sourceId];
	if (!isText(member) || !(await activeIn(tx, projectId, member))) return undefined;
	if (await isWatcher(member, tx)) return `${await agentNameIn(tx, (doc.projects[projectId]!.teams[member] as Team).lead)} is a watcher: it can have no agents or leads under it.`;
	await putMember(tx, projectId, copyId, member);
	return undefined;
}

/**
 * Whether teams are on for project `projectId` in the documents `read` holds as committed (a request's `conversationAgent`,
 * main.ts): read with care, so that a tree that cannot be read is no team.
 */
export async function teamsOnFrom(read: DocumentReader, context: Context, projectId: string): Promise<boolean> {
	try {
		const doc = await read.snapshot(Teams, context);
		if (doc === undefined) return false;
		const projects = (await read.snapshot(Projects, context))?.projects ?? {};
		const project = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
		return project !== undefined && project.deletedAt === undefined && on({ teams: doc as TeamsDoc, projects, agents: {}, conversations: {} }, projectId);
	} catch {
		return false;
	}
}

/**
 * Team `teamId`'s record as stored, a plain copy, removed or not (piece 3, #1373), outside a commit: from the documents
 * as committed, or as `read` holds them. In a commit, `storedTeamIn` is the one read. Kept under its own key, of its own
 * project; undefined for no such team or a record that cannot be read. Never throws, and never makes `pi2.teams`. A
 * stored read, whatever the preview: knowing a record is no permission to act (`activeIn` is the gate).
 */
export async function teamRecord(teamId: string, read?: DocumentReader): Promise<Team | undefined> {
	try {
		if (read === undefined) return recordIn(current, teamId);
		return recordIn(await read.snapshot(Teams, wired?.engine.context() ?? BACKGROUND_CONTEXT), teamId);
	} catch {
		return undefined;
	}
}

/** A team's record as committed, at once, for a line of the devices' log alone (`summarize`), which cannot wait. */
export function teamForLogLine(teamId: string): Team | undefined {
	return recordIn(current, teamId);
}

/** Team `teamId`'s record in `doc`, a plain copy, read with care: undefined where it is not there or cannot be read. */
function recordIn(doc: unknown, teamId: string): Team | undefined {
	try {
		for (const [projectId, project] of Object.entries(recordOf(recordOf(doc)?.projects) ?? {})) {
			const teams = recordOf(recordOf(project)?.teams);
			const record = teams !== undefined && Object.hasOwn(teams, teamId) ? recordOf(teams[teamId]) : undefined;
			if (record !== undefined && record.id === teamId && record.projectId === projectId) return JSON.parse(JSON.stringify(record)) as Team;
		}
	} catch {
		// Unreadable is none.
	}
	return undefined;
}

// ---- A conversation's team, pinned as it is made (15.11, 15.14; #1485)

/**
 * Where a conversation is made (15.14): exactly `{ teamId }`, its creating path's checked placement (the project's id for
 * the top team), or `{ parentId }`, the conversation a sub-chat is made under.
 */
export type Placement = { teamId: string } | { parentId: number };

/**
 * The team pinned for conversation `id` in project `projectId`'s entry `entry` of the teams stored, read with care: a team
 * id of that project, kept under its own key (removed or not: lineage outlives a team), else undefined. A map that is not
 * one, or a value naming no team of the project, is no pin, and nothing here throws.
 */
function pinIn(projectId: string, entry: unknown, id: number): string | undefined {
	const project = recordOf(entry);
	const pins = recordOf(project?.conversationTeams);
	const key = String(id);
	const pinned = pins !== undefined && Object.hasOwn(pins, key) ? pins[key] : undefined;
	const teams = recordOf(project?.teams);
	if (!isText(pinned) || teams === undefined || !Object.hasOwn(teams, pinned)) return undefined;
	const team = recordOf(teams[pinned]);
	return team?.id === pinned && team.projectId === projectId ? pinned : undefined;
}

/** Project `projectId`'s entry of `doc`, read with care: undefined where there is none or it cannot be read. */
function entryOf(doc: unknown, projectId: string): Record<string, unknown> | undefined {
	const projects = recordOf(recordOf(doc)?.projects);
	return projects !== undefined && Object.hasOwn(projects, projectId) ? recordOf(projects[projectId]) : undefined;
}

/**
 * Pin conversation `conversationId` of project `projectId` to its team, in `tx`, the commit that makes it, once its
 * placement is resolved and before it is published (15.11, 15.14). With `{ teamId }`, that team, where it is a team under
 * the top active in this commit (the preview on, it and every team above it there and not removed); with `{ parentId }`, a
 * sub-chat's, the pin its parent has, as stored, never worked out again. Written once: a conversation that has a pin keeps
 * it. No pin for a top or flat placement (the project's id: the top team, or teams not on), a team not active, a parent
 * with none, or an entry that cannot be read (a damaged map is left as it is), so nothing stored ever refuses a create.
 * Where nothing of teams was ever stored, it reads nothing. A pin is lineage alone: it gives no standing, no wake and no
 * authority, and nothing here sends it to an app (piece 3 projects it). A placement of any other shape throws: it is the
 * caller's mistake.
 */
export async function pinTeamIn(tx: Tx, projectId: string, conversationId: number, placement: Placement): Promise<void> {
	const given = recordOf(placement);
	const keys = given === undefined ? [] : Object.keys(given);
	const teamId = keys.length === 1 && isText(given!.teamId) ? given!.teamId : undefined;
	const parentId = keys.length === 1 && isWhole(given!.parentId) ? given!.parentId : undefined;
	if ((teamId === undefined && parentId === undefined) || !isWhole(conversationId)) throw new Error("A conversation's team is pinned from exactly { teamId } or { parentId }.");
	if (!stored || teamId === projectId) return;
	const team = teamId !== undefined ? ((await activeIn(tx, projectId, teamId)) ? teamId : undefined) : pinIn(projectId, entryOf(await tx.doc(Teams), projectId), parentId!);
	if (team === undefined) return;
	const entry = entryOf(await writable(tx), projectId);
	if (entry === undefined) return;
	const key = String(conversationId);
	// Set through the document as the commit holds it, so that the change is the commit's (a value assigned and then changed
	// would not be).
	if (entry.conversationTeams === undefined) entry.conversationTeams = { [key]: team };
	else {
		const pins = recordOf(entry.conversationTeams);
		if (pins !== undefined && !Object.hasOwn(pins, key)) pins[key] = team;
	}
}

/**
 * The team conversation `conversationId` of project `projectId` was pinned to as it was made (15.11), from the documents
 * `read` holds as committed: a team id of that project, removed or not, or undefined for none, a top or flat one, or what
 * cannot be read. It says where the conversation was made, never what it may do now.
 */
export async function pinnedTeamOf(projectId: string, conversationId: number, read: DocumentReader): Promise<string | undefined> {
	try {
		return pinIn(projectId, entryOf(await read.snapshot(Teams, wired?.engine.context() ?? BACKGROUND_CONTEXT), projectId), conversationId);
	} catch {
		return undefined;
	}
}

// ---- The feature

export const teams: Feature = (host, engine) => {
	let observation: CommitObservation | undefined, ended = false;
	const end = () => { ended = true; observation = undefined; };
	const stop = () => {
		const attached = observation;
		end();
		attached?.detach();
	};
	wired?.stop();
	wired = { host, engine, stop };
	let event: TeamsEvent = previewOff();
	/** The last event broadcast, so that a change that changes nothing in it sends none. */
	let sent = JSON.stringify(event);
	let reads = 0, needsTeams = false, forceSend = false;
	let latest = Promise.resolve();

	/** Read projects from the store: a commit observed here may have changed them before the caches. */
	const readProjects = () => engine.harness().snapshot(Projects, engine.context());
	const build = async (found: Readonly<ProjectsDoc> | undefined): Promise<{ event: TeamsEvent; unreadable?: string }> => {
		const projects = found?.projects ?? {};
		const teams = current;
		const why = teams.preview?.on === true ? unreadable(teams, projects) : undefined;
		if (why !== undefined) return { event: previewOff(), unreadable: why };
		return { event: await teamsEventOf({ teams, projects: JSON.parse(JSON.stringify(projects)) as Record<string, Project>, agents: {}, conversations: {} }) };
	};
	let logged: string | undefined;
	const logUnreadable = (why: string | undefined) => {
		if (why !== undefined && why !== logged) engine.log(`the teams stored on this Mac cannot be read, so they are shown as if the teams preview were off: ${why}`);
		logged = why;
	};
	const readTeams = async (connection?: object) => {
		const forThis = readFor === undefined ? undefined : await readFor(connection);
		if (forThis !== undefined) return forThis;
		const read = reads;
		const built = await build(await readProjects());
		if (!ended && read === reads) logUnreadable(built.unreadable);
		if (built.unreadable !== undefined) throw new Error(PREVIEW_UNREADABLE);
		return built.event;
	};
	const logReload = (error: unknown) => {
		if (!ended) engine.log("could not read the teams again:", error instanceof Error ? error.message : error);
	};
	const refresh = (reloadTeams: boolean, force = false) => {
		if (ended) return Promise.resolve();
		// Invalidate a read in flight at publication, but do not enter the Session until after advance returns.
		// Even a projects-only refresh must pick up a Teams read it supersedes before that read updates the cache.
		needsTeams ||= reloadTeams;
		forceSend ||= force;
		const read = ++reads;
		const fresh = () => !ended && read === reads;
		return latest = Promise.resolve().then(async () => {
			if (!fresh()) return;
			if (needsTeams) {
				try {
					const found = await engine.harness().snapshot(Teams, engine.context());
					if (!fresh()) return;
					current = found === undefined ? emptyTeams() : (JSON.parse(JSON.stringify(found)) as TeamsDoc);
					if (found !== undefined) stored = true;
					needsTeams = false;
				} catch (error) {
					if (fresh()) throw error;
					return;
				}
			}
			try {
				const projects = await readProjects();
				if (!fresh()) return;
				const { event: next, unreadable } = await build(projects);
				if (!fresh()) return;
				logUnreadable(unreadable);
				event = next;
				updateShown(next);
				if (!fresh()) return;
				const line = JSON.stringify(next);
				const changed = line !== sent || (next.preview && forceSend);
				forceSend = false;
				if (!changed) return;
				sent = line;
				engine.broadcast(next);
			} catch (error) {
				if (fresh()) engine.log("could not send the teams event:", error instanceof Error ? error.message : error);
			}
		});
	};
	announce = (force) => refresh(false, force).catch(logReload);
	/** Startup and a preview write wait for the event, even if a commit supersedes their read. */
	const reload = async () => {
		for (let read = refresh(true); ; read = latest) {
			await read;
			if (ended || read === latest) return;
		}
	};

	return {
		start: async () => {
			if (ended) return;
			// Attach before the first snapshot. A team's switches, folder and list follow the project's (15.6, 15.7).
			observation ??= engine.harness().observeCommits({
				advance: ({ changes }) => {
					const kinds = new Set(changes.flatMap((one) => (one.type === "document" || one.type === "document.copy" ? [one.record.kind] : [])));
					const teamsChanged = kinds.has(Teams.definition.kind);
					if (teamsChanged || kinds.has(Projects.definition.kind)) void refresh(teamsChanged).catch(logReload);
				},
				end,
			});
			await reload();
		},
		stopping: async () => stop(),
		greeting: () => [event],
		// Its own checks in an agent's commits (15.3), through the hooks of features.ts.
		agentDeletingIn,
		agentDuplicatingIn,
		handlers: {
			/** `{}`: exactly the `teams` event's content, for a script that does not read events. */
			"teams.list": async (params, connection) => {
				// Parameters given as null are none at both doors (mayanswer.ts, remote.ts), for every request, by their convention.
				if (Object.keys(params).length > 0) throw new Error(TEAMS_LIST_TAKES_NOTHING);
				const { event: _, ...content } = await readTeams(connection);
				return content;
			},
			"teams.report": async (params, connection) => {
				if (Object.keys(params).some((key) => key !== "id")) throw new Error(TEAMS_REPORT_TAKES_ID);
				const view = await readTeams(connection);
				if (!view.preview) {
					const { event: _, ...content } = view;
					return content;
				}
				const report = await reportRead?.(params.id, view, (connection as Client | undefined)?.device !== undefined);
				if (report === undefined) throw new Error("This report is no longer there.");
				return report;
			},
			/** `{ on }`: the preview switch (15.2), the person's both ways (T4). The same value again changes nothing. */
			"teams.setPreview": async (params) => {
				// Parameters given as null are none at both doors (mayanswer.ts, remote.ts), for every request, by their convention.
				if (Object.keys(params).some((key) => key !== "on")) throw new Error(SET_PREVIEW_TAKES_ON);
				if (typeof params.on !== "boolean") throw new Error("on must be true or false");
				const on = params.on;
				const write = previewWrite;
				const edit = async (tx: Tx, invalidate = true) => {
					const doc = stored ? ((await tx.doc(Teams)) as TeamsDoc) : emptyTeams();
					if ((doc.preview?.on === true) === on) return false;
					// One check of whether the stored teams can be read, from this commit's own documents: on, refused if not, so the
					// preview is never on with nothing shown; off, allowed if not, the way out. Nothing stored of the teams changes.
					// With no team record, there is nothing to read, and `pi2.projects` is not opened: a document read in a commit is
					// stored by it, and a data folder with no project may have none. A team record was made with its project, so
					// where there is one, `pi2.projects` exists and reading it stores nothing new.
					const projects = stored && !noTeamRecord(doc) ? ((await tx.doc(Projects)) as ProjectsDoc).projects : undefined;
					const why = projects === undefined ? undefined : unreadable(doc, projects);
					if (on && why !== undefined) {
						engine.log(`the teams preview stays off: the teams stored on this Mac cannot be read: ${why}`);
						throw new Error(PREVIEW_UNREADABLE);
					}
					// Off is refused only while a sound live lead is there (`liveLeads`): a team of a project there and not deleted, reached
					// from its top through teams not removed, whose row can be made, whatever else cannot be read. One outside that (a
					// deleted project's, one under a removed team, one that cannot be read) is kept as it is, and is as inactive with the
					// preview off as it was with it on.
					if (!on && projects !== undefined && liveLeads(doc, projects)) throw new Error(PREVIEW_STAYS_ON);
					if (invalidate && write !== undefined) {
						try { await write.in(tx, on); }
						catch (error) { throw new PreviewInvalidationError(error); }
					}
					(await writable(tx)).preview = { on, at: Date.now() };
					return true;
				};
				let changed: boolean;
				let invalidationFailed = false;
				try {
					changed = write === undefined ? await engine.harness().commit(edit, engine.context()) : await write.commit(edit);
				} catch (error) {
					if (!(error instanceof PreviewInvalidationError)) throw error;
					if (on) throw error.cause;
					// The failed hook's writes rolled back. Recheck the usual off rules in a clean commit.
					changed = await engine.harness().commit((tx) => edit(tx, false), engine.context());
					invalidationFailed = true;
				}
				if (changed || invalidationFailed) write?.changed?.(on);
				if (invalidationFailed) engine.log("Could not invalidate wake-ups while turning off the teams preview.");
				if (changed) {
					await reload();
					engine.log(`teams preview turned ${on ? "on" : "off"}`);
				}
				return {};
			},
		},
	};
};
