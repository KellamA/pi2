// Ticket, baseline and placement in a temporary SQLite store; no engine process, command or provider.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc } from "@earendil-works/pi-durable";
import { CheckSeen } from "../src/checks.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { orchestrator } from "../src/orchestrator.ts";
import { projectLimits, wireProjectSpend } from "../src/projectlimits.ts";
import { Projects, projects } from "../src/projects.ts";
import { Agents, Library } from "../src/state.ts";
import { Teams } from "../src/teams.ts";
import { wireUsage } from "../src/usage.ts";
import { arrivedIn, arriveIn, WAKE_ENTRY, wakeMarker, wakes, Wakes } from "../src/wakes.ts";
import { createWakeRunner, finishRunIn, type RunTicket } from "../src/wakeupruns.ts";
import { saveWakeup, turnOffWakeup } from "../src/wakeuprequests.ts";
import { defineWakeKind, disallowWakeups, saveWakeupIn, shownOf, wakeKind, Wakeups, type WakeDraft, type WakeUp } from "../src/wakeups.ts";
import type { WorkSnapshot } from "../src/workeventdelta.ts";
import { registerWorkWakeKind, type WorkWakeSource } from "../src/workevents.ts";
import { lead, projectId, projectIn, scope, team, teamIn, withWakeStore } from "./wakefixtures.ts";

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

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, teamed = true) {
	try { await withWakeStore(async (store) => run(await setup(store, teamed))); }
	finally { mock.restoreAll(); }
}

