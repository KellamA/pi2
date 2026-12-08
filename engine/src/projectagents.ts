// Agents of a project, and templates (#457): docs/projects.md, 3.3 and 3.4, and the agent requests of 4.2.
//
// A project agent is an ordinary agent in `pi2.agents` with a `projectId`; a template is an agent with none, so every
// agent that exists today is a template as it stands. Saving, duplicating and deleting stay `agents.save`,
// `agents.duplicate` and `agents.delete` in agentrequests.ts, which share their checks with what this file adds through
// `engine.saveAgent`: copying a template into a project, Update from template, putting back an agent removed through a
// tool, and which agents a conversation may hand work to. Which agent a conversation runs as is `runsAs` in state.ts.
//
// Where the other files of projects meet this one:
//
// - `removeAgent(id)`, and `removeAgentIn(tx, id)` in a commit, is what `project_agents` `remove` does (changes.ts, as
//   its operation `agent.remove`); `agents.restore` and the operation `agent.restore` put an agent back.
// - `delegate` calls `admit` (projects.ts) for every start in a project, and asks first through `requireSwitch` while
//   `startAgents` is off (extensions.ts). `admit` checks it against the project's limits (projectlimits.ts).
// - A copy made by an agent (projecttools.ts, #465) is made at the baseline of 7.2 and asks for the rest; `copyTemplate`
//   here is the person's (and carrying over's, #458), which copies every setting as 3.3 says.

import { realpathSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, InboxDoc, type Tx } from "@earendil-works/pi-durable";
import { isPutAway } from "./archive.ts";
import type { Client } from "./clients.ts";
import type { Host } from "./extensions.ts";
import type { Engine, Feature, FeatureParts } from "./features.ts";
import { allProjects, checkSwitchIn, inProject, PERMISSION_CHANGED, PROJECT_ARCHIVED, type Project, projectDeleted, projectOf, switchSiteIn, type SwitchPermission } from "./projects.ts";
import { changedBy, restoredLine, settingsChanged, settingsLine } from "./settingslog.ts";
import { type AgentProfile, agentOf, Agents, Library, type Meta, runsAs } from "./state.ts";
import { folderNow, isWatcher, leadRefusal, pathOf, retainedTeamConversation, retainedTeamConversationIn, storedTeamIn, storedTeamOfAgentIn, teamName, teamOf, teamOfAgent, teamOfConversation, teamRecord, teamsOn, unavailableTeamPlacement } from "./teams.ts";
import { WorktreeStepRefused } from "./worktrees.ts";

/** What `agents.save` refuses for a project agent given a folder that is not its project's (3.3). */
export const AGENT_IN_FOLDER = "An agent of a project works in the project's folder";
/** Update from template, for a copy whose template is gone (3.3). */
export const TEMPLATE_DELETED = "The template this agent was made from has been deleted";

/**
 * The settings Update from template compares and changes: every setting a copy takes from its template but its name,
 * `cwd`, `delegates`, allowed commands, variables and Allow everything, which are the project's own (3.3). The memory
 * switch, which knowledge.ts keeps outside the profile, is compared too, as `memory`.
 */
export const TEMPLATE_SETTINGS = [
	"description",
	"color",
	"model",
	"thinkingLevel",
	"instructions",
	"access",
	"worktree",
	"setup",
	"maxTurns",
	"codeMode",
	"mcpServers",
	"files",
	"computer",
	"browser",
	"schedule",
	"toolsOff",
	"toolsOn",
	"compactionTokens",
] as const;

/** One setting Update from template would change: its value in the copy now, and in the template. */
export type TemplateChange = { setting: (typeof TEMPLATE_SETTINGS)[number] | "memory"; now: unknown; template: unknown };

/**
 * A setting as `agents.save` stores it, so an agent saved before a setting existed (the starter agents have no
 * `computer`, say) compares equal to a copy saved since, which has the default.
 */
