// Teams, piece 16 (#1386; docs/projects.md 15.3, 15.7). The caller supplies live standing and comparisons.
import { createHash, randomUUID } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { TeamPlanChange, TeamPlanRow } from "./teamplans.ts";

export type TeamPlanRef = { plan: string; revision: number };
export type TeamPlanScope = {
	action: TeamPlanRow["action"];
	projectId: string;
	/** The authority target of the request (for make, the team above, not the new reserved team id). */
	target: string;
	requester: string;
	proposal?: { id: string; revision: number; digest: string };
};
export type TeamDraftKey = {
	scope: TeamPlanScope;
	input: JsonValue;
	/** Engine digest of the current facts on which the exact plan depends, before assigning reserved ids. */
	basis: string;
};
export type TeamItemEvidence = {
	target: string;
	slot: { field: TeamPlanChange["field"] } | { wakeId: string };
	bindingDigest: string;
	shownDigest: string;
};
type ItemKey = { key: string; evidence: TeamItemEvidence };
export type TeamItemClaim = ItemKey & { need: string };
type Item = TeamItemClaim & { answer?: { allow: false } | ({ allow: true } & TeamPlanRef & TeamItemClaim) };
type Adoption = Extract<TeamPlanChange, { field: "adoption" }>;
// An absent-only member (`held?: never` on non-schedules) is not a durable JSON key.
type JsonAdoption<T> = T extends { kind: "schedule" } ? T : Omit<T, "held">;
type AdoptionValue = JsonAdoption<NonNullable<Adoption["before"]>> | null;
type Comparison = Exclude<TeamPlanChange, Adoption> | (Omit<Adoption, "before" | "after"> & { before: AdoptionValue; after: AdoptionValue });
type DraftBody = {
	target: string;
	reserved: Record<string, string>;
	complete: boolean;
	changes: Comparison[];
};
type DraftHeader = TeamPlanRef & TeamDraftKey & DraftBody & { expiresAt: number };
export type StoredTeamDraft = DraftHeader & { items: Item[] };
type TeamPlanResult = Record<string, string | number | boolean>;
export type ConsumedTeamPlan = TeamPlanRef & Pick<DraftHeader, "scope" | "target"> & { consumedAt: number; result: TeamPlanResult };
type TeamPlansDoc = { next: number; drafts: Record<string, StoredTeamDraft>; consumed: Record<string, ConsumedTeamPlan> };
const TeamPlans = defineDoc<TeamPlansDoc>({
	kind: "pi2.teamPlans", scope: "session", version: 1,
	initial: () => ({ next: 1, drafts: {}, consumed: {} }), checkpointWhen: () => true,
});

export type TeamPlanCards = {
	put(tx: Tx, draft: DraftHeader, item: ItemKey): Promise<string>;
	withdraw(tx: Tx, need: string): Promise<void>;
};
const HOUR = 3_600_000;
const MAX_PENDING = 20;
const MAX_ITEMS = 200;
const MAX_DRAFT_BYTES = 256 * 1024;
const MAX_RESULT_BYTES = 4 * 1024;
const MAX_CONSUMED = 200;
const KEEP_CONSUMED = 30 * 24 * HOUR;
const TOO_LARGE = "This plan is too large. Make the change in smaller steps.";
// Budget for Needs you's largest safe-integer card id before making any card.
const CARD_ID_BUDGET = `n${Number.MAX_SAFE_INTEGER}`;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const allowReceipt = ({ plan, revision }: TeamPlanRef, { key, need, evidence }: TeamItemClaim) =>
	({ allow: true as const, plan, revision, key, need, evidence: copy(evidence) });

// Transactions supply draft proxies, not structured-cloneable objects.
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Validated JSON object order is immaterial; array order (including proposal check slots) is not. */
export function teamPlanDigest(value: JsonValue): string {
	return createHash("sha256").update(JSON.stringify(value, (_key, part: JsonValue) =>
		part !== null && typeof part === "object" && !Array.isArray(part)
			? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : part)).digest("hex");
}

async function discardIn(tx: Tx, doc: TeamPlansDoc, draft: StoredTeamDraft, withdraw: TeamPlanCards["withdraw"]): Promise<void> {
	for (const { need } of draft.items) await withdraw(tx, need);
	delete doc.drafts[draft.plan];
}

