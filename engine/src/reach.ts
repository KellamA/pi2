// Reach (#465): what an agent may change itself and what it can only ask for. docs/projects.md, section 7, is the
// contract this file builds: every setting of an agent and of a project classed as widening reach or not (7.1), the
// baseline a new agent made by an agent starts from (7.2), and how each setting reads to the person.
//
// A setting is compared as stored now with what the change would make it, setting by setting. A setting the tables do
// not name, or one added to agents or projects later, counts as widening until this file names it.

import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Tx } from "@earendil-works/pi-durable";
import type { CommandRule } from "./rules.ts";
import { sameFolder } from "./rules.ts";
import type { ProjectSettings } from "./projects.ts";
import { Projects, SWITCH_NAMES, type Project, type SwitchName } from "./projects.ts";
import { Agents, type Access, type AgentProfile } from "./state.ts";
import { aboveOf, DEFAULT_DEPTH, effectiveSwitches, isWatcher, storedProjectTeamsIn, storedTeamIn, TEAM_SWITCHES, type Team, type TeamSwitch } from "./teams.ts";

/** One setting changed: its name, what it is now and what the change makes it (3.12). */
export type Field = { name: string; before: unknown; after: unknown };

/**
 * The settings of an agent a tool may change, as `Field` names: `AgentProfile`'s own, and `memory`, the memory switch
 * knowledge.ts keeps outside the profile. Not here, so not offered to any tool: `variables` (the person's alone), `cwd`
 * (set by the engine), `role` (`set_orchestrator`), the marks of 3.3 and `removedAt` (`remove` and `restore`).
 */
export const AGENT_FIELDS = [
	"name",
	"description",
	"color",
	"instructions",
	"model",
	"thinkingLevel",
	"maxTurns",
	"compactionTokens",
	"codeMode",
	"access",
	"readFolders",
	"allowEverything",
	"toolsOff",
	"toolsOn",
	"computer",
	"browser",
	"mcpServers",
	"files",
	"schedule",
	"commandRules",
	"worktree",
	"setup",
	"delegates",
	"memory",
] as const;
export type AgentField = (typeof AGENT_FIELDS)[number];

/** An agent's settings as a tool sees them, each as `agents.save` stores it, so that equal settings compare equal. */
export type AgentValues = Record<AgentField, unknown>;

/** The value of each setting of `agent`, as stored, with the defaults `agents.save` gives one saved before it existed. */
export function agentValues(agent: AgentProfile, memory: boolean): AgentValues {
	return {
		name: agent.name,
		description: agent.description ?? "",
		color: agent.color ?? "violet",
		instructions: agent.instructions ?? "",
		model: agent.model ?? null,
		thinkingLevel: agent.thinkingLevel ?? null,
		maxTurns: agent.maxTurns ?? null,
		compactionTokens: agent.compactionTokens ?? null,
		codeMode: agent.codeMode === true,
		access: agent.access ?? "none",
		readFolders: [...(agent.readFolders ?? [])],
		allowEverything: agent.allowEverything === true,
		toolsOff: [...(agent.toolsOff ?? [])],
		toolsOn: [...(agent.toolsOn ?? [])],
		computer: { enabled: agent.computer?.enabled === true, apps: [...(agent.computer?.apps ?? [])], ask: agent.computer?.ask !== false, testCopies: agent.computer?.testCopies === true },
		browser: { enabled: agent.browser?.enabled === true, ask: agent.browser?.ask !== false },
		mcpServers: [...(agent.mcpServers ?? [])],
		files: copy(agent.files ?? []),
		schedule: { enabled: agent.schedule?.enabled === true },
		commandRules: copy(agent.commandRules ?? []),
		worktree: agent.worktree === true,
		setup: agent.setup ?? "",
		delegates: [...agent.delegates],
		memory,
	};
}

/**
 * A plain copy of a value as JSON holds it. What a commit's document gives is a draft that `structuredClone` cannot
 * copy, and every value here is stored as JSON anyway.
 */
export const copy = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

/** JSON with every object's keys in order, so two values that differ only in the order of their keys compare equal. */
export function canonical(value: unknown): string {
	return JSON.stringify(value ?? null, (_key, inner) =>
		inner !== null && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b))) : inner,
	);
}

