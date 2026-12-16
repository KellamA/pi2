// Saved and proposed work-list wake cards (15.8). Construction is separate from attachment and approval.
import type { JsonObject, SessionDocToken, Tx } from "@earendil-works/pi-durable";
import { allowEvidenceDoc, defineNeedKind, GONE, type HumanNeedRevision, needsIn, onAnswer, putNeed, type AnswerHandler, type NeedAnswer, type NeedKindDefinition } from "./needs.ts";
import { canonical, copy, deviceActedForIn } from "./reach.ts";
import { Agents } from "./state.ts";
import { STANDING_UNREADABLE, storedTeamIn } from "./teams.ts";
import { checkTeamCallerIn, type TeamCaller, type TeamProposalRules } from "./teamtool.ts";
import { wakeTargetIn, type WakeTarget } from "./wakeadmission.ts";
import { allowWakeup, cardAttributionOf, savedAuthorOf, shownOf, wakeKind, WakeKindRefusal, wakeSiteIn, Wakeups, type WakeCard, type WakeUp } from "./wakeups.ts";
import { parseWorkWakeSpec, type WorkWakeSpec } from "./workeventdelta.ts";

type WorkWakeCard = {
	revision: number; teamId: string; lead: string; wakeupId: string; wakeupTitle: string;
	words: string; every: number; tell: "fired"; spec: WorkWakeSpec;
};
type Proposer = NonNullable<Extract<WakeUp["createdBy"], { kind: "proposal" }>["proposer"]>;
type WorkWakeDraft = Pick<WakeUp, "projectId" | "team" | "title" | "words" | "every"> & {
	kind: "work"; spec: WorkWakeSpec; tell: "fired"; on: false;
};
type WorkWakeCardData = {
	card: WorkWakeCard; shown: string; binding: string; target: number; proposer?: Proposer;
	/** Keep the draft linked to its call and reserved id independently of the displayed fields. */
	draft?: { wake: WorkWakeDraft; from: TeamCaller; callId: string; wakeupId: string };
	/** Pause can cancel the generation without changing the revision. An off draft has no claimable generation. */
	generation: number | null;
};
declare module "./needs.ts" {
	interface NeedKindTypes {
		workWake: { data: WorkWakeCardData; answer: { revision: number; allow: boolean }; item: WorkWakeCard };
	}
}

const workWakeCardKind: NeedKindDefinition<"workWake"> = {
	named: "a work-list wake-up",
	check: (a): a is Extract<NeedAnswer, { kind: "workWake" }> => a.kind === "workWake" &&
		typeof a.allow === "boolean" && typeof a.revision === "number" && Number.isSafeInteger(a.revision) &&
		a.revision >= 0 && Object.keys(a).length === 3,
	item: ({ proposer, card: { revision, teamId, lead, wakeupId, wakeupTitle, words, every, tell, spec: { list, events } } }) => ({
		revision, teamId, lead, wakeupId, wakeupTitle, words, every, tell, spec: { list, events },
		...cardAttributionOf(proposer, changed),
	}),
};

const changed = () => new WakeKindRefusal("This work-list wake-up no longer fits its team or list: save it again.");

const proposalRevision = 1;
const plainRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

function display(wake: Readonly<Pick<WakeUp, "id" | "team" | "revision" | "title" | "words" | "every">>, lead: string, spec: WorkWakeSpec): WorkWakeCard {
	return { revision: wake.revision, teamId: wake.team, lead, wakeupId: wake.id, wakeupTitle: wake.title,
		words: wake.words, every: wake.every, tell: "fired", spec };
}

