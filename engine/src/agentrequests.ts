// Saving agents and their allowed commands (#483, moved from main.ts): `saveAgent`, which every way of saving one goes
// through, with its checks and defaults; keeping and removing an allowed command; and the `agents.*` and `rules.*`
// requests. main.ts hands over what they use of the engine (`wireAgentRequests`).

import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import { validateBrowser } from "./browser.ts";
import { validateToolsOff, validateToolsOn } from "./builtins.ts";
import type { Client } from "./clients.ts";
import { validateCompactionTokens } from "./compaction.ts";
import { validateComputer } from "./computer.ts";
import type { Host } from "./extensions.ts";
import type { AgentSaveOptions, FeatureParts } from "./features.ts";
import { agents } from "./indexes.ts";
import { Memory } from "./knowledge.ts";
import { projectAgentFolder, projectAgentTeamFolder } from "./projectagents.ts";
import { Projects } from "./projects.ts";
import { folderOfferedTo, ONLY_ON_THE_MAC } from "./answers.ts";
import { deviceHolds, KEY_HIDDEN, maskKeys } from "./devices.ts";
import { checkDeviceReadFolders, copy, deviceActedForIn, pinReadFolders, readFolderOffersIn, readFoldersAdded, readFoldersAsStored, same, validateReadFolders } from "./reach.ts";
import { SECRET_HIDDEN } from "./secrets.ts";
import { validateReferenceFiles } from "./reference.ts";
import { type Params, text } from "./requests.ts";
import { type CommandRule, ruleFolder, ruleRefusal, sameFolder, wordsOf } from "./rules.ts";
import { Schedules } from "./schedules.ts";
import { validateScheduleSettings } from "./selfschedule.ts";
import { BY_APPROVAL, changedBy, listChange, ruleKey, ruleShown, settingsChanged, settingsLine } from "./settingslog.ts";
import { ACCESS_LEVELS, type AgentProfile, Agents, Library, type ModelRef, starterAgents } from "./state.ts";
import { THINKING_LEVELS } from "./thinkingretry.ts";
import { inRepository, madeWorktrees } from "./worktrees.ts";

// What this file uses of the running engine, handed over by main.ts once it has them (`wireAgentRequests`).
let harness: Harness;
let context: Context;
let log: (...parts: unknown[]) => void;
let host: Host;

export function wireAgentRequests(parts: { harness: Harness; context: Context; log: typeof log; host: Host }): void {
	({ harness, context, log, host } = parts);
}

// The colour names the apps offer for an agent's mark (the Mac's app/Sources/pi2/AgentViews.swift, `AgentColor.names`;
// the phone's iphone/Sources/App/Shared/AgentMark.swift has the same list). Anything else, the apps would draw as the
// default colour anyway.
const AGENT_COLORS = ["violet", "blue", "teal", "green", "yellow", "orange", "pink", "gray"] as const;

// A value to name in an error message, cut so the message stays short.
const shown = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? String(value)).slice(0, 40);

// `model` as a request gave it: `null`, or a model ref holding only its two fields, everything else dropped (ModelRef
// is { provider, modelId }, state.ts).
function validateModelRef(input: unknown): ModelRef | null {
	if (input === null) return null;
	const given = input as Partial<ModelRef>;
	if (typeof given?.provider !== "string" || given.provider.length < 1 || given.provider.length > 200 || typeof given?.modelId !== "string" || given.modelId.length < 1 || given.modelId.length > 200) {
		throw new Error(`The model must be { provider, modelId }, each 1 to 200 characters, or nothing: ${shown(input)}`);
	}
	return { provider: given.provider, modelId: given.modelId };
}

/**
 * A list of ids as a request gave it: strings of 1 to 200 characters, at most 200 of them, each once, in the list's
 * order. The ids are not checked against what exists: a removed server or agent must not make every later save fail.
 */
function validateIdList(input: unknown, what: string): string[] {
	if (!Array.isArray(input) || input.length > 200 || input.some((id) => typeof id !== "string" || id.length < 1 || id.length > 200)) {
		throw new Error(`${what} must be a list of at most 200 ids, each 1 to 200 characters`);
	}
	return [...new Set(input)];
}

