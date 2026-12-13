// Ticket, baseline and placement in a temporary SQLite store; no engine process, command or provider.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc } from "@earendil-works/pi-durable";
import { CheckSeen } from "../src/checks.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { projectLimits, wireProjectSpend } from "../src/projectlimits.ts";
import { Projects } from "../src/projects.ts";
import { Library } from "../src/state.ts";
import { Teams } from "../src/teams.ts";
import { wireUsage } from "../src/usage.ts";
import { arrivedIn, arriveIn, wakeMarker, wakes, Wakes } from "../src/wakes.ts";
import { createWakeRunner, finishRunIn, type RunTicket } from "../src/wakeupruns.ts";
import { defineWakeKind, saveWakeupIn, shownOf, wakeKind, Wakeups, type WakeDraft, type WakeUp } from "../src/wakeups.ts";
import type { WorkSnapshot } from "../src/workeventdelta.ts";
import { registerWorkWakeKind, type WorkWakeSource } from "../src/workevents.ts";
import { projectId, projectIn, scope, team, teamIn, withWakeStore } from "./wakefixtures.ts";

const chat = (id: number) => id as unknown as ConversationId;
const at = new Date(2026, 11, 9, 12).getTime();
const list = "gh:example/project";
const draft = { ...scope, title: "PRIVATE_TITLE", words: "PRIVATE_WORDS", kind: "work", every: 5, on: true, tell: "fired",
	spec: { list, events: ["itemOpened", "pullOpened", "labelAdded"] } } satisfies WakeDraft;
const later = { state: "complete", rows: [
	{ kind: "issue", number: 31, opener: { outside: true, name: "PRIVATE_NAME" }, title: "PRIVATE_ISSUE", body: "PRIVATE_BODY" },
	{ kind: "pull", number: 31, opener: { association: "MEMBER" }, labels: [{ id: "PRIVATE_LABEL_ID", name: "PRIVATE_LABEL" }] },
] } as const;
const events = [
	{ kind: "itemOpened", list, number: 31, author: "outside" },
	{ kind: "pullOpened", list, number: 31, author: "collaborator" },
	{ kind: "labelAdded", list, number: 31, author: "unknown" },
];
const head = "[pi² woke you: this ended while you were not answering.]\n\n";
const slots = defineDoc<{ items: Record<string, { phase: string; ticket: RunTicket }> }>({
	kind: "pi2.wakeRunSlots", scope: "session", version: 1, initial: () => ({ items: {} }), checkpointWhen: () => true,
});
let observe: WorkWakeSource["read"], binding: string;
assert.equal(wakeKind("work"), undefined);
registerWorkWakeKind({ bindIn: async () => ({ digest: binding, handle: null }), read: (...args) => observe(...args) });
defineWakeKind("ordinary-fired", {
	isCheck: false, carriesOutsideText: true, check: async () => {}, binding: async () => ({ digest: "ordinary", handle: null }),
	run: async () => ({ found: ["PRIVATE_OUTPUT"] }), markFoundIn: async () => assert.fail("fired wake marked outside text"),
});

async function until<T>(read: () => Promise<T>, matches: (value: T) => boolean, why: string) {
	const start = performance.now();
	for (;;) {
		const value = await read();
		if (matches(value)) return value;
		assert.ok(performance.now() - start < 60_000, why);
		await pause(5);
	}
}

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, teamed = true) {
	try { await withWakeStore(async (store) => run(await setup(store, teamed))); }
	finally { mock.restoreAll(); }
}