/** The caller's predicate covers invalidated scope/affected targets; expiry is always swept too. */
export async function invalidateTeamDraftsIn(tx: Tx, now: number, withdraw: TeamPlanCards["withdraw"],
	invalid?: (draft: StoredTeamDraft) => boolean): Promise<void> {
	const doc = await tx.doc(TeamPlans);
	for (const draft of Object.values(doc.drafts)) {
		if (draft.expiresAt <= now || invalid?.(copy(draft))) await discardIn(tx, doc, draft, withdraw);
	}
}

/** `build` only reserves ids and assembles evidence. Replacement is confined to the requester's own drafts. */
export async function prepareTeamDraftIn(tx: Tx, key: TeamDraftKey, now: number, cards: TeamPlanCards,
	build: (ref: TeamPlanRef) => DraftBody & { items: TeamItemEvidence[] }): Promise<StoredTeamDraft | undefined> {
	const candidate = copy(key);
	const doc = await tx.doc(TeamPlans);
	const pending = Object.values(doc.drafts).filter((draft) => draft.scope.projectId === candidate.scope.projectId && draft.expiresAt > now);
	const digest = teamPlanDigest(candidate);
	const same = pending.find(({ scope, input, basis }) => teamPlanDigest({ scope, input, basis }) === digest);
	const full = pending.length >= MAX_PENDING;
	const oldest = full ? pending.filter((draft) => draft.scope.requester === candidate.scope.requester)
		.sort((a, b) => a.revision - b.revision)[0] : undefined;
	if (same !== undefined || (full && oldest === undefined)) {
		await invalidateTeamDraftsIn(tx, now, cards.withdraw);
		return same === undefined ? undefined : copy(same);
	}
	if (!Number.isSafeInteger(doc.next) || doc.next < 1 || doc.next >= Number.MAX_SAFE_INTEGER) throw new Error("Team plan ids are exhausted.");
	const ref = { plan: `tp${doc.next}`, revision: doc.next };
	const built = build({ ...ref });
	if (built.items.length > MAX_ITEMS) throw new Error(TOO_LARGE);
	const { target, reserved, complete, changes, items } = copy(built);
	const header = { ...candidate, ...ref, expiresAt: now + HOUR, target, reserved, complete, changes };
	const staged = items.map((evidence) => ({ key: randomUUID(), evidence, need: CARD_ID_BUDGET }));
	// Include the space that exact receipts can occupy, even though none has been given yet.
	if (jsonBytes({ ...header, items: staged.map((item) => ({ ...item, answer: allowReceipt(ref, item) })) }) > MAX_DRAFT_BYTES) {
		throw new Error(TOO_LARGE);
	}
	await invalidateTeamDraftsIn(tx, now, cards.withdraw);
	if (oldest !== undefined) await discardIn(tx, doc, oldest, cards.withdraw);
	doc.next += 1;
	const saved: Item[] = [];
	const needs = new Set(Object.values(doc.drafts).flatMap((draft) => draft.items.map((item) => item.need)));
	for (const { key, evidence } of staged) {
		const need = await cards.put(tx, copy(header), copy({ key, evidence }));
		if (jsonBytes(need) > jsonBytes(CARD_ID_BUDGET)) throw new Error("Team plan card id exceeds its storage budget.");
		if (needs.has(need)) throw new Error("Team plan card id already in use.");
		needs.add(need);
		saved.push({ key, evidence, need });
	}
	const draft = { ...header, items: saved };
	doc.drafts[ref.plan] = draft;
	return copy(draft);
}

function liveDraft(doc: TeamPlansDoc, ref: TeamPlanRef, requester: string, now: number): StoredTeamDraft | undefined {
	const draft = Object.hasOwn(doc.drafts, ref.plan) ? doc.drafts[ref.plan] : undefined;
	return draft?.revision === ref.revision && draft.scope.requester === requester && draft.expiresAt > now ? draft : undefined;
}

/** A private transaction read, not a projection. Missing, expired, wrong revision and wrong requester are indistinguishable. */
export async function readTeamDraftIn(tx: Tx, ref: TeamPlanRef, requester: string, now: number): Promise<StoredTeamDraft | undefined> {
	const draft = liveDraft(await tx.doc(TeamPlans), ref, requester, now);
	return draft === undefined ? undefined : copy(draft);
}

