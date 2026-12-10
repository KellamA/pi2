// Watcher policy (projects.md 15.9). Not installed until the delivery and provenance fences are ready.

import type { Context } from "@earendil-works/chord/context";
import { type DocumentReader, hook, type HookApi, type ToolHookCall, ToolTask, type Tx } from "@earendil-works/pi-durable";
import { wireReadOnlyApprovalCheck } from "./extensions.ts";
import type { Feature } from "./features.ts";
import { McpServers, type McpToolReceipt } from "./mcp.ts";
import { Projects, type Project } from "./projects.ts";
import { Agents, type AgentProfile } from "./state.ts";
import {
	type ProjectTeams,
	recordOutsideTextIn,
	type RetainedConversation,
	retainedTeamConversation,
	retainedTeamConversationIn,
	storedProjectTeamsIn,
	storedTeamIn,
	type Team,
	Teams,
	type TeamsDoc,
	wireTeamCheck,
	wireTeamRow,
	wireTopCheck,
	wireWatcher,
} from "./teams.ts";
import { wakeKind, type WakeUp, Wakeups } from "./wakeups.ts";

export type WatcherFacts = {
	readonly teamsOn: boolean;
	readonly wakeups: readonly { on: boolean; tell: "fired" | "found"; carriesOutsideText?: boolean }[];
	readonly mcpServers: readonly string[];
	readonly ownData?: Readonly<Record<string, number>>;
	readonly currentConversation: number | null;
	readonly outsideTextIn?: readonly number[];
};

/** Reasons for the current lead to be a watcher. An empty list means it isn't one, not that its history is safe. */
export function watcherReasons({ teamsOn, wakeups, mcpServers, ownData = {}, currentConversation, outsideTextIn }: WatcherFacts): readonly string[] {
	if (!teamsOn) return [];
	// One fixed sentence per kind of reason; the row must not quote any source or agent-supplied words.
	const why: string[] = [];
	if (wakeups.some((wake) => wake.on && wake.tell === "found" && wake.carriesOutsideText === true)) {
		why.push("A wake-up gives this lead text from outside the project.");
	}
	if (mcpServers.some((server) => !Object.hasOwn(ownData, server))) {
		why.push("A tool server can give this lead text from outside the project.");
	}
	if (currentConversation !== null && outsideTextIn?.includes(currentConversation)) {
		why.push("This conversation has already received text from outside the project.");
	}
	return why;
}

const builtins = new Set(["work", "propose", "team", "needs_you"]);

/**
 * Narrow resolved names for a watcher, never add to them. `tools` is the live MCP catalogue for this lead's configured
 * servers alone, using their registered tool names. Callers still check standing, action, scope and dispatch identity.
 */
export function watcherToolNames(
	names: readonly string[],
	allowed: ReadonlySet<string>,
	tools: readonly { name: string; readOnly?: boolean }[],
): ReadonlySet<string> {
	const readOnly = new Set(tools.filter((tool) => tool.readOnly === true).map((tool) => tool.name));
	return new Set(names.filter((name) => builtins.has(name) || (name.startsWith("mcp__") && allowed.has(name) && readOnly.has(name))));
}

const CHECK_FAILED = "pi² could not check this conversation's watcher tools.";
const PREVIEW_OFF = "Teams are off. Turn on the teams preview to write to this conversation.";
const FORK = "This conversation holds text from outside the project, so it cannot be forked: a fork would read it with tools.";
const WORK = "A watcher only lists and shows its lead's work: propose an item with propose.";
const REPORT = "A watcher only reports, to the person: use team with report.";
const treeRefusal = (name: string) => `${name} is a watcher: it can have no agents or leads under it.`;
const sourceWords = (name: string) => `This brings in outside text, which would make ${name} a watcher, with no shell and no workers. Make a watcher of its own instead.`;
const mcpRefusal = (tool: string, name: string) => `${tool} is not one of the read-only tools the person allowed ${name}.`;
const topSourceWords = (name: string, server: string) => `${name} has the tool server ${server}, which brings in outside text: say on the Mac that it reads only your data, or take it from ${name}, before making a lead.`;

