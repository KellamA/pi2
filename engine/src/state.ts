// The app's own durable state, and the in-memory list of things waiting on the person.

import { randomUUID } from "node:crypto";
import type { BrowserSettings } from "./browser.ts";
import type { ComputerSettings } from "./computer.ts";
import type { ReferenceFile } from "./reference.ts";
import type { ScheduleSettings } from "./selfschedule.ts";
import type { CommandRule } from "./rules.ts";
import { projectDeleted, type SwitchName } from "./projects.ts";
import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import { defineDoc, type HookApi } from "@earendil-works/pi-durable";

export type ModelRef = { provider: string; modelId: string };

/** What tools a conversation may use: nothing, reading files, everything with approval, or everything unattended. */
export type Access = "none" | "read" | "ask" | "full";
export const ACCESS_LEVELS: readonly Access[] = ["none", "read", "ask", "full"];

/** A saved setup that conversations start from. */
export type AgentProfile = {
	id: string;
	name: string;
	description: string;
	/** One of the app's avatar colours, by name. */
	color: string;
	/** Null follows the app's default model. */
	model: ModelRef | null;
	thinkingLevel: string | null;
	instructions: string;
	access: Access;
	/** Extra folders the person allows under Read files, pinned to real paths when allowed. */
	readFolders?: string[];
	cwd: string | null;
	/** Whether each conversation the person starts gets a git worktree of its own, made from `cwd` (worktrees.ts). */
	worktree?: boolean;
	/**
	 * A shell command run once in each new worktree of this agent's conversations, right after pi² makes it (worktrees.ts).
	 * Typed by the person in the agent's settings, so it runs without asking; saved only through `agents.save`.
	 */
	setup?: string;
	/** IDs of the agents this one may hand work to. */
	delegates: string[];
	maxTurns: number | null;
	/** Whether the agent may write scripts that call its tools. */
	codeMode?: boolean;
	/** IDs of the MCP servers whose tools the agent gets. */
	mcpServers?: string[];
	/** Files and folders every conversation of the agent may read. */
	files?: ReferenceFile[];
	/** Whether the agent may use apps on this Mac, and which. */
	computer?: ComputerSettings;
	/** Whether the agent may browse the web in pi²'s own browser. */
	browser?: BrowserSettings;
	/** Whether the agent may set schedules for itself, each approved by the person. Off when absent. */
	schedule?: ScheduleSettings;
	/** Keys of the built-in tools it is not offered (builtins.ts). Absent or empty: all of them. */
	toolsOff?: string[];
	/** Keys of the built-in tools off by default that it is offered (builtins.ts). Absent or empty: none of them. */
	toolsOn?: string[];
	/** Early summarizing in tokens; null or absent follows the default for all agents. */
	compactionTokens?: number | null;
	/**
	 * Shell commands it may run without asking under "ask first", folder by folder (see rules.ts). Changed only through
	 * `rules.add`, `rules.remove` and an approval's "rule" answer, never by saving the agent.
	 */
	commandRules?: CommandRule[];
	/**
	 * Environment variables of its own, which its shell, background and set-up commands get (variables.ts). Names only,
	 * and whether each has a value: the values are in the Keychain. Changed only through `variables.set` and
	 * `variables.remove`, never by saving the agent.
	 */
	variables?: AgentVariable[];
	/**
	 * Allow everything (#294): its conversations are asked about nothing and may use any app. Set only through
	 * `agents.allowEverything`, after the app's confirmation; never by saving the agent, and never copied to a duplicate.
	 * A conversation takes it at each message (`takeAgentSwitch`), so a change counts from its next message.
	 */
	allowEverything?: true;
	createdAt: number;
	// What marks a project agent (docs/projects.md, 3.3). All optional: an agent saved before has none, and is a template.
	// `agents.save` keeps them as stored, whatever it is sent.
	/** The project it belongs to (projects.ts). */
	projectId?: string;
	/** The project's orchestrator. Exactly one agent of each project not deleted has it. */
	role?: "orchestrator";
	/** A copy: the template it was made from, when, and the template's `updatedAt` then. */
	template?: { id: string; copiedAt: number; templateUpdatedAt: number };
	/** Made by an agent through a tool (#465): which, and in which conversation. Absent: made by the person or by carrying over. */
	madeBy?: { agentId: string; conversationId: number };
	/** When it was last saved. Absent in an agent not saved since this field came: read as `createdAt`. */
	updatedAt?: number;
	/**
	 * Removed through a tool (projectagents.ts, `removeAgent`): kept whole, with its variables' values, offered to nobody,
	 * put back by `agents.restore`, and deleted for good only by the person (`agents.delete`).
	 */
	removedAt?: number;
	/**
	 * Private (#1756): an opaque marker of this agent's incarnation, which the variables' records of its id are bound to
	 * (variables.ts), so that another agent given the id later, by whatever path, never takes them. No secret and no
	 * Keychain account. Made in the commit that makes an agent whose id its name alone makes (and the starters), or by
	 * variables.ts as it first records anything for the agent; kept as stored by every save, never taken from a request or
	 * copied to another agent, and never sent (`shownAgent`), logged or compared.
	 */
	incarnation?: string;
};