export const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

export const MAX_READ_FOLDERS = 20;

/** Validate the shape without looking up paths, including for devices that cannot change them. */
export function validateReadFolders(input: unknown): string[] {
	if (!Array.isArray(input) || input.length > MAX_READ_FOLDERS || input.some((path) => typeof path !== "string" || path.includes("\0") || !isAbsolute(path))) {
		throw new Error(`Folders it may read must be a list of at most ${MAX_READ_FOLDERS} absolute folder paths.`);
	}
	return [...new Set(input)];
}

export const READ_FOLDER_NOT_FOUND = "Each new folder it may read must resolve to an existing directory.";

export function realReadFolder(path: string): string | undefined {
	try {
		const real = realpathSync.native(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
}

/** Pin only new entries. Keeping or removing a now-missing grant must not prevent another edit. */
export function pinReadFolders(wanted: string[], stored: readonly string[], alreadyPinned = false): string[] {
	return [...new Set(wanted.map((path) => {
		if (stored.includes(path)) return path;
		const real = realReadFolder(path);
		if (real === undefined || (alreadyPinned && real !== path)) throw new Error(READ_FOLDER_NOT_FOUND);
		return real;
	}))];
}

/**
 * What a paired phone is told when it would add a folder the Mac does not offer now, whether the folder is there or not
 * (#1464, docs/iphone.md 4.2): one sentence, which never says which.
 */
export const READ_FOLDER_NOT_OFFERED = "That folder is not one your Mac offers, so only the Mac can let this agent read it.";

/**
 * The folders `projects.folders` offers at this moment, read inside a commit from its own documents (folders.ts wires
 * it, `offeredIn`). Until it is wired, none.
 */
let readFolderOffers: (tx: Tx) => Promise<ReadonlySet<string>> = async () => new Set();

export function wireReadFolderOffers(offers: typeof readFolderOffers): void {
	readFolderOffers = offers;
}

/** The folders offered now, from `tx`'s documents: only `tx` is awaited. */
export const readFolderOffersIn = (tx: Tx) => readFolderOffers(tx);

/**
 * The paired device a commit acts for, when the person's answer or Undo it makes came from one (#1464's security read):
 * `needs.ts` and `changes.ts` mark their commit, and the save of the agent inside it (agentrequests.ts) holds what it
 * writes to that device's rules at the write itself, with nothing awaited between the check and the write.
 */
const deviceCommits = new WeakMap<Tx, string>();

export function actingForDevice(tx: Tx, device: string): void {
	deviceCommits.set(tx, device);
}

export function deviceActedForIn(tx: Tx): string | undefined {
	return deviceCommits.get(tx);
}

/**
 * A phone's list as the folders stored (#1464): a phone is sent each folder masked as every line to it is (`maskKeys`,
 * given as `mask`), so a folder whose path a mask changes comes back in the masked text it was shown. That text stands
 * for every folder stored that shows so, kept as stored, never as a folder of its own, and is matched before anything
 * is taken for an addition; those folders are removed together when the text is left out. Any other entry is as sent.
 * A folder stored as that very text is one of them, never in place of the others (#1254); a stored folder sent back by
 * its own text is still kept.
 */
export function readFoldersAsStored(stored: readonly string[], wanted: readonly string[], mask: (text: string) => string): string[] {
	const meant: string[] = [];
	for (const path of wanted) {
		const shownSo = stored.filter((one) => one === path || mask(one) === path);
		meant.push(...(shownSo.length > 0 ? shownSo : [path]));
	}
	return [...new Set(meant)];
}

/** The folders of `wanted` not in `stored`: what a list adds. */
export function readFoldersAdded(stored: readonly string[], wanted: readonly string[]): string[] {
	return wanted.filter((path) => !stored.includes(path));
}

/**
 * The folders a paired phone's list adds to those an agent may read (#1464, docs/iphone.md 4.2): each must be one the
 * Mac offers now (`offered`, read inside the commit that writes), by its exact text, which is its real path; with
 * `picked`, also one `projects.folders` last sent that phone, as a folder it chose from that list is; never a text a
 * mask made (`masked`). Anything else is refused in one fixed sentence that does not say whether the folder exists.
 * Removing any narrows, and is the phone's. `offered` undefined is the first check, before the commit, against what the
 * phone was sent alone.
 */
export function checkDeviceReadFolders(
	adding: readonly string[],
	{ offered, picked, masked }: { offered?: ReadonlySet<string>; picked?: (path: string) => boolean; masked: (path: string) => boolean },
): void {
	for (const path of adding) {
		if (masked(path) || (picked !== undefined && !picked(path)) || (offered !== undefined && !offered.has(path))) throw new Error(READ_FOLDER_NOT_OFFERED);
	}
}

const ACCESS_ORDER: readonly Access[] = ["none", "read", "ask", "full"];
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : []);
const added = (before: unknown, after: unknown) => strings(after).some((one) => !strings(before).includes(one));
const object = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/**
 * Whether changing an agent's setting `name` from `before` to `after` widens what it may do or reach (7.1). A setting
 * not named here widens on any change.
 */
export function agentFieldWidens(name: string, before: unknown, after: unknown): boolean {
	if (same(before, after)) return false;
	switch (name) {
		case "name":
		case "description":
		case "color":
		case "instructions":
		case "model":
		case "thinkingLevel":
		case "maxTurns":
		case "compactionTokens":
		case "codeMode":
			return false;
		case "access":
			return ACCESS_ORDER.indexOf(after as Access) > ACCESS_ORDER.indexOf(before as Access);
		case "allowEverything":
			return after === true && before !== true;
		case "toolsOff":
			// A key taken out: a built-in tool turned back on.
			return added(after, before);
		case "toolsOn":
			return added(before, after);
		case "computer": {
			const [was, now] = [object(before), object(after)];
			return (now.enabled === true && was.enabled !== true) || added(was.apps, now.apps) || (now.testCopies === true && was.testCopies !== true) || (now.ask === false && was.ask !== false);
		}
		case "browser": {
			const [was, now] = [object(before), object(after)];
			return (now.enabled === true && was.enabled !== true) || (now.ask === false && was.ask !== false);
		}
		case "mcpServers":
		case "readFolders":
		case "delegates":
			return added(before, after);
		case "files": {
			// One added: by its path. A note changed on a file already there changes nothing it can read.
			const paths = (value: unknown) => (Array.isArray(value) ? value.map((file) => object(file).path) : []);
			return paths(after).some((path) => !paths(before).includes(path));
		}
		case "schedule":
			return object(after).enabled === true && object(before).enabled !== true;
		case "commandRules": {
			const rules = (value: unknown) => (Array.isArray(value) ? (value as CommandRule[]) : []);
			return rules(after).some((rule) => !rules(before).some((old) => sameFolder(old.folder, rule.folder) && same(old.words, rule.words)));
		}
		case "worktree":
		case "memory":
			return after === true && before !== true;
		case "setup":
			// Set or changed; cleared narrows.
			return typeof after === "string" && after !== "";
		default:
			return true;
	}
}

/**
 * The settings of a project a tool may change, as `Field` names. `wakeOnReports` is the person's switch, never here. A
 * function, not a list made as the module loads: projects.ts, which names the switches, may not have loaded yet.
 */
export function projectFields(): string[] {
	return ["name", "folder", "repository", ...SWITCH_NAMES.map((name) => `withoutAsking.${name}`), "limits.planShare", "limits.dailySpend"];
}

/** The value of each setting of a project, by `Field` name. */
export function projectValues(project: { name: string; folder: string | null; repository: unknown; settings: ProjectSettings }): Record<string, unknown> {
	return {
		name: project.name,
		folder: project.folder,
		repository: project.repository,
		...Object.fromEntries(SWITCH_NAMES.map((name) => [`withoutAsking.${name}`, project.settings.withoutAsking[name]])),
		"limits.planShare": project.settings.limits.planShare,
		"limits.dailySpend": project.settings.limits.dailySpend,
	};
}

/** Whether changing a project's setting `name` from `before` to `after` widens reach (7.1). Unnamed: any change does. */
export function projectFieldWidens(name: string, before: unknown, after: unknown): boolean {
	if (same(before, after)) return false;
	if (name === "name") return false;
	if (name === "folder" || name === "repository") return true;
	if (name.startsWith("withoutAsking.") && SWITCH_NAMES.includes(name.slice(14) as SwitchName)) return after === true;
	if (name === "limits.planShare" || name === "limits.dailySpend") {
		// Raised, or turned off. Setting one where there was none lowers it.
		if (after === null) return before !== null;
		if (before === null) return false;
		return typeof after !== "number" || typeof before !== "number" || after > before;
	}
	return true;
}

/** A change to a team's settings (15.7). Unknown or structurally invalid changes are not a narrowing. */
export function teamFieldWidens(name: string, before: unknown, after: unknown): boolean {
	if (same(before, after)) return false;
	if (name === "answerQuestions" || (name.startsWith("withoutAsking.") && TEAM_SWITCHES.includes(name.slice(14) as TeamSwitch))) return after !== false;
	switch (name) {
		case "folder":
		case "startsFresh":
			return after != null;
		case "wakeAbove":
			return before === false && after !== false;
		case "lookOver":
			return before === "person" && after !== "person";
		case "watcherTools":
		case "mcpServers":
			return after != null && (!Array.isArray(after) || added(before, after));
		case "sharedFiles": {
			const shares = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
			return shares(after).some((rule) => added(shares(before).find((old) => old.path === rule.path)?.readers, rule.readers));
		}
		case "paused":
			return before != null && before !== false && (after == null || after === false);
		case "removedAt":
			return before != null && after == null;
		case "depth":
			return typeof after !== "number" || after > (typeof before === "number" ? before : DEFAULT_DEPTH);
		case "ownData":
			return after != null && after !== false;
		default:
			return true;
	}
}

// ---- Moves (15.7). Prospective comparisons never write a document or confer standing.

export type MoveAuthority = { switches: Record<TeamSwitch, boolean>; folder: string | null; list: string; read: string[]; file: string[]; note: string[]; ownerActions: string[] };
export type MoveComparison = { kind: "team" | "agent"; id: string; before: MoveAuthority | null; after: MoveAuthority | null; widens: boolean };
export type Move = {
	projectId: string;
	/** Complete prospective records for the teams changed by the move, including lowered switches where required. */
	teams?: readonly Team[];
	/** Prospective destinations for agents moved separately. The project id means the top team. */
	members?: Readonly<Record<string, string>>;
	/** Join compares the incoming agents with their authority in the source project. */
	sourceProject?: string;
};

export const MOVE_REVIEW = "This move changes what a team can reach. Review the move first.";

export function moveWidens(before: MoveAuthority | null, after: MoveAuthority | null): boolean {
	if (after === null) return false;
	if (before === null || before.folder !== after.folder || before.list !== after.list) return true;
	return TEAM_SWITCHES.some((key) => after.switches[key] && !before.switches[key]) ||
		(["read", "file", "note", "ownerActions"] as const).some((key) => added(before[key], after[key]));
}

/** Lower the moved root's own switches to the intersection. Do not leave a latent ON to be exposed by a later edit. */
export async function lowerForMove(tx: Tx, teamId: string, nextAbove: string): Promise<Record<TeamSwitch, boolean>> {
	const projects = (await tx.doc(Projects)).projects;
	const sourceTop = Object.hasOwn(projects, teamId) && projects[teamId]?.deletedAt === undefined;
	if (!sourceTop && await storedTeamIn(tx, teamId) === undefined) throw new Error(MOVE_REVIEW);
	const old = await effectiveSwitches(teamId, tx);
	if (sourceTop) old.answerQuestions = false; // The orchestrator's personal switch is never transferred to a lead.
	const above = await effectiveSwitches(nextAbove, tx);
	const top = await aboveOf(nextAbove, tx) === null;
	return Object.fromEntries(TEAM_SWITCHES.map((key) => [key, old[key] && (key === "answerQuestions" && top || above[key])])) as Record<TeamSwitch, boolean>;
}

type MoveTree = { project: Project; preview: boolean; teams: Record<string, Team>; members: Record<string, string>; depth: number; root: Record<TeamSwitch, boolean> };
const ownList = (team: Team | Project): string | undefined => {
	const list = "list" in team ? team.list : team.repository ?? "own";
	if (list === "above") return undefined;
	return list === "own" ? `pi2:${team.id}` : `gh:${list.owner.toLowerCase()}/${list.name.toLowerCase()}`;
};

async function readMoveTree(tx: Tx, project: Project): Promise<MoveTree> {
	const { preview, entry } = await storedProjectTeamsIn(tx, project.id);
	return { project, preview, teams: entry?.teams ?? {}, members: entry?.members ?? {}, depth: entry?.depth ?? DEFAULT_DEPTH, root: await effectiveSwitches(project.id, tx) };
}

async function moveAuthority(tx: Tx, tree: MoveTree, strict: boolean): Promise<Map<string, { path: string[]; authority: MoveAuthority; watcher: boolean }>> {
	const { project, teams, depth, root } = tree;
	const out = new Map<string, { path: string[]; authority: MoveAuthority; watcher: boolean }>();
	const empty = (switches: MoveAuthority["switches"], folder: string | null, list: string): MoveAuthority => ({ switches, folder, list, read: [], file: [], note: [], ownerActions: [] });
	out.set(project.id, { path: [project.id], authority: empty(root, project.folder, ownList(project)!), watcher: false });
	const visiting = new Set<string>();
	const resolve = async (id: string): Promise<ReturnType<typeof out.get>> => {
		if (out.has(id)) return out.get(id);
		const team = Object.hasOwn(teams, id) ? teams[id] : undefined;
		if (team === undefined || team.removedAt !== undefined) return undefined;
		if (visiting.has(id) || team.id !== id || team.projectId !== project.id) throw new Error(MOVE_REVIEW);
		visiting.add(id);
		const above = await resolve(team.above);
		visiting.delete(id);
		if (above === undefined) {
			if (strict) throw new Error(MOVE_REVIEW);
			return undefined;
		}
		if (above.path.length > depth || above.watcher) throw new Error(MOVE_REVIEW);
		const switches = Object.fromEntries(TEAM_SWITCHES.map((key) => [key, team.withoutAsking[key] === true && (key === "answerQuestions" && team.above === project.id || above.authority.switches[key])])) as MoveAuthority["switches"];
		const value = { path: [...above.path, id], authority: empty(switches, team.folder ?? above.authority.folder, ownList(team) ?? above.authority.list), watcher: await isWatcher(id, tx) };
		out.set(id, value);
		return value;
	};
	for (const id of Object.keys(teams)) await resolve(id);
	const owners = new Map<string, string>();
	for (const id of out.keys()) {
		const list = ownList(id === project.id ? project : teams[id]!);
		if (list === undefined) continue;
		if (owners.has(list)) throw new Error(MOVE_REVIEW);
		owners.set(list, id);
	}
	for (const [id, { authority, watcher, path }] of out) {
		const below = [...owners].filter(([, owner]) => out.get(owner)!.path.includes(id));
		if (watcher) {
			authority.read = [out.get(path[path.length - 2]!)!.authority.list];
			continue;
		}
		const lists = [...new Set([authority.list, ...below.map(([list]) => list)])].sort();
		authority.read = lists;
		authority.file = lists;
		authority.note = lists;
		authority.ownerActions = owners.get(authority.list) === id ? [authority.list] : [];
	}
	return out;
}

/** Compare every affected principal, including destination ancestors acquiring a moved list. Stable order for receipts. */
export async function movePlan(tx: Tx, move: Move): Promise<MoveComparison[]> {
	const { projects } = await tx.doc(Projects);
	const project = Object.hasOwn(projects, move.projectId) ? projects[move.projectId] : undefined;
	if (project === undefined || project.deletedAt !== undefined) throw new Error(MOVE_REVIEW);
	const current = await readMoveTree(tx, project);
	if (!current.preview) throw new Error(MOVE_REVIEW);
	const next: MoveTree = { ...current, teams: { ...current.teams }, members: { ...current.members, ...move.members } };
	for (const team of move.teams ?? []) {
		if (team.projectId !== move.projectId || !/^t-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(team.id)) throw new Error(MOVE_REVIEW);
		next.teams[team.id] = team;
		if (team.removedAt === undefined) next.members[team.lead] = team.id;
	}
	const before = await moveAuthority(tx, current, false);
	const after = await moveAuthority(tx, next, true);
	const source = move.sourceProject === undefined || !Object.hasOwn(projects, move.sourceProject) ? undefined : projects[move.sourceProject];
	if (move.sourceProject !== undefined && (source === undefined || source.deletedAt !== undefined || source.id === project.id)) throw new Error(MOVE_REVIEW);
	const from = source === undefined ? undefined : await readMoveTree(tx, source);
	const sourceBefore = from === undefined ? undefined : await moveAuthority(tx, from, false);
	const result: MoveComparison[] = [];
	const compare = (kind: MoveComparison["kind"], id: string, was: MoveAuthority | null, now: MoveAuthority | null, moved: boolean) => {
		if (moved || !same(was, now)) result.push({ kind, id, before: was, after: now, widens: moveWidens(was, now) });
	};
	const changedPath = (id: string) => !same(before.get(id)?.path, after.get(id)?.path);
	for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		const origin = next.teams[id]?.madeBy;
		const joined = origin?.kind === "joined" && origin.project === source?.id ? sourceBefore?.get(origin.project)?.authority : undefined;
		compare("team", id, before.get(id)?.authority ?? joined ?? null, after.get(id)?.authority ?? null, changedPath(id));
	}
	const { agents } = await tx.doc(Agents);
	const forAgent = (authority: typeof before, tree: MoveTree, id: string): MoveAuthority | null => {
		const team = Object.hasOwn(tree.members, id) ? tree.members[id]! : tree.project.id;
		const row = authority.get(team);
		if (row === undefined) return null;
		if ((team === tree.project.id ? tree.project.orchestratorId : tree.teams[team]?.lead) === id) return row.authority;
		if (row.watcher) throw new Error(MOVE_REVIEW);
		const list = [row.authority.list];
		return { ...row.authority, read: list, file: list, note: list, ownerActions: [] };
	};
	for (const id of Object.keys(agents).sort()) {
		const agent = agents[id]!;
		if (agent.removedAt !== undefined) continue;
		if (agent.projectId === project.id) {
			const team = next.members[id] ?? project.id;
			compare("agent", id, forAgent(before, current, id), forAgent(after, next, id), team !== (current.members[id] ?? project.id) || changedPath(team));
		} else if (from !== undefined && sourceBefore !== undefined && agent.projectId === from.project.id && Object.hasOwn(next.members, id)) compare("agent", id, forAgent(sourceBefore, from, id), forAgent(after, next, id), true);
	}
	return result;
}