const record = <T>(value: Record<string, T>): Record<string, T> => {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(CHECK_FAILED);
	return value;
};
const own = <T>(map: Record<string, T>, key: string): T | undefined => Object.hasOwn(map, key) ? map[key] : undefined;
const stringList = (values: string[] | undefined): string[] => {
	if (values === undefined) return [];
	if (!Array.isArray(values) || values.some((v) => typeof v !== "string")) throw new Error(CHECK_FAILED);
	return values;
};
const serversOf = (agent: AgentProfile) => stringList(agent.mcpServers);
const firstSource = (agent: AgentProfile, ownData: TeamsDoc["ownData"]) => serversOf(agent).find((id) => !Object.hasOwn(ownData === undefined ? {} : record(ownData), id));
type ServerName = (serverId: string) => string | undefined;
function topSourceRefusal(agent: AgentProfile, ownData: TeamsDoc["ownData"], serverName?: ServerName): string | undefined {
	const source = firstSource(agent, ownData);
	return source === undefined ? undefined : topSourceWords(agent.name, serverName?.(source) ?? source);
}

/** Walk only stored live records that reach the top. A pin is never part of this decision. */
function liveTeams(projectId: string, entry: ProjectTeams): Team[] {
	const teams = record(entry.teams);
	return Object.entries(teams).flatMap(([id, team]) => {
		const seen = new Set<string>();
		for (let key = id; key !== projectId;) {
			const parent = own(teams, key);
			if (parent === undefined || parent.removedAt !== undefined) return [];
			if (parent.id !== key || parent.projectId !== projectId || typeof parent.above !== "string" || seen.has(key)) throw new Error(CHECK_FAILED);
			seen.add(key);
			key = parent.above;
		}
		return [team];
	});
}

function whyOf(agent: AgentProfile, team: Team | undefined, projectId: string, doc: TeamsDoc, wakeups: readonly WakeUp[], marked = false) {
	if (team?.outsideTextIn !== undefined && (!Array.isArray(team.outsideTextIn) || !team.outsideTextIn.every(Number.isSafeInteger))) throw new Error(CHECK_FAILED);
	return watcherReasons({
		teamsOn: true,
		wakeups: wakeups.filter((wake) => wake.projectId === projectId && wake.team === (team?.id ?? projectId)).map((wake) => ({
			on: wake.on, tell: wake.tell, carriesOutsideText: wakeKind(wake.kind)?.carriesOutsideText === true,
		})),
		mcpServers: serversOf(agent), ownData: doc.ownData === undefined ? undefined : record(doc.ownData),
		currentConversation: team?.conversation ?? null,
		outsideTextIn: marked && team?.conversation != null ? [team.conversation] : team?.outsideTextIn,
	});
}

const hasUnder = (team: Team, entry: ProjectTeams, live: readonly Team[]) =>
	live.some((other) => other.above === team.id) || Object.entries(record(entry.members)).some(([agent, id]) => agent !== team.lead && id === team.id);

/** Called in the admission or placement commit, not as a follow-up to delivering the text. */
export async function markOutsideText(tx: Tx, teamId: string, conversationId: number): Promise<void> {
	if (!await recordOutsideTextIn(tx, teamId, conversationId)) throw new Error(CHECK_FAILED);
}