function normal(setting: (typeof TEMPLATE_SETTINGS)[number], agent: AgentProfile): unknown {
	switch (setting) {
		case "description":
			return agent.description ?? "";
		case "color":
			return agent.color ?? "violet";
		case "model":
			return agent.model ?? null;
		case "thinkingLevel":
			return agent.thinkingLevel ?? null;
		case "instructions":
			return agent.instructions ?? "";
		case "access":
			return agent.access ?? "none";
		case "worktree":
			return agent.worktree ?? false;
		case "setup":
			return agent.setup ?? "";
		case "maxTurns":
			return agent.maxTurns ?? null;
		case "codeMode":
			return agent.codeMode ?? false;
		case "mcpServers":
			return agent.mcpServers ?? [];
		case "files":
			return agent.files ?? [];
		case "computer":
			return { enabled: agent.computer?.enabled === true, apps: agent.computer?.apps ?? [], ask: agent.computer?.ask !== false, testCopies: agent.computer?.testCopies === true };
		case "browser":
			return { enabled: agent.browser?.enabled === true, ask: agent.browser?.ask !== false };
		case "schedule":
			return { enabled: agent.schedule?.enabled === true };
		case "toolsOff":
			return agent.toolsOff ?? [];
		case "toolsOn":
			return agent.toolsOn ?? [];
		case "compactionTokens":
			return agent.compactionTokens ?? null;
	}
}

/** JSON with every object's keys in order, so two values that differ only in the order of their keys compare equal. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, inner) =>
		inner !== null && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b))) : inner,
	);
}

/** What Update from template would change in `copy`, setting by setting, in the order of `TEMPLATE_SETTINGS`. */
export function templateChanges(copy: AgentProfile, template: AgentProfile, memory?: { copy: boolean; template: boolean }): TemplateChange[] {
	const changes: TemplateChange[] = [];
	for (const setting of TEMPLATE_SETTINGS) {
		const now = normal(setting, copy);
		const then = normal(setting, template);
		if (canonical(now) !== canonical(then)) changes.push({ setting, now, template: then });
	}
	if (memory !== undefined && memory.copy !== memory.template) changes.push({ setting: "memory", now: memory.copy, template: memory.template });
	return changes;
}

/** The placement read for this offering, or in the commit that checks a start. No scope means the flat rules. */
export type DelegateScope = { projectId: string; team: string; lead: boolean; blocked: boolean; members: ReadonlyMap<string, string> };

/** The agents a conversation may hand work to, in order (3.3, 5.1, 15.5). A removed agent is offered to nobody. */
export function delegateTargets(own: AgentProfile | undefined, agents: Record<string, AgentProfile>, conversationId?: number, scope?: DelegateScope): AgentProfile[] {
	const named = (own?.delegates ?? []).map((id) => agents[id]).filter((agent): agent is AgentProfile => agent !== undefined && agent.removedAt === undefined);
	if (scope !== undefined) {
		if (scope.blocked) return [];
		const ours = (agent: AgentProfile) => agent.projectId === scope.projectId && scope.members.get(agent.id) === scope.team;
		return scope.lead
			? Object.values(agents).filter((agent) => ours(agent) && agent.removedAt === undefined && agent.id !== own?.id).sort((a, b) => a.createdAt - b.createdAt)
			: named.filter(ours);
	}
	if (projectDeleted(own?.projectId)) return [];
	const projectId = conversationId === undefined ? own?.projectId : projectOf(conversationId)?.id;
	if (projectId === undefined) return named.filter((agent) => agent.projectId === undefined);
	const project = conversationId === undefined ? undefined : inProject(conversationId);
	if (project !== undefined && project.conversation === conversationId) {
		return Object.values(agents)
			.filter((agent) => agent.projectId === project.id && agent.removedAt === undefined && agent.id !== own?.id)
			.sort((a, b) => a.createdAt - b.createdAt);
	}
	return named.filter((agent) => agent.projectId === projectId);
}