// Saving and duplicating share validation and defaults; the app never assembles a copy.
export async function saveAgent(given: Partial<AgentProfile> | undefined, options: AgentSaveOptions = {}): Promise<{ id: string }> {
	const { id } = await saveAgentAsWas(given, options);
	return { id };
}

/**
 * Asks each feature's check of an agent's commit (`agentSavingIn`, `agentDuplicatingIn`, `agentDeletingIn`; teams,
 * piece 2b) in commit `tx`: the first that answers refuses the whole commit with its words.
 */
async function checkedIn(ask: (feature: FeatureParts) => Promise<string | undefined> | undefined): Promise<void> {
	for (const feature of host?.features ?? []) {
		const refused = await ask(feature);
		if (refused !== undefined) throw new Error(refused);
	}
}

/**
 * Whether `stored`, the agent of the id in the commit that saves it, is still `began`, the one the save began with
 * (#1765): made at the same time, and of the same incarnation. One that had none may have been given its own since, as
 * variables.ts first records anything for it; so may another agent given the id, which only an id `agents.delete` retired
 * can be, so with the id retired that is refused.
 */
const stillTheAgent = (began: AgentProfile, stored: AgentProfile, retired: boolean): boolean =>
	stored.createdAt === began.createdAt && (stored.incarnation === began.incarnation || (began.incarnation === undefined && !retired));

/** A text a mask made, which a phone may send back only for the folder it stands for, never as a folder of its own. */
const shownMasked = (path: string) => path.includes(KEY_HIDDEN) || path.includes(SECRET_HIDDEN);

/** The same folders, in any order. */
const sameFolders = (a: readonly string[], b: readonly string[]) => a.length === b.length && same([...a].sort(), [...b].sort());

/**
 * What a copy takes of its original, as stored in the copy's commit: every setting `agents.save` takes, its reach among
 * them (access, tools, folders, model, the rest), its folder its project's when it is in one. Not its name, its
 * allowed commands (taken with it below), its variables and memory switch (their features copy them after), nor Allow
 * everything or its marks.
 */
function copiedSettings(original: AgentProfile, cwd: string | null, id: string): Partial<AgentProfile> {
	const was: AgentProfile = JSON.parse(JSON.stringify(original));
	return {
		description: was.description ?? "",
		color: was.color ?? "violet",
		model: was.model ?? null,
		thinkingLevel: was.thinkingLevel ?? null,
		instructions: was.instructions ?? "",
		access: was.access ?? "none",
		readFolders: was.readFolders ?? [],
		cwd,
		worktree: was.worktree ?? false,
		setup: was.setup ?? "",
		delegates: (was.delegates ?? []).filter((other) => other !== id),
		maxTurns: was.maxTurns ?? null,
		codeMode: was.codeMode ?? false,
		mcpServers: was.mcpServers ?? [],
		files: was.files ?? [],
		computer: was.computer ?? { enabled: false, apps: [], ask: true, testCopies: false },
		browser: was.browser ?? { enabled: false, ask: true },
		schedule: was.schedule ?? { enabled: false },
		toolsOff: was.toolsOff ?? [],
		toolsOn: was.toolsOn ?? [],
		compactionTokens: was.compactionTokens ?? null,
	};
}

/**
 * The ids a new template may not be given as its name's slug (#1765), read in its commit: every agent's, every id
 * `agents.delete` retired, and every id something kept still names, as one deleted before the record of retired ids
 * came may be: a conversation's agent or carried copy (deleted conversations too), a schedule's, an agent's notes, the
 * template or maker an agent records, and carrying over's records. Another agent given such an id would take over what
 * names it. Only documents that exist are read, and nothing is created.
 */
