import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineTask, Harness, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Handoffs, type HandoffsDoc, pruneHandoffs, recordTeamCallIn, type TeamCall, teamCallKey, type TeamCallReceipt, TeamCallReceipts } from "../src/teamtool.ts";

const contextTask = defineTask({
	name: "test.handoff-call", version: 1, initial: () => ({ phase: "held" as const }),
	phases: { held: async () => { assert.fail("receipt fixture is never scheduled"); } }, abort: async () => { assert.fail("fixture is never aborted"); },
});
const root = { team: "p-shop", agentId: "top", conversationId: 1, callId: "open" };
const lead = { team: "t-api", agentId: "api", conversationId: 2, callId: "report" };
const ownRef = { list: "pi2:p-shop", number: 1 }, leadRef = { list: "pi2:t-api", number: 1 };
const opening = { kind: "message", projectId: root.team, from: root, to: lead.team, text: "Saved carts\nPlease implement", refs: [ownRef] } as const;
const report = { kind: "report", projectId: root.team, from: lead, to: root.team, text: "Update", handoff: "h1" } as const;
const follow = { kind: "ask", projectId: root.team, from: { ...root, callId: "ask" }, to: lead.team, handoff: "h1" } as const;
const answer: Parameters<typeof recordTeamCallIn>[3] = (_message, handoff) => handoff?.title ?? "No hand-off";

type Fixture = {
	commit: Harness["commit"];
	task: () => Promise<TaskId>;
	reopen: () => Promise<void>;
	doc: () => Promise<Readonly<HandoffsDoc> | undefined>;
	receipts: (id: TaskId) => Promise<Readonly<{ results: Record<string, TeamCallReceipt> }> | undefined>;
	observeDocuments: (kinds: string[]) => { detach(): void };
	write: (id: TaskId, call: TeamCall, at?: number, words?: typeof answer) => Promise<TeamCallReceipt>;
};
async function store(check: (f: Fixture) => Promise<void>) {
	const folder = mkdtempSync(join(process.env.PI2_SCRATCH || tmpdir(), "handoffs-"));
	let db: Harness | undefined;
	async function reopen() {
		await db?.close(context);
		db = undefined;
		db = await Harness.open(await openNodeSqliteStorage(join(folder, "session.sqlite")), { registry: createRegistry(), models: createModels() }, context);
	}
	async function fixture() {
		await reopen();
		const commit: Harness["commit"] = (fn, ctx) => db!.commit(fn, ctx);
		const task = () => commit(async (tx) => {
			const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			return tx.createTask(contextTask, null, { ownership: { kind: "conversation" }, conversationId: id });
		}, context);
		return { commit, task, reopen, doc: () => db!.snapshot(Handoffs, context),
			receipts: (id: TaskId) => db!.snapshot(TeamCallReceipts, id, context),
			observeDocuments: (kinds: string[]) => db!.observeCommits({
				advance({ changes }) {
					for (const change of changes) if (change.type === "document" || change.type === "document.copy") kinds.push(change.record.kind);
				},
				end() {},
			}),
			write: (id: TaskId, call: TeamCall, at = 1, words = answer) => commit((tx) => recordTeamCallIn(tx, id, call, words, at), context) };
	}
	try { await check(await fixture()); }
	finally { try { await db?.close(context); } finally { rmSync(folder, { recursive: true, force: true }); } }
}

