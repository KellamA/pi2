// Needs you (#462): one list of everything that waits for the person. docs/projects.md, 3.9, is the contract this file
// builds, and its names and shapes are the contract's.
//
// The list has two sources. The Inbox (state.ts) holds what a tool call waits on, approvals and `ask_user` questions,
// in memory as today. `pi2.needs`, here, holds what holds no call: a question or decision an agent put with `needs_you`
// and carried on, a request for more reach, a proposed rule, a start refused for a limit. Those are stored, so they
// survive a restart, and stay until answered or withdrawn.
//
// Every answer, by whichever route (`needs.answer`, and today's `inbox.decide` and `inbox.answer`), goes through one
// function, `claim`, which takes the item off the list in the same step it reads it, so it is taken exactly once.
//
// What an answer to the other kinds does is registered by other files, each through `onAnswer(kind, handler)`; an answer
// to a kind with none registered (a stand-in engine in a test) is refused and the item stays:
//
// - `reach` and `rule`: a request for more reach, allowed or refused, and a proposed rule, accepted or not. changes.ts
//   (#465) registers both as the engine makes its feature, and puts them through the orchestrator's tools.
// - `limit` (#464, projectlimitstarts.ts): a start refused for a limit, started anyway or left.
//
// Questions and decisions are this file's own: the answer is given to the conversation that asked as a wake of the kind
// `answer` (wakes.ts). One a worker (a sub-chat) put is given to it while its run goes, and once the run has ended to
// the conversation that handed it the work, saying whose question it was (#507; wakes.ts, `relay`).

import { createHash } from "node:crypto";
import { types } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { type CommitChange, type ConversationId, defineDoc, defineTool, type JsonObject, LiveDoc, type SessionDocToken, type TaskId, type ToolExecutionResult, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { Client } from "./clients.ts";
import type { Host } from "./extensions.ts";
import type { Engine, Feature } from "./features.ts";
import { allProjects, inProject, type LimitReading, Projects, type Start, type SwitchName } from "./projects.ts";
import { latestReport } from "./reports.ts";
import { type AgentProfile, Agents, type InboxItem, Library, type Meta, runsAs } from "./state.ts";
import { askedInOf, type CardOrigin, leadNeedRefusal, needStatus, PERSON_ONLY_KINDS, type LeadNeed, type NeedAnswerSite, type NeedAsker, type PersonOnlyCardFacts, type PersonOnlyCardReader, type PersonOnlyCardRow, personOnlyCardsFor } from "./needstree.ts";
import { addTeamNews, deviceSeesIn, deviceSeesWorkListIn, effectiveSwitches, isWatcher, pathOf, retainedTeamConversationIn, storedProjectTeamsIn, storedTeamIn, storedTeamOfAgentIn, type Team, Teams, teamOf, teamOfAgent, teamOfConversation, teamRecord, teamsEventIn, teamsOn, type TeamsRow, type TeamsViewer, unavailableTeamPlacement } from "./teams.ts";
import { chatIdOf } from "./versions.ts";
import { arrivedIn, arriveIn, Wakes } from "./wakes.ts";
import { answerGoesTo } from "./orchestrator.ts";
import { repeated } from "./requests.ts";
import { actingForDevice } from "./reach.ts";
// Types only: teamtool.ts imports this file, and the type import is erased, so no runtime cycle is added.
import type { TeamActionHandler } from "./teamtool.ts";

// ---- What is stored (3.9)

export type Choice = { id: string; label: string };

/** A change to what agents may do, as an agent asked for it (7.2): changes.ts puts it and acts on its answer. */
export type ReachChange = {
	/** What it changes, as the person reads it: "Let Forge run commands without asking (Full access)". */
	summary: string;
	target: { kind: "project" } | { kind: "agent"; id: string } | { kind: "rule"; id: string };
	fields: { name: string; before: unknown; after: unknown }[];
	/**
	 * The change of section 3.12 it would be, once allowed: an `Op` (changes.ts), which puts every one. Typed `unknown` here
	 * so that what is stored is read as data, and checked again when it is allowed.
	 */
	op: unknown;
	/** An agent's Undo of this change that had to be asked for: allowing it marks that change undone. */
	undoes?: number;
};

type StoredBase = {
	/** "n" and a number from `next`. Never reused. */
	id: string;
	projectId: string;
	/** The conversation that asked, or (for a limit) the orchestrator's conversation the start was for. */
	conversationId: number;
	/** The tool call that put it there, so that the call run again after a crash finds it rather than putting another. */
	callId: string | null;
	createdAt: number;
};

/** Put in a sub-chat whose run was handed a work item (`work assign`): its number, for the card (#507). */
type OnWork = { work?: number };

/**
 * A decision about something an agent presented (`present`, presented.ts, #946): the presentation and its version, the
 * conversation named as the app names it. The card shows its pictures with the choices.
 */
export type PresentationRef = { conversationId: number; presentation: string; version: number };
type AboutPresentation = { presentation?: PresentationRef };

export type StoredNeed =
	| (StoredBase & OnWork & { kind: "question"; question: string })
	| (StoredBase & OnWork & AboutPresentation & { kind: "decision"; question: string; choices: Choice[]; words: boolean })
	| (StoredBase & { kind: "reach"; change: ReachChange; why: string | null })
	| (StoredBase & { kind: "rule"; text: string; binds: "orchestrator" | "everyone"; why: string | null })
	| (StoredBase & { kind: "limit"; start: Start; limit: LimitReading; confirmed?: LimitReading[] });

type AnyStoredNeed = StoredNeed | RegisteredStoredNeed;
/** Engine-owned facts, never card data. News itself has only a status and a reference, not the words to quote. */
type NeedOrigin = {
	asked?: "needs_you";
	forPerson?: true;
	submissionId?: number;
	news?: { recipient: string; quote?: true };
	/** Only on a card of the nine person-only kinds, and only as its owner gave it to `putTeamNeed` (15.4). */
	card?: CardOrigin;
};
/**
 * What a card's owner gives `putTeamNeed`: the origin, or `proposal`, the Needs you card id ("n12") of the waiting
 * `teamLead` or `teamSettings` card a plan's item comes from, never a stored plan's or another proposal's own id. The item
 * takes that card's stored origin as it is, never the plan's requester; a card no longer waiting, stored under another
 * id, or with none, leaves the item unresolved. This proves only whose the origin is: before a plan's items are
 * activated, their caller must still prove that the plan came from that card and keeps its target.
 */
export type TeamCardOrigin = CardOrigin | { proposal: string };
export type NeedsDoc = {
	items: Record<string, StoredNeed>;
	next: number;
	/** Kept apart from the built-in store's readers. Absent until the first registered card is put. */
	registeredItems?: Record<string, RegisteredStoredNeed>;
	origins?: Record<string, NeedOrigin>;
	leadReceipts?: Record<string, LeadReceipt>;
};

const emptyNeeds = (): NeedsDoc => ({ items: {}, next: 1 });

/**
 * What is stored of Needs you. Made by the first need put, never at start.
 * Its token is a plain JSON object's, since what a reach request or a limit card holds is typed `unknown` in places;
 * `needsIn` gives it its type.
 */
export const Needs = defineDoc<JsonObject>({
	kind: "pi2.needs",
	version: 1,
	scope: "session",
	initial: () => emptyNeeds() as unknown as JsonObject,
	checkpointWhen: () => true,
});

/** `pi2.needs` in the commit `tx`, to change. */
export const needsIn = async (tx: Tx): Promise<NeedsDoc> => (await tx.doc(Needs)) as unknown as NeedsDoc;

// ---- What is sent (the `needs` event and `needs.list`)

type WireBase = {
	id: string;
	/** Null: an approval or question of a conversation in no project. */
	projectId: string | null;
	conversationId: number;
	rootConversationId: number;
	title: string;
	rootTitle: string;
	/** The agent the conversation runs as, and its name. */
	agentId: string | null;
	agentName: string | null;
	/** Whether the agent is held until it is answered: true for approvals and ask_user questions only. */
	blocking: boolean;
	createdAt: number;
	/**
	 * Who asks in a tree of teams (docs/projects.md 15.4, 15.10): set by piece 13 on an item of a team under the top, with
	 * `line` as "Web › Worker"; absent everywhere else. Placed ahead of it by piece 2b (T31), so that it is a known member
	 * of an approval's alert (pushes.ts) and left out for a device that may not see its team (teams.ts).
	 */
	askedIn?: { team: string; line: string; watcher: boolean };
};

export type ApprovalAnswer = "once" | "always" | "rule" | "deny";

export type NeedItem =
	| (WireBase & {
			kind: "approval";
			tool: string;
			arguments: unknown;
			question: string | null;
			site?: string;
			when?: string;
			rule?: { words: string[]; folder: string; worktrees?: true };
			background?: true;
			/** Set when a switch of 8.1 that is off asked: which. Then `answers` is ["once", "deny"]. */
			projectSwitch?: SwitchName;
			/** The answers it takes. */
			answers: ApprovalAnswer[];
	  })
	| (WireBase & OnWork & { kind: "question"; question: string })
	| (WireBase & OnWork & AboutPresentation & { kind: "decision"; question: string; choices: Choice[]; words: boolean })
	| (WireBase & { kind: "reach"; change: ReachChange; why: string | null })
	| (WireBase & { kind: "rule"; text: string; binds: "orchestrator" | "everyone"; why: string | null })
	| (WireBase & { kind: "limit"; start: Start; limit: LimitReading });

export type NeedKind = NeedItem["kind"] | RegisteredKind;

/** One shape for every answer, by kind. */
export type NeedAnswer =
	| { kind: "approval"; decision: ApprovalAnswer }
	| { kind: "question"; text: string }
	| { kind: "decision"; choice: string }
	| { kind: "decision"; text: string }
	| { kind: "reach"; allow: boolean }
	| { kind: "rule"; accept: false }
	| { kind: "rule"; accept: true; text?: string; binds?: "orchestrator" | "everyone" }
	| { kind: "limit"; start: boolean }
	| RegisteredNeedAnswer;

/**
 * A kind's owner augments this map with `{ data, answer, item }` payload types, and registers the kind below.
 * None of the payload types include `kind`. `data` lives inside the stored card; engine-wide marks stay beside it.
 */
export interface NeedKindTypes {}

type BuiltinNeedKind = NeedItem["kind"];
type RegisteredKind = Exclude<keyof NeedKindTypes & string, BuiltinNeedKind>;
type KindField<K extends RegisteredKind, F extends "data" | "answer" | "item"> = NeedKindTypes[K] extends Record<F, object> ? NeedKindTypes[K][F] : never;
type RegisteredStoredNeed = { [K in RegisteredKind]: StoredBase & { kind: K; data: KindField<K, "data"> } }[RegisteredKind];
export type RegisteredNeedItem = { [K in RegisteredKind]: WireBase & { kind: K } & KindField<K, "item"> }[RegisteredKind];
type RegisteredNeedAnswer = { [K in RegisteredKind]: { kind: K } & KindField<K, "answer"> }[RegisteredKind];

export type StoredKind = AnyStoredNeed["kind"];

/**
 * What a kind's handler may ask of `claim`: keep the item waiting (as it changed it), and do something once stored.
 * `held`: a limit card's start was held again, on this new reading, and the card is kept with it (#953).
 */
export type AnswerOutcome = { keep?: true; after?: () => Promise<void>; held?: LimitReading };
/** What `needs.answer` answers: nothing, or that the start the card holds was held again, and on which reading. */
export type AnswerResult = Record<string, never> | { held: true; limit: LimitReading };

/**
 * What a kind's answer does (3.9): run inside the commit that takes the item off the list, so the answer and its effect
 * are stored together, once. Throwing refuses the answer and leaves the item waiting, as it was.
 */
export type AnswerHandler<K extends StoredKind> = (tx: Tx, need: Extract<AnyStoredNeed, { kind: K }>, answer: Extract<NeedAnswer, { kind: K }>, prepared?: unknown) => Promise<AnswerOutcome | undefined>;
export type PreparedAnswer = { value: unknown; settle(committed: boolean): Promise<void> };
/**
 * `device`: the answering device's id, given as a string or with a proof. `proof`: the very `NeedDeviceProof` `claim` was
 * given and has just checked, the same object, only when the answer came with one (`needs.answer`'s `deviceProofOf`):
 * a device's id alone never gives a preparer one. It is live, for the preparation's own checks, and never stored.
 */
type AnswerPreparer<K extends StoredKind> = (need: Extract<AnyStoredNeed, { kind: K }>, answer: NeedAnswer, device?: string, proof?: NeedDeviceProof) => Promise<PreparedAnswer | undefined> | undefined;
/**
 * A paired device's proof for its answer to a stored card (15.13, piece 13 parts 5b and 5c1), built by `needs.answer`
 * (`deviceProofOf`) from the one authenticated client that sent the answer, with the standing remote.ts wires, so that
 * this file imports nothing of the channel's (remote.ts imports this one). `standingIn` is that exact client's standing
 * in the commit given (`deviceAnswerStandingIn`, remote.ts), undefined when it stands; `seesIn`, whether `device` may see the card as committed there, given a copy. `claim` asks
 * both, standing first, before anything is prepared or said of the card, and again in the commit that takes it. The
 * Inbox's items are not this proof's: they are answered as before.
 */
export type NeedDeviceProof = {
	device: string;
	standingIn(tx: Tx): Promise<string | undefined>;
	seesIn(tx: Tx, need: Readonly<AnyStoredNeed>): Promise<boolean>;
};

// ---- Words

/** A second answer to the same item, by whichever route. */
export const GONE = "This is no longer waiting: it was answered or withdrawn.";
/** The longest answer in words. */
export const MAX_ANSWER = 20_000;
/** The longest question `needs_you` puts. */
export const MAX_QUESTION = 2_000;
/** The longest label of a choice, and how many choices a decision has. */
export const MAX_CHOICE = 60;
export const MIN_CHOICES = 2;
export const MAX_CHOICES = 6;

const KINDS: readonly BuiltinNeedKind[] = ["approval", "question", "decision", "reach", "rule", "limit"];
// The proposals whose plans' items inherit their origin, and the kinds of card a plan puts (15.4, 15.7).
const PROPOSAL_KINDS: ReadonlySet<string> = new Set(["teamLead", "teamSettings"]);
const PLAN_KINDS: ReadonlySet<string> = new Set(["teamPlanItem", "commandCheck", "toolCheck", "workWake"]);
const DECISIONS: readonly ApprovalAnswer[] = ["once", "always", "rule", "deny"];
/** How each kind is named in a refusal. */
const NAMED: Record<BuiltinNeedKind, string> & Partial<Record<RegisteredKind, string>> = {
	approval: "a request for approval",
	question: "a question",
	decision: "a decision",
	reach: "a request for more reach",
	rule: "a proposed rule",
	limit: "a start held back by a limit",
};

// ---- State

/** The engine's host, for the Inbox and the conversations; and the engine. Set as the engine makes the feature. */
let wired: Host | undefined;
let running: Engine | undefined;
/** `pi2.needs` as last stored. */
let current: NeedsDoc = emptyNeeds();
/** Counts reads of the document, so a slow read never replaces a later one's. */
let reads = 0;
/** The last `needs` event sent, so a change that changes nothing in it sends none (4.3). */
let sent = "";
const handlers = new Map<StoredKind, AnswerHandler<never>>();
const preparers = new Map<StoredKind, AnswerPreparer<never>>();
const preparing = new Map<string, Promise<void>>();

export type NeedKindDefinition<K extends RegisteredKind> = {
	/** Fixed words of pi²'s for a refusal, never words taken from a card or an answer. */
	named: string;
	/** Pure form check. False or a throw gives the same fixed error; no answer data is echoed. */
	check: (answer: Readonly<Record<string, unknown>>) => answer is Extract<NeedAnswer, { kind: K }>;
	/** Select only public fields. Receives the card's data and public frame, not the stored item or its marks. */
	item: (data: Readonly<KindField<K, "data">>, frame: Readonly<WireBase>) => KindField<K, "item"> & Partial<Pick<WireBase, "agentId" | "agentName">>;
};
type RegisteredDefinition = { named: string; check: (answer: Readonly<Record<string, unknown>>) => boolean; item: (data: never, frame: WireBase) => object };
const registeredKinds = new Map<NeedKind, RegisteredDefinition>();

/** Install a kind's shape and projection. Its transactional handler is still registered through `onAnswer`. */
export function defineNeedKind<K extends RegisteredKind>(kind: K, definition: NeedKindDefinition<K>): void {
	if (KINDS.some((builtin: NeedKind) => builtin === kind) || registeredKinds.has(kind)) throw new Error(`Need kind already defined: ${kind}`);
	const { named, check, item } = definition;
	Object.defineProperty(NAMED, kind, { value: named });
	registeredKinds.set(kind, { named, check, item });
}

function checkRegistered(definition: RegisteredDefinition, answer: unknown): void {
	try {
		if (isObject(answer) && definition.check(answer)) return;
	} catch {
		// A validator's exception is not a refusal to send: it might include the input.
	}
	throw new Error(`The answer to ${definition.named} is not in the right form.`);
}

/**
 * What a kind's answer does, set by the issue that puts that kind (12.1): questions and decisions here, reach requests
 * and proposed rules #465, limit cards #464. One handler a kind; a second replaces the first. Approvals have none: their
 * answer goes to the call that waits.
 */
export function onAnswer<K extends StoredKind>(kind: K, handler: AnswerHandler<K>): void {
	handlers.set(kind, handler as unknown as AnswerHandler<never>);
}

/** Prepare a stored kind's answer outside its claim commit. One preparer a kind; a second replaces the first. */
export function onPrepare<K extends StoredKind>(kind: K, prepare: AnswerPreparer<K>): void {
	preparers.set(kind, prepare as unknown as AnswerPreparer<never>);
}

type NeedToPut<T> = DistributiveOmit<T, "id" | "createdAt"> & { createdAt?: number };

/**
 * Put a need on the list, in the commit `tx` that makes what it is about. A call run again after a crash (same
 * `callId`) gets the one it put. The project must exist and not be deleted.
 */
export function putNeed(tx: Tx, given: NeedToPut<StoredNeed>): Promise<StoredNeed>;
export function putNeed(tx: Tx, given: NeedToPut<RegisteredStoredNeed>): Promise<RegisteredStoredNeed>;
export function putNeed(tx: Tx, given: NeedToPut<AnyStoredNeed>): Promise<AnyStoredNeed> {
	return insertNeed(tx, given);
}

/**
 * Unwired Teams producers opt in here, without stamping needs_you provenance. `origin`, a card of the nine person-only
 * kinds only, is kept privately with a new card; a card found again for its call keeps what it was put with.
 */
export function putTeamNeed(tx: Tx, given: NeedToPut<StoredNeed>): Promise<StoredNeed>;
export function putTeamNeed(tx: Tx, given: NeedToPut<RegisteredStoredNeed>, origin?: TeamCardOrigin): Promise<RegisteredStoredNeed>;
export function putTeamNeed(tx: Tx, given: NeedToPut<AnyStoredNeed>, origin?: TeamCardOrigin): Promise<AnyStoredNeed> {
	return insertNeed(tx, given, recordNeedNews, undefined, origin === undefined ? undefined : checkedCardOrigin(given, origin));
}

const BAD_ORIGIN = "This card's origin is not valid.";
// Ids are opaque and whole: a project agent's is its name's slug and a UUID, which can pass 200 characters. They are
// checked against the committed records, never cut.
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const hasExactly = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
	isObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** The origin's form, copied to plain scalars: no other field is kept, and nothing of what is wrong is echoed. */
function checkedCardOrigin(given: { kind: string; projectId: string }, origin: unknown): TeamCardOrigin {
	if (!PERSON_ONLY_KINDS.has(given.kind)) throw new Error(BAD_ORIGIN);
	if (hasExactly(origin, ["proposal"])) {
		if (!PLAN_KINDS.has(given.kind) || !isId(origin.proposal)) throw new Error(BAD_ORIGIN);
		return { proposal: origin.proposal };
	}
	const card = hasExactly(origin, ["projectId", "team", "by"]) ? copiedCardOrigin(origin) : undefined;
	if (card === undefined || card.projectId !== given.projectId) throw new Error(BAD_ORIGIN);
	return card;
}

function copiedCardOrigin(origin: Record<string, unknown>): CardOrigin | undefined {
	const { projectId, team, by } = origin;
	if (!isId(projectId) || !isId(team)) return;
	if (hasExactly(by, ["person"]) && by.person === true) return { projectId, team, by: { person: true } };
	if (hasExactly(by, ["agentId", "conversationId"]) && isId(by.agentId) && Number.isSafeInteger(by.conversationId) && (by.conversationId as number) > 0) {
		return { projectId, team, by: { agentId: by.agentId, conversationId: by.conversationId as number } };
	}
}

/**
 * A new card's origin, as committed in `tx`: one given is checked against the records (its team live in its project, its
 * agent's conversation in that project and run as that agent), and refused if it does not fit; an inherited one is the
 * waiting proposal's own, or none.
 */
async function cardOriginIn(tx: Tx, doc: NeedsDoc, projectId: string, origin: TeamCardOrigin): Promise<CardOrigin | undefined> {
	if ("proposal" in origin) {
		const source = waitingCard(doc, projectId, origin.proposal, cardRecordNames(doc));
		return source !== undefined && PROPOSAL_KINDS.has(source.kind) ? source.origin : undefined;
	}
	if (origin.team !== projectId) {
		const team = await storedTeamIn(tx, origin.team);
		if (team?.projectId !== projectId || team.removedAt !== undefined) throw new Error(BAD_ORIGIN);
	}
	if ("agentId" in origin.by) {
		const { conversations } = await tx.doc(Library), key = String(origin.by.conversationId);
		const meta = Object.hasOwn(conversations, key) ? conversations[key] : undefined;
		if (meta?.projectId !== projectId || runsAs(meta, (await tx.doc(Agents)).agents) !== origin.by.agentId) throw new Error(BAD_ORIGIN);
	}
	return origin;
}

/**
 * A decision a conversation's own call puts and does not wait on (present with `wait: false`). A sub-chat's keeps its
 * asking run privately, as its needs_you ask does: the run alone, no `asked`, so no lead may answer it, and no news.
 * Any other conversation's is put as `putNeed` puts it. A card found again for the call is returned as it was.
 */
export async function putAskedDecision(tx: Tx, given: NeedToPut<Extract<StoredNeed, { kind: "decision" }>>, taskId: TaskId): Promise<StoredNeed> {
	const meta = (await tx.doc(Library)).conversations[String(given.conversationId)];
	if (meta?.parent === undefined || meta.version === true) return putNeed(tx, given);
	return (await insertNeed(tx, given, undefined, { forPerson: false, taskId })) as StoredNeed;
}

async function insertNeed(tx: Tx, given: NeedToPut<AnyStoredNeed>, placed?: typeof recordNeedNews, ask?: { forPerson: boolean; taskId: TaskId }, origin?: TeamCardOrigin): Promise<AnyStoredNeed> {
	const doc = await needsIn(tx);
	const registered = registeredKinds.has(given.kind);
	if (!registered && !isBuiltinStoredKind(given.kind)) throw new Error("This need kind is not registered");
	const previous = registered ? doc.registeredItems : doc.items;
	// The asking run, from the call's committed task slot and the live run, flat or Teams: never from a report.
	const submissionId = ask === undefined ? undefined : await askingSubmissionIn(tx, given.conversationId, ask.taskId);
	if (given.callId !== null && previous !== undefined) {
		const earlier = placed === undefined && ask === undefined ? Object.values(previous).find((need) => need.callId === given.callId) : Object.values(previous).find((need) => {
			const askedInRun = doc.origins?.[need.id]?.submissionId;
			return need.conversationId === given.conversationId && need.callId === given.callId && (askedInRun === undefined || askedInRun === submissionId);
		});
		if (earlier !== undefined) return earlier;
	}
	const project = (await tx.doc(Projects)).projects[given.projectId];
	if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${given.projectId}`);
	// Only for a new card, after the call's earlier one is returned as it was: never added to or changed on one waiting.
	const card = origin === undefined ? undefined : await cardOriginIn(tx, doc, given.projectId, origin);
	const need = { ...given, id: `n${doc.next}`, createdAt: given.createdAt ?? Date.now() } as AnyStoredNeed;
	doc.next += 1;
	// Assign the first card with the bucket; a durable draft copies the object assigned to it.
	if (registered && doc.registeredItems === undefined) doc.registeredItems = { [need.id]: need as RegisteredStoredNeed };
	else {
		const items: Record<string, AnyStoredNeed> = registered ? doc.registeredItems! : doc.items;
		items[need.id] = need;
	}
	if (card !== undefined) {
		// A new id has no origin yet; assign the first entry with the bucket, as below.
		if (doc.origins === undefined) doc.origins = { [need.id]: { card } };
		else doc.origins[need.id] = { card };
	}
	if (placed !== undefined) await placed(tx, doc, need, ask === undefined ? undefined : { forPerson: ask.forPerson, submissionId });
	// Flat, or Teams off for the project: the run alone, which grants no lead authority (no `asked`).
	if (submissionId !== undefined && (need.kind === "question" || need.kind === "decision") && doc.origins?.[need.id] === undefined) {
		if (doc.origins === undefined) doc.origins = { [need.id]: { submissionId } };
		else doc.origins[need.id] = { submissionId };
	}
	return need;
}

function clearNeedOrigin(doc: NeedsDoc, id: string): void {
	if (doc.origins === undefined || !Object.hasOwn(doc.origins, id)) return;
	delete doc.origins[id];
	if (Object.keys(doc.origins).length === 0) delete doc.origins;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Take a need off the list without an answer, in the commit `tx`: the item, or undefined if it was not waiting. */
export async function withdrawNeed(tx: Tx, id: string): Promise<AnyStoredNeed | undefined> {
	const doc = await needsIn(tx);
	if (doc.origins !== undefined) clearNeedOrigin(doc, id);
	const need = doc.items[id];
	if (need === undefined && doc.registeredItems !== undefined) {
		const registered = doc.registeredItems[id];
		if (registered !== undefined) delete doc.registeredItems[id];
		return registered;
	}
	if (need !== undefined) delete doc.items[id];
	if (need?.kind === "decision" && need.presentation !== undefined) await presentationEnded?.(tx, need, { ended: "withdrawn" });
	return need;
}

/** How a question about a presentation ended, as `pi2.presented` keeps it (presented.ts). */
export type PresentationEnd = { chose: string } | { words: string } | { ended: "withdrawn" | "messaged" | "stopped" };

/** What presented.ts does when a stored decision about a presentation ends: in the commit that ends it (#946). */
let presentationEnded: ((tx: Tx, need: Extract<StoredNeed, { kind: "decision" }>, end: PresentationEnd) => Promise<void>) | undefined;
export function onPresentationEnded(handler: typeof presentationEnded): void {
	presentationEnded = handler;
}

/**
 * What a `present` question that waits (an Inbox item with `choices`) gives its call: the choice's label or the words,
 * as JSON, so that the call can tell one from the other whatever the words say (presented.ts reads it back).
 */
export type PresentedAnswer = { chose: string; choice: string } | { words: string };

const isBuiltinStoredKind = (kind: string) => kind !== "approval" && (KINDS as readonly string[]).includes(kind);

/** The built-in needs stored and waiting, oldest first: a plain copy. */
export function storedNeeds(): StoredNeed[] {
	return builtInNeeds(current);
}

function builtInNeeds(doc: NeedsDoc): StoredNeed[] {
	return Object.values(structuredClone(doc.items)).filter((need) => isBuiltinStoredKind(need.kind)).sort(oldestFirst);
}

const allStored = (doc: NeedsDoc): AnyStoredNeed[] => [...Object.values(doc.items), ...Object.values(doc.registeredItems ?? {})];

const oldestFirst = (a: { createdAt: number; id: string }, b: { createdAt: number; id: string }) => a.createdAt - b.createdAt || a.id.localeCompare(b.id, "en", { numeric: true });

// ---- Answers

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** An answer in words: 1 to 20,000 characters, and not only spaces. */
function words(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be text`);
	if (value.trim() === "") throw new Error("The answer is empty");
	if (value.length > MAX_ANSWER) throw new Error(`An answer can be ${MAX_ANSWER.toLocaleString("en")} characters at most; this one is ${value.length.toLocaleString("en")}`);
	return value;
}

