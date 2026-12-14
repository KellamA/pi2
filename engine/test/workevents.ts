import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { CheckSeen } from "../src/checks.ts";
import type { Engine } from "../src/features.ts";
import { Projects } from "../src/projects.ts";
import { localWork, TeamWork } from "../src/teamwork.ts";
import { wireUsage } from "../src/usage.ts";
import { createWakeRunner, finishRunIn } from "../src/wakeupruns.ts";
import { defineWakeKind, saveWakeupIn, wakeKind, Wakeups, type WakeUp } from "../src/wakeups.ts";
import { wakes, Wakes } from "../src/wakes.ts";
import { Work } from "../src/work.ts";
import type { WorkEvent, WorkSnapshot, WorkWakeSpec } from "../src/workeventdelta.ts";
import { makeWorkWakeKind, registerWorkWakeKind, type WorkWakeSource } from "../src/workevents.ts";
import { lead, projectId, projectIn, scope, team, teamIn, withWakeStore } from "./wakefixtures.ts";

const list = `pi2:${team}`, github = "gh:example/project";
const localSpec: WorkWakeSpec = { list, events: ["itemOpened"] };
const gitSpec: WorkWakeSpec = { list: github, events: ["itemOpened"] };
const snapshot = (...numbers: number[]): WorkSnapshot => ({ state: "complete", rows: numbers.map((number) => ({ kind: "issue", number })) });
const issueHistory = (...issue: [number, number][]) => ({ issue, pull: [] });
const opened = (number: number): WorkEvent => ({ kind: "itemOpened", list: github, number, author: "unknown" });
const otherMemory = { commandDigest: "command-memory", toolSeen: { "tool-memory": 123 } };

assert.equal(wakeKind("work"), undefined, "importing does not register the kind");
registerWorkWakeKind();

async function setup({ commit, read, preview }: Parameters<Parameters<typeof withWakeStore>[0]>[0]) {
	const ids = await commit(projectIn);
	await commit((tx) => teamIn(tx, ids));
	await preview();
	wakes({} as never, { harness: read, context: () => context } as Engine);
	wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	const save = async (kind: string, spec: WorkWakeSpec, id?: string, title = "Do not deliver this title") => (await commit((tx) => saveWakeupIn(tx,
		{ ...scope, kind, spec, id, title, words: "Do not deliver these words", every: 5, on: true, tell: "fired" }))).wakeup;
	let rollback = false;
	const runner = () => createWakeRunner({ commit, snapshot: (token) => read().snapshot(token, context) }, () => {}, async (tx, ticket, outcome) => {
		const result = await finishRunIn(tx, ticket, outcome);
		if (rollback) { rollback = false; throw new Error("rollback after work completion"); }
		return result;
	}, () => 1000);
	let current = runner();
	return {
		ids, save, target: { ...scope, lead, conversationId: ids.current },
		async run(wake: WakeUp, fault = false) {
			const reservation = await current.reserve(wake);
			assert.ok(reservation.ok, JSON.stringify(reservation));
			rollback = fault;
			assert.deepEqual(await current.dispatch(reservation.ticket), { ok: true });
		},
		restartRunner() { current = runner(); },
		last: async (id: string) => (await read().snapshot(Wakeups, context))?.items[id]?.lastRun?.outcome,
		seen: async (id: string) => (await read().snapshot(CheckSeen, context))?.items[id],
	};
}

function standIn(name: string) {
	let digest = "bound-repository", read: WorkWakeSource["read"] = async () => snapshot(1);
	const kind = makeWorkWakeKind({
		async bindIn(_tx, spec) { assert.equal(spec.list, github); return { digest, handle: digest }; },
		read(bound, signal) { return read(bound, signal); },
	});
	let tuples: readonly WorkEvent[] | undefined;
	const registered = {
		...kind,
		async completeIn(...args: Parameters<NonNullable<typeof kind.completeIn>>) {
			const result = await kind.completeIn!(...args);
			if ("prepared" in result && "workEvents" in result.prepared) tuples = result.prepared.workEvents as readonly WorkEvent[];
			return result;
		},
	};
	defineWakeKind(name, registered);
	return { kind, name, tuples: () => tuples, move: () => { digest += "-new"; },
		set(value: WorkSnapshot | WorkWakeSource["read"]) { read = typeof value === "function" ? value : async () => value; } };
}

function barrier() {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => { release = resolve; });
	return { wait, release };
}

