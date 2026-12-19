// The wake-up store and its feature (15.3, 15.8). The feature stays unregistered until cutover.
import { createHash } from "node:crypto";
import { defineDoc, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { canonical, copy } from "./reach.ts";
import { wireWakeupAnswers } from "./answers.ts";
import { unknownWakeWords } from "./devices.ts";
import { runsLeadSchedule } from "./scheduleruns.ts";
import { broadcastWatchers, type Client } from "./clients.ts";
import type { Engine, Feature } from "./features.ts";
import { nextInputModelIn } from "./followmodel.ts";
import { mayAnswer } from "./mayanswer.ts";
import { holdLimitConfirmation } from "./projectlimits.ts";
import { wireScheduleLeadGate } from "./schedules.ts";
import { maskingStateIdentity } from "./secrets.ts";
import { deviceSeesIn, PREVIEW_UNREADABLE, PreviewInvalidationError, scheduleLead, storedProjectTeamsIn, type TeamsEvent, wirePreviewWrite, wireTeamsPart, wireTeamsReadFor, wireWakeupTeam, type TeamsViewer } from "./teams.ts";
import { leadSubmitGate, type WakeTarget, wakeTargetIn } from "./wakeadmission.ts";
import { deleteWakeup, runWakeupNow, saveWakeup, turnOffWakeup, type WakeupRequester } from "./wakeuprequests.ts";
import { wakeViewsIn } from "./wakeuprows.ts";
import { Wakes, wakesEventOf } from "./wakes.ts";
import { type BoundWake, createWakeRunner, type FindResult, finishRunIn, invalidateWakeRunsIn, type RunRefusal, type RunTicket } from "./wakeupruns.ts";
import type { FindReceipt, WatcherFind } from "./watcherfinds.ts";

type Shown = { title: string; words: string; kind: string; spec: JsonObject; every: number; tell: "fired" | "found" };
export type WakeScope = { projectId: string; team: string };
export type WakeDraft = Shown & WakeScope & { id?: string; on: boolean };
export type WakeUp = Shown & WakeScope & {
	id: string;
	on: boolean;
	allowed: { at: number; need: string | null; revision: number; shown: string; binding: string } | null;
	asking: string | null;
	/** Retained after revocation, for drift checks on id-only turn-on. Not a row or an approval. */
	lastBinding: string;
	generation: number;
	revision: number;
	offBecause?: string;
	nextRunAt: number | null;
	/** Store-only: the currently due occurrence was held or already claimed, not a missed timer. */
	heldDue?: number;
	lastRun: { at: number; outcome: "nothing" | "found" | "failed"; why?: string } | null;
	failures: number;
	found: number[];
	/** Private chunks and their original run receipts. The arrival itself has no find text. */
	pending: WatcherFind[];
	createdAt: number;
	updatedAt: number;
	createdBy: { kind: "person" } | { kind: "proposal"; need: string;
		/** Private: copied with the creator on replacement; the row projects only kind and need. */
		proposer?: { team: string; agentId: string; agentName: string; conversationId: number } };
};
export type WakeupsDoc = { items: Record<string, WakeUp>; next: number };
type WakeProposer = NonNullable<Extract<WakeUp["createdBy"], { kind: "proposal" }>["proposer"]>;

const plainRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const exactly = (value: Readonly<Record<string, unknown>>, keys: readonly string[]) =>
	Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const named = (value: unknown): value is string => typeof value === "string" && value !== "";

/**
 * Who wrote a saved row's words, exactly as the person's save or a proposal's Allow writes it: `null` for the person's
 * (`{ kind: "person" }` alone), the proposer for a proposal's (`{ kind, need, proposer }`, the proposer's team, agent,
 * name and conversation, nothing else). Anything else, a legacy proposal with no proposer among them, is `undefined`,
 * and its card is none: a saved card's frame names the lead's conversation, so an author not proved would show an
 * agent's words as the lead's (#1383). Shared by every kind's saved card (checks.ts, workeventcards.ts); it reads
 * nothing but the value it is given.
 */
export function savedAuthorOf(createdBy: unknown): WakeProposer | null | undefined {
	if (!plainRecord(createdBy)) return;
	if (createdBy.kind === "person") return exactly(createdBy, ["kind"]) ? null : undefined;
	if (createdBy.kind !== "proposal" || !exactly(createdBy, ["kind", "need", "proposer"]) || !named(createdBy.need)) return;
	return proposerOf(createdBy.proposer);
}

/** A proposer exactly as a proposal writes one: its team, agent, name and conversation, nothing else; else `undefined`. */
function proposerOf(proposer: unknown): WakeProposer | undefined {
	if (!plainRecord(proposer) || !exactly(proposer, ["team", "agentId", "agentName", "conversationId"]) || !named(proposer.team) ||
		!named(proposer.agentId) || typeof proposer.agentName !== "string" || !Number.isSafeInteger(proposer.conversationId) ||
		(proposer.conversationId as number) < 1) return;
	return proposer as WakeProposer;
}

/**
 * A saved card's attribution as its kind projects it (checks.ts, workeventcards.ts): none for the person's card, whose
 * frame is the lead's conversation, and otherwise its proposer exactly as a proposal writes one (`proposerOf`, the rule
 * `savedAuthorOf` holds a row's to). Anything else stored (null, a list, a field missing, of another type or added)
 * throws the kind's own `refuse`, so that the card is in no list (`projectedSafely` in needs.ts), never shown with the
 * lead in its author's place, which the frame would give where the projection names no agent.
 */
export function cardAttributionOf(proposer: unknown, refuse: () => Error): { agentId?: string; agentName?: string } {
	if (proposer === undefined) return {};
	const author = proposerOf(proposer);
	if (!author) throw refuse();
	return { agentId: author.agentId, agentName: author.agentName };
}
/**
 * Frozen whole, token and definition, so that an owner's reading of Needs you may be given a copy of it (#1383,
 * `allowEvidenceDoc`). It is opted in by checks.ts, not here: this module and needs.ts import each other.
 */
export const Wakeups = Object.freeze(defineDoc<WakeupsDoc>(Object.freeze({
	kind: "pi2.wakeups", scope: "session", version: 1, initial: () => ({ items: {}, next: 1 }), checkpointWhen: () => true,
} as const)));

export type WakeKind = {
	isCheck: boolean;
	carriesOutsideText: boolean;
	firedOnly?: true;
	forDevice?(spec: WakeUp["spec"]): unknown;
	putCardIn?(tx: Tx, wake: Readonly<WakeUp>, target: WakeTarget): Promise<WakeCard>;
	check(tx: Tx, spec: WakeUp["spec"], team: WakeTarget): Promise<void>;
	binding(tx: Tx, spec: WakeUp["spec"], team: WakeTarget): Promise<BoundWake>;
	/** Refuse before admission/claim if a kind-wide launch slot is busy. Must not yield. */
	busy?(): boolean;
	/** Private I/O before the claim, outside both the transaction and the generation gate. */
	prepareRun?(ticket: RunTicket, bound: BoundWake, signal: AbortSignal): Promise<RunRefusal | { ok: true; prepared: unknown }>;
	/** Recheck external identity synchronously before launching. `current` is proof, not a substitute for bound.handle. */
	run(ticket: RunTicket, bound: BoundWake, signal: AbortSignal, launch?: { prepared: unknown; current: BoundWake }): Promise<FindResult>;
	/** Only called for a complete success after the result transaction has rechecked the ticket. */
	completeIn?(tx: Tx, ticket: RunTicket, result: Extract<FindResult, { found: string[] }>): Promise<FindResult>;
	resetIn?(tx: Tx, wakeId: string): Promise<void>;
	/** Opt in to staging bounded finds; the mark must succeed in the same commit as the queue write. */
	markFoundIn?(tx: Tx, team: WakeTarget): Promise<void>;
};
/** A kind's deliberate, fixed refusal to show the person. Never put a spec or external diagnostic in it. */
export class WakeKindRefusal extends Error {}

const kinds = new Map<string, WakeKind>();
export function defineWakeKind(kind: string, registration: WakeKind): void {
	if (kinds.has(kind)) throw new Error(`Wake-up kind already defined: ${kind}`);
	kinds.set(kind, registration);
}
export const wakeKind = (kind: string): WakeKind | undefined => kinds.get(kind);

const FOUND_UNSUPPORTED = "pi² cannot yet tell a lead what a check found.";
/** The watcher feature's source check (15.9), run in the commit that would make a lead a watcher. */
export type FoundSourceCheck = (tx: Tx, teamId: string) => Promise<string | undefined>;
let foundSources: FoundSourceCheck | undefined;
/**
 * Wired once, by the watcher feature's start, only after both find fences and the outside-call reader are in place.
 * Until then no wake-up may tell a lead what it found, whatever its kind.
 */
export function wireFoundSources(check: FoundSourceCheck): void {
	if (foundSources !== undefined) throw new Error("Found wake-ups already wired");
	foundSources = check;
}
/** Why `tell: "found"` cannot be saved or allowed for this lead now, in this commit; undefined when it can. */
async function foundRefusalIn(tx: Tx, kind: WakeKind, teamId: string): Promise<string | undefined> {
	// A kind must carry outside text and stage its finds with their mark; a fired-only kind never gives a find.
	if (foundSources === undefined || kind.carriesOutsideText !== true || typeof kind.markFoundIn !== "function" || kind.firedOnly === true) return FOUND_UNSUPPORTED;
	return foundSources(tx, teamId);
}

export function shownOf({ title, words, kind, spec, every, tell }: Shown): string {
	return createHash("sha256").update(canonical({ title, words, kind, spec, every, tell })).digest("hex");
}

export function approvedFind(wake: WakeUp, receipt: FindReceipt): boolean {
	const { allowed } = wake;
	return wake.tell === "found" && allowed != null && receipt.key.startsWith(`wakeup:${wake.id}:`) &&
		wake.revision === receipt.revision && allowed.revision === receipt.revision && allowed.binding === receipt.binding && allowed.shown === shownOf(wake);
}

/** Settings can be edited while a lead is paused; launch and Allow keep their own standing checks. */
export async function wakeSiteIn(tx: Tx, { projectId, team }: WakeScope, settings = false): Promise<WakeTarget | undefined> {
	const { preview, entry } = await storedProjectTeamsIn(tx, projectId);
	const candidate = entry?.teams[team];
	if (!preview || candidate?.projectId !== projectId || candidate.conversation === null) return undefined;
	const standing = await wakeTargetIn(tx, candidate.conversation, settings);
	return standing.kind === "lead" && standing.target.team === team && standing.target.projectId === projectId ? standing.target : undefined;
}

function fieldsOf({ title, words, kind, spec, every, tell }: Shown): Shown {
	if (typeof title !== "string" || title.length < 1 || title.length > 200) throw new Error("A wake-up's title must be 1 to 200 characters.");
	if (typeof words !== "string" || words.length < 1 || words.length > 20_000) throw new Error("What a wake-up tells its lead must be 1 to 20,000 characters.");
	if (!Number.isInteger(every) || every < 1 || every > 10_080) throw new Error("every must be a whole number of minutes, 1 to 10,080.");
	if (tell !== "fired" && tell !== "found") throw new Error("tell must be fired or found");
	return { title, words, kind, spec: copy(spec), every, tell };
}

type SettingsSave = { revision?: number; binding?: string; invalid: string };

/** Save only the writable fields. The caller must withdraw returned superseded cards in this same commit. */
export async function saveWakeupIn(tx: Tx, draft: WakeDraft, by: WakeUp["createdBy"] = { kind: "person" }, settings?: SettingsSave): Promise<{ wakeup: WakeUp; withdrawn: string | null }> {
	const { id, projectId, team, on } = draft;
	if (team === projectId) throw new Error("Wake-ups are for leads: this project's orchestrator has none in this version.");
	const target = await wakeSiteIn(tx, { projectId, team }, settings !== undefined);
	if (target === undefined) throw new Error(`Unknown team: ${team}`);
	const fields = fieldsOf(draft);
	const kind = wakeKind(fields.kind);
	if (kind === undefined) throw new Error("pi² cannot make this kind of wake-up yet.");
	if (kind.firedOnly && fields.tell !== "fired") throw new WakeKindRefusal("A work-list wake-up must use tell: fired.");
	if (fields.tell === "found") {
		// Checked as a source only while on (15.9): an off wake-up gives the lead nothing, and turning it on saves again.
		const refused = await foundRefusalIn(tx, kind, team);
		if (refused === FOUND_UNSUPPORTED || (refused !== undefined && on)) throw new Error(refused);
	}
	const validate = async <T>(read: () => Promise<T>): Promise<T> => {
		try { return await read(); }
		catch (error) {
			if (settings === undefined || (settings.binding === undefined && error instanceof WakeKindRefusal)) throw error;
			throw new Error(settings.invalid);
		}
	};
	await validate(() => kind.check(tx, settings === undefined ? fields.spec : copy(fields.spec), target));
	const doc = await tx.doc(Wakeups);
	const old = id === undefined ? undefined : doc.items[id];
	const checkRevision = () => {
		if (id !== undefined && (old === undefined || old.team !== team || old.projectId !== projectId ||
			(settings !== undefined && doc.items[id]?.revision !== settings.revision))) throw new Error(`Unknown wake-up: ${id}`);
	};
	checkRevision();
	const shown = shownOf(fields);
	const sameShown = old !== undefined && shownOf(old) === shown;
	if (sameShown && old.on === on) return { wakeup: copy(old), withdrawn: null };
	const binding = !on && sameShown ? old.lastBinding : (await validate(() => kind.binding(tx, settings === undefined ? fields.spec : copy(fields.spec), target))).digest;
	checkRevision();
	if (settings?.binding !== undefined && settings.binding !== binding) throw new Error(settings.invalid);
	const at = Date.now();
	if (old === undefined && !(Number.isSafeInteger(doc.next) && doc.next > 0)) throw new Error("Wake-up ids are exhausted.");
	const revision = (old?.revision ?? 0) + 1;
	// A personal save allows a non-check; checks and proposal saves always need a card.
	const allowed = on && !kind.isCheck && by.kind === "person" ? { at, need: null, revision, shown, binding } : null;
	const wakeup: WakeUp = {
		...fields, projectId, team, id: old?.id ?? `u${doc.next++}`, on, allowed, asking: null, revision, lastBinding: binding,
		generation: (old?.generation ?? 0) + 1, nextRunAt: allowed === null ? null : at + fields.every * 60_000,
		lastRun: old?.lastRun ?? null, failures: 0, found: old === undefined ? [] : copy(old.found), pending: [],
		createdAt: old?.createdAt ?? at, createdBy: old?.createdBy === undefined ? copy(by) : copy(old.createdBy), updatedAt: at,
	};
	if (old !== undefined) await kind.resetIn?.(tx, wakeup.id);
	doc.items[wakeup.id] = wakeup;
	return { wakeup: copy(wakeup), withdrawn: old?.asking ?? null };
}

/** From the actual card written/claimed in this transaction, not from request arguments or a cached card. */
export type WakeCard = WakeScope & { id: string; wakeupId: string; lead: string; shown: string; binding: string; revision: number };

/** The kind's final, synchronous proof of the actual card and its bound display. */
export type WakeCardProof = (binding: BoundWake, target: WakeTarget) => boolean;

async function matchingCardIn(tx: Tx, id: string, need: WakeCard, revision: number, allowing: boolean, settings: boolean, prove?: WakeCardProof): Promise<(() => WakeUp | undefined) | undefined> {
	const target = await wakeSiteIn(tx, need, settings);
	if (target?.lead !== need.lead) return undefined;
	const doc = await tx.doc(Wakeups);
	const wakeup = doc.items[id];
	const matches = (wake: WakeUp) => wake.on && wake.allowed === null && wake.projectId === need.projectId && wake.team === need.team &&
		need.wakeupId === id && wake.revision === revision && need.revision === revision &&
		wake.asking === (allowing ? need.id : null) && shownOf(wake) === need.shown && wake.lastBinding === need.binding;
	if (wakeup === undefined || !matches(wakeup)) return undefined;
	const kind = wakeKind(wakeup.kind);
	if (kind === undefined) return undefined;
	// A card offered before a worker or a lead was put under this one is not a way around the source check.
	if (wakeup.tell === "found" && await foundRefusalIn(tx, kind, wakeup.team) !== undefined) return undefined;
	const bound = await kind.binding(tx, copy(wakeup.spec), target);
	if (bound.digest !== need.binding) return undefined;
	if (prove === undefined) return () => wakeup;
	const live = await wakeSiteIn(tx, need, settings);
	return () => live?.lead === target.lead && live.conversationId === target.conversationId &&
		doc.items[id] === wakeup && matches(wakeup) && bound.digest === need.binding && prove(bound, live) ? wakeup : undefined;
}

export async function askWakeupIn(tx: Tx, id: string, need: WakeCard, revision: number, settings = false, prove?: WakeCardProof): Promise<boolean> {
	const wakeup = (await matchingCardIn(tx, id, need, revision, false, settings, prove))?.();
	if (wakeup === undefined) return false;
	wakeup.asking = need.id;
	return true;
}

export async function allowWakeup(tx: Tx, id: string, need: WakeCard, revision: number, prove?: WakeCardProof): Promise<boolean> {
	const wakeup = (await matchingCardIn(tx, id, need, revision, true, false, prove))?.();
	if (wakeup === undefined) return false;
	const at = Date.now();
	wakeup.allowed = { at, need: need.id, revision, shown: need.shown, binding: need.binding };
	wakeup.asking = null;
	wakeup.nextRunAt = at + wakeup.every * 60_000;
	wakeup.updatedAt = at;
	return true;
}

/** Lifecycle writers use this in their own commit, under changeAndCancel when the runner is live. */
export async function disallowWakeups(tx: Tx, teamId: string, why: string, options?: { cancelOnly?: boolean }): Promise<void> {
	const { items } = await tx.doc(Wakeups);
	const rows = Object.values(items).filter((wake) => wake.team === teamId);
	if (options?.cancelOnly) {
		for (const wake of rows) wake.generation++;
		return;
	}
	const { needsIn, withdrawNeed } = await import("./needs.ts");
	const { registeredItems } = await needsIn(tx);
	const ids = new Set(rows.map((wake) => wake.id));
	const asking = new Set(rows.map((wake) => wake.asking));
	for (const need of Object.values(registeredItems ?? {})) {
		// Match the stored target too: an inert or orphaned wake card has no `asking` link.
		const card = (need.data as { card?: { teamId?: string; wakeupId?: string } } | undefined)?.card;
		if (asking.has(need.id) || (card?.teamId === teamId && typeof card.wakeupId === "string")) {
			await withdrawNeed(tx, need.id);
		}
	}
	if (ids.size === 0) return;
	const { arrived } = await tx.doc(Wakes);
	for (const [conversation, waiting] of Object.entries(arrived)) {
		const kept = waiting.filter((item) => !(item.kind === "wakeup" && item.ref !== undefined && ids.has(item.ref) && item.key.startsWith(`wakeup:${item.ref}:`)));
		if (kept.length === waiting.length) continue;
		if (kept.length) arrived[conversation] = kept;
		else delete arrived[conversation];
	}
	const at = Date.now();
	for (const wake of rows) {
		Object.assign(wake, { on: false, allowed: null, asking: null, nextRunAt: null, pending: [], offBecause: why,
			generation: wake.generation + 1, revision: wake.revision + 1, updatedAt: at });
		delete wake.heldDue;
	}
}

/** Delete just the inspected revision. Its card id goes back to the caller for withdrawal in this commit. */
export async function deleteWakeupIn(tx: Tx, scope: WakeScope, id: string, revision: number, readGate?: () => Promise<() => void>): Promise<{ asking: string | null } | undefined> {
	if (await wakeSiteIn(tx, scope, readGate !== undefined) === undefined) return undefined;
	const { items } = await tx.doc(Wakeups);
	const decide = readGate === undefined ? undefined : await readGate();
	decide?.();
	const wakeup = items[id];
	if (wakeup === undefined || wakeup.revision !== revision || wakeup.projectId !== scope.projectId || wakeup.team !== scope.team) return undefined;
	const { asking } = wakeup;
	delete items[id];
	return { asking };
}

export type WakeViews = Omit<NonNullable<Awaited<ReturnType<typeof wakeViewsIn>>>, "mac">;
type Delivery = { deviceStandingIn(tx: Tx, client: Client): Promise<string | undefined>; publish(views: WakeViews | undefined): void; invalidate?(): void };
let delivery: Delivery | undefined;
let committedViews: WakeViews | undefined;
/** The device door may be wired after feature startup, before it serves the first greeting. */
export function wireWakeupDelivery(next: Delivery): void {
	delivery = next;
	if (committedViews !== undefined) next.publish(committedViews);
}

/**
 * The exact `projects` objects of the device's teams reads (the committed device view, or a device's `teams.list`
 * answer, which keeps that object when it drops `event`). The map is replaced on a relevant document commit, a
 * preview change, a failed read or the end of the runtime or its commit observation. Each proof also binds the mask
 * under which the whole words were read, since it can change without a commit and a cut can no longer be masked whole.
 */
let freshDevice = new WeakMap<object, symbol>();
const pinDeviceRead = () => ({ reads: freshDevice, mask: maskingStateIdentity() });
const PROOF_KINDS = new Set(["pi2.needs", "pi2.library", "pi2.agents", "pi2.teams", "pi2.projects"]);

/**
 * Whether `projects` is that very object of a fresh device read, never a copy, a wrapper, the Mac's or the socket's,
 * a read made outside the runtime, or one older than the last change it could miss.
 */
export function freshDeviceTeams(projects: unknown): boolean {
	return typeof projects === "object" && projects !== null && freshDevice.get(projects) === maskingStateIdentity();
}

const answersIn = (view: Readonly<TeamsEvent>) => Object.values(view.projects).some(({ answered }) => Array.isArray(answered) && answered.length > 0);

/**
 * What the Mac's own answered history is now, as a digest only that reader can make, and when it next changes by itself
 * (the oldest answer ageing out): read in the refresh's commit, at its clock. An absent digest is no history. Nothing of
 * it is stored in the views, given to a device or put in an event: a changed digest only sends the shared `teams` event
 * once, so that the Mac's app reads `teams.list` again.
 */
export type MacHistoryRead = (tx: Tx, now: number) => Promise<{ digest?: string; next?: number }>;
let macHistory: MacHistoryRead | undefined;
/** Dormant until a reader is wired; one at a time. */
export function wireMacHistory(read: MacHistoryRead): () => void {
	if (macHistory !== undefined) throw new Error("The Mac's history reader is wired already: one piece owns it.");
	macHistory = read;
	return () => { if (macHistory === read) macHistory = undefined; };
}
/** A malformed answer fails the whole read, as any read of the views does; a deadline not strictly later is none. */
async function macHistoryIn(tx: Tx, now: number): Promise<{ digest?: string; next?: number }> {
	const read = macHistory;
	if (read === undefined) return {};
	const answer: unknown = await read(tx, now);
	if (answer === null || typeof answer !== "object") throw new Error("The Mac's history reader gave no answer.");
	const { digest, next } = answer as { digest?: unknown; next?: unknown };
	if (digest !== undefined && typeof digest !== "string") throw new Error("The Mac's history reader gave no digest.");
	return { ...(digest === undefined ? {} : { digest }),
		...(typeof next === "number" && Number.isFinite(next) && next > now ? { next } : {}) };
}

export async function wakeViewer(client?: Client): Promise<TeamsViewer> {
	if (client?.device !== undefined) return "device";
	return client !== undefined && (await mayAnswer(client)).allowed ? "mac" : "socket";
}

export function createWakeupRuntime(engine: Engine, clock = Date.now) {
	const commit = <T>(edit: (tx: Tx) => Promise<T>) => engine.harness().commit(edit, engine.context());
	const snapshot = () => engine.harness().snapshot(Wakeups, engine.context());
	const runner = createWakeRunner({ commit, snapshot: (token) => engine.harness().snapshot(token, engine.context()) }, engine.log, finishRunIn, clock);
	const settings = { changeAndCancel: runner.changeAndCancel, async putCardIn(tx: Tx, wake: Readonly<WakeUp>, site: WakeTarget) {
		const put = wakeKind(wake.kind)?.putCardIn;
		if (put === undefined) throw new Error("pi² cannot make this kind of wake-up yet.");
		return put(tx, wake, site);
	} };
	const manual = { ...runner, commit, holdLimitConfirmation, nextInputModelIn, overBudget: () => engine.overBudget() };
	let timer: ReturnType<typeof setTimeout> | undefined, stopped = false, ready = false, previewOff = false, observing = false;
	const invalidate = () => { freshDevice = new WeakMap(); };
	// Reads pin both identities before awaiting anything. Neither a later commit nor a mask change can be missed.
	const prove = (proof: ReturnType<typeof pinDeviceRead>, projects: object) => {
		if (proof.reads === freshDevice && proof.mask === maskingStateIdentity() && observing && !stopped)
			proof.reads.set(projects, proof.mask);
	};
	let views: WakeViews | undefined, kept: Readonly<WakeupsDoc> | undefined, seen = 0;
	let serialized: string | undefined, wakesLine: string | undefined, refreshQueued = false;
	// The Mac's history as last read (private, never published), and when it next ages out.
	let macDigest: string | undefined, historyNext: number | undefined;
	let announceTeams: ((force?: boolean) => void) | undefined;
	function publish(next: WakeViews | undefined, legacyWakes?: ReturnType<typeof wakesEventOf>, force = false) {
		committedViews = next;
		delivery?.publish(next);
		announceTeams?.(force);
		const event = next?.wakes ?? legacyWakes;
		if (event === undefined || (next === undefined && wakesLine === undefined)) return;
		const line = next === undefined ? undefined : JSON.stringify(event);
		if (line !== wakesLine) engine.broadcast(event);
		wakesLine = line;
	}
	const legacyWake = (message: unknown) => {
		if (views === undefined || message === null || typeof message !== "object" || !("event" in message) || message.event !== "wakes" || "leadCounts" in message) return;
		// A legacy refresh can arrive after the committed one. Read again, never just resend an old view.
		wakesLine = "legacy";
		serialized = undefined;
		requestRefresh();
	};
	const requestRefresh = () => {
		if (refreshQueued || stopped || previewOff) return;
		refreshQueued = true;
		queueMicrotask(() => { refreshQueued = false; void refresh(); });
	};
	const retry = new Map<string, number>();
	const dispatching = new Set<string>();
	const arm = () => {
		clearTimeout(timer);
		if (!ready || stopped || previewOff) return;
		// Reaching the history's deadline only reads again: tick dispatches nothing that is not due by itself.
		let at = Math.min(views?.next ?? Infinity, historyNext ?? Infinity);
		if (views !== undefined) for (const wake of Object.values(kept?.items ?? {})) {
			if (wake.on && wake.allowed && wake.nextRunAt !== null && !dispatching.has(wake.id) && wakeKind(wake.kind)) at = Math.min(at, Math.max(wake.nextRunAt, retry.get(wake.id) ?? 0));
		}
		if (Number.isFinite(at)) timer = setTimeout(() => void tick(), Math.min(2_000_000_000, Math.max(0, at - clock()))).unref();
	};
	async function refresh() {
		const version = ++seen, proof = pinDeviceRead();
		try {
			const hasStore = await snapshot() !== undefined;
			type Read = { preview: boolean; next?: WakeViews; doc?: Readonly<WakeupsDoc>; legacyWakes?: ReturnType<typeof wakesEventOf>; history?: { digest?: string; next?: number } };
			const read = await commit<Read>(async (tx) => {
				const preview = (await storedProjectTeamsIn(tx, "")).preview;
				const now = clock();
				const legacy = async (history?: Read["history"]) => ({ preview, history, legacyWakes: wakesLine === undefined ? undefined : wakesEventOf(await tx.doc(Wakes), now) });
				if (!preview) return legacy();
				const doc = hasStore ? copy(await tx.doc(Wakeups)) : undefined;
				const built = await wakeViewsIn(tx, now, hasStore, undefined, false);
				// Never from teams.list: only this read, with the preview and the views, at the same clock.
				const history = await macHistoryIn(tx, now);
				if (built === undefined) return legacy(history);
				const { mac: _, ...next } = built;
				return { preview, next, doc, history };
			});
			if (version !== seen || stopped) return;
			// Do not keep even the cut words of a projection that may have used an older mask. Read the sources again.
			if (proof.mask !== maskingStateIdentity()) { requestRefresh(); return; }
			previewOff = !read.preview;
			views = read.next;
			kept = read.doc;
			// Off, there is no history to follow; on again, a digest read is new to the Mac only if it differs from none.
			const digest = read.history?.digest;
			const force = read.preview && digest !== macDigest;
			macDigest = digest;
			historyNext = read.history?.next;
			// An unchanged timestamp for the next expiry is not wire data.
			const line = JSON.stringify(views === undefined ? null : { ...views, next: undefined });
			// Before publishing, so that what the delivery sends at once already holds.
			if (views !== undefined) prove(proof, views.device.projects);
			if (line !== serialized) {
				serialized = line;
				publish(views, read.legacyWakes, force);
			} else {
				if (views !== undefined && committedViews !== undefined && !freshDeviceTeams(committedViews.device.projects) && freshDeviceTeams(views.device.projects)) {
					// Equal rows read fresh can restore delivery without ever proving the old object again.
					committedViews = views;
					if (answersIn(views.device)) delivery?.publish(views);
				}
				// Only the Mac's history changed: the shared event, the same for everyone, sent once so the Mac reads again.
				if (force) announceTeams?.(true);
			}
			arm();
		} catch {
			if (version !== seen || stopped) return;
			invalidate();
			views = undefined;
			kept = undefined;
			serialized = undefined;
			committedViews = undefined;
			// The digest is kept: the next good read is compared with what was last known.
			historyNext = undefined;
			delivery?.invalidate?.();
			clearTimeout(timer);
			engine.log("Could not read the wake-up views.");
			if (ready && !previewOff) timer = setTimeout(() => void tick(), 60_000).unref();
		}
	}
	async function tick() {
		if (!ready || stopped || previewOff) return;
		const now = clock();
		if (views !== undefined) for (const wake of Object.values(kept?.items ?? {})) {
			if (!wake.on || !wake.allowed || !wakeKind(wake.kind) || wake.nextRunAt === null || wake.nextRunAt > now ||
				dispatching.has(wake.id) || (retry.get(wake.id) ?? 0) > now) continue;
			dispatching.add(wake.id);
			void runner.reserve({ projectId: wake.projectId, team: wake.team, id: wake.id, revision: wake.revision, due: wake.nextRunAt }).then(async (reservation) => {
				if (reservation.ok && !stopped) await runner.dispatch(reservation.ticket);
			}).catch(() => engine.log("Could not run a due wake-up.")).finally(() => {
				dispatching.delete(wake.id);
				retry.set(wake.id, clock() + 60_000);
				void refresh();
			});
		}
		await refresh();
	}
	function requester(client?: Client): WakeupRequester {
		return { provePerson: async () => client?.device !== undefined ? delivery !== undefined : await wakeViewer(client) === "mac",
			...(client?.device === undefined ? {} : { device: { seesIn: deviceSeesIn, standingIn: (tx: Tx) => delivery?.deviceStandingIn(tx, client) ?? "Open pi² with Face ID." } }) };
	}
	return {
		refresh, tick, views: () => views,
		async start() {
			announceTeams = wireTeamsPart("wakeups", (projectId) => views?.socket.projects[projectId]?.wakeups);
			broadcastWatchers.add(legacyWake);
			wireWakeupTeam((id, tx) => tx === undefined ? kept?.items[id]?.team : tx.doc(Wakeups).then((doc) => doc.items[id]?.team));
			const existing = new WeakSet<Tx>();
			wirePreviewWrite({
				commit<T>(edit: (tx: Tx) => Promise<T>) {
					let hasStore = false;
					return runner.changeAndCancel((tx) => {
						if (hasStore) existing.add(tx);
						return edit(tx);
					}, async () => {
						try { hasStore = await snapshot() !== undefined; }
						catch (error) { throw new PreviewInvalidationError(error); }
					});
				},
				in: async (tx) => { if (existing.has(tx)) await invalidateWakeRunsIn(tx, undefined, clock()); },
				changed(on) {
					invalidate();
					previewOff = !on;
					if (on) { requestRefresh(); return; }
					++seen;
					clearTimeout(timer);
					views = kept = undefined;
					serialized = undefined;
					macDigest = historyNext = undefined;
					publish(undefined);
					void refresh();
				},
			});
			wireScheduleLeadGate(scheduleLead);
			wireWakeupAnswers(runsLeadSchedule, unknownWakeWords);
			wireTeamsReadFor(async (connection) => {
				const proof = pinDeviceRead();
				const viewer = await wakeViewer(connection as Client | undefined);
				try {
					const hasStore = await snapshot() !== undefined;
					const view = (await commit((tx) => wakeViewsIn(tx, clock(), hasStore, undefined, viewer === "mac")))?.[viewer];
					if (viewer === "device" && view !== undefined) prove(proof, view.projects);
					return view;
				} catch (error) {
					// All recipient reads here build the device view too; a failure leaves no cached history proven.
					invalidate();
					if (error instanceof Error && error.message === PREVIEW_UNREADABLE) throw error;
					throw new Error("Could not read the wake-up views.");
				}
			});
			await runner.recover();
			engine.harness().observeCommits({ advance({ changes }) {
				// Synchronously, before anything else can send a device view this commit may have made stale.
				if (changes.some((one) => (one.type === "document" || one.type === "document.copy") && PROOF_KINDS.has(one.record.kind))) invalidate();
				if (changes.some((one) => one.type === "entry" ? one.value.kind === "pi2.wake" :
					(one.type === "document" || one.type === "document.copy") && ["pi2.wakeups", "pi2.wakes", "pi2.teams", "pi2.projects", "pi2.library", "pi2.agents", "pi2.needs"].includes(one.record.kind))) requestRefresh();
			}, end() {
				// No later commit would be seen: nothing read from now on proves itself.
				observing = false;
				invalidate();
			} });
			// A read begun before the observer was attached may have missed a commit.
			observing = true;
			invalidate();
			await refresh();
		},
		ready() { ready = true; return tick(); },
		async stop() {
			stopped = true;
			observing = false;
			invalidate();
			broadcastWatchers.delete(legacyWake);
			clearTimeout(timer);
			committedViews = views = undefined;
			macDigest = historyNext = undefined;
			delivery?.invalidate?.();
			await runner.stop();
		},
		handlers: {
			"wakeups.save": (params: Record<string, unknown>, client?: Client) => saveWakeup(settings, requester(client), params),
			"wakeups.turnOff": (params: Record<string, unknown>, client?: Client) => turnOffWakeup(settings, requester(client), params),
			"wakeups.delete": (params: Record<string, unknown>, client?: Client) => deleteWakeup(settings, requester(client), params),
			"wakeups.runNow": (params: Record<string, unknown>, client?: Client) => runWakeupNow(manual, requester(client), params),
		},
	};
}

export const wakeups: Feature = (host, engine) => {
	const runtime = createWakeupRuntime(engine);
	return { handlers: runtime.handlers as NonNullable<ReturnType<Feature>["handlers"]>, submitGate: leadSubmitGate,
		greeting: () => { const view = runtime.views(); return view === undefined ? [] : [view.wakes]; },
		submitGateAppliesIn: async (tx, id) => (await wakeTargetIn(tx, id, true)).kind !== "legacy",
		start: async () => { await runtime.start(); void host.ready.then(runtime.ready); }, stopping: runtime.stop };
};