/** An answer as a request gives it, checked against the shape of its kind (3.9), whatever it answers. */
export function checkAnswer(given: unknown): NeedAnswer {
	if (!isObject(given)) throw new Error("answer must be an object with a kind");
	const kind = given.kind as BuiltinNeedKind;
	const registered = registeredKinds.get(kind);
	if (registered !== undefined) {
		checkRegistered(registered, given);
		return given as NeedAnswer;
	}
	if (!KINDS.includes(kind)) throw new Error(`Unknown kind of answer: ${repeated(given.kind)}`);
	const flag = (field: string) => {
		if (typeof given[field] !== "boolean") throw new Error(`${field} must be true or false`);
		return given[field] as boolean;
	};
	switch (kind) {
		case "approval": {
			if (!DECISIONS.includes(given.decision as ApprovalAnswer)) throw new Error("decision must be once, always, rule or deny");
			return { kind, decision: given.decision as ApprovalAnswer };
		}
		case "question":
			return { kind, text: words(given.text, "text") };
		case "decision": {
			if (given.choice !== undefined && given.text !== undefined) throw new Error("Give either a choice or an answer in words, not both");
			if (given.choice !== undefined) {
				if (typeof given.choice !== "string") throw new Error("choice must be a choice's id");
				return { kind, choice: given.choice };
			}
			if (given.text === undefined) throw new Error("Give a choice, or an answer in words");
			return { kind, text: words(given.text, "text") };
		}
		case "reach":
			return { kind, allow: flag("allow") };
		case "rule": {
			if (!flag("accept")) return { kind, accept: false };
			if (given.text !== undefined) words(given.text, "text");
			if (given.binds !== undefined && given.binds !== "orchestrator" && given.binds !== "everyone") throw new Error("binds must be orchestrator or everyone");
			return {
				kind,
				accept: true,
				...(given.text === undefined ? {} : { text: given.text as string }),
				...(given.binds === undefined ? {} : { binds: given.binds as "orchestrator" | "everyone" }),
			};
		}
		case "limit":
			return { kind, start: flag("start") };
	}
}

/** The answers an approval takes: what the Inbox offers it, or only Allow Once and Deny when a project's switch asked. */
export function answersOf(item: InboxItem): ApprovalAnswer[] {
	if (item.projectSwitch !== undefined) return ["once", "deny"];
	// As the Inbox's card offers "always": never for a schedule, each of which is a decision of its own, and not for a
	// browser action with no site to name.
	const always = item.tool !== "schedule_task" && !(item.tool === "browser" && (item.site ?? "") === "");
	return ["once", ...(item.rule !== undefined ? ["rule" as const] : []), ...(always ? ["always" as const] : []), "deny"];
}

/** What the waiting call is given for `answer`, or why it does not answer `item`. */
function inboxAnswer(item: InboxItem, answer: NeedAnswer): string {
	// A `present` question (#946): a decision on the wire, answered by a choice or in words; `inbox.answer`'s words too.
	if (item.kind === "question" && item.choices !== undefined) {
		// Words are bounded on every route, `inbox.answer`'s too, as `checkAnswer` bounds them: they are kept in the record.
		if (answer.kind === "question") return JSON.stringify({ words: words(answer.text, "text") } satisfies PresentedAnswer);
		if (answer.kind !== "decision") throw new Error(`This is ${NAMED.decision}, not ${NAMED[answer.kind]}`);
		if ("text" in answer) return JSON.stringify({ words: words(answer.text, "text") } satisfies PresentedAnswer);
		const chosen = item.choices.find((choice) => choice.id === answer.choice);
		if (chosen === undefined) throw new Error(`There is no choice ${repeated(answer.choice)} in this decision`);
		return JSON.stringify({ chose: chosen.label, choice: chosen.id } satisfies PresentedAnswer);
	}
	if (item.kind === "question") {
		if (answer.kind !== "question") throw new Error(`This is ${NAMED.question}, not ${NAMED[answer.kind]}`);
		return answer.text;
	}
	if (answer.kind !== "approval") throw new Error(`This is ${NAMED.approval}, not ${NAMED[answer.kind]}`);
	// "rule" carries no words: the rule is the one the engine offered with the request.
	if (answer.decision === "rule" && item.rule === undefined) throw new Error("That request did not offer an allowed command");
	// A project's switch that is off asks to allow one action at a time (projects.ts, `requireSwitch`).
	if (item.projectSwitch !== undefined && answer.decision !== "once" && answer.decision !== "deny") throw new Error("This can only be allowed once, or denied: the project's settings ask each time");
	// "always" where the card does not offer it (a schedule, a browser action with no site) is taken as today: the tool
	// counts it as once, remembering nothing. `inbox.decide` has always taken it, and today's approvals work as before.
	return answer.decision;
}

/** Why `answer` does not answer the stored `need`; nothing when it does. */
function checkStored(need: AnyStoredNeed, answer: NeedAnswer): void {
	if (answer.kind !== need.kind) throw new Error(`This is ${NAMED[need.kind]}, not ${NAMED[answer.kind]}`);
	const registered = registeredKinds.get(need.kind);
	if (registered !== undefined) return checkRegistered(registered, answer);
	if (need.kind === "decision" && answer.kind === "decision") {
		if ("choice" in answer && !need.choices.some((choice) => choice.id === answer.choice)) throw new Error(`There is no choice ${repeated(answer.choice)} in this decision`);
		if ("text" in answer && !need.words) throw new Error("This decision takes one of its choices, not an answer in words");
	}
}

/**
 * Answer item `id`, of either source, with `answer`: the one way any route takes an answer (3.9). It takes the item off
 * the list in the same step it reads it, so a second answer, by whichever route or app, finds it gone and changes
 * nothing. An answer of the wrong kind, or not among the item's answers or choices, is refused and leaves it waiting.
 *
 * An approval or `ask_user` question answers the call that waits on it, as `inbox.decide` and `inbox.answer` did. A
 * stored need is taken in one commit with what its kind's handler (`onAnswer`) does.
 *
 * `from`: the paired device that answers, by its id, or with a `NeedDeviceProof`, which `needs.answer` gives for every
 * device's answer (`deviceProofOf`). With a proof, a stored card is proved, its device's standing then the card as committed, after any
 * other claim of it ends and before a preparer or a changed reading is told anything, and again in the commit that
 * takes it, before the answer's form is checked or its handler runs, for Leave as for Start. Any failure answers GONE
 * and leaves the card as it was; what a preparer made is settled as not committed. The kind's preparer is given that
 * same proof, after it has been asked, so that it may ask it again in its own commits; a device's id alone gives none.
 */
export async function claim(id: string, answer: NeedAnswer, from?: string | NeedDeviceProof): Promise<AnswerResult> {
	if (wired === undefined || running === undefined) throw new Error("Needs you is not running");
	const proof = typeof from === "object" ? from : undefined;
	const device = proof?.device ?? (typeof from === "string" ? from : undefined);
	if (wired.inbox.get(id) !== undefined) {
		if (wired.inbox.take(id, (item) => inboxAnswer(item, answer)) === undefined) throw new Error(GONE);
		return {};
	}
	const seen = current.items[id] ?? current.registeredItems?.[id];
	const previous = preparing.get(id);
	if (seen === undefined && previous === undefined) throw new Error(GONE);
	const engine = running;
	const checkReading = (need: AnyStoredNeed) => {
		if (need.kind === "limit" && seen?.kind === "limit" && answer.kind === "limit" && answer.start && need.limit.id !== seen.limit.id) {
			throw new Error("The limit reading changed. Look at it again before allowing this start.");
		}
	};
	const take = (prepared?: unknown) => engine.harness().commit(async (tx) => {
		// From a paired device: the agent's save this answer makes holds a folder it adds for the agent to read to what that
		// device may add, at the write itself (agentrequests.ts, #1464).
		if (device !== undefined) actingForDevice(tx, device);
		if (proof !== undefined) await standsIn(tx, proof);
		const doc = await needsIn(tx);
		const items = bucketOf(doc, id);
		const need = items[id];
		if (need === undefined) throw new Error(GONE);
		if (proof !== undefined) await seenIn(tx, proof, need);
		checkStored(need, answer);
		checkReading(need);
		const handler = handlers.get(need.kind) as AnswerHandler<StoredKind> | undefined;
		// Until the issue that puts this kind registers what its answer does (12.1), nothing could act on it: the answer is
		// refused rather than lost, and the item stays.
		if (handler === undefined) throw new Error(`pi² cannot act on an answer to ${NAMED[need.kind]} yet`);
		return takeStoredIn(doc, items, id, need, (taken) => handler(tx, taken as never, answer as never, prepared));
	}, engine.context());
	const prepare = seen === undefined ? undefined : preparers.get(seen.kind);
	let release: (() => void) | undefined;
	let outcome: AnswerOutcome | undefined;
	try {
		let prepared: PreparedAnswer | undefined;
		if (prepare !== undefined || previous !== undefined) {
			let done!: () => void;
			const turn = new Promise<void>((resolve) => { done = resolve; });
			preparing.set(id, turn);
			release = () => {
				if (preparing.get(id) === turn) preparing.delete(id);
				done();
			};
			if (previous !== undefined) await previous;
			// Under a device's proof, the card is proved and read as committed after any wait, and only that card is prepared.
			const latest = proof === undefined ? current.items[id] ?? current.registeredItems?.[id] : await engine.harness().commit(async (tx) => {
				await standsIn(tx, proof);
				const need = bucketOf(await needsIn(tx), id)[id];
				if (need === undefined) throw new Error(GONE);
				await seenIn(tx, proof, need);
				return detached(need);
			}, engine.context());
			if (latest === undefined) throw new Error(GONE);
			checkReading(latest);
			const pending = prepare?.(structuredClone(latest) as never, answer, device, proof);
			if (pending !== undefined) prepared = await pending;
			else { release(); release = undefined; } // A disabled preparer does not add an await or serialize the old claim path.
		}
		let committed = false;
		try {
			outcome = await take(prepared?.value);
			committed = true;
		} finally {
			if (prepared !== undefined) {
				try { await prepared.settle(committed); }
				catch (error) {
					try { engine.log("could not settle a prepared Needs you answer:", error); }
					catch { /* A diagnostic must not change the answer's outcome. */ }
				}
			}
		}
		await reload(); // The next claim must see a kept card's new reading or that the card is gone.
	} finally {
		release?.();
	}
	await outcome?.after?.();
	return outcome?.held === undefined ? {} : { held: true, limit: outcome.held };
}