test("binding drift and pi² rejects PR/label", () => withWakeStore(async (store) => {
	const { commit, read } = store;
	const { ids, target, save, run, seen, last } = await setup(store);
	const kind = wakeKind("work")!;
	assert.equal(kind.isCheck, false);
	assert.equal(kind.carriesOutsideText, false);
	assert.equal(kind.markFoundIn, undefined);
	const wake = await save("work", localSpec);
	assert.equal(wake.allowed?.need, null);
	for (const event of ["pullOpened", "labelAdded"] as const) {
		await assert.rejects(save("work", { list, events: [event] }), /only on GitHub/);
		await assert.rejects(save("work", { list: "pi2:t-missing", events: [event] }), /this lead can read/);
	}
	await assert.rejects(commit((tx) => kind.binding(tx, localSpec, { ...target, lead: "another-lead" })), /this lead can read/);
	// Both backing documents are cold, even though both configured list ids can bind.
	await commit((tx) => teamIn(tx, ids, { list: "above" }));
	await assert.rejects(commit((tx) => kind.binding(tx, localSpec, target)), /this lead can read/);
	const topSpec = { ...localSpec, list: `pi2:${projectId}` };
	const inherited = await save("work", topSpec);
	assert.notEqual(inherited.allowed!.binding, wake.allowed!.binding);
	await run(inherited);
	await commit((tx) => teamIn(tx, ids));
	await run(wake);
	for (const row of [wake, inherited]) {
		assert.equal(await last(row.id), "failed");
		assert.equal(await seen(row.id), undefined);
	}
	assert.equal(await read().snapshot(CheckSeen, context), undefined);
	assert.equal(await read().snapshot(TeamWork, context), undefined, "no empty team backing document");
	assert.equal(await read().snapshot(Work, context), undefined, "no empty project backing document");
	assert.equal(await read().snapshot(Wakes, context), undefined, "the observing commit rolled back too");

	await commit(async (tx) => {
		const project = (await tx.doc(Projects)).projects[projectId]!;
		await localWork.applyIn(tx, { project, list, owner: team }, "file", null, { kind: "person" }, { title: "private", text: "private" });
	});
	await run(wake);
	assert.equal(await last(wake.id), "nothing");
	assert.deepEqual((await seen(wake.id))?.workSeen?.opened, issueHistory([1, 1]));
}));

test("complete work result preserves command/tool memory", () => withWakeStore(async (store) => {
	const { commit, read } = store;
	const { save, run, seen, last, target } = await setup(store);
	const source = standIn("work-coexistence");
	const wake = await save(source.name, gitSpec);
	await commit(async (tx) => { (await tx.doc(CheckSeen)).items[wake.id] = { revision: wake.revision, initialized: true, ...otherMemory }; });
	await run(wake);
	assert.deepEqual(source.tuples(), []);
	const events = ["itemOpened", "pullOpened", "labelAdded"] as const;
	const bind = (events: WorkWakeSpec["events"]) => commit((tx) => source.kind.binding(tx, { list: github, events }, target));
	assert.equal((await bind([...events])).digest, (await bind([...events].reverse())).digest);
	assert.notEqual((await bind([...events])).digest, wake.allowed!.binding);
	source.set(snapshot(1, 2));
	await run(wake);
	assert.deepEqual(source.tuples(), [opened(2)]);
	assert.deepEqual(await seen(wake.id), { revision: wake.revision, initialized: true, ...otherMemory,
		workBinding: wake.allowed!.binding, workSeen: { opened: issueHistory([1, 2]), labels: [] } });
	assert.equal(await last(wake.id), "nothing");
	assert.equal(await read().snapshot(Wakes, context), undefined, "no generic wake, title or words before P4");
	await commit((tx) => source.kind.resetIn!(tx, wake.id));
	assert.deepEqual(await seen(wake.id), { revision: wake.revision, initialized: true, ...otherMemory });
}));

test("SQLite restart/replay quiet; revision/binding resets", () => withWakeStore(async (store) => {
	const { commit, restart } = store;
	const { save, run, seen, target, restartRunner } = await setup(store);
	const source = standIn("work-restart");
	let wake = await save(source.name, gitSpec);
	await run(wake);
	const before = await seen(wake.id);
	await restart();
	restartRunner();
	source.set(snapshot());
	await run(wake);
	source.set(snapshot(1));
	await run(wake);
	assert.deepEqual(source.tuples(), []);
	assert.deepEqual(await seen(wake.id), before);

	wake = await save(source.name, gitSpec, wake.id, "New revision");
	assert.equal((await seen(wake.id))?.workSeen, undefined);
	source.set(snapshot(2));
	await run(wake);
	assert.deepEqual(source.tuples(), []);
	assert.deepEqual((await seen(wake.id))?.workSeen?.opened, issueHistory([2, 2]));

	// Emulate an approved rebind without a reset hook or revision bump: the stored stamp must still fence history.
	source.move();
	await commit(async (tx) => {
		const row = (await tx.doc(Wakeups)).items[wake.id]!;
		row.allowed!.binding = (await source.kind.binding(tx, gitSpec, target)).digest;
	});
	source.set(snapshot(3));
	await run(wake);
	assert.deepEqual(source.tuples(), []);
	assert.deepEqual((await seen(wake.id))?.workSeen?.opened, issueHistory([3, 3]));
}));

