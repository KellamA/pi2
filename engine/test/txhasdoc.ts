// `tx.hasDoc()` (#1642, #1377; engine/scripts/patch-documents.ts): whether a session singleton, or a task singleton of
// exactly one task, exists, as stored or staged in the same transaction, without creating, allocating or retiring
// anything, and without reading the task: presence, not the task's liveness. A real SQLite session in a temporary
// folder, its storage wrapped only to count the ids it mints, the commits it stores, the documents it looks for and the
// tasks it reads, and to hold a commit in flight so that a later commit's lookup meets an earlier one admitted to the
// group and not yet published. No harness, engine, model or socket; the tasks are records no scheduler runs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createSession, defineDoc, defineDocFamily, defineTask, type Session, type Storage, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
// The class behind `Tx`, which the package does not export: its own declaration must carry `hasDoc` too.
import type { Transaction } from "../node_modules/@earendil-works/pi-durable/dist/session/transaction.js";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

type Same<A, B> = (<X>() => X extends A ? 1 : 2) extends (<X>() => X extends B ? 1 : 2) ? true : false;
const declared: [Same<Transaction["hasDoc"], Tx["hasDoc"]>, Same<ReturnType<Tx["hasDoc"]>, Promise<boolean>>] = [true, true];
assert.deepEqual(declared, [true, true]);

const home = mkdtempSync(join(tmpdir(), "pi2-txhasdoc-"));
const counts = { minted: 0, stored: 0, found: 0, tasks: 0 };
let held: Promise<void> | undefined;
let finding: Promise<void> | undefined;
/** The SQLite storage, counted, with `commit()` held while `held` is pending and `findDocument()` while `finding` is. */
async function storage(): Promise<Storage> {
	const inner = await openNodeSqliteStorage(join(home, "session.sqlite"));
	return new Proxy(inner, {
		get(target, name) {
			const value = Reflect.get(target, name, target) as unknown;
			if (typeof value !== "function") return value;
			const call = (...args: unknown[]) => (value as (...args: unknown[]) => unknown).apply(target, args);
			if (name === "mintId") return (...args: unknown[]) => (counts.minted++, call(...args));
			if (name === "findDocument") return async (...args: unknown[]) => { counts.found++; await finding; return call(...args); };
			if (name === "commit") return async (...args: unknown[]) => { counts.stored++; await held; return call(...args); };
			if (name === "task") return (...args: unknown[]) => (counts.tasks++, call(...args));
			return call;
		},
	});
}
let session: Session = createSession(await storage());
/** Closes the session and opens it again from the file, with nothing cached. */
const reopen = async () => { await session.close(context); session = createSession(await storage()); };
const commit = <T>(change: (tx: Tx) => Promise<T>) => session.commit(change, context);
const counted = () => ({ ...counts });
const turns = async (count = 20) => { for (let index = 0; index < count; index++) await new Promise((resolve) => setImmediate(resolve)); };

let kinds = 0;
const singleton = () => defineDoc<{ value: number }>({ kind: `test.hasDoc${++kinds}`, scope: "session", version: 1, initial: () => ({ value: 0 }), checkpointWhen: () => true });
/** A singleton stored with `value`. */
async function stored(value: number) {
	const token = singleton();
	await commit(async (tx) => { (await tx.doc(token)).value = value; });
	return token;
}
const valueOf = async (token: ReturnType<typeof singleton>) => (await session.snapshot(token, context))?.value;

