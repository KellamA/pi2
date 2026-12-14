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

type WorkItemKind = "issue" | "pull";
type WorkNumberRange = readonly [first: number, last: number];
/** Inclusive ranges, sorted with at least one missing number between ranges of the same kind. */
export type WorkOpenedHistory = Readonly<Record<WorkItemKind, readonly WorkNumberRange[]>>;
export type IndexedWorkSeen = Readonly<{ opened: WorkOpenedHistory; labels: readonly string[] }>;

// Adapters assert `outside` only with reliable provenance, not from a missing association.
type WorkAttribution = Readonly<{
	recorded?: "person" | "agent";
	association?: "OWNER" | "MEMBER" | "COLLABORATOR";
	outside?: true;
}>;
type WorkObservation = Readonly<{
	kind: WorkItemKind;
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

// The binding scopes the keys. Frame the row kind, number and opaque label id separately.
function workLabelKey(kind: WorkItemKind, number: number, id: string): string {
	return JSON.stringify([kind, number, id]);
}

function compareWorkRows(spec: WorkWakeSpec, rows: readonly WorkObservation[], prior: { labels: readonly string[] } | undefined,
	markOpened: (kind: WorkItemKind, number: number) => boolean) {
	const previousLabels = new Set(prior?.labels);
	const labels = new Set<string>();
	const events: WorkEvent[] = [];
	const selected = new Set(spec.events);
	for (const { kind, number, opener, labels: rowLabels } of rows) {
		const openedKind = kind === "issue" ? "itemOpened" : "pullOpened";
		if (markOpened(kind, number) && prior && selected.has(openedKind))
			events.push({ kind: openedKind, list: spec.list, number, author: authorOf(opener) });
		for (const { id, actor } of rowLabels ?? []) {
			const labelKey = workLabelKey(kind, number, id);
			if (prior && !previousLabels.has(labelKey) && !labels.has(labelKey) && selected.has("labelAdded"))
				events.push({ kind: "labelAdded", list: spec.list, number, author: authorOf(actor) });
			labels.add(labelKey);
		}
	}
	return { labels: [...labels], events };
}

/** Compare complete, open-only observations of a single bound list and revision. */
export function diffWorkSnapshot(spec: WorkWakeSpec, snapshot: WorkSnapshot, prior?: WorkSeen): { seen: WorkSeen; events: WorkEvent[] } | undefined {
	if (snapshot.state !== "complete") return undefined;
	const opened = new Set(prior?.opened);
	const { labels, events } = compareWorkRows(spec, snapshot.rows, prior, (kind, number) => {
		const key = JSON.stringify([kind, number]);
		if (opened.has(key)) return false;
		opened.add(key);
		return true;
	});
	return { seen: { opened: [...opened], labels }, events };
}

const isWorkNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const ownValue = (record: object, key: PropertyKey): unknown => Object.getOwnPropertyDescriptor(record, key)?.value;

function isDataPair(input: unknown): input is object {
	if (input === null || typeof input !== "object" || types.isProxy(input)) return false;
	const proto: unknown = Object.getPrototypeOf(input);
	return (proto === Object.prototype || proto === null) && Reflect.ownKeys(input).length === 2;
}

function isDataArray(input: unknown): input is unknown[] {
	return !types.isProxy(input) && Array.isArray(input) && Reflect.ownKeys(input).length === input.length + 1;
}

function readRanges(input: unknown): WorkNumberRange[] | undefined {
	if (!isDataArray(input)) return undefined;
	const ranges: WorkNumberRange[] = [];
	for (let index = 0; index < input.length; index++) {
		const pair = ownValue(input, index);
		if (!isDataArray(pair) || pair.length !== 2) return undefined;
		const first = ownValue(pair, 0), last = ownValue(pair, 1);
		const previous = ranges.at(-1);
		if (!isWorkNumber(first) || !isWorkNumber(last) || first > last || (previous && first - previous[1] <= 1))
			return undefined;
		ranges.push([first, last]);
	}
	return ranges;
}

function readIndexedWorkSeen(input: unknown): IndexedWorkSeen | undefined {
	if (!isDataPair(input)) return undefined;
	const opened = ownValue(input, "opened"), labelKeys = ownValue(input, "labels");
	if (!isDataPair(opened) || !isDataArray(labelKeys)) return undefined;
	const issue = readRanges(ownValue(opened, "issue")), pull = readRanges(ownValue(opened, "pull"));
	if (!issue || !pull) return undefined;
	const history = { issue, pull };
	const labels = new Set<string>();
	for (let index = 0; index < labelKeys.length; index++) {
		const key = ownValue(labelKeys, index);
		if (typeof key !== "string" || labels.has(key)) return undefined;
		let decoded: unknown;
		try { decoded = JSON.parse(key); } catch { return undefined; }
		if (!Array.isArray(decoded) || decoded.length !== 3) return undefined;
		const [kind, number, id]: unknown[] = decoded;
		if ((kind !== "issue" && kind !== "pull") || !isWorkNumber(number) || typeof id !== "string") return undefined;
		// A noncanonical spelling would compare as absent. Refuse it rather than changing the evidence.
		if (key !== workLabelKey(kind, number, id)) return undefined;
		// The writer records every labelled row in opened history in the same update.
		if (!containsNumber(history[kind], number)) return undefined;
		labels.add(key);
	}
	return { opened: history, labels: [...labels] };
}

function containsNumber(ranges: readonly WorkNumberRange[], number: number): boolean {
	let low = 0, high = ranges.length;
	while (low < high) {
		const mid = low + Math.floor((high - low) / 2);
		const [first, last] = ranges[mid]!;
		if (number < first) high = mid;
		else if (number > last) low = mid + 1;
		else return true;
	}
	return false;
}

function mergeNumbers(ranges: readonly WorkNumberRange[], added: ReadonlySet<number>): readonly WorkNumberRange[] {
	if (!added.size) return ranges;
	const numbers = [...added].sort((a, b) => a - b);
	const merged: WorkNumberRange[] = [];
	function append(range: WorkNumberRange) {
		const previous = merged.at(-1);
		// Subtract valid endpoints rather than computing last + 1 at MAX_SAFE_INTEGER.
		if (!previous || range[0] - previous[1] > 1) merged.push(range);
		else if (range[1] > previous[1]) merged[merged.length - 1] = [previous[0], range[1]];
	}
	let next = 0;
	for (const range of ranges) {
		while (next < numbers.length && numbers[next]! < range[0]) {
			const number = numbers[next++]!;
			append([number, number]);
		}
		append(range);
	}
	while (next < numbers.length) {
		const number = numbers[next++]!;
		append([number, number]);
	}
	return merged;
}

/**
 * Pure opt-in diff. Supply prior evidence only for the same binding and revision. Only absent
 * evidence starts a quiet baseline; malformed evidence or an incomplete read yields no update.
 * Opened storage is O(R) for R ranges: one range for a dense run, one per key in the worst case.
 * For N live rows and U distinct new keys, opened work is O(R + N log(R+2) + U log(U+1));
 * only live additions are sorted. The live snapshot bound is not a history bound.
 */
export function diffWorkSnapshotIndexed(spec: WorkWakeSpec, snapshot: WorkSnapshot, prior?: IndexedWorkSeen):
	{ seen: IndexedWorkSeen; events: WorkEvent[] } | undefined {
	if (snapshot.state !== "complete" || !Array.isArray(snapshot.rows)) return undefined;
	const baseline = prior === undefined ? undefined : readIndexedWorkSeen(prior);
	if (prior !== undefined && baseline === undefined) return undefined;
	for (const row of snapshot.rows) {
		if ((row?.kind !== "issue" && row?.kind !== "pull") || !isWorkNumber(row.number)) return undefined;
	}
	const history = baseline?.opened ?? { issue: [], pull: [] };
	const added = { issue: new Set<number>(), pull: new Set<number>() };
	const { labels, events } = compareWorkRows(spec, snapshot.rows, baseline, (kind, number) => {
		const fresh = added[kind];
		if (fresh.has(number) || containsNumber(history[kind], number)) return false;
		fresh.add(number);
		return true;
	});
	const opened = { issue: mergeNumbers(history.issue, added.issue), pull: mergeNumbers(history.pull, added.pull) };
	return { seen: { opened, labels }, events };
}

const eventWords: Record<WorkEventKind, string> = {
	itemOpened: "Item opened",
	pullOpened: "Pull request opened",
	labelAdded: "Label added",
};

export function workEventLine(event: WorkEvent): string {
	return `${eventWords[event.kind]}: ${event.list} #${event.number} (from ${event.author}).`;
}