await test("receipts and rows roll back together and replay unchanged after reopening", () => store(async ({ commit, task, reopen, doc, receipts, observeDocuments, write }) => {
	const id = await task();
	assert.equal(await doc(), undefined);
	await assert.rejects(commit(async (tx) => {
		await recordTeamCallIn(tx, id, opening, answer, 1);
		throw new Error("abort outer commit");
	}, context), /abort outer commit/);
	assert.equal(await doc(), undefined);
	assert.equal(await receipts(id), undefined);
	const first = await write(id, opening);
	assert.deepEqual(first, { handoff: "h1", message: "m2", opened: true, text: "Saved carts" });
	const stored = await doc();
	assert.deepEqual(stored, { next: 3, handoffs: { h1: { id: "h1", projectId: root.team, from: root.team, to: lead.team,
		title: "Saved carts", refs: [ownRef], state: "open", thread: ["m2"], createdAt: 1, updatedAt: 1, closedAt: null } },
	messages: { m2: { id: "m2", projectId: root.team, from: root, to: lead.team, kind: "message", handoff: "h1", text: opening.text, at: 1, given: null } } });
	await reopen();
	assert.deepEqual(await doc(), stored);
	assert.deepEqual((await receipts(id))?.results[teamCallKey(root.callId)], first);
	const changes: string[] = [];
	const observer = observeDocuments(changes);
	try {
		assert.deepEqual(await write(id, opening, 20, () => assert.fail("replay must not render again")), first);
		assert.deepEqual(changes, [], "replay publishes no document revision");
		assert.deepEqual(await doc(), stored);
		await write(id, { ...opening, from: { ...root, callId: "observe-write" }, inform: true });
		assert.deepEqual(changes.sort(), ["pi2.handoffs", "pi2.teamToolCall"], "the observer sees both documents on a real write");
	} finally { observer.detach(); }
	const otherTask = await task();
	const elsewhere = { ...opening, projectId: "p-other", from: { ...root, team: "p-other" }, to: "t-other" };
	assert.equal((await write(otherTask, elsewhere)).message, "m5", "same call id in a different task; allocation shared across projects");
	assert.equal((await write(otherTask, { ...opening, from: { ...root, callId: "another" } })).message, "m7", "different call id in the same task");
}));

await test("linked actions change only their own live hand-off in thread order", () => store(async ({ task, doc, write }) => {
	const id = await task();
	await write(id, opening);
	const opened = await doc();
	for (const [call, refused] of [
		[{ ...report, projectId: "elsewhere" }, /not given to/], [{ ...report, from: root }, /not given to/],
		[{ ...report, to: "t-beside" }, /not given to/], [{ ...follow, from: lead }, /not given by/],
		[{ ...follow, to: "t-beside" }, /not given by/], [{ ...follow, handoff: "constructor" }, /not given by/],
	] as const) await assert.rejects(write(id, { ...call, from: { ...call.from, callId: "refused" } }), refused);
	assert.deepEqual(await doc(), opened, "refusals change neither the thread nor its allocation");
	await write(id, { ...report, outcome: "blocked", refs: [ownRef, leadRef] }, 2);
	assert.equal((await doc())?.handoffs.h1?.state, "blocked");
	assert.equal((await doc())?.handoffs.h1?.closedAt, null);
	await write(id, follow, 3);
	assert.equal((await doc())?.handoffs.h1?.state, "blocked");
	assert.equal((await doc())?.messages.m4?.text, "");
	await write(id, { ...report, from: { ...lead, callId: "progress" } }, 4);
	assert.equal((await doc())?.messages.m5?.outcome, "progress");
	assert.equal((await doc())?.handoffs.h1?.state, "open");
	for (const [state, outcome, handoff, at] of [["done", "done", "h1", 5], ["failed", "failed", "h7", 7], ["cancelled", undefined, "h10", 10]] as const) {
		if (handoff !== "h1") await write(id, { ...opening, from: { ...root, callId: handoff } }, at - 1);
		if (state === "cancelled") await write(id, { ...report, handoff, outcome: "blocked", from: { ...lead, callId: "block before cancel" } }, at - 1);
		const action = outcome === undefined ? { ...follow, kind: "cancel" as const, handoff, from: { ...root, callId: state } }
			: { ...report, handoff, outcome, from: { ...lead, callId: state } };
		const result = await write(id, action, at);
		const current = await doc();
		assert.deepEqual([current?.handoffs[handoff]?.state, current?.handoffs[handoff]?.closedAt, current?.handoffs[handoff]?.updatedAt], [state, at, at]);
		assert.equal(current?.messages[result.message]?.given, null, "closed before any read or wake");
		await assert.rejects(write(id, { ...report, handoff, from: { ...lead, callId: "late" } }, at + 1), /takes no more reports/);
		await assert.rejects(write(id, { ...follow, handoff, from: { ...root, callId: "late" } }, at + 1), /nothing to ask/);
	}
	assert.deepEqual((await doc())?.handoffs.h1?.thread, ["m2", "m3", "m4", "m5", "m6"]);
	assert.deepEqual((await doc())?.handoffs.h1?.refs, [ownRef, leadRef]);
}));