async function setup(store: Parameters<Parameters<typeof withWakeStore>[0]>[0], teamed: boolean) {
	const { commit, read, preview, restart } = store;
	let now = at;
	mock.method(Date, "now", () => now);
	const ids = await commit(projectIn), id = teamed ? ids.current : ids.root;
	let library = (await read().snapshot(Library, context))!;
	const agents = (await read().snapshot(Agents, context))!.agents;
	if (teamed) { await commit((tx) => teamIn(tx, ids)); await preview(); }
	const host = { ready: Promise.resolve(), features: [], conversations: () => library.conversations,
		inbox: { list: () => [] }, agentChange: async () => ({}) } as unknown as Host;
	const logs: string[] = [], published: unknown[] = [], missedRuns: string[] = [];
	let spend = 0, launches = 0, fault = 0;
	const engine = { harness: read, context: () => context, library: () => library, agents: () => agents, busy: () => false,
		libraryChanged() {}, stateChanged() {}, overBudget: () => undefined,
		log: (...args: unknown[]) => logs.push(args.join(" ")), broadcast: (event: unknown) => published.push(event) } as unknown as Engine;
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
		}) }, (line) => logs.push(line), (tx, ticket, outcome, from, missed) => {
			if (missed !== undefined) missedRuns.push(ticket.runId);
			return finishRunIn(tx, ticket, outcome, from, missed);
		});
	};
	let runner = makeRunner();
	const reserve = async (wake: WakeUp, due?: number) => {
		const result = await runner.reserve({ ...wake, due });
		assert.ok(result.ok, JSON.stringify(result));
		return result.ticket;
	};
	return { ...store, id, boot, reserve, logs, published, missedRuns, setObservation,
		get runner() { return runner; }, get launches() { return launches; },
		spend: (value: number) => { spend = value; }, setTime: (value: number) => { now = value; },
		fault: (count: number) => { fault = count; }, moveBinding: () => { binding = "replacement-binding"; },
		async reopen() { await runner.stop(); await restart(); feature = wakes(host, engine); runner = makeRunner(); await runner.recover(); },
		async startFresh() {
			await projects(host, engine).start!();
			const { conversation } = await orchestrator(host, engine).handlers!["teams.startFresh"]!({ teamId: team, conversation: id, lead }, undefined as never) as { conversation: number };
			library = (await read().snapshot(Library, context))!;
			return conversation;
		},
		save: async (edits: Partial<WakeDraft> = {}) => (await commit((tx) => saveWakeupIn(tx, { ...draft, ...edits }))).wakeup,
		row: async (wake: WakeUp) => (await read().snapshot(Wakeups, context))!.items[wake.id]!,
		seen: async (wake: WakeUp) => (await read().snapshot(CheckSeen, context))?.items[wake.id]?.workSeen,
		queue: async (to = id) => (await read().snapshot(Wakes, context))?.arrived[to] ?? [],
		limit: (max: number) => commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = max; }),
		dispatch: async (ticket: RunTicket) => { assert.deepEqual(await runner.dispatch(ticket), { ok: true }); return `wakeup:${ticket.id}:${ticket.runId}`; },
		entry: (key: string, to = id) => commit(async (tx) => {
			const found = await tx.submissionByRequest(chat(to), `wake:${to}:${key}`);
			return found && "entry" in found && found.entry !== undefined ? tx.entry(found.entry) : undefined;
		}),
		wakeEntries: (to = id) => commit(async (tx) => {
			const page = await tx.scanEntries({ conversationId: chat(to), order: "ascending" }, 100);
			assert.equal(page.next, undefined, "fixture checks every wake entry");
			return page.items.filter(({ kind }) => kind === WAKE_ENTRY);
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

const workMarker = (wake: WakeUp) => ({ kind: "wakeup", ref: wake.id, label: "work-list wake-up", ended: "fired" });
const issue = (number: number) => ({ kind: "issue" as const, number, title: "PRIVATE_ISSUE", body: "PRIVATE_BODY" });
const openedLine = (number: number) => `Item opened: ${list} #${number} (from unknown).`;

async function fillWorkCeiling(f: Awaited<ReturnType<typeof setup>>) {
	const wake = await f.save();
	await f.dispatch(await f.reserve(wake)); // Establish the quiet baseline; leave placement offline while the queue fills.
	const numbers = Array.from({ length: 50 }, (_, i) => 50 - i);
	const keys: string[] = [];
	for (const number of numbers) {
		// Count arrivals, not tuples: the first committed run carries two events.
		f.setObservation({ state: "complete", rows: number === 50 ? [issue(number), { kind: "pull", number }] : [issue(number)] });
		keys.push(await f.dispatch(await f.reserve(wake)));
		if (number === 2) {
			assert.equal((await f.queue()).length, 49);
			assert.equal((await f.row(wake)).on, true, "49 waiting still allow another run");
		}
	}
	const queued = await f.queue();
	assert.deepEqual(queued.map(({ key }) => key), keys);
	assert.equal(queued.flatMap(({ workEvents }) => workEvents ?? []).length, 51);
	const stopped = await f.row(wake);
	assert.equal(stopped.on, false);
	assert.equal(stopped.nextRunAt, null);
	assert.equal(stopped.offBecause, "50 work-list wakes are waiting: this wake-up was turned off until they are given.");
	assert.deepEqual(stopped.allowed, wake.allowed, "the ceiling does not revoke the waiting arrivals' approval");
	assert.deepEqual(await f.runner.reserve(wake), { ok: false, why: "off" }, "no 51st arrival can run");
	assert.deepEqual(await f.wakeEntries(), []);
	return { wake, numbers, keys, queued, stopped, reads: f.launches };
}

test("50 committed work arrivals turn the wake-up off and still drain in order after restart", () => fixture(async (f) => {
	const { wake, numbers, keys, queued, reads } = await fillWorkCeiling(f);
	await f.reopen();
	assert.deepEqual(await f.queue(), queued);
	await f.boot();
	const placed = (await until(() => f.entry(keys[0]!), Boolean, "all 50 committed arrivals drain in one wake"))!;
	assert.deepEqual(placed.data, { items: numbers.map(() => workMarker(wake)) });
	const batches = numbers.map((number) => number === 50
		? `${openedLine(number)}\nPull request opened: ${list} #50 (from unknown).` : openedLine(number));
	assert.equal(placed.model?.[0]?.content,
		`[pi² woke you: these 50 ended while you were not answering, oldest first.]\n\n${batches.join("\n\n---\n\n")}`);
	assert.deepEqual(await f.wakeEntries(), [placed]);
	assert.deepEqual(await f.queue(), []);
	assert.equal(f.launches, reads, "reopened placement does not poll the list");
	assert.doesNotMatch(JSON.stringify([queued, f.published, f.logs, placed]), /PRIVATE_/);
	await (await f.read().conversation(chat(f.id), context))!.abort(context);
}));

test("wakeups.turnOff revokes an already-off work wake at the 50-batch ceiling", () => fixture(async (f) => {
	const { wake, stopped, reads } = await fillWorkCeiling(f);
	const history = await f.read().snapshot(CheckSeen, context);
	const other = { key: "background:unrelated", kind: "background", ref: "unrelated", label: "background command", ended: "exited", text: "Unrelated result.", at } as const;
	await f.commit((tx) => arriveIn(tx, f.id, other));
	assert.deepEqual(await turnOffWakeup({ changeAndCancel: f.runner.changeAndCancel, putCardIn: () => assert.fail("turning off needs no card") },
		{ provePerson: () => true }, { id: wake.id }), {});
	const off = await f.row(wake);
	assert.equal(off.on, false);
	assert.equal(off.allowed, null);
	assert.equal(off.nextRunAt, null);
	assert.equal(off.revision, stopped.revision + 1);
	assert.equal(off.generation, stopped.generation + 1);
	assert.deepEqual(await f.queue(), [other], "explicit turn-off drops all 50 work batches, not unrelated arrivals");

	await f.reopen();
	assert.deepEqual(await f.row(wake), off);
	assert.deepEqual(await f.queue(), [other]);
	await f.boot();
	const placed = (await until(() => f.entry(other.key), Boolean, "placement still gives the unrelated arrival"))!;
	assert.deepEqual(await f.wakeEntries(), [placed]);
	assert.equal(placed.model?.[0]?.content, head + other.text);
	assert.deepEqual(await f.queue(), []);
	assert.deepEqual(await f.read().snapshot(CheckSeen, context), history);
	assert.equal(f.launches, reads);
	await (await f.read().conversation(chat(f.id), context))!.abort(context);
}));

for (const change of ["an explicit off save", "lifecycle disallow"] as const) {
	test(`${change} retires a held committed work batch across restart`, () => fixture(async (f) => {
		const wake = await f.save();
		await f.dispatch(await f.reserve(wake));
		await f.limit(5);
		f.setObservation(async () => { f.spend(10); return { state: "complete", rows: [issue(31)] }; });
		const key = await f.dispatch(await f.reserve(wake));
		const reads = f.launches;
		const other = { key: "background:unrelated", kind: "background", ref: "unrelated", label: "background command", ended: "exited", text: "Unrelated result." } as const;
		await f.commit((tx) => arriveIn(tx, f.id, other));
		await f.boot();
		const held = await until(f.queue, (queue) => queue.length === 2 && queue.every((item) => item.placementHold?.why === "limit"),
			"the committed work batch and unrelated arrival wait for the project limit");
		assert.deepEqual(held.map(({ key }) => key), [key, other.key]);
		assert.deepEqual(held[0]?.workEvents, [{ kind: "itemOpened", list, number: 31, author: "unknown" }]);
		assert.deepEqual((await f.seen(wake))?.opened, { issue: [[31, 31]], pull: [] });
		assert.deepEqual((await f.read().snapshot(slots, context))?.items, {}, "the work poll already committed");
		assert.deepEqual(await f.wakeEntries(), []);
		const on = await f.row(wake);
		assert.equal(on.on, true);
		assert.ok(on.allowed);

		const save = (on: boolean) => saveWakeup({ changeAndCancel: f.runner.changeAndCancel, putCardIn: () => assert.fail("a person's work-list save has no card") },
			{ provePerson: () => true }, { wakeup: { ...draft, id: wake.id, on } });
		if (change === "an explicit off save") assert.deepEqual(await save(false), { id: wake.id, asking: null });
		else await f.runner.changeAndCancel((tx) => disallowWakeups(tx, team, "Allow this wake-up again."));
		const off = await f.row(wake);
		assert.equal(off.on, false);
		assert.equal(off.allowed, null);
		assert.equal(off.nextRunAt, null);
		assert.ok(off.revision > on.revision);
		// Unlike the ceiling or a preview hold, a disable requiring fresh approval cannot give the old batch (§15.8).
		assert.deepEqual(await f.queue(), held.slice(1), "revocation retires only the old work batch");

		await f.reopen();
		assert.deepEqual(await f.row(wake), off);
		assert.deepEqual(await f.queue(), held.slice(1));
		f.spend(0);
		assert.deepEqual(await f.runner.reserve(off), { ok: false, why: "off" });
		await f.boot();
		const [placed] = await until(() => f.wakeEntries(), (entries) => entries.length > 0, "lifting the limit lets the unrelated arrival through");
		assert.deepEqual(placed?.data, { items: [{ kind: other.kind, ref: other.ref, label: other.label, ended: other.ended }] });
		assert.equal(placed?.model?.[0]?.content, head + other.text);
		assert.equal(await f.entry(key), undefined);
		await (await f.read().conversation(chat(f.id), context))!.abort(context);

		assert.deepEqual(await save(true), { id: wake.id, asking: null });
		assert.ok((await f.row(wake)).allowed, "an explicit new save authorizes only the new revision");
		await arrivedIn(f.id);
		assert.deepEqual(await f.queue(), []);
		assert.deepEqual(await f.wakeEntries(), [placed], "resuming placement and turning back on do not replay old work");
		assert.equal(f.launches, reads, "restart and placement do not poll the work list");
	}));
}

test("cancelOnly pauses work delivery without revoking its committed batch", () => fixture(async (f) => {
	const wake = await f.save();
	await f.dispatch(await f.reserve(wake)); // Establish the quiet baseline without starting placement.
	const observation = { state: "complete", rows: [issue(31)] } as const;
	f.setObservation(observation);
	const key = await f.dispatch(await f.reserve(wake));
	const [queued] = await f.queue();
	assert.equal(queued?.key, key);
	assert.deepEqual(queued.workEvents, [{ kind: "itemOpened", list, number: 31, author: "unknown" }]);
	const baseline = await f.seen(wake);
	assert.deepEqual(baseline, { opened: { issue: [[31, 31]], pull: [] }, labels: [] });

	const scheduled = await f.row(wake);
	assert.equal(scheduled.on, true);
	assert.ok(scheduled.allowed);
	const due = scheduled.nextRunAt;
	assert.ok(due !== null);
	f.setTime(due);
	const entered = deferred<AbortSignal>(), reply = deferred<WorkSnapshot>();
	f.setObservation(async (_bound, signal) => { entered.resolve(signal); return reply.promise; });
	const stale = await f.reserve(wake, due);
	const running = f.dispatch(stale);
	const resumedAt = due + 2 * wake.every * 60_000;
	const claimed = { ...scheduled, heldDue: due }, cancelled = { ...claimed, generation: stale.generation + 1 };
	try {
		const signal = await Promise.race([entered.promise, running.then(() => assert.fail("the old poll did not wait for its result"))]);
		const slot = (await f.read().snapshot(slots, context))?.items[wake.id];
		assert.ok(slot);
		assert.equal(slot.phase, "claimed");
		assert.deepEqual(slot.ticket, stale);
		assert.deepEqual(await f.row(wake), claimed);
		await f.runner.changeAndCancel(async (tx) => {
			(await tx.doc(Teams)).projects[projectId]!.teams[team]!.paused = { at: due, by: "person" };
			await disallowWakeups(tx, team, "Paused", { cancelOnly: true });
		});
		assert.equal(signal.aborted, true);
		assert.deepEqual(await f.row(wake), cancelled, "Pause changes only the generation");
		assert.deepEqual(await f.runner.reserve(wake), { ok: false, why: "paused" });
		await f.boot();
		const held = await until(f.queue, (items) => items[0]?.placementHold?.why === "paused", "the committed batch waits for Resume");
		assert.deepEqual(held, [{ ...queued, placementHold: { why: "paused", since: due, until: null } }]);
		assert.deepEqual(await f.wakeEntries(), []);
		assert.equal((await f.read().snapshot(Wakes, context))?.woken[f.id], undefined);

		f.setTime(resumedAt);
		await f.commit(async (tx) => { delete (await tx.doc(Teams)).projects[projectId]!.teams[team]!.paused; });
	} finally {
		// The source can return a complete snapshot after abort, even after the lead resumes.
		reply.resolve({ state: "complete", rows: [issue(31), issue(32)] });
		await running;
	}
	assert.deepEqual((await f.read().snapshot(slots, context))?.items, {});
	assert.deepEqual(await f.seen(wake), baseline, "the aborted observation cannot record #32");
	assert.deepEqual(await f.row(wake), cancelled, "the aborted observation did not spend the occurrence");
	await arrivedIn(f.id);
	const placed = (await until(() => f.entry(key), Boolean, "Resume gives the previously committed batch"))!;
	assert.deepEqual(placed.data, { items: [workMarker(wake)] });
	assert.equal(placed.model?.[0]?.content, head + openedLine(31));
	assert.equal(await f.entry(await running), undefined);
	assert.deepEqual(await f.queue(), []);
	assert.equal(f.launches, 3, "placement does not launch a poll");
	await (await f.read().conversation(chat(f.id), context))!.abort(context);

	f.setObservation(observation);
	await f.dispatch(await f.reserve(wake, due));
	assert.deepEqual((await f.row(wake)).lastRun, { at: resumedAt, outcome: "nothing" });
	assert.equal((await f.row(wake)).nextRunAt, resumedAt + wake.every * 60_000);
	assert.deepEqual(await f.runner.reserve({ ...wake, due }), { ok: false, why: "changed" });
	assert.equal(f.launches, 4, "only one timed poll retries after the hold");
	assert.deepEqual(f.missedRuns, [], "a held occurrence is not downtime");
	assert.deepEqual(await f.queue(), []);
	assert.deepEqual(await f.wakeEntries(), [placed]);
	assert.deepEqual((await f.read().snapshot(Wakes, context))?.woken[f.id], [resumedAt]);
}));

test("Start fresh moves only the held committed work arrival, without resetting history", () => fixture(async (f) => {
	const wake = await f.save();
	await f.dispatch(await f.reserve(wake));
	f.setObservation({ state: "complete", rows: [issue(70)] });
	const alreadyGiven = await f.dispatch(await f.reserve(wake));
	await f.boot();
	const oldEntry = (await until(() => f.entry(alreadyGiven), Boolean, "the earlier work arrival is already given"))!;
	assert.equal(oldEntry.model?.[0]?.content, head + openedLine(70));
	await (await f.read().conversation(chat(f.id), context))!.abort(context);

	await f.limit(5);
	f.setObservation(async () => { f.spend(10); return later; });
	const waiting = await f.dispatch(await f.reserve(wake));
	const held = (to: number) => until(() => f.queue(to), (queue) => queue[0]?.placementHold?.why === "limit",
		"the committed arrival waits for the project's limit");
	const oldQueue = await held(f.id);
	assert.deepEqual(oldQueue.map(({ key, text, workEvents }) => ({ key, text, workEvents })), [{ key: waiting, text: "", workEvents: events }]);
	assert.deepEqual((await f.read().snapshot(slots, context))?.items, {}, "the poll completed before Start fresh");
	const history = await f.read().snapshot(CheckSeen, context);
	assert.deepEqual(history?.items[wake.id]?.workSeen, {
		opened: { issue: [[31, 31], [70, 70]], pull: [[31, 31]] }, labels: ['["pull",31,"PRIVATE_LABEL_ID"]'],
	});
	const reads = f.launches;
	assert.deepEqual(await f.wakeEntries(), [oldEntry]);

	const fresh = await f.startFresh();
	assert.notEqual(fresh, f.id);
	assert.equal((await f.read().snapshot(Teams, context))?.projects[projectId]?.teams[team]?.conversation, fresh);
	const moved = await held(fresh);
	assert.deepEqual(moved.map(({ key, text, workEvents, placementHold }) => ({ key, text, workEvents, placementHold })),
		oldQueue.map(({ key, text, workEvents, placementHold }) => ({ key, text, workEvents, placementHold })));
	assert.deepEqual(await f.queue(), []);
	assert.deepEqual(await f.wakeEntries(fresh), [], "Start fresh does not bypass the hold or copy old entries");
	assert.deepEqual(await f.read().snapshot(CheckSeen, context), history);

	await f.reopen();
	assert.deepEqual(await f.queue(fresh), moved);
	assert.deepEqual(await f.read().snapshot(CheckSeen, context), history);
	f.spend(0);
	await f.boot();
	const placed = (await until(() => f.entry(waiting, fresh), Boolean, "restart gives the moved arrival to the fresh lead"))!;
	assert.deepEqual(placed.data, { items: [workMarker(wake)] });
	assert.equal(placed.model?.[0]?.content, `${head}Item opened: ${list} #31 (from outside).\nPull request opened: ${list} #31 (from collaborator).\nLabel added: ${list} #31 (from unknown).`);
	assert.deepEqual(await f.wakeEntries(fresh), [placed]);
	assert.deepEqual(await f.wakeEntries(), [oldEntry], "already-given work hasn't moved and nothing new was given to the old lead");
	assert.deepEqual((await f.read().snapshot(Wakes, context))?.arrived, {});
	assert.deepEqual(await f.read().snapshot(CheckSeen, context), history);
	assert.equal(f.launches, reads, "only placement ran during the move and restart");
	assert.equal((await f.read().snapshot(Teams, context))?.projects[projectId]?.teams[team]?.outsideTextIn, undefined);
	assert.doesNotMatch(JSON.stringify([f.published, f.logs, oldEntry, placed]), /PRIVATE_|workEvents/);
	await (await f.read().conversation(chat(fresh), context))!.abort(context);
}));

test("a noncanonical label key in SQLite cannot enqueue a false label addition or replace history", () => fixture(async (f) => {
	const wake = await f.save();
	f.setObservation({ state: "complete", rows: [{ ...issue(1), labels: [{ id: "L" }] }] });
	await f.dispatch(await f.reserve(wake));
	assert.deepEqual(await f.seen(wake), { opened: { issue: [[1, 1]], pull: [] }, labels: ['["issue",1,"L"]'] });
	assert.deepEqual(await f.queue(), [], "first complete poll is quiet");
	await f.commit(async (tx) => {
		const row = (await tx.doc(CheckSeen)).items[wake.id]!;
		assert.equal(row.revision, wake.revision);
		assert.equal(row.workBinding, wake.allowed!.binding);
		row.workSeen!.labels[0] = '["issue",1,"L"] ';
	});
	await f.reopen();
	const damaged = await f.read().snapshot(CheckSeen, context);
	assert.deepEqual(damaged?.items[wake.id]?.workSeen?.labels, ['["issue",1,"L"] ']);
	await f.dispatch(await f.reserve(wake));
	assert.deepEqual({ history: await f.read().snapshot(CheckSeen, context), queue: await f.queue(), run: (await f.row(wake)).lastRun }, {
		history: damaged, queue: [], run: { at, outcome: "failed", why: "The work list could not be read." },
	});
	assert.deepEqual(await f.wakeEntries(), []);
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
