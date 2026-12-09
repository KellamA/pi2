// The wake-up store and its feature (15.3, 15.8). The feature stays unregistered until cutover.
import { createHash } from "node:crypto";
import { defineDoc, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { canonical, copy } from "./reach.ts";
import type { Client } from "./clients.ts";
import type { Engine, Feature } from "./features.ts";
import { nextInputModelIn } from "./followmodel.ts";
import { mayAnswer } from "./mayanswer.ts";
import { holdLimitConfirmation } from "./projectlimits.ts";
import { wireScheduleLeadGate } from "./schedules.ts";
import { deviceSeesIn, PreviewInvalidationError, scheduleLead, storedProjectTeamsIn, wirePreviewWrite, wireTeamsReadFor, wireWakeupTeam, type TeamsViewer } from "./teams.ts";
import { leadSubmitGate, type WakeTarget, wakeTargetIn } from "./wakeadmission.ts";
import { deleteWakeup, runWakeupNow, saveWakeup, turnOffWakeup, type WakeupRequester } from "./wakeuprequests.ts";
import { wakeViewsIn } from "./wakeuprows.ts";
import { type BoundWake, createWakeRunner, type FindResult, finishRunIn, invalidateWakeRunsIn, type RunTicket } from "./wakeupruns.ts";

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
	pending: { at: number; text: string }[];
	createdAt: number;
	updatedAt: number;
	createdBy: { kind: "person" } | { kind: "proposal"; need: string };
};
export type WakeupsDoc = { items: Record<string, WakeUp>; next: number };
export const Wakeups = defineDoc<WakeupsDoc>({
	kind: "pi2.wakeups", scope: "session", version: 1, initial: () => ({ items: {}, next: 1 }), checkpointWhen: () => true,
});

type WakeKind = {
	isCheck: boolean;
	carriesOutsideText: boolean;
	forDevice?(spec: WakeUp["spec"]): unknown;
	putCardIn?(tx: Tx, wake: Readonly<WakeUp>, target: WakeTarget): Promise<WakeCard>;
	check(tx: Tx, spec: WakeUp["spec"], team: WakeTarget): Promise<void>;
	binding(tx: Tx, spec: WakeUp["spec"], team: WakeTarget): Promise<BoundWake>;
	/** Recheck external identity against bound.handle immediately before spawning or calling; do not substitute a handle. */
	run(ticket: RunTicket, bound: BoundWake, signal: AbortSignal): Promise<FindResult>;
};
/** A kind's deliberate, fixed refusal to show the person. Never put a spec or external diagnostic in it. */
export class WakeKindRefusal extends Error {}

const kinds = new Map<string, WakeKind>();
export function defineWakeKind(kind: string, registration: WakeKind): void {
	if (kinds.has(kind)) throw new Error(`Wake-up kind already defined: ${kind}`);
	kinds.set(kind, registration);
}
export const wakeKind = (kind: string): WakeKind | undefined => kinds.get(kind);

export function shownOf({ title, words, kind, spec, every, tell }: Shown): string {
	return createHash("sha256").update(canonical({ title, words, kind, spec, every, tell })).digest("hex");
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
	if (fields.tell === "found") throw new Error("pi² cannot yet tell a lead what a check found.");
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
	doc.items[wakeup.id] = wakeup;
	return { wakeup: copy(wakeup), withdrawn: old?.asking ?? null };
}

/** From the actual card written/claimed in this transaction, not from request arguments or a cached card. */
export type WakeCard = WakeScope & { id: string; wakeupId: string; lead: string; shown: string; binding: string; revision: number };

async function matchingCardIn(tx: Tx, id: string, need: WakeCard, revision: number, allowing: boolean, settings = false): Promise<WakeUp | undefined> {
	const target = await wakeSiteIn(tx, need, settings);
	if (target?.lead !== need.lead) return undefined;
	const wakeup = (await tx.doc(Wakeups)).items[id];
	if (wakeup === undefined || !wakeup.on || wakeup.allowed !== null || wakeup.projectId !== need.projectId || wakeup.team !== need.team ||
		need.wakeupId !== id || wakeup.revision !== revision || need.revision !== revision ||
		wakeup.asking !== (allowing ? need.id : null) || shownOf(wakeup) !== need.shown || wakeup.lastBinding !== need.binding) return undefined;
	const kind = wakeKind(wakeup.kind);
	if (kind === undefined || (await kind.binding(tx, copy(wakeup.spec), target)).digest !== need.binding) return undefined;
	return wakeup;
}