/** An agent as it is sent to an app or a phone: without what is the engine's own (`incarnation`). */
export function shownAgent(agent: AgentProfile): Omit<AgentProfile, "incarnation"> {
	const { incarnation: _, ...shown } = agent;
	return shown;
}

/** A variable of an agent's own: its name, and whether a value is kept for it in the Keychain. */
export type AgentVariable = { name: string; set: boolean };

export type Meta = {
	title: string;
	createdAt: number;
	updatedAt: number;
	/**
	 * When it was archived: out of the sidebar, kept in the Archive, and restorable (archive.ts). The person archives a
	 * conversation with its sub-chats; an agent can archive a sub-chat of its own conversation on its own (subchats.ts).
	 */
	archivedAt?: number;
	/** The person deleted it: it is shown nowhere again. */
	deleted?: boolean;
	/** What deleting set before there was an archive. Turned into `deleted` once, at start-up. */
	archived?: boolean;
	access: Access;
	agentId?: string;
	/** Tools the person chose "always allow" for in this conversation. */
	autoApprove?: string[];
	/** The person gave it its title themselves: an agent continuing it as a sub-chat does not rename it (extensions.ts). */
	renamed?: boolean;
	/** A subagent's conversation: kept out of the sidebar and reached through its parent. */
	parent?: number;
	/**
	 * The `delegate` call that made a sub-chat it did not wait for (`wait: false`). Such a sub-chat belongs to no call, so
	 * that the call can end while it works; this lets the call, run again after a crash, find it rather than make another.
	 */
	madeBy?: string;
	/** The latest task handed to this sub-chat, as a durable input submission. */
	subChatTask?: number;
	/**
	 * One of a chat's versions after the first (versions.ts), with the chat as its `parent`: shown in the chat's place when
	 * current, and never on its own.
	 */
	version?: true;
	/** A chat: a conversation of pi²'s built-in chat assistant (chat.ts), with no `agentId`. */
	chat?: true;
	/**
	 * A chat whose web switch is off (#287): it is offered no web tools from its next message. A new chat takes chat
	 * mode's `web` setting; the person changes it by the chat's message field (`conversation.configure`).
	 */
	web?: false;
	/** A conversation of an agent's that a chat was continued in (Continue with an Agent, #289): that chat. */
	continuedFrom?: number;
	/** A chat that was continued with an agent (#289): the conversations it was continued in, oldest first. */
	continuedIn?: number[];
	/** The person pinned it to the top of its list (`conversation.pin`). */
	pinned?: true;
	/**
	 * Its agent had Allow everything on at this conversation's latest message: nothing it does waits for approval
	 * (see `Inbox`). Taken from its own agent at each message, never from the conversation that handed it work.
	 */
	allowEverything?: true;
	/**
	 * The project it belongs to (projects.ts): set as it is made, on every conversation of a project, sub-chats included
	 * (taken from the parent). Never on a chat. Nothing in the epic changes `agentId`.
	 */
	projectId?: string;
	/**
	 * For a conversation carried over (#458 sets it; nothing does before): the project's copy of its agent, which it runs
	 * as (`runsAs`). Its `agentId` stays the template, so the last version with the switch still reads it.
	 */
	projectAgentId?: string;
	/** A conversation with a project's orchestrator begun with Start fresh (orchestrator.ts, #466): the one it followed. */
	freshFrom?: number;
	/**
	 * Given a model of its own through the socket (`conversation.create` with `model`, `conversation.configure` with
	 * `model` or `thinkingLevel`): it keeps the model it has, as a conversation in no project does, rather than taking its
	 * agent's at each message (docs/projects.md, 3.4). The app never sets it for a project's conversation, whose model is
	 * its agent's; a scripted caller, a test say, can. An engine before #726 reads past it.
	 */
	ownModel?: true;
	/**
	 * A side chat of this project (docs/projects.md 6.7, #1271, sidechat.ts): then no `agentId`, `projectId`, `parent` or
	 * `chat`, so that nothing that reads `projectId` takes it for one of the project's conversations.
	 */
	sideChat?: { projectId: string; root?: string | null }; // Fixed real path, null for no folder, absent for pre-#1451 chats.
};