async function setup(store: Parameters<Parameters<typeof withWakeStore>[0]>[0], teamed: boolean) {
	const { commit, read, preview, restart } = store;
	mock.method(Date, "now", () => at);
	const ids = await commit(projectIn), id = teamed ? ids.current : ids.root;
	const library = (await read().snapshot(Library, context))!;
	if (teamed) { await commit((tx) => teamIn(tx, ids)); await preview(); }
	const host = { ready: Promise.resolve(), features: [] } as unknown as Host;
	const logs: string[] = [], published: unknown[] = [];
	let spend = 0, launches = 0, fault = 0;
	const engine = { harness: read, context: () => context, library: () => library, busy: () => false,
		overBudget: () => undefined, log: (...args: unknown[]) => logs.push(args.join(" ")), broadcast: (event: unknown) => published.push(event) } as unknown as Engine;
	projectLimits(host, engine);
	wireProjectSpend(async () => spend);
	let feature = wakes(host, engine); // Notify the wake store, but don't let it submit until the fixture boots placement.
	const boot = () => feature.start!();
	const setObservation = (value: WorkSnapshot | WorkWakeSource["read"]) => { observe = (...args) => {
		launches++;
		return typeof value === "function" ? value(...args) : Promise.resolve(value);
	}; };
	setObservation({ state: "complete", rows: [] });
	binding = "original-binding";
	const makeRunner = () => {
		wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host, log() {}, stopping: () => false });
		return createWakeRunner({ snapshot: (token) => read().snapshot(token, context), commit: (edit) => commit(async (tx) => {
			const value = await edit(tx);
			if (fault > 0) { fault--; throw new Error("PRIVATE_ROLLBACK"); }
			return value;
		}) }, (line) => logs.push(line), finishRunIn);
	};
	let runner = makeRunner();
	const reserve = async (wake: WakeUp, due?: number) => {
		const result = await runner.reserve({ ...wake, due });
		assert.ok(result.ok, JSON.stringify(result));
		return result.ticket;
	};
	return { ...store, id, boot, reserve, logs, published, setObservation,
		get runner() { return runner; }, get launches() { return launches; },
		spend: (value: number) => { spend = value; },
		fault: (count: number) => { fault = count; }, moveBinding: () => { binding = "replacement-binding"; },
		async reopen() { await runner.stop(); await restart(); feature = wakes(host, engine); runner = makeRunner(); await runner.recover(); },
		save: async (edits: Partial<WakeDraft> = {}) => (await commit((tx) => saveWakeupIn(tx, { ...draft, ...edits }))).wakeup,
		row: async (wake: WakeUp) => (await read().snapshot(Wakeups, context))!.items[wake.id]!,
		seen: async (wake: WakeUp) => (await read().snapshot(CheckSeen, context))?.items[wake.id]?.workSeen,
		queue: async () => (await read().snapshot(Wakes, context))?.arrived[id] ?? [],
		limit: (max: number) => commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = max; }),
		dispatch: async (ticket: RunTicket) => { assert.deepEqual(await runner.dispatch(ticket), { ok: true }); return `wakeup:${ticket.id}:${ticket.runId}`; },
		entry: (key: string) => commit(async (tx) => {
			const found = await tx.submissionByRequest(chat(id), `wake:${id}:${key}`);
			return found && "entry" in found && found.entry !== undefined ? tx.entry(found.entry) : undefined;
		}),
	};
}

test("work is fired-only at save, ticket reservation and claim", () => fixture(async (f) => {
	await assert.rejects(f.save({ tell: "found" }), /must use tell: fired/);
	const wake = await f.save();
	const setTell = (tell: WakeDraft["tell"]) => f.commit(async (tx) => {
		const row = (await tx.doc(Wakeups)).items[wake.id]!;
		row.tell = tell;
		row.allowed!.shown = shownOf(row); // A self-consistent stored row is not a valid work wake in found mode.
	});
	await setTell("found");
	assert.deepEqual(await f.runner.reserve(wake), { ok: false, why: "changed" });
	await setTell("fired");
	const ticket = await f.reserve(wake);
	await setTell("found");
	assert.deepEqual(await f.runner.dispatch(ticket), { ok: false, why: "changed" });
	assert.equal(f.launches, 0);
	assert.equal(await f.seen(wake), undefined);
	assert.deepEqual(await f.queue(), []);
}));