async function takenIds(tx: Tx, doc: { agents: Record<string, AgentProfile>; retired?: string[] }): Promise<Set<string>> {
	const taken = new Set<string>([...Object.keys(doc.agents), ...(doc.retired ?? [])]);
	const add = (id: unknown) => { if (typeof id === "string") taken.add(id); };
	for (const agent of Object.values(doc.agents)) {
		add(agent.template?.id);
		add(agent.madeBy?.agentId);
		for (const other of agent.delegates ?? []) add(other);
	}
	for (const meta of Object.values((await tx.existingDoc(Library))?.conversations ?? {})) {
		add(meta.agentId);
		add(meta.projectAgentId);
	}
	for (const schedule of Object.values((await tx.existingDoc(Schedules))?.schedules ?? {})) {
		add(schedule.agentId);
		add(schedule.projectAgentId);
		add(schedule.createdBy?.agentId);
	}
	for (const id of Object.keys((await tx.existingDoc(Memory))?.agents ?? {})) add(id);
	const carry = (await tx.existingDoc(Projects))?.carry;
	// Keyed by project and template, a space between them; the project's id has none.
	for (const [pair, copyId] of Object.entries(carry?.copies ?? {})) {
		add(pair.slice(pair.indexOf(" ") + 1));
		add(copyId);
	}
	for (const queued of carry?.secrets ?? []) {
		add(queued.templateId);
		add(queued.copyId);
	}
	return taken;
}

/**
 * The starters, made in `tx` while the Agents document holds no agent: on a first launch as atlas, forge and scout, and
 * once every agent was deleted or the list of agents lost, under no id `takenIds` names (#1765). An id a conversation,
 * a schedule, notes or a record still names, or `agents.delete` retired, may be an earlier agent's whose work is kept:
 * a starter given it would take that work over. The work is left as it is, naming its id and run as no one, readable
 * and moved by nothing. Answers the starters made, none while any agent is there.
 */
export async function makeStarters(tx: Tx, now: number): Promise<AgentProfile[]> {
	const doc = await tx.doc(Agents);
	if (Object.keys(doc.agents).length > 0) return [];
	const starters = starterAgents(now, await takenIds(tx, doc));
	for (const agent of starters) doc.agents[agent.id] = agent;
	return starters;
}

/**
 * `saveAgent`, also giving the agent as stored before the save (undefined for a new one) and after, for the log (#1155).
 * `within` runs last in the save's own commit, with the agent's id (`agents.duplicate`'s check of the copy).
 */