export async function askWakeupIn(tx: Tx, id: string, need: WakeCard, revision: number, settings = false): Promise<boolean> {
	const wakeup = await matchingCardIn(tx, id, need, revision, false, settings);
	if (wakeup === undefined) return false;
	wakeup.asking = need.id;
	return true;
}

export async function allowWakeup(tx: Tx, id: string, need: WakeCard, revision: number): Promise<boolean> {
	const wakeup = await matchingCardIn(tx, id, need, revision, true);
	if (wakeup === undefined) return false;
	const at = Date.now();
	wakeup.allowed = { at, need: need.id, revision, shown: need.shown, binding: need.binding };
	wakeup.asking = null;
	wakeup.nextRunAt = at + wakeup.every * 60_000;
	wakeup.updatedAt = at;
	return true;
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

export type WakeViews = NonNullable<Awaited<ReturnType<typeof wakeViewsIn>>>;
type Delivery = { deviceStandingIn(tx: Tx, client: Client): Promise<string | undefined>; publish(views: WakeViews | undefined): void };
let delivery: Delivery | undefined;
/** The protected send path will supply the live session proof and recipient-specific publisher (k2). */
export function wireWakeupDelivery(next: Delivery): void { delivery = next; }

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
	let timer: ReturnType<typeof setTimeout> | undefined, stopped = false, ready = false, previewOff = false;
	let views: WakeViews | undefined, kept: Readonly<WakeupsDoc> | undefined, seen = 0;
	let serialized: string | undefined, refreshQueued = false;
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
		let at = views?.next ?? Infinity;
		if (views !== undefined) for (const wake of Object.values(kept?.items ?? {})) {
			if (wake.on && wake.allowed && wake.nextRunAt !== null && !dispatching.has(wake.id) && wakeKind(wake.kind)) at = Math.min(at, Math.max(wake.nextRunAt, retry.get(wake.id) ?? 0));
		}
		if (Number.isFinite(at)) timer = setTimeout(() => void tick(), Math.min(2_000_000_000, Math.max(0, at - clock()))).unref();
	};
	async function refresh() {
		const version = ++seen;
		try {
			const hasStore = await snapshot() !== undefined;
			const read = await commit(async (tx) => {
				const preview = (await storedProjectTeamsIn(tx, "")).preview;
				if (!preview) return { preview };
				const doc = hasStore ? copy(await tx.doc(Wakeups)) : undefined;
				const next = await wakeViewsIn(tx, clock(), hasStore);
				return { preview, next, doc: next ? doc : undefined };
			});
			if (version !== seen || stopped) return;
			previewOff = !read.preview;
			views = read.next;
			kept = read.doc;
			// An unchanged timestamp for the next expiry is not wire data.
			const line = JSON.stringify(views === undefined ? null : { ...views, next: undefined });
			if (line !== serialized) { serialized = line; delivery?.publish(views); }
			arm();
		} catch {
			if (version !== seen || stopped) return;
			views = undefined;
			kept = undefined;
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
					previewOff = !on;
					if (on) { requestRefresh(); return; }
					++seen;
					clearTimeout(timer);
					views = kept = undefined;
					serialized = undefined;
					delivery?.publish(undefined);
				},
			});
			wireScheduleLeadGate(scheduleLead);
			wireTeamsReadFor(async (connection) => {
				const viewer = await wakeViewer(connection as Client | undefined);
				const hasStore = await snapshot() !== undefined;
				return (await commit((tx) => wakeViewsIn(tx, clock(), hasStore)))?.[viewer];
			});
			await runner.recover();
			engine.harness().observeCommits({ advance({ changes }) {
				if (changes.some((one) => one.type === "entry" ? one.value.kind === "pi2.wake" :
					(one.type === "document" || one.type === "document.copy") && ["pi2.wakeups", "pi2.wakes", "pi2.teams", "pi2.projects", "pi2.library", "pi2.agents"].includes(one.record.kind))) requestRefresh();
			}, end() {} });
			await refresh();
		},
		ready() { ready = true; return tick(); },
		async stop() { stopped = true; clearTimeout(timer); await runner.stop(); },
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
		submitGateAppliesIn: async (tx, id) => (await wakeTargetIn(tx, id, true)).kind !== "legacy",
		start: async () => { await runtime.start(); void host.ready.then(runtime.ready); }, stopping: runtime.stop };
};
