import assert from "node:assert/strict";
import { test } from "node:test";
import {
	diffWorkSnapshot, diffWorkSnapshotIndexed, parseWorkWakeSpec, workEventLine,
	type IndexedWorkSeen, type WorkEvent, type WorkEventKind, type WorkSeen, type WorkSnapshot, type WorkWakeSpec,
} from "../src/workeventdelta.ts";

const list = "gh:owner/repo";
const spec: WorkWakeSpec = { list, events: ["itemOpened", "pullOpened", "labelAdded"] };
type Row = Extract<WorkSnapshot, { state: "complete" }>["rows"][number];
const issue = (number: number): Row => ({ kind: "issue", number });
const pull = (number: number): Row => ({ kind: "pull", number });
const event = (kind: WorkEventKind, number: number, author: WorkEvent["author"] = "unknown"): WorkEvent => ({ kind, list, number, author });

function read(rows: readonly Row[], prior?: WorkSeen, wakeSpec = spec) {
	const result = diffWorkSnapshot(wakeSpec, { state: "complete", rows }, prior);
	assert.ok(result, "a complete read always supplies a baseline");
	return result;
}

function readIndexed(rows: readonly Row[], prior?: IndexedWorkSeen, wakeSpec = spec) {
	const result = diffWorkSnapshotIndexed(wakeSpec, { state: "complete", rows }, prior);
	assert.ok(result, "a complete valid read supplies a baseline");
	return result;
}

test("reject extras, empty and duplicate events", () => {
	const input = { list: "gh:Owner/Repo", events: ["labelAdded", "itemOpened", "pullOpened"] };
	const parsed = parseWorkWakeSpec(input);
	assert.deepEqual(parsed, input);
	assert.notEqual(parsed.events, input.events);
	assert.deepEqual(parseWorkWakeSpec({ list: "local-list", events: ["itemOpened"] }), { list: "local-list", events: ["itemOpened"] });

	for (const bad of [
		null, [input], Object.create(input), new Proxy(input, {}),
		{ ...input, tell: "fired" }, { ...input, [Symbol("extra")]: true },
		Object.defineProperty({ ...input }, "hidden", { value: true }),
	]) assert.throws(() => parseWorkWakeSpec(bad), { message: "Give only the work list and its wake events." });

	for (const bad of [
		undefined, 7, "", "  ", "gh:owner/repo\nFake line", "local\u2028list", "local\ud800list",
	]) assert.throws(() => parseWorkWakeSpec({ ...input, list: bad }), { message: "Choose a work list by its id." });
	assert.throws(() => parseWorkWakeSpec({ get list() { return assert.fail("ran list getter"); }, events: input.events }),
		{ message: "Choose a work list by its id." });

	for (const bad of [
		undefined, "itemOpened", { 0: "itemOpened", length: 1 }, [], ["itemOpened", "itemOpened"],
		["issueOpened"], [1], Array(1), new Proxy(["itemOpened"], {}),
		Object.assign(["itemOpened"], { extra: true }),
		Object.defineProperty(["itemOpened"], 0, { get: () => assert.fail("ran event getter") }),
	]) assert.throws(() => parseWorkWakeSpec({ list, events: bad }), { message: "Choose one or more distinct work-list events." });
});

test("complete first read quiet, partial/failed unchanged", () => {
	const labelled = { ...issue(3), labels: [{ id: "L1" }] };
	const rows = [labelled, pull(5)];
	const first = read(rows);
	assert.deepEqual(first, {
		seen: { opened: ['["issue",3]', '["pull",5]'], labels: ['["issue",3,"L1"]'] },
		events: [],
	});
	// An adapter can have cached or incomplete rows; neither state may consume them.
	for (const state of ["partial", "failed"] as const) {
		const incomplete = { state, rows: [issue(9)], error: "not part of the observation" };
		assert.equal(diffWorkSnapshot(spec, incomplete), undefined);
		assert.equal(diffWorkSnapshot(spec, incomplete, first.seen), undefined);
	}
	assert.deepEqual(read([...rows, issue(9)], first.seen).events, [event("itemOpened", 9)]);
	assert.deepEqual(read(rows, first.seen), first);
	const empty = read([]);
	assert.deepEqual(empty, { seen: { opened: [], labels: [] }, events: [] });
	assert.deepEqual(read([labelled], empty.seen).events, [event("itemOpened", 3), event("labelAdded", 3)]);
});