/** Check a prospective source (wake-up or own-data setting), in the commit that would give it to the lead. */
export async function sourceRefusal(tx: Tx, teamId: string, serverName?: ServerName): Promise<string | undefined> {
	const team = await storedTeamIn(tx, teamId);
	const projectId = team?.projectId ?? teamId;
	const { preview, entry } = await storedProjectTeamsIn(tx, projectId);
	if (!preview || entry === undefined) return undefined;
	const live = liveTeams(projectId, entry);
	if (team === undefined) {
		// Clearing ownData is also a source change for an orchestrator. The caller supplies the draft declaration.
		if (live.length === 0) return undefined;
		const top = own((await tx.doc(Projects)).projects, projectId)?.orchestratorId;
		const agent = top === undefined ? undefined : own((await tx.doc(Agents)).agents, top);
		if (agent === undefined) return CHECK_FAILED;
		return topSourceRefusal(agent, (await tx.doc(Teams) as TeamsDoc).ownData, serverName);
	}
	if (!live.some((one) => one.id === teamId) || !hasUnder(team, entry, live)) return undefined;
	const agent = own((await tx.doc(Agents)).agents, team.lead);
	return agent === undefined ? CHECK_FAILED : sourceWords(agent.name);
}

type Facts = { doc: TeamsDoc; projects: Record<string, Project>; agents: Record<string, AgentProfile>; wakes: readonly WakeUp[] };
type Position = { project: Project; team?: Team };
type ConversationPosition = Position & { current: boolean };
type Site = ConversationPosition & { agent: AgentProfile };

function* positions(facts: Pick<Facts, "doc" | "projects">): Generator<Position> {
	if (facts.doc.preview?.on !== true) return;
	for (const [id, entry] of Object.entries(record(facts.doc.projects))) {
		const project = own(facts.projects, id);
		if (project === undefined || project.deletedAt !== undefined) continue;
		const live = liveTeams(id, entry);
		if (live.length === 0) continue;
		for (const team of [undefined, ...live]) yield { project, team };
	}
}

function leadIn(facts: Facts, { project, team }: Position): AgentProfile {
	const agent = own(facts.agents, team?.lead ?? project.orchestratorId);
	if (agent === undefined || agent.projectId !== project.id || agent.removedAt !== undefined) throw new Error(CHECK_FAILED);
	return agent;
}

function conversationPosition(facts: Pick<Facts, "doc" | "projects">, id: number): ConversationPosition | undefined {
	let match: ConversationPosition | undefined;
	for (const site of positions(facts)) {
		const current = (site.team === undefined ? site.project.conversation : site.team.conversation) === id;
		if (!current && !(site.team?.earlier ?? site.project.earlier).includes(id)) continue;
		if (match !== undefined) throw new Error(CHECK_FAILED);
		match = { ...site, current };
	}
	return match;
}

function conversationSite(facts: Facts, id: number): Site | undefined {
	const position = conversationPosition(facts, id);
	return position === undefined ? undefined : { ...position, agent: leadIn(facts, position) };
}

const scope = (facts: Facts, id: number, retained: RetainedConversation) => {
	if (!retained.preview || facts.doc.preview?.on !== true) return retained.lead || retained.marked || retained.lookOver ? { block: PREVIEW_OFF } : {};
	const site = conversationSite(facts, id);
	if (site?.current !== true) return retained.marked || retained.lead ? { block: CHECK_FAILED } : {};
	if (retained.marked && site.team === undefined) return { block: CHECK_FAILED };
	return { site, watching: whyOf(site.agent, site.team, site.project.id, facts.doc, facts.wakes, retained.marked).length > 0 };
};

const emptyDoc: TeamsDoc = { projects: {} };
const emptyFacts = { projects: {}, agents: {}, wakes: [] };

async function committedFacts(read: DocumentReader, context: Context): Promise<Facts> {
	const stored = await read.snapshot(Teams, context) as TeamsDoc | undefined;
	const doc = stored === undefined ? emptyDoc : stored;
	record(doc.projects);
	if (doc.preview !== undefined && typeof doc.preview?.on !== "boolean") throw new Error(CHECK_FAILED);
	if (doc.preview?.on !== true) return { doc, ...emptyFacts };
	const [projects, agents, wakes] = await Promise.all([read.snapshot(Projects, context), read.snapshot(Agents, context), read.snapshot(Wakeups, context)]);
	return {
		doc, projects: record(projects?.projects ?? {}) as Record<string, Project>,
		agents: record(agents?.agents ?? {}) as Record<string, AgentProfile>, wakes: Object.values(record(wakes?.items ?? {})) as WakeUp[],
	};
}