/** The bucket card `id` is kept in: the built-in items, or the registered kinds' once it is not among them. */
const bucketOf = (doc: NeedsDoc, id: string): Record<string, AnyStoredNeed> => doc.items[id] === undefined ? doc.registeredItems ?? doc.items : doc.items;

/** A plain copy of what a commit's draft holds: a durable draft is a proxy, which `structuredClone` cannot copy. */
const detached = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A device whose live standing fails, or whose check throws, is told only that the card is gone. */
async function standsIn(tx: Tx, proof: NeedDeviceProof): Promise<void> {
	let stands = false;
	try { stands = (await proof.standingIn(tx)) === undefined; } catch { /* No proof, and nothing of why. */ }
	if (!stands) throw new Error(GONE);
}

/** A card the device may not see, as committed in `tx`, is answered as one that is not there. */
async function seenIn(tx: Tx, proof: NeedDeviceProof, need: AnyStoredNeed): Promise<void> {
	let seen = false;
	try { seen = (await proof.seesIn(tx, detached(need))) === true; } catch { /* Unresolved is unseen. */ }
	if (!seen) throw new Error(GONE);
}

async function takeStoredIn<N extends AnyStoredNeed>(doc: NeedsDoc, items: Record<string, AnyStoredNeed>, id: string, need: N, act: (taken: N) => Promise<AnswerOutcome | undefined>): Promise<AnswerOutcome | undefined> {
	const taken = JSON.parse(JSON.stringify(need)) as N;
	delete items[id];
	const outcome = await act(taken);
	if (outcome?.keep === true) items[id] = taken;
	else if (doc.origins !== undefined) clearNeedOrigin(doc, id);
	return outcome;
}

// ---- Questions and decisions: the answer wakes the conversation that asked

/** A question as the person's line names it: "the question “Merge now…”". */
const quoted = (question: string) => {
	const line = question.replace(/\s+/g, " ").trim();
	return `“${line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line}”`;
};
const named = (question: string) => `the question ${quoted(question)}`;

/** What the agent is given: "The person answered your question “Merge now or after the release?”: After the release." */
export function answerText(question: string, answer: string): string {
	const said = answer.trim();
	if (said.includes("\n")) return `The person answered your question “${question}”:\n\n${said}`;
	return `The person answered your question “${question}”: ${said}${/[.!?…)”"']$/.test(said) ? "" : "."}`;
}

/** The longest piece of an answer the orchestrator's news quotes, as it quotes a message the person wrote (6.4). */
const NEWS_CHARS = 300;

/**
 * The advice that ends an answer relayed to the conversation that handed worker `chat` the work, the person's or a
 * lead's for them (#1621): that `agent` was not given it, never that its run has ended, since a later run may be going.
 */
const notGivenAdvice = (agent: string, chat: number) =>
	`This answer has not been given to ${agent}, whose sub-chat may still be working: check whether it is before you continue it. ` +
	`To carry on with the answer, continue the sub-chat: delegate with chat: ${chat}.`;

/**
 * What the conversation that handed worker `need.conversationId` the work is given, when the answer is not given to the
 * worker (#507): whose question it was, where and on what, what was asked, what the person answered, and how to continue
 * the sub-chat. It does not say the run has ended, since an answer can go while a run of the worker is still going (one
 * another run asked, or with no proven asker, #1621): only that the worker was not given it, and to check first. And the
 * label of its line, and the orchestrator's news if the worker is given it instead.
 */