async function delegateScope(projectId: string, own: AgentProfile | undefined, agents: Record<string, AgentProfile>, conversationId?: number, tx?: Tx): Promise<DelegateScope> {
	const team = (conversationId === undefined
		? own === undefined ? undefined : await teamOfAgent(own.id, tx)
		: await teamOf(conversationId, tx)) ?? projectId;
	const standing = conversationId === undefined ? undefined : await teamOfConversation(conversationId, tx);
	const lead = standing?.current === true && standing.team === team;
	const blocked = own === undefined || own.projectId !== projectId || (standing !== undefined && !lead) || await isWatcher(team, tx);
	const members = new Map<string, string>();
	if (!blocked) {
		const candidates = lead ? Object.keys(agents) : own.delegates;
		await Promise.all(candidates.map(async (id) => {
			if (agents[id]?.projectId !== projectId || agents[id]?.removedAt !== undefined) return;
			const placed = await teamOfAgent(id, tx);
			if (placed !== undefined) members.set(id, placed);
		}));
	}
	return { projectId, team, lead, blocked, members };
}

async function retainedPreviewOff(conversationId: number, tx?: Tx): Promise<boolean> {
	const retained = tx !== undefined ? await retainedTeamConversationIn(tx, conversationId)
		: wired === undefined ? undefined : await retainedTeamConversation(conversationId, wired.engine.harness());
	return retained !== undefined && !retained.preview && (retained.lead || retained.lookOver || retained.marked);
}

/** Carry-over keeps both identities. A removed profile still has a recorded placement to check. */
export function durableProjectAgentIds(meta: Meta | undefined): string[] {
	return [meta?.projectAgentId, meta?.agentId].filter((id): id is string => id !== undefined);
}

/** The retained fences hold even when there is no live team and no team switch receipt. */
export async function delegatePlacementRefusal(projectId: string | undefined, parent: number, callers: readonly string[], target: string, chat?: number, tx?: Tx): Promise<string | undefined> {
	if (await retainedPreviewOff(parent, tx) || (chat !== undefined && await retainedPreviewOff(chat, tx))) {
		return "Teams are off. Turn on the teams preview to write to this conversation.";
	}
	if (projectId === undefined) return undefined;
	for (const caller of callers) {
		if (await unavailableTeamPlacement(projectId, caller, tx)) return PERMISSION_CHANGED;
	}
	return await unavailableTeamPlacement(projectId, target, tx) ? PERMISSION_CHANGED : undefined;
}

/** Tool offering, its agents section and the call use the same target resolver. */
export async function delegateTargetsNow(own: AgentProfile | undefined, agents: Record<string, AgentProfile>, conversationId?: number): Promise<AgentProfile[]> {
	const projectId = conversationId === undefined ? own?.projectId : projectOf(conversationId)?.id;
	try {
		if (conversationId !== undefined && await retainedPreviewOff(conversationId)) return [];
		if (projectId === undefined) return delegateTargets(own, agents, conversationId);
		if (own !== undefined && await unavailableTeamPlacement(projectId, own.id)) return [];
		const scope = await teamsOn(projectId) ? await delegateScope(projectId, own, agents, conversationId) : undefined;
		const targets = delegateTargets(own, agents, conversationId, scope);
		const kept = await Promise.all(targets.map(async (agent) => !await unavailableTeamPlacement(projectId, agent.id)));
		return targets.filter((_, i) => kept[i]);
	} catch {
		// An unreadable membership narrows the offer, not whether a conversation can be made or used.
		return [];
	}
}

/** The agent a name or id names, with the same matching for a target and a refusal. */
export function delegateAgentNamed(agents: AgentProfile[], name: string): AgentProfile | undefined {
	const wanted = name.trim();
	return agents.find((a) => a.name.toLowerCase() === wanted.toLowerCase() || a.id === wanted);
}