/** Only fixtures install this handler. Both branches refuse device answers. */
export function registerWorkWakeCardsForFixture(): void {
	defineNeedKind("workWake", workWakeCardKind);
	onAnswer("workWake", async (tx, need, answer) => {
		const { card, shown, binding, target, proposer, generation, draft } = need.data;
		if (deviceActedForIn(tx) !== undefined || need.conversationId !== target || answer.revision !== card.revision) throw new Error(GONE);
		if (draft !== undefined) return decideProposalIn(tx, need, answer);
		if (need.callId !== null || !Number.isSafeInteger(generation)) throw new Error(GONE);
		const id = card.wakeupId;
		const receipt: WakeCard = { id: need.id, projectId: need.projectId, team: card.teamId,
			wakeupId: id, lead: card.lead, revision: card.revision, shown, binding };
		const { items } = await tx.doc(Wakeups);
		const needs = await needsIn(tx);
		const stillWaiting = (wake: WakeUp | undefined): wake is WakeUp => wake?.kind === "work" && wake.id === id &&
			wake.tell === "fired" && wake.on === true && wake.allowed === null && wake.asking === need.id &&
			wake.revision === card.revision && wake.generation === generation && wake.projectId === need.projectId &&
			wake.team === card.teamId && wake.lastBinding === binding && shownOf(wake) === shown &&
			needs.registeredItems?.[need.id] === undefined;
		const wake = Object.hasOwn(items, id) ? items[id] : undefined;
		if (!stillWaiting(wake)) throw new Error(GONE);
		if (!answer.allow) {
			// Deny is narrowing. Like command checks, it need not resolve a list whose reach may have been lost.
			Object.assign(wake, { on: false, asking: null, nextRunAt: null, updatedAt: Date.now(),
				revision: wake.revision + 1, generation: wake.generation + 1 });
			return;
		}
		const allowed = await allowWakeup(tx, id, receipt, answer.revision, (_bound, live) => {
			const row = items[id];
			const author = savedAuthorOf(row?.createdBy);
			return live.conversationId === target && stillWaiting(row) &&
				canonical(display(row, live.lead, parseWorkWakeSpec(copy(row.spec)))) === canonical(card) &&
				author !== undefined && Object.hasOwn(need.data, "proposer") === (author !== null) && canonical(author) === canonical(proposer);
		}).catch((error: unknown) => {
			if (error instanceof WakeKindRefusal || (error instanceof Error && error.message === STANDING_UNREADABLE)) return false;
			throw error;
		});
		if (!allowed) throw changed(); // The claim's removal of the card rolls back with a refused Allow.
	});
}

// ---- A saved work-list wake-up's revision for the person's list (#1383; 15.4, Projection; 15.8, Check cards)
//
// Dormant, as checks.ts's `commandCheckRevision` is: nothing passes it to `humanNeedItems`, no route sends that list, and
// the kind is registered by fixtures alone. The very frozen `Wakeups` token is opted in to owners' readings here, as this
// module loads. Nothing imports this module, so it is in no cycle: needs.ts and wakeups.ts, which import each other, have
// both run before this line does. checks.ts opts the same token in; whichever loads second changes nothing, even once
// readings have begun. Loaded first after a reading has begun, it would throw: at cutover it is imported before any.
allowEvidenceDoc(Wakeups as unknown as SessionDocToken<JsonObject>);

/**
 * The exact current revision of a waiting card of a saved work-list wake-up, read from the committed wake-up store alone,
 * never from the card: the one stored wake-up asking this card, still as the answer path takes it. The card is a saved
 * one's (no call, no draft, its conversation its target, a generation); the row is a work wake-up telling that it fired,
 * on, not allowed, of the card's project, team, wake-up id and generation, with the binding and shown digest the card was
 * put for, the display and proposer Allow compares, at the card's revision, a positive safe integer. Its author is the
 * row's exactly as written (`savedAuthorOf`), on the card too: the proposer for a proposal's, and none for the person's.
 * A store that is not as written, a second row asking the card, or anything that differs, is none. The lead, its
 * standing and the list's reach are the answer's to check live: nothing here reads a list, a secret, a file or the teams.
 */
