// Features that plug into the engine from a file of their own.
//
// A feature can add tools, prompt sections and hooks to every conversation, answer requests from the app, and add
// fields to the conversation state the app is sent. Each lives in one file that exports a `Feature`; the list at the
// bottom is the only place that names them. Nothing else in the engine needs to change to add one.

import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, ConversationView, DocumentReader, Harness, HookRegistration, PromptSection, ToolRegistration, Tx, Wrap } from "@earendil-works/pi-durable";
import type { Host } from "./extensions.ts";
import type { ChatSettings } from "./chat.ts";
import type { Providers } from "./providers.ts";
import type { Access, AgentProfile, Meta, ModelRef } from "./state.ts";
import type { CommandRule } from "./rules.ts";

import { background } from "./background.ts";
import { carryOver } from "./carryover.ts";
import { promptCache } from "./cache.ts";
import { chat } from "./chat.ts";
import { coauthor } from "./coauthor.ts";
import { commands } from "./commands.ts";
import { compaction } from "./compaction.ts";
import { documents } from "./documents.ts";
import { folders } from "./folders.ts";
import { heed } from "./heed.ts";
import { knowledge } from "./knowledge.ts";
import { keepAwake } from "./keepawake.ts";
import { limits, type ProviderLimits } from "./limits.ts";
import { type CarryOnScope, type EpisodeChange, limitWait, type Remembered, type Wait } from "./limitwait.ts";
import { localRun } from "./localrun.ts";
import { localModels } from "./localmodels.ts";
import { look } from "./look.ts";
import { order } from "./order.ts";
import { pictureLook } from "./picturelook.ts";
import { pictures } from "./pictures.ts";
import { plan } from "./plan.ts";
import { presented } from "./presented.ts";
import { priority } from "./priority.ts";
import { projectAgents } from "./projectagents.ts";
import { projectLimits } from "./projectlimits.ts";
import { changes } from "./changes.ts";
import { needs } from "./needs.ts";
import { devicePushes } from "./pushes.ts";
import { orchestrator, projectPrompt } from "./orchestrator.ts";
import { projectRules, projectRulesPrompt } from "./projectrules.ts";
import { projects } from "./projects.ts";
import { sideChat } from "./sidechat.ts";
import { reads } from "./reading.ts";
import { reports } from "./reports.ts";
import { runCode } from "./runcode.ts";
import { scratch } from "./scratch.ts";
import { selfSchedule } from "./selfschedule.ts";
import { stringArguments } from "./stringargs.ts";
import { variables } from "./variables.ts";
import { wakes } from "./wakes.ts";
import { thinkingNotices } from "./thinkingretry.ts";
import { work } from "./work.ts";
import { github } from "./github.ts";
import { TEAM_FEATURES } from "./teamfeatures.ts";
import { worktrees } from "./worktrees.ts";