/**
 * The agent whose settings conversation `meta` uses at its next message (docs/projects.md, 3.4): its project's copy of
 * its agent, for a conversation carried over, while the copy is neither removed nor deleted and the project was not
 * deleted; else its `agentId`. A deleted project's own conversations keep their own
 * agent; only carried conversations fall back to a template (3.6). Every lookup goes through this or `agentOf`.
 */
export function runsAs(meta: Meta | undefined, agents: Record<string, AgentProfile>, deleted = projectDeleted): string | undefined {
	const copy = meta?.projectAgentId === undefined ? undefined : agents[meta.projectAgentId];
	if (copy !== undefined && copy.removedAt === undefined && !deleted(meta!.projectId) && !deleted(copy.projectId)) return meta!.projectAgentId;
	return meta?.agentId;
}

/**
 * The agent a schedule runs as (docs/projects.md, 3.13): by `runsAs`'s rule, the project's copy it was carried to while
 * that copy can still be used; else its own agent.
 */
export function scheduleRunsAs(schedule: { agentId: string; projectAgentId?: string }, agents: Record<string, AgentProfile>, deleted = projectDeleted): string {
	const copy = schedule.projectAgentId === undefined ? undefined : agents[schedule.projectAgentId];
	return runsAs({ agentId: schedule.agentId, projectAgentId: schedule.projectAgentId, projectId: copy?.projectId } as Meta, agents, deleted) ?? schedule.agentId;
}

/**
 * The agent conversation `meta` runs as (`runsAs`), or undefined when there is none: a chat, an agent deleted, or one
 * removed through a tool, whose conversations keep the setup they have, as those of a deleted agent do (3.4).
 */
export function agentOf(meta: Meta | undefined, agents: Record<string, AgentProfile>): AgentProfile | undefined {
	const id = runsAs(meta, agents);
	const agent = id === undefined ? undefined : agents[id];
	return agent?.removedAt === undefined ? agent : undefined;
}

/**
 * The `projectId` a new conversation takes from what it is made from: the agent it is made with, or the conversation
 * it is a sub-chat or a fork of. Nothing when that is in no project.
 */
export function projectFrom(source: { projectId?: string } | undefined): { projectId?: string } {
	return source?.projectId === undefined ? {} : { projectId: source.projectId };
}

/**
 * Take the agent's Allow everything switch into a conversation, as each message is sent: turning it on or off counts
 * from each conversation's next message, never in the middle of a run. Returns whether anything changed.
 */
export function takeAgentSwitch(meta: Meta, agent: AgentProfile | undefined): boolean {
	const on = agent?.allowEverything === true;
	if ((meta.allowEverything === true) === on) return false;
	if (on) meta.allowEverything = true;
	else delete meta.allowEverything;
	return true;
}

/** Index of conversations: titles, order, tool access. */
export const Library = defineDoc<{ conversations: Record<string, Meta> }>({
	kind: "pi2.library",
	version: 1,
	scope: "session",
	initial: () => ({ conversations: {} }),
	checkpointWhen: () => true,
});

export const Agents = defineDoc<{
	agents: Record<string, AgentProfile>;
	/**
	 * Every id `agents.delete` took off an agent, added in the delete's own commit (#1765): no new agent is given one again,
	 * since old conversations, schedules, notes and records may still name it (`agents.save`, `takenIds` in
	 * agentrequests.ts). Absent in a document no engine since has deleted from; an older engine reads past it.
	 */
	retired?: string[];
}>({
	kind: "pi2.agents",
	version: 1,
	scope: "session",
	initial: () => ({ agents: {} }),
	checkpointWhen: () => true,
});