/** Name the other team only for an agent of this project and in a different current team. */
export async function delegateTeamHint(conversationId: number, name: string): Promise<string> {
	const projectId = projectOf(conversationId)?.id;
	if (projectId === undefined || !await teamsOn(projectId)) return "";
	const target = delegateAgentNamed(Object.values(wired?.engine.agents() ?? {}).filter((agent) => agent.projectId === projectId && agent.removedAt === undefined), name);
	if (target === undefined || await unavailableTeamPlacement(projectId, target.id)) return "";
	const team = await teamOfAgent(target.id);
	if (team === undefined || team === await teamOf(conversationId)) return "";
	const record = await teamRecord(team);
	// Piece 16 writes confirmedName; older records have only the lead's profile name.
	const nameOfTeam = record !== undefined && "confirmedName" in record && typeof record.confirmedName === "string"
		? record.confirmedName : await teamName(team);
	return ` ${target.name} belongs to the ${nameOfTeam} team: message its lead with team.`;
}

export type DelegateGate = { projectId: string; caller: string; target: string; site: string; team: string; access: string; permission?: SwitchPermission };

/** What the call is allowed to start before a switch is asked about, and again where it writes. */
async function delegateSiteIn(tx: Tx, projectId: string, parent: number, target: string, chat: number | undefined): Promise<DelegateGate> {
	const library = (await tx.doc(Library)).conversations;
	const meta = library[String(parent)];
	const agents = (await tx.doc(Agents)).agents;
	const own = agentOf(meta, agents);
	const child = chat === undefined ? undefined : library[String(chat)];
	const refused = await delegatePlacementRefusal(projectId, parent, durableProjectAgentIds(meta), target, chat, tx);
	if (refused !== undefined) throw new Error(refused);
	if (meta === undefined || own === undefined || meta.parent !== undefined || (chat !== undefined && (child?.projectId !== projectId || agentOf(child, agents)?.id !== target))) throw new Error(PERMISSION_CHANGED);
	const candidate = Object.hasOwn(agents, target) ? { [target]: agents[target]! } : {};
	const scope = await delegateScope(projectId, own, candidate, parent, tx);
	if (delegateTargets(own, candidate, parent, scope).length === 0) throw new Error(PERMISSION_CHANGED);
	return { projectId, caller: own.id, target, site: await switchSiteIn(tx, projectId, parent, own.id, scope.lead), team: scope.team, access: meta.access };
}

/** Open the same checked site before the hook asks about the switch, without changing flat starts. */
export async function delegateSwitchSite(projectId: string, parent: number, target: string, chat: number | undefined, context: Context): Promise<DelegateGate> {
	if (wired === undefined) throw new Error(PERMISSION_CHANGED);
	return wired.engine.harness().commit((tx) => delegateSiteIn(tx, projectId, parent, target, chat), context);
}

/** Recheck the same standing and the exact switch approval, including a start held by a limit. */
export async function checkDelegateIn(tx: Tx, parent: number, target: string, chat: number | undefined, call: { task: string; call: string }, gate: DelegateGate | undefined): Promise<void> {
	const library = (await tx.doc(Library)).conversations;
	const meta = library[String(parent)];
	const projectId = meta?.projectId;
	if (gate === undefined) {
		if (projectId !== undefined && await teamsOn(projectId, tx)) throw new Error(PERMISSION_CHANGED);
		const agents = (await tx.doc(Agents)).agents;
		const refused = await delegatePlacementRefusal(projectId, parent, durableProjectAgentIds(meta), target, chat, tx);
		if (refused !== undefined) throw new Error(refused);
		const child = chat === undefined ? undefined : agentOf(library[String(chat)], agents);
		if (child?.projectId !== undefined && child.id !== target && await unavailableTeamPlacement(child.projectId, child.id, tx)) throw new Error(PERMISSION_CHANGED);
		return;
	}
	if (projectId !== gate.projectId || !await teamsOn(projectId, tx)) throw new Error(PERMISSION_CHANGED);
	const now = await delegateSiteIn(tx, projectId, parent, target, chat);
	if (now.site !== gate.site || now.caller !== gate.caller || now.target !== gate.target || now.team !== gate.team || now.access !== gate.access || gate.permission === undefined) throw new Error(PERMISSION_CHANGED);
	await checkSwitchIn(tx, { ...call, conversationId: parent }, "startAgents", gate.permission);
}