test("reopen quiet; PR #7 distinct from issue #7", () => {
	const first = read([issue(7)]);
	const closed = read([], first.seen);
	assert.deepEqual(closed, first);
	const reopened = read([issue(7), pull(7), pull(7)], closed.seen);
	assert.deepEqual(reopened.events, [event("pullOpened", 7)]);
	assert.deepEqual(reopened.seen.opened, ['["issue",7]', '["pull",7]']);
	const absentAgain = read([], reopened.seen);
	assert.deepEqual(read([pull(7), issue(7)], absentAgain.seen), { seen: reopened.seen, events: [] });

	const onlyLabels: WorkWakeSpec = { list, events: ["labelAdded"] };
	const filtered = read([issue(7), pull(7)], read([]).seen, onlyLabels);
	assert.deepEqual(filtered, { seen: reopened.seen, events: [] });
});

test("label rename quiet; re-add fires once", () => {
	const originalLabel = { id: 'node:"L1"', name: "a display name" };
	const renamedLabel = { ...originalLabel, name: "renamed label" };
	const withLabel = (row: Row, ...labels: typeof originalLabel[]): Row => ({ ...row, labels });
	const original = read([withLabel(issue(7), originalLabel), pull(7), issue(8)]);
	const renamed = read([withLabel(issue(7), renamedLabel), pull(7), issue(8)], original.seen);
	assert.deepEqual(renamed, original);
	const removed = read([issue(7), pull(7), issue(8)], renamed.seen);
	assert.deepEqual(removed.seen.labels, []);
	assert.deepEqual(removed.events, []);
	const rowsWithLabel = [withLabel(issue(7), renamedLabel, renamedLabel), pull(7), issue(8)];
	const readded = read(rowsWithLabel, removed.seen);
	assert.deepEqual(readded.events, [event("labelAdded", 7)]);
	assert.deepEqual(readded.seen, original.seen);
	assert.deepEqual(read(rowsWithLabel, readded.seen).events, []);

	const allLabelled = [rowsWithLabel[0]!, withLabel(pull(7), renamedLabel), withLabel(issue(8), renamedLabel)];
	const crossRow = read(allLabelled, readded.seen);
	assert.deepEqual(crossRow.events, [event("labelAdded", 7), event("labelAdded", 8)]);
	assert.equal(crossRow.seen.labels.length, 3);
	const filtered = read(allLabelled, readded.seen, { list, events: ["itemOpened", "pullOpened"] });
	assert.deepEqual(filtered, { seen: crossRow.seen, events: [] });
});

test("actor precedence and unknown label actor", () => {
	const baseline = read([]);
	const person = { recorded: "person", association: "OWNER", outside: true } as const;
	const agent = { recorded: "agent", association: "MEMBER", outside: true } as const;
	assert.deepEqual(read([
		{ ...issue(1), opener: person, labels: [{ id: "A" }, { id: "B", actor: { outside: true } }] },
		{ ...pull(2), opener: agent, labels: [{ id: "A", actor: person }] },
		{ ...issue(3), opener: { association: "OWNER", outside: true } },
		{ ...issue(4), opener: { association: "MEMBER", outside: true } },
		{ ...issue(5), opener: { association: "COLLABORATOR", outside: true } },
		{ ...issue(6), opener: { outside: true }, labels: [{ id: "A", actor: agent }] },
		{ ...issue(7), opener: {} },
	], baseline.seen).events, [
		event("itemOpened", 1, "person"), event("labelAdded", 1), event("labelAdded", 1, "outside"),
		event("pullOpened", 2, "agent"), event("labelAdded", 2, "person"),
		event("itemOpened", 3, "collaborator"), event("itemOpened", 4, "collaborator"), event("itemOpened", 5, "collaborator"),
		event("itemOpened", 6, "outside"), event("labelAdded", 6, "agent"), event("itemOpened", 7),
	]);
});