/**
 * In the commit that makes them, as on a first launch or once the agents are gone: each a new incarnation of its id.
 * `taken`: ids none may be given (#1765), as `makeStarters` in agentrequests.ts reads them once every agent was deleted
 * or the list of agents lost, when what was kept may still name a starter's id: that starter takes its id and the next
 * number free, as a template the person makes does, and Atlas hands work to the ids Scout and Forge were given. With
 * nothing taken, as on a first launch, they are atlas, forge and scout.
 */
export function starterAgents(now: number, taken: ReadonlySet<string> = new Set()): AgentProfile[] {
	const base = { model: null, thinkingLevel: null, cwd: null, maxTurns: null };
	const starters: AgentProfile[] = [
		{
			...base,
			id: "atlas",
			name: "Atlas",
			description: "General assistant. Hands research and coding to the others.",
			color: "violet",
			instructions: "You are a helpful, direct assistant. Delegate focused research or coding work when another agent is better placed to do it, then give the person one clear answer.",
			access: "none",
			delegates: ["scout", "forge"],
			createdAt: now,
		},
		{
			...base,
			id: "forge",
			name: "Forge",
			description: "Careful coding agent. Asks before changing files or running commands.",
			color: "orange",
			instructions: "You are a concise coding assistant. Reproduce a problem before fixing it, keep changes minimal, and run the tests after every change.",
			access: "ask",
			delegates: [],
			createdAt: now + 1,
		},
		{
			...base,
			id: "scout",
			name: "Scout",
			description: "Researcher. Reads files and reports what it finds.",
			color: "teal",
			instructions: "You are a careful researcher. Read what you need, cite the files you used, and say plainly when you are not sure.",
			access: "read",
			delegates: [],
			createdAt: now + 2,
		},
	];
	const given = new Map<string, string>();
	for (const { id } of starters) {
		let free = id;
		for (let n = 2; taken.has(free); n++) free = `${id}-${n}`;
		given.set(id, free);
	}
	return starters.map((agent) => ({
		...agent,
		id: given.get(agent.id)!,
		delegates: agent.delegates.map((other) => given.get(other) ?? other),
		incarnation: randomUUID(),
	}));
}

// ---- Inbox: approvals and questions a run is waiting on

export type InboxItem = {
	id: string;
	kind: "approval" | "question";
	conversationId: number;
	callId: string;
	tool: string;
	arguments: unknown;
	question: string | null;
	/** For a browser action: the site it would act on, which is what "always allow" then covers. */
	site?: string;
	/** For a schedule an agent asks to set: when it would run, in words, such as "Every day at 07:00, first run …". */
	when?: string;
	/**
	 * For a shell command: the rule the engine would make if the person answers "rule". The engine keeps its own copy and
	 * makes the rule from that, never from anything the app sends back. `worktrees` when the rule will also hold in the
	 * same folder of every worktree pi² makes from that repository (rules.ts, `ruleFolder`).
	 */
	rule?: { words: string[]; folder: string; worktrees?: true };
	/** For a shell command: it would be started and left running in the background (background.ts), so the approval says so. */
	background?: true;
	/**
	 * Asked because a switch of the conversation's project is off (projects.ts, `requireSwitch`): which. It is answered
	 * only Allow Once or Deny, and Allow everything does not answer it.
	 */
	projectSwitch?: SwitchName;
	/**
	 * For a `present` question (presented.ts, #946): the choices it offers as buttons, and what it is about. Needs you
	 * sends it as a decision that blocks (needs.ts); an answer in words is always taken too.
	 */
	choices?: { id: string; label: string }[];
	presentation?: { conversationId: number; presentation: string; version: number };
	createdAt: number;
};

/** In-process evidence of a wait, not an Inbox item or a way to answer it. */
export type InboxWaitMetadata = Readonly<{
	id: string;
	kind: "approval" | "question" | "decision";
	createdAt: number;
	conversation: number;
}>;

type InboxWait = {
	item: InboxItem;
	resolve: (answer: string) => void;
	personOnly?: true;
	attempt: symbol;
	signal: AbortSignal | undefined;
};

/** The tool task remembers why its approval was skipped, even if it is interrupted by a restart. */
export const ALLOWED_BY_EVERYTHING = "pi2.allowedByEverything";

/**
 * Waiting calls live in memory: each is a tool task parked inside its hook or its `execute()`. After a restart the
 * Harness runs that code again, so the item reappears; nothing here needs to be stored.
 */