/**
 * A new agent made by an agent (7.2): access at most Ask first; Allow everything, computer use, the browser, scheduling,
 * worktrees and memory off; no MCP server, reference file, allowed command, set-up command or delegate; the built-in
 * tools as a new agent has them. Everything else as asked.
 */
export function baselineOf(wanted: AgentValues): AgentValues {
	const access = ACCESS_ORDER.indexOf(wanted.access as Access) > ACCESS_ORDER.indexOf("ask") ? "ask" : wanted.access;
	return {
		...wanted,
		access,
		allowEverything: false,
		computer: { enabled: false, apps: [], ask: true, testCopies: false },
		browser: { enabled: false, ask: true },
		schedule: { enabled: false },
		worktree: false,
		memory: false,
		mcpServers: [],
		files: [],
		readFolders: [],
		commandRules: [],
		setup: "",
		delegates: [],
		toolsOff: [],
		toolsOn: [],
	};
}

/**
 * Split what a new agent should have into what it is made with and what is asked for: each setting that would widen
 * reach over the baseline is made at the baseline and asked for, as one request (7.1).
 */
export function splitNew(wanted: AgentValues): { made: AgentValues; asked: Field[] } {
	const base = baselineOf(wanted);
	const made = { ...wanted };
	const asked: Field[] = [];
	for (const name of AGENT_FIELDS) {
		if (!agentFieldWidens(name, base[name], wanted[name])) continue;
		made[name] = base[name];
		asked.push({ name, before: base[name], after: wanted[name] });
	}
	return { made, asked };
}