/** What a feature may use of the running engine. Getters, because features are made before the harness is open. */
export type Engine = {
	harness(): Harness;
	context(): Context;
	/** The data folder. */
	home: string;
	/** Send an event to every connected app. */
	broadcast(message: unknown): void;
	log(...args: unknown[]): void;
	agents(): Record<string, AgentProfile>;
	library(): { conversations: Record<string, Meta> };
	/** A conversation the app names by its id, as `conversation.image` finds it: a chat's version shown (main.ts). Throws for one it does not know. */
	conversation(id: unknown): Promise<Conversation>;
	/** Chat mode's settings as they are now (chat.ts). */
	chatSettings(): ChatSettings;
	/** The person's choice for Make pictures, across chats and agents. Null lets pi² choose. */
	pictureModel(): ModelRef | null;
	setPictureModel(model: ModelRef | null): void;
	/** The person's choice for which model looks at pictures for one that cannot see them (picturelook.ts). None until they pick. */
	lookModel(): ModelRef | null;
	setLookModel(model: ModelRef | null): void;
	/** The providers. Ask `providers().models.getAuth()` for a token: it renews and stores one that is about to expire. */
	providers(): Providers;
	/** Whether a conversation (or one of its sub-chats' runs) is working right now. */
	busy(id: number): boolean;
	hasSubmitGates?(id: number, tx: Tx): boolean | Promise<boolean>;
	/** The conversations the connected apps show: open in a pane, or chat mode's current chat (`conversations.shown`). */
	shown(): ReadonlySet<number>;
	/** How many apps are connected. */
	apps(): number;
	/** Send a conversation's state again to the apps showing it: for a change to what a feature's `state` reads from outside the conversation's documents. */
	stateChanged(id: number): void;
	/** Send Activity again to every app: for a change to what a feature's `activity` says. */
	activityChanged(): void;
	/** Send the library again to every app: for a change to what it says that is kept outside `pi2.library` (a project's). */
	libraryChanged(): void;
	/** Why no new work may start now, in words, when today's budget is used up; undefined otherwise. */
	overBudget(): string | undefined;
	/** The conversations with an item in the Inbox waiting for the person (an approval or a question): the ones Activity shows as "waiting" rather than working. */
	waitingOnThePerson(): ReadonlySet<number>;
	/** Send the providers and their models again to every app, as after a sign-in: for a change to what they offer. */
	providersChanged(): void;
	/** A key of settings.json, as the engine read it at start or last saved it; undefined when absent. */
	setting(key: "projects" | "awake"): unknown;
	/** Change a key of settings.json and save the file. The engine keeps the file, so a feature never writes it itself. */
	saveSetting(key: "projects" | "awake", value: unknown): void;
	/**
	 * Save an agent with `agents.save`'s checks and defaults (agentrequests.ts, `saveAgent`), and what only the engine
	 * sets: for a new agent, the project it is made in; the marks of docs/projects.md, 3.3 it is given; the allowed
	 * commands a copy takes.
	 */
	saveAgent(input: Partial<AgentProfile>, options?: AgentSaveOptions): Promise<{ id: string }>;
};

/** What `Engine.saveAgent` sets that `agents.save` never takes from the app (projectagents.ts). */
export type AgentSaveOptions = {
	/** The paired device a settings request came from, by its id: not set for the Mac's app or a save of the engine's. */
	device?: string;
	/** A reach request or Undo already names the exact path the person saw: never resolve it to a new target. */
	pinnedReadFolders?: boolean;
	/**
	 * A duplicate: the agent it copies, whose settings, its reach and the folders it may read among them, it takes as stored
	 * in the copy's own commit, on the Mac or from a phone alike (#1464), so the copy reaches nothing its original does not.
	 */
	copyOf?: string;
	/** A copy: the allowed commands it takes from what it copies. A name already taken then gets " 2", " 3"… */
	copiedRules?: CommandRule[];
	/** For a new agent: the project it is made in. */
	project?: string;
	/** The folder of the team already checked in the commit making a new agent. Not taken from a request. */
	projectTeamFolder?: string | null;
	/** Marks of a project agent to set, over what is stored. */
	marks?: Pick<AgentProfile, "template" | "madeBy">;
	/** Save in this commit rather than one of its own: a change an agent makes through a tool, recorded with it (changes.ts). */
	tx?: Tx;
};