async function saveAgentAsWas(
	given: Partial<AgentProfile> | undefined,
	options: AgentSaveOptions = {},
	within?: (tx: Tx, id: string) => Promise<void>,
): Promise<{ id: string; before: AgentProfile | undefined; after: AgentProfile }> {
	const copiedRules = options.copiedRules;
	let input = given;
	let name = typeof input?.name === "string" ? input.name.trim() : "";
	if (input === undefined || name === "") throw new Error("Give the agent a name");
	// The agent the save is for, as it begins, before anything is awaited: the commit saves that one or none (#1765).
	const began = input.id === undefined ? undefined : agents[input.id];
	if (input.id !== undefined && began === undefined) throw new Error(`Unknown agent: ${input.id}`);
	// The project it is in: a new one's as the engine makes it, never as the app sends it (docs/projects.md, 3.3).
	const project = input.id === undefined ? options.project : agents[input.id]?.projectId;
	const member = options.copyOf ?? input.id;
	// A new team agent's folder was already read in the caller's commit. A duplicate follows its source's team.
	const teamFolderAt = (tx?: Tx) => options.projectTeamFolder !== undefined || member === undefined || project === undefined
		? options.projectTeamFolder : projectAgentTeamFolder(project, member, tx);
	if (project !== undefined) {
		const teamFolder = await teamFolderAt(options.tx);
		if (teamFolder === undefined) input = { ...input, cwd: projectAgentFolder(project, input.cwd) };
		else {
			if (options.copyOf === undefined) {
				// An older Mac settings form can still carry the project's folder for a team agent. The phone's own cwd is refused before this handler.
				try { projectAgentFolder(project, input.cwd); }
				catch (error) {
					if (options.device !== undefined) throw error;
					projectAgentFolder(project, input.cwd, teamFolder);
				}
			}
			input = { ...input, cwd: teamFolder };
		}
	}
	if (input.access !== undefined && !ACCESS_LEVELS.includes(input.access)) throw new Error(`Unknown access level: ${String(input.access)}`);
	if (project === undefined && typeof input.cwd === "string" && !(existsSync(input.cwd) && statSync(input.cwd).isDirectory())) throw new Error(`Not a folder: ${input.cwd}`);
	if (input.worktree !== undefined && typeof input.worktree !== "boolean") throw new Error("worktree must be true or false");
	if (input.setup !== undefined && typeof input.setup !== "string") throw new Error("The set-up command must be text");
	if (typeof input.setup === "string" && input.setup.length > 4_000) throw new Error("The set-up command is too long: keep it under 4,000 characters, or put it in a script");
	if (input.maxTurns !== undefined && input.maxTurns !== null && !(Number.isInteger(input.maxTurns) && input.maxTurns >= 1)) throw new Error("The turn limit must be a whole number, 1 or more");
	if (input.color !== undefined && !(typeof input.color === "string" && (AGENT_COLORS as readonly string[]).includes(input.color))) throw new Error(`Unknown colour: ${shown(input.color)}`);
	if (input.thinkingLevel !== undefined && input.thinkingLevel !== null && !(THINKING_LEVELS as readonly string[]).includes(input.thinkingLevel)) throw new Error(`The thinking level must be one of: ${THINKING_LEVELS.join(", ")}, or nothing`);
	if (input.mcpServers !== undefined) validateIdList(input.mcpServers, "MCP servers");
	if (input.delegates !== undefined) validateIdList(input.delegates, "Delegates");
	if (input.codeMode !== undefined && typeof input.codeMode !== "boolean") throw new Error("codeMode must be true or false");
	if (input.description !== undefined) {
		if (typeof input.description !== "string") throw new Error("The description must be text");
		if (input.description.trim().length > 2_000) throw new Error("The description is too long: keep it under 2,000 characters");
	}
	if (input.instructions !== undefined && typeof input.instructions !== "string") throw new Error("The instructions must be text");
	// Names are unique among the templates (agents of no project), and among the agents of each project: every project's
	// orchestrator may be called Orchestrator (docs/projects.md, 3.3). Removed agents count.
	const taken = Object.values(agents).some((other) => other.id !== input.id && other.projectId === project && other.name.toLowerCase() === name.toLowerCase());
	if (taken && copiedRules === undefined) throw new Error(`There is already an agent called ${name}`);
	// New identities are allocated in the commit, so two requests cannot pick the same name or id.
	let id = input.id ?? "";
	const previous = agents[id];
	// Cleaned values, for the agent below: a model ref holding only its two fields, and id lists with duplicates out.
	const model = input.model === undefined ? (previous?.model ?? null) : validateModelRef(input.model);
	const mcpServers = input.mcpServers === undefined ? (previous?.mcpServers ?? []) : validateIdList(input.mcpServers, "MCP servers");
	const delegates = input.delegates === undefined ? (previous?.delegates ?? []) : validateIdList(input.delegates, "Delegates");
	const readFolders = input.readFolders === undefined ? undefined : validateReadFolders(input.readFolders);
	// From a paired phone, a folder added only by the exact text of one projects.folders sent that phone (#1464): checked
	// first here, against what it was sent, and again in the commit against what is offered then. A folder it was shown
	// masked comes back masked, and stands for the one stored.
	const device = options.device;
	if (device !== undefined && readFolders !== undefined) {
		const was = previous?.readFolders ?? [];
		checkDeviceReadFolders(readFoldersAdded(was, readFoldersAsStored(was, readFolders, maskKeys)), { picked: (path) => folderOfferedTo(device, path), masked: shownMasked });
	}
	const agent: AgentProfile = {
		id,
		name,
		description: (input.description ?? previous?.description ?? "").trim(),
		color: input.color ?? previous?.color ?? "violet",
		model: model,
		thinkingLevel: input.thinkingLevel === undefined ? (previous?.thinkingLevel ?? null) : input.thinkingLevel,
		instructions: input.instructions ?? previous?.instructions ?? "",
		access: input.access ?? previous?.access ?? "none",
		cwd: input.cwd === undefined ? (previous?.cwd ?? null) : input.cwd,
		worktree: input.worktree ?? previous?.worktree ?? false,
		setup: (input.setup ?? previous?.setup ?? "").trim(),
		delegates: delegates.filter((other) => other !== id),
		maxTurns: input.maxTurns === undefined ? (previous?.maxTurns ?? null) : input.maxTurns,
		codeMode: input.codeMode ?? previous?.codeMode ?? false,
		mcpServers: mcpServers,
		files: input.files === undefined ? (previous?.files ?? []) : validateReferenceFiles(input.files),
		computer: input.computer === undefined ? (previous?.computer ?? { enabled: false, apps: [], ask: true, testCopies: false }) : validateComputer(input.computer),
		browser: input.browser === undefined ? (previous?.browser ?? { enabled: false, ask: true }) : validateBrowser(input.browser),
		schedule: input.schedule === undefined ? (previous?.schedule ?? { enabled: false }) : validateScheduleSettings(input.schedule),
		toolsOff: input.toolsOff === undefined ? (previous?.toolsOff ?? []) : validateToolsOff(input.toolsOff),
		toolsOn: input.toolsOn === undefined ? (previous?.toolsOn ?? []) : validateToolsOn(input.toolsOn),
		compactionTokens: input.compactionTokens === undefined ? (previous?.compactionTokens ?? null) : validateCompactionTokens(input.compactionTokens, 0),
		createdAt: previous?.createdAt ?? Date.now(),
	};
	if (agent.worktree === true && (agent.cwd === null || !(await inRepository(agent.cwd)))) {
		throw new Error("To give each conversation its own worktree, choose a folder in a git repository for the agent");
	}
	// As stored in the commit that saved it, before and after: a commit may run its function again, so the last run's.
	let before: AgentProfile | undefined;
	let after = agent;
	// In the caller's commit when it gives one (a change an agent makes through a tool, recorded with it: changes.ts).
	const write = async (tx: Tx) => {
		const doc = await tx.doc(Agents);
		// Deleted since the save began, or its id another agent's now (#1765): nothing is saved, so no edit puts an agent back
		// at an id its delete retired.
		if (began !== undefined && !(Object.hasOwn(doc.agents, id) && stillTheAgent(began, doc.agents[id]!, doc.retired?.includes(id) === true))) {
			throw new Error(`Unknown agent: ${id}`);
		}
		if (input.id === undefined) {
			const base = name;
			const taken = () => Object.values(doc.agents).some((other) => other.projectId === project && other.name.toLowerCase() === name.toLowerCase());
			if (copiedRules !== undefined) {
				for (let n = 2; taken(); n++) name = `${base} ${n}`;
			} else if (taken()) throw new Error(`There is already an agent called ${name}`);
			const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
			// A deleted copy may still own conversations, schedules and worktrees. Never reuse its identity; nor a project
			// agent's, whose name another project's agents may have too. A template takes its name's slug only while no agent
			// has it, none had it (deleted, #1765) and nothing kept still names it; else the next number that is as free.
			const bySlug = copiedRules === undefined && project === undefined;
			const named = bySlug ? await takenIds(tx, doc) : undefined;
			id = bySlug ? slug : `${slug}-${randomUUID()}`;
			for (let n = 2; doc.agents[id] !== undefined || named?.has(id) === true; n++) id = `${slug}-${n}`;
			agent.id = id;
			agent.name = name;
			agent.delegates = agent.delegates.filter((other) => other !== id);
		}
		// Save never accepts rules from the app. Duplication alone supplies rules, from the source as stored in this commit.
		const copied = options.copyOf === undefined ? undefined : doc.agents[options.copyOf]?.commandRules;
		const rules: CommandRule[] = JSON.parse(JSON.stringify(copied ?? copiedRules ?? doc.agents[id]?.commandRules ?? []));
		// Nor variables: they change through their own requests, and a copy gets theirs from variables.ts.
		const variables = doc.agents[id]?.variables;
		// Nor Allow everything, which has its own request; a new agent, a duplicate among them, never has it (#294).
		const everything = doc.agents[id]?.allowEverything === true;
		// Nor what marks a project agent (docs/projects.md, 3.3): kept as stored, whatever is sent, or as the engine sets it.
		const stored = doc.agents[id];
		before = copy(stored);
		const storedFolders = stored?.readFolders ?? [];
		if (project !== undefined) {
			// Worktree validation uses the earlier reading. If the folder changed, store the commit's choice without revalidating.
			const teamFolder = await teamFolderAt(tx);
			agent.cwd = teamFolder === undefined ? (await tx.doc(Projects)).projects[project]?.folder ?? null : teamFolder;
		}
		// A copy takes all of its original's settings as stored in this commit, its folders among them, on the Mac or from a
		// phone (#1464's security read): it reaches nothing the original cannot. It is in the original's project, and a
		// team's agent's copy is put in its team by `within` below; an original removed is copied from a phone never.
		if (options.copyOf !== undefined) {
			const original = doc.agents[options.copyOf];
			if (original === undefined || original.projectId !== project) throw new Error(`Unknown agent: ${options.copyOf}`);
			if (options.device !== undefined && original.removedAt !== undefined) throw new Error(ONLY_ON_THE_MAC);
			Object.assign(agent, copiedSettings(original, project === undefined ? (original.cwd ?? null) : agent.cwd, id));
		}
		// A paired device's list, sent by it or made by its answer or Undo (`actingForDevice`): each folder it adds must be
		// one the Mac offers now, read from this commit's documents, with the device still in good standing, and nothing
		// awaited from that check to the write below; a folder it leaves out is removed; one kept stays as stored, and the
		// same folders in another order change nothing.
		const acting = options.device ?? deviceActedForIn(tx);
		const asSent = acting === undefined || readFolders === undefined || options.copyOf !== undefined
			? undefined
			: options.device !== undefined ? readFoldersAsStored(storedFolders, readFolders, maskKeys) : readFolders;
		if (acting !== undefined && asSent !== undefined) {
			const adding = readFoldersAdded(storedFolders, asSent);
			if (adding.length > 0) {
				const offered = await readFolderOffersIn(tx);
				const standing = deviceHolds(acting);
				if (standing !== null) throw new Error(standing);
				checkDeviceReadFolders(adding, { offered, masked: shownMasked, ...(options.device === undefined ? {} : { picked: (path: string) => folderOfferedTo(acting, path) }) });
			}
		}
		if (options.copyOf === undefined) {
			agent.readFolders =
				readFolders === undefined ? copy(storedFolders)
				: asSent !== undefined ? (sameFolders(asSent, storedFolders) ? copy(storedFolders) : asSent)
				: pinReadFolders(readFolders, storedFolders, options.pinnedReadFolders);
		}
		const marks = JSON.parse(
			JSON.stringify({
				projectId: stored === undefined ? project : stored.projectId,
				role: stored?.role,
				template: stored?.template,
				madeBy: stored?.madeBy,
				updatedAt: stored?.updatedAt,
				removedAt: stored?.removedAt,
				...options.marks,
			}),
		);
		// When it was last saved, for Update from template (3.3).
		marks.updatedAt = Date.now();
		// Its incarnation (#1756, variables.ts): kept as stored, never taken from what is sent or from the agent copied; made
		// here for a new agent of no project whose id its name alone makes, which another agent may be given after it.
		const incarnation = stored !== undefined ? stored.incarnation : copiedRules === undefined && project === undefined ? randomUUID() : undefined;
		doc.agents[id] = {
			...agent,
			...(incarnation === undefined ? {} : { incarnation }),
			commandRules: rules,
			...(variables === undefined ? {} : { variables: JSON.parse(JSON.stringify(variables)) }),
			...(everything ? { allowEverything: true as const } : {}),
			...marks,
		};
		after = copy(doc.agents[id]);
		// Every save of an agent, whichever request or tool makes it, in its own commit.
		await checkedIn((feature) => feature.agentSavingIn?.(tx, before, after));
		await within?.(tx, id);
	};
	if (options.tx !== undefined) await write(options.tx);
	else await harness.commit(write, context);
	// The agent's conversations pick up what it may now do at their next message; see syncTools.
	return { id, before, after };
}