// ---- How a setting reads to the person and to the agent

export const ACCESS_LABELS: Record<Access, string> = { none: "Tools off", read: "Read files", ask: "Ask first", full: "Full access" };

const LABELS: Record<string, string> = {
	name: "name",
	description: "description",
	color: "colour",
	instructions: "instructions",
	model: "model",
	thinkingLevel: "thinking",
	maxTurns: "turn limit",
	compactionTokens: "summarise at",
	codeMode: "code mode",
	access: "access",
	readFolders: "folders it may read",
	allowEverything: "Allow everything",
	toolsOff: "built-in tools left out",
	toolsOn: "built-in tools turned on",
	computer: "computer use",
	browser: "the browser",
	mcpServers: "MCP servers",
	files: "reference files",
	schedule: "scheduling",
	commandRules: "allowed commands",
	worktree: "worktrees",
	setup: "set-up command",
	delegates: "agents it may hand work to",
	memory: "memory",
	folder: "folder",
	repository: "repository",
	"limits.planShare": "plan share limit",
	"limits.dailySpend": "daily spending limit",
	"withoutAsking.startAgents": "start agents without asking",
	"withoutAsking.fileWork": "file work without asking",
	"withoutAsking.closeWork": "close work without asking",
	"withoutAsking.makeAgents": "make agents without asking",
	"withoutAsking.addRules": "add rules without asking",
	"withoutAsking.merge": "merge without asking",
	"withoutAsking.release": "release without asking",
	"withoutAsking.passLimits": "pass limits without asking",
};