export function relayWords(need: { conversationId: number; question: string; work?: number }, agent: string, title: string, said: string): { label: string; text: string; news: string } {
	const chat = need.conversationId;
	const place = `sub-chat ${chat}${title === "" ? "" : ` “${title}”`}${need.work === undefined ? "" : ` (on #${need.work})`}`;
	const answer = said.trim();
	const given = answer.includes("\n") ? `Their answer:\n\n${answer}` : `Their answer: ${answer}${/[.!?…)”"']$/.test(answer) ? "" : "."}`;
	const line = answer.replace(/\s+/g, " ");
	const excerpt = line.length > NEWS_CHARS ? `${line.slice(0, NEWS_CHARS).trimEnd()}…` : line;
	return {
		label: `${agent}'s question ${quoted(need.question)} in sub-chat ${chat}`,
		text:
			`The person answered the question ${agent} asked in ${place}: “${need.question}”\n\n${given}\n\n${notGivenAdvice(agent, chat)}`,
		news: `The person answered ${agent}'s question in sub-chat ${chat}: “${excerpt}”`,
	};
}

async function wakeWith(tx: Tx, need: StoredNeed & { question: string; work?: number }, said: string): Promise<AnswerOutcome> {
	const meta = (await tx.doc(Library)).conversations[String(need.conversationId)];
	if (meta?.parent !== undefined) {
		// A worker's: given to it as it works, or to its parent if its run has ended by then (wakes.ts decides, #507).
		const agents = running?.agents() ?? {};
		const agentId = runsAs(meta, agents);
		const agent = (agentId === undefined ? undefined : agents[agentId]?.name) ?? "an agent that was deleted";
		const words = relayWords(need, agent, meta.title, said);
		const text = answerText(need.question, said);
		// The run that asked, read before `takeStoredIn` clears the card's origin: only that run is steered with it (#1621).
		// Private to the wake's `relay`, which never leaves the engine and is stripped when the answer goes to the parent.
		const asked = (await needsIn(tx)).origins?.[need.id]?.submissionId;
		const relay = { label: words.label, text: words.text, news: { projectId: need.projectId, text: words.news }, ...(asked === undefined ? {} : { submissionId: asked }) };
		await arriveIn(tx, need.conversationId, { key: `answer:${need.id}`, kind: "answer", ref: need.id, label: named(need.question), ended: "was answered", text, relay }, { person: true });
		return { after: () => arrivedIn(need.conversationId) };
	}
	// Asked in an earlier conversation with the orchestrator: the answer goes to its current one (orchestrator.ts, 6.5).
	const { to, earlier } = await answerGoesTo(tx, need.conversationId);
	const text = answerText(need.question, said) + (earlier ? `\n\n(You asked this in your earlier conversation, ${need.conversationId}.)` : "");
	await arriveIn(tx, to, { key: `answer:${need.id}`, kind: "answer", ref: need.id, label: named(need.question), ended: "was answered", text }, { person: true });
	return { after: () => arrivedIn(to) };
}

onAnswer("question", (tx, need, answer) => wakeWith(tx, need, answer.text));
onAnswer("decision", async (tx, need, answer) => {
	const end: PresentationEnd = "choice" in answer ? { chose: need.choices.find((choice) => choice.id === answer.choice)!.label } : { words: answer.text };
	// A decision about a presentation (`present` with `wait: false`, #946) is marked answered in its record, in this commit.
	if (need.presentation !== undefined) await presentationEnded?.(tx, need, end);
	return wakeWith(tx, need, "chose" in end ? end.chose : end.words);
});

// ---- Teams policy and status-only news (unwired)

async function askingSite(conversationId: number, tx?: Tx, submissionId?: number): Promise<(NeedAsker & { leadAgent: boolean }) | undefined> {
	const conversations = tx === undefined ? running?.library().conversations : (await tx.doc(Library)).conversations;
	const meta = conversations?.[String(conversationId)];
	const projectId = meta?.projectId;
	if (conversations === undefined || projectId === undefined || putAway(conversations, conversationId) || !(await teamsOn(projectId, tx))) return;
	const project = (tx === undefined ? allProjects() : (await tx.doc(Projects)).projects)[projectId];
	if (project === undefined || project.deletedAt !== undefined) return;
	const agents = (tx === undefined ? running?.agents() : (await tx.doc(Agents)).agents) ?? {};
	const agentId = runsAs(meta, agents);
	const agent = agentId === undefined ? undefined : agents[agentId];
	if (agentId !== undefined && (await unavailableTeamPlacement(projectId, agentId, tx))) return;
	const standing = await teamOfConversation(conversationId, tx);
	const team = await teamOf(conversationId, tx);
	if (team === undefined) return;
	const [root, ...line] = await pathOf(team, tx);
	if (root !== projectId) return;
	const rows = await Promise.all(line.map((id) => tx === undefined ? teamRecord(id) : storedTeamIn(tx, id)));
	if (rows.some((row) => row?.projectId !== projectId || row.removedAt !== undefined)) return;
	const path = line.map((id, i) => {
		const row = rows[i];
		return row !== undefined && "confirmedName" in row && typeof row.confirmedName === "string" ? { id, confirmedName: row.confirmedName } : { id };
	});
	const activeAgent = agent !== undefined && agent.projectId === projectId && agent.removedAt === undefined;
	const leadAgent = activeAgent && agentId === (rows.at(-1)?.lead ?? project.orchestratorId);
	let source: NeedAsker["source"] = { kind: "agent" };
	if (leadAgent && standing?.team === team) source = { kind: "lead", current: standing.current };
	else if (activeAgent && meta?.parent !== undefined && meta.version !== true) {
		const owner = await teamOfConversation(meta.parent, tx);
		const runGoing = tx !== undefined && submissionId !== undefined
			&& (await tx.doc(LiveDoc, conversationId as ConversationId)).run?.inputs[0] === submissionId;
		if (owner !== undefined) source = { kind: "subchat", id: conversationId, ownerTeamId: owner.team, runGoing };
	}
	// A separate conversation the person started with the watcher's agent is not the watcher's (15.9).
	const watcher = !(leadAgent && source.kind === "agent") && await isWatcher(team, tx);
	return { projectId, path, watcher, agentName: agent?.name ?? agentId, source, leadAgent };
}

/** Asker's breadcrumb, not a permission check. Use the original conversation, even when a card is shown on its chat. */
export async function askedInFor(conversationId: number, tx?: Tx): Promise<WireBase["askedIn"]> {
	const asker = await askingSite(conversationId, tx);
	if (asker === undefined) return;
	return askedInOf(asker.leadAgent ? { ...asker, source: { kind: "lead", current: false } } : asker);
}

/** Current answering identity and switch, read in the same transaction as the need. */
export async function leadAnswerSiteIn(tx: Tx, conversationId: number): Promise<NeedAnswerSite | undefined> {
	const by = await askingSite(conversationId, tx);
	if (by?.source.kind !== "lead" || !by.source.current) return;
	if ((await tx.doc(Projects)).projects[by.projectId]?.archivedAt !== undefined) return;
	const team = by.path.at(-1) ?? null;
	return { projectId: by.projectId, team, current: true, answerQuestions: !by.watcher && (await effectiveSwitches(team?.id ?? by.projectId, tx)).answerQuestions };
}

/** Distinct conversation ids, copied, or nothing. */
const conversationIds = (value: unknown): number[] | undefined =>
	Array.isArray(value) && value.every((id) => Number.isSafeInteger(id) && id > 0) && new Set(value).size === value.length ? [...value] : undefined;

/**
 * Who reads, for `personOnlyCardFor` (needstree.ts; 15.4, Agent tools and state; 15.11's `teamSnapshot`; #1383), as
 * committed in `tx`, which is the facts' read token: the exact current conversation of the project's orchestrator or of a
 * team's lead, where teams are on, with its agent, its team and the conversations its place spoke in before (Start
 * fresh). Anything else gives nothing, never facts in part: a sub-chat, a version, a chat or side chat, a look-over, a
 * watcher's conversation, an earlier one (never its current one in its place), a removed team or agent, a placement that
 * does not fit, a conversation or project that is missing or put away, or anything that cannot be read. The switch to
 * answer for the person is not asked: it is not what a lead may see. Read from the records alone, never a card or its
 * frame. Unwired: no model read calls it yet.
 */
export async function personOnlyReaderIn(tx: Tx, conversationId: number): Promise<PersonOnlyCardReader | undefined> {
	try {
		return await readerIn(tx, conversationId);
	} catch {
		return undefined;
	}
}

async function readerIn(tx: Tx, conversationId: number): Promise<PersonOnlyCardReader | undefined> {
	if (!Number.isSafeInteger(conversationId) || conversationId <= 0) return;
	const { conversations } = await tx.doc(Library), key = String(conversationId);
	const meta = Object.hasOwn(conversations, key) ? conversations[key] : undefined;
	if (meta === undefined || putAway(conversations, conversationId) || meta.parent !== undefined || meta.version === true || meta.chat === true ||
		meta.sideChat !== undefined) return;
	const projectId = meta.projectId;
	if (!isId(projectId)) return;
	const { projects } = await tx.doc(Projects);
	const project = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
	if (project?.id !== projectId || project.deletedAt !== undefined || project.archivedAt !== undefined) return;
	const { preview, entry } = await storedProjectTeamsIn(tx, projectId);
	if (!preview || entry === undefined || !(await teamsOn(projectId, tx))) return;
	const { agents } = await tx.doc(Agents);
	const agentId = runsAs(meta, agents);
	if (!isId(agentId)) return;
	const agent = Object.hasOwn(agents, agentId) ? agents[agentId] : undefined;
	if (agent === undefined || agent.id !== agentId || agent.projectId !== projectId || agent.removedAt !== undefined) return;

	// Whose it is, by every record of the project that names it, removed teams among them: one, as current and not earlier.
	const records: (typeof project | Team)[] = [project, ...Object.values(entry.teams)];
	if (records.some((one) => conversationIds(one.earlier) === undefined)) return;
	const holders = records.filter((one) => one.conversation === conversationId || one.earlier.includes(conversationId));
	const [holder] = holders;
	if (holders.length !== 1 || holder?.conversation !== conversationId || holder.earlier.includes(conversationId)) return;
	const team = holder === project ? undefined : holder as Team;
	const pins = entry.conversationTeams ?? {};
	const pin = Object.hasOwn(pins, key) ? pins[key] : undefined;
	if (team === undefined) {
		if (agentId !== project.orchestratorId || pin !== undefined) return;
	} else {
		if (team.projectId !== projectId || team.removedAt !== undefined || team.lead !== agentId || team.id === projectId || (pin !== undefined && pin !== team.id)) return;
		const [root, ...line] = await pathOf(team.id, tx);
		if (root !== projectId || line.at(-1) !== team.id || (await keptElsewhereIn(tx, projectId, line))) return;
		for (const id of line) {
			const row = await storedTeamIn(tx, id);
			if (row?.projectId !== projectId || row.removedAt !== undefined) return;
		}
	}
	const teamId = team?.id ?? projectId;
	// The same standing by the reads a lead's authority uses: its conversation's, and its agent's placement.
	const standing = await teamOfConversation(conversationId, tx);
	if (standing?.team !== teamId || !standing.current || (await teamOf(conversationId, tx)) !== teamId) return;
	if ((await storedTeamOfAgentIn(tx, projectId, agentId)) !== team?.id || (await unavailableTeamPlacement(projectId, agentId, tx))) return;
	const retained = await retainedTeamConversationIn(tx, conversationId);
	if (retained.lookOver || retained.marked || (await isWatcher(teamId, tx))) return;
	return {
		read: tx, projectId, on: true, team: team?.id ?? null, current: true, watcher: false, agentId, conversationId,
		chain: [conversationId], earlier: conversationIds((team ?? project).earlier)!,
	};
}

/**
 * A waiting card's facts, for `personOnlyCardFor` (needstree.ts; 15.4, Agent tools and state; 15.11's `teamSnapshot`;
 * #1383), as committed in `tx`, which is their read token as it is `personOnlyReaderIn`'s: the card of the nine kinds
 * stored under exactly `id` in exactly `projectId`, with the origin its owner gave `putTeamNeed` (its own, or a
 * proposal's, copied as a plan's item was put), never its payload or display frame. Its team is resolved live from the
 * top; an agent's origin by the conversation that proposed it, which still runs as that agent, and every conversation
 * above that one. The person's origin has no proposer. A card without an origin gets none here (nothing is backfilled),
 * and it, or anything that does not resolve whole or that the records contradict, gives nothing: never facts in part, so
 * the card stays out of model reads. The facts are not an answer's authority, and change no projection. Unwired: no
 * model read calls it yet.
 */
export async function personOnlyCardFactsIn(tx: Tx, projectId: string, id: string): Promise<PersonOnlyCardFacts | undefined> {
	if (!isId(projectId) || !isCardId(id)) return;
	try {
		const doc = await needsIn(tx);
		const card = waitingCard(doc, projectId, id, cardRecordNames(doc));
		if (card !== undefined) return await cardFactsIn(tx, projectId, id, card);
	} catch {
		return undefined;
	}
}

const isCardId = (id: unknown): id is string => typeof id === "string" && /^n[1-9][0-9]*$/.test(id);

/** Who answers to each name, by key or stored id, across both waiting stores. Nothing if the store is unreadable. */
function cardRecordNames(doc: NeedsDoc): Map<string, number> | undefined {
	if (!isObject(doc.items) || (doc.registeredItems !== undefined && !isObject(doc.registeredItems)) ||
		(doc.origins !== undefined && !isObject(doc.origins))) return;
	const names = new Map<string, number>();
	for (const records of [doc.items, doc.registeredItems ?? {}]) {
		for (const [key, record] of Object.entries(records)) {
			const id = isObject(record) && typeof record.id === "string" ? record.id : key;
			for (const name of new Set([key, id])) names.set(name, (names.get(name) ?? 0) + 1);
		}
	}
	return names;
}

type WaitingCard = { kind: string; createdAt: number; origin: CardOrigin };

/** Both reads and inheritance require one waiting record under its own id and the exact origin its owner put. */
function waitingCard(doc: NeedsDoc, projectId: string, id: string, names: ReadonlyMap<string, number> | undefined): WaitingCard | undefined {
	if (!isCardId(id) || names?.get(id) !== 1 || !Object.hasOwn(doc.registeredItems ?? {}, id)) return;
	const need: unknown = doc.registeredItems![id];
	if (!isObject(need) || need.id !== id || need.projectId !== projectId || typeof need.kind !== "string" || !PERSON_ONLY_KINDS.has(need.kind) ||
		typeof need.createdAt !== "number" || !Number.isFinite(need.createdAt)) return;
	const stored: unknown = Object.hasOwn(doc.origins ?? {}, id) ? doc.origins![id] : undefined;
	if (!hasExactly(stored, ["card"]) || !hasExactly(stored.card, ["projectId", "team", "by"])) return;
	const origin = copiedCardOrigin(stored.card);
	if (origin === undefined || origin.projectId !== projectId) return;
	return { kind: need.kind, createdAt: need.createdAt, origin };
}

async function cardFactsIn(tx: Tx, projectId: string, id: string, { kind, origin }: WaitingCard): Promise<PersonOnlyCardFacts | undefined> {
	const { projects } = await tx.doc(Projects);
	const project = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
	if (project?.id !== projectId || project.deletedAt !== undefined) return;

	const path = await cardTargetIn(tx, projectId, origin.team);
	if (path === undefined) return;
	const proposer = "person" in origin.by ? undefined : await cardProposerIn(tx, projectId, origin.by);
	if ("agentId" in origin.by && proposer === undefined) return;
	return { read: tx, id, kind, projectId, pending: true, origin, target: { projectId, path }, proposer };
}

/** The live teams from directly under the top down to `teamId`, or `[]` for the top itself; nothing if any is not. */
async function cardTargetIn(tx: Tx, projectId: string, teamId: string): Promise<string[] | undefined> {
	// Throws, so gives nothing, where the project's tree cannot be read.
	const { entry } = await storedProjectTeamsIn(tx, projectId);
	if (teamId === projectId) return [];
	if (entry === undefined) return;
	const [root, ...line] = await pathOf(teamId, tx);
	if (root !== projectId || line.at(-1) !== teamId || new Set(line).size !== line.length || (await keptElsewhereIn(tx, projectId, line))) return;
	for (const one of line) {
		const row = await storedTeamIn(tx, one);
		if (row?.id !== one || row.projectId !== projectId || row.removedAt !== undefined) return;
	}
	return line;
}

/**
 * Whether any of the teams `ids` is also kept under another project's entry of `pi2.teams` as committed in `tx`, or an
 * entry cannot be read to tell: either way, which project a team is of is not proved. The general lookups find a team
 * by the first entry that has it, which the order the entries are kept in decides; this asks every entry. For the
 * person-only card builders alone, and only once the project's own entry was read, so the document is already stored and
 * reading it here makes nothing.
 */
async function keptElsewhereIn(tx: Tx, projectId: string, ids: readonly string[]): Promise<boolean> {
	const projects: unknown = ((await tx.doc(Teams)) as unknown as { projects?: unknown }).projects;
	if (!isObject(projects)) return true;
	for (const [key, entry] of Object.entries(projects)) {
		if (key === projectId) continue;
		const teams = isObject(entry) ? entry.teams : undefined;
		if (!isObject(teams) || ids.some((id) => Object.hasOwn(teams, id))) return true;
	}
	return false;
}

/**
 * The proposing conversation, then each above it to its top, all of the project and none deleted, where that conversation
 * runs as the origin's agent, a live agent of the project. A link that is missing, invalid or makes a loop gives nothing.
 */
async function cardProposerIn(tx: Tx, projectId: string, by: { agentId: string; conversationId: number }): Promise<PersonOnlyCardFacts["proposer"]> {
	const { agents } = await tx.doc(Agents);
	const agent = Object.hasOwn(agents, by.agentId) ? agents[by.agentId] : undefined;
	if (agent?.id !== by.agentId || agent.projectId !== projectId || agent.removedAt !== undefined) return;
	const { conversations } = await tx.doc(Library);
	const chain: number[] = [];
	for (let at: unknown = by.conversationId; at !== undefined; ) {
		if (!Number.isSafeInteger(at) || (at as number) <= 0 || chain.includes(at as number)) return;
		const key = String(at);
		const meta: unknown = Object.hasOwn(conversations, key) ? conversations[key] : undefined;
		if (!isObject(meta) || meta.deleted === true || meta.archived === true || meta.projectId !== projectId) return;
		chain.push(at as number);
		at = meta.parent;
	}
	if (runsAs(conversations[String(by.conversationId)], agents) !== by.agentId) return;
	return { projectId, agentId: by.agentId, chain };
}

/** What a model's read shows of the person-only cards: the first rows, and how many more of those it may see. */
export type PersonOnlyCardList = { rows: PersonOnlyCardRow[]; more: number };

/**
 * The person-only cards (15.4, Agent tools and state; 15.11's `teamSnapshot`; #1383) a model's read in `conversationId`
 * may show, as committed in `tx`: its reader proved by `personOnlyReaderIn`, whose project alone is looked in, and each
 * card's facts built by `personOnlyCardFactsIn` in the same transaction, given to `personOnlyCardsFor`. Only what that
 * shows is then sorted, oldest first (as stored, then by id), cut to `limit`, and counted in `more`: a card left out
 * takes no place and is not counted, and no total of what is stored is given. A row is an id and a kind alone, never a
 * payload, frame, revision or outcome, and no authority to answer it. A card that more than one stored record answers to
 * (its key, or its own id, kept twice, among the person-only cards or the built-in ones) is left out with every record
 * that shares it, even where only one of them resolves. Anything that cannot be read gives nothing. Changes nothing:
 * `pi2.needs` is read only once a reader is proved and only where `tx.hasDoc` finds it, stored or put earlier in the same
 * commit, so a store that has none yet is left with none. Unwired: no model read calls it yet.
 */
export async function personOnlyCardsIn(tx: Tx, conversationId: number, limit = Number.POSITIVE_INFINITY): Promise<PersonOnlyCardList> {
	try {
		return await cardsIn(tx, conversationId, limit);
	} catch {
		return { rows: [], more: 0 };
	}
}

async function cardsIn(tx: Tx, conversationId: number, limit: number): Promise<PersonOnlyCardList> {
	const none: PersonOnlyCardList = { rows: [], more: 0 };
	if (limit !== Number.POSITIVE_INFINITY && !(Number.isSafeInteger(limit) && limit >= 0)) return none;
	const reader = await personOnlyReaderIn(tx, conversationId);
	if (reader === undefined) return none;
	const shown = await shownCardsIn(tx, reader);
	if (shown === undefined || shown.length === 0) return none;
	const rows = shown.sort(shownCardOrder).slice(0, limit).map(({ row }) => row);
	return { rows, more: shown.length - rows.length };
}

/** Internal ordering evidence, not a row to render or send. */
export type PersonOnlyStateCard = PersonOnlyCardRow & { createdAt: number };

/**
 * Piece 14's private state read (#1383): only for the exact current, non-watcher lead below the top, proved in `tx`.
 * Filter as for the model's list, then order by stored time and id without cutting. The state builder can order these
 * alongside other needs before its own cut, then discard the times. No frame or conversation can be inferred from this
 * read. `undefined` means there is no proved reader or the store cannot be read; `[]` means a proved reader has no
 * eligible cards, including when Needs was never stored. No document is made on a miss. Unwired.
 */
export async function personOnlyStateCardsIn(tx: Tx, conversationId: number): Promise<PersonOnlyStateCard[] | undefined> {
	try {
		// Proving the reader uses tx.doc on its inputs; don't instantiate any if there is no evidence yet.
		if (!(await tx.hasDoc(Library)) || !(await tx.hasDoc(Projects)) || !(await tx.hasDoc(Teams)) || !(await tx.hasDoc(Agents))) return;
		const reader = await personOnlyReaderIn(tx, conversationId);
		if (reader === undefined || reader.team === null) return;
		const shown = await shownCardsIn(tx, reader);
		return shown?.sort(shownCardOrder).map(({ row: { id, kind }, createdAt }) => ({ id, kind, createdAt }));
	} catch {
		return undefined;
	}
}

/**
 * How many person-only cards (15.4, Agent tools and state; #1383) a `team` `list` in `conversationId` may count for each
 * team directly under the reading lead's (or under the top, for the orchestrator), as committed in `tx`: exactly the
 * cards `personOnlyCardsIn` would show, filtered by the same proofs in one pass, each counted once under the team its
 * proved facts target, never one its frame or payload names. A team with none is not in the map, and no total, time,
 * origin, id, kind, payload or frame is given. Keys are team ids as the records hold them, kept in a `Map`, so no id can
 * reach an object's prototype. Anything that cannot be read gives an empty map; like the list, it stores nothing.
 * Unwired: no `team` list reads it yet.
 */
export async function personOnlyCardCountsIn(tx: Tx, conversationId: number): Promise<Map<string, number>> {
	try {
		const counts = new Map<string, number>();
		const reader = await personOnlyReaderIn(tx, conversationId);
		const shown = reader === undefined ? undefined : await shownCardsIn(tx, reader);
		for (const { target } of shown ?? []) counts.set(target, (counts.get(target) ?? 0) + 1);
		return counts;
	} catch {
		return new Map();
	}
}

/** A card the reader may see, with its stored time for ordering and its proved target for counting. */
type ShownCard = { row: PersonOnlyCardRow; createdAt: number; target: string };

const shownCardOrder = (a: ShownCard, b: ShownCard): number =>
	a.createdAt - b.createdAt || a.row.id.localeCompare(b.row.id, "en", { numeric: true });

/** The cards this proved reader may see, unsorted and uncut; undefined if the store cannot be read. */
async function shownCardsIn(tx: Tx, reader: PersonOnlyCardReader): Promise<ShownCard[] | undefined> {
	// Only a store that has Needs, as committed or put earlier in this commit, is read: `tx.doc` would make it.
	if (!(await tx.hasDoc(Needs))) return [];
	const doc = await needsIn(tx);
	const names = cardRecordNames(doc);
	if (names === undefined) return;

	// Each card's time from its record in this commit, and its target from the facts built in this commit alone.
	const kept = new Map<string, { createdAt: number; target: string }>();
	const cards: PersonOnlyCardFacts[] = [];
	for (const id of Object.keys(doc.registeredItems ?? {})) {
		const card = waitingCard(doc, reader.projectId, id, names);
		if (card === undefined) continue;
		const facts = await cardFactsIn(tx, reader.projectId, id, card).catch(() => undefined);
		const target = facts?.target?.path.at(-1);
		if (facts === undefined || !isId(target)) continue;
		kept.set(id, { createdAt: card.createdAt, target });
		cards.push(facts);
	}
	// The filter proves the target is a team directly under the reader's; a row it gives that was not kept here is not shown.
	return personOnlyCardsFor(cards, reader).flatMap((row) => {
		const one = kept.get(row.id);
		return one === undefined ? [] : [{ row, ...one }];
	});
}

/** Policy facts for part 4's claim and part 14's placement, never a card or a source of its words. */
export async function leadNeedIn(tx: Tx, id: string): Promise<(LeadNeed & { conversationId: number; submissionId?: number; quoteTeam?: string }) | undefined> {
	const inbox = wired?.inbox.get(id);
	if (inbox !== undefined) {
		const kind = inbox.kind === "question" && inbox.choices !== undefined ? "decision" : inbox.kind;
		const asker = await askingSite(inbox.conversationId, tx);
		const projectId = (await tx.doc(Library)).conversations[String(inbox.conversationId)]?.projectId ?? null;
		return { kind, named: NAMED[kind], blocking: true, conversationId: inbox.conversationId, projectId, asker };
	}
	const doc = await needsIn(tx);
	const need = Object.hasOwn(doc.items, id) ? doc.items[id] : Object.hasOwn(doc.registeredItems ?? {}, id) ? doc.registeredItems?.[id] : undefined;
	if (need === undefined) return;
	const origin = doc.origins?.[id];
	return storedLeadNeed(need, await askingSite(need.conversationId, tx, origin?.submissionId), origin);
}

function storedLeadNeed(need: AnyStoredNeed, asker: NeedAsker | undefined, origin?: NeedOrigin) {
	return {
		kind: need.kind, named: NAMED[need.kind]!, blocking: false, projectId: need.projectId, conversationId: need.conversationId, asker,
		asked: origin?.asked, forPerson: origin?.forPerson, submissionId: origin?.submissionId,
		quoteTeam: origin?.news?.quote === true ? origin.news.recipient : undefined,
	};
}

async function askingSubmissionIn(tx: Tx, conversationId: number, taskId: TaskId): Promise<number | undefined> {
	const meta = (await tx.doc(Library)).conversations[String(conversationId)];
	if (meta?.parent === undefined || meta.version === true) return;
	const live = await tx.doc(LiveDoc, conversationId as ConversationId);
	// A run appends steered inputs. Its first input identifies it even when the latest hand-off is queued.
	if ([...(live.tools ?? []), ...(live.nestedTools ?? [])].some((slot) => slot.taskId === taskId)) return live.run?.inputs[0];
}

async function recordNeedNews(tx: Tx, doc: NeedsDoc, need: AnyStoredNeed, ask?: { forPerson: boolean; submissionId?: number }): Promise<void> {
	// Even a watcher gets no status for a kind without contract wording.
	if (!KINDS.some((kind: NeedKind) => kind === need.kind) || !(await teamsOn(need.projectId, tx))) return;
	const origin: NeedOrigin = {};
	if (ask !== undefined && (need.kind === "question" || need.kind === "decision")) {
		origin.asked = "needs_you";
		if (ask.forPerson === true) origin.forPerson = true;
		if (ask.submissionId !== undefined) origin.submissionId = ask.submissionId;
	}
	const asker = await askingSite(need.conversationId, tx, origin.submissionId);
	if (asker?.projectId === need.projectId) {
		const own = asker.path.at(-1)?.id ?? need.projectId;
		const recipient = asker.source.kind === "lead" ? asker.path.at(-2)?.id ?? (own === need.projectId ? undefined : need.projectId) : own;
		const status = needStatus(asker, need.kind);
		if (recipient !== undefined && status !== undefined) {
			const conversation = recipient === need.projectId ? (await tx.doc(Projects)).projects[recipient]?.conversation : (await storedTeamIn(tx, recipient))?.conversation;
			const by = conversation == null ? undefined : await leadAnswerSiteIn(tx, conversation);
			const quote = leadNeedRefusal(need.id, by, storedLeadNeed(need, asker, origin)) === undefined;
			origin.news = { recipient, ...(quote ? { quote: true } : {}) };
			await addTeamNews(tx, recipient, { kind: "need", text: status, ref: need.id, at: need.createdAt });
		}
	}
	if (origin.asked !== undefined || origin.news !== undefined) {
		// Assign the first entry with the bucket; a durable draft copies the object assigned to it.
		if (doc.origins === undefined) doc.origins = { [need.id]: origin };
		else doc.origins[need.id] = origin;
	}
}

// ---- Lead list, claim and receipts (no production caller until cutover)

/** Identity from the tool execution, not its arguments or a previous list. */
export type LeadNeedCaller = { conversationId: number; taskId: TaskId; callId: string };
export type LeadNeedListRow = {
	id: string; kind: "question" | "decision"; question: string; askedBy: string;
	conversationId: number; source: "lead" | "subchat"; choices: Choice[]; words: boolean;
};
export type AnsweredRow = {
	need: string; kind: "question" | "decision"; question: string; askedBy: string;
	lead: string; team?: string; confirmedName?: string; answer: string; at: number;
};
/**
 * `whole` keeps, privately, the bounded words a row shortened (the answer, up to 20,000 characters, and who asked), so
 * that a device's copy is masked before it is cut. Never sent. A receipt without it predates it (legacy).
 */
type LeadReceipt = { status: string; row: AnsweredRow; refs: { projectId: string; asker: number; answerer: number }; whole?: { answer?: string; askedBy?: string } };
export type ArriveLeadAnswerIn = (tx: Tx, input: {
	needId: string; conversationId: number; submissionId?: number; label: string; text: string; relay?: { label: string; text: string };
}) => Promise<void>;

type QuestionOrDecision = Extract<StoredNeed, { kind: "question" | "decision" }>;
const questionOrDecision = (need: AnyStoredNeed): need is QuestionOrDecision => need.kind === "question" || need.kind === "decision";
const askingName = (asker: NeedAsker) => {
	if (asker.source.kind === "subchat") return asker.agentName || "An agent";
	const team = asker.path.at(-1);
	return team === undefined ? "Orchestrator" : team.confirmedName || team.id;
};

export async function listLeadNeedsIn(tx: Tx, by: Pick<LeadNeedCaller, "conversationId">): Promise<LeadNeedListRow[]> {
	const site = await leadAnswerSiteIn(tx, by.conversationId);
	const rows: LeadNeedListRow[] = [];
	for (const need of Object.values((await needsIn(tx)).items).sort(oldestFirst)) {
		const facts = await leadNeedIn(tx, need.id);
		if (leadNeedRefusal(need.id, site, facts) !== undefined || !questionOrDecision(need)) continue;
		const asker = facts!.asker!;
		rows.push({ id: need.id, kind: need.kind, question: need.question, askedBy: askingName(asker), conversationId: need.conversationId,
			source: asker.source.kind === "subchat" ? "subchat" : "lead",
			choices: need.kind === "decision" ? need.choices.map(({ id, label }) => ({ id, label })) : [], words: need.kind === "question" || need.words });
	}
	return rows;
}

function leadAnswer(need: QuestionOrDecision, answer: { text?: string; choice?: string }): { said: string; choice: boolean } {
	const { text, choice } = answer;
	if (text !== undefined && choice !== undefined) throw new Error("Give either text or choice, not both.");
	if (need.kind === "decision") {
		if (choice !== undefined || (!need.words && text === undefined)) {
			const found = need.choices.find(({ id }) => id === choice);
			if (found === undefined) throw new Error(`Choose one of ${need.id}'s choices by its id: ${need.choices.map(({ id }) => id).join(", ")}.`);
			return { said: found.label, choice: true };
		}
		if (!need.words) throw new Error(`${need.id} takes one of its choices, not words.`);
	}
	if (typeof text !== "string" || text.trim() === "" || text.length > MAX_ANSWER) throw new Error("An answer must be 1 to 20,000 characters.");
	return { said: text, choice: false };
}

const wholePrefix = (text: string, end: number) => text.slice(0, end).replace(/[\uD800-\uDBFF]$/, "");
const ANSWERED_CHARS = 2_000, ASKED_BY_CHARS = 100, CONFIRMED_NAME_CHARS = 200;
const displayAnswer = (answer: string) => answer.length <= ANSWERED_CHARS ? answer : `${wholePrefix(answer, ANSWERED_CHARS - 1)}…`;
const DAY = 86_400_000;
const newestReceipt = (a: LeadReceipt, b: LeadReceipt) => b.row.at - a.row.at || Number(b.row.need.slice(1)) - Number(a.row.need.slice(1));

function saveLeadReceipt(doc: NeedsDoc, key: string, receipt: LeadReceipt): void {
	if (doc.leadReceipts === undefined) doc.leadReceipts = { [key]: receipt };
	else doc.leadReceipts[key] = receipt;
	const counts = new Map<string, number>();
	for (const [id, saved] of Object.entries(doc.leadReceipts).sort(([, a], [, b]) => newestReceipt(a, b))) {
		const project = saved.refs.projectId;
		const count = counts.get(project) ?? 0;
		if (count >= 200 || saved.row.at < receipt.row.at - 30 * DAY) delete doc.leadReceipts[id];
		else counts.set(project, count + 1);
	}
}

const answerTime = (at: unknown): at is number => typeof at === "number" && Number.isFinite(at);

/** The newest 100 of the last 7 days that `shown` keeps, each projected by it: what is left out never counts. */
async function answeredRowsIn(tx: Tx, shown: (receipt: Readonly<LeadReceipt>) => Promise<AnsweredRow | undefined>, now: number): Promise<AnsweredRow[]> {
	// An answer's time is a number (15.4): a damaged one is no time, before the window, the order or the cap.
	const receipts = Object.values((await needsIn(tx)).leadReceipts ?? {}).filter(({ row }) => answerTime(row.at) && row.at >= now - 7 * DAY && row.at <= now);
	const rows: AnsweredRow[] = [];
	for (const receipt of receipts.sort(newestReceipt)) {
		const row = await shown(receipt);
		if (row === undefined) continue;
		rows.push(row);
		if (rows.length === 100) break;
	}
	return rows;
}

/** Cutover supplies live reference visibility for the recipient; a stored label does not establish visibility. */
export async function leadAnsweredIn(tx: Tx, visible: (tx: Tx, refs: Readonly<LeadReceipt["refs"]>, row: Readonly<AnsweredRow>) => Promise<boolean>, now = Date.now()): Promise<AnsweredRow[]> {
	return answeredRowsIn(tx, async ({ row, refs }) => {
		if (!(await visible(tx, refs, row))) return;
		const { need, kind, question, askedBy, lead, team, confirmedName, answer, at } = row;
		return { need, kind, question, askedBy, lead, ...(team === undefined ? {} : { team }),
			...(confirmedName === undefined ? {} : { confirmedName }), answer, at };
	}, now);
}

const wellFormed = (text: string) => (text as string & { toWellFormed(): string }).toWellFormed();

/**
 * Whether a receipt's references hold now, in commit `tx`, for this recipient (15.13): its project exactly; the asker's
 * and answerer's conversations live in it and not put away, the answerer's still run as the lead; the asker's and the
 * lead's agents active in it with a placement that still resolves (never the top team by fallback); the answering team
 * and both agents' teams live in it, in the recipient's projected row and, for a device, seen through `deviceSeesIn`.
 * Unresolved is unseen.
 */
async function answeredShownIn(tx: Tx, viewer: TeamsViewer, projectId: string, row: Readonly<TeamsRow>, receipt: Readonly<LeadReceipt>): Promise<boolean> {
	const { refs, row: answered } = receipt;
	if (refs.projectId !== projectId) return false;
	const { conversations } = await tx.doc(Library);
	for (const id of [refs.asker, refs.answerer]) {
		const meta = Object.hasOwn(conversations, String(id)) ? conversations[String(id)] : undefined;
		if (meta?.projectId !== projectId || putAway(conversations, id)) return false;
	}
	const teamShown = async (id: string | undefined): Promise<boolean> => {
		if (id === undefined) return false;
		if (id !== projectId) {
			const stored = await storedTeamIn(tx, id);
			if (stored?.projectId !== projectId || stored.removedAt !== undefined || !row.teams.some((one) => one.id === id)) return false;
		}
		return viewer !== "device" || deviceSeesIn(tx, { team: id, projectId });
	};
	if (answered.team !== undefined && !(await teamShown(answered.team))) return false;
	const { agents } = await tx.doc(Agents);
	const { projects } = await tx.doc(Projects);
	const deleted = (id: string | undefined) => id === undefined || !Object.hasOwn(projects, id) || projects[id]!.deletedAt !== undefined;
	// teamOfAgent reads a missing or dangling placement as the top team; only a placement that still resolves counts.
	const placedShown = async (agentId: string | undefined): Promise<boolean> => {
		const agent = agentId !== undefined && Object.hasOwn(agents, agentId) ? agents[agentId] : undefined;
		if (agent?.projectId !== projectId || agent.removedAt !== undefined) return false;
		try {
			if (await unavailableTeamPlacement(projectId, agentId!, tx)) return false;
		} catch {
			return false;
		}
		return teamShown(await teamOfAgent(agentId!, tx));
	};
	const runs = (id: number) => runsAs(conversations[String(id)], agents, deleted);
	return runs(refs.answerer) === answered.lead && await placedShown(answered.lead) && placedShown(runs(refs.asker));
}

/**
 * A device's copy of the row's words, masked whole and only then cut, or undefined to leave the row out: a legacy
 * receipt whose words may already have been cut, or a cut the transport's own second mask would change. The team's
 * confirmed name is stored whole (at most 200 characters), but masking can make it longer (a name ending in a key's
 * prefix): it is cut back to 200 after the mask, as who asked is (#1383 P5f3d7).
 */
function answeredForDevice(receipt: Readonly<LeadReceipt>, mask: (text: string) => string): Pick<AnsweredRow, "question" | "askedBy" | "answer"> & { confirmedName?: string } | undefined {
	const { row, whole } = receipt;
	if (whole === undefined && ((row.answer.length >= ANSWERED_CHARS - 1 && row.answer.endsWith("…")) || row.askedBy.length >= ASKED_BY_CHARS - 1)) return;
	const masked = {
		question: displayAnswer(mask(wellFormed(row.question))),
		askedBy: wholePrefix(mask(wellFormed(whole?.askedBy ?? row.askedBy)), ASKED_BY_CHARS),
		answer: displayAnswer(mask(wellFormed(whole?.answer ?? row.answer))),
		...(row.confirmedName === undefined ? {} : { confirmedName: wholePrefix(mask(wellFormed(row.confirmedName)), CONFIRMED_NAME_CHARS) }),
	};
	if (Object.values(masked).some((text) => mask(text) !== text)) return;
	return masked;
}

/**
 * The `answered` part for one recipient, to be wired as `wireTeamsPartIn("answered", leadAnsweredPart(maskForDevice))`
 * at cutover; nothing wires it yet. Read in the recipient's commit, after its tree projection (`row`): unseen receipts
 * go before the 7 days and 100 rows bound, and each row is built field by field. A device's words are masked with the
 * device sanitizer given (teamtool.ts's `maskForDevice`, passed in to keep needs.ts out of an import cycle) before
 * they are cut; the Mac's are the stored ones. Delivered answers, status and replay are not read or changed.
 *
 * A connection on the engine's socket that is not the Mac's own app (a script) is no recipient of it: its part is
 * undefined, so its row has no `answered` at all, neither the Mac's rows nor an empty list, and it is decided before
 * anything is read (no receipt, no clock, no mask). Each other recipient's type stays a list.
 */
export function leadAnsweredPart(mask: (text: string) => string, now: () => number = Date.now): AnsweredPartRead {
	return ((tx: Tx, viewer: TeamsViewer, projectId: string, row: Readonly<TeamsRow>): Promise<AnsweredRow[] | undefined> => viewer === "socket"
		? Promise.resolve(undefined)
		: answeredFor(tx, viewer, projectId, row, mask, now)) as AnsweredPartRead;
}

export type AnsweredPartRead = {
	(tx: Tx, viewer: "socket", projectId: string, row: Readonly<TeamsRow>): Promise<undefined>;
	(tx: Tx, viewer: Exclude<TeamsViewer, "socket">, projectId: string, row: Readonly<TeamsRow>): Promise<AnsweredRow[]>;
	(tx: Tx, viewer: TeamsViewer, projectId: string, row: Readonly<TeamsRow>): Promise<AnsweredRow[] | undefined>;
};

function answeredFor(tx: Tx, viewer: Exclude<TeamsViewer, "socket">, projectId: string, row: Readonly<TeamsRow>, mask: (text: string) => string, now: () => number): Promise<AnsweredRow[]> {
	return answeredRowsIn(tx, async (receipt) => {
		if (!(await answeredShownIn(tx, viewer, projectId, row, receipt))) return;
		const { need, kind, question, askedBy, lead, team, confirmedName, answer, at } = receipt.row;
		const words = viewer === "device" ? answeredForDevice(receipt, mask)
			: { question: wellFormed(question), askedBy: wellFormed(askedBy), answer: wellFormed(answer), ...(confirmedName === undefined ? {} : { confirmedName: wellFormed(confirmedName) }) };
		if (words === undefined) return;
		return { need, kind, question: words.question, askedBy: words.askedBy, lead, ...(team === undefined ? {} : { team }),
			...(words.confirmedName === undefined ? {} : { confirmedName: words.confirmedName }), answer: words.answer, at };
	}, now());
}

/** The Mac's rows are never masked; a read that asked would be a mistake, not a device's. */
const unmasked = (): string => { throw new Error("The Mac's answered history is not masked."); };

/**
 * Dormant, for a wake-up runtime hook at cutover; nothing calls or registers it yet. In commit `tx`, at `now`, what that
 * hook needs to keep the `answered` part (`leadAnsweredPart`) fresh on both clients as time passes, with no change of
 * anything:
 *
 * - `digest`: an opaque SHA-256 of the Mac's own `answered` history, every project's id with its rows, read exactly as
 *   `leadAnsweredPart` reads it for the Mac (the same tree projection, visibility, order, 100 rows and 7 days, at
 *   `now`), so that equal projections give equal digests and the hook asks the Mac to read `teams.list` again only when
 *   it changed. Absent when the Mac would be shown no row: the preview off, no team record, no history. Nothing of the
 *   Mac's is put in what a device or another client is sent; the tree is read without the event's parts, so this read
 *   never reads itself.
 * - `next`: the earliest time strictly after `now` at which the history may change, for the Mac or a device, by time
 *   alone: a receipt dated after `now` coming due, or one leaving the 7 days (inclusive, so the millisecond after). Every
 *   receipt of a project the Mac's tree has counts, shown or not, since a device's window, cut after its own visibility,
 *   can reach older receipts than the Mac's 100; a receipt whose time is not a finite number, which the reader never
 *   shows, is skipped. Absent when nothing is left to change, so a quiet project, or the preview off, never wakes anything.
 */
export async function leadAnswerRefreshIn(tx: Tx, now: number): Promise<{ digest?: string; next?: number }> {
	const tree = await teamsEventIn(tx, "mac", false);
	const shown: [string, AnsweredRow[]][] = [];
	for (const projectId of Object.keys(tree.projects).sort()) {
		const rows = await answeredFor(tx, "mac", projectId, tree.projects[projectId]!, unmasked, () => now);
		if (rows.length > 0) shown.push([projectId, rows]);
	}
	let next: number | undefined;
	const later = (at: number) => { if (at > now && (next === undefined || at < next)) next = at; };
	for (const { row, refs } of Object.values((await needsIn(tx)).leadReceipts ?? {})) {
		// Only a time the reader takes: a damaged one is never shown, so it never changes anything.
		if (!Object.hasOwn(tree.projects, refs.projectId) || !answerTime(row.at)) continue;
		later(Math.ceil(row.at));
		later(Math.floor(row.at + 7 * DAY) + 1);
	}
	const digest = shown.length === 0 ? undefined : createHash("sha256").update(JSON.stringify(["pi2.answered.mac", shown]), "utf8").digest("hex");
	return { ...(digest === undefined ? {} : { digest }), ...(next === undefined ? {} : { next }) };
}

/**
 * Needs' own maintenance calls it, as it starts, as `pi2.needs` changes and at its timer (`planLeadWordsExpiry`); it
 * shows, wires and registers nothing. In `doc`, at `now`, takes off a receipt's `whole` (the
 * words its row shortened, kept only so that a device's copy is masked before it is cut) once no reader would show that
 * row at `now`: its time is not a finite number, or is strictly more than 7 days before `now`. A row exactly 7 days old,
 * one dated after `now`, a `whole` with neither words (`{}`, nothing was cut) and a receipt without one keep what they
 * have. Nothing else changes: no row, status, refs or receipt (what is kept is `saveLeadReceipt`'s), and `doc` is not
 * touched unless `changed`, so a commit that finds nothing due writes nothing. If the same row is read later at an
 * earlier time (a clock put back), a device reads it as a legacy receipt and leaves it out rather than mask the cut
 * words; the Mac's row is the stored one, as before.
 *
 * `next`: the earliest time a receipt still keeping such words would lose them, the first whole millisecond after its
 * inclusive 7 days; absent when none keeps any. A `now` that is not a finite number takes nothing.
 */
export function expireLeadWords(doc: NeedsDoc, now: number): { changed: boolean; next?: number } {
	if (!answerTime(now)) return { changed: false };
	let changed = false, next: number | undefined;
	for (const receipt of Object.values(doc.leadReceipts ?? {})) {
		const whole: unknown = isObject(receipt) ? receipt.whole : undefined;
		if (!isObject(whole) || (!Object.hasOwn(whole, "answer") && !Object.hasOwn(whole, "askedBy"))) continue;
		const at: unknown = (receipt.row as Partial<AnsweredRow> | undefined)?.at;
		if (!answerTime(at) || at < now - 7 * DAY) {
			delete receipt.whole;
			changed = true;
			continue;
		}
		const due = Math.floor(at + 7 * DAY) + 1;
		if (next === undefined || due < next) next = due;
	}
	return { changed, ...(next === undefined ? {} : { next }) };
}

/** Only the original queue can prove a replay still owes a notice. Wakes, not the receipt, owns any later routing. */
async function queuedLeadAnswerIn(tx: Tx, receipt: LeadReceipt, answerer: number): Promise<number | undefined> {
	const { asker } = receipt.refs;
	if (receipt.refs.answerer !== answerer || !Number.isSafeInteger(asker) || asker <= 0) return;
	const { need } = receipt.row;
	const list = (await tx.doc(Wakes)).arrived[String(asker)];
	if (list?.some((item) => item.kind === "answer" && item.key === `answer:${need}` && item.ref === need && item.person !== true)) return asker;
}

async function noticeLeadAnswer(engine: Engine, asker: number): Promise<void> {
	if (running !== engine) return;
	try {
		await arrivedIn(asker);
	} catch {
		// Repeat only the notice: arrivedIn rereads the queue and leaves delivery to Wakes' own commit.
		engine.log("Could not notify Wakes of a lead answer; trying once more.");
		if (running !== engine) return;
		try { await arrivedIn(asker); }
		catch { engine.log("Could not notify Wakes of a lead answer."); }
	}
}

/** The wake intent and replay receipt are committed with the same stored take the person uses. */
export async function claimAsLead(id: string | undefined, answer: { text?: string; choice?: string }, by: LeadNeedCaller, arriveLeadAnswerIn: ArriveLeadAnswerIn): Promise<string> {
	if (running === undefined) throw new Error("Needs you is not running");
	const engine = running;
	const key = JSON.stringify([by.conversationId, by.taskId, by.callId]);
	const result = await engine.harness().commit(async (tx) => {
		const doc = await needsIn(tx);
		const site = await leadAnswerSiteIn(tx, by.conversationId);
		const receipt = doc.leadReceipts?.[key];
		if (site?.current === true && receipt !== undefined && receipt.refs.projectId === site.projectId && receipt.row.need === id) {
			const notify = await queuedLeadAnswerIn(tx, receipt, by.conversationId).catch(() => {
				engine.log("Could not check the wake queue for a lead answer.");
				return undefined;
			});
			return { status: receipt.status, notify };
		}
		const facts = id === undefined || site === undefined ? undefined : await leadNeedIn(tx, id);
		const refusal = leadNeedRefusal(id, site, facts);
		if (refusal !== undefined) throw new Error(refusal);
		// Success from the predicate proves this is a waiting stored question/decision with a live, eligible asker.
		const need = doc.items[id!];
		if (receipt !== undefined || need === undefined || !questionOrDecision(need)) throw new Error(GONE);
		const { said, choice } = leadAnswer(need, answer);
		const { projectId, team } = site!;
		const lead = team === null ? (await tx.doc(Projects)).projects[projectId]?.orchestratorId : (await storedTeamIn(tx, team.id))?.lead;
		if (lead == null) throw new Error(GONE);
		const asker = facts!.asker!;
		const askedBy = askingName(asker);
		const sub = asker.source.kind === "subchat";
		const willRead = sub ? `Sub-chat ${need.conversationId}` : askedBy;
		const status = `Answered ${need.id} for the person. ${willRead} is told it was you, not the person; the person sees it in the card's history.`;
		const name = team === null ? "Orchestrator" : team.confirmedName || team.id;
		const label = `Answer to ${need.id}`;
		await takeStoredIn(doc, doc.items, need.id, need, async (taken) => {
			const end = /[.!?…)”"']$/.test(said.trimEnd()) ? "" : ".";
			const text = `Answered by ${name}, your lead, not by the person. Your question: “${taken.question}” Its ${choice ? "choice" : "answer"}: ${said}${end}`;
			const conversationId = taken.conversationId;
			// For the parent if the run that asked is not the one going when it is given (#1621): the lead's words, then the
			// person's answer's advice, which never says that run has ended.
			const relay = sub ? { label, text: `Answer for sub-chat ${conversationId}${taken.work === undefined ? "" : ` (on #${taken.work})`}:\n\n${text}\n\n${notGivenAdvice(asker.agentName ? askedBy : "its agent", conversationId)}` } : undefined;
			await arriveLeadAnswerIn(tx, { needId: taken.id, conversationId, label, text, ...(relay === undefined ? {} : { relay, submissionId: facts!.submissionId! }) });
			const shownAnswer = displayAnswer(said), shownAskedBy = wholePrefix(askedBy, ASKED_BY_CHARS);
			saveLeadReceipt(doc, key, { status, refs: { projectId, asker: conversationId, answerer: by.conversationId }, row: {
				need: taken.id, kind: taken.kind, question: taken.question, askedBy: shownAskedBy, lead,
				...(team === null ? {} : { team: team.id, ...(team.confirmedName ? { confirmedName: team.confirmedName } : {}) }),
				answer: shownAnswer, at: Date.now(),
			}, whole: { ...(shownAnswer === said ? {} : { answer: said }), ...(shownAskedBy === askedBy ? {} : { askedBy: wholePrefix(askedBy, MAX_ANSWER) }) } });
			return undefined;
		});
		return { status, reloadNeeds: true, notify: need.conversationId };
	}, engine.context());
	// Both are after the take. A failed Needs refresh neither undoes it nor prevents the Wakes notice.
	await Promise.all([
		result.reloadNeeds ? reload().catch(() => engine.log("Could not refresh Needs you after a lead answer.")) : undefined,
		result.notify === undefined ? undefined : noticeLeadAnswer(engine, result.notify),
	]);
	return result.status;
}

/**
 * Dormant: only `teamAnswerAction` passes it to `claimAsLead`, and nothing registers that until cutover. A lead's
 * answer arrives in the claim's commit as the person's answer does (`answer:<id>`, so once, after a restart too), but not marked the person's: no `person` or
 * `confirmed` mark, so the project's limits hold it (15.8, 15.10), and no news.
 *
 * To a lead that asked, it is a wake of that conversation. To a sub-chat (#507), it takes the person's answer's way
 * there (wakes.ts, `Relay`): it steers only the run that asked, `submissionId`, which the claim proved is the run going,
 * and otherwise goes once to the parent in the relay's words. `submissionId` stays inside the relay, which never leaves
 * the engine. Nothing is guessed: a sub-chat's answer must come with both the asking run, still the run going in this
 * commit, and a relay; a lead's with neither. Anything else throws, so the claim rolls back and the card waits.
 */
export const leadAnswerArrivalIn: ArriveLeadAnswerIn = async (tx, { needId, conversationId, submissionId, label, text, relay }) => {
	const subChat = (await tx.doc(Library)).conversations[String(conversationId)]?.parent !== undefined;
	const proved = subChat && relay !== undefined && typeof relay.label === "string" && relay.label !== "" && typeof relay.text === "string" && relay.text !== ""
		&& Number.isSafeInteger(submissionId) && submissionId! > 0
		&& (await tx.doc(LiveDoc, conversationId as ConversationId)).run?.inputs[0] === submissionId;
	if (subChat ? !proved : submissionId !== undefined || relay !== undefined) {
		throw new Error(`pi² cannot prove where the answer to ${needId} goes: leave it for the person.`);
	}
	const item = { key: `answer:${needId}`, kind: "answer" as const, ref: needId, label, ended: "was answered", text };
	await arriveIn(tx, conversationId, subChat ? { ...item, relay: { label: relay!.label, text: relay!.text, submissionId } } : item);
};

/**
 * `team` `answer` (15.5, 15.10), for `registerTeamAction("answer", …)` at cutover; nothing registers it yet, so the
 * tool still answers "pi² cannot answer questions with team yet." It adds no check, claim or receipt of its own:
 * `claimAsLead` works out the answering lead again in its commit, refuses in 15.10's order, takes the card once and
 * keeps the replay receipt. Who answers is the tool execution's own (`site`): the conversation, task and call that
 * key the receipt. The `caller` the tool checked in an earlier commit may be stale, and the arguments name only the
 * card and the answer, so neither is read for identity. Each answer field is read once, so what is checked is what is
 * given; a `need` that is not a string names no card. The status is the whole answer: no details, no other effect.
 * Telling the team's views that a card left is cutover's, with the registration.
 */
export const teamAnswerAction: TeamActionHandler = async (_caller, args, site) => {
	const { need, text, choice } = args;
	const answer = { ...(text === undefined ? {} : { text }), ...(choice === undefined ? {} : { choice }) };
	const by: LeadNeedCaller = { conversationId: site.conversationId, taskId: site.task, callId: site.callId };
	return { text: await claimAsLead(typeof need === "string" ? need : undefined, answer, by, leadAnswerArrivalIn) };
};

// ---- The list, as sent

/** The agent a conversation runs as (state.ts, `runsAs`): its `agentId`, but for a conversation carried over. */
const agentOf = (meta: Meta | undefined, agents: Record<string, AgentProfile>): string | null => runsAs(meta, agents) ?? null;

type AskedInBy = ReadonlyMap<number, WireBase["askedIn"]>;
type FrameRecords = { conversations: Record<string, Meta>; agents: Record<string, AgentProfile> };

function needFrame(conversations: Record<string, Meta>, agents: Record<string, AgentProfile>, framing?: AskedInBy) {
	return (id: string, conversation: number, projectId: string | null | undefined, blocking: boolean, createdAt: number, original = conversation): WireBase => {
		const meta = conversations[String(conversation)];
		const root = meta?.parent ?? conversation;
		const agentId = agentOf(meta, agents);
		return {
			id,
			projectId: projectId ?? meta?.projectId ?? null,
			conversationId: conversation,
			rootConversationId: root,
			title: meta?.title ?? "",
			rootTitle: conversations[String(root)]?.title ?? "",
			agentId,
			agentName: agentId === null ? null : (agents[agentId]?.name ?? null),
			blocking,
			createdAt,
			...(framing?.get(original) === undefined ? {} : { askedIn: framing.get(original) }),
		};
	};
}

/** Every built-in item waiting, of every project and of none, oldest first (3.9). */
export function needItems(): NeedItem[] {
	return projectNeedItems();
}

function projectNeedItems(framing?: AskedInBy, doc = current, inbox = wired?.inbox.list() ?? [], records?: FrameRecords): NeedItem[] {
	if (wired === undefined || running === undefined) return [];
	const conversations = records?.conversations ?? running.library().conversations;
	const agents = records?.agents ?? running.agents();
	const base = needFrame(conversations, agents, framing);
	const waiting: NeedItem[] = inbox.map((item) => {
		// A question from a chat's version is the chat's: the app shows the chat under its own id, as the Inbox does.
		const wire = base(item.id, chatIdOf(conversations, item.conversationId), undefined, true, item.createdAt, item.conversationId);
		// A `present` question that waits is a decision that blocks, which takes words too (#946).
		if (item.kind === "question" && item.choices !== undefined) {
			return { ...wire, kind: "decision", question: item.question ?? "", choices: item.choices, words: true, ...(item.presentation === undefined ? {} : { presentation: item.presentation }) };
		}
		if (item.kind === "question") return { ...wire, kind: "question", question: item.question ?? "" };
		return {
			...wire,
			kind: "approval",
			tool: item.tool,
			arguments: item.arguments,
			question: item.question,
			...(item.site === undefined ? {} : { site: item.site }),
			...(item.when === undefined ? {} : { when: item.when }),
			...(item.rule === undefined ? {} : { rule: item.rule }),
			...(item.background === undefined ? {} : { background: item.background }),
			...(item.projectSwitch === undefined ? {} : { projectSwitch: item.projectSwitch }),
			answers: answersOf(item),
		};
	});
	const stored: NeedItem[] = builtInNeeds(doc).map((need) => {
		const { id, projectId, conversationId, callId: _, createdAt, ...rest } = need;
		// Earlier confirmations are private to the card handler; only the reading now asking is on the wire.
		if (rest.kind === "limit") {
			delete rest.confirmed;
			// A flat assignment's repository (`gh:owner/name`, #1694) is the card's proof for Start Anyway, kept in the store:
			// once the project lists another, it would name a stale one. No team's card holds a `gh:` list (teamworkassign.ts),
			// so a team's `pi2:t-…` and a project's own `pi2:…` are sent as before. A copy: the stored start is left whole.
			const held: unknown = rest.start;
			if (isObject(held) && typeof held.list === "string" && held.list.startsWith("gh:")) {
				const { list: _list, ...start } = held;
				rest.start = start as Start;
			}
		}
		const frame = base(id, conversationId, projectId, false, createdAt);
		// A limit on a team's own list is a device's to see only in its own stored project (`deviceSeesNeedIn`). A damaged card
		// with none borrows no conversation's project, so the projection and the pushes leave out what claim answers as gone.
		if ((projectId as unknown) == null && teamListOf(need) !== undefined) frame.projectId = null;
		return { ...frame, ...rest } as NeedItem;
	});
	return [...waiting, ...stored].sort(oldestFirst);
}

/**
 * Registered cards' human projection, oldest first. Not routed to any client or push yet. A card whose projector throws
 * (its kind refusing what is stored of it) is left out alone, never shown in part: the others are listed as they are.
 */
export function registeredNeedItems(): RegisteredNeedItem[] {
	return projectRegisteredNeedItems();
}

/** A stored card of a registered kind (a copy), with the engine's frame of it: no projector has been asked anything. */
type FramedCard = { need: RegisteredStoredNeed; frame: WireBase; definition: RegisteredDefinition };

function framedCards(framing?: AskedInBy, doc = current, records?: FrameRecords): FramedCard[] {
	if (running === undefined) return [];
	const base = needFrame(records?.conversations ?? running.library().conversations, records?.agents ?? running.agents(), framing);
	const cards: FramedCard[] = [];
	for (const need of Object.values(structuredClone(doc.registeredItems ?? {}))) {
		const definition = registeredKinds.get(need.kind);
		if (definition === undefined) continue;
		cards.push({ need, definition, frame: base(need.id, need.conversationId, need.projectId, false, need.createdAt) });
	}
	return cards;
}

/** A framed card with its kind's projection: the one place a projector is called. */
function projectedCard({ need, frame, definition }: FramedCard): RegisteredNeedItem {
	// Only the engine supplies framing, including absent optional fields. The projector may attribute the agent.
	const { agentId, agentName, askedIn: _askedIn, conversation: _conversation, ...payload } = {
		...definition.item(need.data as never, structuredClone(frame)),
	} as Partial<WireBase> & { conversation?: unknown };
	return {
		...payload,
		...frame,
		agentId: typeof agentId === "string" ? agentId : frame.agentId,
		agentName: typeof agentName === "string" ? agentName : frame.agentName,
		kind: need.kind,
	} as RegisteredNeedItem;
}

function projectRegisteredNeedItems(framing?: AskedInBy, doc = current, records?: FrameRecords): RegisteredNeedItem[] {
	// One damaged card fails its own projection only, as in the person's list: the built-ins framed beside it and every
	// other card stand. What cannot be read of the store itself still fails the read (`framedRead`).
	return framedCards(framing, doc, records).map(projectedSafely).filter((card) => card !== undefined).sort(oldestFirst);
}

/** One commit's read: the one `pi2.needs` everything is projected from, the built-ins framed, and what frames the rest. */
type FramedRead = { tx: Tx; doc: NeedsDoc; items: NeedItem[]; framing: AskedInBy; records: FrameRecords };

/**
 * `pi2.needs` as committed in `tx`, as a plain copy (a draft is a proxy, which `structuredClone` cannot copy), or an
 * empty one where `tx.hasDoc` finds none: `tx.doc` would make it. A read that fails fails the commit; it never falls
 * back to `current`, the copy the last reload took, which a commit not yet read back has left behind.
 */
async function committedNeedsIn(tx: Tx): Promise<NeedsDoc> {
	return (await tx.hasDoc(Needs)) ? detached(await needsIn(tx)) : emptyNeeds();
}

const UNFRAMED = "What waits for you cannot be shown: its conversations or agents are not recorded.";

/**
 * `committed`: project `pi2.needs` as committed in the same commit as the framing and anything `then` reads (the
 * person's list, whose owners read their cards' revisions there). Otherwise `current`, as `teamsNeedItems` reads it.
 * A committed read makes nothing (P5g-1f): `tx.doc` would make a document missing from the commit, and the commit would
 * store it. With something waiting and `pi2.library` or `pi2.agents` missing, nothing it frames can be proved, so it
 * fails before `then` is called, rather than frame from nothing or list nothing. A committed read also fails, with the
 * list's own words and before anything is looked up or framed, where a waiting store or any record in it is not an
 * object (P5g-1g): such a record could be an approval that still waits, or a card of any id. A person-only card whose ids are not proved
 * (`provedCardIds`) is not looked up for framing; the legacy read is as it was.
 */
async function framedRead<T>(then: (read: FramedRead) => T | Promise<T>, committed = false): Promise<T | undefined> {
	if (running === undefined) return;
	return running.harness().commit(async (tx) => {
		// Either is one object the whole projection uses: `reload` replaces `current` whole and never changes it.
		const doc = committed ? await committedNeedsIn(tx) : current;
		const buckets = [doc.items, doc.registeredItems === undefined ? {} : doc.registeredItems];
		if (committed && !buckets.every((records) => isObject(records) && Object.values(records).every(isObject))) throw new Error(UNREADABLE_CARDS);
		const inbox = wired?.inbox.list() ?? [];
		const waiting = committed
			? buckets.flatMap((records) => Object.entries(records).filter(([key, need]) => provedCardIds(key, need)).map(([, need]) => need))
			: allStored(doc);
		const ids = new Set([...inbox, ...waiting].map((need) => need.conversationId));
		const framing = new Map<number, WireBase["askedIn"]>();
		// Nothing waits, so there is nothing to frame and no record to read.
		if (ids.size === 0) return then({ tx, doc, items: [], framing, records: { conversations: {}, agents: {} } });
		if (committed && !((await tx.hasDoc(Library)) && (await tx.hasDoc(Agents)))) throw new Error(UNFRAMED);
		const records = { conversations: (await tx.doc(Library)).conversations, agents: (await tx.doc(Agents)).agents };
		// Resolve current, last-confirmed framing at dispatch (15.11); permission to answer is rechecked separately at claim.
		// With no project or no team recorded in the commit, no asker is in a team (`askingSite`), and its reads, which
		// would make either document, are not asked for: a committed read has no `askedIn` to give.
		const teamed = !committed || ((await tx.hasDoc(Projects)) && (await tx.hasDoc(Teams)));
		if (teamed) for (const id of ids) framing.set(id, await askedInFor(id, tx));
		return then({ tx, doc, items: projectNeedItems(framing, doc, inbox, records), framing, records });
	}, running.context());
}

/** For cutover only: frame both buckets without routing either to a client. They stay separate. */
export async function teamsNeedItems(): Promise<{ items: NeedItem[]; registered: RegisteredNeedItem[] }> {
	const read = await framedRead(({ doc, items, framing, records }) => ({ items, registered: projectRegisteredNeedItems(framing, doc, records) }));
	return read ?? { items: [], registered: [] };
}

// ---- One list for the person, by each kind's declaration (#1383, P5g-1a and P5g-1b)
//
// Unwired: the `needs` event, its greeting and `needs.list` still send `needItems()`, and nothing declares a kind. This
// is the one projection the three are to send at cutover (15.4, Projection): the built-in items as framed above,
// unchanged, and a registered card only of a kind its reviewed contract declares here, by name and with the exact
// payload fields it shows. Being registered (`defineNeedKind`) admits nothing. What is left out, out of scope or
// ambiguous is dropped before anything is sorted or counted, so a count or cap a caller takes is of what is shown.
//
// A card of the nine person-only kinds (needstree.ts) also needs its current revision, which only its owning piece can
// read: its owner declares a reader here, called in the same commit as the rest, and a card it does not answer for with
// an exact revision is not shown at all, since nothing else may stand in for it. The reader is never given that commit
// (P5g-1e): only `CommittedEvidence`, frozen copies of the session documents present in it, which can make, change or
// stage nothing there, and which ends with its call; and of those, only the documents an engine module opted in by its
// own token (P5g-1h, `allowEvidenceDoc`), known by that token's identity alone. Its typed payload is shown only with
// the teams preview on in that same commit and its fields declared; otherwise it is the status-only frame (the engine's
// frame, its kind and that revision), and its projector is never called (15.4, Projection; 15.12, Preview off).

/** A registered kind's admission to the person's own Needs you, as its reviewed contract declares it: the payload fields shown beside the engine's frame. */
export type HumanNeedAdmission = { kind: string; fields: readonly string[] };
/**
 * A person-only kind's owner's reading of a waiting card's exact current revision (a nonnegative safe integer), from
 * what is committed in the commit the list is read in, given a copy of the card as stored; anything else, or a throw,
 * and the card is not shown. Nothing else is asked of it: it shows no field.
 */
export type HumanNeedRevision = { kind: string; revisionIn: (read: CommittedEvidence, card: Readonly<RegisteredStoredNeed>) => number | undefined | Promise<number | undefined> };
/**
 * All an owner reads a card's revision from (P5g-1e), in place of the list's commit: a session singleton as that commit
 * holds it, as a copy frozen throughout, or `undefined` where it holds none. It never makes a missing document and never
 * hands over a draft or the commit. It reads only a token opted in with `allowEvidenceDoc` (P5g-1h), that very object:
 * any other is refused before anything of it is read, so no getter or proxy trap of it runs, and no copy of an opted-in
 * token, of the same kind and version or a forged one, is taken for it. A call once the owner's call has settled rejects
 * too. What an owner tries on a copy changes nothing stored and nothing a later owner reads; every read it started is
 * waited for before the next owner is asked.
 */
export type CommittedEvidence = { readonly doc: <T extends JsonObject>(token: SessionDocToken<T>) => Promise<CommittedCopy<T> | undefined> };
/** A committed document as an owner is given it: a plain copy, read-only throughout. */
export type CommittedCopy<T> = T extends readonly (infer U)[] ? readonly CommittedCopy<U>[] : T extends object ? { readonly [K in keyof T]: CommittedCopy<T[K]> } : T;
/** A person-only card with its typed payload withheld: the engine's frame, its kind and its current revision. */
export type StatusOnlyNeedItem = WireBase & { kind: string; revision: number };
export type HumanNeedItem = NeedItem | RegisteredNeedItem | StatusOnlyNeedItem;

/** The engine's frame of every card, in the order it is sent. A kind never admits one: the engine alone frames. */
const FRAME_KEYS: readonly string[] = ["id", "projectId", "conversationId", "rootConversationId", "title", "rootTitle", "agentId", "agentName", "blocking", "createdAt", "askedIn"];
/**
 * What the engine keeps beside a card, takes off its projection, or alone gives (a person-only card's revision, from its
 * owner; a device's partial mark), never a projector's: a declaration naming one admits nothing.
 */
const UNSHOWN_KEYS: ReadonlySet<string> = new Set(["kind", "callId", "data", "origins", "origin", "card", "asked", "forPerson", "submissionId", "news", "confirmed", "conversation", "revision", "partHidden"]);
const blank = (text: string): boolean => text.trim() === "";

/**
 * The kinds admitted, each with its fields. A declaration not exactly `{ kind, fields }`, with no fields, a repeated,
 * empty or reserved field, or a kind declared twice or not registered, admits nothing of that kind; built-ins are never
 * registered, so they are never changed by a declaration.
 */
function admittedKinds(admissions: unknown): ReadonlyMap<string, readonly string[]> {
	const admitted = new Map<string, readonly string[]>();
	try {
		if (!Array.isArray(admissions)) return admitted;
		const declared = new Map<string, readonly string[] | undefined>();
		for (const admission of admissions) {
			const kind: unknown = isObject(admission) ? admission.kind : undefined;
			if (typeof kind !== "string") continue;
			const fields = hasExactly(admission, ["kind", "fields"]) ? admittedFields(admission.fields) : undefined;
			declared.set(kind, declared.has(kind) ? undefined : fields);
		}
		for (const [kind, fields] of declared) if (fields !== undefined && !blank(kind) && registeredKinds.has(kind as NeedKind)) admitted.set(kind, fields);
		return admitted;
	} catch {
		return new Map();
	}
}

function admittedFields(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value) || value.length === 0 || !value.every((field) => typeof field === "string" && !blank(field))) return;
	const fields = [...value] as string[];
	if (new Set(fields).size !== fields.length || fields.some((field) => UNSHOWN_KEYS.has(field) || FRAME_KEYS.includes(field))) return;
	return fields;
}

type RevisionIn = HumanNeedRevision["revisionIn"];

/**
 * The owners' revision readers, by kind: only of the nine person-only kinds, each registered and declared exactly
 * `{ kind, revisionIn }` once, with a function. Anything else declares no reader, and so shows no card of its kind.
 */
function revisionReaders(revisions: unknown): ReadonlyMap<string, RevisionIn> {
	const readers = new Map<string, RevisionIn>();
	try {
		if (!Array.isArray(revisions)) return readers;
		const declared = new Map<string, RevisionIn | undefined>();
		for (const revision of revisions) {
			const kind: unknown = isObject(revision) ? revision.kind : undefined;
			if (typeof kind !== "string") continue;
			const reader: unknown = hasExactly(revision, ["kind", "revisionIn"]) ? revision.revisionIn : undefined;
			declared.set(kind, declared.has(kind) || typeof reader !== "function" ? undefined : reader as RevisionIn);
		}
		for (const [kind, reader] of declared) {
			if (reader !== undefined && !blank(kind) && PERSON_ONLY_KINDS.has(kind) && registeredKinds.has(kind as NeedKind)) readers.set(kind, reader);
		}
		return readers;
	} catch {
		return new Map();
	}
}

/** The owner's exact revision of a card, read in `tx`, or nothing: never a value guessed, coerced or read from the card. */
async function exactRevisionIn(tx: Tx, revisionIn: RevisionIn, need: RegisteredStoredNeed): Promise<number | undefined> {
	const evidence = evidenceIn(tx);
	try {
		const revision: unknown = await revisionIn(evidence.read, structuredClone(need));
		return Number.isSafeInteger(revision) && (revision as number) >= 0 ? (revision as number) : undefined;
	} catch {
		return undefined;
	} finally {
		await evidence.close();
	}
}

const READING_OVER = "This reading is over.";
const NOT_EVIDENCE = "Only a document opted in for owners' readings is read here.";

/**
 * The session singletons owners may read (P5g-1h), by their tokens' identity: a set lookup runs nothing of the value
 * looked up, where reading a token's `definition` could run a getter or a proxy's trap, and give one definition to the
 * check and another to `tx.hasDoc` and `tx.doc`. A forged definition given to `tx` could migrate what is stored, or
 * leave its failed read in the commit for every later read of that document, by the next owner and the list itself.
 * Opting in ends once the first owner's reading begins, so no owner can add a token while it reads.
 */
const evidenceTokens = new Set<object>();
const evidenceKinds = new Set<string>();
let evidenceOpen = true;

/** The own keys a document's definition opted in may have: a session singleton's, and none that migrates. */
const EVIDENCE_DEFINITION_KEYS: ReadonlySet<string> = new Set(["kind", "version", "scope", "initial", "checkpointWhen"]);

/**
 * `value` if it is a plain object (not a proxy) that is frozen, with exactly `keys` as its own keys, each a data
 * property. Every step reads only what the engine itself defines of an object that is no proxy, so none runs its code.
 */
function frozenPlain(value: unknown, keys: ReadonlySet<string>): Readonly<Record<string, unknown>> | undefined {
	if (typeof value !== "object" || value === null || types.isProxy(value)) return;
	const prototype: unknown = Object.getPrototypeOf(value);
	if ((prototype !== Object.prototype && prototype !== null) || !Object.isFrozen(value)) return;
	const own = Reflect.ownKeys(value);
	if (own.length !== keys.size || !own.every((key) => typeof key === "string" && keys.has(key))) return;
	if (!own.every((key) => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, "value"))) return;
	return value as Readonly<Record<string, unknown>>;
}

