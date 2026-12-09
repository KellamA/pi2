// The inert wake-up store (15.3, 15.8). Only later parts wire requests, kinds, cards and runs.
import { createHash } from "node:crypto";
import { defineDoc, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { canonical, copy } from "./reach.ts";
import { storedProjectTeamsIn } from "./teams.ts";
import { type WakeTarget, wakeTargetIn } from "./wakeadmission.ts";
import type { BoundWake, FindResult, RunTicket } from "./wakeupruns.ts";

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
