// `tx.hasDoc()` (#1642, #1377; engine/scripts/patch-documents.ts): whether a session singleton, or a task singleton of
// exactly one task, exists, as stored or staged in the same transaction, without creating, allocating or retiring
// anything, and without reading the task: presence, not the task's liveness. A real SQLite session in a temporary
// folder, its storage wrapped only to count the ids it mints, the commits it stores, the documents it looks for and the
// tasks it reads, and to hold a commit in flight so that a later commit's lookup meets an earlier one admitted to the
// group and not yet published. No harness, engine, model or socket; the tasks are records no scheduler runs. Then
// `tx.existingDoc()` (#1377), which takes the same arguments and answers with the draft `doc()` gives, only for one that
// exists, without creating, retiring or migrating anything. Last `tx.sameVersionDoc()` (#1383), `existingDoc()` for a
// session singleton with one stored, cached or staged at another version a miss rather than a refusal, checked against
// what SQLite holds, read beside the Session; Storage's own read failures, injected, are passed on, never a miss. Then
// `tx.existingDoc(token, conversationId)` (#1384), a conversation singleton of exactly one conversation: absent, stored,
// at another version, staged, copied by a fork of the same transaction, rolled back and behind an unpublished commit,
// checked against SQLite, with no conversation read; and the arguments it refuses.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import { createSession, defineDoc, defineDocFamily, defineTask, SessionFailed, StorageRequestError, type ConversationDocToken, type ConversationId, type Session, type Storage, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
// The class behind `Tx`, which the package does not export: its own declaration must carry `hasDoc` too.
import type { Transaction } from "../node_modules/@earendil-works/pi-durable/dist/session/transaction.js";

function step(name: string): void {
	console.log(`ok  ${name}`);
}

type Same<A, B> = (<X>() => X extends A ? 1 : 2) extends (<X>() => X extends B ? 1 : 2) ? true : false;
const declared: [Same<Transaction["hasDoc"], Tx["hasDoc"]>, Same<ReturnType<Tx["hasDoc"]>, Promise<boolean>>, Same<Transaction["existingDoc"], Tx["existingDoc"]>,
	Same<Transaction["sameVersionDoc"], Tx["sameVersionDoc"]>] = [true, true, true, true];
assert.deepEqual(declared, [true, true, true, true]);
// The conversation overload (#1384), as the installed declarations have it.
const conversationOverload: (tx: Tx, token: ConversationDocToken<{ value: number }>, id: ConversationId) => Promise<Draft<{ value: number }> | undefined> =
	(tx, token, id) => tx.existingDoc(token, id);
void conversationOverload;

