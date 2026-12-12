import assert from "node:assert/strict";
import { test } from "node:test";
import {
	diffWorkSnapshot, parseWorkWakeSpec, workEventLine,
	type WorkEvent, type WorkEventKind, type WorkSeen, type WorkSnapshot, type WorkWakeSpec,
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