const workWakeRevisionIn: HumanNeedRevision["revisionIn"] = async (read, need) => {
	const data: unknown = need.kind === "workWake" ? need.data : undefined;
	if (!plainRecord(data) || Object.hasOwn(data, "draft") || !plainRecord(data.card) || need.callId !== null) return;
	const { card, shown, binding, target, generation, proposer } = data as Readonly<Record<string, unknown>> & { card: Readonly<Record<string, unknown>> };
	const { teamId, wakeupId, revision, lead } = card;
	if (typeof need.id !== "string" || typeof need.projectId !== "string" || typeof teamId !== "string" || typeof wakeupId !== "string" ||
		typeof lead !== "string" || typeof shown !== "string" || typeof binding !== "string" || !binding ||
		!Number.isSafeInteger(generation) || !Number.isSafeInteger(target) || target !== need.conversationId) return;
	const store: unknown = await read.doc(Wakeups as unknown as SessionDocToken<JsonObject>);
	if (!plainRecord(store) || !plainRecord(store.items) || !Number.isSafeInteger(store.next) || (store.next as number) < 1) return;
	const items = Object.entries(store.items);
	if (!items.every(([, wake]) => plainRecord(wake))) return;
	const asking = items.filter(([, wake]) => (wake as Readonly<Record<string, unknown>>).asking === need.id);
	if (asking.length !== 1) return;
	const [key, wake] = asking[0]! as [string, Readonly<Record<string, unknown>>];
	const stored = wake.revision;
	if (key !== wakeupId || wake.id !== key || wake.kind !== "work" || wake.tell !== "fired" || wake.on !== true || wake.allowed !== null ||
		wake.projectId !== need.projectId || wake.team !== teamId || wake.generation !== generation || wake.lastBinding !== binding ||
		!Number.isSafeInteger(stored) || (stored as number) < 1 || stored !== revision) return;
	const { title, words, spec, every, createdBy } = wake;
	if (typeof title !== "string" || typeof words !== "string" || !plainRecord(spec) || !Number.isSafeInteger(every)) return;
	const row = { id: key, team: teamId, revision: stored as number, title, words, every: every as number };
	if (shownOf({ ...row, kind: "work", spec: spec as JsonObject, tell: "fired" }) !== shown) return;
	let parsed: WorkWakeSpec;
	try { parsed = parseWorkWakeSpec(copy(spec)); } catch { return; }
	const author = savedAuthorOf(createdBy);
	if (author === undefined || Object.hasOwn(data, "proposer") !== (author !== null) ||
		canonical(display(row, lead, parsed)) !== canonical(card) || canonical(author) !== canonical(proposer)) return;
	return stored as number;
};

/** Dormant (#1383): for the person's list at cutover, beside the card's registration; nothing reads with it yet. */
export const workWakeRevision: HumanNeedRevision = Object.freeze({ kind: "workWake", revisionIn: workWakeRevisionIn });

/** Stores only the card, for a row already saved in this transaction's view. Never sets asking or allowed. */
export async function putWorkWakeCardIn(tx: Tx, wake: Readonly<WakeUp>, target: WakeTarget): Promise<WakeCard> {
	const { id: wakeupId, projectId, team, revision, on, generation, lastBinding: binding } = wake;
	const { lead, conversationId } = target;
	if (wake.kind !== "work" || wake.tell !== "fired" || wake.allowed !== null || wake.asking !== null ||
		!binding || !Number.isSafeInteger(revision) || revision < 0 || target.projectId !== projectId || target.team !== team) throw changed();
	const shown = shownOf(wake), creator = canonical(wake.createdBy);
	const { items } = await tx.doc(Wakeups);
	const saved = () => {
		const row = Object.hasOwn(items, wakeupId) ? items[wakeupId] : undefined;
		if (row?.kind !== "work" || row.tell !== "fired" || row.projectId !== projectId || row.team !== team ||
			row.revision !== revision || row.on !== on || row.generation !== generation || row.allowed !== null || row.asking !== null ||
			row.lastBinding !== binding || shownOf(row) !== shown || canonical(row.createdBy) !== creator) throw changed();
		return row;
	};
	const site = async () => {
		const live = await wakeSiteIn(tx, { projectId, team }, true);
		if (live?.lead !== lead || live.conversationId !== conversationId) throw changed();
		return live;
	};
	const kind = wakeKind("work");
	if (kind === undefined || !kind.firedOnly || kind.isCheck) throw changed();
	const row = saved();
	const author = savedAuthorOf(row.createdBy);
	if (author === undefined) throw changed(); // Never attribute agent words to the lead: an author not as written is none.
	const proposer = author === null ? undefined : copy(author);
	let spec: WorkWakeSpec;
	try {
		// Bind the exact saved spec through the work kind; a list id alone says nothing about live reach or ownership.
		spec = parseWorkWakeSpec(copy(row.spec));
		if ((await kind.binding(tx, copy(spec), await site())).digest !== binding) throw changed();
	} catch { throw changed(); }
	await site();
	const card = display(saved(), lead, spec);
	const need = await putNeed(tx, { kind: "workWake", projectId, conversationId, callId: null,
		data: { card, shown, binding, target: conversationId, generation: on ? generation : null,
			...(proposer === undefined ? {} : { proposer }) } });
	return { id: need.id, projectId, team, wakeupId, lead, revision, shown, binding };
}

