import { types } from "node:util";

export type WorkEventKind = "itemOpened" | "pullOpened" | "labelAdded";
export type WorkWakeSpec = { list: string; events: WorkEventKind[] };
export type WorkEvent = {
	kind: WorkEventKind;
	list: string;
	number: number;
	author: "person" | "agent" | "collaborator" | "outside" | "unknown";
};
export type WorkSeen = { opened: string[]; labels: string[] };

// Adapters assert `outside` only with reliable provenance, not from a missing association.
type WorkAttribution = Readonly<{
	recorded?: "person" | "agent";
	association?: "OWNER" | "MEMBER" | "COLLABORATOR";
	outside?: true;
}>;
type WorkObservation = Readonly<{
	kind: "issue" | "pull";
	number: number;
	opener?: WorkAttribution;
	labels?: readonly Readonly<{ id: string; actor?: WorkAttribution }>[];
}>;
export type WorkSnapshot = { state: "complete"; rows: readonly WorkObservation[] } | { state: "partial" | "failed" };

/** Validate decoded shape only; binding must resolve the exact list and check its backend and reach. */
export function parseWorkWakeSpec(input: unknown): WorkWakeSpec {
	const badSpec = "Give only the work list and its wake events.";
	if (input === null || typeof input !== "object" || types.isProxy(input)) throw new Error(badSpec);
	const prototype: unknown = Object.getPrototypeOf(input);
	if (prototype !== Object.prototype && prototype !== null) throw new Error(badSpec);
	if (Reflect.ownKeys(input).some((key) => key !== "list" && key !== "events")) throw new Error(badSpec);
	const list: unknown = Object.getOwnPropertyDescriptor(input, "list")?.value;
	const events: unknown = Object.getOwnPropertyDescriptor(input, "events")?.value;
	// A bound id appears verbatim on a single wake line. Do not trim or canonicalize it here.
	if (typeof list !== "string" || !list.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\uD800-\uDFFF]/u.test(list))
		throw new Error("Choose a work list by its id.");
	const badEvents = "Choose one or more distinct work-list events.";
	if (types.isProxy(events) || !Array.isArray(events) || events.length === 0 || events.length > 3 ||
		Reflect.ownKeys(events).length !== events.length + 1) throw new Error(badEvents);
	const selected = new Set<WorkEventKind>();
	for (let index = 0; index < events.length; index++) {
		const kind: unknown = Object.getOwnPropertyDescriptor(events, String(index))?.value;
		if (kind !== "itemOpened" && kind !== "pullOpened" && kind !== "labelAdded" || selected.has(kind))
			throw new Error(badEvents);
		selected.add(kind);
	}
	return { list, events: [...selected] };
}

function authorOf(actor: WorkAttribution | undefined): WorkEvent["author"] {
	if (actor?.recorded === "person" || actor?.recorded === "agent") return actor.recorded;
	if (actor?.association === "OWNER" || actor?.association === "MEMBER" || actor?.association === "COLLABORATOR")
		return "collaborator";
	return actor?.outside === true ? "outside" : "unknown";
}

/** Compare complete, open-only observations of a single bound list and revision. */
export function diffWorkSnapshot(spec: WorkWakeSpec, snapshot: WorkSnapshot, prior?: WorkSeen): { seen: WorkSeen; events: WorkEvent[] } | undefined {
	if (snapshot.state !== "complete") return undefined;
	const opened = new Set(prior?.opened);
	const previousLabels = new Set(prior?.labels);
	const labels = new Set<string>();
	const events: WorkEvent[] = [];
	const selected = new Set(spec.events);
	for (const { kind, number, opener, labels: rowLabels } of snapshot.rows) {
		// The binding scopes both sets to one list. Frame the row kind, number and opaque label id separately.
		const itemKey = JSON.stringify([kind, number]);
		const openedKind = kind === "issue" ? "itemOpened" : "pullOpened";
		if (prior && !opened.has(itemKey) && selected.has(openedKind))
			events.push({ kind: openedKind, list: spec.list, number, author: authorOf(opener) });
		opened.add(itemKey);
		for (const { id, actor } of rowLabels ?? []) {
			const labelKey = JSON.stringify([kind, number, id]);
			if (prior && !previousLabels.has(labelKey) && !labels.has(labelKey) && selected.has("labelAdded"))
				events.push({ kind: "labelAdded", list: spec.list, number, author: authorOf(actor) });
			labels.add(labelKey);
		}
	}
	return { seen: { opened: [...opened], labels: [...labels] }, events };
}

const eventWords: Record<WorkEventKind, string> = {
	itemOpened: "Item opened",
	pullOpened: "Pull request opened",
	labelAdded: "Label added",
};

export function workEventLine(event: WorkEvent): string {
	return `${eventWords[event.kind]}: ${event.list} #${event.number} (from ${event.author}).`;
}