test("rollback and reopen settle one work batch; a new limit holds it without taint", () => fixture(async (f) => {
	const wake = await f.save();
	await f.dispatch(await f.reserve(wake));
	const baseline = await f.seen(wake);
	assert.deepEqual(baseline, { opened: { issue: [], pull: [] }, labels: [] });
	f.setObservation(async () => { f.fault(2); return later; });
	const interrupted = await f.reserve(wake);
	await f.dispatch(interrupted);
	assert.deepEqual(await f.seen(wake), baseline);
	assert.deepEqual(await f.queue(), []);
	assert.deepEqual((await f.read().snapshot(slots, context))?.items[wake.id]?.ticket, interrupted);
	assert.deepEqual((await f.read().snapshot(slots, context))?.items[wake.id]?.phase, "claimed");
	await f.reopen();
	assert.equal(f.launches, 2, "recovery must not replay an uncertain read");
	assert.deepEqual((await f.read().snapshot(slots, context))?.items, {});
	assert.equal((await f.row(wake)).lastRun?.outcome, "failed");
	assert.deepEqual(await f.seen(wake), baseline);
	await f.limit(5);
	const due = at - 5 * 60_000;
	await f.commit(async (tx) => { (await tx.doc(Wakeups)).items[wake.id]!.nextRunAt = due; });
	f.setObservation(async () => { f.spend(10); return later; });
	const ticket = await f.reserve(wake, due);
	const key = await f.dispatch(ticket);
	assert.deepEqual((await f.read().snapshot(slots, context))?.items, {});
	assert.deepEqual(await f.seen(wake), { opened: { issue: [[31, 31]], pull: [[31, 31]] }, labels: ['["pull",31,"PRIVATE_LABEL_ID"]'] });
	const envelope = { key, kind: "wakeup", ref: wake.id, label: "work-list wake-up", ended: "fired", text: "",
		find: { key, revision: wake.revision, binding: ticket.binding, lead: "test-lead", conversation: f.id }, workEvents: events, at };
	assert.deepEqual(await f.queue(), [envelope]);
	assert.equal((await f.row(wake)).lastRun?.outcome, "found");
	assert.deepEqual((await f.row(wake)).pending, []);
	await f.reopen();
	assert.deepEqual(await f.queue(), [envelope]);
	await f.commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
	assert.deepEqual(await f.runner.reserve(wake), { ok: false, why: "preview" });
	await f.boot();
	const hold = (why: string) => until(async () => {
		assert.equal(await f.entry(key), undefined, `not given while held for ${why}`);
		return (await f.queue())[0]?.placementHold?.why;
	}, (value) => value === why, `work delivery must recheck ${why}`);
	await hold("preview");
	await f.preview();
	await hold("limit");
	f.spend(0);
	await arrivedIn(f.id);
	const placed = (await until(() => f.entry(key), Boolean, "relaxed limit gives the committed arrival"))!;
	assert.deepEqual(placed.data, { items: [{ kind: "wakeup", ref: wake.id, label: "work-list wake-up", ended: "fired" }] });
	assert.equal(wakeMarker(placed.data), "pi² woke the agent: work-list wake-up fired");
	assert.equal(placed.model?.[0]?.content, `${head}Item opened: ${list} #31 (from outside).\nPull request opened: ${list} #31 (from collaborator).\nLabel added: ${list} #31 (from unknown).`);
	assert.deepEqual(await f.queue(), []);
	assert.equal((await f.read().snapshot(Teams, context))?.projects[projectId]?.teams[team]?.outsideTextIn, undefined);
	await (await f.read().conversation(chat(f.id), context))!.abort(context);
	f.setObservation(later);
	await f.dispatch(await f.reserve(wake));
	assert.equal((await f.row(wake)).lastRun?.outcome, "nothing");
	f.setObservation(async () => { throw new Error("PRIVATE_SOURCE_ERROR"); });
	await f.dispatch(await f.reserve(wake));
	assert.deepEqual((await f.row(wake)).lastRun, { at, outcome: "failed", why: "The work list could not be read." });
	assert.doesNotMatch(JSON.stringify([f.published, f.logs, placed]), /PRIVATE_|workEvents/);
	assert.deepEqual(await f.queue(), []);
	assert.deepEqual((await f.read().snapshot(Wakes, context))?.woken[f.id], [at]);
}));

test("unusable SQLite history cannot advance or enqueue a work wake", () => fixture(async (f) => {
	const indexed = { opened: { issue: [[1, 1]], pull: [] }, labels: [] };
	const seenRow = async (wake: WakeUp) => (await f.read().snapshot(CheckSeen, context))?.items[wake.id];
	type SeenRow = NonNullable<Awaited<ReturnType<typeof seenRow>>>;
	const damaged = [
		{ workSeen: { opened: Array.from({ length: 10_000 }, (_, i) => JSON.stringify(["issue", i + 3])), labels: [] } },
		{ workSeen: { ...indexed, opened: { issue: [[1, 3], [3, 5]], pull: [] } } },
		{ workSeen: { ...indexed, labels: [null] } },
		{ workSeen: null },
		{ workSeen: undefined },
		{ workSeen: indexed, workBinding: undefined },
		{ workSeen: indexed, workBinding: "not a binding digest" },
		{ workSeen: indexed, initialized: false },
	];
	f.setObservation(later);
	for (const memory of damaged) {
		const wake = await f.save();
		await f.commit(async (tx) => {
			const { items } = await tx.doc(CheckSeen);
			const row = { revision: wake.revision, initialized: true, workBinding: wake.allowed!.binding, ...memory };
			// Missing fields on disk must not be mistaken for a quiet first read.
			if (row.workBinding === undefined) delete row.workBinding;
			if (row.workSeen === undefined) delete row.workSeen;
			items[wake.id] = row as SeenRow;
		});
		const before = await seenRow(wake);
		await f.dispatch(await f.reserve(wake));
		assert.equal((await f.row(wake)).lastRun?.outcome, "failed");
		assert.deepEqual(await seenRow(wake), before);
		assert.deepEqual(await f.queue(), []);

		// A deliberate new revision may discard the old, potentially trimmed flat history.
		if (memory !== damaged[0]) continue;
		const fresh = await f.save({ id: wake.id, title: "New revision" });
		assert.ok(fresh.revision > wake.revision);
		assert.equal(await f.seen(fresh), undefined);
		await f.dispatch(await f.reserve(fresh));
		assert.equal((await f.row(fresh)).lastRun?.outcome, "nothing");
		assert.deepEqual((await f.seen(fresh))?.opened, { issue: [[31, 31]], pull: [[31, 31]] });
		assert.deepEqual(await f.queue(), []);
	}
}));