await test("ended hand-offs refuse every linked action; a given opener does not prevent one cancel", () => store(async ({ task, doc, commit, write }) => {
	const id = await task();
	await write(id, opening);
	await commit(async (tx) => {
		Object.assign((await tx.doc(Handoffs)).handoffs.h1!, { state: "ended", closedAt: 2 });
	}, context);
	const ended = await doc();
	for (const [call, error] of [
		[report, /is ended: it takes no more reports/],
		[follow, /is ended: there is nothing to ask/],
		[{ ...follow, kind: "cancel" }, /is ended: there is nothing to cancel/],
	] as const) await assert.rejects(write(id, call, 3), error);
	assert.deepEqual(await doc(), ended);

	const next = await write(id, { ...opening, from: { ...root, callId: "next" } }, 4);
	const given = { by: "read" as const, conversationId: 2, at: 5 };
	await commit(async (tx) => { (await tx.doc(Handoffs)).messages[next.message]!.given = given; }, context);
	const cancel = { ...follow, kind: "cancel" as const, handoff: next.handoff! };
	const result = await write(id, cancel, 6);
	const cancelled = await doc();
	assert.deepEqual(cancelled?.handoffs[cancel.handoff]?.thread, [next.message, result.message]);
	assert.deepEqual(cancelled?.messages[next.message]?.given, given);
	assert.deepEqual([cancelled?.messages[result.message]?.kind, cancelled?.messages[result.message]?.given], ["cancel", null]);
	await assert.rejects(write(id, { ...cancel, from: { ...root, callId: "cancel again" } }, 7), /is cancelled: there is nothing to cancel/);
	assert.deepEqual(await doc(), cancelled);
}));

await test("optional ask and cancel text is bounded and masks home paths", () => store(async ({ task, doc, write }) => {
	const id = await task();
	await write(id, opening);
	const home = (process.env.HOME || homedir()).replace(/\/+$/, "");
	for (const kind of ["ask", "cancel"] as const) {
		const call = { ...follow, kind, from: { ...root, callId: kind } };
		const before = await doc();
		await assert.rejects(write(id, { ...call, text: "x".repeat(20_001) }), /1 to 20,000/);
		assert.deepEqual(await doc(), before);
		const { message } = await write(id, { ...call, text: `${home}/example` });
		assert.ok((await doc())?.messages[message]?.text === "~/example", `${kind} text masks home`);
	}
}));

await test("every supplied message title is bounded and on one line", () => store(async ({ task, doc, write }) => {
	const id = await task();
	for (const inform of [true, false]) {
		for (const title of ["t".repeat(201), "", "  ", "First\nSecond", "First\rSecond", "First\u2028Second"]) {
			await assert.rejects(write(id, { ...opening, inform, title }), /title/);
		}
		const { opened } = await write(id, { ...opening, from: { ...root, callId: String(inform) }, inform, title: "t".repeat(200) });
		assert.equal(opened, !inform);
	}
	assert.deepEqual(Object.keys((await doc())!.handoffs), ["h2"]);
}));

await test("at most 20 refs per call and 100 distinct refs per hand-off", () => store(async ({ task, doc, receipts, write }) => {
	const id = await task();
	const refs = (start: number, count: number) => Array.from({ length: count }, (_, i) => ({ list: ownRef.list, number: start + i }));
	const callLimit = { message: "Name at most 20 work items in one call." };
	for (const inform of [true, false]) await assert.rejects(write(id, { ...opening, inform, refs: refs(1, 21) }), callLimit);
	assert.equal(await doc(), undefined);
	await write(id, { ...opening, refs: refs(1, 20) });
	for (const handoff of ["h1", undefined]) await assert.rejects(write(id, { ...report, handoff, refs: Array(21).fill(ownRef) }), callLimit);
	for (const start of [21, 41, 61, 81]) await write(id, { ...report, refs: refs(start, 20), from: { ...lead, callId: String(start) } });
	const full = await doc();
	const recorded = await receipts(id);
	assert.deepEqual(full?.handoffs.h1?.refs, refs(1, 100));
	await assert.rejects(write(id, { ...report, refs: [ownRef, ...refs(101, 1)], outcome: "done" }), { message: "h1 already names 100 work items: it takes no more." });
	assert.deepEqual(await doc(), full, "the whole report was refused");
	assert.deepEqual(await receipts(id), recorded, "a refused report leaves no receipt");
	await write(id, { ...report, refs: refs(81, 20), outcome: "done" });
	assert.deepEqual((await doc())?.handoffs.h1?.refs, refs(1, 100), "deduplication allows a report at the cap");
}));

