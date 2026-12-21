// Isolated SQLite, fake command pipes and an in-memory variable store. No engine process or Keychain.
import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Tx } from "@earendil-works/pi-durable";
import { CheckSeen, commandWakeKind, registerCommandWakeKind } from "../src/checks.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { wireProjectSpend } from "../src/projectlimits.ts";
import { Agents, type AgentVariable } from "../src/state.ts";
import { Teams } from "../src/teams.ts";
import { wireUsage } from "../src/usage.ts";
import { prepareVariableValues, VariableValues, variables, variablesAccount, type VariableObjects } from "../src/variables.ts";
import { createWakeRunner, finishRunIn, type RunTicket } from "../src/wakeupruns.ts";
import { allowWakeup, askWakeupIn, saveWakeupIn, shownOf, wakeKind, Wakeups, type WakeUp, wireFoundSources } from "../src/wakeups.ts";
import { WAKE_NOTE, wakeNoteMarker, Wakes } from "../src/wakes.ts";
import { sourceRefusal } from "../src/watchers.ts";
import { lead, projectIn, scope, teamIn, withWakeStore } from "./wakefixtures.ts";

const denied = (why: string) => ({ ok: false, why });
const command = "printf stand-in";
const neverRun = () => assert.fail("The command must not start.");
class Pipes extends EventEmitter {
	stdout = new PassThrough();
	stderr = new PassThrough();
	unref() {}
	finish(stdout: string | Buffer, code = 0, stderr = "") {
		this.stdout.write(stdout);
		this.stderr.write(stderr);
		this.emit("exit", code);
		this.emit("close", code);
	}
}
function latch<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

assert.equal(wakeKind("command"), undefined, "import must not register the kind");
registerCommandWakeKind();
// No watcher feature starts here, so this process wires its real source check (15.9) itself, as that start does once its
// fences are in place: `tell: "found"` is then saved, asked and allowed through the same refusal as in the engine.
wireFoundSources((tx, teamId) => sourceRefusal(tx, teamId));

const Slots = defineDoc<{ items: Record<string, { ticket: RunTicket }> }>({
	kind: "pi2.wakeRunSlots", scope: "session", version: 1, initial: () => ({ items: {} }), checkpointWhen: () => true,
});
// The item named by the lead's id alone, as engines before #1756 kept it. Nothing here stamps it, so it proves nothing:
// it holds a decoy for every name of the profile, which no run, preparation or startup may read, take or change.
const oldAccount = variablesAccount(lead);
const OWNER = /^variables\/owner\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const privateValue = "only-in-stand-in-variable";
const nativeError = "private-native-diagnostic (only-in-stand-in-variable)";
/**
 * `profile`: the lead's variables in order, as its profile says before startup. `given`: the values the person gives
 * through the feature's own `variables.set`, after startup, so that they go to the lead's private item; a name the
 * profile marks set without one is shown as not set.
 */
function fixture(t: TestContext, run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, profile: AgentVariable[] = [], given: Record<string, string> = {}) {
	return withWakeStore(async (store) => {
		const f = await setup(t, store, profile, given);
		await run(f);
		f.decoyUntouched();
	});
}