/**
 * Opts an engine module's own session singleton in to owners' readings (P5g-1h), at the module's load, before any list
 * is read; nothing opts one in yet. Its token, the very constant the module reads with, must be frozen, as must its
 * definition, both plain objects whose properties are all data: `{ definition }`, and `{ kind, version, scope:
 * "session", initial, checkpointWhen }` with no `migrate` or `family`, own or inherited. A second token of a kind opted in
 * already, and any token once owners' readings have begun, is refused. A refusal throws and opts in nothing; opting the
 * same token in again changes nothing.
 */
export function allowEvidenceDoc(token: SessionDocToken<JsonObject>): void {
	if (evidenceTokens.has(token)) return;
	if (!evidenceOpen) throw new Error("Owners' readings have begun: no document is opted in now.");
	const wrapper = frozenPlain(token, new Set(["definition"]));
	const definition = wrapper === undefined ? undefined : frozenPlain(wrapper.definition, EVIDENCE_DEFINITION_KEYS);
	const stable = definition !== undefined && typeof definition.kind === "string" && !blank(definition.kind) && Number.isSafeInteger(definition.version) &&
		(definition.version as number) >= 1 && definition.scope === "session" && typeof definition.initial === "function" &&
		typeof definition.checkpointWhen === "function" && !("migrate" in definition) && !("family" in definition);
	if (!stable) throw new TypeError("Only a frozen session singleton that cannot migrate is opted in for owners' readings.");
	const kind = definition.kind as string;
	if (evidenceKinds.has(kind)) throw new TypeError(`Another document of the kind ${kind} is opted in already.`);
	evidenceKinds.add(kind);
	evidenceTokens.add(token);
}