test("stale work never advances a live ticket or gives a held batch", () => fixture(async (f) => {
	const wake = await f.save();
	await f.dispatch(await f.reserve(wake));
	const baseline = await f.seen(wake);
	f.setObservation(async () => {
		await f.commit(async (tx) => { (await tx.doc(Wakeups)).items[wake.id]!.generation++; });
		return later;
	});
	await f.dispatch(await f.reserve(wake));
	assert.deepEqual(await f.seen(wake), baseline);
	assert.deepEqual(await f.queue(), []);
	f.setObservation(later);
	const replaced = await f.dispatch(await f.reserve(wake));
	await f.save({ id: wake.id, title: "PRIVATE_REPLACEMENT" });
	assert.equal((await f.queue()).length, 1, "fixture leaves the old arrival for placement to examine");
	const other = await f.save();
	f.setObservation({ state: "complete", rows: [] });
	await f.dispatch(await f.reserve(other));
	f.setObservation(later);
	const rebound = await f.dispatch(await f.reserve(other));
	f.moveBinding();
	await f.boot();
	await until(f.queue, (items) => items.length === 0, "stale revision and binding are dropped");
	assert.equal(await f.entry(replaced), undefined);
	assert.equal(await f.entry(rebound), undefined);
	assert.equal((await f.read().snapshot(Wakes, context))?.woken[f.id], undefined);
}));

test("ordinary fired notices retain their stored and model bytes", () => fixture(async (f) => {
	const due = at - 5 * 60_000;
	const wake = await f.save({ kind: "ordinary-fired", title: "Ordinary", words: "Look again.", spec: {} });
	await f.commit(async (tx) => { (await tx.doc(Wakeups)).items[wake.id]!.nextRunAt = due; });
	const key = await f.dispatch(await f.reserve(wake, due));
	const text = "Look again.\n\npi² was not running between 11:55 and 12:00; this ran once when it started again.";
	const metadata = { kind: "wakeup", ref: wake.id, label: "wake-up “Ordinary”", ended: "fired" };
	assert.equal(JSON.stringify(await f.queue()), JSON.stringify([{ key, ...metadata, text, at }]));
	await f.boot();
	const placed = (await until(() => f.entry(key), Boolean, "ordinary fired placement"))!;
	assert.deepEqual(placed.data, { items: [metadata] });
	assert.equal(placed.model?.[0]?.content, head + text);
	await (await f.read().conversation(chat(f.id), context))!.abort(context);
}));

test("a never-teamed project's background wake keeps its bytes with preview off and on", () => fixture(async (f) => {
	await f.boot();
	for (const preview of [false, true]) {
		if (preview) await f.preview();
		const item = { kind: "background", ref: "bg-1", label: "background command bg-1 (`printf done`)", ended: "exited with code 0" } as const;
		const key = `background:${preview}`, text = "Command output: done";
		await f.commit((tx) => arriveIn(tx, f.id, { key, ...item, text }));
		assert.equal(JSON.stringify(await f.queue()), JSON.stringify([{ key, ...item, text, at }]));
		await arrivedIn(f.id);
		const entry = (await until(() => f.entry(key), Boolean, "flat placement"))!;
		assert.deepEqual(entry.data, { items: [item] });
		assert.equal(entry.model?.[0]?.content, head + text);
		await (await f.read().conversation(chat(f.id), context))!.abort(context);
	}
	assert.equal(await f.read().snapshot(Wakeups, context), undefined);
	assert.equal(await f.read().snapshot(CheckSeen, context), undefined);
}, false));
