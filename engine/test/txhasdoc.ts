// `tx.hasDoc()` (#1642; engine/scripts/patch-documents.ts): whether a session singleton exists, as stored or staged in
// the same transaction, without creating, allocating or retiring anything. A real SQLite session in a temporary folder,
// its storage wrapped only to count the ids it mints and the commits it stores, and to hold a commit in flight so that
// a later commit's lookup meets an earlier one admitted to the group and not yet published. No harness, engine, model
// or socket.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createSession, defineDoc, defineDocFamily, type Session, type Storage, type Tx } from "@earendil-works/pi-durable";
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
const counts = { minted: 0, stored: 0, found: 0 };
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
	before = counted();
	await commit(async (tx) => {
		// @ts-expect-error a conversation document is not a session singleton
		await assert.rejects(tx.hasDoc(inConversation), { name: "TypeError", message: /session singleton, not test\.conversationDoc/ });
		// @ts-expect-error nor is a task document
		await assert.rejects(tx.hasDoc(inTask), { name: "TypeError", message: /not test\.taskDoc/ });
		// @ts-expect-error nor a family member
		await assert.rejects(tx.hasDoc(family), { name: "TypeError", message: /not test\.family/ });
		// @ts-expect-error nor anything else
		await assert.rejects(tx.hasDoc({}), TypeError);
		// @ts-expect-error nor nothing
		await assert.rejects(tx.hasDoc(undefined), TypeError);
	});
	assert.deepEqual(counted(), before, "refused before any read");
	step("a conversation, task or family token, or none, is refused with a TypeError before anything is read");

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
} finally {
	try { await session.close(context); }
	finally { rmSync(home, { recursive: true, force: true }); }
}