/** Say in engine.log what the person changed of an agent's settings, by name, and nothing when nothing did (#1155). */
function logChanged(id: string, before: AgentProfile | undefined, after: AgentProfile, client: Client | undefined): void {
	const line = settingsLine(id, settingsChanged(before, after), changedBy(client), before === undefined);
	if (line !== null) log(line);
}

// ---- Rules for an agent's shell commands (rules.ts). They live on the agent, so deleting it deletes them.

const sameWords = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((word, index) => word === b[index]);

/**
 * Keep a rule, whether it was chosen in an approval or typed in the agent's settings: both pass the same checks, and a
 * folder inside a worktree pi² made is kept as the same folder of the repository's main checkout (rules.ts, `ruleFolder`).
 */
export async function addCommandRule(agentId: string, folder: string, words: string[]): Promise<CommandRule> {
	const { rule, added } = await addRule(agentId, folder, words);
	// An approval answered "rule" keeps an allowed command as `rules.add` does, and says so the same way (#1155, #1190).
	// Who answered is not known here: the hook that keeps it is given no connection, so the line says only that it was
	// answered in an approval, never that it was done in the app or from a device.
	if (added) log(settingsLine(agentId, [`allowed commands: ${listChange([], [rule], ruleKey, ruleShown)}`], BY_APPROVAL));
	return rule;
}