/** Only the creating call's existing team receipt opts in, including on restart. */
export function delegateStartFence(gate: DelegateGate | undefined, start: {
	parent: number; target: string; child: ConversationId; madeBy: string; requestId: string;
	call: { task: string; call: string };
	commit: (edit: (tx: Tx) => Promise<string | undefined>) => Promise<string | undefined>;
	refusedIn?: (tx: Tx, reason: string) => Promise<void>;
}) {
	if (gate === undefined) return undefined;
	async function checkIn(tx: Tx): Promise<string | undefined> {
		const meta = (await tx.doc(Library)).conversations[String(start.child)];
		let reason: string;
		try {
			await checkDelegateIn(tx, start.parent, start.target, undefined, start.call, gate);
			if (!isPutAway(meta)) return undefined;
			reason = PERMISSION_CHANGED;
		} catch (error) {
			reason = error instanceof Error ? error.message : String(error);
		}
		if (meta?.madeBy === start.madeBy && !isPutAway(meta) && meta.subChatTask === undefined &&
			await tx.submissionByRequest(start.child, start.requestId) === undefined && !await hasDelegateInput(tx, start.child)) {
			meta.archivedAt = Date.now();
		}
		await start.refusedIn?.(tx, reason);
		return reason;
	}
	return { checkIn, beforeStep: async () => {
		// The worktree and setup dispatch after this short commit, not under its writer. Only input is atomic.
		const reason = await start.commit(checkIn);
		if (reason !== undefined) throw new WorktreeStepRefused(reason);
	} };
}

async function hasDelegateInput(tx: Tx, child: ConversationId): Promise<boolean> {
	if ((await tx.doc(InboxDoc, child)).items.some((item) => item.mode !== "write")) return true;
	let cursor;
	do {
		const page = await tx.scanEntries({ conversationId: child }, 32, cursor);
		if (page.items.some((entry) => entry.model?.some((message) => message.role === "user"))) return true;
		cursor = page.next;
	} while (cursor !== undefined);
	return false;
}

/** Creation order, with removed agents after all agents still in use (15.5 and the flat tool). */
export function projectAgentOrder(a: AgentProfile, b: AgentProfile): number {
	return Number(a.removedAt !== undefined) - Number(b.removedAt !== undefined) || a.createdAt - b.createdAt;
}

/** Current standing for project_agents (15.5). Undefined is the flat tool, not top-team standing. */
export async function projectAgentsTeam(project: Project, conversation: number, meta: Meta | undefined, agentId: string, tx?: Tx): Promise<string | undefined> {
	if (await retainedPreviewOff(conversation, tx)) throw new Error("Teams are off. Turn on the teams preview to write to this conversation.");
	for (const id of durableProjectAgentIds(meta)) {
		if (await unavailableTeamPlacement(project.id, id, tx)) throw new Error(PERMISSION_CHANGED);
	}
	if (!await teamsOn(project.id, tx)) return undefined;
	const standing = await teamOfConversation(conversation, tx);
	if (meta?.projectId !== project.id || meta.parent !== undefined || isPutAway(meta) || !standing?.current || await teamOf(conversation, tx) !== standing.team) throw new Error(PERMISSION_CHANGED);
	if (tx !== undefined && runsAs(meta, (await tx.doc(Agents)).agents) !== agentId) throw new Error(PERMISSION_CHANGED);
	const readTeam = (id: string) => tx === undefined ? teamRecord(id) : storedTeamIn(tx, id);
	const team = standing.team;
	const lead = team === project.id ? project.orchestratorId : (await readTeam(team))?.lead;
	const path = await pathOf(team, tx);
	if (lead !== agentId || path[0] !== project.id || await isWatcher(team, tx)) throw new Error(PERMISSION_CHANGED);
	for (const id of path.slice(1)) {
		const row = await readTeam(id);
		if (row?.projectId !== project.id || row.paused !== undefined || row.removedAt !== undefined) throw new Error(PERMISSION_CHANGED);
	}
	return team;
}