async function setup(t: TestContext, store: Parameters<Parameters<typeof withWakeStore>[0]>[0], profile: AgentVariable[], given: Record<string, string>) {
	const home = mkdtempSync(join(process.env.PI2_SCRATCH ?? tmpdir(), "pi2-checkcompletion-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const folder = join(home, "folder"), alias = join(home, "effective");
	mkdirSync(folder);
	symlinkSync(folder, alias);
	const { commit, read } = store;
	const startUsage = () => wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	startUsage();
	wireProjectSpend(async () => 0);
	const ids = await commit(projectIn);
	await store.preview();
	await commit(async (tx) => {
		await teamIn(tx, ids, { folder: alias });
		// A name given below starts without a value, so that only the handler marks it set.
		(await tx.doc(Agents)).agents[lead]!.variables = profile.map(({ name, set }) => ({ name, set: set && !Object.hasOwn(given, name) }));
	});
	const decoy = Object.fromEntries(profile.map(({ name }) => [name, `old-account decoy for ${name}`]));
	const items = new Map<string, Record<string, unknown>>([[oldAccount, structuredClone(decoy)]]);
	const logs: unknown[] = [], reads: string[] = [];
	let readFails = false;
	const objects: VariableObjects = {
		async read(key) { reads.push(key); if (readFails) throw new Error(nativeError); return structuredClone(items.get(key)); },
		async write(key, item) { items.set(key, structuredClone(item) as Record<string, unknown>); },
		async delete(key) { items.delete(key); },
		exclusive: async (_key, change) => change(),
	};
	let agents: Awaited<ReturnType<typeof refresh>>;
	const refresh = async () => (await read().snapshot(Agents, context))!.agents;
	let feature: ReturnType<typeof variables>;
	async function startVariables() {
		agents = await refresh();
		feature = variables({} as Host, { harness: read, context: () => context, agents: () => agents, log: (...line: unknown[]) => logs.push(line) } as unknown as Engine, new VariableValues(objects));
		await feature.start!();
		await prepareVariableValues(lead, []); // Drain startup's reconciliation on the lead's own gate.
		agents = await refresh();
	}
	await startVariables();
	for (const [name, value] of Object.entries(given)) await feature!.handlers!["variables.set"]!({ agentId: lead, name, value });
	agents = await refresh();
	assert.deepEqual(agents[lead]?.variables, profile.map(({ name, set }) => ({ name, set: set && Object.hasOwn(given, name) })),
		"the profile keeps its order, and a name marked set with no value given is shown as not set");
	const owned = [...items.keys()].filter((key) => key !== oldAccount);
	assert.equal(owned.length, Object.keys(given).length === 0 ? 0 : 1, "given values go to one item of the lead's own");
	assert(owned.every((key) => OWNER.test(key)), "the lead's item is named by its private identity, never by its id");
	const ownAccount = () => {
		const [key, ...others] = [...items.keys()].filter((each) => each !== oldAccount);
		assert(key !== undefined && others.length === 0 && OWNER.test(key));
		return key;
	};
	const decoyUntouched = () => {
		assert.deepEqual(items.get(oldAccount), decoy, "the item named by the id alone is never rewritten or removed");
		assert(!reads.includes(oldAccount), "the item named by the id alone is never read without a stamp that could prove it");
	};
	decoyUntouched();
	let spawn: (child: Pipes, options: SpawnOptions) => void = neverRun;
	let invocations = 0;
	const spawnMock = t.mock.method(childProcess, "spawn", (file: string, args: string[], options: SpawnOptions) => {
		assert.equal(file, "/bin/sh");
		assert.deepEqual(args, ["-c", command]);
		assert(options.env && options.env !== process.env);
		invocations++;
		const pipes = new Pipes();
		spawn(pipes, options);
		return pipes as unknown as ChildProcess;
	});
	syncBuiltinESMExports();
	t.after(() => { spawnMock.mock.restore(); syncBuiltinESMExports(); });
	let partial = false, replay = false, rejectCompletion = false, afterClaim: (() => void) | undefined;
	let completionRead: { token: typeof CheckSeen | typeof Wakes; action: () => void } | undefined;
	let completion: Awaited<ReturnType<typeof finishRunIn>>;
	const runner = () => createWakeRunner({ snapshot: (token) => read().snapshot(token, context), async commit(fn) {
		const value = await commit(fn);
		if (value && typeof value === "object" && "generation" in value && "missed" in value) {
			afterClaim?.(); afterClaim = undefined;
		}
		return value;
	} }, (log) => logs.push(log), async (tx, ticket, outcome) => {
		if (partial && outcome.kind === "finished" && "found" in outcome.result) outcome.result.partial = true;
		const doc = tx.doc.bind(tx);
		const hook = completionRead && t.mock.method(tx, "doc", async (...args: unknown[]) => {
			const result = await Reflect.apply(doc, tx, args);
			if (completionRead && args[0] === completionRead.token) {
				const { action } = completionRead;
				completionRead = undefined;
				action();
			}
			return result;
		});
		try {
			completion = await finishRunIn(tx, ticket, outcome);
			if (rejectCompletion) throw new Error("private diagnostic after staging");
			if (replay) assert.equal(await finishRunIn(tx, ticket, outcome), undefined, "same live claim cannot complete twice");
		} finally { hook?.mock.restore(); }
		// Do not deliver the stored items to a model in this fixture.
		return completion && { ...completion, notify: undefined };
	});
	let r = runner();
	const draft = { ...scope, title: "Command", words: "Check now", kind: "command", every: 1, tell: "fired", on: true } as const;
	const rowIn = async (tx: Tx, id: string) => (await tx.doc(Wakeups)).items[id]!;
	const row = async (id: string) => (await read().snapshot(Wakeups, context))!.items[id]!;
	const edit = (id: string, change: (row: WakeUp) => void) => commit(async (tx) => change(await rowIn(tx, id)));
	async function save(when: "changed" | "nonempty", names: string[] = [], { id, found = false, title }: { id?: string; found?: boolean; title?: string } = {}) {
		const saved = await commit((tx) => saveWakeupIn(tx, { ...draft, id, title: title ?? draft.title, tell: found ? "found" : "fired", spec: { command, when, variables: names } }));
		const wake = await row(saved.wakeup.id);
		const card = { ...scope, id: `mock-card-${wake.revision}`, lead, wakeupId: wake.id, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding };
		await commit(async (tx) => {
			assert(await askWakeupIn(tx, wake.id, card, wake.revision));
			assert(await allowWakeup(tx, wake.id, card, wake.revision));
		});
		return { ...scope, id: wake.id, revision: wake.revision };
	}
	async function reserve(req: Awaited<ReturnType<typeof save>>) {
		const got = await r.reserve(req);
		assert(got.ok, JSON.stringify(got));
		return got.ticket;
	}
	function plan(stdout: Buffer | string, code = 0, stderr = "") { spawn = (child) => queueMicrotask(() => child.finish(stdout, code, stderr)); }
	async function finish(req: Awaited<ReturnType<typeof save>>, stdout: string | Buffer, code = 0, stderr = "") {
		plan(stdout, code, stderr);
		assert((await r.dispatch(await reserve(req))).ok);
		return row(req.id);
	}
	return { commit, read, ids, folder, alias, logs, reads, save, reserve, row, edit, plan, finish, ownAccount, decoyUntouched,
		runner: () => r, completion: () => completion, invocations: () => invocations, rejectCompletion: (value: boolean) => { rejectCompletion = value; },
		async restart() { await r.stop(); await store.restart(); startUsage(); await startVariables(); r = runner(); await r.recover(); },
		async set(name: string, value: string) { await feature.handlers!["variables.set"]!({ agentId: lead, name, value }); agents = await refresh(); },
		setReadFailure(value: boolean) { readFails = value; }, setPartial(value: boolean) { partial = value; }, setReplay(value: boolean) { replay = value; },
		atClaim(fn: () => void) { afterClaim = fn; }, onSpawn(fn: typeof spawn) { spawn = fn; },
		atCompletionRead(token: typeof CheckSeen | typeof Wakes, action: () => void) { completionRead = { token, action }; },
		slots: () => read().snapshot(Slots, context),
		seen: async (id: string) => (await read().snapshot(CheckSeen, context))?.items[id],
		arrivals: async () => (await read().snapshot(Wakes, context))?.arrived[ids.current] ?? [],
		mark: async () => (await read().snapshot(Teams, context))?.projects[scope.projectId]?.teams[scope.team]?.outsideTextIn,
	};
}

test("changed: first baseline, exact bytes before decoding, no stderr, persisted restart and an empty hit", (t) => fixture(t, async (f) => {
	const req = await f.save("changed", [], { found: true });
	assert.equal(await f.seen(req.id), undefined);
	const a = Buffer.from([0x80]), b = Buffer.from([0x81]);
	assert.equal(a.toString(), b.toString());
	assert.equal((await f.finish(req, a, 0, "private stderr")).lastRun?.outcome, "nothing");
	const first = await f.seen(req.id);
	assert.equal(first?.initialized, true);
	assert.match(first!.commandDigest!, /^[a-f0-9]{64}$/);
	assert.deepEqual(await f.arrivals(), []);
	assert.deepEqual(await f.mark(), undefined);
	await f.restart();
	assert.deepEqual(await f.seen(req.id), first);
	assert.equal((await f.finish(req, a, 0, "different private stderr")).lastRun?.outcome, "nothing");
	assert.deepEqual(await f.seen(req.id), first);
	const hit = await f.finish(req, b, 0, "another private stderr");
	assert.equal(hit.lastRun?.outcome, "found");
	assert.notEqual((await f.seen(req.id))?.commandDigest, first?.commandDigest);
	const [notice, ...otherNotices] = await f.arrivals();
	assert(notice?.find);
	assert.deepEqual(otherNotices, []);
	assert.deepEqual(hit.pending, [{ at: hit.lastRun!.at, text: b.toString(), run: notice.find }]);
	assert.deepEqual(await f.mark(), [f.ids.current]);
	const empty = await f.finish(req, "", 0, "only stderr");
	assert.equal(empty.lastRun?.outcome, "found");
	assert.equal(f.completion()?.found, 1);
	assert.deepEqual(empty.pending, hit.pending, "no fabricated stdout for the empty hit");
	assert.equal((await f.arrivals()).length, 2);
	assert((await f.arrivals()).every((item) => item.text === "Check now"));
	assert.equal((await f.finish(req, "")).lastRun?.outcome, "nothing");
	assert(!JSON.stringify({ empty, logs: f.logs }).includes("stderr"));
}));

test("nonempty: zero exit and nonblank stdout only; fired keeps just the allowed words", (t) => fixture(t, async (f) => {
	const req = await f.save("nonempty");
	assert.equal((await f.finish(req, " \t\n", 0, "not stdout")).lastRun?.outcome, "nothing");
	assert.equal((await f.finish(req, "not admitted", 1, "not admitted either")).lastRun?.why, "The command failed.");
	assert.equal((await f.finish(req, "first nonblank")).lastRun?.outcome, "found");
	const row = await f.finish(req, "first nonblank");
	assert.equal(row.lastRun?.outcome, "found", "nonempty is not a deduplicating mode");
	assert.deepEqual(row.pending, []);
	assert.deepEqual(await f.mark(), undefined, "fired does not carry stdout");
	assert.deepEqual((await f.arrivals()).map((item) => item.text), ["Check now", "Check now"]);
}));

test("failed, overflowing, partial, cancelled and stale results do not advance the live baseline", (t) => fixture(t, async (f) => {
	const req = await f.save("changed");
	await f.finish(req, "baseline");
	const baseline = await f.seen(req.id);
	assert.equal((await f.finish(req, "failed candidate", 1, "native marker")).lastRun?.why, "The command failed.");
	assert.deepEqual(await f.seen(req.id), baseline);
	assert.equal((await f.finish(req, "x".repeat(64 * 1024), 0, "y")).lastRun?.why, "The command output was too large.");
	assert.deepEqual(await f.seen(req.id), baseline);
	assert.equal((await f.finish(req, "baseline")).lastRun?.outcome, "nothing");
	f.setPartial(true);
	assert.equal((await f.finish(req, "partial candidate")).lastRun?.outcome, "failed");
	assert.deepEqual(await f.seen(req.id), baseline);
	f.setPartial(false);
	for (const cancel of [true, false]) {
		const entered = latch<Pipes>();
		f.onSpawn((child) => entered.resolve(child));
		const ticket = await f.reserve(req), pending = f.runner().dispatch(ticket);
		const child = await Promise.race([entered.promise, pending.then(() => assert.fail("No launch"))]);
		const changed = async (tx: Tx) => { (await tx.doc(Wakeups)).items[req.id]!.generation++; };
		if (cancel) {
			await f.runner().changeAndCancel(changed);
			assert(child.stdout.destroyed, "ticket cancellation reaches the process collector");
		} else await f.commit(changed); // Let a successful result reach the stale-completion fence itself.
		child.finish(cancel ? "cancelled candidate" : "stale candidate");
		await pending;
		assert.deepEqual(await f.seen(req.id), baseline);
		assert.deepEqual(await f.arrivals(), []);
	}
	assert.equal((await f.finish(req, "partial candidate")).lastRun?.outcome, "found", "a later complete read detects that change");
}));

test("binding and revision changes reset just the command slice; duplicate completion cannot queue twice", (t) => fixture(t, async (f) => {
	const slices = { toolSeen: { z: 19, a: 16 }, workSeen: { opened: ["14", "9"], labels: ["second", "first"] } };
	let req = await f.save("changed");
	await f.finish(req, "A");
	await f.commit(async (tx) => { Object.assign((await tx.doc(CheckSeen)).items[req.id]!, slices); });
	const otherBytes = async () => {
		const { toolSeen, workSeen } = (await f.seen(req.id))!;
		return JSON.stringify({ toolSeen, workSeen });
	};
	f.setReplay(true);
	assert.equal((await f.finish(req, "B")).found.length, 1);
	assert.equal((await f.arrivals()).length, 1);
	assert.equal(await otherBytes(), JSON.stringify(slices));
	const sameRevision = req.revision;
	renameSync(f.folder, `${f.folder}-old`);
	mkdirSync(f.folder);
	assert.deepEqual(await f.runner().reserve(req), denied("changed"));
	assert.equal((await f.row(req.id)).revision, sameRevision);
	assert.equal((await f.seen(req.id))?.commandDigest, undefined, "verified binding change clears at the same revision");
	assert.equal(await otherBytes(), JSON.stringify(slices));
	req = await f.save("changed", [], { id: req.id });
	assert.equal((await f.finish(req, "C")).lastRun?.outcome, "nothing");
	req = await f.save("changed", [], { id: req.id, title: "New title" });
	assert.equal((await f.seen(req.id))?.initialized, false, "revision change clears in the save commit");
	assert.equal((await f.finish(req, "D")).lastRun?.outcome, "nothing");
	assert.equal(await otherBytes(), JSON.stringify(slices));
}));

test("a verified binding change during the process clears the baseline without accepting stale output", (t) => fixture(t, async (f) => {
	const req = await f.save("changed");
	await f.finish(req, "baseline");
	const entered = latch<Pipes>();
	f.onSpawn((child) => entered.resolve(child));
	const pending = f.runner().dispatch(await f.reserve(req));
	const child = await Promise.race([entered.promise, pending.then(() => assert.fail("No launch"))]);
	renameSync(f.folder, `${f.folder}-old`);
	mkdirSync(f.folder);
	child.finish("now stale");
	await pending;
	assert.equal((await f.row(req.id)).lastRun?.why, "The check could not finish.");
	assert.equal((await f.seen(req.id))?.commandDigest, undefined);
	assert.deepEqual(await f.arrivals(), []);
	renameSync(f.folder, `${f.folder}-replacement`);
	renameSync(`${f.folder}-old`, f.folder);
	assert.equal((await f.finish(req, "new baseline in the old folder")).lastRun?.outcome, "nothing");
}));

test("recheck the folder after the binding read, including after a pending find's awaited mark", (t) => fixture(t, async (f) => {
	for (const found of [false, true]) {
		const req = await f.save("changed", [], { found });
		await f.finish(req, "baseline");
		const move = () => {
			renameSync(f.folder, `${f.folder}-old`);
			mkdirSync(f.folder);
		};
		const mark = commandWakeKind.markFoundIn;
		// Fired: the guarded queue read follows binding and CheckSeen. Found: let the real mark finish its reads and write first.
		const marked = found ? t.mock.method(commandWakeKind, "markFoundIn", async (...args: Parameters<typeof mark>) => {
			await mark(...args);
			assert((await args[0].doc(Teams)).projects[scope.projectId]?.teams[scope.team]?.outsideTextIn?.includes(f.ids.current));
			move();
		}) : undefined;
		if (!found) f.atCompletionRead(Wakes, move);
		const row = await f.finish(req, "must not stage");
		marked?.mock.restore();
		assert.equal(row.on, false);
		assert.equal(row.offBecause, "This wake-up has changed since it was allowed: allow it again.");
		assert.equal((await f.seen(req.id))?.commandDigest, undefined, "drift resets without accepting the output");
		assert.deepEqual(row.pending, []);
		assert.deepEqual(await f.arrivals(), []);
		assert.equal(await f.mark(), undefined, "a mark staged before the final proof must roll back");
		assert.deepEqual((await f.slots())?.items, {});
		rmSync(f.folder, { recursive: true });
		renameSync(`${f.folder}-old`, f.folder);
	}
}));

test("completion read faults spend the occurrence without changing a prepared baseline", (t) => fixture(t, async (f) => {
	const req = await f.save("changed");
	await f.finish(req, "baseline");
	const before = await f.seen(req.id);
	for (const token of [CheckSeen, Wakes]) {
		f.atCompletionRead(token, () => { throw new Error("private failed completion read"); });
		const row = await f.finish(req, "not admitted");
		assert.equal(row.lastRun?.why, "The check could not finish.");
		assert.deepEqual(await f.seen(req.id), before);
		assert.deepEqual(row.pending, []);
		assert.deepEqual(await f.arrivals(), []);
		assert.deepEqual((await f.slots())?.items, {});
		assert.deepEqual(f.logs, [], "guarded read faults do not fall back to a second write");
	}
}));

test("mark failure rolls back the baseline, pending find and arrival; the same hit can be observed later", (t) => fixture(t, async (f) => {
	const req = await f.save("changed", [], { found: true });
	await f.finish(req, "baseline");
	const baseline = await f.seen(req.id), mark = commandWakeKind.markFoundIn;
	const fault = t.mock.method(commandWakeKind, "markFoundIn", async (...args: Parameters<typeof mark>) => {
		await mark(...args);
		throw new Error("private aborted mark commit");
	});
	const failed = await f.finish(req, "candidate");
	assert.equal(failed.lastRun?.why, "The check could not finish.");
	assert.deepEqual(await f.seen(req.id), baseline);
	assert.deepEqual(await f.mark(), undefined);
	assert.deepEqual(failed.pending, []);
	assert.deepEqual(await f.arrivals(), []);
	fault.mock.restore();
	f.rejectCompletion(true);
	const rolledBack = await f.finish(req, "candidate");
	assert.deepEqual([rolledBack.pending, await f.mark(), await f.arrivals()], [[], undefined, []]);
	f.rejectCompletion(false);
	assert.equal((await f.finish(req, "candidate")).pending[0]?.text, "candidate");
	assert.deepEqual(await f.mark(), [f.ids.current]);
	assert.equal((await f.arrivals()).length, 1);
	assert(!JSON.stringify(f.logs).includes("private aborted mark commit"));
}));

test("pending ceiling uses bounded chunks and reports the parts that did not fit", (t) => fixture(t, async (f) => {
	const req = await f.save("nonempty", [], { found: true });
	await f.finish(req, "previous private find");
	await f.edit(req.id, (wake) => { wake.pending = Array(49).fill(wake.pending[0]); });
	f.setReplay(true);
	const row = await f.finish(req, "🙂".repeat(4_000));
	assert.equal(row.pending.length, 50);
	const last = row.pending.at(-1)!;
	assert.match(last.text, /^Part 1 of 3 of one find:\n/);
	assert(last.text.length <= 4_000);
	assert(last.text.endsWith("🙂"));
	assert.equal(last.at, row.lastRun?.at);
	assert.equal(f.completion()?.unqueued, 2);
	assert.equal(row.on, false);
	assert.equal(row.offBecause, `50 finds are waiting for ${lead}: it was turned off until they are given.`);
	assert.deepEqual(await f.mark(), [f.ids.current]);
	const notices = await f.arrivals();
	assert.deepEqual(notices.map(({ text }) => text), ["Check now", "Check now"]);
	assert.equal(notices[1]?.find?.key, last.run?.key, "split chunks keep the producing run's receipt");
	const conv = (await f.read().conversation(f.ids.current as unknown as ConversationId, context))!;
	const entries = await conv.entries({}, 100, undefined, context);
	assert.deepEqual(entries.items.filter((entry) => entry.kind === WAKE_NOTE).map((entry) => wakeNoteMarker(entry.data)),
		["pi² could not keep 2 find chunks.", row.offBecause]);
	assert(!JSON.stringify(f.logs).includes("previous private find"));
}));

test("a find completed after the claimed conversation changed cannot follow it", (t) => fixture(t, async (f) => {
	const req = await f.save("nonempty", [], { found: true });
	const entered = latch<Pipes>();
	f.onSpawn((child) => entered.resolve(child));
	const run = f.runner().dispatch(await f.reserve(req));
	const child = await Promise.race([entered.promise, run.then(() => assert.fail("No launch"))]);
	await f.commit((tx) => teamIn(tx, f.ids, { conversation: f.ids.earlier, earlier: [f.ids.current] }));
	child.finish("outside text for the old conversation");
	await run;
	assert.deepEqual((await f.row(req.id)).pending, []);
	assert.deepEqual((await f.read().snapshot(Wakes, context))?.arrived ?? {}, {});
	assert.equal(await f.mark(), undefined);
}));

test("selected values and revisions stay private; final proof is synchronous; secret-bearing read failure is fixed", (t) => fixture(t, async (f) => {
	const selected = ["SELECTED", "UNSET"];
	assert.equal(await prepareVariableValues(lead, selected), undefined, "the first preparation only stamps");
	const previousReads = f.reads.length;
	const req = await f.save("changed", selected);
	const ticket = await f.reserve(req);
	assert.equal(f.reads.length, previousReads, "save, Allow and reserve read only metadata");
	const rawRevision = (await prepareVariableValues(lead, selected))!.get(selected[0]!)!.revision;
	assert.match(rawRevision, /^[0-9a-f-]{36}$/);
	const stored = await f.row(req.id), slots = await f.slots();
	assert.equal(slots?.items[req.id]?.ticket.binding, ticket.binding);
	assert.equal(stored.allowed?.binding, ticket.binding);
	const account = f.ownAccount(), identity = account.slice("variables/owner/".length);
	const profile = (await f.read().snapshot(Agents, context))?.agents[lead];
	for (const [place, value] of [["ticket", ticket], ["slot", slots], ["wake-up", stored], ["profile", profile]] as const) {
		assert(!JSON.stringify(value).includes(rawRevision), `raw revision leaked in ${place}`);
		assert(!JSON.stringify(value).includes(identity), `private identity leaked in ${place}`);
	}
	const readsBeforeDispatch = f.reads.length;
	f.onSpawn((child, { env }) => {
		assert.deepEqual(Object.keys(env!).filter((name) => env![name] !== undefined).sort(), ["PATH", "SELECTED"]);
		assert.equal(env!.SELECTED, privateValue);
		queueMicrotask(() => child.finish("baseline"));
	});
	assert((await f.runner().dispatch(ticket)).ok);
	assert.deepEqual(f.reads.slice(readsBeforeDispatch), [account], "one selected-value snapshot and no final store read");
	const baseline = await f.seen(req.id), n = f.invocations();
	f.setReadFailure(true);
	const blocked = await f.runner().dispatch(await f.reserve(req));
	assert.deepEqual(blocked, denied("unavailable"));
	assert.deepEqual(await f.seen(req.id), baseline);
	assert.equal(f.invocations(), n);
	assert.deepEqual(f.logs, [`Wake-up ${req.id} could not be checked.`]);
	assert(!JSON.stringify([await f.row(req.id), baseline, blocked, f.logs]).includes(privateValue));
	assert(!JSON.stringify([await f.row(req.id), baseline, blocked, f.logs]).includes(identity));
	f.setReadFailure(false);
	f.atClaim(() => {
		// The claim has bound the old folder. A last-moment change to its alias must be caught before spawn.
		unlinkSync(f.alias);
		mkdirSync(`${f.folder}-replacement`);
		symlinkSync(`${f.folder}-replacement`, f.alias);
	});
	await f.runner().dispatch(await f.reserve(req));
	assert.equal(f.invocations(), n);
	assert.equal((await f.row(req.id)).on, false);
	assert.equal((await f.seen(req.id))?.commandDigest, undefined);
}, [{ name: "SELECTED", set: true }, { name: "UNSET", set: false }, { name: "UNSELECTED", set: true }],
{ SELECTED: privateValue, UNSELECTED: "not-for-the-command" }));

test("a selected variable write after preparation cannot rebind the ticket or inherit its baseline", (t) => fixture(t, async (f) => {
	const names = ["SELECTED"];
	assert.equal(await prepareVariableValues(lead, names), undefined);
	let req = await f.save("changed", names);
	await f.finish(req, "baseline");
	const starts = f.invocations(), prepare = commandWakeKind.prepareRun;
	const writing = t.mock.method(commandWakeKind, "prepareRun", async (...args: Parameters<typeof prepare>) => {
		const prepared = await prepare(...args);
		assert(prepared.ok);
		await f.set("SELECTED", privateValue); // Even setting the same value changes the approved revision.
		return prepared;
	});
	assert.deepEqual(await f.runner().dispatch(await f.reserve(req)), denied("changed"));
	assert.equal(f.invocations(), starts);
	assert.equal((await f.row(req.id)).on, false);
	assert.equal((await f.seen(req.id))?.commandDigest, undefined);
	writing.mock.restore();
	req = await f.save("changed", names, { id: req.id });
	assert.equal((await f.finish(req, "new baseline")).lastRun?.outcome, "nothing");
}, [{ name: "SELECTED", set: true }], { SELECTED: privateValue }));

test("the final synchronous revision proof refuses a writer queued just after the claim", (t) => fixture(t, async (f) => {
	const names = ["SELECTED"];
	assert.equal(await prepareVariableValues(lead, names), undefined);
	const req = await f.save("changed", names);
	await f.finish(req, "baseline");
	const starts = f.invocations();
	let writing: Promise<void> | undefined;
	f.atClaim(() => { writing = f.set("SELECTED", "replacement"); });
	await f.runner().dispatch(await f.reserve(req));
	assert(writing);
	await writing;
	assert.equal(f.invocations(), starts, "a preparation is not proof across an in-process variable write");
	assert.deepEqual(await f.arrivals(), []);
}, [{ name: "SELECTED", set: true }], { SELECTED: privateValue }));

for (const state of ["set", "unset", "missing"] as const) {
	test(`prototype-named selected variables at startup: ${state}`, (t) => {
		const names = ["constructor", "toString", "__proto__"];
		const profile = names.map((name) => ({ name, set: state !== "unset" }));
		const values = Object.fromEntries(names.map((name) => [name, `stand-in for ${name}`]));
		return fixture(t, async (f) => {
			const saved = await f.read().snapshot(Agents, context);
			assert.deepEqual(saved?.agents[lead]?.variables, names.map((name) => ({ name, set: state === "set" })));
			assert.equal(await prepareVariableValues(lead, names), undefined);
			const prepared = await prepareVariableValues(lead, names);
			assert.deepEqual([...prepared!].map(([name, each]) => [name, each.value]), names.map((name) => [name, state === "set" ? values[name] : undefined]));
			for (const name of names) {
				if (name === "__proto__") {
					await assert.rejects(f.save("nonempty", [name]), { message: "A command check cannot use a variable whose name begins with two underscores." });
					continue; // checkprocess.ts separately tests the runner's own reserved-prefix refusal.
				}
				const req = await f.save("nonempty", [name]);
				const n = f.invocations();
				f.onSpawn((child, { env }) => {
					assert.equal(Object.getPrototypeOf(env), null);
					assert.equal(Object.hasOwn(env!, name), state === "set");
					assert.equal(env![name], state === "set" ? values[name] : undefined);
					queueMicrotask(() => child.finish("found"));
				});
				const result = await f.runner().dispatch(await f.reserve(req));
				assert(result.ok);
				assert.equal(f.invocations(), n + 1);
			}
		}, profile, state === "set" ? values : {});
	});
}