test("stale/aborted, partial/failed or rolled-back result never advances", () => withWakeStore(async (store) => {
	const { commit } = store;
	const { save, run, seen, last, target } = await setup(store);
	const source = standIn("work-incomplete");
	const wake = await save(source.name, gitSpec);
	await run(wake);
	const before = await seen(wake.id);
	for (const state of ["partial", "failed"] as const) {
		source.set({ state });
		await run(wake);
		assert.equal(await last(wake.id), "failed");
		assert.deepEqual(await seen(wake.id), before);
	}
	source.set(snapshot(1));
	await run(wake); // The runner turns off after three consecutive failures.
	source.set(snapshot(1, 2));
	await run(wake, true);
	assert.deepEqual(source.tuples(), [opened(2)], "the rolled-back commit staged a delta");
	assert.deepEqual(await seen(wake.id), before);
	assert.equal(await last(wake.id), "failed");

	const bound = await commit((tx) => source.kind.binding(tx, gitSpec, target));
	const ticket = { id: wake.id, revision: wake.revision, generation: wake.generation, runId: "outside-slot", binding: bound.digest };
	const signal = new AbortController(), reading = barrier(), release = barrier();
	source.set(async () => { reading.release(); await release.wait; return snapshot(1, 2); });
	const aborted = source.kind.run(ticket, bound, signal.signal);
	await reading.wait;
	signal.abort();
	release.release();
	assert.ok("failed" in await aborted);

	const late = new AbortController();
	const staged = await source.kind.run(ticket, bound, late.signal);
	assert.ok("found" in staged);
	assert.ok("failed" in await commit((tx) => source.kind.completeIn!(tx, { ...ticket, runId: "another-slot" }, staged)));
	await commit(async (tx) => {
		const completion = await source.kind.completeIn!(tx, ticket, staged);
		assert.ok("prepared" in completion);
		late.abort();
		assert.equal(completion.prepared.prove(bound), "unavailable");
	});
	// Change the ticket's generation during its read, without aborting: only the owner's commit can accept it.
	source.set(async () => {
		await commit(async (tx) => { (await tx.doc(Wakeups)).items[wake.id]!.generation++; });
		return snapshot(1, 2);
	});
	await run(wake);
	assert.deepEqual(await seen(wake.id), before);
}));

test("exact sparse opened history survives SQLite restart beyond the live bound", () => withWakeStore(async (store) => {
	const { save, run, seen, last, restartRunner } = await setup(store);
	const source = standIn("work-bound");
	const wake = await save(source.name, { ...gitSpec, events: ["itemOpened", "labelAdded"] });
	const numbers = Array.from({ length: 10_000 }, (_, i) => 2 * i + 2);
	source.set(snapshot(...numbers, 4)); // The live bound counts distinct keys.
	await run(wake);
	assert.equal(await last(wake.id), "nothing");
	assert.deepEqual(source.tuples(), []);
	source.set(snapshot(4, 20_002));
	await run(wake);
	assert.deepEqual(source.tuples(), [opened(20_002)]);
	const before = await seen(wake.id);
	const ranges = [...numbers, 20_002].map((n): [number, number] => [n, n]);
	assert.deepEqual(before?.workSeen, { opened: issueHistory(...ranges), labels: [] });
	await store.restart();
	restartRunner();
	assert.deepEqual(await seen(wake.id), before);

	source.set(snapshot(...numbers, 20_002));
	await run(wake);
	assert.equal(await last(wake.id), "failed");
	assert.deepEqual(await seen(wake.id), before);
	source.set(snapshot(2, 4, 20_002));
	await run(wake);
	assert.equal(await last(wake.id), "nothing");
	assert.deepEqual(source.tuples(), [], "reopened #2 used to be evicted");
	assert.deepEqual(await seen(wake.id), before);

	source.set(snapshot(2, 3, 7, 20_002));
	await run(wake);
	assert.deepEqual(source.tuples(), [opened(3), opened(7)], "lower holes are new, not inferred seen");
	const labelled: WorkSnapshot = { state: "complete", rows: [{ kind: "issue", number: 2, labels: [{ id: "L2" }] }] };
	const added: WorkEvent = { kind: "labelAdded", list: github, number: 2, author: "unknown" };
	source.set(labelled);
	await run(wake);
	assert.deepEqual(source.tuples(), [added]);
	assert.deepEqual((await seen(wake.id))?.workSeen?.labels, ['["issue",2,"L2"]']);
	await run(wake);
	assert.deepEqual(source.tuples(), []);
	source.set(snapshot(2));
	await run(wake);
	assert.deepEqual((await seen(wake.id))?.workSeen?.labels, []);
	source.set(labelled);
	await run(wake);
	assert.deepEqual(source.tuples(), [added], "a re-added label fires even on an old number");
}));