try {
	// ---- A miss leaves the commit as it was

	const missing = singleton();
	let before = counted();
	assert.equal(await commit((tx) => tx.hasDoc(missing)), false);
	assert.deepEqual(counted(), { ...before, found: before.found + 1 }, "it read Storage once, minted no id and stored no commit");
	assert.equal(await valueOf(missing), undefined, "nothing was created");
	before = counted();
	assert.deepEqual(await commit(async (tx) => [await tx.hasDoc(missing), await tx.hasDoc(missing)]), [false, false]);
	assert.equal(counts.minted, before.minted, "asked twice, still nothing minted");
	assert.equal(counts.stored, before.stored, "and nothing stored");
	step("a missing singleton: false, with no id minted, nothing staged and no commit stored");

	// ---- Stored, and read again from the file

	const kept = await stored(7);
	assert.equal(await commit((tx) => tx.hasDoc(kept)), true, "from the Session's cache");
	await reopen();
	before = counted();
	assert.equal(await commit((tx) => tx.hasDoc(kept)), true, "from Storage after reopening");
	assert.equal(counts.found, before.found + 1, "read from Storage, with nothing cached");
	assert.equal(await commit((tx) => tx.hasDoc(missing)), false, "a miss stays a miss after reopening");
	assert.equal(counts.minted, before.minted);
	assert.equal(await valueOf(kept), 7, "the stored value is untouched");
	step("a stored singleton: true, and again after the session is opened afresh from the same file");

	// ---- The first write after a miss

	const first = singleton();
	assert.deepEqual(await commit(async (tx) => {
		const was = await tx.hasDoc(first);
		(await tx.doc(first)).value = 3;
		return [was, await tx.hasDoc(first)];
	}), [false, true]);
	assert.equal(await valueOf(first), 3, "the write after the miss is the one stored");
	assert.equal(await commit((tx) => tx.hasDoc(first)), true);
	step("a miss then a write in one commit: false before, true after, and the write is stored");

	// ---- Following what the transaction stages

	const shared = singleton();
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const draft = tx.doc(shared);
		const has = tx.hasDoc(shared);
		const [opened, found] = await Promise.all([draft, has]);
		opened.value = 4;
		return [found, opened === await tx.doc(shared)];
	}), [true, true], "it waits on the pending acquisition and takes no other");
	assert.equal(counts.minted, before.minted + 1, "one id, the acquisition's own");
	assert.equal(await valueOf(shared), 4);

	const overlapping = singleton();
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const lookups = [tx.hasDoc(overlapping), tx.hasDoc(overlapping)];
		const draft = tx.doc(overlapping);
		const found = await Promise.all(lookups);
		(await draft).value = 5;
		return found;
	}), [true, true], "two reads under way when the first write was staged follow it");
	assert.equal(counts.minted, before.minted + 1, "the write's id only");
	assert.equal(await valueOf(overlapping), 5);

	const retiredUnder = await stored(6);
	await reopen(); // so that the lookup reads Storage, rather than the cache at once
	assert.equal(await commit(async (tx) => {
		const lookup = tx.hasDoc(retiredUnder);
		await tx.retireDoc(retiredUnder);
		return lookup;
	}), false, "a read under way when a retirement was staged follows the retirement");
	assert.equal(await valueOf(retiredUnder), undefined);

	const retiredDraft = singleton();
	assert.equal(await commit(async (tx) => {
		const draft = tx.doc(retiredDraft);
		const lookup = tx.hasDoc(retiredDraft);
		await tx.retireDoc(retiredDraft);
		await draft;
		return lookup;
	}), false, "an acquisition retired while waited on is absent");
	step("what the transaction stages wins: a pending acquisition shared, overlapping reads following the first write and a retirement");

	// ---- Retirement, then a replacement

	const replaced = await stored(8);
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const seen = [await tx.hasDoc(replaced)];
		await tx.retireDoc(replaced);
		seen.push(await tx.hasDoc(replaced));
		const replacement = await tx.doc(replaced);
		seen.push(replacement.value === 0, await tx.hasDoc(replaced));
		replacement.value = 9;
		return seen;
	}), [true, false, true, true], "present, retired, then replaced with a fresh initial value");
	assert.equal(counts.minted, before.minted + 1, "the replacement's id");
	assert.equal(await valueOf(replaced), 9);
	assert.equal(await commit(async (tx) => { await tx.retireDoc(replaced); return tx.hasDoc(replaced); }), false);
	assert.equal(await commit((tx) => tx.hasDoc(replaced)), false, "retired in storage too");
	step("a retirement then a replacement in one commit: true, false, true; a retirement committed alone: false after");

	// ---- Rollback

	const rolledBack = singleton();
	before = counted();
	await assert.rejects(commit(async (tx) => {
		assert.equal(await tx.hasDoc(rolledBack), false);
		(await tx.doc(rolledBack)).value = 1;
		assert.equal(await tx.hasDoc(rolledBack), true);
		throw new Error("rolled back");
	}), /rolled back/);
	assert.equal(counts.stored, before.stored, "nothing reached Storage");
	assert.equal(await commit((tx) => tx.hasDoc(rolledBack)), false, "what a failed commit staged is gone");
	assert.equal(await valueOf(rolledBack), undefined);
	step("a commit that fails after staging leaves the singleton absent");

	// ---- What it refuses

	const inConversation = defineDoc<{ value: number }>({ kind: "test.conversationDoc", scope: "conversation", history: "latest", fork: "initial", version: 1, initial: () => ({ value: 0 }), checkpointWhen: () => true });
	const inTask = defineDoc<{ value: number }>({ kind: "test.taskDoc", scope: "task", version: 1, initial: () => ({ value: 0 }), checkpointWhen: () => true });
	const family = defineDocFamily<{ value: number }, number>({ kind: "test.family", scope: "session", family: true, version: 1, initial: (seed) => ({ value: seed }), checkpointWhen: () => true });
	const inTaskFamily = defineDocFamily<{ value: number }, number>({ kind: "test.taskFamily", scope: "task", family: true, version: 1, initial: (seed) => ({ value: seed }), checkpointWhen: () => true });
	before = counted();
	await commit(async (tx) => {
		// @ts-expect-error a conversation document is not a session or task singleton
		await assert.rejects(tx.hasDoc(inConversation, 1 as never), { name: "TypeError", message: /session or task singleton, not test\.conversationDoc/ });
		// @ts-expect-error a task document needs its task
		await assert.rejects(tx.hasDoc(inTask), { name: "TypeError", message: /takes test\.taskDoc with one positive safe-integer task ID/ });
		// @ts-expect-error nor a family member
		await assert.rejects(tx.hasDoc(family), { name: "TypeError", message: /not test\.family/ });
		// @ts-expect-error nor a task family's
		await assert.rejects(tx.hasDoc(inTaskFamily, 1 as TaskId), { name: "TypeError", message: /not test\.taskFamily/ });
		// @ts-expect-error a session singleton takes no key
		await assert.rejects(tx.hasDoc(kept, 1 as TaskId), { name: "TypeError", message: /takes test\.hasDoc\d+ alone/ });
		// @ts-expect-error nor anything else
		await assert.rejects(tx.hasDoc({}), TypeError);
		// @ts-expect-error nor nothing
		await assert.rejects(tx.hasDoc(undefined), TypeError);
	});
	assert.deepEqual(counted(), before, "refused before any read");
	step("a conversation, family or malformed token, or a session token with a key, is refused with a TypeError before anything is read");

	// ---- Settled transactions and escaped lookups

	let escaped: Tx | undefined;
	await commit(async (tx) => { escaped = tx; });
	await assert.rejects(escaped!.hasDoc(kept), /Transaction has settled/);
	for (const [ending, settles, refusal] of [
		["returns", async () => {}, /settled before its pending Tx operations/],
		["throws", async () => { throw new Error("callback failed"); }, /callback failed/],
	] as const) {
		// The read is held so that the lookup is still under way when the callback ends, as a slower disk would leave it.
		let release!: () => void;
		finding = new Promise((resolve) => { release = resolve; });
		let pending: Promise<boolean> | undefined;
		const failed = commit(async (tx) => {
			pending = tx.hasDoc(missing);
			pending.catch(() => {});
			return settles();
		});
		failed.catch(() => {});
		await turns();
		release();
		finding = undefined;
		await assert.rejects(failed, refusal, `the commit fails when its callback ${ending}`);
		await assert.rejects(pending!, /Transaction has settled/, `and the lookup it left rejects (${ending})`);
	}
	assert.equal(await valueOf(kept), 7);
	assert.equal(await valueOf(missing), undefined);
	step("a settled transaction refuses it; one the callback left behind fails the commit, settled or rejected, and rejects itself");

	// ---- An earlier commit admitted to the group and not yet published

	for (const [what, write, expected] of [
		["created", async (tx: Tx, token: ReturnType<typeof singleton>) => { (await tx.doc(token)).value = 1; }, true],
		["retired", (tx: Tx, token: ReturnType<typeof singleton>) => tx.retireDoc(token), false],
	] as const) {
		const token = what === "created" ? singleton() : await stored(2);
		let release!: () => void;
		held = new Promise((resolve) => { release = resolve; });
		const earlier = commit((tx) => write(tx, token));
		let started = false;
		let answer: boolean | undefined;
		const later = commit(async (tx) => { started = true; answer = await tx.hasDoc(token); return answer; });
		await turns();
		assert.equal(started, true, `the later commit runs while the earlier is stored (${what})`);
		assert.equal(answer, undefined, `and its lookup waits for the earlier one's publication (${what})`);
		release();
		held = undefined;
		await earlier;
		assert.equal(await later, expected, `then sees it ${what}`);
	}
	step("a lookup waits for an earlier commit of the group that writes the singleton, then sees it created or retired");

	// ==== Task singletons (#1377)

	const holder = defineTask({ name: "test.hasDoc-holder", version: 1, initial: () => ({ phase: "held" as const }),
		phases: { held: async () => assert.fail("the holder is not scheduled") }, abort: async () => assert.fail("the holder is not aborted") });
	const { id: conversationId } = await commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }));
	const newTask = () => commit((tx) => tx.createTask(holder, null, { ownership: { kind: "conversation" }, conversationId }));
	let taskKinds = 0;
	const taskSingleton = () => defineDoc<{ value: number }>({ kind: `test.taskHasDoc${++taskKinds}`, scope: "task", version: 1, initial: () => ({ value: 0 }), checkpointWhen: () => true });
	type TaskToken = ReturnType<typeof taskSingleton>;
	const taskValue = async (token: TaskToken, task: TaskId) => (await session.snapshot(token, task, context))?.value;
	/** A task singleton of `task` stored with `value`. */
	async function storedFor(task: TaskId, value: number, token = taskSingleton()) {
		await commit(async (tx) => { (await tx.doc(token, task)).value = value; });
		return token;
	}
	const finish = async (task: TaskId) => {
		// A terminal record keeps no memos.
		const { memos: _memos, ...record } = (await commit((tx) => tx.task(task)))!;
		return (tx: Tx) => (tx as Tx & Pick<Transaction, "setTask">).setTask({ ...record, state: { status: "terminal", outcome: { status: "completed", result: null } } });
	};
	const taskA = await newTask();
	const taskB = await newTask();
	const unknownTask = Number.MAX_SAFE_INTEGER as TaskId;

	// ---- A miss, for a live task or none, creates nothing and reads no task

	const taskMissing = taskSingleton();
	before = counted();
	assert.deepEqual(await commit(async (tx) => [await tx.hasDoc(taskMissing, taskA), await tx.hasDoc(taskMissing, unknownTask), await tx.hasDoc(taskMissing, taskA)]), [false, false, false]);
	assert.deepEqual(counted(), { ...before, found: before.found + 3 }, "three lookups in Storage, no task read, no id minted and no commit stored");
	assert.equal(await taskValue(taskMissing, taskA), undefined, "nothing was created");
	step("a missing task singleton: false for a live task and for one that does not exist, with no task read, id or commit");

	// ---- Stored, for exactly its task

	const ofA = await storedFor(taskA, 11);
	before = counted();
	assert.deepEqual(await commit(async (tx) => [await tx.hasDoc(ofA, taskA), await tx.hasDoc(ofA, taskB), await tx.hasDoc(taskMissing, taskA)]), [true, false, false]);
	assert.equal(counts.tasks, before.tasks, "no task read");
	await reopen();
	before = counted();
	assert.deepEqual(await commit(async (tx) => [await tx.hasDoc(ofA, taskA), await tx.hasDoc(ofA, taskB)]), [true, false], "and from Storage after reopening");
	assert.deepEqual(counted(), { ...before, found: before.found + 2 }, "read from Storage, with nothing cached, and no task read");
	assert.equal(await taskValue(ofA, taskA), 11, "the stored value is untouched");
	assert.equal(await taskValue(ofA, taskB), undefined, "and the other task's still absent");
	assert.equal(await commit((tx) => tx.hasDoc(kept)), true, "a session singleton still answers as before");
	step("a stored task singleton: true for its task only, false for another task or kind, and again after reopening");

	// ---- What the transaction stages wins

	const firstForB = taskSingleton();
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const was = await tx.hasDoc(firstForB, taskB);
		const lookups = [tx.hasDoc(firstForB, taskB), tx.hasDoc(firstForB, taskB)];
		const draft = tx.doc(firstForB, taskB);
		const found = await Promise.all(lookups);
		(await draft).value = 12;
		return [was, ...found, await tx.hasDoc(firstForB, taskB), await tx.hasDoc(firstForB, taskA)];
	}), [false, true, true, true, false], "a miss, then lookups under way when the write was staged follow it, for its task alone");
	assert.equal(counts.minted, before.minted + 1, "the write's id only");
	assert.equal(await taskValue(firstForB, taskB), 12);
	assert.equal(await taskValue(firstForB, taskA), undefined);

	const replacedForA = await storedFor(taskA, 13);
	await reopen(); // so that the first lookup reads Storage, rather than the cache at once
	assert.deepEqual(await commit(async (tx) => {
		const under = tx.hasDoc(replacedForA, taskA);
		await tx.retireDoc(replacedForA, taskA);
		const seen = [await under, await tx.hasDoc(replacedForA, taskA)];
		const replacement = await tx.doc(replacedForA, taskA);
		seen.push(replacement.value === 0, await tx.hasDoc(replacedForA, taskA));
		await tx.retireDoc(replacedForA, taskA);
		seen.push(await tx.hasDoc(replacedForA, taskA));
		return seen;
	}), [false, false, true, true, false], "a read under way follows a retirement; a replacement is present, retired again absent");
	assert.equal(await taskValue(replacedForA, taskA), undefined);
	assert.equal(await commit((tx) => tx.hasDoc(replacedForA, taskA)), false, "retired in storage too");
	assert.equal(await commit((tx) => tx.hasDoc(firstForB, taskB)), true, "the other task's document is untouched");
	step("what the transaction stages wins for a task singleton: overlapping reads follow a write or a retirement, of its own task only");

	// ---- Refusals the caller catches leave the commit as it was

	before = counted();
	assert.equal(await commit(async (tx) => {
		for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, "1", null] as unknown as TaskId[]) {
			await assert.rejects(tx.hasDoc(taskMissing, id), { name: "TypeError", message: /one positive safe-integer task ID/ });
		}
		// @ts-expect-error one task id, no key after it
		await assert.rejects(tx.hasDoc(taskMissing, taskA, "key"), { name: "TypeError", message: /one positive safe-integer task ID/ });
		return tx.hasDoc(taskMissing, taskA);
	}), false, "the commit carries on after the caught refusals");
	assert.deepEqual(counted(), { ...before, found: before.found + 1 }, "only the well-formed lookup read anything");
	assert.equal(await taskValue(taskMissing, taskA), undefined, "and nothing was created");
	step("a malformed or missing task id, or an extra key, is refused with a TypeError the caller can catch, creating and reading nothing");

	// ---- A finished owner

	const taskC = await newTask();
	const ofC = await storedFor(taskC, 14);
	const finishC = await finish(taskC);
	before = counted();
	await commit(async (tx) => {
		finishC(tx);
		await assert.rejects(tx.doc(ofC, taskC), new RegExp(`^Error: Task ${taskC} is terminal$`));
		await assert.rejects(tx.hasDoc(ofC, taskC), new RegExp(`^Error: Task ${taskC} is terminal$`), "refused as doc() refuses");
		await assert.rejects(tx.hasDoc(taskMissing, taskC), new RegExp(`Task ${taskC} is terminal`), "present or not");
		assert.equal(await tx.hasDoc(ofA, taskA), true, "another task's singleton still answers");
	});
	assert.equal(counts.minted, before.minted, "nothing created");
	assert.equal(await taskValue(ofC, taskC), undefined, "the terminal commit retired the task's document");
	before = counted();
	assert.deepEqual(await commit(async (tx) => [await tx.hasDoc(ofC, taskC), await tx.hasDoc(taskMissing, taskC)]), [false, false], "a task terminal in Storage is a miss, not a refusal");
	assert.equal(counts.tasks, before.tasks, "its task was not read");

	// The terminal write staged while the lookup is under way: in the read, and in an acquisition another call made.
	for (const where of ["read", "acquisition"] as const) {
		const task = await newTask();
		const token = await storedFor(task, 15);
		const finishing = await finish(task);
		await reopen(); // so that the read, or the acquisition's load, reaches Storage
		let release!: () => void;
		finding = new Promise((resolve) => { release = resolve; });
		const committed = commit(async (tx) => {
			const draft = where === "acquisition" ? tx.doc(token, task) : undefined;
			const lookup = tx.hasDoc(token, task);
			lookup.catch(() => {});
			await turns();
			finishing(tx);
			release();
			await assert.rejects(lookup, new RegExp(`^Error: Task ${task} is terminal$`), `the terminal write overlapped the ${where}`);
			await draft;
		});
		await committed;
		finding = undefined;
		assert.equal(await commit((tx) => tx.hasDoc(token, task)), false, `and once committed, a miss (${where})`);
	}
	step("a finished owner: refused as doc() refuses when staged here, before or during the lookup; a miss once terminal in Storage");

	// ---- An earlier commit admitted to the group and not yet published

	const taskD = await newTask();
	const taskE = await newTask();
	for (const [what, task, write, expected] of [
		["created", taskA, async (tx: Tx, token: TaskToken, id: TaskId) => { (await tx.doc(token, id)).value = 1; }, true],
		["retired", taskD, (tx: Tx, token: TaskToken, id: TaskId) => tx.retireDoc(token, id), false],
		["retired with its finished task", taskE, undefined, false],
	] as const) {
		const token = what === "created" ? taskSingleton() : await storedFor(task, 2);
		const finishing = write === undefined ? await finish(task) : undefined;
		let release!: () => void;
		held = new Promise((resolve) => { release = resolve; });
		const earlier = commit(async (tx) => { if (finishing !== undefined) finishing(tx); else await write!(tx, token, task); });
		let started = false;
		let answer: boolean | undefined;
		const later = commit(async (tx) => { started = true; answer = await tx.hasDoc(token, task); return answer; });
		await turns();
		assert.equal(started, true, `the later commit runs while the earlier is stored (${what})`);
		assert.equal(answer, undefined, `and its lookup waits for the earlier one's publication (${what})`);
		release();
		held = undefined;
		await earlier;
		assert.equal(await later, expected, `then sees it ${what}`);
	}
	step("a task singleton's lookup waits for an earlier commit of the group that creates, retires or finishes it, then sees it");

	// ---- Tracked like every other operation

	let escapedTx: Tx | undefined;
	await commit(async (tx) => { escapedTx = tx; });
	await assert.rejects(escapedTx!.hasDoc(ofA, taskA), /Transaction has settled/);
	{
		let release!: () => void;
		finding = new Promise((resolve) => { release = resolve; });
		let pending: Promise<boolean> | undefined;
		const failed = commit(async (tx) => { pending = tx.hasDoc(taskMissing, taskA); pending.catch(() => {}); });
		failed.catch(() => {});
		await turns();
		release();
		finding = undefined;
		await assert.rejects(failed, /settled before its pending Tx operations/);
		await assert.rejects(pending!, /Transaction has settled/);
	}
	assert.equal(await taskValue(ofA, taskA), 11);
	assert.equal(await taskValue(taskMissing, taskA), undefined);
	step("a task singleton's lookup is tracked: refused once settled, and one left behind fails its commit");
} finally {
	try { await session.close(context); }
	finally { rmSync(home, { recursive: true, force: true }); }
}