async function proposalSiteIn(tx: Tx, from: Readonly<TeamCaller>, conversationId: number, team: string) {
	const caller = await checkTeamCallerIn(tx, conversationId, "propose");
	if (canonical(caller) !== canonical(from) || team === caller.projectId) throw changed();
	const row = await storedTeamIn(tx, team);
	if (row?.projectId !== caller.projectId || (team !== caller.team && row.above !== caller.team)) throw changed();
	const { projectId } = caller;
	const origin = await wakeTargetIn(tx, conversationId);
	const target = await wakeSiteIn(tx, { projectId, team });
	const agent = (await tx.doc(Agents)).agents[caller.agentId];
	if (origin.kind !== "lead" || origin.target.projectId !== projectId || origin.target.team !== caller.team ||
		origin.target.conversationId !== conversationId || origin.target.lead !== caller.agentId || target === undefined ||
		typeof agent?.name !== "string") throw changed();
	const proposer: Proposer = { team: caller.team, agentId: caller.agentId, agentName: agent.name, conversationId };
	return { target, proposer };
}

function draftOf(projectId: string, team: string, { title, words, every, spec }: Record<string, unknown>): WorkWakeDraft {
	if (typeof title !== "string" || title.length < 1 || title.length > 200 ||
		typeof words !== "string" || words.length < 1 || words.length > 20_000 ||
		typeof every !== "number" || !Number.isInteger(every) || every < 1 || every > 10_080) throw changed();
	try { return { projectId, team, kind: "work", title, words, every, tell: "fired", spec: parseWorkWakeSpec(spec), on: false }; }
	catch { throw changed(); }
}

const decideProposalIn: AnswerHandler<"workWake"> = async (tx, need, answer) => {
	const { card, shown, binding, target, proposer, generation, draft } = need.data;
	if (!draft || !need.callId || need.callId !== draft.callId || card.wakeupId !== draft.wakeupId ||
		typeof draft.wakeupId !== "string" || !/^u[1-9]\d*$/u.test(draft.wakeupId) ||
		card.revision !== proposalRevision || generation !== null) throw new Error(GONE);
	if (!answer.allow) return; // claim has taken just this card. Deny needs no live scope and writes no wake.

	const id = draft.wakeupId;
	const wake = draftOf(need.projectId, card.teamId, draft.wake);
	const displayOf = (lead: string) => display({ ...wake, id, revision: proposalRevision }, lead, wake.spec);
	if (!proposer || !binding || canonical(wake) !== canonical(draft.wake) || shownOf(wake) !== shown ||
		canonical(displayOf(card.lead)) !== canonical(card)) throw changed();
	const kind = wakeKind("work");
	if (!kind?.firedOnly || kind.isCheck || kind.carriesOutsideText) throw changed();
	const site = async () => {
		const live = await proposalSiteIn(tx, draft.from, proposer.conversationId, wake.team).catch(() => { throw changed(); });
		if (live.target.projectId !== need.projectId || live.target.team !== wake.team || live.target.conversationId !== target ||
			live.target.lead !== card.lead || canonical(live.proposer) !== canonical(proposer)) throw changed();
		return live.target;
	};
	const wakes = await tx.doc(Wakeups), needs = await needsIn(tx);
	const live = await site();
	const bound = await kind.binding(tx, copy(wake.spec), live).catch(() => { throw changed(); });
	await site(); // Binding can await; recheck the caller, direct scope, target and attribution afterwards.
	const serial = Number(id.slice(1));
	if (bound.digest !== binding) throw changed();
	if (!Number.isSafeInteger(serial) || !Number.isSafeInteger(wakes.next) || serial >= wakes.next ||
		Object.hasOwn(wakes.items, id) || needs.registeredItems?.[need.id] !== undefined ||
		Object.values(needs.registeredItems ?? {}).some((item) => item.kind === "workWake" && item.data.card.wakeupId === id)) throw new Error(GONE);

	// Unlike a saved wake, there is no asking row to pass to allowWakeup. Only publish the approved row,
	// after all reads, in the same commit that took the exact draft. A refusal rolls back the claim.
	const at = Date.now();
	wakes.items[id] = { ...wake, id, on: true, revision: proposalRevision, generation: 1, lastBinding: binding,
		asking: null, allowed: { at, need: need.id, revision: proposalRevision, shown, binding },
		nextRunAt: at + wake.every * 60_000, lastRun: null, failures: 0, found: [], pending: [],
		createdAt: at, updatedAt: at, createdBy: { kind: "proposal", need: need.id, proposer } };
};