test("exact fixed line, no source text", () => {
	const sourceText = {
		title: "Untrusted issue title", body: "Untrusted issue body", name: "Untrusted label name",
		login: "Untrusted username", error: "Untrusted failure text", words: "Wake-up words", wakeupTitle: "Wake-up title",
	};
	const labelled = {
		...issue(31), ...sourceText,
		opener: { outside: true, login: sourceText.login } as const,
		labels: [{ id: "label-id", name: sourceText.name }],
	};
	const pullRow = { ...pull(31), ...sourceText };
	const result = read([labelled, pullRow], read([]).seen);
	assert.deepEqual(result, {
		seen: { opened: ['["issue",31]', '["pull",31]'], labels: ['["issue",31,"label-id"]'] },
		events: [event("itemOpened", 31, "outside"), event("labelAdded", 31), event("pullOpened", 31)],
	});
	assert.deepEqual(result.events.map((item) => workEventLine({ ...sourceText, ...item })), [
		"Item opened: gh:owner/repo #31 (from outside).",
		"Label added: gh:owner/repo #31 (from unknown).",
		"Pull request opened: gh:owner/repo #31 (from unknown).",
	]);
	assert.equal(workEventLine({ kind: "itemOpened", list: "local-list", number: 2, author: "agent" }),
		"Item opened: local-list #2 (from agent).");
});

test("indexed dense history keeps earlier keys past the live snapshot bound", () => {
	const first = readIndexed(Array.from({ length: 10_000 }, (_, i) => issue(i + 1)));
	assert.deepEqual(first, { seen: { opened: { issue: [[1, 10_000]], pull: [] }, labels: [] }, events: [] });
	const later = readIndexed([issue(1), issue(10_001)], first.seen);
	assert.deepEqual(later.events, [event("itemOpened", 10_001)]);
	assert.deepEqual(later.seen.opened, { issue: [[1, 10_001]], pull: [] });
	assert.deepEqual(first.seen.opened.issue, [[1, 10_000]], "a diff leaves its input unchanged");

	// A second full live window fits in the same one-range history, and new items still wake.
	const next = readIndexed(Array.from({ length: 10_000 }, (_, i) => issue(i + 10_001)), later.seen);
	assert.equal(next.events.length, 9_999);
	assert.deepEqual(next.events[0], event("itemOpened", 10_002));
	assert.deepEqual(next.events.at(-1), event("itemOpened", 20_000));
	assert.deepEqual(next.seen.opened, { issue: [[1, 20_000]], pull: [] });

	const restored: IndexedWorkSeen = JSON.parse(JSON.stringify(next.seen));
	const closed = readIndexed([], restored);
	const reopened = readIndexed([issue(2), issue(2), pull(2)], closed.seen);
	assert.deepEqual(reopened.events, [event("pullOpened", 2)], "issue #2 stays seen, but says nothing about pull #2");
	assert.deepEqual(reopened.seen.opened, { issue: [[1, 20_000]], pull: [[2, 2]] });
	assert.deepEqual(readIndexed([pull(2), issue(2)], readIndexed([], reopened.seen).seen).events, []);
});

test("indexed history keeps holes and coalesces only overlapping or adjacent evidence", () => {
	const first = readIndexed([issue(10), issue(2), issue(3), issue(5), issue(9), pull(4), pull(5)]);
	assert.deepEqual(first.seen.opened, { issue: [[2, 3], [5, 5], [9, 10]], pull: [[4, 5]] });
	const rows = [issue(8), issue(10), issue(4), issue(4), issue(1), issue(3), pull(3), pull(6)];
	const next = readIndexed(rows, first.seen);
	assert.deepEqual(next.events, [event("itemOpened", 8), event("itemOpened", 4), event("itemOpened", 1),
		event("pullOpened", 3), event("pullOpened", 6)], "lower holes are first seen in observation order");
	assert.deepEqual(next.seen.opened, { issue: [[1, 5], [8, 10]], pull: [[3, 6]] });
	assert.deepEqual(readIndexed([issue(7), issue(6)], next.seen).seen.opened, { issue: [[1, 10]], pull: [[3, 6]] });
});

