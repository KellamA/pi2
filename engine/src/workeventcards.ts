// A saved work-list wake's card (15.8). Construction is separate from attachment and approval.
import type { Tx } from "@earendil-works/pi-durable";
import { putNeed, type NeedAnswer, type NeedKindDefinition } from "./needs.ts";
import { canonical, copy } from "./reach.ts";
import type { WakeTarget } from "./wakeadmission.ts";
import { shownOf, wakeKind, WakeKindRefusal, wakeSiteIn, Wakeups, type WakeCard, type WakeUp } from "./wakeups.ts";
import { parseWorkWakeSpec, type WorkWakeSpec } from "./workeventdelta.ts";

type WorkWakeCard = {
	revision: number; teamId: string; lead: string; wakeupId: string; wakeupTitle: string;
	words: string; every: number; tell: "fired"; spec: WorkWakeSpec;
};
type Proposer = NonNullable<Extract<WakeUp["createdBy"], { kind: "proposal" }>["proposer"]>;
type WorkWakeCardData = { card: WorkWakeCard; shown: string; binding: string; target: number; proposer?: Proposer };
declare module "./needs.ts" {
	interface NeedKindTypes {
		workWake: { data: WorkWakeCardData; answer: { revision: number; allow: boolean }; item: WorkWakeCard };
	}
}

// Only fixtures install this definition for now. It gives the card's shape, not an answer handler.
export const workWakeCardKind: NeedKindDefinition<"workWake"> = {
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

/** Stores only the card, for a row already saved in this transaction's view. Never sets asking or allowed. */
export async function putWorkWakeCardIn(tx: Tx, wake: Readonly<WakeUp>, target: WakeTarget): Promise<WakeCard> {
	const { id: wakeupId, projectId, team, revision, on, lastBinding: binding } = wake;
	const { lead, conversationId } = target;
	if (wake.kind !== "work" || wake.tell !== "fired" || wake.allowed !== null || wake.asking !== null ||
		!binding || !Number.isSafeInteger(revision) || revision < 0 || target.projectId !== projectId || target.team !== team) throw changed();
	const shown = shownOf(wake), creator = canonical(wake.createdBy);
	const { items } = await tx.doc(Wakeups);
	const saved = () => {
		const row = Object.hasOwn(items, wakeupId) ? items[wakeupId] : undefined;
		if (row?.kind !== "work" || row.tell !== "fired" || row.projectId !== projectId || row.team !== team ||
			row.revision !== revision || row.on !== on || row.allowed !== null || row.asking !== null ||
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
	const proposer = row.createdBy.kind === "proposal" ? copy(row.createdBy.proposer) : undefined;
	if (row.createdBy.kind === "proposal" && proposer === undefined) throw changed(); // Do not attribute legacy agent words to the lead.
	let spec: WorkWakeSpec;
	try {
		// Bind the exact saved spec through the work kind; a list id alone says nothing about live reach or ownership.
		spec = parseWorkWakeSpec(copy(row.spec));
		if ((await kind.binding(tx, copy(spec), await site())).digest !== binding) throw changed();
	} catch { throw changed(); }
	await site();
	const { title, words, every } = saved();
	const card: WorkWakeCard = { revision, teamId: team, lead, wakeupId, wakeupTitle: title, words, every, tell: "fired", spec };
	const need = await putNeed(tx, { kind: "workWake", projectId, conversationId, callId: null,
		data: { card, shown, binding, target: conversationId, ...(proposer === undefined ? {} : { proposer }) } });
	return { id: need.id, projectId, team, wakeupId, lead, revision, shown, binding };
}