/** Fixture-only proposal rules; nothing installs them. Reserve an id without ever saving a wake-up row. */
export const workWakeProposalRules: TeamProposalRules = {
	async run(from, args, { api, context, conversationId, callId }) {
		const proposal = args.proposal as Record<string, unknown> | undefined;
		const raw = proposal?.wakeup as Record<string, unknown> | undefined;
		const team = proposal?.teamId;
		if (args.action !== "propose" || proposal?.kind !== "wakeup" || typeof team !== "string" || Object.keys(proposal).length !== 3 ||
			!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 7 ||
			Object.keys(raw).some((key) => !["title", "words", "kind", "spec", "every", "tell", "on"].includes(key)) ||
			raw.kind !== "work" || raw.tell !== "fired" || typeof raw.on !== "boolean" || typeof callId !== "string" || !callId) throw changed();
		// The draft never goes through saveWakeupIn: even an off save would create a row settings could edit.
		const wake = draftOf(from.projectId, team, raw);
		const id = await api.commit(async (tx) => {
			const kind = wakeKind("work");
			if (kind === undefined || !kind.firedOnly || kind.isCheck) throw changed();
			const siteIn = () => proposalSiteIn(tx, from, conversationId, team).catch(() => { throw changed(); });
			const first = await siteIn();
			const { digest: binding } = await kind.binding(tx, copy(wake.spec), first.target);
			const wakes = await tx.doc(Wakeups);
			const needs = await needsIn(tx);
			const live = await siteIn();
			if (!binding || canonical(live) !== canonical(first)) throw changed();
			const { target, proposer } = live;
			const shown = shownOf(wake);
			const dataOf = (id: string): WorkWakeCardData => ({
				card: display({ ...wake, id, revision: proposalRevision }, target.lead, wake.spec), shown, binding, target: target.conversationId,
				proposer, generation: null, draft: { wake, from: { ...from }, callId, wakeupId: id },
			});
			// putNeed deduplicates only pending cards. A replay after a decision can create a new inert card,
			// but cannot reuse that decision. Durable deduplication of decided calls is a cutover contract.
			const earlier = Object.values(needs.registeredItems ?? {}).find((need) => need.callId === callId);
			if (earlier !== undefined) {
				if (earlier.kind !== "workWake" || earlier.projectId !== wake.projectId || earlier.conversationId !== target.conversationId ||
					Object.hasOwn(wakes.items, earlier.data.card.wakeupId) || canonical(earlier.data) !== canonical(dataOf(earlier.data.card.wakeupId))) throw changed();
				return earlier.id;
			}
			const { next } = wakes;
			const wakeupId = `u${next}`;
			if (!Number.isSafeInteger(next) || next < 1 || next >= Number.MAX_SAFE_INTEGER || Object.hasOwn(wakes.items, wakeupId) ||
				Object.values(needs.registeredItems ?? {}).some((need) => need.kind === "workWake" && need.data.card.wakeupId === wakeupId)) throw changed();
			wakes.next++;
			const need = await putNeed(tx, { kind: "workWake", projectId: wake.projectId, conversationId: target.conversationId, callId,
				data: dataOf(wakeupId) });
			return need.id;
		}, context);
		return { text: `Proposed wake-up: see card ${id}.` };
	},
};