/** A plain copy, frozen throughout: a write to it throws, in strict code as this is, and changes nothing. */
function frozenCopy<T>(value: T): T {
	const freeze = (part: unknown): void => {
		if (typeof part !== "object" || part === null) return;
		for (const key of Object.keys(part)) freeze((part as Record<string, unknown>)[key]);
		Object.freeze(part);
	};
	const copy = detached(value);
	freeze(copy);
	return copy;
}

/**
 * One owner's `CommittedEvidence` in `tx`. Only a token opted in is read, found by its identity before anything of it is
 * read (P5g-1h); one opted in is frozen whole and cannot migrate, so what `tx` is given is what was checked, and loading
 * it rewrites nothing in this commit. It is read only once `tx.hasDoc` finds it, since `tx.doc` would make a missing
 * one. `close` ends the reading, then waits for every read the owner started, awaited or not: one still pending would
 * fail the commit, and every other owner's card.
 */
function evidenceIn(tx: Tx): { read: CommittedEvidence; close(): Promise<void> } {
	evidenceOpen = false;
	let open = true;
	const started = new Set<Promise<unknown>>();
	const copyIn = async (token: unknown): Promise<unknown> => {
		if (typeof token !== "object" || token === null || !evidenceTokens.has(token)) throw new TypeError(NOT_EVIDENCE);
		const singleton = token as SessionDocToken<JsonObject>;
		return (await tx.hasDoc(singleton)) ? frozenCopy(await tx.doc(singleton)) : undefined;
	};
	const doc = (token: unknown): Promise<unknown> => {
		const read = open ? copyIn(token) : Promise.reject(new Error(READING_OVER));
		// Handled here too: a read the owner never awaits must not end the engine with an unhandled rejection.
		read.catch(() => undefined);
		if (open) started.add(read);
		return read;
	};
	return {
		read: Object.freeze({ doc: doc as CommittedEvidence["doc"] }),
		async close() {
			open = false;
			await Promise.allSettled(started);
		},
	};
}