test("exact sparse history may use one range per key, even beyond 10000", () => {
	const first = readIndexed(Array.from({ length: 10_000 }, (_, i) => issue(2 * i + 2)));
	const next = readIndexed([issue(20_002), issue(20_004)], first.seen);
	assert.equal(next.seen.opened.issue.length, 10_002);
	assert.deepEqual(next.seen.opened.issue[0], [2, 2]);
	assert.deepEqual(next.seen.opened.issue.at(-1), [20_004, 20_004]);
	assert.deepEqual(readIndexed([issue(2), issue(3), issue(10_001), issue(20_004)], next.seen).events,
		[event("itemOpened", 3), event("itemOpened", 10_001)]);
});

test("indexed history handles the maximum safe integer without expanding a range", () => {
	const max = Number.MAX_SAFE_INTEGER;
	const prior: IndexedWorkSeen = { opened: { issue: [[1, max - 2], [max, max]], pull: [[max, max]] }, labels: [] };
	const next = readIndexed([issue(max), issue(1), issue(max - 1), pull(max - 1), issue(max - 2)], prior);
	assert.deepEqual(next.events, [event("itemOpened", max - 1), event("pullOpened", max - 1)]);
	assert.deepEqual(next.seen.opened, { issue: [[1, max]], pull: [[max - 1, max]] });
	assert.deepEqual(readIndexed([issue(max), pull(max)], next.seen).events, []);
});

test("indexed diff keeps the legacy label comparison, attribution and ordering", () => {
	let legacy: WorkSeen | undefined, indexed: IndexedWorkSeen | undefined;
	const old = { id: 'node:"L1"', name: "before" };
	const renamed = { ...old, name: "after", actor: { recorded: "agent" } as const };
	const onlyLabels: WorkWakeSpec = { list, events: ["labelAdded"] };
	const steps: { rows: Row[]; wakeSpec?: WorkWakeSpec }[] = [
		{ rows: [{ ...issue(7), labels: [old] }, pull(7)] },
		{ rows: [{ ...issue(7), labels: [renamed] }, pull(7)] },
		{ rows: [issue(7), pull(7), issue(8)], wakeSpec: onlyLabels },
		{ rows: [issue(8), { ...issue(7), labels: [renamed, renamed] }, { ...pull(7), labels: [renamed] },
			{ ...pull(8), opener: { outside: true }, labels: [renamed] }] },
	];
	for (const { rows, wakeSpec } of steps) {
		const expected = read(rows, legacy, wakeSpec), actual = readIndexed(rows, indexed, wakeSpec);
		assert.deepEqual(actual.events, expected.events);
		assert.deepEqual(actual.seen.labels, expected.seen.labels);
		legacy = expected.seen;
		indexed = actual.seen;
	}
});

test("indexed label history preserves opaque ids exactly", () => {
	const id = '  node:["L"],\\雪  ';
	const first = readIndexed([{ ...issue(1), labels: [{ id }] }, { ...pull(1), labels: [{ id }] }]);
	assert.deepEqual(first.seen.labels, [JSON.stringify(["issue", 1, id]), JSON.stringify(["pull", 1, id])]);
	const stored: IndexedWorkSeen = JSON.parse(JSON.stringify(first.seen));
	assert.deepEqual(readIndexed([{ ...issue(1), labels: [{ id }] }, { ...pull(1), labels: [{ id }] }], stored), first);
	const changed = readIndexed([{ ...issue(1), labels: [{ id: id.trim() }] }], stored);
	assert.deepEqual(changed.events, [event("labelAdded", 1)], "spaces inside the id are part of its identity");
});