const home = mkdtempSync(join(tmpdir(), "pi2-txhasdoc-"));
const counts = { minted: 0, stored: 0, found: 0, tasks: 0 };
/** Conversations read from Storage, apart from `counts`, which the sections before #1384's compare whole. */
let conversationReads = 0;
let held: Promise<void> | undefined;
let finding: Promise<void> | undefined;
/** A read of Storage's that fails, as a disk or the database would, while set. */
let fault: { method: "findDocument" | "document"; error: Error } | undefined;
/** The SQLite storage the Session last opened, unwrapped and uncounted: what is committed, read beside the Session. */
let backing!: Storage;
/** The SQLite storage, counted, with `commit()` held while `held` is pending and `findDocument()` while `finding` is. */
async function storage(): Promise<Storage> {
	const inner = await openNodeSqliteStorage(join(home, "session.sqlite"));
	backing = inner;
	return new Proxy(inner, {
		get(target, name) {
			const value = Reflect.get(target, name, target) as unknown;
			if (typeof value !== "function") return value;
			const call = (...args: unknown[]) => (value as (...args: unknown[]) => unknown).apply(target, args);
			if (name === "mintId") return (...args: unknown[]) => (counts.minted++, call(...args));
			if (name === "findDocument") return async (...args: unknown[]) => { counts.found++; await finding; if (fault?.method === name) throw fault.error; return call(...args); };
			if (name === "document") return async (...args: unknown[]) => { if (fault?.method === name) throw fault.error; return call(...args); };
			if (name === "commit") return async (...args: unknown[]) => { counts.stored++; await held; return call(...args); };
			if (name === "task") return (...args: unknown[]) => (counts.tasks++, call(...args));
			if (name === "conversation") return (...args: unknown[]) => (conversationReads++, call(...args));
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

/**
 * Commits `write`, held in Storage (`held`), then a commit whose `lookup` meets it admitted to the group and not yet
 * published, and answers with what the lookup answered. Checks that the lookup was called while the earlier commit was
 * held, and settled only once it was released, having read nothing from Storage before. Nothing is timed: the lookup
 * says it was called through a gate of the test's own, and its settling records whether the release came first. The one
 * macrotask between is no guess at a duration: every microtask runs before it, so a lookup that did not wait at the key's
 * gate would have settled by then, or been counted reading Storage, which the guard calls synchronously.
 */
async function behindUnpublished<T>(what: string, write: (tx: Tx) => Promise<unknown>, lookup: (tx: Tx) => Promise<T>): Promise<T> {
	const storedBefore = counts.stored;
	let release!: () => void;
	held = new Promise((resolve) => { release = resolve; });
	const earlier = commit(write);
	let called!: (found: number) => void;
	const lookupCalled = new Promise<number>((resolve) => { called = resolve; });
	let released = false;
	let settledEarly: boolean | undefined;
	const later = commit((tx) => {
		const found = counts.found;
		const answer = lookup(tx);
		const settled = () => { settledEarly = !released; };
		answer.then(settled, settled);
		called(found);
		return answer;
	});
	try {
		const foundWhenCalled = await lookupCalled;
		await turns(1);
		assert.equal(counts.stored, storedBefore + 1, `the earlier commit is in Storage, held there (${what})`);
		assert.equal(settledEarly, undefined, `the lookup, called, waits for the earlier commit's publication (${what})`);
		assert.equal(counts.found, foundWhenCalled, `having read nothing from Storage (${what})`);
	} finally {
		// Released whatever the checks found, so that a failed one does not leave the Session's close waiting on it.
		released = true;
		release();
		held = undefined;
	}
	await earlier;
	const answer = await later;
	assert.equal(settledEarly, false, `it settled once the earlier commit was released (${what})`);
	return answer;
}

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
	const inConversationFamily = defineDocFamily<{ value: number }, number>({ kind: "test.conversationFamily", scope: "conversation", history: "latest", fork: "initial", family: true, version: 1, initial: (seed) => ({ value: seed }), checkpointWhen: () => true });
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
		assert.equal(await behindUnpublished(what, (tx) => write(tx, token), (tx) => tx.hasDoc(token)), expected, `then sees it ${what}`);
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

	// ==== tx.existingDoc() (#1377): the draft doc() gives, only for a singleton that exists

	const untouched = (from: typeof before, what: string) =>
		assert.deepEqual([counts.minted, counts.stored, counts.tasks], [from.minted, from.stored, from.tasks], `${what}: no id minted, commit stored or task read`);
	const existingMissing = singleton();
	before = counted();
	assert.deepEqual(await commit(async (tx) => [await tx.existingDoc(existingMissing), await tx.existingDoc(existingMissing), await tx.existingDoc(taskMissing, taskA)]), [undefined, undefined, undefined]);
	untouched(before, "misses");
	assert.equal(await valueOf(existingMissing), undefined, "nothing was created");

	for (const temperature of ["warm", "cold"] as const) {
		const token = await stored(20);
		if (temperature === "cold") await reopen();
		before = counted();
		assert.deepEqual(await commit(async (tx) => {
			const draft = await tx.existingDoc(token);
			return [draft?.value, draft === await tx.doc(token), draft === await tx.existingDoc(token), await tx.hasDoc(token)];
		}), [20, true, true, true], `the stored value, as the same draft doc() gives (${temperature})`);
		untouched(before, `a read alone (${temperature})`);
		if (temperature === "cold") assert.equal(counts.found, before.found + 1, "one lookup in Storage");
		await commit(async (tx) => { (await tx.existingDoc(token))!.value = 21; });
		assert.equal(counts.stored, before.stored + 1, `a change through it is stored (${temperature})`);
		assert.equal(counts.minted, before.minted);
		assert.equal(await valueOf(token), 21);
	}
	assert.deepEqual(await commit(async (tx) => [(await tx.existingDoc(ofA, taskA))?.value, await tx.existingDoc(ofA, taskB)]), [11, undefined], "a task singleton of exactly its task");
	step("existingDoc: undefined for a miss, the live draft for a stored singleton, warm or cold, writing nothing for a read");

	// ---- Another stored version is refused before it is migrated

	let migrations = 0;
	const versioned = (version: number) => defineDoc<{ value: number }>({ kind: "test.existingVersioned", scope: "session", version, initial: () => ({ value: 0 }),
		migrate: (value) => (migrations++, { value: (value.value as number) * 10 }), checkpointWhen: () => true });
	const [v1, v2] = [versioned(1), versioned(2)];
	await commit(async (tx) => { (await tx.doc(v1)).value = 3; });
	const olderStored = /is at version 1, not 2: Tx\.existingDoc\(\) does not migrate it/;
	for (const temperature of ["cold", "warm"] as const) {
		await reopen();
		if (temperature === "warm") assert.equal(await session.snapshot(v2, context).then((value) => value?.value), 30, "a snapshot caches the migrated value");
		const migrated = migrations;
		before = counted();
		assert.equal(await commit(async (tx) => {
			await assert.rejects(tx.existingDoc(v2), olderStored);
			return tx.hasDoc(v2);
		}), true, `the commit goes on after the refusal it caught (${temperature})`);
		untouched(before, `refused (${temperature})`);
		assert.equal(migrations, migrated, `nothing migrated (${temperature})`);
		assert.equal((await session.snapshot(v1, context))?.value, 3, `still stored at version 1 (${temperature})`);
	}
	assert.equal((await commit(async (tx) => (await tx.existingDoc(v1))?.value)), 3, "its own version opens");
	await commit(async (tx) => { await tx.doc(v2); }); // doc() migrates, and stores the migration
	await reopen();
	before = counted();
	await commit(async (tx) => {
		await assert.rejects(tx.existingDoc(v1), /is at version 2, not 1: Tx\.existingDoc\(\) does not migrate it/);
		assert.equal((await tx.existingDoc(v2))?.value, 30);
	});
	untouched(before, "a newer stored version");
	step("existingDoc refuses a singleton stored at another version, warm or cold, before migrating or writing it");

	// ---- What the transaction stages wins, and an acquisition's failure is its own

	const staged = singleton();
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const lookups = [tx.existingDoc(staged), tx.existingDoc(staged)];
		const draft = tx.doc(staged);
		const found = await Promise.all(lookups);
		const opened = await draft;
		opened.value = 22;
		return [found[0] === opened, found[1] === opened, await tx.existingDoc(staged) === opened];
	}), [true, true, true], "lookups under way when a write was staged follow it to its draft");
	assert.equal(counts.minted, before.minted + 1, "the write's id only");
	assert.equal(await valueOf(staged), 22);

	const concurrent = await stored(23);
	await reopen();
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const [first, second] = await Promise.all([tx.existingDoc(concurrent), tx.existingDoc(concurrent)]);
		return [first?.value, first === second, first === await tx.doc(concurrent)];
	}), [23, true, true], "two lookups at once open one draft");
	untouched(before, "opened twice and left unchanged");
	await reopen();
	assert.deepEqual(await commit(async (tx) => {
		const lookup = tx.existingDoc(concurrent);
		const draft = await tx.doc(concurrent);
		draft.value = 33;
		return [await lookup === draft, await tx.existingDoc(concurrent) === draft];
	}), [true, true], "a doc() staged while it read Storage is followed, not loaded again");
	assert.equal(await valueOf(concurrent), 33, "the Session's cache has the change");
	await reopen();
	assert.equal(await valueOf(concurrent), 33, "and so has Storage");

	const retiredExisting = await stored(24);
	await reopen();
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const under = tx.existingDoc(retiredExisting);
		await tx.retireDoc(retiredExisting);
		const seen: unknown[] = [await under, await tx.existingDoc(retiredExisting)];
		const replacement = await tx.doc(retiredExisting);
		seen.push(await tx.existingDoc(retiredExisting) === replacement, replacement.value);
		await tx.retireDoc(retiredExisting);
		seen.push(await tx.existingDoc(retiredExisting));
		return seen;
	}), [undefined, undefined, true, 0, undefined], "a read under way follows a retirement; a replacement is its draft; retired again, undefined");
	assert.equal(await valueOf(retiredExisting), undefined);

	const openedThenRetired = await stored(25);
	assert.deepEqual(await commit(async (tx) => {
		const draft = await tx.existingDoc(openedThenRetired);
		await tx.retireDoc(openedThenRetired);
		return [draft?.value, await tx.existingDoc(openedThenRetired), await tx.hasDoc(openedThenRetired)];
	}), [25, undefined, false], "what it opened, retired here, is gone");
	assert.equal(await valueOf(openedThenRetired), undefined);

	const neverOwned = taskSingleton();
	before = counted();
	await commit(async (tx) => {
		const draft = tx.doc(neverOwned, unknownTask);
		const lookup = tx.existingDoc(neverOwned, unknownTask);
		const failure = new RegExp(`^Error: Task ${unknownTask} does not exist$`);
		await assert.rejects(draft, failure);
		await assert.rejects(lookup, failure, "the failed acquisition's error, passed on");
		await assert.rejects(tx.existingDoc(neverOwned, unknownTask), failure, "and again once it has failed");
	});
	assert.equal(counts.minted, before.minted, "nothing minted");
	assert.equal(counts.stored, before.stored, "nothing stored");

	const rolledBackExisting = await stored(26);
	before = counted();
	await assert.rejects(commit(async (tx) => { (await tx.existingDoc(rolledBackExisting))!.value = 27; throw new Error("rolled back"); }), /rolled back/);
	assert.equal(counts.stored, before.stored, "nothing reached Storage");
	assert.equal(await valueOf(rolledBackExisting), 26);
	step("existingDoc follows writes, retirements and replacements staged here, shares one draft, and passes on a failed acquisition");

	// ---- Refusals, terminal owners and tracking

	before = counted();
	await commit(async (tx) => {
		// @ts-expect-error a conversation family member is not a singleton (#1384 takes conversation singletons)
		await assert.rejects(tx.existingDoc(inConversationFamily, 1 as ConversationId, "key"), { name: "TypeError", message: /^Tx\.existingDoc\(\) takes a session, conversation or task singleton, not test\.conversationFamily$/ });
		// @ts-expect-error nor a family member
		await assert.rejects(tx.existingDoc(family), { name: "TypeError", message: /not test\.family/ });
		// @ts-expect-error a session singleton takes no key
		await assert.rejects(tx.existingDoc(kept, 1 as TaskId), { name: "TypeError", message: /takes test\.hasDoc\d+ alone/ });
		for (const id of [undefined, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"] as unknown as TaskId[]) {
			await assert.rejects(id === undefined ? tx.existingDoc(inTask as never) : tx.existingDoc(taskMissing, id), { name: "TypeError", message: /one positive safe-integer task ID/ });
		}
		// @ts-expect-error nor anything else
		await assert.rejects(tx.existingDoc({}), TypeError);
	});
	assert.deepEqual(counted(), before, "refused before any read");

	const taskF = await newTask();
	const ofF = await storedFor(taskF, 28);
	const finishF = await finish(taskF);
	before = counted();
	await commit(async (tx) => {
		finishF(tx);
		await assert.rejects(tx.existingDoc(ofF, taskF), new RegExp(`^Error: Task ${taskF} is terminal$`), "refused as doc() refuses");
	});
	assert.equal(counts.minted, before.minted);
	assert.equal(await commit((tx) => tx.existingDoc(ofF, taskF)), undefined, "terminal in Storage: a miss");
	const taskG = await newTask();
	const ofG = await storedFor(taskG, 29);
	const finishG = await finish(taskG);
	await reopen();
	{
		let release!: () => void;
		finding = new Promise((resolve) => { release = resolve; });
		await commit(async (tx) => {
			const lookup = tx.existingDoc(ofG, taskG);
			lookup.catch(() => {});
			await turns();
			finishG(tx);
			release();
			await assert.rejects(lookup, new RegExp(`^Error: Task ${taskG} is terminal$`), "the terminal write overlapped the read");
		});
		finding = undefined;
	}
	assert.equal(await commit((tx) => tx.existingDoc(ofG, taskG)), undefined);

	const taskH = await newTask();
	for (const [what, token, write, expected] of [
		["created", singleton(), async (tx: Tx, token: ReturnType<typeof singleton>) => { (await tx.doc(token)).value = 30; }, 30],
		["retired", await stored(31), (tx: Tx, token: ReturnType<typeof singleton>) => tx.retireDoc(token), undefined],
		["retired with its finished task", await storedFor(taskH, 32), undefined, undefined],
	] as const) {
		const finishing = write === undefined ? await finish(taskH) : undefined;
		const open = (tx: Tx) => write === undefined ? tx.existingDoc(token, taskH) : tx.existingDoc(token as ReturnType<typeof singleton>);
		let release!: () => void;
		held = new Promise((resolve) => { release = resolve; });
		const earlier = commit(async (tx) => { if (finishing !== undefined) finishing(tx); else await write!(tx, token as ReturnType<typeof singleton>); });
		let answered = false;
		const later = commit(async (tx) => { const draft = await open(tx); answered = true; return draft?.value; });
		await turns();
		assert.equal(answered, false, `the lookup waits for the earlier commit's publication (${what})`);
		release();
		held = undefined;
		await earlier;
		assert.equal(await later, expected, `then sees it ${what}`);
	}

	let escapedExisting: Tx | undefined;
	await commit(async (tx) => { escapedExisting = tx; });
	await assert.rejects(escapedExisting!.existingDoc(kept), /Transaction has settled/);
	{
		let release!: () => void;
		finding = new Promise((resolve) => { release = resolve; });
		let pending: Promise<unknown> | undefined;
		const failed = commit(async (tx) => { pending = tx.existingDoc(existingMissing); pending.catch(() => {}); });
		failed.catch(() => {});
		await turns();
		release();
		finding = undefined;
		await assert.rejects(failed, /settled before its pending Tx operations/);
		await assert.rejects(pending!, /Transaction has settled/);
	}
	assert.equal(await valueOf(existingMissing), undefined);
	step("existingDoc refuses hasDoc's malformed inputs and a terminal owner, waits for an earlier commit of the group, and is tracked");

	// ==== tx.sameVersionDoc() (#1383): existingDoc() for a session singleton, with another version a miss

	let sameMigrations = 0;
	const sameVersioned = (kind: string, version: number) => defineDoc<{ value: number }>({ kind: `test.same.${kind}`, scope: "session", version,
		initial: () => ({ value: 0 }), migrate: (value) => (sameMigrations++, { value: (value.value as number) * 10 }), checkpointWhen: () => true });
	/** What SQLite holds for the session singleton `test.same.<kind>`, read beside the Session: incarnation, version, value. */
	const inSqlite = async (kind: string) => {
		const record = await backing.findDocument({ kind: `test.same.${kind}`, scope: { kind: "session" } }, "current", context);
		const found = record === undefined ? undefined : await backing.document(record.id, "current", context);
		return found === undefined ? undefined : { id: found.record.id, version: found.version, value: found.value };
	};
	/** `test.same.<kind>` stored at `version` with `value`: created at that version, so nothing migrated it. */
	const storedAt = async (kind: string, version: number, value: number) => {
		const token = sameVersioned(kind, version);
		await commit(async (tx) => { (await tx.doc(token)).value = value; });
		const found = await inSqlite(kind);
		assert.deepEqual([found?.version, found?.value], [version, { value }], `${kind} stored at version ${version}`);
		return found!;
	};
	/** A singleton beside the one asked about, which the same commit writes, to show the commit went on and was stored. */
	const beside = sameVersioned("beside", 1);
	let besideValue = 0;
	const writeBeside = async (tx: Tx) => { (await tx.doc(beside)).value = ++besideValue; };

	// ---- Absent, and its own version

	const sameMissing = sameVersioned("missing", 1);
	before = counted();
	assert.deepEqual(await commit(async (tx) => [await tx.sameVersionDoc(sameMissing), await tx.sameVersionDoc(sameMissing), await tx.hasDoc(sameMissing)]),
		[undefined, undefined, false]);
	untouched(before, "a miss");
	assert.equal(await inSqlite("missing"), undefined, "nothing in SQLite");

	for (const temperature of ["warm", "cold"] as const) {
		const kind = `own-${temperature}`;
		const token = sameVersioned(kind, 1);
		const was = await storedAt(kind, 1, 40);
		if (temperature === "cold") await reopen();
		before = counted();
		assert.deepEqual(await commit(async (tx) => {
			const draft = await tx.sameVersionDoc(token);
			return [draft?.value, draft === await tx.doc(token), draft === await tx.existingDoc(token), draft === await tx.sameVersionDoc(token)];
		}), [40, true, true, true], `its own version: the stored value, as the draft doc() gives (${temperature})`);
		untouched(before, `a read alone (${temperature})`);
		await commit(async (tx) => { (await tx.sameVersionDoc(token))!.value = 41; });
		assert.equal(counts.stored, before.stored + 1, `a change through it is stored (${temperature})`);
		assert.equal(counts.minted, before.minted);
		await reopen();
		assert.deepEqual(await inSqlite(kind), { ...was, value: { value: 41 } }, `in SQLite, the same incarnation at the same version (${temperature})`);
		assert.equal((await session.snapshot(token, context))?.value, 41);
	}
	step("sameVersionDoc: undefined for a miss, the live draft for its own version, warm or cold, and a change through it committed to SQLite");

	// ---- Another version, older or newer, is a miss: nothing migrated, cached, staged or stored, and the commit goes on

	const older = await storedAt("older", 1, 3);
	const [older1, older2] = [sameVersioned("older", 1), sameVersioned("older", 2)];
	const newer = await storedAt("newer", 2, 7);
	const [newer1, newer2] = [sameVersioned("newer", 1), sameVersioned("newer", 2)];
	for (const [what, token, kind, was, refusal] of [
		["older", older2, "older", older, /is at version 1, not 2: Tx\.existingDoc\(\) does not migrate it/],
		["newer", newer1, "newer", newer, /is at version 2, not 1: Tx\.existingDoc\(\) does not migrate it/],
	] as const) {
		for (const temperature of ["cold", "warm"] as const) {
			await reopen();
			// Warm: the Session's cache has it, migrated for the newer token when it is older, as a snapshot leaves it.
			if (temperature === "warm") await session.snapshot(what === "older" ? older2 : newer2, context);
			const migrated = sameMigrations;
			before = counted();
			const besideBefore = besideValue;
			// Storage lookups made by the reads of `token` alone, the write beside them left out.
			let lookups = 0;
			assert.deepEqual(await commit(async (tx) => {
				let from = counts.found;
				const seen = [await tx.sameVersionDoc(token), await tx.hasDoc(token)];
				lookups += counts.found - from;
				await writeBeside(tx);
				from = counts.found;
				seen.push(await tx.sameVersionDoc(token));
				await assert.rejects(tx.existingDoc(token), refusal, "existingDoc() still refuses it");
				lookups += counts.found - from;
				return seen;
			}), [undefined, true, undefined], `a miss, though present, and the commit goes on (${what}, ${temperature})`);
			assert.equal(lookups, temperature === "warm" ? 0 : 4, temperature === "warm"
				? `cached at another version: answered with no Storage lookup for it (${what})`
				: `not cached: each of the four reads looked it up in Storage (${what})`);
			assert.equal(sameMigrations, migrated, `nothing migrated (${what}, ${temperature})`);
			assert.deepEqual([counts.minted, counts.stored], [before.minted + (besideBefore === 0 ? 1 : 0), before.stored + 1], `only the write beside it stored (${what}, ${temperature})`);
			await reopen();
			assert.deepEqual(await inSqlite(kind), was, `untouched in SQLite (${what}, ${temperature})`);
			const written = await inSqlite("beside");
			assert.deepEqual([written?.version, written?.value], [1, { value: besideValue }], "the write beside it committed");
		}
	}
	// A cache another version's token migrated is no way in for either.
	await reopen();
	assert.equal((await session.snapshot(older2, context))?.value, 30);
	assert.deepEqual(await commit(async (tx) => [await tx.sameVersionDoc(older1), await tx.sameVersionDoc(older2)]), [undefined, undefined]);
	assert.equal((await commit(async (tx) => (await tx.sameVersionDoc(newer2))?.value)), 7, "the newer one opens at its own version");
	await reopen();
	assert.equal((await commit(async (tx) => (await tx.sameVersionDoc(older1))?.value)), 3, "the older one at its own, from SQLite");
	assert.deepEqual([await inSqlite("older"), await inSqlite("newer")], [older, newer], "both as they were in SQLite");
	step("sameVersionDoc: a singleton stored at an older or newer version, cold or cached, is undefined, unmigrated and unwritten, cached with no lookup, and the commit goes on");

	// ---- A real rollback

	for (const [what, token, kind, was] of [["own version", older1, "older", older], ["other version", newer1, "newer", newer]] as const) {
		before = counted();
		const besideBefore = await inSqlite("beside");
		await assert.rejects(commit(async (tx) => {
			const draft = await tx.sameVersionDoc(token);
			if (draft !== undefined) draft.value = 99;
			await writeBeside(tx);
			throw new Error("rolled back");
		}), /rolled back/);
		besideValue--;
		assert.equal(counts.stored, before.stored, `nothing reached Storage (${what})`);
		assert.equal((await commit(async (tx) => (await tx.sameVersionDoc(token))?.value)), what === "own version" ? 3 : undefined, `the Session as it was (${what})`);
		await reopen();
		assert.deepEqual([await inSqlite(kind), await inSqlite("beside")], [was, besideBefore], `and SQLite (${what})`);
	}
	step("a commit that fails after sameVersionDoc opened or missed leaves the Session and SQLite as they were");

	// ---- What the transaction stages: followed, and never handed out through another version's token

	const stagedOwn = await storedAt("staged", 1, 4);
	const [staged1, staged2] = [sameVersioned("staged", 1), sameVersioned("staged", 2)];
	await reopen();
	before = counted();
	const stagedMigrations = sameMigrations;
	assert.deepEqual(await commit(async (tx) => {
		const missed = await tx.sameVersionDoc(staged2); // stages nothing: what follows loads as if it had not been asked
		const opened = await tx.doc(staged1);
		const seen = [missed, await tx.sameVersionDoc(staged2), await tx.sameVersionDoc(staged1) === opened, await tx.existingDoc(staged1) === opened];
		opened.value = 5;
		return seen;
	}), [undefined, undefined, true, true], "a v1 draft staged by doc(): not through the v2 token, the same draft through the v1 one");
	assert.equal(sameMigrations, stagedMigrations, "nothing migrated");
	assert.equal(counts.minted, before.minted, "nothing minted");
	await reopen();
	assert.deepEqual(await inSqlite("staged"), { ...stagedOwn, value: { value: 5 } }, "its change committed at version 1");

	const migratedHere = await storedAt("migrated", 1, 6);
	const [migrated1, migrated2] = [sameVersioned("migrated", 1), sameVersioned("migrated", 2)];
	await reopen();
	assert.deepEqual(await commit(async (tx) => {
		const under = tx.sameVersionDoc(migrated1); // reading Storage when doc() of the newer version is staged
		const opened = await tx.doc(migrated2);
		return [await under, await tx.sameVersionDoc(migrated2) === opened, opened.value];
	}), [undefined, true, 60], "a read under way follows a doc() staged through the newer token: not through the older one");
	await reopen();
	assert.deepEqual([(await inSqlite("migrated"))?.version, (await inSqlite("migrated"))?.id], [2, migratedHere.id], "doc() stored its migration");

	const replacedSame = await storedAt("replaced", 1, 8);
	const [replaced1, replaced2] = [sameVersioned("replaced", 1), sameVersioned("replaced", 2)];
	await reopen();
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const under = tx.sameVersionDoc(replaced1);
		await tx.retireDoc(replaced1);
		const seen: unknown[] = [await under, await tx.sameVersionDoc(replaced1)];
		const replacement = await tx.doc(replaced2);
		seen.push(await tx.sameVersionDoc(replaced1), await tx.sameVersionDoc(replaced2) === replacement, replacement.value);
		replacement.value = 9;
		return seen;
	}), [undefined, undefined, undefined, true, 0], "a retirement followed; its replacement at version 2 not through the version 1 token");
	assert.equal(counts.minted, before.minted + 1, "the replacement's id");
	await reopen();
	const replacement = await inSqlite("replaced");
	assert.deepEqual([replacement?.version, replacement?.value, replacement?.id === replacedSame.id], [2, { value: 9 }, false], "the replacement committed");
	assert.deepEqual(await commit(async (tx) => {
		const opened = await tx.sameVersionDoc(replaced2);
		await tx.retireDoc(replaced2);
		return [opened?.value, await tx.sameVersionDoc(replaced2), await tx.hasDoc(replaced2)];
	}), [9, undefined, false], "what it opened, retired here, is gone");
	assert.equal(await inSqlite("replaced"), undefined, "and from SQLite");
	step("sameVersionDoc follows a write, retirement or replacement staged here, at its own version only, and its miss stages nothing");

	// ---- An earlier commit admitted to the group and not yet published

	for (const [what, token, expected] of [["older", 1, undefined], ["its own", 2, 60]] as const) {
		const kind = `gated-${token}`;
		await storedAt(kind, 1, 6);
		assert.equal(await behindUnpublished(what,
			(tx) => tx.doc(sameVersioned(kind, 2)), // migrates it to version 2
			async (tx) => (await tx.sameVersionDoc(sameVersioned(kind, token)))?.value), expected, `then sees it at version 2 (${what})`);
	}
	step("sameVersionDoc waits for an earlier commit of the group, then answers by the version it published");

	// ---- Failures are passed on, never a miss

	before = counted();
	await commit(async (tx) => {
		const acquired = tx.doc(newer1);
		const lookup = tx.sameVersionDoc(newer1);
		await assert.rejects(acquired, /has newer version 2 than 1/);
		await assert.rejects(lookup, /has newer version 2 than 1/, "doc()'s failed acquisition, passed on");
		await assert.rejects(tx.sameVersionDoc(newer1), /has newer version 2 than 1/, "and again once it has failed");
	});
	untouched(before, "a failed acquisition");
	for (const method of ["findDocument", "document"] as const) {
		await reopen(); // so that the lookup reads Storage
		before = counted();
		const besideBefore = await inSqlite("beside");
		assert.equal(await commit(async (tx) => {
			fault = { method, error: new StorageRequestError(`${method} refused`) };
			await assert.rejects(tx.sameVersionDoc(older1), { name: "StorageRequestError", message: `${method} refused` }, `${method}'s failure passed on`);
			await assert.rejects(tx.sameVersionDoc(newer1), { name: "StorageRequestError", message: `${method} refused` }, `at another version too (${method})`);
			fault = undefined;
			await writeBeside(tx);
			return (await tx.sameVersionDoc(older1))?.value;
		}), 3, `a caller that catches it goes on, and the next read answers (${method})`);
		assert.equal(counts.stored, before.stored + 1);
		await reopen();
		assert.deepEqual([await inSqlite("older"), await inSqlite("newer"), (await inSqlite("beside"))?.value], [older, newer, { value: besideValue }]);
		assert.notDeepEqual(await inSqlite("beside"), besideBefore);
	}
	step("sameVersionDoc passes on an acquisition's failure and Storage's read failures, at its version or another, and stages nothing for them");

	// ---- Refusals and tracking

	before = counted();
	await commit(async (tx) => {
		// @ts-expect-error a task singleton is not taken, with its task or without
		await assert.rejects(tx.sameVersionDoc(ofA, taskA), { name: "TypeError", message: /^Tx\.sameVersionDoc\(\) takes a session singleton, not test\.taskHasDoc\d+$/ });
		// @ts-expect-error a task singleton is not taken, with its task or without
		await assert.rejects(tx.sameVersionDoc(inTask), { name: "TypeError", message: /session singleton, not test\.taskDoc$/ });
		// @ts-expect-error nor a conversation document
		await assert.rejects(tx.sameVersionDoc(inConversation), { name: "TypeError", message: /session singleton, not test\.conversationDoc$/ });
		// @ts-expect-error nor a family member
		await assert.rejects(tx.sameVersionDoc(family), { name: "TypeError", message: /session singleton, not test\.family$/ });
		// @ts-expect-error a session singleton takes no key
		await assert.rejects(tx.sameVersionDoc(older1, 1), { name: "TypeError", message: /^Tx\.sameVersionDoc\(\) takes test\.same\.older alone$/ });
		// @ts-expect-error nor anything else
		await assert.rejects(tx.sameVersionDoc({}), TypeError);
		// @ts-expect-error nor nothing
		await assert.rejects(tx.sameVersionDoc(undefined), TypeError);
	});
	assert.deepEqual(counted(), before, "refused before any read");

	let escapedSame: Tx | undefined;
	await commit(async (tx) => { escapedSame = tx; });
	await assert.rejects(escapedSame!.sameVersionDoc(older1), /Transaction has settled/);
	await reopen();
	{
		let release!: () => void;
		finding = new Promise((resolve) => { release = resolve; });
		let pending: Promise<unknown> | undefined;
		const failed = commit(async (tx) => { pending = tx.sameVersionDoc(newer1); pending.catch(() => {}); });
		failed.catch(() => {});
		await turns();
		release();
		finding = undefined;
		await assert.rejects(failed, /settled before its pending Tx operations/);
		await assert.rejects(pending!, /Transaction has settled/);
	}
	step("sameVersionDoc refuses anything but a session singleton alone before any read, and is tracked");

	// ---- A read that fails Storage fails the commit, and the Session, with nothing written

	await reopen();
	const besideBefore = await inSqlite("beside");
	const failure = new Error("disk I/O error");
	const failing = commit(async (tx) => {
		await writeBeside(tx);
		fault = { method: "document", error: failure };
		await assert.rejects(tx.sameVersionDoc(older1), (error) => error === failure, "the failure itself, passed on");
	});
	await assert.rejects(failing, (error) => error === failure || (error as Error).cause === failure, "and the commit fails with it");
	fault = undefined;
	besideValue--;
	// The same Session, before it is opened afresh: failed, it refuses what comes next, running and reading nothing.
	const afterFailure = counted();
	const failedWith = (error: unknown) => error instanceof SessionFailed && error.cause === failure;
	let ran = false;
	await assert.rejects(commit(async (tx) => { ran = true; return tx.sameVersionDoc(older1); }), failedWith, "the next commit is refused with SessionFailed");
	await assert.rejects(session.snapshot(older1, context), failedWith, "and so is a read");
	assert.equal(ran, false, "the next commit's callback never ran");
	assert.deepEqual(counted(), afterFailure, "nothing was looked up, minted or stored");
	await reopen();
	assert.deepEqual([await inSqlite("older"), await inSqlite("beside")], [older, besideBefore], "nothing in SQLite changed");
	assert.equal((await commit(async (tx) => (await tx.sameVersionDoc(older1))?.value)), 3, "read again on a Session opened afresh");
	step("a Storage failure under sameVersionDoc fails its commit, writing nothing; the same Session refuses the next, and the file reads as before once opened afresh");

	// ==== tx.existingDoc() for a conversation singleton (#1384)

	let chatMigrations = 0;
	let chatKinds = 0;
	const chatSingleton = (fork: "initial" | "current" = "initial", version = 1, kind = `test.chatExisting${++chatKinds}`) =>
		defineDoc<{ value: number }>({ kind, scope: "conversation", history: "latest", fork, version, initial: () => ({ value: 0 }),
			migrate: (value) => (chatMigrations++, { value: (value.value as number) * 10 }), checkpointWhen: () => true });
	type ChatToken = ReturnType<typeof chatSingleton>;
	const newChat = async () => (await commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }))).id;
	const [chatA, chatB] = [await newChat(), await newChat()];
	const unknownChat = Number.MAX_SAFE_INTEGER as ConversationId;
	/** What SQLite holds for `token` in `chat`, read beside the Session: incarnation, version, value. */
	const chatInSqlite = async (token: ChatToken, chat: ConversationId) => {
		const record = await backing.findDocument({ kind: token.definition.kind, scope: { kind: "conversation", conversationId: chat } }, "current", context);
		const found = record === undefined ? undefined : await backing.document(record.id, "current", context);
		return found === undefined ? undefined : { id: found.record.id, version: found.version, value: found.value };
	};
	/** A conversation singleton of `chat` stored with `value`, through doc(). */
	const storedIn = async (chat: ConversationId, value: number, token = chatSingleton()) => {
		await commit(async (tx) => { (await tx.doc(token, chat)).value = value; });
		return token;
	};
	const noChatRead = (from: number, what: string) => assert.equal(conversationReads, from, `${what}: no conversation read`);

	// ---- Absent: in a conversation that exists, or in none

	const chatMissing = chatSingleton();
	before = counted();
	let chatReads = conversationReads;
	assert.deepEqual(await commit(async (tx) => [await tx.existingDoc(chatMissing, chatA), await tx.existingDoc(chatMissing, chatA), await tx.existingDoc(chatMissing, unknownChat)]),
		[undefined, undefined, undefined]);
	assert.deepEqual(counted(), { ...before, found: before.found + 3 }, "three lookups in Storage, no id minted, commit stored or task read");
	noChatRead(chatReads, "misses");
	assert.deepEqual([await chatInSqlite(chatMissing, chatA), await chatInSqlite(chatMissing, unknownChat)], [undefined, undefined], "nothing created in SQLite");
	step("existingDoc of a conversation singleton: undefined when absent, in a conversation or none, creating nothing and reading no conversation");

	// ---- Stored, for exactly its conversation

	for (const temperature of ["warm", "cold"] as const) {
		const token = await storedIn(chatA, 50);
		const was = await chatInSqlite(token, chatA);
		if (temperature === "cold") await reopen();
		before = counted();
		chatReads = conversationReads;
		assert.deepEqual(await commit(async (tx) => {
			const draft = await tx.existingDoc(token, chatA);
			return [draft?.value, draft === await tx.doc(token, chatA), draft === await tx.existingDoc(token, chatA), await tx.existingDoc(token, chatB)];
		}), [50, true, true, undefined], `the stored value, as the draft doc() gives, for its conversation only (${temperature})`);
		untouched(before, `a read alone (${temperature})`);
		noChatRead(chatReads, `a read alone (${temperature})`);
		await commit(async (tx) => { (await tx.existingDoc(token, chatA))!.value = 51; });
		assert.equal(counts.stored, before.stored + 1, `a change through it is stored (${temperature})`);
		assert.equal(counts.minted, before.minted);
		await reopen();
		assert.deepEqual(await chatInSqlite(token, chatA), { ...was!, value: { value: 51 } }, `in SQLite, the same incarnation (${temperature})`);
		assert.equal(await chatInSqlite(token, chatB), undefined, "and none in the other conversation");
	}
	step("existingDoc of a stored conversation singleton: the live draft, warm or cold, for its conversation alone; a change through it committed to SQLite");

	// ---- Another stored version is refused, unmigrated

	const [chatV1, chatV2] = [chatSingleton("initial", 1, "test.chatVersioned"), chatSingleton("initial", 2, "test.chatVersioned")];
	await storedIn(chatA, 3, chatV1);
	await storedIn(chatB, 7, chatV2);
	const [olderChat, newerChat] = [await chatInSqlite(chatV1, chatA), await chatInSqlite(chatV2, chatB)];
	assert.deepEqual([olderChat?.version, newerChat?.version], [1, 2]);
	for (const temperature of ["cold", "warm"] as const) {
		await reopen();
		// Warm: the Session's cache has the older one migrated for the newer token, as a snapshot leaves it.
		if (temperature === "warm") assert.equal((await session.snapshot(chatV2, chatA, context))?.value, 30);
		const migrated = chatMigrations;
		before = counted();
		assert.equal(await commit(async (tx) => {
			await assert.rejects(tx.existingDoc(chatV2, chatA), /is at version 1, not 2: Tx\.existingDoc\(\) does not migrate it/);
			await assert.rejects(tx.existingDoc(chatV1, chatB), /is at version 2, not 1: Tx\.existingDoc\(\) does not migrate it/);
			return tx.existingDoc(chatMissing, chatA);
		}), undefined, `the commit goes on after the refusals it caught (${temperature})`);
		untouched(before, `refused (${temperature})`);
		assert.equal(chatMigrations, migrated, `nothing migrated (${temperature})`);
		assert.deepEqual([await chatInSqlite(chatV1, chatA), await chatInSqlite(chatV2, chatB)], [olderChat, newerChat], `untouched in SQLite (${temperature})`);
	}
	await reopen();
	assert.deepEqual(await commit(async (tx) => [(await tx.existingDoc(chatV1, chatA))?.value, (await tx.existingDoc(chatV2, chatB))?.value]), [3, 7], "each opens at its own version");
	step("existingDoc refuses a conversation singleton stored at an older or newer version, cold or cached, before migrating or writing it");

	// ---- What the transaction stages wins

	const chatStaged = chatSingleton();
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const was = await tx.existingDoc(chatStaged, chatB);
		const lookups = [tx.existingDoc(chatStaged, chatB), tx.existingDoc(chatStaged, chatB)];
		const draft = tx.doc(chatStaged, chatB);
		const found = await Promise.all(lookups);
		const opened = await draft;
		opened.value = 60;
		return [was, found[0] === opened, found[1] === opened, await tx.existingDoc(chatStaged, chatA)];
	}), [undefined, true, true, undefined], "a miss, then lookups under way when doc() staged it follow it to its draft, in its conversation alone");
	assert.equal(counts.minted, before.minted + 1, "the write's id only");
	assert.deepEqual((await chatInSqlite(chatStaged, chatB))?.value, { value: 60 });

	const chatRetired = await storedIn(chatA, 61);
	await reopen(); // so that the first lookup reads Storage
	before = counted();
	assert.deepEqual(await commit(async (tx) => {
		const under = tx.existingDoc(chatRetired, chatA);
		await tx.retireDoc(chatRetired, chatA);
		const seen: unknown[] = [await under, await tx.existingDoc(chatRetired, chatA)];
		const replacement = await tx.doc(chatRetired, chatA);
		seen.push(await tx.existingDoc(chatRetired, chatA) === replacement, replacement.value);
		await tx.retireDoc(chatRetired, chatA);
		seen.push(await tx.existingDoc(chatRetired, chatA));
		return seen;
	}), [undefined, undefined, true, 0, undefined], "a read under way follows a retirement; a replacement is its draft; retired again, undefined");
	assert.equal(await chatInSqlite(chatRetired, chatA), undefined, "retired in SQLite");

	const chatOpenedThenRetired = await storedIn(chatB, 62);
	assert.deepEqual(await commit(async (tx) => {
		const draft = await tx.existingDoc(chatOpenedThenRetired, chatB);
		await tx.retireDoc(chatOpenedThenRetired, chatB);
		return [draft?.value, await tx.existingDoc(chatOpenedThenRetired, chatB)];
	}), [62, undefined], "what it opened, retired here, is gone");
	assert.equal(await chatInSqlite(chatOpenedThenRetired, chatB), undefined);

	const inNewChat = chatSingleton();
	chatReads = conversationReads;
	const made = await commit(async (tx) => {
		const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
		const was = await tx.existingDoc(inNewChat, id);
		const draft = await tx.doc(inNewChat, id);
		draft.value = 63;
		return { id, seen: [was, await tx.existingDoc(inNewChat, id) === draft] };
	});
	assert.deepEqual(made.seen, [undefined, true], "in a conversation made in the same commit: a miss, then doc()'s draft");
	noChatRead(chatReads, "a conversation made here");
	assert.deepEqual((await chatInSqlite(inNewChat, made.id))?.value, { value: 63 });
	step("existingDoc of a conversation singleton follows a write, retirement or replacement staged here, and a conversation made here");

	// ---- A copy a fork of the same commit staged

	const copied = chatSingleton("current");
	const notCopied = chatSingleton("initial");
	await commit(async (tx) => { (await tx.doc(copied, chatA)).value = 70; (await tx.doc(notCopied, chatA)).value = 71; });
	const { id: forkAt } = await commit((tx) => tx.appendEntry(chatA, { kind: "test.forkPoint" }));
	await reopen();
	const forked = await commit(async (tx) => {
		const child = await tx.forkConversation(chatA, forkAt, { ownership: { kind: "ownerless" } });
		const draft = await tx.existingDoc(copied, child.id);
		const seen = [draft?.value, draft === await tx.existingDoc(copied, child.id), draft === await tx.doc(copied, child.id), await tx.existingDoc(notCopied, child.id)];
		draft!.value = 72;
		return { child: child.id, seen };
	});
	assert.deepEqual(forked.seen, [70, true, true, undefined], "the copy opened from its source, as the draft doc() gives; a document forks leave out is a miss");
	assert.deepEqual([(await chatInSqlite(copied, forked.child))?.value, (await chatInSqlite(copied, chatA))?.value, await chatInSqlite(notCopied, forked.child)],
		[{ value: 72 }, { value: 70 }, undefined], "the change to the copy committed, its source untouched");

	const copiedKind = "test.chatCopiedVersioned";
	const [copied1, copied2] = [chatSingleton("current", 1, copiedKind), chatSingleton("current", 2, copiedKind)];
	const rewindable = defineDoc<{ value: number }>({ kind: copiedKind, scope: "conversation", history: "rewindable", fork: "current", version: 1, initial: () => ({ value: 0 }), checkpointWhen: () => true });
	await storedIn(chatB, 8, copied1);
	const { id: forkAtB } = await commit((tx) => tx.appendEntry(chatB, { kind: "test.forkPoint" }));
	const copiedMigrations = chatMigrations;
	const forkedB = await commit(async (tx) => {
		const child = await tx.forkConversation(chatB, forkAtB, { ownership: { kind: "ownerless" } });
		await assert.rejects(tx.existingDoc(copied2, child.id), /is at version 1, not 2: Tx\.existingDoc\(\) does not migrate it/, "another version refused");
		await assert.rejects(tx.existingDoc(rewindable, child.id), { name: "TypeError", message: /does not match the supplied definition semantics/ }, "and other semantics");
		const seen: unknown[] = [(await tx.existingDoc(copied1, child.id))?.value];
		await tx.retireDoc(copied1, child.id);
		seen.push(await tx.existingDoc(copied1, child.id));
		return { child: child.id, seen };
	});
	assert.deepEqual(forkedB.seen, [8, undefined], "after the refusals, nothing staged: its own version opens the copy; retired, undefined");
	assert.equal(chatMigrations, copiedMigrations, "nothing migrated");
	assert.deepEqual([await chatInSqlite(copied1, forkedB.child), (await chatInSqlite(copied1, chatB))?.value], [undefined, { value: 8 }]);
	step("existingDoc opens a copy a fork of the same commit staged, at its own version and semantics only, and follows its retirement");

	// ---- Rollback

	const chatRolledBack = await storedIn(chatA, 80);
	const chatRolledBackNew = chatSingleton();
	before = counted();
	await assert.rejects(commit(async (tx) => {
		(await tx.existingDoc(chatRolledBack, chatA))!.value = 81;
		assert.equal(await tx.existingDoc(chatRolledBackNew, chatA), undefined);
		(await tx.doc(chatRolledBackNew, chatA)).value = 82;
		assert.equal((await tx.existingDoc(chatRolledBackNew, chatA))?.value, 82);
		throw new Error("rolled back");
	}), /rolled back/);
	assert.equal(counts.stored, before.stored, "nothing reached Storage");
	assert.deepEqual(await commit(async (tx) => [(await tx.existingDoc(chatRolledBack, chatA))?.value, await tx.existingDoc(chatRolledBackNew, chatA)]), [80, undefined],
		"the Session as it was");
	await reopen();
	assert.deepEqual([(await chatInSqlite(chatRolledBack, chatA))?.value, await chatInSqlite(chatRolledBackNew, chatA)], [{ value: 80 }, undefined], "and SQLite");
	step("a commit that fails after existingDoc opened or missed a conversation singleton leaves the Session and SQLite as they were");

	// ---- An earlier commit admitted to the group and not yet published

	for (const [what, write, expected] of [
		["created", async (tx: Tx, token: ChatToken) => { (await tx.doc(token, chatB)).value = 90; }, 90],
		["retired", (tx: Tx, token: ChatToken) => tx.retireDoc(token, chatB), undefined],
	] as const) {
		const token = what === "created" ? chatSingleton() : await storedIn(chatB, 2);
		assert.equal(await behindUnpublished(`conversation, ${what}`, (tx) => write(tx, token), async (tx) => (await tx.existingDoc(token, chatB))?.value), expected, `then sees it ${what}`);
	}
	step("existingDoc of a conversation singleton waits for an earlier commit of the group, then sees it created or retired");

	// ---- What it refuses, and tracking

	before = counted();
	chatReads = conversationReads;
	const wrongId = /^Tx\.existingDoc\(\) takes test\.chatExisting\d+ with one positive safe-integer conversation ID$/;
	assert.equal(await commit(async (tx) => {
		for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, "1", null, undefined, {}] as unknown as ConversationId[]) {
			await assert.rejects(tx.existingDoc(chatMissing, id), { name: "TypeError", message: wrongId }, `refused: ${String(id)}`);
		}
		// @ts-expect-error a conversation singleton needs its conversation
		await assert.rejects(tx.existingDoc(chatMissing), { name: "TypeError", message: wrongId });
		// @ts-expect-error one conversation id, no key after it
		await assert.rejects(tx.existingDoc(chatMissing, chatA, "key"), { name: "TypeError", message: wrongId });
		// @ts-expect-error nor a conversation family member, with its key or without
		await assert.rejects(tx.existingDoc(inConversationFamily, chatA), { name: "TypeError", message: /^Tx\.existingDoc\(\) takes a session, conversation or task singleton, not test\.conversationFamily$/ });
		// @ts-expect-error hasDoc() takes no conversation document, as before
		await assert.rejects(tx.hasDoc(chatMissing, chatA), { name: "TypeError", message: /^Tx\.hasDoc\(\) takes a session or task singleton, not test\.chatExisting\d+$/ });
		// @ts-expect-error nor does sameVersionDoc()
		await assert.rejects(tx.sameVersionDoc(chatMissing, chatA), { name: "TypeError", message: /^Tx\.sameVersionDoc\(\) takes a session singleton, not test\.chatExisting\d+$/ });
		return tx.existingDoc(chatMissing, chatA);
	}), undefined, "the commit carries on after the caught refusals");
	assert.deepEqual(counted(), { ...before, found: before.found + 1 }, "only the well-formed lookup read anything");
	noChatRead(chatReads, "refusals");
	assert.equal(await chatInSqlite(chatMissing, chatA), undefined, "and nothing was created");

	let escapedChat: Tx | undefined;
	await commit(async (tx) => { escapedChat = tx; });
	await assert.rejects(escapedChat!.existingDoc(chatMissing, chatA), /Transaction has settled/);
	{
		let release!: () => void;
		finding = new Promise((resolve) => { release = resolve; });
		let pending: Promise<unknown> | undefined;
		const failed = commit(async (tx) => { pending = tx.existingDoc(chatMissing, chatA); pending.catch(() => {}); });
		failed.catch(() => {});
		await turns();
		release();
		finding = undefined;
		await assert.rejects(failed, /settled before its pending Tx operations/);
		await assert.rejects(pending!, /Transaction has settled/);
	}
	assert.equal(await chatInSqlite(chatMissing, chatA), undefined);
	step("existingDoc refuses a malformed, missing or extra conversation id and a conversation family before any read, and is tracked; hasDoc and sameVersionDoc still refuse conversation documents");
} finally {
	try { await session.close(context); }
	finally { rmSync(home, { recursive: true, force: true }); }
}