export const labelOf = (name: string) => LABELS[name] ?? name;

/** A setting's value in a few words. `names` turns an agent's id into its name, for `delegates`. */
export function render(name: string, value: unknown, names: (id: string) => string = (id) => id): string {
	const quoted = (text: string) => {
		const line = text.replace(/\s+/g, " ").trim();
		return line === "" ? "none" : `“${line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line}”`;
	};
	const list = (items: string[]) => (items.length === 0 ? "none" : items.join(", "));
	switch (name) {
		case "access":
			return ACCESS_LABELS[value as Access] ?? String(value);
		case "model": {
			const model = object(value);
			return value === null ? "the default model" : `${String(model.provider)}/${String(model.modelId)}`;
		}
		case "computer": {
			const computer = object(value);
			if (computer.enabled !== true) return "off";
			return `on, apps: ${list(strings(computer.apps))}, ${computer.ask === false ? "acting without asking" : "asking first"}${computer.testCopies === true ? ", test copies of pi² too" : ""}`;
		}
		case "browser": {
			const browser = object(value);
			return browser.enabled !== true ? "off" : `on, ${browser.ask === false ? "acting without asking" : "asking first"}`;
		}
		case "schedule":
			return object(value).enabled === true ? "on" : "off";
		case "files":
			return list(Array.isArray(value) ? value.map((file) => String(object(file).path)) : []);
		case "commandRules":
			return list(Array.isArray(value) ? value.map((rule) => strings(object(rule).words).join(" ")) : []);
		case "delegates":
			return list(strings(value).map(names));
		case "limits.dailySpend":
			return value === null ? "none" : `$${String(value)} a day`;
		case "limits.planShare":
			return value === null ? "none" : `${String(value)}%`;
		case "repository": {
			const repository = object(value);
			return value === null ? "none" : `${String(repository.owner)}/${String(repository.name)}`;
		}
	}
	if (typeof value === "boolean") return value ? "on" : "off";
	if (value === null || value === undefined) return "none";
	if (typeof value === "string") return quoted(value);
	if (Array.isArray(value)) return list(value.map((one) => (typeof one === "string" ? one : canonical(one))));
	return typeof value === "number" ? value.toLocaleString("en") : canonical(value);
}

/** "access Full access (now Ask first)", for each field, joined. */
export function describeFields(fields: Field[], names?: (id: string) => string): string {
	return fields.map((field) => `${labelOf(field.name)} ${render(field.name, field.after, names)} (now ${render(field.name, field.before, names)})`).join("; ");
}