test("indexed diff refuses malformed label keys instead of consuming the observation", () => {
	const snapshot: WorkSnapshot = { state: "complete", rows: [{ ...issue(1), labels: [{ id: "L" }] }] };
	const key = '["issue",1,"L"]';
	const opened: IndexedWorkSeen["opened"] = { issue: [[1, 1]], pull: [] };
	for (const bad of [
		"not JSON", "null", '{"kind":"issue","number":1,"id":"L"}',
		'["issue",1]', '["issue",1,"L",null]', '["comment",1,"L"]', '["issue","1","L"]',
		'["issue",0,"L"]', '["issue",-1,"L"]', '["issue",1.5,"L"]', '["issue",9007199254740992,"L"]',
		'["issue",1,5]', '["issue",1,null]', '["issue",1,{}]',
		`${key} `, '["issue", 1,"L"]', '["issue",1e0,"L"]', '["issue",1,"\\u004c"]',
		'["pull",1,"L"]', '["issue",2,"L"]',
	]) assert.equal(diffWorkSnapshotIndexed(spec, snapshot, { opened, labels: [key, bad] }), undefined, bad);
	assert.equal(diffWorkSnapshotIndexed(spec, snapshot, { opened, labels: [key, key] }), undefined, "duplicate key");
	assert.deepEqual(readIndexed(snapshot.rows, { opened, labels: [key] }).events, []);
});

test("indexed diff refuses invalid observations and leaves partial or failed evidence alone", () => {
	const prior = readIndexed([issue(2)]).seen;
	for (const state of ["partial", "failed"] as const) {
		const snapshot = { state, rows: [issue(3)] };
		assert.equal(diffWorkSnapshotIndexed(spec, snapshot), undefined);
		assert.equal(diffWorkSnapshotIndexed(spec, snapshot, prior), undefined);
	}
	for (const bad of [0, -1, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "2", null]) {
		assert.equal(diffWorkSnapshotIndexed(spec, { state: "complete", rows: [issue(3), issue(bad as number)] }, prior), undefined);
	}
	for (const bad of [null, { kind: "comment", number: 2 }, { kind: "pull" }]) {
		assert.equal(diffWorkSnapshotIndexed(spec, { state: "complete", rows: [bad as Row] }, prior), undefined);
	}
	assert.deepEqual(readIndexed([issue(2), issue(3)], prior).events, [event("itemOpened", 3)]);
});

test("indexed diff rejects damaged history instead of silently rebaselining or filling holes", () => {
	const snapshot: WorkSnapshot = { state: "complete", rows: [issue(3)] };
	const validOpened = { issue: [[2, 2]], pull: [] };
	for (const bad of [
		null, {}, { opened: validOpened }, { labels: [], opened: ['["issue",2]'] },
		{ labels: [], opened: { issue: [[2, 2]] } }, { labels: [], opened: { issue: [], comment: [] } },
		{ labels: [], opened: { ...validOpened, comment: [] } },
		{ labels: [], opened: { ...validOpened, pull: [[4, 5], [3, 3]] } },
		{ labels: [null], opened: validOpened },
		{ labels: [], get opened() { return assert.fail("ran history getter"); } },
		new Proxy({ labels: [], opened: validOpened }, { ownKeys: () => assert.fail("inspected history proxy") }),
	]) assert.equal(diffWorkSnapshotIndexed(spec, snapshot, bad as IndexedWorkSeen), undefined);

	for (const issueRanges of [
		null, {}, Array(2 ** 32 - 1), [[2]], [[2, 2, 2]], [[8, 7]], [[0, 2]], [[-1, 2]], [[1, 2.5]], [["1", 2]],
		[[1, Infinity]], [[NaN, 4]], [[1, Number.MAX_SAFE_INTEGER + 1]], [[8, 9], [2, 3]],
		[[2, 4], [2, 4]], [[2, 4], [4, 5]], [[2, 4], [5, 7]],
		Object.assign([[2, 2]], { extra: true }), [[, 2]],
		[Object.defineProperty([2, 2], 1, { get: () => assert.fail("ran endpoint getter") })],
	]) {
		const damaged: unknown = { labels: [], opened: { issue: issueRanges, pull: [] } };
		assert.equal(diffWorkSnapshotIndexed(spec, snapshot, damaged as IndexedWorkSeen), undefined);
	}
	assert.deepEqual(readIndexed([issue(3)]).events, [], "only absence means first baseline");
	assert.deepEqual(readIndexed([issue(3)], readIndexed([]).seen).events, [event("itemOpened", 3)]);
});