/** `addCommandRule`, also saying whether the rule is new: one the agent had already changes nothing. */
async function addRule(agentId: string, folder: string, words: string[]): Promise<{ rule: CommandRule; added: boolean }> {
	const refused = ruleRefusal(words);
	if (refused !== undefined) throw new Error(refused);
	const rule: CommandRule = { folder: ruleFolder(folder, await madeWorktrees(harness, context)), words: [...words], createdAt: Date.now() };
	let added = false;
	await harness.commit(async (tx) => {
		const agent = (await tx.doc(Agents)).agents[agentId];
		if (agent === undefined) throw new Error(`Unknown agent: ${agentId}`);
		const rules: CommandRule[] = JSON.parse(JSON.stringify(agent.commandRules ?? []));
		added = !rules.some((other) => sameFolder(other.folder, rule.folder) && sameWords(other.words, rule.words));
		if (!added) return;
		agent.commandRules = [...rules, rule];
	}, context);
	return { rule, added };
}

async function removeCommandRule(agentId: string, folder: string, words: string[]): Promise<void> {
	await harness.commit(async (tx) => {
		const agent = (await tx.doc(Agents)).agents[agentId];
		if (agent === undefined) throw new Error(`Unknown agent: ${agentId}`);
		const rules: CommandRule[] = JSON.parse(JSON.stringify(agent.commandRules ?? []));
		const kept = rules.filter((rule) => !(sameFolder(rule.folder, folder) && sameWords(rule.words, words)));
		if (kept.length === rules.length) throw new Error("That allowed command is already gone");
		agent.commandRules = kept;
	}, context);
}