async function factsIn(tx: Tx, conversationId?: number): Promise<Facts> {
	const doc = await tx.doc(Teams) as TeamsDoc;
	const projects = (await tx.doc(Projects)).projects as Record<string, Project>;
	// Do not open the wake-up document just for an own or flat conversation with no possible watcher standing.
	if (conversationId !== undefined && conversationPosition({ doc, projects }, conversationId) === undefined) return { ...emptyFacts, doc, projects };
	return { doc, projects, agents: (await tx.doc(Agents)).agents as Record<string, AgentProfile>, wakes: Object.values((await tx.doc(Wakeups)).items) as WakeUp[] };
}

/** Inert until installed: contract checks, connected tool identity, and the last gate before MCP dispatch. */
export const watchers: Feature = (host, engine) => {
	const servers = McpServers.forHome(engine.home);
	const selected = (site: Site, name: string): McpToolReceipt | undefined => {
		if (!stringList(site.team?.watcherTools).includes(name)) return undefined;
		const matching = servers?.toolReceipts().filter((tool) => tool.name === name) ?? [];
		const tool = matching.length === 1 ? matching[0] : undefined;
		return tool?.readOnly === true && serversOf(site.agent).includes(tool.serverId) ? tool : undefined;
	};
	const serverName: ServerName = (id) => servers?.list().find((one) => one.id === id)?.name;
	const topRefusal = async (tx: Tx, projectId: string, agentId: string) => {
		const { preview, entry } = await storedProjectTeamsIn(tx, projectId);
		if (!preview || entry === undefined || liveTeams(projectId, entry).length === 0) return undefined;
		const agent = own((await tx.doc(Agents)).agents, agentId);
		return agent === undefined ? CHECK_FAILED : topSourceRefusal(agent, (await tx.doc(Teams) as TeamsDoc).ownData, serverName);
	};
	wireWatcher(async (teamId, tx) => {
		// The teams store is live before any team can have standing. Do not make a document for a flat project.
		if (tx !== undefined && !(await storedProjectTeamsIn(tx, teamId)).preview) return false;
		const facts = tx === undefined ? await committedFacts(engine.harness(), engine.context()) : await factsIn(tx);
		for (const site of positions(facts)) {
			const { project, team } = site;
			if ((team?.id ?? project.id) === teamId) return whyOf(leadIn(facts, site), team, project.id, facts.doc, facts.wakes).length > 0;
		}
		return false;
	});
	wireTopCheck(topRefusal);
	wireTeamCheck(async (tx, projectId) => {
		const { preview, entry } = await storedProjectTeamsIn(tx, projectId);
		if (!preview || entry === undefined) return undefined;
		const project = own((await tx.doc(Projects)).projects, projectId);
		if (project === undefined) return CHECK_FAILED;
		const refused = await topRefusal(tx, projectId, project.orchestratorId);
		if (refused !== undefined) return refused;
		const live = liveTeams(projectId, entry);
		if (!live.some((team) => hasUnder(team, entry, live))) return undefined;
		const facts = await factsIn(tx);
		for (const team of live) {
			if (!hasUnder(team, entry, live)) continue;
			const agent = own(facts.agents, team.lead);
			if (agent === undefined) return CHECK_FAILED;
			if (whyOf(agent, team, projectId, facts.doc, facts.wakes).length > 0) return treeRefusal(agent.name);
		}
		return undefined;
	});

	// Row fillers can also run on the session's commit line. A fresh snapshot there could wait on that same line.
	// Keep a display-only copy of the published facts; decisions below never depend on it.
	let rowFacts: Facts | undefined, refresh = 0;
	const announce = wireTeamRow("watcher", (team) => {
		try {
			if (rowFacts?.doc.preview?.on !== true) return null;
			const agent = own(rowFacts.agents, team.lead);
			if (agent === undefined) return null;
			const why = whyOf(agent, team, team.projectId, rowFacts.doc, rowFacts.wakes);
			return why.length === 0 ? null : { why };
		} catch { return null; }
	});
	const refreshRows = async () => {
		const read = ++refresh;
		const facts = await committedFacts(engine.harness(), engine.context());
		if (read !== refresh) return;
		rowFacts = facts;
		announce();
	};

	// HookApi and DocumentReader expose no read-only transaction. Bracket the reads with the session's synchronous
	// publication stamp: even an A → B → A change to a policy document invalidates the sample. A second drift closes it.
	let policyRevision: number | undefined;
	const policyKinds = new Set([Teams.definition.kind, Projects.definition.kind, Agents.definition.kind, Wakeups.definition.kind]);
	const committedScope = async (id: number, read: DocumentReader, context: Context) => {
		for (let attempt = 0; attempt < 2; attempt++) {
			const revision = policyRevision;
			if (revision === undefined) break;
			const facts = await committedFacts(read, context);
			const retained = await retainedTeamConversation(id, read);
			if (revision === policyRevision) return scope(facts, id, retained);
		}
		throw new Error(CHECK_FAILED);
	};

	const checked = new Map<string, { callId: string; team: string; receipt: McpToolReceipt }>();
	const checkedCall = (call: ToolHookCall, api: HookApi) => {
		const prior = checked.get(String(api.taskId));
		return prior?.callId === call.id && prior.receipt.name === call.name;
	};
	wireReadOnlyApprovalCheck(host, checkedCall);
	const refusal = async (call: ToolHookCall, api: HookApi, context: Context, bind: boolean) => {
		try {
			const id = Number(api.conversationId);
			const { block, site, watching } = await committedScope(id, api, context);
			if (block !== undefined) return block;
			const prior = checked.get(String(api.taskId));
			if (site === undefined || !watching) return prior === undefined ? undefined : CHECK_FAILED;
			const action = (call.arguments as { action?: unknown } | undefined)?.action;
			if (call.name === "work") return action === "list" || action === "show" ? undefined : WORK;
			if (call.name === "team") return action === "report" ? undefined : REPORT;
			if (call.name === "propose") return undefined;
			if (call.name === "needs_you" && typeof action === "string" && ["ask", "withdraw", "list"].includes(action.trim().toLowerCase())) return undefined;
			if (call.name.startsWith("mcp__")) {
				const receipt = selected(site, call.name);
				if (receipt === undefined || site.team === undefined || (prior !== undefined && (prior.receipt !== receipt || prior.team !== site.team.id || prior.callId !== call.id))) return mcpRefusal(call.name, site.agent.name);
				if (bind) checked.set(String(api.taskId), { callId: call.id, team: site.team.id, receipt });
				return undefined;
			}
			return `${call.name} is not open to ${site.agent.name}: it reads text from outside the project, so pi² lets it only list and show its lead's work, propose, report to the person and ask the person.`;
		} catch { return CHECK_FAILED; }
	};
	servers?.wireBeforeDispatch(async (receipt, api, context) => {
		try {
			const prior = checked.get(String(api.taskId));
			const id = Number(api.conversationId);
			return await api.commit(async (tx) => {
				const retained = await retainedTeamConversationIn(tx, id);
				const facts = retained.preview ? await factsIn(tx, id) : { doc: emptyDoc, ...emptyFacts };
				const { block, site, watching } = scope(facts, id, retained);
				if (block !== undefined) throw new DispatchRefusal(block);
				if (site === undefined) {
					if (prior !== undefined) throw new DispatchRefusal(CHECK_FAILED);
					return undefined;
				}
				const denied = mcpRefusal(receipt.name, site.agent.name);
				// Empty watcher reasons do not authorize a registration left over from an earlier agent configuration.
				if (!serversOf(site.agent).includes(receipt.serverId)) throw new DispatchRefusal(denied);
				const ownData = Object.hasOwn(facts.doc.ownData ?? {}, receipt.serverId);
				if (!watching && ownData) {
					if (prior !== undefined) throw new DispatchRefusal(CHECK_FAILED);
					return undefined;
				}
				if (site.team === undefined || prior?.callId !== api.callId || prior.team !== site.team.id || prior.receipt !== receipt || selected(site, receipt.name) !== receipt) throw new DispatchRefusal(denied);
				if (!ownData) await markOutsideText(tx, site.team.id, id);
				return denied;
			}, context);
		} catch (error) {
			// Only fixed or confirmed watcher refusals at this boundary; storage diagnostics are not model input.
			if (error instanceof DispatchRefusal) throw error;
			throw new Error(CHECK_FAILED);
		}
	});

	return {
		start: async () => {
			policyRevision = 0;
			engine.harness().observeCommits({
				advance: ({ changes }) => {
					if (policyRevision !== undefined && changes.some((one) => (one.type === "document" || one.type === "document.copy") && policyKinds.has(one.record.kind))) {
						policyRevision++;
						void refreshRows().catch(() => engine.log(CHECK_FAILED));
					}
				},
				end: () => { policyRevision = undefined; },
			});
			await refreshRows();
		},
		narrowTools: async (names, id, read) => {
			try {
				const { block, site, watching } = await committedScope(id, read, engine.context());
				if (block !== undefined) return new Set();
				if (site === undefined || !watching) return undefined;
				const tools = names.flatMap((name) => selected(site, name) ?? []);
				return watcherToolNames(names, new Set(tools.map((tool) => tool.name)), tools);
			} catch { return new Set(); }
		},
		forkRefusalIn: async (tx, id) => {
			try {
				const retained = await retainedTeamConversationIn(tx, id);
				if (!retained.preview) return retained.lead || retained.lookOver || retained.marked ? PREVIEW_OFF : undefined;
				if (retained.marked) return FORK;
				const facts = await factsIn(tx, id);
				const site = conversationSite(facts, id);
				if (site !== undefined && whyOf(site.agent, site.team, site.project.id, facts.doc, facts.wakes).length > 0) return FORK;
				return undefined;
			} catch { return CHECK_FAILED; }
		},
		agentSavingIn: async (tx, before, after) => {
			const previous = before === undefined ? [] : serversOf(before);
			if (after.projectId === undefined || !serversOf(after).some((id) => !previous.includes(id))) return undefined;
			const { preview, entry } = await storedProjectTeamsIn(tx, after.projectId);
			if (!preview || entry === undefined) return undefined;
			const project = own((await tx.doc(Projects)).projects, after.projectId);
			if (project?.orchestratorId === after.id) return topRefusal(tx, after.projectId, after.id);
			const team = liveTeams(after.projectId, entry).find((one) => one.lead === after.id);
			if (team === undefined || firstSource(after, (await tx.doc(Teams) as TeamsDoc).ownData) === undefined) return undefined;
			return sourceRefusal(tx, team.id);
		},
		hooks: [hook(ToolTask, {
			beforeTool: async (call, api, context) => {
				const block = await refusal(call, api, context, true);
				return block === undefined ? undefined : { block };
			},
			afterTool: async (call, result, api, context) => {
				checked.delete(String(api.taskId));
				if (!result.diagnostics?.some((diagnostic) => diagnostic.code === "tool_unavailable")) return undefined;
				const message = await refusal(call, api, context, false);
				if (message === undefined) return undefined;
				return { ...result, diagnostics: result.diagnostics.map((diagnostic) => diagnostic.code === "tool_unavailable" ? { ...diagnostic, message } : diagnostic) };
			},
		})],
	};
};

class DispatchRefusal extends Error {}
