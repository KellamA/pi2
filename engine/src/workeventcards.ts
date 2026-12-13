// A saved work-list wake's card (15.8). Construction is separate from attachment and approval.
import type { Tx } from "@earendil-works/pi-durable";
import { defineNeedKind, GONE, needsIn, onAnswer, putNeed, type NeedAnswer, type NeedKindDefinition } from "./needs.ts";
import { canonical, copy, deviceActedForIn } from "./reach.ts";
import { STANDING_UNREADABLE } from "./teams.ts";
import type { WakeTarget } from "./wakeadmission.ts";
import { allowWakeup, shownOf, wakeKind, WakeKindRefusal, wakeSiteIn, Wakeups, type WakeCard, type WakeUp } from "./wakeups.ts";
import { parseWorkWakeSpec, type WorkWakeSpec } from "./workeventdelta.ts";

type WorkWakeCard = {
	revision: number; teamId: string; lead: string; wakeupId: string; wakeupTitle: string;
	words: string; every: number; tell: "fired"; spec: WorkWakeSpec;
};
type Proposer = NonNullable<Extract<WakeUp["createdBy"], { kind: "proposal" }>["proposer"]>;
type WorkWakeCardData = {
	card: WorkWakeCard; shown: string; binding: string; target: number; proposer?: Proposer;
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
		...(proposer === undefined ? {} : { agentId: proposer.agentId, agentName: proposer.agentName }),
	}),
};

const changed = () => new WakeKindRefusal("This work-list wake-up no longer fits its team or list: save it again.");
const proposerOf = (wake: Readonly<WakeUp>) => wake.createdBy.kind === "proposal" ? wake.createdBy.proposer : undefined;

function display(wake: Readonly<WakeUp>, lead: string, spec: WorkWakeSpec): WorkWakeCard {
	return { revision: wake.revision, teamId: wake.team, lead, wakeupId: wake.id, wakeupTitle: wake.title,
		words: wake.words, every: wake.every, tell: "fired", spec };
}

/** Only fixtures install the saved-card handler. There is no device or draft approval path here. */
export function registerWorkWakeCardsForFixture(): void {
	defineNeedKind("workWake", workWakeCardKind);
	onAnswer("workWake", async (tx, need, answer) => {
		if (deviceActedForIn(tx) !== undefined) throw new Error(GONE);
		const { card, shown, binding, target, proposer, generation } = need.data;
		if (need.callId !== null || need.conversationId !== target || answer.revision !== card.revision ||
			!Number.isSafeInteger(generation)) throw new Error(GONE);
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
			return live.conversationId === target && stillWaiting(row) &&
				canonical(display(row, live.lead, parseWorkWakeSpec(copy(row.spec)))) === canonical(card) &&
				canonical(proposerOf(row)) === canonical(proposer);
		}).catch((error: unknown) => {
			if (error instanceof WakeKindRefusal || (error instanceof Error && error.message === STANDING_UNREADABLE)) return false;
			throw error;
		});
		if (!allowed) throw changed(); // The claim's removal of the card rolls back with a refused Allow.
	});
}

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
	const proposer = copy(proposerOf(row));
	if (row.createdBy.kind === "proposal" && proposer === undefined) throw changed(); // Do not attribute legacy agent words to the lead.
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