/**
 * An admitted card as sent: the engine's frame, its kind, the revision its owner read (a person-only card's alone), then
 * only its declared fields it has, copied. With no fields, the status-only frame.
 */
function admittedCard(row: { kind: string }, fields: readonly string[], revision?: number): HumanNeedItem | undefined {
	try {
		const source = row as unknown as Record<string, unknown>;
		const card: Record<string, unknown> = {};
		for (const key of FRAME_KEYS) if (Object.hasOwn(source, key) && source[key] !== undefined) card[key] = structuredClone(source[key]);
		card.kind = row.kind;
		if (revision !== undefined) card.revision = revision;
		for (const field of fields) if (Object.hasOwn(source, field) && source[field] !== undefined) card[field] = structuredClone(source[field]);
		return card as HumanNeedItem;
	} catch {
		// A value that cannot be copied (a function a projector gave) is not shown in part: the card is left out.
		return undefined;
	}
}

const UNREADABLE_CARDS = "The cards waiting for you cannot be read.";

/**
 * Whether a record of the nine person-only kinds has ids that name it alone (P5g-1g): stored under its own card id, of
 * a conversation by a positive safe integer, so that no text or list (`"5"`, `[5]`) reads as conversation 5, and with a
 * time that is a finite number, as `waitingCard` takes for its answer and its owner's reads (#1678 N3), so none is framed
 * or sorted by another. The person's list asks this before anything looks the record up, frames, projects or reads its
 * revision; a record it refuses still names its ids for the ambiguity check (`cardRecordNames`). Any other record is as
 * it was.
 */
function provedCardIds(key: string, need: Readonly<AnyStoredNeed>): boolean {
	if (!PERSON_ONLY_KINDS.has(need.kind)) return true;
	const createdAt: unknown = need.createdAt;
	return isCardId(key) && need.id === key && Number.isSafeInteger(need.conversationId) && need.conversationId > 0 &&
		typeof createdAt === "number" && Number.isFinite(createdAt);
}

/** Whether a card names a project, and its conversation, by a positive safe integer, is recorded as of that same project. */
function ofOwnProject(need: Readonly<RegisteredStoredNeed>, conversations: Record<string, Meta>): boolean {
	if (!Number.isSafeInteger(need.conversationId) || need.conversationId <= 0) return false;
	const key = String(need.conversationId);
	const meta: unknown = Object.hasOwn(conversations, key) ? conversations[key] : undefined;
	return isId(need.projectId) && isObject(meta) && meta.projectId === need.projectId;
}

/** A framed card with its projection, or nothing if its projector throws: a card is never shown in part. */
function projectedSafely(card: FramedCard): RegisteredNeedItem | undefined {
	try {
		return projectedCard(card);
	} catch {
		return undefined;
	}
}

/**
 * The person's list from one framed read. An id shown twice in the read, or naming more than one stored record, is
 * ambiguous and none of its rows is shown; a registered row must be the card stored under its own id, of its kind.
 * `projectId` keeps one project's, as `needs.list` does after checking it; given as anything but text, nothing. A card
 * is projected only once it is to be shown typed, so an undeclared kind's projector, and a person-only card's while it
 * is status-only, is never called; an owner's revision reader is called only for an eligible card of its kind. A
 * person-only card is of its own project alone: one that names none, or whose conversation is missing, of no project or
 * of another, borrows no project from its frame and is not shown, nor is one whose ids are not proved
 * (`provedCardIds`), which is not even framed. A store whose waiting cards cannot be read fails the list, as a Needs
 * that cannot be read does, before any owner or projector is asked: an empty list would hide the built-in approvals
 * that still wait, and say nothing waits.
 */
async function humanNeedsIn(read: FramedRead, admissions: unknown, revisions: unknown, projectId?: unknown): Promise<HumanNeedItem[]> {
	if (projectId !== undefined && typeof projectId !== "string") return [];
	const { tx, doc, items } = read;
	const names = cardRecordNames(doc);
	if (names === undefined) throw new Error(UNREADABLE_CARDS);
	const admitted = admittedKinds(admissions);
	const readers = revisionReaders(revisions);
	const stored = doc.registeredItems ?? {};
	// Every record counted in `names` above, so a record left out here still makes the ids it shares ambiguous.
	const proved = Object.fromEntries(Object.entries(stored).filter(([key, need]) => provedCardIds(key, need)));
	const cards = framedCards(read.framing, { ...doc, registeredItems: proved }, read.records);
	const shownIds = new Map<string, number>();
	for (const { id } of [...items, ...cards.map(({ frame }) => frame)]) shownIds.set(id, (shownIds.get(id) ?? 0) + 1);
	const eligible = (row: { id: string; projectId: string | null }) =>
		shownIds.get(row.id) === 1 && (names.get(row.id) ?? 0) <= 1 && (projectId === undefined || row.projectId === projectId);
	// The preview as stored in this same commit, by the card's own project; a tree that cannot be read is taken as off. With
	// no `pi2.teams` in the commit it was never turned on, and the tree is not read, which would make the document there.
	const previews = new Map<string, boolean>();
	const teamsStored = await tx.hasDoc(Teams);
	const previewIn = async (cardProject: unknown): Promise<boolean> => {
		if (typeof cardProject !== "string") return false;
		if (!previews.has(cardProject)) {
			let on = false;
			try {
				on = teamsStored && (await storedProjectTeamsIn(tx, cardProject)).preview === true;
			} catch {
				on = false;
			}
			previews.set(cardProject, on);
		}
		return previews.get(cardProject)!;
	};
	const shown: HumanNeedItem[] = items.filter(eligible).map((item) => structuredClone(item));
	for (const card of cards) {
		const { need, frame } = card;
		if (!eligible(frame)) continue;
		const record: unknown = Object.hasOwn(stored, frame.id) ? stored[frame.id] : undefined;
		if (!isObject(record) || record.id !== frame.id || record.kind !== need.kind) continue;
		const fields = admitted.get(need.kind);
		let row: HumanNeedItem | undefined;
		if (!PERSON_ONLY_KINDS.has(need.kind)) {
			const projected = fields === undefined ? undefined : projectedSafely(card);
			row = projected === undefined ? undefined : admittedCard(projected, fields!);
		} else {
			if (!ofOwnProject(need, read.records.conversations)) continue;
			// No owner's reading, no card: a revision is never inferred, and a frame without one is not the contract's.
			const reader = readers.get(need.kind);
			const revision = reader === undefined ? undefined : await exactRevisionIn(tx, reader, need);
			if (revision === undefined) continue;
			if (fields !== undefined && (await previewIn(need.projectId))) {
				const projected = projectedSafely(card);
				row = projected === undefined ? undefined : admittedCard(projected, fields, revision);
			} else {
				row = admittedCard({ ...frame, kind: need.kind }, [], revision);
			}
		}
		if (row !== undefined) shown.push(row);
	}
	// A stable sort by the built-ins' own order: with nothing admitted, they stay exactly as framed.
	return shown.sort(oldestFirst);
}

/**
 * Unwired: for the `needs` event, its greeting and `needs.list` at cutover, the one list for the person, from one framed
 * read. Built-in items are as `teamsNeedItems` frames them; a registered card is shown only by its kind's declaration in
 * `admissions`, and a person-only card only with its owner's revision reader in `revisions`. Nothing declares a kind yet.
 * Its stored cards are `pi2.needs` as committed in that read's own commit (P5g-1c), never the last reload's copy: an
 * owner's revision is read in the same commit, so it is never put beside a card's words that a commit just changed, nor
 * on a card just withdrawn. A store with no Needs lists none and is left with none; one that cannot be read, or whose
 * waiting cards cannot be, fails the list (P5g-1d), never an empty one in its place. The list makes no document (P5g-1f):
 * with something waiting and no conversations or agents recorded, it fails before any owner or projector is asked; with
 * no project or no team recorded, it gives no `askedIn`, and with no team recorded, no typed card, as those records say.
 */
export async function humanNeedItems(admissions: readonly HumanNeedAdmission[], projectId?: string, revisions: readonly HumanNeedRevision[] = []): Promise<HumanNeedItem[]> {
	return (await framedRead((read) => humanNeedsIn(read, admissions, revisions, projectId), true)) ?? [];
}

const needsEvent = () => ({ event: "needs" as const, items: needItems() });

function announce(): void {
	const event = needsEvent();
	const line = JSON.stringify(event);
	if (line === sent) return;
	sent = line;
	running?.broadcast(event);
}

/** Read the document again, as stored, and tell the apps if what they are sent changed. */
async function reload(): Promise<void> {
	if (running === undefined) return;
	const read = ++reads;
	const stored = (await running.harness().snapshot(Needs, running.context())) as NeedsDoc | undefined;
	if (read !== reads) return;
	current = stored === undefined ? emptyNeeds() : structuredClone(stored);
	planLeadWordsExpiry();
	announce();
}

// ---- The words a device's copy is cut from, taken off as their rows leave the 7 days (#1383 P5f3d10b)
//
// Maintenance only, wherever Needs runs, the Teams preview on or off: nothing reads Teams, and no row, status, receipt
// or replay changes (`expireLeadWords`). It runs as Needs starts, whenever `pi2.needs` is read again, and at one timer,
// in a commit of its own that looks with its own clock. With no words kept, nothing is written and no timer set.