await test("unlinked messages, text bounds and exhausted ids", () => store(async ({ task, doc, commit, write }) => {
	const id = await task();
	for (const call of [{ ...opening, text: "" }, { ...opening, text: "x".repeat(20_001) }, { ...report, text: " " }]) {
		await assert.rejects(write(id, call), /1 to 20,000/);
	}
	await assert.rejects(write(id, { ...opening, title: "t".repeat(201) }), /at most 200/);
	await assert.rejects(write(id, { ...opening, to: "person" }), /Only an unasked report/);
	await assert.rejects(write(id, { ...report, to: "person" }), /Only an unasked report/);
	assert.equal(await doc(), undefined);
	const home = (process.env.HOME || homedir()).replace(/\/+$/, "");
	const info = await write(id, { ...opening, inform: true, from: { ...root, callId: "inform" }, text: `${home}/example` });
	const unasked = await write(id, { ...report, handoff: undefined, to: "person" });
	assert.deepEqual([info.opened, info.handoff, unasked.opened, unasked.handoff], [false, null, false, null]);
	assert.deepEqual((await doc())?.handoffs, {});
	assert.equal((await doc())?.messages[info.message]?.text, "~/example");
	assert.equal((await doc())?.messages[unasked.message]?.to, "person");
	assert.equal((await write(id, { ...opening, text: "x".repeat(20_000) })).text, "x".repeat(200));
	assert.equal((await write(id, { ...opening, title: `${home}/example`, from: { ...root, callId: "title" } })).text, "~/example");
	await commit(async (tx) => { (await tx.doc(Handoffs)).next = Number.MAX_SAFE_INTEGER - 1; }, context);
	await assert.rejects(write(id, { ...opening, from: { ...root, callId: "full" } }), /ids are exhausted/);
	assert.equal((await doc())?.next, Number.MAX_SAFE_INTEGER - 1);
}));

await test("retention keeps live hand-offs and all unread messages without recycling ids", () => store(async ({ task, reopen, doc, commit, write }) => {
	const id = await task();
	const first = await write(id, opening);
	await write(id, { ...follow, kind: "cancel" }, 2);
	await write(id, { ...opening, from: { ...root, callId: "live" } }, 3);
	await write(id, { ...opening, inform: true, from: { ...root, callId: "old" } }, 4);
	await write(id, { ...opening, inform: true, from: { ...root, callId: "new" } }, 5);
	await write(id, { ...opening, inform: true, from: { ...root, callId: "unread" } }, 6);
	const day = 86_400_000, keep = 30 * day, late = 31 * day + 2;
	await commit(async (tx) => {
		const rows = await tx.doc(Handoffs);
		for (const message of ["m2", "m5", "m6", "m7"]) rows.messages[message]!.given = { by: "read", conversationId: 2, at: message === "m7" ? late - keep : 5 };
		rows.handoffs.h4!.state = "blocked";
		pruneHandoffs(rows, keep + 2);
	}, context);
	assert.ok((await doc())?.handoffs.h1, "a closed hand-off at the cutoff is still kept");
	assert.ok((await doc())?.messages.m2, "a given message stays as long as its hand-off");
	const newest = await write(id, { ...opening, from: { ...root, callId: "after" } }, late);
	assert.deepEqual([newest.handoff, newest.message], ["h9", "m10"]);
	const beforeRead = await doc();
	assert.equal(beforeRead?.handoffs.h1?.title, "Saved carts", "the title stays 31 days after closing while the cancel is unread");
	assert.equal(beforeRead?.messages.m3?.given, null);
	await commit(async (tx) => {
		const rows = await tx.doc(Handoffs);
		rows.messages.m3!.given = { by: "read", conversationId: 2, at: late };
		pruneHandoffs(rows, late);
	}, context);
	await reopen();
	const kept = await doc();
	assert.deepEqual(Object.keys(kept!.handoffs).sort(), ["h4", "h9"]);
	assert.deepEqual(Object.keys(kept!.messages).sort(), ["m10", "m5", "m7", "m8"], "only the live thread, inform given exactly 30 days ago, unread inform and new opener");
	assert.deepEqual(await write(id, opening, late + 1), first, "retention does not forget any of the task's receipt");
	assert.equal((await write(id, { ...opening, from: { ...root, callId: "next" } }, late + 2)).handoff, "h11");
}));