export type FeatureParts = {
	// biome-ignore lint/suspicious/noExplicitAny: tools of any parameter shape
	tools?: ToolRegistration<any, any>[];
	sections?: PromptSection[];
	hooks?: HookRegistration[];
	/** Changes to tools from elsewhere (pi durable's coding tools, say), applied wherever they are offered. */
	// biome-ignore lint/suspicious/noExplicitAny: tools of any parameter shape
	wraps?: Wrap<any>[];
	/** Which of this feature's tools a conversation with this access and agent is given, in a sub-chat or not. `model` is the conversation's own, where it is known. */
	toolNames?(access: Access, agent: AgentProfile | undefined, where: { subChat: boolean; conversationId?: number; projectId?: string | null; model?: ModelRef | null }): string[] | Promise<string[]>;
	/** Which of this feature's tools a chat (chat.ts) is given, with chat mode's settings as they are now. */
	chatToolNames?(): string[];
	/** Which of this feature's tools could do nothing right now, so are offered to no conversation, a chat included. */
	withheld?(): string[];
	/**
	 * Requests from the app, by method name. Throw an Error with a plain message to refuse, or a `RequestError` (requesterror.ts)
	 * to send data with the message. `connection` stands for the connection that asked, the same object for each of its
	 * requests, for what is kept per app (`projects.watch`).
	 */
	handlers?: Record<string, (params: Record<string, unknown>, connection?: object) => Promise<unknown>>;
	/** A connection closed: forget what was kept for it (the `connection` its requests were given). */
	disconnected?(connection: object): void;
	/** Extra fields of the conversation state the app is sent, from the conversation's view. */
	state?(view: ConversationView, meta: Meta | undefined): Record<string, unknown>;
	/** Extra fields of a conversation's row in Activity, while it has work running. */
	activity?(id: number): Record<string, unknown>;
	/** Which conversations have work running changed (a run started, ended or was stopped). */
	runsChanged?(working: ReadonlySet<number>): void;
	/**
	 * Asked by pi-durable before it retries a failed model request (`message`), or one the engine stopped during (no
	 * message): how long to wait instead (`waitMs`; false ends the run), and how many attempts were spent on such waits.
	 * Only one feature answers it. See engine/scripts/patch-dependencies.ts.
	 */
	retry?(message: AssistantMessage | undefined, attempt: number, conversationId: number): { waitMs?: number | false; spent: number };
	/**
	 * How every signed-in subscription's windows stand, as Usage shows them: for `delegate`'s result and `sub_chats`' list,
	 * which tell an agent that hands out work how much of the allowance is left. Only one feature answers it (limits.ts).
	 */
	planLimits?(): ProviderLimits[];
	/**
	 * The providers whose limit a refusal said is used up until a time it named, for what an agent that hands out work is
	 * told (#556): `delegate`'s result and `sub_chats`' list (limits.ts). Only one feature answers it (limitwait.ts).
	 */
	rememberedLimits?(): Remembered[];
	/** The wait for a provider's limit a conversation's run is in, if any: for `sub_chats`' list. Only one feature answers it (limitwait.ts). */
	limitWaitOf?(id: number): Wait | undefined;
	/** The person's choice to advance sleeping generation retries with a different model (limitwait.ts). */
	carryOn?(id: ConversationId, model: ModelRef, scope: CarryOnScope): Promise<number[]>;
	/**
	 * A provider's limit was reached (or what is known of it changed), the runs that waited for it carry on, or none waits
	 * any more. Told to every feature by limitwait.ts; limits.ts keeps the Inbox notice.
	 */
	limitEpisode?(change: EpisodeChange): void;
	/**
	 * Fields of `local.status` and the `local` event, about models on this Mac: what is installed comes from localmodels.ts,
	 * what is running from the feature that runs them. Call `localChanged()` (localmodels.ts) when they change.
	 */
	localStatus?(): Record<string, unknown>;
	/** Runs once when the harness is open, before the engine listens or runs anything: load what the rest needs at once. */
	start?(): Promise<void>;
	/**
	 * After an engine that stopped unexpectedly: extra fields of the `recovery` event, about what this feature found that
	 * engine had left. Asked once, after `start`.
	 */
	recovery?(): Record<string, unknown>;
	/** Events sent to each app as it connects, so it need not wait for the next change. */
	greeting?(): unknown[];
	/** A provider was signed in or out, or its key or endpoint changed. */
	providersChanged?(): void;
	/** The person started a conversation from `agent` (not a chat, sub-chat, fork or scheduled run). */
	created?(id: number, agent: AgentProfile): Promise<void>;
	/**
	 * A top-level conversation of an agent was made, by the person (`conversation.create`, `conversation.fork`), a
	 * schedule's run or Continue with an Agent: told before its first message, and before `created`. Carrying over puts it
	 * in a project (carryover.ts).
	 */
	made?(id: number): Promise<void>;
	/**
	 * `conversation.fork` made `fork` from `source`, as the app names it (a chat's id for a chat): told once its documents
	 * are copied, before `made`. Presenting clones the source's files (presented.ts).
	 */
	forked?(source: number, fork: number): Promise<void>;
	/**
	 * An agent was duplicated: copy person-set feature settings, never its history. Carrying over (carryover.ts,
	 * `applyProject`) copies templates into projects inside its own commits and does not call this: it does there what
	 * knowledge.ts's and variables.ts's hooks do (the memory switch, the variables' names). A feature that adds this hook
	 * must add its part there too; carryplan.ts fails until it does.
	 */
	agentDuplicated?(sourceId: string, copyId: string): Promise<void>;
	/**
	 * The engine made an agent itself from settings of its own, not from another agent (a project's default orchestrator,
	 * projects.ts): set what this feature keeps for it outside its profile.
	 */
	agentMade?(agentId: string, settings: { memory: boolean }): Promise<void>;
	/**
	 * An agent was deleted: remove what this feature keeps for it outside its profile. Asked once the delete's commit has
	 * succeeded, so a refused delete keeps both (#1462); what it throws is said in the log, and the agent stays deleted.
	 */
	deletingAgent?(agentId: string): Promise<void>;
	/**
	 * Checks inside an agent's own commits (docs/projects.md 15.14, T25; teams, piece 2b): each asked in the commit that
	 * makes the change, where `agentDuplicated` and `deletingAgent` run outside it. A string refuses the whole commit with
	 * it. `agentSavingIn` is asked by every save of an agent, whichever request or tool makes it, with the agent as stored
	 * before (undefined for a new one) and after; `agentDuplicatingIn` by `agents.duplicate`, after the copy's save, in its
	 * commit; `agentDeletingIn` by `agents.delete`, before the agent is removed. Carrying over copies only templates, which
	 * belong to no team, in its own commits, and asks none of them (engine/test/carryplan.ts). A commit may run its
	 * function again, so these have no effect outside it (no file, process, network or Keychain): reads and writes through
	 * `tx` alone. What must happen outside goes after the commit, as `deletingAgent` does.
	 */
	agentSavingIn?(tx: Tx, before: AgentProfile | undefined, after: AgentProfile): Promise<string | undefined>;
	agentDuplicatingIn?(tx: Tx, sourceId: string, copyId: string): Promise<string | undefined>;
	agentDeletingIn?(tx: Tx, agentId: string): Promise<string | undefined>;
	/**
	 * Team variants of tools (15.14, T5): not installed in the registry. `conversationAgent` (main.ts) puts a variant in
	 * place of the resolved tool of the same name, in the tools offered and those that may be called alike, for every
	 * conversation of a project where teams are on (`teamsOn`, teams.ts). A variant keeps its tool's name.
	 */
	// biome-ignore lint/suspicious/noExplicitAny: tools of any parameter shape
	teamTools?: ToolRegistration<any, any>[];
	/**
	 * Narrowing what a request is given (15.14, T24): the names of the tools it may keep, from the documents as committed
	 * (`read`), or undefined for no narrowing. Applied last by `conversationAgent` (main.ts), to the tools offered and those
	 * that may be called alike. `names` are those of both.
	 */
	narrowTools?(names: readonly string[], conversationId: number, read: DocumentReader): Promise<ReadonlySet<string> | undefined>;
	/**
	 * Who a `submit` or `continue` is from (15.14; pieces 10, 16, 20 and 21 give the rules): asked by both (main.ts), with
	 * `kind` saying which, in the commit that takes the input, before it is placed or queued. `person` is true only for a
	 * connection the engine takes for the app (`mayAnswer`) or a paired device's session, and `device` says which, and
	 * whether its request came through the mailbox, as the engine knows it, never from the request's parameters. A string
	 * refuses the input with it; to carry `data` (a limit's reading), throw a `RequestError` (requesterror.ts) instead. As
	 * every hook in a commit, it has no effect outside it. Preflight (before model/tool sync) and queued placement are
	 * read-only: no mutations or table reads. At queued placement a string or `false` holds the item; unexpected throws
	 * abort the boundary. A queued origin never authorizes a live resume, even if it was live at acceptance.
	 */
	submitGate?(tx: Tx, conversationId: number, from: { person: boolean; device?: { mailbox: boolean } }, kind: "submit" | "continue", phase: "preflight" | "accept" | "queued"): Promise<string | false | undefined>;
	/** Read-only applicability, sampled again in acceptance and at the queue boundary. Absent means every target. */
	submitGateAppliesIn?(tx: Tx, conversationId: number): boolean | Promise<boolean>;
	/**
	 * A check inside a fork's own commit (15.9, 15.14): asked by `conversation.fork` (main.ts) in the fork's `init`, against
	 * the source and the marks as committed there; a string refuses the fork, which then copies nothing. As every hook in
	 * a commit, it has no effect outside it.
	 */
	forkRefusalIn?(tx: Tx, sourceId: number): Promise<string | undefined>;
	/** A conversation's folder was changed by the person. */
	folderChanged?(id: number): void;
	/** A conversation's model was changed by the person. */
	modelChanged?(id: number): void;
	/** Which conversations the apps show changed: one was opened or closed in a pane, or an app connected or quit. */
	shownChanged?(): void;
	/** Which conversations are archived or deleted has changed; `engine.library()` already says so. */
	putAwayChanged?(): void;
	/** The person sent a message to a conversation. */
	messageSent?(id: number): void;
	/** The person stopped a conversation's agent. */
	stopped?(id: number): void;
	/** What was spent, or the daily budget, has been counted again: `engine.overBudget()` may say something else now. */
	usageChanged?(): void;
	/**
	 * What the Inbox holds changed, or what it shows of an item (a conversation's title, an agent's name): told whenever
	 * the engine sends the `inbox` event again. Needs you (needs.ts) sends its list again with it.
	 */
	inboxChanged?(): void;
	/** The engine is stopping cleanly: stop what this feature started. The app waits a few seconds for the engine, so be quick. */
	stopping?(): Promise<void>;
};