/** Kept placements are checked independently of the preview. Current membership uses no conversation pin. */
export async function onProjectAgentsTeam(project: string, agent: string, team: string | undefined, tx?: Tx): Promise<boolean> {
	if (await unavailableTeamPlacement(project, agent, tx)) return false;
	if (team === undefined) return true;
	return tx === undefined ? await teamOfAgent(agent) === team : (await storedTeamOfAgentIn(tx, project, agent) ?? project) === team;
}

/** The tool must never edit a standing lead, even one outside the calling team. */
export async function projectAgentLeadRefusal(agent: AgentProfile, tx: Tx, top: boolean): Promise<string | undefined> {
	const refused = await leadRefusal(tx, agent.id);
	if (refused === undefined && !top) return undefined;
	if (refused !== undefined && !refused.endsWith(" leads a team: remove its team first.")) return refused;
	return `${agent.name} leads a team: only the person changes or removes a lead.`;
}

/** A team's folder, including one inherited from above. No override for a flat project or an unavailable placement. */
export async function projectAgentTeamFolder(projectId: string, agentId: string, tx?: Tx): Promise<string | null | undefined> {
	if (!await teamsOn(projectId, tx) || await unavailableTeamPlacement(projectId, agentId, tx)) return undefined;
	const team = await teamOfAgent(agentId, tx);
	return team === undefined || team === projectId ? undefined : folderNow(team, tx);
}

/** The folder a project agent works in (3.3, 15.14). As before, a folder that has gone since is kept. */
export function projectAgentFolder(projectId: string, given: unknown, folder = allProjects()[projectId]?.folder ?? null): string | null {
	if (given === undefined || given === folder) return folder;
	if (typeof given === "string" && folder !== null) {
		try {
			if (realpathSync.native(given) === folder) return folder;
		} catch {
			// Not a folder at all: not the project's either.
		}
	}
	throw new Error(AGENT_IN_FOLDER);
}

/** The engine's host and engine, once the feature is made: for `removeAgent`, which a tool calls (#465). */
let wired: { host: Host; engine: Engine } | undefined;

/**
 * Remove a project agent through a tool (5.2, 3.12): kept whole, its variables' values in the Keychain, offered to
 * nobody, listed as removed, and put back by `agents.restore`. Refuses the orchestrator, and an agent working now. #465's
 * `project_agents` `remove` calls it, as the operation `agent.remove`; nothing does before.
 */
export async function removeAgent(id: string): Promise<void> {
	if (wired === undefined) throw new Error("The project agents feature is not running");
	const { engine } = wired;
	await engine.harness().commit((tx) => removeAgentIn(tx, id), engine.context());
}

/**
 * `removeAgent` in the caller's commit `tx`, with the same checks, the agent read from that commit: the operation
 * `agent.remove` (changes.ts), whose callers check the project in the commit as well.
 */
export async function removeAgentIn(tx: Tx, id: string): Promise<void> {
	if (wired === undefined) throw new Error("The project agents feature is not running");
	const { host } = wired;
	const agents = (await tx.doc(Agents)).agents;
	const agent = agents[id];
	if (agent?.projectId === undefined || agent.removedAt !== undefined) throw new Error(`Unknown agent: ${id}`);
	const project = allProjects()[agent.projectId];
	if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${agent.projectId}`);
	if (project.archivedAt !== undefined) throw new Error(PROJECT_ARCHIVED);
	const leads = await projectAgentLeadRefusal(agent, tx, agent.role === "orchestrator" && await teamsOn(project.id, tx));
	if (leads !== undefined) throw new Error(leads);
	if (agent.role === "orchestrator") throw new Error(`${agent.name} is the project's orchestrator. Make another agent the orchestrator first.`);
	const working = Object.entries(host.conversations()).find(([key, meta]) => meta.deleted !== true && agentOf(meta, agents)?.id === id && host.working(Number(key)));
	if (working !== undefined) {
		throw new Error(`${agent.name} is working on ${working[1].parent === undefined ? "conversation" : "sub-chat"} ${working[0]}. Wait for it, or ask the person to stop it.`);
	}
	agent.removedAt = Date.now();
}