export class Inbox {
	readonly #waiting = new Map<string, InboxWait>();
	// Keep the proof off the sampled row, and do not let an old sample retain the waiting call.
	readonly #sampledAttempts = new WeakMap<InboxWaitMetadata, symbol>();
	readonly #personApprovals = new WeakSet<InboxItem>();
	readonly #unasked: (conversationId: number) => Promise<boolean>;
	onChange: () => void = () => {};

	/**
	 * `unasked` says whether a conversation's approvals go without asking: Allow everything (#294). Every approval an
	 * agent waits on comes through `ask`, so this is the one place that decides it, whatever kind of approval it is.
	 */
	constructor(unasked: (conversationId: number) => Promise<boolean> = async () => false) {
		this.#unasked = unasked;
	}

	/**
	 * Show `item` and wait for the person. Rejects when the run is stopped. An approval in a conversation that allows
	 * everything is answered "once" at once, without being shown: allowed this time, with nothing remembered (no rule,
	 * no "always"), so turning the switch off later leaves nothing behind. A question is always asked, and so is an
	 * approval a project's switch asks for (`projectSwitch`), or one the caller marks `personOnly`.
	 */
	async ask(item: InboxItem, api: Pick<HookApi, "memo">, context: Context, options?: { personOnly: true }): Promise<string> {
		if (item.kind === "approval" && item.projectSwitch === undefined && options?.personOnly !== true && (await this.#unasked(item.conversationId))) {
			await api.memo(ALLOWED_BY_EVERYTHING, true, context);
			return "once";
		}
		let resolve!: (answer: string) => void;
		const answer = new Promise<string>((given) => (resolve = given));
		this.#waiting.set(item.id, {
			item, resolve, attempt: Symbol(), signal: context.abortSignal,
			...(options?.personOnly === true ? { personOnly: true } : {}),
		});
		this.onChange();
		try {
			return await awaitWithContext(answer, context);
		} finally {
			if (this.#waiting.get(item.id)?.resolve === resolve) this.#waiting.delete(item.id);
			this.onChange();
		}
	}

	/**
	 * Take item `id` off the list and answer it, in one step, so that a second answer finds it gone: the one way an item
	 * is answered (`claim` in needs.ts). `answerOf` says what the waiting call is given; when it throws, the item stays
	 * waiting and the error is the caller's. Undefined when nothing by that id is waiting.
	 */
	take(id: string, answerOf: (item: InboxItem) => string): InboxItem | undefined {
		const waiting = this.#waiting.get(id);
		if (waiting === undefined) return undefined;
		const value = answerOf(waiting.item);
		this.#waiting.delete(id);
		// Who may reach take is mayAnswer's and the device table's to decide.
		if (waiting.personOnly === true && waiting.item.kind === "approval" && (value === "once" || value === "always")) this.#personApprovals.add(waiting.item);
		waiting.resolve(value);
		return waiting.item;
	}

	/** Proof of a positive answer to this exact person-only ask, not just a decision string or matching id. */
	personApproved(item: InboxItem): boolean {
		return this.#personApprovals.has(item);
	}

	answer(id: string, value: string): boolean {
		return this.take(id, () => value) !== undefined;
	}

	get(id: string): InboxItem | undefined {
		return this.#waiting.get(id)?.item;
	}

	list(): InboxItem[] {
		return [...this.#waiting.values()].map((w) => w.item).sort((a, b) => a.createdAt - b.createdAt);
	}

	/** Sample real waits, before any awaited scope checks. The rows carry no scope or placement proof. */
	waitingMetadata(): readonly InboxWaitMetadata[] {
		const rows: InboxWaitMetadata[] = [];
		for (const { item, attempt, signal } of this.#waiting.values()) {
			if (signal?.aborted === true) continue;
			const row: InboxWaitMetadata = Object.freeze({
				id: item.id,
				kind: item.kind === "question" && item.choices !== undefined ? "decision" : item.kind,
				createdAt: item.createdAt,
				conversation: item.conversationId,
			});
			this.#sampledAttempts.set(row, attempt);
			rows.push(row);
		}
		return rows;
	}

	/** Check the original sample after scope work. Same id or item is not enough on replacement or replay. */
	stillWaiting(sample: InboxWaitMetadata): boolean {
		const attempt = this.#sampledAttempts.get(sample);
		if (attempt === undefined) return false;
		const waiting = this.#waiting.get(sample.id);
		// Cancellation is visible even in the turn before ask's finally removes the item.
		return waiting?.attempt === attempt && waiting.signal?.aborted !== true;
	}
}