/** The longest the timer waits before the commit looks again, so that a far-off time or a moved clock is caught up. */
const EXPIRY_WAIT = DAY;
/** How long after a failed commit it is tried again. */
const EXPIRY_RETRY = 60_000;
/** Each start and stop makes a new generation: what an earlier one queued or timed does nothing. */
let expiryGeneration = 0;
let expiryEngine: Engine | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
/** The generation whose commit is going, if any, and whether something asked to look again meanwhile. */
let expiryBusy: number | undefined;
let expiryAgain = false;
/** Counts each plan and each expiry commit begun: a commit's result sets the timer only if nothing was planned since. */
let expirySchedule = 0;
/** The newest start's commit observer: an earlier one's queued reads do nothing. */
let observing = 0;

/** A new generation for `engine`'s Needs: whatever an earlier one (another engine's, before a restart) left is let go. */
function startLeadWordsExpiry(engine: Engine): number {
	endLeadWordsExpiry();
	expiryEngine = engine;
	return expiryGeneration;
}

/** Stops what `generation` started, if it is still the one going, and nothing a later start began. */
function stopLeadWordsExpiry(generation: number | undefined): void {
	if (generation === expiryGeneration) endLeadWordsExpiry();
}

function endLeadWordsExpiry(): void {
	expiryGeneration++;
	expiryEngine = undefined;
	clearTimeout(expiryTimer);
	expiryTimer = undefined;
	expiryAgain = false;
}

/** From the receipts as last read, on copies so that `current` is never changed: take the words off now, or time it. */
function planLeadWordsExpiry(): void {
	if (expiryEngine === undefined) return;
	expirySchedule++;
	const copies = Object.fromEntries(Object.entries(current.leadReceipts ?? {}).map(([key, receipt]) => [key, isObject(receipt) ? { ...receipt } : receipt]));
	const { changed, next } = expireLeadWords({ items: {}, next: 1, leadReceipts: copies }, Date.now());
	if (changed) expireLeadWordsNow();
	else armLeadWordsExpiry(next, expiryGeneration, expirySchedule);
}

/** Sets the one timer, unless `generation` was stopped or something was planned after `schedule`: never a stale time. */
function armLeadWordsExpiry(next: number | undefined, generation: number, schedule: number): void {
	if (generation !== expiryGeneration || schedule !== expirySchedule || expiryEngine === undefined) return;
	clearTimeout(expiryTimer);
	expiryTimer = undefined;
	if (next === undefined) return;
	const timer = setTimeout(() => {
		// A timer replaced, or of a generation stopped since, does nothing.
		if (timer !== expiryTimer || generation !== expiryGeneration) return;
		expiryTimer = undefined;
		expireLeadWordsNow();
	}, Math.min(EXPIRY_WAIT, Math.max(0, next - Date.now())));
	timer.unref();
	expiryTimer = timer;
}

/** One commit at a time, with its own clock; the timer is set again from what it found, never from the time it was set. */
function expireLeadWordsNow(): void {
	const engine = expiryEngine, generation = expiryGeneration;
	if (engine === undefined) return;
	if (expiryBusy === generation) {
		expiryAgain = true;
		return;
	}
	expiryBusy = generation;
	const schedule = ++expirySchedule;
	clearTimeout(expiryTimer);
	expiryTimer = undefined;
	void (async () => {
		try {
			const { next } = await engine.harness().commit(async (tx) =>
				generation === expiryGeneration ? expireLeadWords(await needsIn(tx), Date.now()) : { changed: false }, engine.context());
			// What it found, unless what it wrote was read back first and timed again (`reload`); so a read-back that fails
			// loses no later time.
			armLeadWordsExpiry(next, generation, schedule);
		} catch {
			if (generation !== expiryGeneration) return;
			engine.log("could not take off the words of leads' answers past 7 days; trying again in a minute");
			armLeadWordsExpiry(Date.now() + EXPIRY_RETRY, generation, schedule);
		} finally {
			if (expiryBusy === generation) expiryBusy = undefined;
			if (generation === expiryGeneration && expiryAgain) {
				expiryAgain = false;
				planLeadWordsExpiry();
			}
		}
	})();
}

/** Withdraw in one commit every stored need `gone` picks; nothing is written when none is. */
async function withdrawWhere(gone: (need: AnyStoredNeed) => boolean, why: string): Promise<void> {
	if (running === undefined || !allStored(current).some(gone)) return;
	const taken = await running.harness().commit(async (tx) => {
		const doc = await needsIn(tx);
		const ids = allStored(doc)
			.filter(gone)
			.map((need) => need.id);
		for (const id of ids) await withdrawNeed(tx, id);
		return ids;
	}, running.context());
	await reload();
	if (taken.length > 0) running.log("withdrew", taken.join(", "), "from Needs you:", why);
}

// ---- The tool (5.5)

const text = (value: string) => [{ type: "text" as const, text: value }];
const refuse = (value: string): ToolExecutionResult => ({ output: text(value), isError: true });

const NEEDS_YOU_DESCRIPTION =
	"Put a question or a decision to the person under Needs you, and carry on working: their answer comes to you later as a message, waking you if you are not answering. Use it for what is theirs to decide; do not use it for what you can find out yourself, and do not wait for the answer. " +
	"When your next step needs the answer and you have nothing else to do meanwhile, use ask_user instead, which waits for it.\n" +
	`- ask: put \`question\` (${MAX_QUESTION.toLocaleString("en")} characters at most). With \`choices\` (${MIN_CHOICES} to ${MAX_CHOICES}, ${MAX_CHOICE} characters each) it is a decision with a button for each; \`words: false\` leaves out an answer in words, which is allowed by default. Returns at once with the item's id.\n` +
	"- withdraw: take back one of this conversation's items still waiting, by `id`, when it is no longer needed.\n" +
	"- list: this conversation's items still waiting.";

/** How a stored question or decision is listed to the agent. */
function listed(need: AnyStoredNeed): string {
	if (need.kind === "decision") return `- ${need.id}: “${need.question}”, choices: ${need.choices.map((choice) => choice.label).join(", ")}${need.words ? ", or an answer in words" : ""}`;
	if (need.kind === "question") return `- ${need.id}: “${need.question}”`;
	return `- ${need.id}: ${NAMED[need.kind]}`;
}

// Until a lead may answer for the person (#1381), the sentence promises nothing of it: for_person only reserves the item.
const TEAMS_NEEDS_YOU_DESCRIPTION = "In a project with teams, give for_person: true when only the person should answer, never a lead for them.";

/**
 * The Teams variant, which the needs feature gives as its team tool: the engine offers it in place of needs_you only where
 * teams are on (15.10, 15.14), and the flat tool, byte for byte, everywhere else.
 */
export function teamsNeedsYouTool(): ToolRegistration {
	return needsYouTool(true);
}

function needsYouTool(teamVariant = false) {
	return defineTool({
		name: "needs_you",
		description: teamVariant ? `${NEEDS_YOU_DESCRIPTION}\n${TEAMS_NEEDS_YOU_DESCRIPTION}` : NEEDS_YOU_DESCRIPTION,
		parameters: obj({
			action: str({ description: "ask, withdraw or list" }),
			question: opt(str({ description: "For ask: the question, as the person will read it" })),
			choices: opt(arr(str(), { description: "For ask: 2 to 6 short choices, shown as buttons; leave out for an answer in words" })),
			words: opt(bool({ description: "For ask with choices: whether the person may also answer in words instead. Default true" })),
			id: opt(str({ description: "For withdraw: the item's id, such as n12" })),
			...(teamVariant ? { for_person: opt(bool({ description: "For ask: true when only the person may answer it, never a lead for them. Default false" })) } : {}),
		}),
		// A call run again after a crash finds what it put by its call id; withdrawing and listing again change nothing more.
		replay: "safe",
		execute: async (args, api, context): Promise<ToolExecutionResult> => {
			const conversationId = api.conversationId as unknown as number;
			const meta = wired?.conversations()[String(conversationId)];
			const project = inProject(conversationId);
			if (project === undefined || running === undefined) return refuse("needs_you works only in a conversation of a project, with projects turned on.");
			const engine = running;
			const commit = async <T>(edit: (tx: Tx) => Promise<T>, ctx: Context) => {
				const value = await engine.harness().commit(edit, ctx);
				await reload();
				return value;
			};
			const action = args.action.trim().toLowerCase();
			if (action === "ask") {
				const question = (args.question ?? "").trim();
				if (question === "") return refuse("Give the question to put to the person.");
				if (question.length > MAX_QUESTION) return refuse(`That question is ${question.length.toLocaleString("en")} characters; the most is ${MAX_QUESTION.toLocaleString("en")}. Say it more briefly.`);
				let choices: Choice[] | undefined;
				if (args.choices !== undefined) {
					const labels = args.choices.map((label) => label.replace(/\s+/g, " ").trim());
					if (labels.length < MIN_CHOICES || labels.length > MAX_CHOICES) return refuse(`Give ${MIN_CHOICES} to ${MAX_CHOICES} choices, or none for an answer in words.`);
					if (labels.some((label) => label === "")) return refuse("A choice is empty. Give each choice a few words.");
					const long = labels.find((label) => label.length > MAX_CHOICE);
					if (long !== undefined) return refuse(`The choice “${long}” is ${long.length} characters; the most is ${MAX_CHOICE}. Shorten it.`);
					choices = labels.map((label, index) => ({ id: `c${index + 1}`, label }));
				}
				// A worker's question names the piece of work its run was handed, if any, for the card (#507).
				const work = meta?.parent === undefined ? null : (latestReport(conversationId)?.work ?? null);
				const base = { projectId: project.id, conversationId, callId: api.callId, ...(work === null ? {} : { work }) };
				const given: NeedToPut<StoredNeed> = choices === undefined ? { ...base, kind: "question", question } : { ...base, kind: "decision", question, choices, words: args.words !== false };
				// The id is read inside the commit: a card found again on a replay is the store's draft, unreadable after it.
				const id = await commit(
					async (tx) => (await (teamVariant
						? insertNeed(tx, given, recordNeedNews, { forPerson: args.for_person === true, taskId: api.taskId })
						// A worker's flat ask keeps its asking run privately; any other conversation's is put as before.
						: meta?.parent !== undefined && meta.version !== true
							? insertNeed(tx, given, undefined, { forPerson: false, taskId: api.taskId })
							: putNeed(tx, given))).id,
					context,
				);
				return {
					output: text(`Put to the person as ${id}. Carry on with what does not depend on it; their answer will come to you as a message.`),
					details: { need: id },
				};
			}
			if (action === "withdraw") {
				const id = (args.id ?? "").trim();
				if (id === "") return refuse("Give the id of the item to withdraw, such as n12.");
				const taken = await commit(async (tx) => {
					const need = (await needsIn(tx)).items[id];
					if (need === undefined || PERSON_ONLY_KINDS.has(need.kind) || need.conversationId !== conversationId) return undefined;
					return withdrawNeed(tx, id);
				}, context);
				if (taken === undefined) return refuse(`${id} is not waiting from this conversation: it was answered or withdrawn, or was not put here. list shows what is.`);
				return { output: text(`Withdrew ${id}. The person no longer sees it.`), details: { need: id } };
			}
			if (action === "list") {
				const mine = Object.values(structuredClone(current.items))
					.filter((need) => !PERSON_ONLY_KINDS.has(need.kind) && need.conversationId === conversationId)
					.sort(oldestFirst);
				if (mine.length === 0) return { output: text("Nothing from this conversation is waiting for the person.") };
				return { output: text(`Waiting for the person, oldest first:\n${mine.map(listed).join("\n")}`) };
			}
			return refuse(`Unknown action: ${args.action}. Use ask, withdraw or list.`);
		},
	});
}

// ---- The feature

/** Whether an archived or deleted conversation, or one whose root is, has `id`. */
function putAway(conversations: Record<string, Meta>, id: number): boolean {
	const away = (meta: Meta | undefined) => meta === undefined || meta.deleted === true || meta.archivedAt !== undefined;
	const meta = conversations[String(id)];
	return away(meta) || (meta?.parent !== undefined && away(conversations[String(meta.parent)]));
}

export const needs: Feature = (host, engine) => {
	wired = host;
	running = engine;
	let expiry: number | undefined;
	return {
		start: async () => {
			const generation = expiry = startLeadWordsExpiry(engine);
			const observer = ++observing;
			let ended = false;
			// Nothing is read or committed inside a commit's advance: what it asks for runs just after, unless this observation
			// has ended or a later start of Needs has taken its place.
			const afterAdvance = (work: () => Promise<void>, failed: string) => queueMicrotask(() => {
				if (ended || observer !== observing) return;
				work().catch((error) => engine.log(failed, error instanceof Error ? error.message : error));
			});
			await reload();
			engine.harness().observeCommits({
				advance: ({ changes }) => {
					const kinds = new Set(changes.filter((one: CommitChange) => one.type === "document" || one.type === "document.copy").map((one: CommitChange) => (one as { record: { kind: string } }).record.kind));
					// A need put or withdrawn in another feature's commit (#464, #465) is read back.
					if (kinds.has("pi2.needs")) afterAdvance(reload, "could not read Needs you again:");
					// A project deleted takes its needs with it (3.9).
					if (kinds.has("pi2.projects")) {
						afterAdvance(async () => {
							const projects = (await engine.harness().snapshot(Projects, engine.context()))?.projects ?? {};
							await withdrawWhere((need) => projects[need.projectId]?.deletedAt !== undefined, "its project was deleted");
						}, "could not withdraw the needs of a deleted project:");
					}
				},
				// No later commit is seen, so what was read is not followed: this start's expiry stops with it.
				end: () => {
					ended = true;
					stopLeadWordsExpiry(generation);
				},
			});
		},
		stopping: async () => stopLeadWordsExpiry(expiry),
		greeting: () => [needsEvent()],
		tools: [needsYouTool()],
		teamTools: [teamsNeedsYouTool()],
		// Offered in every conversation of a project agent, the orchestrator's and its sub-chats included:
		// a worker's answer reaches it as it works, or its parent once it has ended (5.5, #507). It keeps ask_user too.
		toolNames: (_access, agent) => (agent?.projectId !== undefined && liveProject(agent.projectId) ? ["needs_you"] : []),
		inboxChanged: announce,
		// A conversation archived or deleted takes its needs with it, as an approval is let go when its run stops (3.9).
		putAwayChanged: () => {
			const conversations = engine.library().conversations;
			void withdrawWhere((need) => putAway(conversations, need.conversationId), "its conversation was archived or deleted").catch((error) =>
				engine.log("could not withdraw the needs of a conversation put away:", error instanceof Error ? error.message : error),
			);
		},
		handlers: {
			/** `{ projectId? }`: the `needs` event's items, of one project or all. */
			"needs.list": async (params) => {
				if (params.projectId === undefined || params.projectId === null) return { items: needItems() };
				if (typeof params.projectId !== "string") throw new Error("projectId must be a project's id");
				if (!liveProject(params.projectId, true)) throw new Error(`Unknown project: ${params.projectId}`);
				return { items: needItems().filter((item) => item.projectId === params.projectId) };
			},
			/**
			 * `{ id, answer }`: answers an item of any kind with a `NeedAnswer`, through `claim`. `{}`, or `{ held: true, limit }`
			 * when Start Anyway found the start past a limit its card did not cover, and the card stays with that reading.
			 */
			"needs.answer": async (params, connection) => {
				if (typeof params.id !== "string") throw new Error("id must be the id of an item waiting");
				const client = connection as Client | undefined;
				return await claim(params.id, checkAnswer(params.answer), client?.device === undefined ? undefined : deviceProofOf(client));
			},
		},
	};
};

/**
 * The standing of the one authenticated device client that sent an answer, in a commit: undefined when it stands, else
 * why not. Wired by remote.ts (`wireRemote`), which imports this file, so that this file imports nothing of the channel's.
 */
export type DeviceStanding = (tx: Tx, client: Client) => Promise<string | undefined>;
let deviceStanding: DeviceStanding | undefined;

export function wireNeedDeviceStanding(standing: DeviceStanding): void {
	deviceStanding = standing;
}

/**
 * The proof `claim` asks of a device's answer (15.13): the standing of `client` itself, as remote.ts reads it in the
 * commit given, and whether the device may see the card as committed there (`deviceSeesNeedIn`). Unwired, nothing stands,
 * so a stored card is answered as gone; the Inbox's items are not the proof's.
 */
function deviceProofOf(client: Client): NeedDeviceProof {
	return {
		device: client.device!.id,
		standingIn: (tx) => deviceStanding === undefined ? Promise.resolve("Open pi² with Face ID.") : deviceStanding(tx, client),
		seesIn: deviceSeesNeedIn,
	};
}

/**
 * Whether a paired device may see stored card `need` as committed in `tx`: the rule of the `needs` event's and
 * `needs.list`'s projection (`teamsFieldsForDevice`, teams.ts), read from the commit. A limit card holding a start on a
 * team's own list (`pi2:t-…`) is seen only where that list is one the device may see in the card's project, as the
 * projection asks `deviceListRefused("work.list", …)`: where teams are on, the same `seesWorkList`; where they are off,
 * no team's list is a project's own (a project's id is "p-" and a UUID), so neither sees it. What cannot be resolved
 * is not seen. Every other card is sent whole, its `askedIn` aside, and so is seen.
 */
export async function deviceSeesNeedIn(tx: Tx, need: Readonly<AnyStoredNeed>): Promise<boolean> {
	const list = teamListOf(need);
	if (list === undefined) return true;
	return typeof need.projectId === "string" && await deviceSeesWorkListIn(tx, need.projectId, list);
}

/** The team's own list (`pi2:t-…`) a limit card's start is held on, if it is one. */
function teamListOf(need: Readonly<AnyStoredNeed>): string | undefined {
	if (need.kind !== "limit") return undefined;
	const start: unknown = need.start;
	const list = typeof start === "object" && start !== null && !Array.isArray(start) ? (start as { list?: unknown }).list : undefined;
	return typeof list === "string" && list.startsWith("pi2:t-") ? list : undefined;
}

/** Whether project `id` exists, is not deleted, and (unless `archived` allows it) is not archived. */
function liveProject(id: string, archived = false): boolean {
	const project = allProjects()[id];
	return project !== undefined && project.deletedAt === undefined && (archived || project.archivedAt === undefined);
}