export const projectAgents: Feature = (host, engine) => {
	wired = { host, engine };

	/**
	 * The line engine.log keeps for an agent the person made, with what it may reach, as for a new agent (#1190,
	 * settingslog.ts): a copy of a template, or one made from settings. `saveAgent` answers only its id.
	 */
	const logMade = (id: string, client: Client | undefined): void => {
		const agent = engine.agents()[id];
		const line = agent === undefined ? null : settingsLine(id, settingsChanged(undefined, agent), changedBy(client), true);
		if (line !== null) engine.log(line);
	};

	/** A project that exists and was not deleted; for a change, one not archived either (4.1). */
	const projectFor = (value: unknown, changing: boolean): Project => {
		const project = typeof value === "string" ? allProjects()[value] : undefined;
		if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${String(value)}`);
		if (changing && project.archivedAt !== undefined) throw new Error(PROJECT_ARCHIVED);
		return project;
	};
	/** An agent of a project, not removed, by the id a request gives (4.1). */
	const projectAgent = (value: unknown): AgentProfile => {
		const agent = typeof value === "string" ? engine.agents()[value] : undefined;
		if (agent?.projectId === undefined || agent.removedAt !== undefined) throw new Error(`Unknown agent: ${String(value)}`);
		return agent;
	};

	/**
	 * The memory switch, which knowledge.ts keeps outside the profile: read from the `memory` event it sends and set
	 * through its own request, so that this file needs nothing more of it while #461 changes it.
	 */
	const memoryFeature = (): FeatureParts | undefined => host.features.find((feature) => feature.handlers?.["memory.setEnabled"] !== undefined);
	const memoryOn = (agentId: string): boolean => {
		const event = memoryFeature()?.greeting?.().find((each) => (each as { event?: unknown }).event === "memory") as { agents?: Record<string, { enabled?: boolean }> } | undefined;
		return event?.agents?.[agentId]?.enabled === true;
	};

	/**
	 * Copy template `templateId` into `project` (3.3), by the person (or by carrying over, #458): through the same path as
	 * `agents.duplicate`, but into the project, with its folder, the template it came from, its `delegates` mapped to the
	 * project's copies of the templates they name (one with none is left out), and every allowed command. The memory
	 * switch and the variables' names are copied by the features that keep them, as for a duplicate; Allow everything and
	 * the variables' values are not. No conversation, schedule or worktree is copied.
	 */
	const copyTemplate = async (project: Project, templateId: unknown): Promise<{ id: string }> => {
		const agents = engine.agents();
		const template = typeof templateId === "string" ? agents[templateId] : undefined;
		if (template === undefined || template.projectId !== undefined) throw new Error(`Unknown agent: ${String(templateId)}`);
		const copyOf = (id: string) =>
			Object.values(agents)
				.filter((agent) => agent.projectId === project.id && agent.template?.id === id)
				.sort((a, b) => a.createdAt - b.createdAt)[0]?.id;
		const delegates = template.delegates.map(copyOf).filter((id): id is string => id !== undefined);
		const now = Date.now();
		const { id } = await engine.saveAgent(
			{ ...structuredClone(template), id: undefined, cwd: project.folder, delegates, readFolders: undefined },
			{
				copiedRules: structuredClone(template.commandRules ?? []),
				project: project.id,
				marks: { template: { id: template.id, copiedAt: now, templateUpdatedAt: template.updatedAt ?? template.createdAt } },
			},
		);
		for (const feature of host.features) await feature.agentDuplicated?.(template.id, id);
		return { id };
	};

	return {
		handlers: {
			/**
			 * `{ projectId, template?, agent? }`: an agent of the project, a copy of `template` or made from `agent` (the
			 * fields `agents.save` takes), with the same checks as `agents.save`. Answers `{ id }`.
			 */
			"projects.addAgent": async (params, connection) => {
				const project = projectFor(params.projectId, true);
				if (params.template !== undefined && params.agent !== undefined) throw new Error("Give a template to copy, or the agent's settings, not both");
				let id: string;
				if (params.template !== undefined) ({ id } = await copyTemplate(project, params.template));
				else {
					if (params.agent === null || typeof params.agent !== "object" || Array.isArray(params.agent)) throw new Error("agent must be the agent's settings, or give a template to copy");
					({ id } = await engine.saveAgent({ ...(params.agent as Partial<AgentProfile>), id: undefined }, { project: project.id, ...((connection as Client | undefined)?.device === undefined ? {} : { device: (connection as Client).device!.id }) }));
				}
				logMade(id, connection as Client | undefined);
				return { id };
			},
			/** `{ id }`: put back a project agent removed through a tool. Nothing to do for one not removed. */
			"agents.restore": async (params, connection) => {
				const agent = typeof params.id === "string" ? engine.agents()[params.id] : undefined;
				if (agent?.projectId === undefined) throw new Error(`Unknown agent: ${String(params.id)}`);
				projectFor(agent.projectId, true);
				if (agent.removedAt === undefined) return {};
				await engine.harness().commit(async (tx) => void delete (await tx.doc(Agents)).agents[agent.id]?.removedAt, engine.context());
				// Its reach comes back with it, said as it is for a new agent (#1190, settingslog.ts).
				engine.log(restoredLine(agent.id, agent, changedBy(connection as Client | undefined)));
				return {};
			},
			/**
			 * `{ id, apply }`: what Update from template would change in a copy, setting by setting, and with `apply: true`,
			 * changes it, through `agents.save`'s checks, and notes when the copy was brought up to date. With `apply` false
			 * or absent it changes nothing, and is allowed in an archived project.
			 */
			"agents.updateFromTemplate": async (params, connection) => {
				if (params.apply !== undefined && typeof params.apply !== "boolean") throw new Error("apply must be true or false");
				const copy = projectAgent(params.id);
				projectFor(copy.projectId, params.apply === true);
				if (copy.template === undefined) throw new Error(`${copy.name} was not made from a template`);
				const template = engine.agents()[copy.template.id];
				if (template === undefined || template.projectId !== undefined) throw new Error(TEMPLATE_DELETED);
				const memory = { copy: memoryOn(copy.id), template: memoryOn(template.id) };
				const changes = templateChanges(copy, template, memoryFeature() === undefined ? undefined : memory);
				if (params.apply !== true) return { changes, applied: false };
				const settings = Object.fromEntries(changes.filter((change) => change.setting !== "memory").map((change) => [change.setting, structuredClone(change.template)]));
				const now = Date.now();
				const before = structuredClone(copy);
				await engine.saveAgent(
					{ ...settings, id: copy.id, name: copy.name },
					{ marks: { template: { id: template.id, copiedAt: now, templateUpdatedAt: template.updatedAt ?? template.createdAt } } },
				);
				const switchChanged = memory.copy !== memory.template && memoryFeature() !== undefined;
				if (switchChanged) {
					// Called unbound, as every handler is (#1131), and with no connection: this request writes one line for everything
					// it changed, the memory switch among it, and a handler given no connection writes none of its own (#1190).
					const setEnabled = memoryFeature()?.handlers?.["memory.setEnabled"];
					await setEnabled?.({ agentId: copy.id, enabled: memory.template });
				}
				// One line for everything this request changed, the memory switch with the rest (#1190, settingslog.ts).
				const after = engine.agents()[copy.id];
				const parts = after === undefined ? [] : settingsChanged(before, after, switchChanged ? { before: memory.copy, after: memory.template } : undefined);
				const line = settingsLine(copy.id, parts, changedBy(connection as Client | undefined));
				if (line !== null) engine.log(line);
				return { changes, applied: true };
			},
		},
	};
};