function sameClaim(a: TeamItemClaim, b: TeamItemClaim): boolean {
	return a.key === b.key && a.need === b.need && teamPlanDigest(a.evidence) === teamPlanDigest(b.evidence);
}

/** Call at the end of the answer's claim, after checking complete visibility and deriving the live evidence. */
export async function recordTeamPlanReceiptIn(tx: Tx, ref: TeamPlanRef, requester: string, now: number, basis: string,
	claim: TeamItemClaim, allow: boolean): Promise<boolean> {
	const draft = liveDraft(await tx.doc(TeamPlans), ref, requester, now);
	if (draft === undefined || draft.basis !== basis) return false;
	const item = draft.items.find((item) => sameClaim(item, claim));
	if (item === undefined || item.answer !== undefined) return false;
	item.answer = allow ? allowReceipt(draft, item) : { allow: false };
	return true;
}

export function teamDraftReady(draft: StoredTeamDraft, basis: string): boolean {
	return draft.complete && draft.basis === basis && draft.items.every((item) => {
		const receipt = item.answer;
		return receipt?.allow === true && receipt.plan === draft.plan && receipt.revision === draft.revision && sameClaim(item, receipt);
	});
}

function pruneConsumed(doc: TeamPlansDoc, now: number, projectId?: string): void {
	const kept: ConsumedTeamPlan[] = [];
	for (const entry of Object.values(doc.consumed)) {
		if (entry.consumedAt + KEEP_CONSUMED <= now) delete doc.consumed[entry.plan];
		else if (entry.scope.projectId === projectId) kept.push(entry);
	}
	// For equal timestamps, stable sort keeps the order of consumption (not of draft creation).
	kept.sort((a, b) => a.consumedAt - b.consumedAt);
	for (const entry of kept.slice(0, Math.max(0, kept.length - MAX_CONSUMED))) delete doc.consumed[entry.plan];
}

/** Lifecycle pieces call this in the removal commit. Never rewind the shared serial. */
export async function dropProjectTeamPlansIn(tx: Tx, projectId: string, withdraw: TeamPlanCards["withdraw"]): Promise<void> {
	const doc = await tx.doc(TeamPlans);
	for (const draft of Object.values(doc.drafts)) if (draft.scope.projectId === projectId) await discardIn(tx, doc, draft, withdraw);
	for (const entry of Object.values(doc.consumed)) if (entry.scope.projectId === projectId) delete doc.consumed[entry.plan];
}

/** Record only the compact result, in the same commit as apply. A failed consume must abort those writes. */
export async function consumeTeamDraftIn(tx: Tx, ref: TeamPlanRef, requester: string, now: number, basis: string, result: TeamPlanResult): Promise<void> {
	const doc = await tx.doc(TeamPlans);
	const draft = liveDraft(doc, ref, requester, now);
	if (draft === undefined || !teamDraftReady(draft, basis)) throw new Error("This plan is no longer available.");
	if (result === null || typeof result !== "object" || Array.isArray(result) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(result)) || Reflect.ownKeys(result).some((key) => {
			const { value, enumerable } = Object.getOwnPropertyDescriptor(result, key)!;
			return typeof key !== "string" || !enumerable || (typeof value !== "string" && typeof value !== "boolean" && !Number.isFinite(value));
		}) || jsonBytes(result) > MAX_RESULT_BYTES) {
		throw new Error("Invalid team plan replay result.");
	}
	doc.consumed[draft.plan] = {
		plan: draft.plan, revision: draft.revision, scope: copy(draft.scope), target: draft.target, consumedAt: now, result: copy(result),
	};
	pruneConsumed(doc, now, draft.scope.projectId);
	delete doc.drafts[draft.plan];
}

/** No draft facts/receipts are restored. Check the request route and visibility of every result ref in this transaction. */
export async function replayTeamPlanIn(tx: Tx, ref: TeamPlanRef, requester: string, now: number,
	visible: (tx: Tx, recorded: ConsumedTeamPlan) => Promise<boolean>): Promise<ConsumedTeamPlan | undefined> {
	const doc = await tx.doc(TeamPlans);
	pruneConsumed(doc, now);
	const { consumed } = doc;
	const found = Object.hasOwn(consumed, ref.plan) ? consumed[ref.plan] : undefined;
	if (found?.revision !== ref.revision || found.scope.requester !== requester) return undefined;
	return await visible(tx, copy(found)) ? copy(found) : undefined;
}