export const agentRequests: Record<string, (params: Params, client?: Client) => Promise<unknown>> = {
	"agents.save": async (params, client) => {
		const { id, before, after } = await saveAgentAsWas(params.agent as Partial<AgentProfile> | undefined, client?.device === undefined ? {} : { device: client.device.id });
		logChanged(id, before, after, client);
		return { id };
	},
	/**
	 * Allow everything on or off for an agent (#294). The app asks the person to confirm before it turns it on. Its
	 * conversations take the change at their next message (`takeSwitch`).
	 */
	"agents.allowEverything": async (params, client) => {
		const id = text(params, "id");
		if (typeof params.on !== "boolean") throw new Error("on must be true or false");
		const on = params.on;
		let was = false;
		await harness.commit(async (tx) => {
			const agent = (await tx.doc(Agents)).agents[id];
			if (agent === undefined) throw new Error(`Unknown agent: ${id}`);
			was = agent.allowEverything === true;
			if (on) agent.allowEverything = true;
			else delete agent.allowEverything;
		}, context);
		// Turned to what it already was: nothing changed, and nothing is said.
		if (was !== on) log(settingsLine(id, [`Allow everything: ${was ? "on" : "off"} → ${on ? "on" : "off"}`], changedBy(client)));
		return {};
	},
	"agents.duplicate": async (params, client) => {
		const sourceId = text(params, "id");
		const source = agents[sourceId];
		if (source === undefined) throw new Error(`Unknown agent: ${sourceId}`);
		// A project agent's copy is in the same project (docs/projects.md, 4.2): not its orchestrator, nor made from its template.
		const { id, before, after } = await saveAgentAsWas(
			{ ...structuredClone(source), id: undefined, name: `${source.name} copy`, readFolders: undefined },
			{
				copiedRules: structuredClone(source.commandRules ?? []),
				copyOf: sourceId,
				...(client?.device === undefined ? {} : { device: client.device.id }),
				...(source.projectId === undefined ? {} : { project: source.projectId }),
			},
			// In the copy's own commit: a copy of a team's agent is put in its team there (15.3, T22).
			(tx, copyId) => checkedIn((feature) => feature.agentDuplicatingIn?.(tx, sourceId, copyId)),
		);
		logChanged(id, before, after, client);
		for (const feature of host.features) await feature.agentDuplicated?.(sourceId, id);
		return { id };
	},
	"agents.delete": async (params) => {
		const id = text(params, "id");
		if (agents[id] === undefined) throw new Error(`Unknown agent: ${id}`);
		// At least one agent of no project: the one a conversation starts with when none is named, and a template to copy
		// into a project.
		if (agents[id].projectId === undefined && Object.values(agents).filter((agent) => agent.projectId === undefined).length === 1) throw new Error("Keep at least one agent");
		// A project always has its orchestrator (docs/projects.md, 3.3).
		if (agents[id].role === "orchestrator") throw new Error(`${agents[id].name} is the project's orchestrator. Make another agent the orchestrator first.`);
		await harness.commit(async (tx) => {
			// In the delete's own commit: a lead of a team is refused, a member leaves its team (15.3).
			await checkedIn((feature) => feature.agentDeletingIn?.(tx, id));
			const doc = await tx.doc(Agents);
			const template = doc.agents[id]?.projectId === undefined;
			delete doc.agents[id];
			// Again in the commit (#1765): two deletes at once each saw another template left, and a list with no agent has the
			// starters made again at the next start.
			if (template && !Object.values(doc.agents).some((agent) => agent.projectId === undefined)) throw new Error("Keep at least one agent");
			for (const other of Object.values(doc.agents)) other.delegates = other.delegates.filter((d) => d !== id);
			// Retired in the same commit (#1765): its conversations, schedules and notes keep naming it, and a new agent made by
			// the same name must not take them over.
			if (!(doc.retired ?? []).includes(id)) doc.retired = [...(doc.retired ?? []), id];
		}, context);
		// What features keep for it outside its profile (its variables' values in the Keychain) goes only once the agent is
		// gone: a refused delete keeps both. A clean-up that fails leaves at worst a value no agent has, said in the log.
		for (const feature of host.features) {
			try {
				await feature.deletingAgent?.(id);
			} catch (error) {
				log(`agent ${id} was deleted, and what a feature kept for it outside its profile could not all be removed:`, error instanceof Error ? error.message : error);
			}
		}
		return {};
	},
	/** A rule typed in an agent's settings: `command` is its words, such as "npm test". */
	"rules.add": async (params, client) => {
		const agentId = text(params, "agentId");
		if (agents[agentId] === undefined) throw new Error(`Unknown agent: ${agentId}`);
		const folder = text(params, "folder");
		if (!isAbsolute(folder) || !(existsSync(folder) && statSync(folder).isDirectory())) throw new Error(`Not a folder: ${folder}`);
		const { rule, added } = await addRule(agentId, folder, wordsOf(text(params, "command")));
		if (added) log(settingsLine(agentId, [`allowed commands: ${listChange([], [rule], ruleKey, ruleShown)}`], changedBy(client)));
		return { rule };
	},
	"rules.remove": async (params, client) => {
		const words = params.words;
		if (!Array.isArray(words) || words.some((word) => typeof word !== "string")) throw new Error("words must be a list of words");
		const [agentId, folder] = [text(params, "agentId"), text(params, "folder")];
		await removeCommandRule(agentId, folder, words as string[]);
		log(settingsLine(agentId, [`allowed commands: ${listChange([{ folder, words: words as string[] }], [], ruleKey, ruleShown)}`], changedBy(client)));
		return {};
	},
};