export type Feature = (host: Host, engine: Engine) => FeatureParts;

// `order` wraps tools that `commands` and `reads` wrap too, and adds to what those made of them, so it comes after them.
// The order of the sections no longer matters for what is sent: each keeps its place in a conversation (sections.ts,
// #186), so one that comes or goes is sent alone wherever it is declared. `limitWait` starts first, so the waits it
// keeps are loaded before what another feature's start sets going can ask about one.
//
// One a line, so that two pull requests adding a feature each do not change the same line. Where a new one does not
// need a place of its own, put it beside the feature most like it rather than at the end, where the next one would go too.
export const FEATURES: Feature[] = [
	limitWait,
	compaction,
	plan,
	// The project section (#466), before the rules (6.1).
	projectPrompt,
	// The side chat (#1271): its `side_chat` section beside `project`, `project_read`, `sideChat.open`; no greeting.
	sideChat,
	projectRulesPrompt,
	knowledge,
	look,
	documents,
	runCode,
	pictures,
	chat,
	limits,
	promptCache,
	selfSchedule,
	worktrees,
	commands,
	reads,
	// Looking at pictures with a model that can see them (#540): after `reads`, whose wrap of `read` its own wrap follows.
	pictureLook,
	scratch,
	// An argument sent as a JSON string read as the value it encodes (#572): after every feature's tools are made.
	stringArguments,
	variables,
	coauthor,
	priority,
	keepAwake,
	thinkingNotices,
	wakes,
	background,
	heed,
	localRun,
	order,
	localModels,
	// What is pushed to paired phones (#689): it follows the `needs` and `limits` events as they are sent, wherever it
	// stands here, since it listens from when it is made; requests of a device's own, with no greeting.
	devicePushes,
	// Agents of a project, and templates (#457): requests only, with no greeting of its own.
	projectAgents,
	projectLimits,
	// The record of changes, and the orchestrator's tools to change its project (#465): no greeting of its own either.
	changes,
	// One conversation with the orchestrator, and Start fresh (#466): no greeting of its own either.
	orchestrator,
	// Carrying over (#458): requests, and the `projects` event's `carryOver`, with no greeting of its own.
	carryOver,
	// What a paired phone may see of the Mac's folders and files (#698): requests only, with no greeting of its own.
	folders,
	// Presenting (#946): the `present` tool, `pi2.presented` and its files, drawing pages through the app, and its requests.
	presented,
	// The projects epic (docs/projects.md). Their greetings go to an app in this order (4.4).
	projects,
	projectRules,
	needs,
	reports,
	work,
	github,
	// Teams (docs/projects.md, section 15): their greetings last (4.4); each piece adds its line in teamfeatures.ts.
	...TEAM_FEATURES,
];
