import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineTask, Harness, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { KEY_HIDDEN } from "../src/devices.ts";
import { type Host } from "../src/extensions.ts";
import { type Engine } from "../src/features.ts";
import { PERMISSION_CHANGED, Projects, type Project, type requireSwitch } from "../src/projects.ts";
import { knowSecrets, SECRET_HIDDEN } from "../src/secrets.ts";
import { Agents, Library, type AgentProfile, type Meta } from "../src/state.ts";
import { deviceSeesIn, putTeam, teams, Teams, wireItemResolver, wireWatcher, type DeviceTarget, type Team, type TeamsEvent } from "../src/teams.ts";
import { checkTeamCallerIn, giveTeamItems, Handoffs, type HandoffsDoc, pruneHandoffs, recordTeamCallIn, runTeamList, runTeamWrite, type ResolveTeamRef, type TeamCall,
	teamCallKey, type TeamCallReceipt, TeamCallReceipts, teamItemText, type TeamListReaders, type TeamWriteArgs } from "../src/teamtool.ts";
import * as projections from "../src/teamtool.ts";
import { assembleTeamWake, teamArrival, teamWakeId } from "../src/teamwake.ts";
import { projectPagedTeamWakePart, projectTeamWakePart } from "../src/teamwakefordevice.ts";
import { arriveIn, wakeMarker, Wakes, wakes as wakesFeature, type Arrived } from "../src/wakes.ts";
import { projectIn, teamIn, withWakeStore } from "./wakefixtures.ts";

const contextTask = defineTask({
	name: "test.handoff-call", version: 1, initial: () => ({ phase: "held" as const }),
	phases: { held: async () => { assert.fail("receipt fixture is never scheduled"); } }, abort: async () => { assert.fail("fixture is never aborted"); },
});
const root = { team: "p-shop", agentId: "top", conversationId: 1, callId: "open" };
const [apiTeam, webTeam, paymentsTeam, watcherTeam] = [1, 2, 3, 4].map((n) => `t-00000000-0000-0000-0000-00000000000${n}`) as [string, string, string, string];
const lead = { team: apiTeam, agentId: "api", conversationId: 2, callId: "report" };
const ownRef = { list: "pi2:p-shop", number: 1 }, leadRef = { list: `pi2:${apiTeam}`, number: 1 };
const opening = { kind: "message", projectId: root.team, from: root, to: lead.team, text: "Saved carts\nPlease implement", refs: [ownRef] } as const;
const report = { kind: "report", projectId: root.team, from: lead, to: root.team, text: "Update", handoff: "h1" } as const;
const follow = { kind: "ask", projectId: root.team, from: { ...root, callId: "ask" }, to: lead.team, handoff: "h1" } as const;
const answer: Parameters<typeof recordTeamCallIn>[3] = (_message, handoff) => handoff?.title ?? "No hand-off";

type Fixture = {
	commit: Harness["commit"];
	snapshot: Harness["snapshot"];
	observeCommits: Harness["observeCommits"];
	observeDoc: Harness["observeDoc"];
	conversation: Harness["conversation"];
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
		return { commit, task, reopen, get snapshot() { return db!.snapshot.bind(db); }, get observeCommits() { return db!.observeCommits.bind(db); },
			get observeDoc() { return db!.observeDoc.bind(db) as Harness["observeDoc"]; }, get conversation() { return db!.conversation.bind(db); }, doc: () => db!.snapshot(Handoffs, context),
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
	assert.deepEqual(first, { handoff: "h1", message: "m2", opened: true, text: "Saved carts", from: root });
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

wireWatcher((team) => team === watcherTeam);
const teamRows = [[1, root.team, "Top profile name", root.agentId], [2, lead.team, "API", lead.agentId],
	[3, webTeam, "Web", "web"], [4, paymentsTeam, "Payments", "payments"], [5, watcherTeam, "Feedback", "feedback"]] as const;
const msg = { action: "message", lead: "API", text: "Saved carts\nPlease implement" } as const;
const update = { action: "report", handoff: "h1", text: "Update" } as const;
const ask = { action: "ask", handoff: "h1" } as const;
const cancel = { action: "cancel", handoff: "h1", text: "Superseded" } as const;
const notLead = "team is for a lead, in its current conversation.";
const notAccess = "This agent's access does not let it speak for its team.";
const watcherOnly = "A watcher only reports, to the person: use team with report.";
const unlinkedRefs = "Name work items only on a hand-off.";
const rawRefs = "Name at most 20 work items in one call.";
const mustSpeak = "A message must be 1 to 20,000 characters.";
const allow: typeof requireSwitch = async () => ({ ok: true, by: "switch" });
const resolve: ResolveTeamRef = async (_tx, sender, word) => word === "#1" ? { list: `pi2:${sender.team}`, number: 1 } : undefined;

async function calls(check: (f: Awaited<ReturnType<typeof teamFixture>>) => Promise<void>) {
	await store(async (f) => check(await teamFixture(f)));
}
async function teamFixture(f: Fixture) {
	const task = await f.task();
	const change = (mutate: (tx: Tx) => Promise<void>) => f.commit(mutate, context);
	await change(async (tx) => {
		const project = { id: root.team, name: "Shop", folder: null, orchestratorId: root.agentId, conversation: 1, earlier: [6], repository: null,
			settings: { withoutAsking: { startAgents: true } } } as Project;
		(await tx.doc(Projects)).projects[project.id] = project;
		for (const [conversation, id, name, agentId] of teamRows) {
			(await tx.doc(Agents)).agents[agentId] = { id: agentId, name, projectId: project.id } as AgentProfile;
			(await tx.doc(Library)).conversations[String(conversation)] = { agentId, projectId: project.id, access: "full" } as Meta;
			if (id === project.id) continue;
			await putTeam(tx, { id, projectId: project.id, lead: agentId, above: conversation === 4 ? lead.team : project.id, conversation,
				earlier: [], list: "own", withoutAsking: { startAgents: true } as Team["withoutAsking"], madeBy: { kind: "person" }, createdAt: 1, updatedAt: 1 });
		}
		const library = (await tx.doc(Library)).conversations;
		library["6"] = { ...library["1"]! };
		library["7"] = { ...library["1"]!, parent: 1 };
		(await tx.doc(Teams)).preview = { on: true, at: 1 };
	});
	const run = (conversationId: number, callId: string, args: TeamWriteArgs, permission = allow, resolver = resolve, snapshot = f.snapshot) => runTeamWrite({
		conversationId, task, callId, context, api: { commit: f.commit, snapshot, memo: async () => assert.fail("no Inbox in this test") },
	}, args, resolver, permission);
	const refuse = async (message: string, conversation: number, args: TeamWriteArgs, permission: typeof requireSwitch = async () => assert.fail("refused before approval"), resolver: ResolveTeamRef = resolve) => {
		const before = [await f.doc(), await f.receipts(task), await f.snapshot(Wakes, context)];
		await assert.rejects(run(conversation, "refuse", args, permission, resolver), { message });
		assert.deepEqual([await f.doc(), await f.receipts(task), await f.snapshot(Wakes, context)], before, "a refusal writes no row, receipt or arrival");
	};
	return { ...f, task, run, refuse, change, gate: (id: number, action: string) => f.commit((tx) => checkTeamCallerIn(tx, id, action), context) };
}

await test("first checks refuse before reading any argument other than action", () => calls(async ({ change, refuse, gate, run }) => {
	const guarded = [msg, update, ask, cancel].map((args) => new Proxy(args, { get(target, key) { assert.equal(key, "action"); return target.action; } }));
	const refuseAll = async (sentence: string, conversation: number, selected = guarded) => {
		for (const args of selected) await refuse(sentence, conversation, args);
	};
	await change(async (tx) => { (await tx.doc(Library)).conversations["1"]!.access = "read"; });
	await change(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
	await refuseAll(notLead, 1);
	await change(async (tx) => { (await tx.doc(Teams)).preview!.on = true; });
	for (const field of ["archivedAt", "deletedAt"] as const) {
		await change(async (tx) => { (await tx.doc(Projects)).projects[root.team]![field] = 1; });
		await refuseAll(notLead, 1);
		await change(async (tx) => { delete (await tx.doc(Projects)).projects[root.team]![field]; });
	}
	for (const conversation of [6, 7, 8]) await refuseAll(notLead, conversation);
	await change(async (tx) => { (await tx.doc(Library)).conversations["2"]!.archivedAt = 1; });
	await refuseAll(notLead, 2);
	await change(async (tx) => { delete (await tx.doc(Library)).conversations["2"]!.archivedAt; });
	await change(async (tx) => {
		(await tx.doc(Teams)).projects[root.team]!.teams[watcherTeam]!.removedAt = 1;
		(await tx.doc(Library)).conversations["5"]!.access = "read";
	});
	await refuseAll(notLead, 5);
	await change(async (tx) => { delete (await tx.doc(Teams)).projects[root.team]!.teams[watcherTeam]!.removedAt; });
	await refuseAll(watcherOnly, 5, guarded.filter(({ action }) => action !== "report"));
	await refuseAll(notAccess, 1);
	assert.equal((await gate(1, "list")).team, root.team);
	assert.deepEqual(await run(5, "watcher", { action: "report", text: "Internal" }), {
		text: "Reported to the person. Orchestrator is told only that you reported.",
	});
}));

await test("message refusals precede approval and follow the action's order", () => calls(async ({ refuse }) => {
	for (const [conversation, lead, sentence] of [
		[1, undefined, "Name the lead to message: one directly under you."],
		[1, "Unknown", "Unknown is not a lead you can see."],
		[3, "api", "Web and API speak through Orchestrator."],
		[2, "orchestrator", "Orchestrator is above you: use report."],
		[1, "payments", "Payments is under API: message API, which hands it on."],
	] as const) await refuse(sentence, conversation, { action: "message", lead, title: "t".repeat(201) });
	await refuse(mustSpeak, 1, { ...msg, lead: "Feedback", text: undefined, title: "t".repeat(201) });
	await refuse(mustSpeak, 1, { ...msg, text: "t".repeat(20_001) });
	await refuse("A hand-off's title can be at most 200 characters.", 1, { ...msg, lead: "Feedback", title: "t".repeat(201) });
	await refuse("Feedback is a watcher: it only proposes, reports and asks the person. Tell it something with inform: true.", 1,
		{ ...msg, lead: "Feedback", refs: Array(21).fill("#1") });
	for (const args of [{ ...msg, inform: true }, { action: "report", text: "Unasked" }] as const) {
		const conversation = args.action === "report" ? 2 : 1;
		const noResolve: ResolveTeamRef = async () => assert.fail("no refs resolved for these calls");
		await refuse(rawRefs, conversation, { ...args, refs: Array(21).fill("#1") }, undefined, noResolve);
		await refuse(unlinkedRefs, conversation, { ...args, refs: ["#1"] }, undefined, noResolve);
	}
	await refuse("API #45 is not on a list you can read.", 1, { ...msg, refs: ["API #45"] });
	await refuse("Denied by test", 1, msg, async () => ({ ok: false, reason: "Denied by test" }));
}));

await test("message, ask, cancel and default report enqueue for the checked recipient, once per call", () => calls(async ({ run, doc, observeDocuments, task, receipts, snapshot }) => {
	for (const [id, conversation, args, answer, message, to, question] of [
		["open", 1, { ...msg, lead: "aPi", title: "Saved carts endpoint", refs: ["#1"] }, "Opened h1 “Saved carts endpoint” for API. API is given it now, or once the project's limits allow, and reports back to you with team.", "m2", lead.team, "Send a message to a lead directly under this one, opening a hand-off."],
		["inform", 1, { ...msg, lead: "Feedback", inform: true }, "Told Feedback.", "m3", watcherTeam, "Send a message to a lead directly under this one."],
		["report", 2, { ...update, outcome: "blocked", refs: ["#1"] }, "Reported blocked on h1 “Saved carts endpoint” to Orchestrator.", "m4", root.team, undefined],
		["ask", 1, { ...ask, text: "How close?" }, "Asked API how h1 stands; its report will come back to you.", "m5", lead.team, "Ask a lead directly under this one how hand-off h1 stands."],
		["unasked", 2, { action: "report", text: "News" }, "Reported to Orchestrator.", "m6", root.team, undefined],
		["cancel", 1, cancel, "Orchestrator cancelled h1 “Saved carts endpoint”: stop work on it.", "m7", lead.team, undefined],
	] as const) {
		let asked = 0;
		const result = { text: answer, ...(id === "open" ? { details: { handoff: "h1", message } } : {}) };
		assert.deepEqual(await run(conversation, id, args, async (call, name, words) => {
			asked++;
			assert.equal(words, question);
			assert.equal(name, "startAgents");
			assert.deepEqual([call.tool, call.arguments, call.id, call.callId, call.conversationId], ["team", args, String(task), id, conversation]);
			return { ok: true, by: "switch" };
		}), result);
		assert.equal(asked, question === undefined ? 0 : 1);
		const after = await doc();
		assert.deepEqual(after?.messages[message]?.from, { team: conversation === 1 ? root.team : lead.team, agentId: conversation === 1 ? root.agentId : lead.agentId, conversationId: conversation, callId: id });
		const row = after!.messages[message]!;
		assert.deepEqual([row.to, row.text, row.kind, row.given], [to, args.text, args.action, null]);
		assert.equal(row.handoff, id === "unasked" || id === "inform" ? null : "h1");
		const wakes = (await snapshot(Wakes, context))!;
		const destination = teamRows.find(([, team]) => team === to)![0];
		const queued = wakes.arrived[destination]!.at(-1)!;
		assert.deepEqual(queued, { ...teamArrival(row), at: queued.at });
		assert.deepEqual(Object.values(wakes.arrived).flat().filter(({ ref }) => ref === message), [queued]);
		const changes: string[] = [], observer = observeDocuments(changes);
		try {
			assert.deepEqual(await run(conversation, id, { action: args.action }, async () => assert.fail("replay asked again")), result);
			assert.deepEqual(changes, []);
			assert.deepEqual(await doc(), after);
			assert.deepEqual(await snapshot(Wakes, context), wakes);
		} finally { observer.detach(); }
		assert.equal((await receipts(task))?.results[teamCallKey(id)]?.message, message);
	}
	const final = (await doc())?.handoffs.h1;
	assert.deepEqual([final?.state, final?.refs, final?.thread], ["cancelled", [ownRef, leadRef], ["m2", "m4", "m5", "m7"]]);
}));

await test("watcher report goes to the person, with one status only to the lead directly above", () => calls(async ({ run, change, doc, receipts, task, snapshot }) => {
	await change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[watcherTeam]!.above = apiTeam; });
	const args = { action: "report", text: "Report body stays with the person" } as const;
	const result = { text: "Reported to the person. API is told only that you reported." };
	for (let replay = 0; replay < 2; replay++) {
		assert.deepEqual(await run(5, "watcher-report", args, async () => assert.fail("a report needs no switch")), result);
		const { message } = (await receipts(task))!.results[teamCallKey("watcher-report")]!;
		const saved = (await doc())!.messages[message]!;
		assert.deepEqual([saved.to, saved.text, saved.given], ["person", args.text, null]);
		assert.equal(await snapshot(Wakes, context), undefined);
		const news = (await snapshot(Teams, context))!.projects[root.team]!.news;
		const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(saved.at);
		assert.deepEqual(news, { [apiTeam]: [{ id: "t1", kind: "team", text: `Feedback reported to the person at ${time}.`, ref: message, at: saved.at }] });
		assert.deepEqual((await snapshot(Projects, context))?.news, {});
	}
}));

await test("no arrival for an old receipt and no backfill for its message", () => calls(async ({ run, task, write, snapshot, doc }) => {
	const text = "API reads it with team list: pi² does not wake it for this yet.";
	const old = await write(task, opening, Date.now(), () => text);
	const before = await doc();
	assert.deepEqual(await run(1, opening.from.callId, { action: "message" }, async () => assert.fail("replay asked again")),
		{ text, details: { handoff: old.handoff, message: old.message } });
	assert.deepEqual(await doc(), before);
	assert.equal(await snapshot(Wakes, context), undefined);
}));

await test("linked actions check form, live relationship, ownership and closed state", () => calls(async ({ run, refuse, change }) => {
	await run(1, "open", msg);
	await refuse("The orchestrator reports to nobody: the person reads this conversation.", 1, { ...update, handoff: "not an id", text: "" });
	for (const [conversation, args, direction] of [[2, update, "to"], [1, ask, "by"], [1, cancel, "by"]] as const) {
		for (const handoff of ["constructor", "h", "h-1", "h1\n", "h0000000000000001", "H1"])
			await refuse(`That hand-off was not given ${direction} your team.`, conversation, { ...args, handoff });
		for (const handoff of ["h999", "h123456789012345"]) await refuse(`${handoff} was not given ${direction} your team.`, conversation, { ...args, handoff });
		await refuse(`h1 was not given ${direction} your team.`, 3, args);
	}
	await refuse("h1 was not given to your team.", 5, update);
	await refuse(mustSpeak, 2, { ...update, text: "" });
	await refuse(rawRefs, 2, { ...update, refs: Array(21).fill("#1") }, undefined, async () => assert.fail("raw count first"));
	await refuse("Denied by test", 1, ask, async () => ({ ok: false, reason: "Denied by test" }));
	await change(async (tx) => { (await tx.doc(Handoffs)).handoffs.h1!.projectId = "p-elsewhere"; });
	await refuse("h1 was not given by your team.", 1, ask);
	await change(async (tx) => { (await tx.doc(Handoffs)).handoffs.h1!.projectId = root.team; });
	const changedAbove = async (above: string) => change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[lead.team]!.above = above; });
	await changedAbove(webTeam);
	await refuse("h1 was not given to your team.", 2, update);
	await refuse("h1 was not given by your team.", 1, ask);
	await refuse("h1 was not given by your team.", 1, cancel);
	await changedAbove(root.team);
	for (const state of ["done", "failed", "ended", "cancelled"] as const) {
		await change(async (tx) => { (await tx.doc(Handoffs)).handoffs.h1!.state = state; });
		const wording = state === "cancelled" ? "cancelled by Orchestrator" : state;
		await refuse(`h1 is ${wording}: it takes no more reports.`, 2, { ...update, text: "" });
		await refuse(`h1 is ${wording}: there is nothing to ask.`, 1, ask);
		await refuse(`h1 is ${wording}: there is nothing to cancel.`, 1, cancel);
	}
	const toPayments = await run(2, "payments", { ...msg, lead: "Payments" });
	const handoff = toPayments.details!.handoff;
	assert.deepEqual(await run(2, "cancel-payments", { ...cancel, handoff }), { text: `API cancelled ${handoff} “Saved carts”: stop work on it.` });
	await refuse(`${handoff} is cancelled by API: it takes no more reports.`, 4, { ...update, handoff });
}));

await test("the 200th message is accepted, the 201st report or ask is not, and cancel still commits", () => calls(async ({ run, refuse, change, doc, receipts, task }) => {
	await run(1, "open", msg);
	for (let i = 2; i < 200; i++) await run(2, `report-${i}`, update);
	const cap = "h1 already has 200 messages: it takes no more.";
	let full;
	await assert.rejects(run(1, "waiting-ask", ask, async () => {
		// An approval can be outstanding while a report fills the last slot.
		await run(2, "last", update);
		full = await doc();
		return { ok: true, by: "switch" };
	}), { message: cap });
	assert.equal((await doc())?.handoffs.h1?.thread.length, 200);
	assert.deepEqual(await doc(), full);
	assert.equal((await receipts(task))?.results[teamCallKey("waiting-ask")], undefined);
	await refuse(cap, 2, { ...update, outcome: "done" });
	await refuse(cap, 1, ask);
	await run(1, "cancel", cancel);
	assert.deepEqual([(await doc())?.handoffs.h1?.thread.length, (await doc())?.handoffs.h1?.state], [201, "cancelled"]);
	await change(async (tx) => { (await tx.doc(Handoffs)).next = 999_999_999_999_999; });
	const last = (await run(1, "last-opening", msg)).details!;
	assert.equal(last.handoff, "h999999999999999");
	assert.deepEqual(await run(1, "last-cancel", { ...cancel, handoff: last.handoff }), { text: "Orchestrator cancelled h999999999999999 “Saved carts”: stop work on it." });
	await refuse("Hand-off ids are exhausted.", 1, msg, allow);
}));

await test("start approval is checked again for its call, switch and standing at the write", () => calls(async ({ run, refuse, change }) => {
	const setSwitch = (on: boolean) => change(async (tx) => { (await tx.doc(Projects)).projects[root.team]!.settings.withoutAsking.startAgents = on; });
	await refuse(PERMISSION_CHANGED, 1, msg, async () => { await setSwitch(false); return { ok: true, by: "switch" }; });
	const once = (task: string, call: string, conversation: number, name: "startAgents" | "merge" = "startAgents"): Awaited<ReturnType<typeof requireSwitch>> => ({
		ok: true, by: "approval", receipt: { task, call, conversation, name },
	});
	await refuse(PERMISSION_CHANGED, 1, msg, async (call) => once(call.id, "not this call", call.conversationId));
	await refuse(PERMISSION_CHANGED, 1, msg, async (call) => once("another-task", call.callId, call.conversationId));
	await refuse(PERMISSION_CHANGED, 1, msg, async (call) => once(call.id, call.callId, 2));
	await refuse(PERMISSION_CHANGED, 1, msg, async (call) => once(call.id, call.callId, call.conversationId, "merge"));
	await refuse(PERMISSION_CHANGED, 1, msg, async (call) => {
		await change(async (tx) => { (await tx.doc(Library)).conversations["1"]!.access = "read"; });
		return once(call.id, call.callId, call.conversationId);
	});
	await change(async (tx) => { (await tx.doc(Library)).conversations["1"]!.access = "ask"; });
	await refuse(PERMISSION_CHANGED, 1, msg, async (call) => {
		await change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[lead.team]!.above = webTeam; });
		return once(call.id, call.callId, call.conversationId);
	});
	await change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[lead.team]!.above = root.team; });
	assert.ok((await run(1, "allowed", msg, async (call) => once(call.id, call.callId, call.conversationId))).details);
}));

const namedLead = "Name the lead to message: one directly under you.";
const unseenLead = (name: string) => `${name} is not a lead you can see.`;

await test("cousin, distant ancestor and removed lead are indistinguishable from an unknown name", async (t) => {
	for (const [label, conversation, wanted, set] of [
		["cousin", 4, "Feedback", async (tx: Tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[watcherTeam]!.above = webTeam; }],
		["two levels above", 4, "Orchestrator", async () => {}],
		["removed", 1, "API", async (tx: Tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!.removedAt = 1; }],
	] as const) await t.test(label, () => calls(async ({ change, refuse }) => {
		await change(set);
		await refuse(unseenLead(wanted), conversation, { ...msg, lead: wanted });
		if (wanted !== "Orchestrator") {
			await change(async (tx) => { (await tx.doc(Agents)).agents[wanted.toLowerCase()]!.name = "Changed"; });
			await refuse(unseenLead(wanted), conversation, { ...msg, lead: wanted });
		}
	}));
});

await test("only visible leads count: a direct tie refuses, a cousin's name does not", () => calls(async ({ change, refuse, run, doc }) => {
	await change(async (tx) => { (await tx.doc(Agents)).agents.web!.name = "API"; });
	await refuse(namedLead, 1, msg);
	const nested = "t-00000000-0000-0000-0000-000000000005";
	await change(async (tx) => {
		(await tx.doc(Agents)).agents.nested = { id: "nested", name: "Shared", projectId: root.team } as AgentProfile;
		(await tx.doc(Library)).conversations[8] = { agentId: "nested", projectId: root.team, access: "full" } as Meta;
		const tree = (await tx.doc(Teams)).projects[root.team]!;
		await putTeam(tx, { ...tree.teams[paymentsTeam]!, id: nested, lead: "nested", above: paymentsTeam, conversation: 8 });
		tree.teams[watcherTeam]!.above = webTeam;
		(await tx.doc(Agents)).agents.feedback!.name = "Shared";
	});
	const result = await run(4, "direct", { ...msg, lead: "Shared" });
	assert.equal((await doc())?.messages[result.details!.message]?.to, nested);
}));

await test("malformed lead names are not echoed", () => calls(async ({ refuse }) => {
	for (const lead of ["API\nInjected", "API\tText", "A".repeat(201)]) await refuse(namedLead, 1, { ...msg, lead });
}));

await test("malformed work references are not echoed or passed to the resolver", () => calls(async ({ refuse }) => {
	for (const word of ["API\n#1", `${"A".repeat(201)} #1`, "API #0", "API #1234567890123456", "no item number"])
		await refuse("That work item is not on a list you can read.", 1, { ...msg, refs: [word] }, undefined, async () => assert.fail("malformed ref reached resolver"));
}));

await test("pause is placement's hold, not a reason to lose the approved message", () => calls(async ({ change, run, snapshot }) => {
	const pause = () => change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!.paused = { at: 1, by: "person" }; });
	await run(1, "paused-during-approval", msg, async () => { await pause(); return { ok: true, by: "switch" }; });
	await run(1, "already-paused", ask);
	assert.deepEqual((await snapshot(Wakes, context))?.arrived[2]?.map(({ key, person }) => [key, person]), [["team:m2", undefined], ["team:m3", undefined]]);
}));

await test("start approval rechecks preview, project, caller and target separately", async (t) => {
	for (const [label, flip] of [
		["preview off", async (tx: Tx) => { (await tx.doc(Teams)).preview!.on = false; }],
		["project gone", async (tx: Tx) => { delete (await tx.doc(Projects)).projects[root.team]; }],
		["caller replaced", async (tx: Tx) => { (await tx.doc(Projects)).projects[root.team]!.conversation = 6; }],
		["target removed", async (tx: Tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!.removedAt = 1; }],
		["target replaced", async (tx: Tx) => {
			const row = (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!;
			row.earlier = [2];
			row.conversation = 8;
			const { conversations } = await tx.doc(Library);
			conversations[8] = { ...conversations[2]! };
		}],
	] as const) await t.test(label, () => calls(async ({ change, refuse }) => {
		await refuse(PERMISSION_CHANGED, 1, msg, async (call, name) => {
			await change(flip);
			return { ok: true, by: "approval", receipt: { task: call.id, call: call.callId, conversation: call.conversationId, name } };
		});
	}));
});

await test("ingress refuses a missing current destination or one from another project", () => calls(async ({ change, refuse }) => {
	await change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!.conversation = null; });
	await refuse(PERMISSION_CHANGED, 1, msg);
	await change(async (tx) => { (await tx.doc(Library)).conversations[1]!.projectId = "p-other"; });
	await refuse(PERMISSION_CHANGED, 3, { action: "report", text: "For my lead only" });
}));

await test("approval sees a frozen copy and later mutations of the input do not change the write", () => calls(async ({ run, doc }) => {
	const args = { ...msg, title: "Approved title", text: "Approved text", inform: false, refs: ["#1"] };
	const result = await run(1, "freeze", args, async ({ arguments: shown }) => {
		const shownArgs = shown as typeof args;
		assert.notEqual(shownArgs, args);
		assert.notEqual(shownArgs.refs, args.refs);
		assert.ok(Object.isFrozen(shownArgs) && Object.isFrozen(shownArgs.refs));
		args.title = "Later title";
		args.text = "Later text";
		args.refs[0] = "#2";
		args.inform = true;
		return { ok: true, by: "switch" };
	});
	const after = await doc(), { handoff, message } = result.details!;
	assert.deepEqual([after?.handoffs[handoff]?.title, after?.messages[message]?.text, after?.handoffs[handoff]?.refs], ["Approved title", "Approved text", [ownRef]]);
}));

await test("the complete prepared call must still match after approval", () => calls(async ({ refuse, commit, snapshot, task, doc, receipts }) => {
	const ref = { ...ownRef };
	await refuse(PERMISSION_CHANGED, 1, { ...msg, refs: ["#1"] }, async () => {
		ref.number = 2; // A resolver can reuse an object; it does not own the approved value.
		return { ok: true, by: "switch" };
	}, async () => ref);
	let visible = true;
	await refuse(PERMISSION_CHANGED, 1, { ...msg, refs: ["#1"] }, async () => {
		visible = false;
		return { ok: true, by: "switch" };
	}, async () => visible ? ownRef : undefined);
	const site = { conversationId: 1, task, callId: "approved", context, api: { commit, snapshot, memo: async () => assert.fail("no Inbox") } };
	await assert.rejects(runTeamWrite(site, msg, resolve, async () => {
		site.callId = "different"; // Change one prepared field, keeping target and refs unchanged.
		return { ok: true, by: "switch" };
	}), { message: PERMISSION_CHANGED });
	assert.equal(await doc(), undefined);
	assert.equal(await receipts(task), undefined);
}));

await test("replay is owned on the snapshot and both writing-commit paths", async (t) => {
	for (const where of ["snapshot", "non-start commit", "start commit"] as const) await t.test(where, () => calls(async ({ run, doc }) => {
		const callId = "colliding-call";
		let before;
		if (where !== "start commit") {
			await run(1, callId, msg);
			before = await doc();
			await assert.rejects(run(2, callId, update, undefined, undefined, where === "snapshot" ? undefined : async () => undefined), { message: PERMISSION_CHANGED });
		} else {
			await assert.rejects(run(1, callId, msg, async () => {
				await run(2, callId, { action: "report", text: "Private report" });
				before = await doc();
				return { ok: true, by: "switch" };
			}), { message: PERMISSION_CHANGED });
		}
		assert.deepEqual(await doc(), before);
	}));
});

await test("twenty raw refs resolve and an ask can itself take slot 200", () => calls(async ({ run, refuse, doc, change }) => {
	let resolved = 0;
	const opener = await run(1, "open", { ...msg, refs: Array(20).fill("#1") }, allow, async (...args) => { resolved++; return resolve(...args); });
	assert.equal(resolved, 40, "twenty before approval, twenty at the writing commit");
	const { handoff, message } = opener.details!;
	assert.deepEqual((await doc())?.handoffs[handoff]?.refs, [ownRef]);
	await change(async (tx) => { (await tx.doc(Handoffs)).handoffs[handoff]!.thread = Array(199).fill(message); });
	await run(1, "slot-200", { ...ask, handoff });
	const after = await doc(), last = after?.handoffs[handoff]?.thread[199];
	assert.equal(after?.handoffs[handoff]?.thread.length, 200);
	assert.equal(after?.messages[last!]?.kind, "ask");
	await refuse(`${handoff} already has 200 messages: it takes no more.`, 1, { ...ask, handoff });
}));

const dec7 = (hour: number, minute = 0) => new Date(2025, 11, 7, hour, minute).getTime();
const emptyList = "Nothing to list: no teams under or beside you, no hand-offs, messages or reports.";
const listFacts: TeamListReaders = {
	leadState: async (_tx, id) => id === apiTeam || id === webTeam ? "working" : "idle",
	needsPerson: async (_tx, id) => id === apiTeam ? 1 : id === webTeam ? 2 : 0,
	listName: async (_tx, list) => list === ownRef.list ? "Shop" : list === leadRef.list ? "API" : "Payments",
	watcherCounts: async () => ({ proposals: 3, questions: 1 }),
};
async function lists(check: (f: Awaited<ReturnType<typeof listFixture>>) => Promise<void>) {
	await calls(async (f) => check(await listFixture(f)));
}
async function listFixture(f: Awaited<ReturnType<typeof teamFixture>>) {
	const list = async (conversationId: number, callId: string, facts: Partial<TeamListReaders> = {}, args: unknown = {}, now = dec7(16), commit = f.commit) =>
		(await runTeamList({ api: { commit }, context, task: f.task, callId, conversationId }, args, { ...listFacts, ...facts }, now)).text;
	const give = (conversationId: number, ...ids: string[]) => f.commit((tx) => giveTeamItems(tx, { ids, at: dec7(16) }, conversationId), context);
	const write = (callId: string, call: TeamCall, at = dec7(14, 2)) => f.write(f.task, { ...call, from: { ...call.from, callId } }, at);
	const arrived = (id: number, ...ids: string[]) => f.change(async (tx) => {
		const doc = await tx.doc(Wakes);
		const row = (key: string, kind: Arrived["kind"]): Arrived => ({ key, kind, ref: key, at: dec7(15), ended: "", text: "not authoritative", label: "" });
		doc.arrived[String(id)] = [...ids.map((id) => row(`team:${id}`, "team")), row("bg:other", "background")];
		for (const { key, at } of doc.arrived[String(id)]!) doc.seen[key] = at;
	});
	return { ...f, list, give, write, arrived, wakes: () => f.snapshot(Wakes, context) };
}

await test("wakeAbove false stays read-only, is not inherited, and cannot restore removed standing", () => lists(async ({ change, run, refuse, receipts, task, wakes, list, doc }) => {
	const report = (text: string) => ({ action: "report", text } as const);
	await change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!.wakeAbove = false; });
	await run(4, "inherits-nothing", report("Payments to API"));
	await run(2, "read-only", report("API to Orchestrator"));
	const saved = (await receipts(task))!.results;
	const [down, up] = ["inherits-nothing", "read-only"].map((key) => saved[teamCallKey(key)]!.message) as [string, string];
	const queue = await wakes();
	assert.deepEqual(Object.keys(queue!.arrived), ["2"]);
	assert.deepEqual(queue?.arrived[2]?.map(({ ref }) => ref), [down]);
	assert.equal(queue?.seen[`team:${up}`], undefined, "no second queue for a deferred report");
	assert.equal((await doc())?.messages[up]?.given, null);
	assert.match(await list(1, "read-report"), /API reported:\nAPI to Orchestrator/u);
	assert.equal((await doc())?.messages[up]?.given?.by, "read");
	assert.doesNotMatch(await list(1, "read-again"), /API to Orchestrator/u);
	await change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!.removedAt = 1; });
	await refuse(notLead, 4, report("Ancestor removed"));
}));

await test("stable team key and status-only queue envelope", () => store(async (fixture) => {
	const { commit, task, reopen } = fixture;
	const taskId = await task();
	const queue = () => commit(async (tx) => {
		const receipt = await recordTeamCallIn(tx, taskId, opening, answer, 1);
		const message = (await tx.doc(Handoffs)).messages[receipt.message]!;
		const envelope = teamArrival(message);
		await arriveIn(tx, lead.conversationId, envelope);
		return envelope;
	}, context);
	const envelope = await queue();
	assert.deepEqual(envelope, { key: "team:m2", kind: "team", ref: "m2", label: "team item", ended: "arrived", text: "" });
	assert.equal(teamWakeId(envelope), "m2");
	assert.equal(wakeMarker({ items: [envelope] }), "pi² woke the agent: team item arrived");
	for (const item of [{ ...envelope, kind: "wakeup" as const }, { ...envelope, key: "team:m3" }, { ...envelope, ref: "m3" },
		...["", "m02", "m0", "m2\n", "m9007199254740992"].map((ref) => ({ ...envelope, ref, key: `team:${ref}` }))]) {
		assert.equal(teamWakeId(item), undefined);
	}
	await reopen();
	assert.deepEqual(await queue(), envelope);
	const queued = (await fixture.snapshot(Wakes, context))?.arrived[String(lead.conversationId)];
	assert.deepEqual(queued, [{ ...envelope, at: queued?.[0]?.at }]);
}));

function snapshotGiven(commit: Fixture["commit"], to: number, items: Parameters<typeof giveTeamItems>[1]) {
	return commit(async (tx) => {
		const { given } = await giveTeamItems(tx, items, to);
		// A test may compare against later store contents; the giving transaction's overlays cannot outlive it.
		return JSON.parse(JSON.stringify(given)) as typeof given;
	}, context);
}

await test("only given ids join an ordered mixed batch", () => lists(async ({ write, change, doc, reopen, commit }) => {
	const at = dec7(13);
	await change(async (tx) => { (await tx.doc(Handoffs)).next = 8; });
	const inform = (text: string, sent: number) => write(text, { ...opening, inform: true, text }, sent);
	const late = await inform("Latest", at + 3);
	const nine = await inform("First at the same time", at + 2);
	const ten = await inform("Second at the same time", at + 2);
	const old = await inform("Oldest", at);
	const extra = await inform("No envelope", at);
	const read = await inform("Already read", at);
	const pending = await inform("Not given", at);
	await reopen();
	const readReceipts = await snapshotGiven(commit, 2, { ids: [read.message], by: "read", at });
	const given = await snapshotGiven(commit, 2, { ids: [late, ten, nine, old, extra, read].map(({ message }) => message), at });
	const saved = (await doc())!.messages;
	const candidate = ({ message }: TeamCallReceipt): Arrived => ({ ...teamArrival(saved[message]!), at: at + 50, text: "Not the given body" });
	const before: Arrived = { ...candidate(late), kind: "background", at: at - 1, text: "Legacy text" };
	const between: Arrived = { ...before, key: "chat:5", ref: "5", kind: "subchat", at: at + 1 };
	const earlierLegacy: Arrived = { ...between, key: "chat:6", ref: "6", at: at - 2 };
	const after: Arrived = { ...between, key: "chat:7", ref: "7", at: at + 3 };
	const watcher = { ...saved[extra.message]!, id: "m90", to: "person", kind: "report" as const };
	const items = [candidate(late), before, candidate(ten), between, candidate(nine), earlierLegacy, after, candidate(old),
		{ ...candidate(late), at: at + 100 }, { ...candidate(extra), ref: pending.message }, candidate(read), candidate(pending),
		{ ...candidate(extra), key: "team:m91", ref: "m91" }, { ...teamArrival(watcher), at }];
	const receipts = [...given].reverse().concat(readReceipts, [
		{ message: saved[pending.message]!, sender: "Orchestrator" }, { message: watcher, sender: "Watcher" },
	]);
	const unchanged = JSON.stringify({ items, receipts });
	const entries = assembleTeamWake(items, receipts);
	assert.deepEqual(entries.map(({ item }) => item.key), [before.key, `team:${old.message}`, between.key, earlierLegacy.key,
		`team:${nine.message}`, `team:${ten.message}`, after.key, `team:${late.message}`]);
	assert.deepEqual(entries.filter(({ item }) => item.kind !== "team"), [before, between, earlierLegacy, after].map((item) => ({ item })));
	assert.deepEqual(entries.filter(({ team }) => team !== undefined).map(({ item, team }) => [item.ref, item.at, item.text, team!.message]),
		[old, nine, ten, late].map(({ message }) => [message, at + 50, `Orchestrator tells you:\n${saved[message]!.text}`, message]));
	assert.equal(JSON.stringify({ items, receipts }), unchanged);
}));

await test("inform/unasked carry given body, linked items never do", () => lists(async ({ write, commit, change }) => {
	const opened = await write("open", opening);
	const handoff = opened.handoff!, label = `${handoff} “Saved carts”`;
	const asked = await write("ask", { ...follow, handoff, text: "How about tests?" });
	const linked = await write("linked", { ...report, handoff, outcome: "blocked" });
	const cancelled = await write("cancel", { ...follow, kind: "cancel", handoff, text: "Scope changed" });
	const informed = await write("inform", { ...opening, inform: true, text: "I" });
	const body = "R".repeat(20_000);
	const unasked = await write("unasked", { ...report, handoff: undefined, text: body });
	const down = await snapshotGiven(commit, 2, { ids: [opened, asked, cancelled, informed].map(({ message }) => message) });
	const up = await snapshotGiven(commit, 1, { ids: [linked.message, unasked.message] });
	await change(async (tx) => {
		const { messages, handoffs } = await tx.doc(Handoffs);
		messages[informed.message]!.text = "Later inform";
		messages[unasked.message]!.text = "Later report";
		handoffs[handoff]!.title = "Later title";
	});
	const assemble = (given: typeof down) => assembleTeamWake(given.map(({ message }) => ({ ...teamArrival(message), at: message.at })), given);
	const forLead = assemble(down), forTop = assemble(up);
	assert.deepEqual(forLead.map(({ item }) => item.text), [`Orchestrator gave you ${label}:\n${opening.text}`,
		`Orchestrator asks how ${label} stands. Answer with team report.\nHow about tests?`,
		`Orchestrator cancelled ${label}: stop work on it.\nScope changed`, "Orchestrator tells you:\nI"]);
	assert.deepEqual(forTop.map(({ item }) => item.text), [`API reported blocked on ${label}:\nUpdate`, `API reported:\n${body}`]);
	assert.deepEqual(forLead.map(({ team }) => team), [
		{ message: opened.message, kind: "message", from: root.team, handoff },
		{ message: asked.message, kind: "ask", from: root.team, handoff },
		{ message: cancelled.message, kind: "cancel", from: root.team, handoff },
		{ message: informed.message, kind: "message", from: root.team, handoff: null, text: "I" },
	]);
	assert.deepEqual(forTop.map(({ team }) => team), [
		{ message: linked.message, kind: "report", from: lead.team, handoff, outcome: "blocked" },
		{ message: unasked.message, kind: "report", from: lead.team, handoff: null, text: body },
	]);
	for (const text of ["", body + "R"]) {
		assert.deepEqual(assemble([{ ...up[1]!, message: { ...up[1]!.message, text } }])[0]?.team,
			{ message: unasked.message, kind: "report", from: lead.team, handoff: null });
	}
	for (const kind of ["ask", "cancel"] as const) {
		assert.deepEqual(assemble([{ ...up[1]!, message: { ...up[1]!.message, kind, outcome: "done" } }])[0]?.team,
			{ message: unasked.message, kind, from: lead.team, handoff: null });
	}
	assert.equal(wakeMarker({ items: [...forLead, ...forTop].map(({ item, team }) => ({ ...item, team })) }),
		`pi² woke the agent: ${Array(6).fill("team item arrived").join("; ")}`);
}));

await test("list renders the five parts in contract words; beside you shows state alone", () => lists(async ({ list, write, change }) => {
	await change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[webTeam]!.list = "above"; });
	const incoming = await write("from-root", { ...opening, title: "Order history" });
	const sibling = await write("to-web", { ...opening, to: webTeam, title: "SIBLING TITLE", text: "SIBLING BODY" });
	const sent = await write("to-payments", { ...opening, from: lead, to: paymentsTeam, title: "Saved carts endpoint" }, new Date(2025, 11, 6, 14, 2).getTime());
	await write("ask-root", { ...follow, handoff: incoming.handoff! }, dec7(15));
	await write("inform", { ...opening, inform: true, text: "A separate instruction" });
	const payments = { team: paymentsTeam, agentId: "payments", conversationId: 4, callId: "unused" };
	await write("unasked", { ...report, from: payments, to: apiTeam, handoff: undefined, text: "Other progress" }, dec7(15));
	await write("progress", { ...report, from: payments, to: apiTeam, handoff: sent.handoff! }, dec7(15, 30));
	await write("person", { ...report, from: { ...payments, team: watcherTeam }, to: "person", handoff: undefined, text: "PERSON ONLY" });
	assert.equal(await list(2, "all-parts", { listName: async (_tx, id) => {
		assert.equal(id, `pi2:${paymentsTeam}`, "no sibling list looked up");
		return "Payments";
	} }), [
		"Payments (under you; level 2): idle; 0 need the person; list Payments; 1 open hand-off.",
		"Beside you: Web (working, 2 need the person).",
		"Beside you: Feedback (idle, 0 need the person).",
		`${sent.handoff} “Saved carts endpoint” to Payments: open since 6 Dec 14:02; last report 15:30, progress.`,
		`Orchestrator gave you ${incoming.handoff} “Order history”:\n${opening.text}`,
		`Orchestrator asks how ${incoming.handoff} “Order history” stands. Answer with team report.`,
		"Orchestrator tells you:\nA separate instruction",
		"Payments reported:\nOther progress",
		`Payments reported progress on ${sent.handoff} “Saved carts endpoint”:\nUpdate`,
	].join("\n"));
	assert.equal(await list(1, "whole-tree"), [
		"API (under you; level 1): working; 1 needs the person; list API; 2 open hand-offs.",
		"Payments (under API; level 2): idle; 0 need the person; list Payments; 1 open hand-off.",
		"Web (under you; level 1): working; 2 need the person; list Shop; 1 open hand-off.",
		"Feedback (a watcher, under you): idle; 3 proposals waiting; 1 question for the person.",
		`${incoming.handoff} “Order history” to API: open since 14:02; no report yet.`,
		`${sibling.handoff} “SIBLING TITLE” to Web: open since 14:02; no report yet.`,
	].join("\n"));
	await change(async (tx) => {
		const web = (await tx.doc(Teams)).projects[root.team]!.teams[webTeam]!;
		(await tx.doc(Agents)).agents.hidden = { id: "hidden", name: "SIBLING CHILD", projectId: root.team } as AgentProfile;
		await putTeam(tx, { ...web, id: web.id.slice(0, -1) + "9", lead: "hidden", above: web.id, conversation: null });
	});
	await write("other project", { ...opening, projectId: "other", inform: true, text: "OTHER PROJECT" });
	assert.doesNotMatch(await list(2, "private"), /SIBLING|OTHER PROJECT/);
}));

await test("outgoing history hides former recipients; titles stay within their quotes", () => lists(async ({ list, write, give, change, doc }) => {
	const raw = "Quoted” then\r\n\u2028\u2029next", title = "Quoted’ then next";
	const row = await write("sent", opening);
	await change(async (tx) => { (await tx.doc(Handoffs)).handoffs[row.handoff!]!.title = raw; });
	assert.match(teamItemText((await give(2, row.message)).given[0]!), new RegExp(`“${title}”:`));
	assert.match(await list(2, "in"), new RegExp(`“${title}”:`));
	await write("done", { ...report, handoff: row.handoff!, outcome: "done" }, new Date(2025, 11, 8, 9, 10).getTime());
	for (const reason of ["moved", "removed"]) {
		await change(async (tx) => {
			const api = (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!;
			api.above = reason === "moved" ? webTeam : root.team;
			if (reason === "removed") api.removedAt = 1;
		});
		assert.ok((await list(1, reason, {}, {}, new Date(2025, 11, 9, 8).getTime())).includes(`${row.handoff} “${title}” to a lead no longer under you: done 8 Dec 09:10.`));
	}
	assert.equal((await doc())?.handoffs[row.handoff!]?.title, raw);
}));

await test("list uses report age and the blocked transition; all unread messages on closed hand-offs are given", () => lists(async ({ list, write, change, doc }) => {
	const old = await write("old", opening), stale = await write("stale", { ...opening, title: "Stale" });
	const yesterday = new Date(2025, 11, 8, 9, 10).getTime(), today = new Date(2025, 11, 9, 7, 5).getTime();
	const recent = await write("recent", { ...opening, title: "Recent", text: "Pending opener on a done hand-off" });
	const cancelled = await write("cancelled", { ...opening, title: "Cancelled", text: "Pending opener before cancel" }, yesterday);
	const expired = await write("expired", { ...opening, title: "EXPIRED" }, dec7(13));
	const fallback = await write("fallback", { ...opening, title: "Fallback" }, today);
	await change(async (tx) => { (await tx.doc(Handoffs)).handoffs[fallback.handoff!]!.state = "blocked"; });
	await write("blocked", { ...report, handoff: stale.handoff!, outcome: "blocked" }, dec7(15));
	await write("stale report", { ...report, handoff: stale.handoff!, outcome: "blocked" }, dec7(15, 30));
	await write("done", { ...report, handoff: recent.handoff!, outcome: "done" }, yesterday);
	await write("failed", { ...report, handoff: expired.handoff!, outcome: "failed" }, dec7(13));
	const asked = await write("pending ask", { ...follow, handoff: cancelled.handoff! }, yesterday);
	const stopped = await write("cancel", { ...follow, kind: "cancel", handoff: cancelled.handoff!, text: "Not needed" }, today);
	const now = new Date(2025, 11, 9, 8).getTime();
	const text = await list(1, "statuses", {}, {}, now);
	assert.deepEqual(text.split("\n").filter((line) => line.startsWith("h")), [
		`${old.handoff} “Saved carts” to API: open since 7 Dec 14:02; no report in a day.`,
		`${stale.handoff} “Stale” to API: blocked since 7 Dec 15:00; last report 7 Dec 15:30, blocked; no report in a day.`,
		`${recent.handoff} “Recent” to API: done 8 Dec 09:10.`,
		`${cancelled.handoff} “Cancelled” to API: cancelled 07:05.`,
		`${fallback.handoff} “Fallback” to API: blocked since 07:05; no report yet.`,
	]);
	const received = await list(2, "closed", {}, {}, now);
	const lines = [
		`Orchestrator gave you ${fallback.handoff} “Fallback”:`,
		`Orchestrator gave you ${recent.handoff} “Recent”:\nPending opener on a done hand-off`,
		`Orchestrator gave you ${cancelled.handoff} “Cancelled”:\nPending opener before cancel`,
		`Orchestrator asks how ${cancelled.handoff} “Cancelled” stands. Answer with team report.`,
		`Orchestrator cancelled ${cancelled.handoff} “Cancelled”: stop work on it.\nNot needed`,
	];
	let previous = -1;
	for (const line of lines) { const at = received.indexOf(line); assert.ok(at > previous, line); previous = at; }
	for (const { message } of [recent, expired, cancelled, asked, stopped]) {
		assert.deepEqual((await doc())?.messages[message]?.given, { by: "read", at: now, conversationId: 2 });
	}
	assert.doesNotMatch(await list(2, "closed-once"), /Pending opener|Not needed|gave you .*Cancelled/);
}));

await test("list cuts sections independently; their overflow messages stay queued and unread", () => lists(async ({ list, write, doc, arrived, wakes }) => {
	const overflow: string[] = [];
	for (let n = 0; n <= 30; n++) {
		const openingReceipt = await write(`open${n}`, { ...opening, title: `Work ${n}`, text: `Opener ${n}` }, dec7(14, n === 1 ? 1 : 2));
		const inform = await write(`inform${n}`, { ...opening, inform: true, text: `Inform ${n}` });
		const loose = await write(`report${n}`, { ...report, handoff: undefined, text: `Report ${n}` });
		if (n === 30) overflow.push(openingReceipt.message, inform.message, loose.message);
	}
	await arrived(2, ...overflow.slice(0, 2));
	const lower = await list(2, "capped");
	assert.ok(lower.indexOf("Opener 1\n") < lower.indexOf("Opener 0\n"), "oldest pending text first, even out of allocation order");
	const upper = await list(1, "capped-above");
	for (const [text, shown, hidden] of [[lower, "Opener 29", "Opener 30"], [lower, "Inform 29", "Inform 30"],
		[upper, "Work 29", "Work 30"], [upper, "Report 29", "Report 30"]] as const) {
		assert.ok(text.includes(shown));
		assert.ok(!text.includes(hidden));
	}
	for (const text of [lower, upper]) assert.equal(text.split("\n").filter((line) => line === "and 1 more").length, 2);
	for (const id of overflow) assert.equal((await doc())?.messages[id]?.given, null);
	assert.equal((await wakes())?.arrived["2"]?.length, 3);
	assert.match(await list(2, "next"), /Opener 30\n[\s\S]*Inform 30/);
	assert.match(await list(1, "next-above"), /Report 30/);
}));

await test("descendant and sibling caps; reads stay bounded with more senders and hand-offs", () => lists(async ({ list, change, write, commit }) => {
	const add = async (start: number, end: number) => {
		for (let n = start; n < end; n++) {
			const id = `t-00000000-0000-0000-0000-${String(n).padStart(12, "0")}`, agentId = `agent-${n}`;
			await change(async (tx) => {
				const teams = (await tx.doc(Teams)).projects[root.team]!.teams;
				(await tx.doc(Agents)).agents[agentId] = { id: agentId, name: `Lead ${n}`, projectId: root.team } as AgentProfile;
				await putTeam(tx, { ...teams[webTeam]!, id, lead: agentId, conversation: null, createdAt: n });
			});
			const row = await write(`open${n}`, { ...opening, to: id });
			await write(`report${n}`, { ...report, from: { ...lead, team: id, agentId }, handoff: row.handoff! });
		}
	};
	const readsAt = async (call: string) => {
		let reads = 0;
		const counted: Harness["commit"] = (fn, ctx) => commit((tx) => fn(new Proxy(tx, { get: (target, key) => key !== "doc"
			? Reflect.get(target, key) : (...args: unknown[]) => { reads++; return Reflect.apply(tx.doc, tx, args); } })), ctx);
		assert.match(await list(1, call, {}, {}, dec7(16), counted), /Lead 35 .*1 open hand-off/);
		return reads;
	};
	await add(10, 41);
	const small = await readsAt("small");
	for (const [id, extra, last] of [[1, 5, 35], [2, 3, 37]] as const) {
		const rows = (await list(id, "team-cap" + id)).split("\n").filter((line) => id === 1 || !line.startsWith("Payments"));
		assert.match(rows[29]!, new RegExp(`Lead ${last} `));
		assert.equal(rows[30], `and ${extra} more`);
	}
	await add(41, 103);
	assert.equal(await readsAt("large"), small);
}));

await test("read and wake settle once in both orders, with an atomic arrived removal and durable replay", () => lists(async ({ list, write, doc, give, arrived, wakes, reopen, observeDocuments, commit, change }) => {
	const early = await write("early", { ...opening, inform: true, text: "Read first" });
	for (const id of [2, 3, 8, 9]) await arrived(id, early.message);
	await change(async (tx) => {
		(await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!.earlier = [9];
		const library = (await tx.doc(Library)).conversations;
		library["9"] = { ...library["2"]! };
		library["8"] = { ...library["2"]!, projectId: "other" };
		const wakes = await tx.doc(Wakes);
		wakes.held["2"] = { why: "stopped", since: 1 };
		wakes.woken["2"] = [1];
	});
	const before = await doc(), queued = await wakes();
	assert.deepEqual(await give(3, early.message), { given: [], letGo: [] });
	assert.deepEqual(await doc(), before);
	assert.deepEqual(await wakes(), queued);
	const abort: Harness["commit"] = (fn, ctx) => commit(async (tx) => { await fn(tx); throw new Error("rollback"); }, ctx);
	await assert.rejects(list(2, "read", {}, {}, dec7(16), abort), /rollback/);
	assert.deepEqual(await doc(), before);
	assert.deepEqual(await wakes(), queued);
	const changes: string[] = [];
	const observer = observeDocuments(changes);
	const first = await list(2, "read");
	observer.detach();
	assert.match(first, /Read first/);
	assert.deepEqual(changes.sort(), ["pi2.handoffs", "pi2.teamListCall", "pi2.wakes"]);
	assert.deepEqual((await doc())?.messages[early.message]?.given, { by: "read", at: dec7(16), conversationId: 2 });
	const expected = structuredClone(queued!);
	for (const id of ["2", "9"]) expected.arrived[id] = expected.arrived[id]!.filter(({ kind }) => kind !== "team");
	assert.deepEqual(await wakes(), expected);
	await reopen();
	assert.equal(await list(2, "read", { leadState: async () => assert.fail("replay must not render") }), first);
	await assert.rejects(list(3, "read"), { message: PERMISSION_CHANGED });
	assert.doesNotMatch(await list(2, "different-call"), /Read first/);
	assert.deepEqual(await give(2, early.message), { given: [], letGo: [] });
	const newest = await write("late-wake", { ...opening, inform: true, text: "Second to wake" }, dec7(15));
	const oldest = await write("early-wake", { ...opening, inform: true, text: "First to wake" });
	const wake = await give(2, newest.message, oldest.message, newest.message);
	assert.deepEqual(wake.given.map(teamItemText), ["Orchestrator tells you:\nFirst to wake", "Orchestrator tells you:\nSecond to wake"]);
	assert.deepEqual((await doc())?.messages[oldest.message]?.given, { by: "wake", at: dec7(16), conversationId: 2 });
	assert.doesNotMatch(await list(2, "after-wake"), /to wake/);
}));

await test("delivery gives the ask line and any optional text on its own line", () => lists(async ({ write, give, doc }) => {
	const opened = await write("open", opening);
	const words = "Please include the migration status.";
	const withText = await write("with-text", { ...follow, handoff: opened.handoff!, text: words });
	const withoutText = await write("without-text", { ...follow, handoff: opened.handoff! });
	const { given, letGo } = await give(2, withText.message, withoutText.message);
	const line = `Orchestrator asks how ${opened.handoff} “Saved carts” stands. Answer with team report.`;
	assert.deepEqual(given.map(teamItemText), [`${line}\n${words}`, line]);
	assert.deepEqual(letGo, []);
	const stored = await doc();
	for (const { message } of [withText, withoutText]) {
		assert.deepEqual(stored?.messages[message]?.given, { by: "wake", at: dec7(16), conversationId: 2 });
	}
}));

await test("an ask written by the tool gives its body through team list", () => lists(async ({ run, list, give, doc }) => {
	const { details } = await run(1, "open-for-ask", { ...msg, title: "Saved carts" });
	await give(2, details!.message);
	const words = "Please include the migration status.";
	await run(1, "ask-with-body", { ...ask, handoff: details!.handoff, text: words });
	const line = `Orchestrator asks how ${details!.handoff} “Saved carts” stands. Answer with team report.`;
	assert.ok((await list(2, "read-the-ask")).endsWith(`${line}\n${words}`));
	const stored = await doc();
	const id = stored?.handoffs[details!.handoff]?.thread[1];
	assert.deepEqual(stored?.messages[id!]?.given, { by: "read", at: dec7(16), conversationId: 2 });
	assert.ok(!(await list(2, "read-again")).includes(words));
}));

await test("delivery to an earlier conversation leaves the message waiting for the current one", () => lists(async ({ write, give, change, arrived, doc, wakes, observeDocuments }) => {
	const pending = await write("pending", opening);
	await arrived(2, pending.message);
	await change(async (tx) => {
		const api = (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!;
		api.earlier = [2];
		api.conversation = 9;
		const library = (await tx.doc(Library)).conversations;
		library["9"] = { ...library["2"]! };
	});
	const before = await doc(), queued = await wakes();
	const changes: string[] = [];
	const observer = observeDocuments(changes);
	try {
		assert.deepEqual(await give(2, pending.message), { given: [], letGo: [] });
		assert.deepEqual(changes, []);
		assert.deepEqual(await doc(), before);
		assert.deepEqual(await wakes(), queued);
	} finally {
		observer.detach();
	}
	const delivery = await give(9, pending.message);
	assert.deepEqual(delivery.given.map(({ message }) => [message.id, message.given]), [
		[pending.message, { by: "wake", at: dec7(16), conversationId: 9 }],
	]);
	assert.deepEqual(delivery.letGo, []);
	assert.deepEqual(await give(2, pending.message), { given: [], letGo: [] });
}));

await test("an earlier destination with no current conversation waits until moved or removed", async (t) => {
	for (const invalid of ["moved", "removed"] as const) await t.test(invalid, () => lists(async ({ write, give, change, arrived, doc, wakes, commit, observeDocuments }) => {
		const pending = await write("pending", opening);
		await arrived(2, pending.message);
		await change(async (tx) => {
			const row = (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!;
			row.earlier = [2];
			row.conversation = null;
		});
		const before = await doc(), queued = await wakes(), changes: string[] = [];
		const observer = observeDocuments(changes);
		try {
			assert.deepEqual(await give(2, pending.message), { given: [], letGo: [] });
			assert.deepEqual(changes, []);
			assert.deepEqual(await doc(), before);
			assert.deepEqual(await wakes(), queued);
			await change(async (tx) => {
				const row = (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!;
				if (invalid === "moved") row.above = webTeam;
				else row.removedAt = 1;
			});
			changes.length = 0;
			const letGo = { given: [], letGo: [pending.message] };
			await assert.rejects(commit(async (tx) => {
				assert.deepEqual(await giveTeamItems(tx, { ids: [pending.message] }, 2), letGo);
				throw new Error("rollback let-go");
			}, context), /rollback let-go/);
			assert.deepEqual(changes, []);
			assert.deepEqual(await doc(), before);
			assert.deepEqual(await wakes(), queued);
			assert.deepEqual(await give(2, pending.message), letGo);
			assert.deepEqual(changes.sort(), ["pi2.handoffs", "pi2.wakes"]);
			const after = await doc();
			assert.equal(after?.messages[pending.message], undefined);
			assert.deepEqual(after?.handoffs[pending.handoff!]?.thread, []);
			assert.deepEqual((await wakes())?.arrived["2"]?.map(({ key }) => key), ["bg:other"]);
		} finally { observer.detach(); }
	}));
});

await test("delivery lets go of invalid relationships without giving or retaining their words", async (t) => {
	for (const when of ["moved", "sender removed", "receiver removed", "wrong direction"] as const) await t.test(when, () => lists(async ({ list, write, give, change, arrived, doc, wakes }) => {
		const id = when === "sender removed" ? 1 : when === "moved" ? 4 : 2;
		const pending = await write("pending", when === "wrong direction" ? { ...report, from: root, to: lead.team, handoff: undefined, text: "PRIVATE" }
			: when === "sender removed" ? { ...report, handoff: undefined, text: "PRIVATE" }
			: when === "moved" ? { ...opening, from: lead, to: paymentsTeam } : opening);
		await arrived(id, pending.message);
		await change(async (tx) => {
			const teams = (await tx.doc(Teams)).projects[root.team]!.teams;
			if (when === "moved") teams[paymentsTeam]!.above = webTeam;
			if (when === "sender removed" || when === "receiver removed") teams[apiTeam]!.removedAt = 1;
		});
		if (when === "moved" || when === "sender removed" || when === "wrong direction") assert.doesNotMatch(await list(id, "stale"), /Saved carts|Please implement|PRIVATE/);
		else assert.deepEqual(await give(id, pending.message), { given: [], letGo: [pending.message] });
		assert.equal((await doc())?.messages[pending.message], undefined);
		if (pending.handoff !== null) assert.deepEqual((await doc())?.handoffs[pending.handoff]?.thread, []);
		assert.deepEqual((await wakes())?.arrived[String(id)]?.map((item) => item.key), ["bg:other"]);
		assert.deepEqual(await give(id, pending.message), { given: [], letGo: [] });
	}));
});

const eventHandoff = { id: "h1", projectId: root.team, from: root.team, to: lead.team, title: "Agent's title",
	refs: [ownRef, leadRef], state: "blocked" as const, thread: ["m2", "m3"], createdAt: 1, updatedAt: 3, closedAt: null };
const eventGiven = { by: "read" as const, at: 4, conversationId: lead.conversationId };
const eventMessages = [
	{ id: "m2", kind: "message" as const, text: "Agent's own words", at: 2, given: eventGiven },
	{ id: "m3", kind: "report" as const, text: "Lead's own words", outcome: "blocked" as const, at: 1, given: null },
];
const agentWords = { textBy: "agent" as const };
const eventRow = { ...eventHandoff, titleBy: "agent", earlierMessages: 0, messages: eventMessages.map((message) => ({ ...message, ...agentWords })) };
const eventDoc = (rows: projections.Handoff[] = [eventHandoff]): HandoffsDoc => ({ next: 1000, handoffs: Object.fromEntries(rows.map((row) => [row.id, { ...row, titleGiven: true }])), messages: {
	m2: { ...eventMessages[0]!, from: root, to: lead.team, projectId: root.team, handoff: "h1" },
	m3: { ...eventMessages[1]!, from: lead, to: root.team, projectId: root.team, handoff: "h1" },
} });
const retention = 30 * 86_400_000, eventNow = retention + 10;

const wakeProject = "p-00000000-0000-0000-0000-000000000001";
const foreignWakeProject = "p-00000000-0000-0000-0000-000000000002";
const wakeTop = { ...root, team: wakeProject };
const wakeSees = (target: DeviceTarget) => "team" in target && target.projectId === wakeProject &&
	(target.team === wakeProject || target.team === lead.team);

await test("visible shapes are explicit and retain the given body, not a later body", () => store(async ({ commit, task, write, doc }) => {
	const taskId = await task();
	const down = { ...opening, projectId: wakeProject, from: wakeTop };
	const up = { ...report, projectId: wakeProject, to: wakeProject };
	const opened = await write(taskId, down);
	const handoff = opened.handoff!;
	const asked = await write(taskId, { ...follow, projectId: wakeProject, from: { ...wakeTop, callId: "ask" }, handoff, text: "Linked ask" });
	const reported = await write(taskId, { ...up, handoff, outcome: "blocked" });
	const cancelled = await write(taskId, { ...follow, kind: "cancel", projectId: wakeProject, from: { ...wakeTop, callId: "cancel" }, handoff });
	const informed = await write(taskId, { ...down, from: { ...wakeTop, callId: "inform" }, inform: true, text: "I" });
	const body = "R".repeat(20_000);
	const unasked = await write(taskId, { ...up, from: { ...lead, callId: "unasked" }, handoff: undefined, text: body });
	const ids = [opened, asked, reported, cancelled, informed, unasked].map(({ message }) => message);
	await commit(async (tx) => {
		const { messages } = await tx.doc(Handoffs);
		for (const id of ids) {
			const row = messages[id]!;
			row.given = { by: "wake", at: 2, conversationId: row.to === wakeProject ? root.conversationId : lead.conversationId };
		}
	}, context);
	const given = (await doc())!;
	const receipts = ids.map((id) => {
		const message = given.messages[id]!;
		return { message, handoff: message.handoff === null ? undefined : given.handoffs[message.handoff], sender: "Lead" };
	});
	const parts = assembleTeamWake(receipts.map(({ message }) => ({ ...teamArrival(message), at: message.at })), receipts);
	await commit(async (tx) => {
		const { messages, handoffs } = await tx.doc(Handoffs);
		messages[informed.message]!.text = "Later inform";
		messages[unasked.message]!.text = "Later report";
		handoffs[handoff]!.title = "Later title";
	}, context);
	const committed = await doc();
	assert.deepEqual(parts.map(({ team }) => projectTeamWakePart(Object.freeze({ ...team,
		to: "not a wire field", title: "private", refs: [leadRef], given: { conversationId: 99 }, extra: { secret: "not sent" },
	}), committed, wakeSees)), [
		{ message: opened.message, kind: "message", from: wakeProject, handoff },
		{ message: asked.message, kind: "ask", from: wakeProject, handoff },
		{ message: reported.message, kind: "report", from: lead.team, handoff, outcome: "blocked" },
		{ message: cancelled.message, kind: "cancel", from: wakeProject, handoff },
		{ message: informed.message, kind: "message", from: wakeProject, handoff: null, text: "I" },
		{ message: unasked.message, kind: "report", from: lead.team, handoff: null, text: body },
	]);
	const withoutBody = { message: informed.message, kind: "message", from: wakeProject, handoff: null };
	assert.deepEqual(projectTeamWakePart(withoutBody, committed, wakeSees), withoutBody);
	for (const text of [null, 42, "", body + "R"]) {
		assert.equal(projectTeamWakePart({ ...withoutBody, text }, committed, wakeSees), undefined);
	}
}));

function wakeLinkFixture() {
	const link = { ...eventHandoff, projectId: wakeProject, from: wakeProject };
	const doc = eventDoc([link]);
	const row = doc.messages.m2 = { ...doc.messages.m2!, from: wakeTop, projectId: wakeProject, given: { ...eventGiven, by: "wake" } };
	const value = { message: row.id, kind: row.kind, from: row.from.team, handoff: row.handoff };
	return { doc, row, link, value };
}

await test("hidden sender or recipient and missing/foreign message or hand-off omit slot", () => {
	const { doc, row, link, value } = wakeLinkFixture();
	assert.deepEqual(projectTeamWakePart(value, doc, wakeSees), value);
	for (const hidden of [value.from, row.to]) {
		const sees = (target: DeviceTarget) => wakeSees(target) && "team" in target && target.team !== hidden;
		assert.equal(projectTeamWakePart(value, doc, sees), undefined, hidden);
	}
	assert.equal(projectTeamWakePart(value, doc, () => { throw new Error("unreadable teams"); }), undefined);
	const damagedViews: Record<string, HandoffsDoc | undefined> = {
		unreadable: undefined,
		prunedMessage: { ...doc, messages: {} },
		inheritedMessage: { ...doc, messages: Object.create(doc.messages) },
		wrongMessageId: { ...doc, messages: { m2: { ...row, id: "m3" } } },
		foreignMessage: { ...doc, messages: { m2: { ...row, projectId: foreignWakeProject } } },
		wrongSender: { ...doc, messages: { m2: { ...row, from: lead } } },
		prunedHandoff: { ...doc, handoffs: {} },
		wrongHandoffId: { ...doc, handoffs: { h1: { ...link, id: "h2" } } },
		foreignHandoff: { ...doc, handoffs: { h1: { ...link, projectId: foreignWakeProject } } },
		prunedThread: { ...doc, handoffs: { h1: { ...link, thread: ["m3"] } } },
		wrongThread: { ...doc, handoffs: { h1: { ...link, thread: ["m3", "m2"] } } },
		wrongDirection: { ...doc, handoffs: { h1: { ...link, from: link.to, to: link.from } } },
	};
	for (const [why, damaged] of Object.entries(damagedViews)) assert.equal(projectTeamWakePart(value, damaged, wakeSees), undefined, why);

	// Matching a key in a damaged store still does not make its id safe to emit.
	for (const message of ["m02", "m2\n", "m9007199254740992"]) {
		const damaged = { ...doc, messages: { [message]: { ...row, id: message } }, handoffs: { h1: { ...link, thread: [message] } } };
		assert.equal(projectTeamWakePart({ ...value, message }, damaged, wakeSees), undefined, JSON.stringify(message));
	}
	for (const handoff of ["h01", "h1\n", "h1000000000000000"]) {
		const damaged = { ...doc, messages: { m2: { ...row, handoff } }, handoffs: { [handoff]: { ...link, id: handoff } } };
		assert.equal(projectTeamWakePart({ ...value, handoff }, damaged, wakeSees), undefined, JSON.stringify(handoff));
	}
	for (const bad of [null, [value], Object.create(value), { ...value, kind: "ask" }, { ...value, handoff: null }, { ...value, text: "No linked body" }]) {
		assert.equal(projectTeamWakePart(bad, doc, wakeSees), undefined);
	}
	for (const change of [{ kind: "other" }, { kind: "ask", handoff: null }, { kind: "cancel", handoff: null },
		{ handoff: undefined }, { outcome: "done" }]) {
		const damaged = { ...doc, messages: { m2: { ...row, ...change } } } as HandoffsDoc;
		assert.equal(projectTeamWakePart({ ...value, ...change }, damaged, wakeSees), undefined);
	}
	const childToChild = { ...link, from: apiTeam, to: webTeam, projectId: foreignWakeProject };
	const site = { ...doc, messages: { m2: { ...row, from: lead, to: webTeam, projectId: foreignWakeProject } }, handoffs: { h1: childToChild } };
	const candidate = { ...value, from: apiTeam };
	const sees = (target: DeviceTarget) => "team" in target && (target.team === apiTeam ||
		(target.team === webTeam && (target.projectId === undefined || target.projectId === wakeProject)));
	assert.deepEqual(projectTeamWakePart(candidate, site, () => true), candidate);
	assert.equal(projectTeamWakePart(candidate, site, sees), undefined, "a child resolved only in another project");
});

await test("read receipt and person-only report cannot project", () => {
	const { doc, row, value } = wakeLinkFixture();
	assert.deepEqual(projectTeamWakePart(value, doc, wakeSees), value);
	for (const given of [eventGiven, null, { ...eventGiven, by: "wake" as const, conversationId: 0 },
		{ ...eventGiven, by: "wake" as const, at: NaN }]) {
		assert.equal(projectTeamWakePart(value, { ...doc, messages: { m2: { ...row, given } } }, wakeSees), undefined);
	}
	const unasked = { ...row, kind: "report" as const, handoff: null, from: lead, to: wakeProject };
	const reportPart = { message: row.id, kind: "report", from: lead.team, handoff: null, text: "Attributed report" };
	assert.deepEqual(projectTeamWakePart(reportPart, { ...doc, messages: { m2: unasked } }, wakeSees), reportPart);
	const person = { ...unasked, to: "person" };
	assert.equal(projectTeamWakePart(reportPart, { ...doc, messages: { m2: person } }, () => true), undefined);
	for (const [outcome, committed] of [["done", "blocked"], [undefined, "blocked"], ["blocked", undefined], ["unknown", "unknown"]] as const) {
		const reportDoc = { ...doc, messages: { m2: { ...unasked, outcome: committed } } } as HandoffsDoc;
		assert.equal(projectTeamWakePart({ ...reportPart, outcome }, reportDoc, wakeSees), undefined);
	}
});

await test("a paged slot projects only on the wake proven for its own conversation (#1382 P7a)", () => {
	const { doc, value } = wakeLinkFixture();
	const wake = { conversation: eventGiven.conversationId, message: value.message };
	assert.deepEqual(projectPagedTeamWakePart(value, doc, wakeSees, wake), value);
	assert.equal(projectPagedTeamWakePart(value, doc, wakeSees, undefined), undefined, "no proven wake");
	assert.equal(projectPagedTeamWakePart(value, doc, wakeSees, { ...wake, conversation: wake.conversation + 1 }), undefined, "a wake shown in another conversation, a fork's included");
	assert.equal(projectPagedTeamWakePart(value, doc, wakeSees, { ...wake, message: "m3" }), undefined, "another item's proof");
	assert.equal(projectPagedTeamWakePart(value, doc, () => false, wake), undefined, "still only between teams the device sees");
});

await test("Mac hand-off rows keep thread order but don't project messages from another project or hand-off", () => {
	const [first, second] = eventMessages;
	const handoff = { ...eventHandoff, thread: ["m2", "m4", "m5", "m3"] };
	const opener = { ...first!, from: root, to: lead.team, projectId: root.team, handoff: "h1" };
	const doc: HandoffsDoc = { next: 7, handoffs: { h1: handoff }, messages: {
		m3: { ...second!, from: lead, to: root.team, projectId: root.team, handoff: "h1" }, m2: opener,
		m4: { ...opener, id: "m4", projectId: "p-other", text: "Another project's text" },
		m5: { ...opener, id: "m5", handoff: "h6", text: "Another hand-off's text" },
	} };
	assert.deepEqual(projections.readHandoffRows(doc, root.team, eventNow), { rows: [{ ...eventRow, thread: handoff.thread }], omitted: 0 });
});

await test("Mac hand-off rows are project scoped: oldest live first, then recent closures newest first", () => {
	const other = "p-other";
	const closed = { ...eventHandoff, thread: [], state: "done" as const };
	const doc: HandoffsDoc = { next: 21, messages: {}, handoffs: {
		h11: { ...closed, id: "h11", closedAt: 10 },
		h9: { ...closed, id: "h9", closedAt: 11 },
		h5: { ...closed, id: "h5", createdAt: 0, closedAt: 9 },
		h3: { ...closed, id: "h3", createdAt: 2, state: "open", closedAt: null },
		h13: { ...closed, id: "h13", createdAt: 0, state: "open", closedAt: null, projectId: other, from: other },
		h15: { ...closed, id: "h15", createdAt: 0, state: "blocked", closedAt: null },
		h17: { ...closed, id: "h17", createdAt: 3, closedAt: eventNow },
		h19: { ...closed, id: "h19", createdAt: 3, closedAt: eventNow + 1 },
	} };
	// “In the last 30 days” includes both endpoints; the future closure enters only once the clock reaches it.
	assert.deepEqual(projections.readHandoffRows(doc, root.team, eventNow).rows.map(({ id }) => id), ["h15", "h3", "h17", "h9", "h11"]);
	assert.deepEqual(projections.readHandoffRows(doc, other, eventNow).rows.map(({ id }) => id), ["h13"]);
	assert.deepEqual(projections.readHandoffRows(doc, root.team, eventNow + 1).rows.map(({ id }) => id), ["h15", "h3", "h19", "h17", "h9"]);
});

await test("a device must see both teams and receives only visible refs and declared hand-off fields", () => {
	const row = { ...eventHandoff, evidence: ["not part 9"], refs: [ownRef, { ...leadRef, extra: true }] };
	const doc = eventDoc([row]);
	Object.assign(doc.messages.m2!, { given: { ...eventGiven, extra: true } });
	for (const teams of [[], [root.team], [lead.team], [root.team, lead.team]]) {
		assert.deepEqual(projections.handoffRowsForDevice(doc, root.team, eventNow, (target) => "team" in target ? teams.includes(target.team)
			: "list" in target && target.list === leadRef.list), { rows: teams.length === 2 ? [{ ...eventRow, refs: [leadRef] }] : [], omitted: 0 });
	}
	assert.equal(row.refs.length, 2);
});

await test("device hand-off rows drop malformed members instead of throwing or sending them", () => {
	const doc = eventDoc();
	const { title: _title, ...noTitle } = eventHandoff;
	const { refs: _refs, ...noRefs } = eventHandoff;
	Object.assign(doc.handoffs, { h2: noTitle, h3: noRefs, h4: { ...eventHandoff, refs: [{ list: ownRef.list }] } });
	Object.assign(doc.messages, { m4: { ...doc.messages.m2, given: undefined }, m5: { ...doc.messages.m3, at: "1" } });
	doc.handoffs.h5 = { ...eventHandoff, id: "h5", thread: ["m4"] };
	doc.handoffs.h6 = { ...eventHandoff, id: "h6", thread: ["m5"] };
	doc.messages.m4!.handoff = "h5";
	doc.messages.m5!.handoff = "h6";
	assert.deepEqual(projections.handoffRowsForDevice(doc, root.team, eventNow, () => true), { rows: [eventRow], omitted: 0 });
});

const watcher = { team: watcherTeam, agentId: "feedback", conversationId: 5, callId: "report" };
const watcherReport = { id: "m1", projectId: root.team, from: watcher, to: "person", kind: "report" as const,
	handoff: null, text: "Watcher's words", at: 10, given: null };

await test("watcher reports to the person are recent, newest first and project scoped; devices must see the watcher", () => {
	const older = { ...watcherReport };
	const newer = { ...older, id: "m2", from: { ...watcher, team: webTeam }, at: 12 };
	const atNow = { ...older, id: "m7", at: eventNow };
	const future = { ...older, id: "m8", at: eventNow + 1 };
	const doc: HandoffsDoc = { next: 9, handoffs: {}, messages: { m2: newer, m1: older,
		m3: { ...older, id: "m3", at: 9 }, m4: { ...older, id: "m4", to: root.team },
		m5: { ...older, id: "m5", kind: "message" }, m6: { ...older, id: "m6", projectId: "p-other" }, m7: atNow, m8: future } };
	// The report window, too, is inclusive from 30 days ago through the supplied now, not into the future.
	const reports = (rows: typeof older[]) => ({ rows: rows.map((row) => ({ ...row, ...agentWords })), omitted: 0 });
	assert.deepEqual(projections.readWatcherReports(doc, root.team, eventNow), reports([atNow, newer, older]));
	assert.deepEqual(projections.readWatcherReports(doc, root.team, eventNow + 1), reports([future, atNow, newer]));
	Object.assign(older, { extra: true, from: { ...watcher, extra: true } });
	assert.deepEqual(projections.watcherReportsForDevice(doc, root.team, eventNow,
		(target) => "team" in target && target.team === watcher.team), reports([atNow, watcherReport]));
});

await test("same-time watcher reports sort by the numeric id rather than insertion or string order", () => {
	const m9 = { ...watcherReport, id: "m9" }, m11 = { ...watcherReport, id: "m11" };
	const doc: HandoffsDoc = { next: 12, handoffs: {}, messages: { m9, m11 } };
	assert.deepEqual(projections.readWatcherReports(doc, root.team, eventNow).rows.map(({ id }) => id), ["m11", "m9"]);
});

await test("device watcher reports drop malformed members instead of throwing or sending them", () => {
	const { from: _from, ...noSender } = watcherReport;
	const { text: _text, ...noText } = watcherReport;
	const { callId: _call, ...noCall } = watcher;
	const doc = eventDoc();
	Object.assign(doc.messages, { m1: watcherReport, m4: noText, m5: noSender, m6: { ...watcherReport, from: noCall },
		m7: { ...watcherReport, from: { ...watcher, conversationId: "5" } } });
	assert.deepEqual(projections.watcherReportsForDevice(doc, root.team, eventNow, () => true), { rows: [{ ...watcherReport, ...agentWords }], omitted: 0 });
});

await test("message result links exactly one committed hand-off, including replay and no other call", () => calls(async ({ run, task, receipts, reopen, doc }) => {
	const receipt = async (call: string) => (await receipts(task))?.results[teamCallKey(call)];
	const opened = await run(1, "open", msg);
	const pair = projections.readTeamResultDetails(await receipt("open"));
	assert.deepEqual(opened.details, pair, "the tool write returns the committed receipt's pair");
	assert.deepEqual(pair, { handoff: "h1", message: "m2" });
	assert.deepEqual((await doc())?.handoffs[pair!.handoff]?.thread, [pair!.message]);
	await reopen();
	const replay = await run(1, "open", msg, async () => assert.fail("replay cannot ask again"));
	assert.deepEqual(replay.details, pair);
	assert.deepEqual(projections.readTeamResultDetails(await receipt("open")), pair);
	for (const [conversation, id, args] of [[1, "inform", { ...msg, inform: true }], [2, "report", update],
		[1, "ask", ask], [1, "cancel", cancel]] as const) {
		assert.equal((await run(conversation, id, args)).details, undefined);
		assert.equal(projections.readTeamResultDetails(await receipt(id)), undefined);
	}
	await assert.rejects(run(1, "refused", msg, async () => ({ ok: false, reason: "Denied" })), /Denied/);
	assert.equal(await receipt("refused"), undefined);
	assert.equal(projections.readTeamResultDetails(await receipt("refused")), undefined);
	assert.equal(projections.readTeamResultDetails(), undefined);
}));

await test("list ignores arguments, checks standing and watcher first, and accepts any current lead access", () => lists(async ({ list, change, doc }) => {
	const args = new Proxy({}, { get() { assert.fail("arguments were read"); }, ownKeys() { assert.fail("arguments were enumerated"); } });
	const unread = { leadState: async () => assert.fail("read before checking the caller") };
	await change(async (tx) => {
		const library = (await tx.doc(Library)).conversations;
		library["4"]!.access = "read";
		library["6"]!.access = "read";
		library["5"]!.access = "read";
	});
	await assert.rejects(list(6, "not-current", unread, args), { message: notLead });
	await assert.rejects(list(7, "sub-chat", unread, args), { message: notLead });
	await assert.rejects(list(5, "watcher", unread, args), { message: watcherOnly });
	assert.equal(await doc(), undefined);
	assert.equal(await list(4, "read-only", {}, args), emptyList);
}));

// Piece 13's part of team list (15.5, 15.10), before it is registered: the reader is passed in, as the cutover will pass it.
import { needsIn, type LeadNeedListRow } from "../src/needs.ts";

const asked = (n: number, row: Partial<LeadNeedListRow> = {}): LeadNeedListRow => ({ id: `n${n}`, kind: "question", question: `Question ${n}?`,
	askedBy: "Forge", conversationId: 14, source: "subchat", choices: [], words: true, ...row });
const onlyAnswers = (rows: readonly LeadNeedListRow[]) => ({ answerQuestions: async () => rows });

await test("list gives what the caller may answer last, by id, in the asker's words, read for its own conversation", () => lists(async ({ list, write }) => {
	await write("inform", { ...opening, inform: true, text: "A separate instruction" });
	const rows = [
		asked(12, { kind: "decision", question: "Merge now or after the release?", choices: [{ id: "c1", label: "Now" }, { id: "c2", label: "After the release" }], words: false }),
		asked(13, { kind: "decision", question: "Which one?\nSay “A” or ”B”", choices: [{ id: "c1", label: "Later" }, { id: "c2", label: "Later” c9 “Now" }] }),
		asked(14, { question: "First line\r\n\u2028second line", askedBy: "Payments", conversationId: 4, source: "lead" }),
	];
	const reads: unknown[] = [];
	let leadTx: Tx | undefined;
	const text = await list(2, "answerable", {
		leadState: async (tx) => { leadTx = tx; return "idle"; },
		answerQuestions: async (tx, site) => { reads.push(site, tx === leadTx); return rows; },
	});
	assert.deepEqual(reads, [{ conversationId: 2 }, true], "the site's own conversation, in the list's own commit");
	assert.ok(text.startsWith("Payments (under you; level 2)"));
	assert.ok(text.endsWith([
		"Orchestrator tells you:\nA separate instruction",
		"n12, a decision Forge put in sub-chat 14, in its words: “Merge now or after the release?” Choices: c1 “Now”, c2 “After the release”.",
		"n13, a decision Forge put in sub-chat 14, in its words: “Which one?\nSay “A’ or ’B’” Choices: c1 “Later”, c2 “Later’ c9 “Now”; or answer in words.",
		"n14, a question the lead of Payments put in conversation 4, in its words: “First line\r\n\u2028second line” Answer in words.",
	].join("\n")), text);
	assert.equal(projections.answerQuestionLine(rows[0]!), "n12, a decision Forge put in sub-chat 14, in its words: “Merge now or after the release?” Choices: c1 “Now”, c2 “After the release”.");
	for (const [conversation, callId] of [[1, "orchestrator"], [4, "lower"]] as const) {
		const sites: unknown[] = [];
		await list(conversation, callId, { answerQuestions: async (_tx, site) => { sites.push(site); return []; } });
		assert.deepEqual(sites, [{ conversationId: conversation }]);
	}
	const never = { answerQuestions: async () => assert.fail("read before checking the caller") };
	await assert.rejects(list(6, "not-current", never), { message: notLead });
	await assert.rejects(list(5, "watcher", never), { message: watcherOnly });
}));

await test("what the caller may answer is cut at 30 like every part, counts only its own rows and replays from the receipt", () => lists(async ({ list }) => {
	assert.equal(await list(4, "none", onlyAnswers([])), emptyList);
	const thirty = Array.from({ length: 30 }, (_, i) => asked(i + 1));
	const exact = await list(4, "thirty", onlyAnswers(thirty));
	assert.deepEqual(exact.split("\n"), thirty.map(projections.answerQuestionLine), "no empty-list words, no count of what the reader left out");
	const more = await list(4, "more", onlyAnswers([...thirty, asked(31), asked(32)]));
	assert.deepEqual(more.split("\n"), [...thirty.map(projections.answerQuestionLine), "and 2 more"]);
	assert.equal(await list(4, "more", { answerQuestions: async () => assert.fail("a replay reads nothing again") }), more);
	const once = await list(4, "once", onlyAnswers([asked(40, { question: "Only once?" })]));
	assert.equal(once, "n40, a question Forge put in sub-chat 14, in its words: “Only once?” Answer in words.");
	assert.equal(await list(4, "once", onlyAnswers([asked(40), asked(41)])), once, "the receipt's text, not a second reading");
}));

await test("the dormant reader lists through listLeadNeedsIn: eligible items only, for the site's lead", () => lists(async ({ list, change }) => {
	const read = { answerQuestions: projections.answerQuestionsIn };
	await change(async (tx) => {
		const teams = (await tx.doc(Teams)).projects[root.team]!.teams;
		Object.assign(teams[paymentsTeam]!, { confirmedName: "Payments" });
		teams[apiTeam]!.withoutAsking.answerQuestions = true;
		const doc = await needsIn(tx);
		const base = { projectId: root.team, conversationId: 4, callId: null, createdAt: 1 };
		doc.items.n1 = { ...base, id: "n1", kind: "question", question: "Ship it?\nOr wait" };
		doc.items.n2 = { ...base, id: "n2", kind: "decision", question: "Which?", choices: [{ id: "c1", label: "Same" }, { id: "c2", label: "Same" }], words: false };
		doc.items.n3 = { ...base, id: "n3", kind: "question", question: "FOR THE PERSON" };
		doc.items.n4 = { ...base, id: "n4", kind: "question", question: "NOT FROM NEEDS_YOU" };
		doc.next = 5;
		doc.origins = { n1: { asked: "needs_you" }, n2: { asked: "needs_you" }, n3: { asked: "needs_you", forPerson: true } };
	});
	const lines = [
		"n1, a question the lead of Payments put in conversation 4, in its words: “Ship it?\nOr wait” Answer in words.",
		"n2, a decision the lead of Payments put in conversation 4, in its words: “Which?” Choices: c1 “Same”, c2 “Same”.",
	];
	const text = await list(2, "real", read);
	assert.ok(text.endsWith(lines.join("\n")), text);
	assert.doesNotMatch(text, /FOR THE PERSON|NOT FROM NEEDS_YOU|n3|n4|more/);
	for (const [conversation, callId] of [[1, "top"], [4, "asker"]] as const) assert.doesNotMatch(await list(conversation, callId, read), /\bn[0-9]/);
	await change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[apiTeam]!.withoutAsking.answerQuestions = false; });
	assert.doesNotMatch(await list(2, "switched-off", read), /\bn[0-9]/);
	assert.ok((await list(2, "real", read)).endsWith(lines.join("\n")), "a replay keeps its first answer");
}));

// #1383, part C5: 15.4's person-only cards in a team list's totals, before any reader is wired: the counts are passed in,
// as a cutover would pass them, and the actual filtered function only in a fixture here.
import { defineNeedKind, Needs, personOnlyCardCountsIn, putTeamNeed, type TeamCardOrigin } from "../src/needs.ts";

const needsWords = (n: number) => `${n} ${n === 1 ? "needs" : "need"} the person`;
/** The lines of `text`, each team line named in `changes` with its total changed from the first number to the second. */
const totals = (text: string, changes: Record<string, readonly [number, number]>) => text.split("\n").map((line) => {
	for (const [name, [from, to]] of Object.entries(changes)) {
		if (!line.startsWith(`${name} (`)) continue;
		assert.ok(line.includes(needsWords(from)), line);
		return line.replace(needsWords(from), needsWords(to));
	}
	return line;
}).join("\n");

await test("person-only counts add to a team directly under the caller alone, read once per fresh list in its commit", () => lists(async ({ list, change }) => {
	const reads: unknown[] = [], same: boolean[] = [];
	let countTx: Tx | undefined;
	const counted = (counts: Record<string, number>) => ({
		leadState: async (tx: Tx, id: string) => { same.push(tx === countTx); return listFacts.leadState(tx, id); },
		personOnlyCounts: async (tx: Tx, site: Readonly<{ conversationId: number }>) => { countTx = tx; reads.push(site); return new Map(Object.entries(counts)); },
	});
	const never = { personOnlyCounts: async () => assert.fail("counts read where the list reads nothing") };
	const plain = { 1: await list(1, "plain-top"), 2: await list(2, "plain-api"), 4: await list(4, "plain-payments") };
	assert.match(plain[1], /^Feedback \(a watcher, under you\): idle; 3 proposals waiting; 1 question for the person\.$/mu);
	assert.match(plain[2], /^Beside you: Web \(working, 2 need the person\)\.$/mu);

	// Beside, deeper, a watcher, the caller's own team, its project and an unknown id: none of them adds anything.
	const top = await list(1, "top", counted({ [apiTeam]: 2, [webTeam]: 1, [paymentsTeam]: 5, [watcherTeam]: 4, [root.team]: 7, "t-unknown": 3 }));
	assert.equal(top, totals(plain[1], { API: [1, 3], Web: [2, 3] }));
	const api = await list(2, "api", counted({ [paymentsTeam]: 2, [webTeam]: 3, [watcherTeam]: 3, [apiTeam]: 9, [root.team]: 4 }));
	assert.equal(api, totals(plain[2], { Payments: [0, 2] }));
	assert.equal(await list(4, "payments", counted({ [apiTeam]: 5, [paymentsTeam]: 5, [webTeam]: 5 })), plain[4]);
	assert.deepEqual(reads, [{ conversationId: 1 }, { conversationId: 2 }, { conversationId: 4 }], "once each, for the site's own conversation");
	assert.ok(same.length > 0 && same.every(Boolean), "in the list's own commit");
	for (const [i, value] of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53].entries()) {
		assert.equal(await list(1, `odd-${i}`, counted({ [apiTeam]: value, [webTeam]: value })), plain[1], `a count of ${value} adds nothing`);
	}
	assert.equal(await list(1, "empty-top", counted({})), plain[1]);
	assert.equal(await list(2, "empty-api", counted({})), plain[2]);

	const before = reads.length;
	assert.equal(await list(1, "top", never), top, "a replay answers from its receipt and reads no counts");
	assert.equal(await list(2, "api", counted({ [paymentsTeam]: 9 })), api);
	assert.equal(reads.length, before);
	assert.equal(await list(1, "top-again", counted({ [apiTeam]: 2, [webTeam]: 1 })), top, "a fresh list with the same counts says the same");
	assert.equal(reads.length, before + 1);
	await assert.rejects(list(6, "earlier", never), { message: notLead });
	await assert.rejects(list(5, "watcher", never), { message: watcherOnly });
	await change(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
	await assert.rejects(list(1, "off", never), { message: notLead });
	await change(async (tx) => { (await tx.doc(Teams)).preview!.on = true; });
}));

const cardKinds = ["teamLead", "teamSettings", "teamRule", "teamRemoval", "lookOver"];
for (const kind of cardKinds) defineNeedKind(kind as never, { named: `a ${kind} fixture`, check: () => false, item: () => ({}) } as never);

await test("team list counts a lead's visible person-only cards through the filtered function, in SQLite", () => lists(async ({ list, commit, snapshot, reopen }) => {
	const wired = { personOnlyCounts: (tx: Tx, { conversationId }: Readonly<{ conversationId: number }>) => personOnlyCardCountsIn(tx, conversationId) };
	const listAll = async (prefix: string, facts: Partial<TeamListReaders> = {}) =>
		[await list(1, `${prefix}-top`, facts), await list(2, `${prefix}-api`, facts), await list(4, `${prefix}-payments`, facts)];
	const plain = await listAll("plain");
	assert.deepEqual(await listAll("none", wired), plain, "nothing stored, nothing counted");
	assert.equal(await snapshot(Needs, context), undefined, "and Needs is left absent");

	// Every frame names Web's conversation and every payload Web: neither is an origin.
	let at = 10;
	const put = (kind: string, origin: TeamCardOrigin) => commit(async (tx) => (await putTeamNeed(tx,
		{ kind, projectId: root.team, conversationId: 3, callId: null, createdAt: at++, data: { label: "Card", team: webTeam } } as never, origin)).id, context);
	const from = (team: string, by: { person: true } | { agentId: string; conversationId: number }) => ({ projectId: root.team, team, by });
	const person = { person: true } as const;
	const apiByPerson = await put("teamLead", from(apiTeam, person));
	await put("teamSettings", from(apiTeam, { agentId: "web", conversationId: 3 }));
	const webByTop = await put("teamRule", from(webTeam, { agentId: root.agentId, conversationId: 1 }));
	const webByPerson = await put("teamRemoval", from(webTeam, person));
	await put("teamRemoval", from(paymentsTeam, person));
	await put("teamSettings", from(paymentsTeam, { agentId: lead.agentId, conversationId: 2 }));
	await put("lookOver", from(watcherTeam, person));
	const counts = (conversationId: number) => commit(async (tx) => [...await personOnlyCardCountsIn(tx, conversationId)].sort(), context);
	assert.deepEqual([await counts(1), await counts(2), await counts(4)], [[[apiTeam, 2], [webTeam, 1], [watcherTeam, 1]].sort(), [[paymentsTeam, 1]], []],
		"the filter's own counts: its proposer's cards hidden from each reader");
	const expected = [
		totals(plain[0]!, { API: [1, 3], Web: [2, 3] }),
		totals(plain[1]!, { Payments: [0, 1] }),
		plain[2]!,
	];
	const stored = JSON.stringify(await snapshot(Needs, context));
	const counted = await listAll("counted", wired);
	assert.deepEqual(counted, expected, "under the proved direct target alone: never deeper, beside, a watcher's line or a proposer's own");
	for (const [i, text] of counted.entries()) {
		assert.equal(text.split("\n").length, plain[i]!.split("\n").length, "no line more");
		assert.doesNotMatch(text, /\bn[0-9]|Card|card|teamLead|teamSettings|teamRule|teamRemoval|lookOver|origin/, "no id, kind, payload or origin");
	}
	assert.equal(JSON.stringify(await snapshot(Needs, context)), stored, "listing stores nothing in Needs");

	assert.deepEqual(await listAll("again", wired), expected, "a repeated list counts the same");
	await put("teamLead", from(webTeam, { agentId: lead.agentId, conversationId: 2 }));
	assert.deepEqual(await listAll("counted", wired), expected, "a replay keeps its receipt's text");
	assert.equal(await list(1, "later", wired), totals(plain[0]!, { API: [1, 3], Web: [2, 4] }), "a fresh list counts the new card");
	assert.equal(await list(2, "later-api", wired), expected[1], "never beside the lead that proposed it");

	const cards = async (change: (registered: Record<string, unknown>) => void) => commit(async (tx) => {
		const doc = await tx.doc(Needs);
		change(doc.registeredItems as Record<string, unknown>);
	}, context);
	await cards((registered) => { registered[`${apiByPerson}-alias`] = JSON.parse(JSON.stringify(registered[apiByPerson])); });
	assert.equal(await list(1, "key-alias", wired), totals(plain[0]!, { API: [1, 2], Web: [2, 4] }), "a card kept under a second key counts for neither");
	await cards((registered) => { delete registered[`${apiByPerson}-alias`]; (registered[webByTop] as { id: string }).id = webByPerson; });
	assert.equal(await list(1, "id-alias", wired), totals(plain[0]!, { API: [1, 3], Web: [2, 3] }), "nor a card whose id another record holds");
	await cards((registered) => { (registered[webByTop] as { id: string }).id = webByTop; });
	const whole = totals(plain[0]!, { API: [1, 3], Web: [2, 4] });
	assert.equal(await list(1, "restored", wired), whole);

	await reopen();
	assert.equal(await list(1, "reopened", wired), whole, "the same after a restart");
	assert.equal(await list(1, "restored", wired), whole, "and a replay from before it too");
}));

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const numbered = (n: number, make: (i: number) => unknown) => Array.from({ length: n }, (_, i) => make(i));

// Each preview code unit costs six JSON bytes as a NUL, one as ASCII, two as é, three as €.
function shrinkEscapes(messages: projections.TeamMessage[], limit: number, bytes: number) {
	let ascii = Math.floor(bytes / 5), rem = bytes % 5;
	if (rem === 1 || rem === 2) { ascii--; rem += 5; }
	const replacement = "a".repeat(ascii) + ({ 0: "", 3: "€", 4: "é", 6: "€€", 7: "€é" })[rem as 0 | 3 | 4 | 6 | 7];
	assert.ok(replacement.length <= messages.length * limit);
	messages.forEach((message, i) => {
		const kept = replacement.slice(i * limit, (i + 1) * limit);
		message.text = kept + "\u0000".repeat(limit + 1 - kept.length);
	});
}

await test("event limits hand-off threads and rows, including escaped UTF-8 JSON", () => {
	const doc = eventDoc();
	const handoff = doc.handoffs.h1!;
	const modelMessage = doc.messages.m2!;
	handoff.thread = [];
	for (let i = 0; i < 21; i++) {
		const id = `m${i + 2}`;
		handoff.thread.push(id);
		if (i === 20) assert.equal(projections.readHandoffRows(doc, root.team, eventNow).rows[0]!.earlierMessages, 0);
		doc.messages[id] = { ...modelMessage, id, text: i === 20 ? "x".repeat(199) + "😀" : "x".repeat(200) };
	}
	const row = projections.readHandoffRows(doc, root.team, eventNow).rows[0]!;
	assert.equal(row.earlierMessages, 1);
	assert.deepEqual(row.messages.map(({ id }) => id), numbered(20, (i) => `m${i + 3}`));
	assert.equal(row.messages[0]?.text.length, 200);
	assert.equal(row.messages[0]?.textCut, undefined);
	assert.equal(row.messages[19]?.text, "x".repeat(199));
	assert.equal(row.messages[19]?.textCut, true);
	for (let i = 1; i <= 201; i++) doc.handoffs[`h${i}`] = { ...eventHandoff, id: `h${i}`, thread: [], createdAt: i };
	const read = () => projections.readHandoffRows(doc, root.team, eventNow);
	const last = doc.handoffs.h201!;
	delete doc.handoffs.h201;
	assert.deepEqual([read().rows.length, read().omitted], [200, 0]);
	doc.handoffs.h201 = last;
	assert.deepEqual([read().rows.length, read().omitted, read().rows.at(-1)?.id], [200, 1, "h200"]);
	for (const handoff of Object.values(doc.handoffs)) {
		handoff.title = "\u0000".repeat(200);
		for (let i = 0; i < 20; i++) {
			const id = `m${Number(handoff.id.slice(1)) * 100 + i}`;
			handoff.thread.push(id);
			doc.messages[id] = { ...modelMessage, id, handoff: handoff.id, text: "\u0000".repeat(201) };
		}
	}
	const bounded = read();
	assert.ok(bounded.omitted > 1);
	assert.ok(jsonBytes(bounded) <= 192 * 1024);
	const firstOmitted = doc.handoffs[`h${bounded.rows.length + 1}`]!;
	const extra = projections.readHandoffRows(eventDocWith(doc, firstOmitted), root.team, eventNow).rows[0]!;
	const excess = jsonBytes({ rows: [...bounded.rows, extra], omitted: bounded.omitted - 1 }) - 192 * 1024;
	assert.ok(excess > 0);
	shrinkEscapes(firstOmitted.thread.map((id) => doc.messages[id]!), 200, excess);
	const atLimit = read();
	assert.equal(jsonBytes(atLimit), 192 * 1024);
	assert.equal(atLimit.rows.length, bounded.rows.length + 1);
	console.log(`handoffs stress value: ${jsonBytes(atLimit)} bytes`);
});

function eventDocWith(doc: HandoffsDoc, row: projections.Handoff): HandoffsDoc {
	return { ...doc, handoffs: { [row.id]: row } };
}

await test("event keeps the newest fifty reports, with marked cuts and an escaped JSON budget", () => {
	const doc = eventDoc([]);
	doc.messages = {};
	const read = () => projections.readWatcherReports(doc, root.team, eventNow);
	for (let i = 1; i <= 51; i++) {
		if (i === 51) assert.deepEqual([read().rows.length, read().omitted], [50, 0]);
		const id = `m${i}`;
		doc.messages[id] = { ...watcherReport, id, at: 10 + i, text: i === 51 ? "é".repeat(999) + "😀" : i === 50 ? "a".repeat(1_001) : "x".repeat(1_000) };
	}
	const { rows, omitted } = read();
	assert.deepEqual([rows.length, omitted, rows.at(-1)?.id], [50, 1, "m2"]);
	assert.deepEqual(rows.slice(0, 3).map(({ text, textCut }) => [text.length, textCut]), [[999, true], [1_000, true], [1_000, undefined]]);
	assert.equal(rows[0]?.text, "é".repeat(999));
	for (const report of Object.values(doc.messages)) report.text = "\u0000".repeat(1_001);
	const bounded = read();
	assert.ok(bounded.omitted > 1);
	assert.ok(jsonBytes(bounded) <= 64 * 1024);
	const id = `m${51 - bounded.rows.length}`;
	const extra = projections.readWatcherReports({ ...doc, messages: { [id]: doc.messages[id]! } }, root.team, eventNow).rows[0]!;
	const excess = jsonBytes({ rows: [...bounded.rows, extra], omitted: bounded.omitted - 1 }) - 64 * 1024;
	assert.ok(excess > 0);
	shrinkEscapes([doc.messages[id]!], 1_000, excess);
	const atLimit = read();
	assert.equal(jsonBytes(atLimit), 64 * 1024);
	assert.equal(atLimit.rows.length, bounded.rows.length + 1);
	console.log(`reports stress value: ${jsonBytes(atLimit)} bytes`);
});

await test("published titles and text are well-formed without rewriting the store or list", () => lists(async ({ list, write, doc }) => {
	const malformed = "one\uD800 two\uDC00";
	const opener = await write("unicode", { ...opening, text: `${"x".repeat(199)}😀\n${malformed}` });
	const custom = await write("custom", { ...opening, title: malformed, text: malformed });
	await write("watcher", { ...report, from: watcher, to: "person", handoff: undefined, text: malformed });
	const stored = (await doc())!;
	assert.equal(stored.handoffs[opener.handoff!]?.title, "x".repeat(199));
	assert.equal(stored.handoffs[custom.handoff!]?.title, malformed);
	assert.equal(stored.messages[custom.message]?.text, malformed);
	const clean = "one\uFFFD two\uFFFD";
	for (const sees of [undefined, () => true]) {
		const { rows } = projections.readHandoffRows(stored, root.team, dec7(14, 2), sees);
		assert.equal(rows[1]?.title, clean);
		assert.equal(rows[1]?.messages[0]?.text, clean);
		assert.equal(projections.readWatcherReports(stored, root.team, dec7(14, 2), sees).rows[0]?.text, clean);
	}
	assert.ok((await list(2, "unicode-list")).includes(malformed));
}));

await test("a device masks a default title before the opener's first line is cut", () => calls(async ({ run, doc }) => {
	const prefix = "x".repeat(198);
	const key = `sk-ant-${"Q".repeat(24)}`;
	await run(1, "open", { ...msg, text: `${prefix}${key}\nNot in the title` });
	const stored = (await doc())!;
	const now = Date.now();
	assert.equal(stored.handoffs.h1?.title, `${prefix}sk`);
	assert.equal(projections.readHandoffRows(stored, root.team, now).rows[0]?.title, `${prefix}sk`);
	const device = (source: Readonly<HandoffsDoc>) => projections.handoffRowsForDevice(source, root.team, now, () => true).rows[0]?.title;
	assert.equal(device(stored), prefix + KEY_HIDDEN.slice(0, 2));
	assert.equal(device({ ...stored, messages: {} }), "", "no title without evidence of its whole source");
}));

await test("a default device title masks a known secret across lines of the opener", () => calls(async ({ run, doc }) => {
	const secret = "Q5x&Z\nremaining-fixture-words";
	knowSecrets("teams multiline title test", [secret]);
	await run(1, "open", { ...msg, text: `Result: ${secret}\nconclusion` });
	const stored = (await doc())!, now = Date.now();
	assert.equal(projections.readHandoffRows(stored, root.team, now).rows[0]?.title, "Result: Q5x&Z");
	assert.equal(projections.handoffRowsForDevice(stored, root.team, now, () => true).rows[0]?.title, `Result:${SECRET_HIDDEN}`);
}));

await test("the default device title does not mistake a second home scrub for a supplied title", () => calls(async ({ run, doc }) => {
	const home = process.env.HOME;
	const tail = "x".repeat(197), key = `sk-ant-${"W".repeat(24)}`;
	try {
		process.env.HOME = "/~"; // Synthetic home: //~ leaves /~ after the first scrub, then ~ after the second.
		await run(1, "open", { ...msg, text: `//~${tail}${key}` });
	} finally {
		if (home === undefined) delete process.env.HOME;
		else process.env.HOME = home;
	}
	const stored = (await doc())!;
	assert.equal(stored.messages.m2?.text, `/~${tail}${key}`);
	assert.equal(stored.handoffs.h1?.title, `~${tail}sk`);
	assert.equal(projections.handoffRowsForDevice(stored, root.team, Date.now(), () => true).rows[0]?.title, `/~${tail}${KEY_HIDDEN[0]}`);
}));

await test("a supplied hand-off title is stored with private provenance and masked whole for the device", () => calls(async ({ run, doc }) => {
	const title = `Supplied: sk-ant-${"V".repeat(24)}`;
	await run(1, "given", { ...msg, title: ` ${title} ` });
	await run(1, "inferred", msg);
	const stored = (await doc())!, now = Date.now();
	assert.equal(stored.handoffs.h1?.titleGiven, true);
	assert.equal(Object.hasOwn(stored.handoffs.h3!, "titleGiven"), false);
	const mac = projections.readHandoffRows(stored, root.team, now).rows;
	const device = projections.handoffRowsForDevice(stored, root.team, now, () => true).rows;
	assert.deepEqual(mac.map(({ title }) => title), [title, "Saved carts"]);
	assert.deepEqual(device.map(({ title }) => title), [`Supplied: ${KEY_HIDDEN}`, "Saved carts"]);
	assert.ok([...mac, ...device].every((row) => !Object.hasOwn(row, "titleGiven")));
}));

await test("device masking restores both ends of a supplied title before matching known values", () => lists(async ({ run, list, doc }) => {
	knowSecrets("teams title trim fixture", ["https:// Q7x!zK9-middle-TAIL9876", "https://M3v!jS2 payload-and-distinct-end"]);
	const leading = await run(1, "leading-space", { ...msg, title: " Q7x!zK9-middle" });
	// Known values are trimmed at registration, so a trailing space can complete a head, but never a foot.
	const trailing = await run(1, "trailing-space", { ...msg, title: "M3v!jS2 " });
	await run(1, "no-space", { ...msg, title: "No trim" });
	const stored = (await doc())!, now = Date.now();
	assert.deepEqual(stored.handoffs.h1?.titleTrim, [" ", ""]);
	assert.deepEqual(stored.handoffs.h3?.titleTrim, ["", " "]);
	assert.equal(Object.hasOwn(stored.handoffs.h5!, "titleTrim"), false);
	const mac = projections.readHandoffRows(stored, root.team, now).rows;
	const shown = (source: Readonly<HandoffsDoc>) => projections.handoffRowsForDevice(source, root.team, now, () => true).rows;
	const phone = shown(stored);
	assert.deepEqual(mac.map(({ title }) => title), ["Q7x!zK9-middle", "M3v!jS2", "No trim"]);
	assert.deepEqual(phone.map(({ title }) => title), [SECRET_HIDDEN, SECRET_HIDDEN, "No trim"]);
	const edited = structuredClone(stored);
	Object.assign(edited.handoffs.h5!, { titleTrim: ["Not whitespace", ""] });
	assert.deepEqual(shown(edited), phone, "an invalid trim tuple is ignored");
	const read = await list(2, "trim-read", {}, {}, now);
	assert.doesNotMatch(JSON.stringify({ mac, phone, leading, trailing, read }), /titleTrim/u);
}));

await test("device titles, messages and reports mask known values after the store scrubs home", () => calls(async ({ run, doc }) => {
	const oldHome = process.env.HOME, home = "/fixture-accounts/team-home";
	const long = `${home}/middle-fixture-words${home}`, short = `${home}/k9`;
	knowSecrets("teams home scrub fixture", [long, short]);
	try {
		process.env.HOME = `${home}/`;
		await run(1, "home-default", { ...msg, text: long });
		await run(5, "home-report", { action: "report", text: long });
		await run(1, "home-supplied", { ...msg, title: short, text: short });
		await run(1, "ordinary-tilde", { ...msg, text: "~/notes" });
		const stored = (await doc())!, now = Date.now(), sees = () => true;
		const mac = projections.readHandoffRows(stored, root.team, now).rows;
		const device = projections.handoffRowsForDevice(stored, root.team, now, sees).rows;
		const words = ({ title, messages }: projections.HandoffRow) => [title, messages[0]?.text];
		assert.deepEqual(mac.map(words), [["~/middle-fixture-words~", "~/middle-fixture-words~"], ["~/k9", "~/k9"], ["~/notes", "~/notes"]]);
		assert.equal(projections.readWatcherReports(stored, root.team, now).rows[0]?.text, "~/middle-fixture-words~");
		assert.deepEqual(device.slice(0, 2).map(words), [[SECRET_HIDDEN, SECRET_HIDDEN], [SECRET_HIDDEN, SECRET_HIDDEN]]);
		assert.equal(projections.watcherReportsForDevice(stored, root.team, now, sees).rows[0]?.text, SECRET_HIDDEN);
		assert.deepEqual(words(device[2]!), ["~/notes", "~/notes"], "an agent's own tilde is not restored, even with a matching home anchor");
	} finally {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
	}
}));

await test("a scrubbed path component does not break device masking of a synthetic webhook", () => calls(async ({ run, doc }) => {
	const oldHome = process.env.HOME;
	try {
		process.env.HOME = "/B0TEST00000";
		const prefix = "https://hooks.slack.com/services/", token = "FakeWebhookToken12345678";
		await run(1, "webhook", { ...msg, text: `${prefix}T0TEST00000/B0TEST00000/${token}` });
		const row = projections.handoffRowsForDevice(await doc(), root.team, Date.now(), () => true).rows[0]!;
		assert.equal(row.title, prefix + KEY_HIDDEN);
		assert.equal(row.messages[0]?.text, prefix + KEY_HIDDEN);
	} finally {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
	}
}));

await test("device masking restores only recorded tildes, preserving literal tildes in a known value", () => calls(async ({ run, doc }) => {
	const oldHome = process.env.HOME, home = "/fixture-brand/tilde-ends";
	const secret = `~${home}/middle-fixture-words${home}~`;
	knowSecrets("teams literal tilde fixture", [secret]);
	try {
		process.env.HOME = home;
		await run(1, "tilde-secret", { ...msg, text: secret });
		const stored = (await doc())!;
		assert.equal(stored.messages.m2?.text, "~~/middle-fixture-words~~");
		const row = projections.handoffRowsForDevice(stored, root.team, Date.now(), () => true).rows[0]!;
		assert.equal(row.title, SECRET_HIDDEN);
		assert.equal(row.messages[0]?.text, SECRET_HIDDEN);
	} finally {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
	}
}));

await test("home offsets follow trimming and the title cut, but never appear in a published row or answer", () => lists(async ({ run, list, doc }) => {
	const oldHome = process.env.HOME, home = "/mockbox/ordinary";
	try {
		process.env.HOME = home;
		const words = `  ~/notes ${home} ${"x".repeat(195)}${home}`;
		const args = { ...msg, text: words };
		const result = await run(1, "offsets", args);
		await run(5, "offset-report", { action: "report", text: words });
		const stored = (await doc())!, now = Date.now(), sees = () => true;
		assert.deepEqual(stored.messages.m2?.homeAt, [10, 207]);
		assert.deepEqual(stored.messages.m3?.homeAt, [10, 207]);
		assert.deepEqual(stored.handoffs.h1?.titleHomeAt, [8]);
		const mac = projections.readHandoffRows(stored, root.team, now), phone = projections.handoffRowsForDevice(stored, root.team, now, sees);
		const reports = projections.readWatcherReports(stored, root.team, now), phoneReports = projections.watcherReportsForDevice(stored, root.team, now, sees);
		assert.deepEqual(phone, mac);
		assert.deepEqual(phoneReports, reports);
		assert.deepEqual(await run(1, "offsets", args), result, "replay uses the receipt, not the new stored fields");
		const read = await list(2, "offset-read", {}, {}, now);
		assert.match(read, /~\/notes ~/u);
		assert.doesNotMatch(JSON.stringify({ mac, phone, reports, phoneReports, result, read }), /homeAt|titleHomeAt/u);
	} finally {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
	}
}));

await test("bad stored home offsets leave ordinary masking in effect for the entire text", () => {
	const key = `sk-ant-${"J".repeat(24)}`, text = `~/notes ${key}`;
	const doc = eventDoc();
	Object.assign(doc.messages.m2!, { text, homeAt: [0, 2] }); // The second offset is not on a tilde.
	const row = projections.handoffRowsForDevice(doc, root.team, eventNow, () => true).rows[0]!;
	assert.equal(row.messages[0]?.text, `~/notes ${KEY_HIDDEN}`);
	const home = (process.env.HOME || homedir()).replace(/\/+$/, "");
	const literal = `${text} ${home}/literal`;
	for (const bad of [[2, 0], [0, 0], [-1], [text.length], [0.5]]) {
		assert.equal(projections.maskForDevice(text, bad), `~/notes ${KEY_HIDDEN}`);
		assert.equal(projections.maskForDevice(literal, bad), `~/notes ${KEY_HIDDEN} ~/literal`);
	}
});

await test("device previews mask whole words before the character and byte caps", () => {
	const key = `sk-ant-${"X".repeat(24)}`;
	const known = "sample-token-from-a-fixture";
	knowSecrets("teams test", [known]);
	const crossing = (limit: number, hidden: string) => `${key} ${"\u0000".repeat(limit - key.length - 3)}${hidden}${"\u0000".repeat(50)}`;
	const doc = eventDoc([{ ...eventHandoff, title: `${key} title` }]);
	doc.messages.m2!.text = crossing(200, key);
	doc.messages.m3!.text = "x".repeat(195) + " sk-x"; // A short key at the end grows when replaced by the mark.
	doc.messages.m50 = { ...watcherReport, id: "m50", text: crossing(1_000, key) };
	doc.messages.m51 = { ...watcherReport, id: "m51", text: crossing(1_000, known) };
	const handoffs = () => projections.handoffRowsForDevice(doc, root.team, eventNow, () => true);
	const reports = () => projections.watcherReportsForDevice(doc, root.team, eventNow, () => true);
	assert.match(projections.readHandoffRows(doc, root.team, eventNow).rows[0]!.title, /sk-ant-/u);
	const first = handoffs().rows[0]!;
	assert.equal(first.title, `${KEY_HIDDEN} title`);
	assert.equal(first.messages[0]?.text.split(KEY_HIDDEN).length, 3, "the key across the cut was found whole");
	assert.deepEqual(first.messages.map(({ text, textCut }) => [text.length, textCut]), [[200, true], [200, true]]);
	assert.equal(reports().rows[0]?.text.includes(SECRET_HIDDEN), true);
	assert.equal(reports().rows[1]?.text.split(KEY_HIDDEN).length, 3);
	for (let i = 1; i <= 201; i++) {
		const id = `h${i + 1}`;
		const thread = Array.from({ length: 20 }, (_, n) => `m${100 + i * 20 + n}`);
		doc.handoffs[id] = { ...doc.handoffs.h1!, id, thread };
		for (const message of thread) doc.messages[message] = { ...doc.messages.m2!, id: message, handoff: id };
		if (i < 50) doc.messages[`m${i + 5000}`] = { ...doc.messages.m50, id: `m${i + 5000}` };
	}
	for (const [part, limit] of [[handoffs(), 192 * 1024], [reports(), 64 * 1024]] as const) {
		const json = JSON.stringify(part);
		assert.ok(!json.includes("sk-ant-") && !json.includes(known) && !json.includes("X".repeat(12)));
		assert.ok(json.includes(KEY_HIDDEN) && jsonBytes(part) <= limit && part.omitted > 0);
	}
});

await test("the preview offers the tool only to current leads; calls replay and event sends are coalesced", (t) => calls(async (f) => {
	const broadcasts: TeamsEvent[] = [];
	let sendStarts = 0, holdReads = false, readsToFailure = 0;
	const reads: (() => void)[] = [], logs: unknown[][] = [];
	let unreadableLogs = 0, staleReads: { doc: Readonly<HandoffsDoc> | undefined } | undefined;
	const snapshot = ((...args: unknown[]) => {
		if (args[0] === Projects) sendStarts++;
		if (args[0] === Handoffs && staleReads !== undefined) return Promise.resolve(staleReads.doc);
		if (args[0] === Handoffs && readsToFailure > 0 && --readsToFailure === 0) {
			return Promise.reject(new Error("fixture read failure"));
		}
		const read = Reflect.apply(f.snapshot, f, args);
		if (args[0] === Handoffs && holdReads) return read.then(async (found: unknown) => {
			await new Promise<void>((release) => reads.push(release));
			return found;
		});
		return read;
	}) as Harness["snapshot"];
	const host = { inbox: { list: () => [] } } as unknown as Host;
	// pi-durable's commit observer contract: its callback records, and calls the Session only after it returns.
	let inCommitObserver = 0;
	const reentered: string[] = [];
	const outside = <F>(name: string, call: F): F => ((...args: unknown[]) => {
		if (inCommitObserver > 0) reentered.push(name);
		return Reflect.apply(call as (...args: unknown[]) => unknown, undefined, args);
	}) as F;
	const watchedCommits: Harness["observeCommits"] = (observer) => f.observeCommits({
		advance(update, cursor) {
			inCommitObserver++;
			try { observer.advance(update, cursor); } finally { inCommitObserver--; }
		},
		end: (reason) => observer.end(reason),
	});
	const toolHarness = () => ({ ...f, snapshot: outside("snapshot", snapshot), observeDoc: outside("observeDoc", f.observeDoc),
		commit: outside("commit", f.commit), observeCommits: watchedCommits });
	const engine = { harness: toolHarness, context: () => context, busy: (id: number) => id === 2, agents: () => ({}),
		broadcast: (event: TeamsEvent) => broadcasts.push(event), log: (...args: unknown[]) => {
			if (args[0] === "could not refresh team hand-offs and reports:" && args[1] === "fixture read failure") logs.push(args);
			else if (String(args[0]).startsWith("the teams stored on this Mac cannot be read,")) unreadableLogs++;
			else assert.fail(args.join(" "));
		} } as unknown as Engine;
	// News writes also invalidate the base teams event. Measure the tool publisher's own coalescing here.
	const observeTree: Harness["observeCommits"] = (observer) => f.observeCommits({
		advance(update, cursor) {
			if (!update.changes.some((change) => change.type === "document" && change.record.kind === Handoffs.definition.kind)) observer.advance(update, cursor);
		},
		end: (reason) => observer.end(reason),
	});
	const teamsFeature = teams(host, { ...engine, harness: () => ({ ...f, snapshot, observeCommits: observeTree }) } as unknown as Engine);
	const interval = 50;
	const feature = projections.teamTool(host, engine, interval);
	t.after(() => feature.stopping!());
	await teamsFeature.start!();
	await feature.start!();
	assert.equal(await f.doc(), undefined);
	assert.equal(projections.publishedHandoffs(), undefined, "an absent document is not followed yet, and nothing reads as linked");
	const [tool] = feature.tools!;
	assert.equal(tool!.name, "team");
	const offer = (conversationId?: number, subChat = false) => feature.toolNames!("read", undefined, { subChat, conversationId });
	await f.change(async (tx) => {
		const entry = (await tx.doc(Teams)).projects[root.team]!;
		entry.teams[apiTeam]!.earlier = [8];
		const library = (await tx.doc(Library)).conversations;
		library["8"] = { ...library["2"]! };
		library["9"] = { access: "full" } as Meta;
	});
	for (const id of [1, 2, 5]) assert.deepEqual(await offer(id), ["team"]);
	for (const id of [6, 7, 8, 9, undefined]) assert.deepEqual(await offer(id), []);
	assert.deepEqual(await offer(7, true), []);
	assert.equal(feature.chatToolNames, undefined);
	const invoke = (conversationId: number, callId: string, args: object) => tool!.execute(args, { conversationId, callId, taskId: f.task,
		commit: f.commit, snapshot: f.snapshot, memo: async () => assert.fail("unexpected approval") } as never, context);
	const result = (text: string, error = false) => ({ output: [{ type: "text", text }], ...(error ? { isError: true } : {}) });
	const unread = (action: string) => new Proxy({ action }, { get(target, key) { assert.equal(key, "action"); return target.action; } });
	const savedTree = (await f.snapshot(Teams, context))!.projects[root.team]!;
	await f.change(async (tx) => { delete (await tx.doc(Teams)).projects[root.team]; });
	assert.deepEqual(await offer(1), [], "a flat project does not offer team even with preview on");
	assert.deepEqual(await invoke(1, "flat", unread("message")), result(notLead, true));
	assert.equal(await f.snapshot(Wakes, context), undefined);
	await f.change(async (tx) => { (await tx.doc(Teams)).projects[root.team] = structuredClone(savedTree); });
	await f.change(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
	for (const id of [1, 2, 5]) assert.deepEqual(await offer(id), []);
	assert.deepEqual(await invoke(1, "off", unread("message")), result(notLead, true));
	await f.change(async (tx) => { (await tx.doc(Teams)).preview!.on = true; });
	assert.deepEqual(await invoke(1, "test-answer", { action: "answer" }), result("pi² cannot answer questions with team yet.", true));
	assert.deepEqual(await invoke(1, "test-propose", { action: "propose", proposal: { kind: "unregistered" } }), result("pi² cannot take this proposal yet.", true));
	wireItemResolver(async (_tx, ref) => ref.list === ownRef.list && ref.number === 1 ? { title: "Found", state: "open" } : undefined);
	assert.deepEqual(await invoke(1, "bad-ref", { ...msg, refs: ["#2"] }), result("#2 is not on a list you can read.", true));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const advance = () => t.mock.timers.tick(interval);
	const waitForSend = async (label: string, sent: () => unknown) => {
		for (let turn = 0; turn < 1_000; turn++) {
			if (sent()) return;
			await nextTurn();
		}
		assert.fail(label);
	};
	/** Give `pair`'s message by wake in the commit that appends a wake entry, and read the links at the entry's first live line. */
	const firstLine = async (pair: NonNullable<projections.TeamWriteResult["details"]>, at: number) => {
		const id = await f.commit(async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id, context);
		const watch = await (await f.conversation(id, context))!.watch(context);
		let line: { given: unknown; details: unknown } | undefined;
		const shown = new Promise<void>((done) => watch.start(async (call) => {
			if (call.kind !== "value" || line !== undefined || !call.value.entries.some((entry) => entry.kind === "pi2.wake")) return;
			// What conversationevents.ts does first with a new entry, before any read could land.
			line = { given: projections.publishedHandoffs()?.messages[pair.message]?.given, details: projections.teamResultDetailsForDevice(pair, () => true) };
			done();
		}));
		try {
			const given = await f.commit(async (tx) => {
				const { given } = await giveTeamItems(tx, { ids: [pair.message], at }, 2);
				await tx.appendEntry(id, { kind: "pi2.wake", data: { items: [{ kind: "team", ref: pair.message }] } });
				return given.map(({ message }) => message.given);
			}, context);
			assert.deepEqual(given, [{ by: "wake", at, conversationId: 2 }]);
			await shown;
			return { given: given[0], line };
		} finally { await watch.stop(); }
	};
	for (const [id, conversation, args, words, shown] of [
		["open", 1, { ...msg, refs: ["#1"] }, "Opened h1 “Saved carts” for API. API is given it now, or once the project's limits allow, and reports back to you with team.", "m2"],
		["report", 2, update, "Reported progress on h1 “Saved carts” to Orchestrator.", "m3"],
		["ask", 1, ask, "Asked API how h1 stands; its report will come back to you.", "m4"],
		["cancel", 1, cancel, "Orchestrator cancelled h1 “Saved carts”: stop work on it.", "m5"],
		["list", 2, { action: "list" }, undefined, "m5"],
	] as const) {
		advance();
		const before = broadcasts.length;
		const first = await invoke(conversation, id, args);
		if (id === "open") {
			const pair = projections.readTeamResultDetails((await f.receipts(f.task))?.results[teamCallKey(id)]);
			assert.deepEqual(first, { ...result(words!), details: { handoff: "h1", message: "m2" } }, "only the actual tool result's details carry the pair");
			assert.deepEqual(first.details, pair, "from this call's receipt, not its text");
			assert.deepEqual(projections.teamResultDetailsForDevice(pair, () => true), pair, "the committed opener is readable before execute returns");
			assert.deepEqual(reentered, [], "nothing called the harness from inside a commit observer");
			const { given, line } = await firstLine(pair!, 3);
			assert.deepEqual(line, { given, details: pair }, "the first wake ever given, after an absent start, is read at its first line");
		} else if (words !== undefined) assert.deepEqual(first, result(words));
		else {
			assert.match(JSON.stringify(first), /Orchestrator cancelled.*Superseded/u);
			assert.equal(first.details, undefined, "list has no opening link");
		}
		await waitForSend(`teams event after ${id}`, () => broadcasts.slice(before).find((event) => {
			const part = event.projects[root.team]?.handoffs as ReturnType<typeof projections.readHandoffRows> | undefined;
			return part?.rows[0]?.messages.some((message) => message.id === shown && (id !== "list" || message.given?.by === "read"));
		}));
		const doc = await f.doc();
		assert.deepEqual(await invoke(conversation, id, { action: args.action }), first);
		assert.deepEqual(await f.doc(), doc);
	}
	advance();
	const beforeInform = broadcasts.length;
	assert.deepEqual(await invoke(1, "inform", { ...msg, inform: true }), result("Told API."));
	advance();
	assert.equal(broadcasts.length, beforeInform, "an unlinked inform changes neither projection");
	const burst = (i: number) => invoke(5, `burst-${i}`, { action: "report", text: `Burst ${i}` });
	const latest = (event: TeamsEvent) => (event.projects[root.team]?.reports as ReturnType<typeof projections.readWatcherReports> | undefined)?.rows[0]?.text;
	assert.equal((await burst(1)).isError, undefined);
	await waitForSend("the first burst report sent before a timer tick", () => broadcasts.slice(beforeInform).some((event) => latest(event) === "Burst 1"));
	for (let i = 2; i <= 10; i++) assert.equal((await burst(i)).isError, undefined);
	assert.equal(broadcasts.length, beforeInform + 1, "no further sends during the first second");
	advance();
	await waitForSend("the tenth report in the trailing send", () => broadcasts.slice(beforeInform).some((event) => latest(event) === "Burst 10"));
	assert.equal(broadcasts.length, beforeInform + 2);
	const afterBurst = sendStarts;
	const replay = await burst(10);
	assert.equal(replay.isError, undefined);
	advance();
	assert.equal(sendStarts, afterBurst, "replay schedules no trailing send");
	assert.equal((await burst(11)).isError, undefined);
	await waitForSend("a new leading send after an idle interval", () => broadcasts.slice(beforeInform + 2).some((event) => latest(event) === "Burst 11"));
	assert.equal((await burst(12)).isError, undefined);
	assert.deepEqual((await f.doc())?.handoffs.h1?.refs, [ownRef]);
	assert.deepEqual((await f.doc())?.messages.m2?.from, root);
	await f.change(async (tx) => {
		const doc = await tx.doc(Handoffs);
		const row = doc.handoffs.h1!;
		row.closedAt = 1;
		for (const id of row.thread) doc.messages[id]!.given = { by: "read", at: 1, conversationId: 2 };
	});
	assert.equal((await invoke(1, "pruning-inform", { ...msg, inform: true })).isError, undefined);
	assert.equal((await f.doc())?.handoffs.h1, undefined, "the unlinked write pruned the old hand-off");
	assert.equal(projections.teamResultDetailsForDevice({ handoff: "h1", message: "m2" }, () => true), undefined, "a pruned hand-off no longer resolves");
	// The opening refresh can be overtaken by another write, even one that does not publish an event.
	holdReads = true;
	let returned = false;
	const opening = invoke(1, "overlapped-opening", msg).then((result) => { returned = true; return result; });
	await waitForSend("the opening's observer and writer reads are held", () => reads.length === 2);
	const other = invoke(1, "overlapped-inform", { ...msg, inform: true });
	await waitForSend("the inform's observer and writer reads are held", () => reads.length === 4);
	for (const release of reads.slice(0, 2)) release();
	await nextTurn();
	const returnedEarly = returned;
	for (const release of reads.slice(2)) release();
	holdReads = false;
	const [opened, informed] = await Promise.all([opening, other]);
	assert.equal(returnedEarly, false, "the opening cannot return before its commit is available to the device projection");
	assert.equal(informed.isError, undefined);
	assert.ok(opened.details);
	assert.deepEqual(projections.teamResultDetailsForDevice(opened.details, () => true), opened.details);
	await t.test("a rejected newest read keeps links and published lists and leaves the event owed", async () => {
		advance();
		await waitForSend("the earlier trailing send has arrived", () => latest(broadcasts.at(-1)!) === "Burst 12");
		advance();
		const parts = async () => {
			const { projects } = await teamsFeature.handlers!["teams.list"]!({}) as Omit<TeamsEvent, "event">;
			return { handoffs: projects[root.team]?.handoffs, reports: projects[root.team]?.reports };
		};
		const oldParts = broadcasts.at(-1)!.projects[root.team]!;
		const lastPublished = { handoffs: oldParts.handoffs, reports: oldParts.reports };
		assert.deepEqual(await parts(), lastPublished);
		assert.ok((oldParts.handoffs as ReturnType<typeof projections.readHandoffRows>).rows.some((row) => row.id === opened.details!.handoff));
		const before = broadcasts.length, held = reads.length;
		// Hold the observer's earlier read; reject the writer's newest read of the same commit.
		holdReads = true;
		readsToFailure = 2;
		const failed = burst(13);
		await waitForSend("the earlier observer read is held", () => reads.length > held);
		assert.equal((await failed).isError, undefined, "the write had already committed");
		assert.deepEqual(logs, [["could not refresh team hand-offs and reports:", "fixture read failure"]]);
		const failedLink = projections.teamResultDetailsForDevice(opened.details, () => true);
		const failedParts = await parts();
		const afterFailure = broadcasts.length;
		holdReads = false;
		assert.equal((await invoke(1, "refresh-after-error", { ...msg, inform: true })).isError, undefined);
		reads[held]!();
		await waitForSend("the next successful, link-only read pays the owed event", () => broadcasts.slice(afterFailure).some((event) => latest(event) === "Burst 13"));
		assert.deepEqual(projections.teamResultDetailsForDevice(opened.details, () => true), opened.details);
		assert.deepEqual(failedLink, opened.details, "links follow the document as published, not a read of it");
		assert.deepEqual(failedParts, lastPublished, "a new teams read uses the last good hand-offs and reports");
		assert.equal(afterFailure, before, "a failed read sends no new event");
	});
	await t.test("a refused second feature leaves the first feature's link reader in place", () => {
		assert.deepEqual(projections.teamResultDetailsForDevice(opened.details, () => true), opened.details);
		assert.throws(() => projections.teamTool(host, engine, interval), /part handoffs is wired already/u);
		assert.deepEqual(projections.teamResultDetailsForDevice(opened.details, () => true), opened.details);
	});
	const withHeldReads = async (check: (first: number) => Promise<void>) => {
		const first = reads.length;
		holdReads = true;
		try { await check(first); }
		finally {
			holdReads = false;
			for (const release of reads.slice(first)) release();
		}
	};
	await t.test("letting go an unread opener hides the link at publication, before the list's read lands", async () => {
		const pending = await invoke(2, "to-payments", { ...msg, lead: "Payments" });
		assert.ok(pending.details);
		const pair = pending.details as NonNullable<projections.TeamWriteResult["details"]>;
		await f.change(async (tx) => { (await tx.doc(Teams)).projects[root.team]!.teams[paymentsTeam]!.above = webTeam; });
		const visible = await f.commit(async (tx) => {
			const seen = new Set<string>();
			for (const team of [apiTeam, paymentsTeam]) if (await deviceSeesIn(tx, { team })) seen.add(team);
			return seen;
		}, context);
		assert.deepEqual([...visible], [apiTeam, paymentsTeam], "both endpoints are still visible after the move");
		const project = () => projections.teamResultDetailsForDevice(pair, (target: DeviceTarget) => "team" in target && visible.has(target.team));
		assert.deepEqual(project(), pair);
		await withHeldReads(async (first) => {
			const list = invoke(4, "let-go-opener", { action: "list" });
			await waitForSend("the list committed and both reads are held", () => reads.length >= first + 2);
			const during = project();
			const stored = await f.doc();
			assert.deepEqual(stored?.handoffs[pair.handoff]?.thread, [], "only the opener was removed");
			assert.equal(stored?.messages[pair.message], undefined);
			for (const release of reads.slice(first)) release();
			assert.equal((await list).isError, undefined);
			assert.equal(project(), undefined, "the landed snapshot has no opener");
			assert.equal(during, undefined, "the stale opener was already withheld during the read");
		});
	});
	const untouched = () => projections.teamResultDetailsForDevice(opened.details, () => true);
	const outsideWrite = () => f.change(async (tx) => { (await tx.doc(Handoffs)).next++; });
	await t.test("a direct store commit is in the links' view when it returns, and an untouched link stays readable", () => withHeldReads(async (first) => {
		assert.deepEqual(untouched(), opened.details);
		const next = projections.publishedHandoffs()!.next;
		await outsideWrite();
		assert.equal(projections.publishedHandoffs()?.next, next + 1, "no tool hook and no read: the commit's own value");
		assert.deepEqual(untouched(), opened.details);
		await waitForSend("the observer's read is held", () => reads.length > first);
		assert.deepEqual(untouched(), opened.details, "while that read is held");
	}));
	await t.test("a read that lands older than the published document replaces neither the links nor the event's lists", async () => {
		const h = opened.details!.handoff, older = await f.doc();
		const title = async () => ((await teamsFeature.handlers!["teams.list"]!({}) as Omit<TeamsEvent, "event">).projects[root.team]?.handoffs as
			ReturnType<typeof projections.readHandoffRows>).rows.find((row) => row.id === h)?.title;
		assert.equal(await title(), older!.handoffs[h]!.title);
		staleReads = { doc: older };
		try {
			await f.change(async (tx) => { (await tx.doc(Handoffs)).handoffs[h]!.title = "Renamed after the read"; });
			assert.equal(projections.publishedHandoffs()?.handoffs[h]?.title, "Renamed after the read");
			// The tool waits for its refresh, whose read now lands with the value from before the rename.
			assert.equal((await invoke(1, "stale-read", { ...msg, inform: true })).isError, undefined);
			assert.equal(await title(), "Renamed after the read", "the event keeps the newer published value");
			assert.equal(projections.publishedHandoffs()?.handoffs[h]?.title, "Renamed after the read");
		} finally { staleReads = undefined; }
	});
	await t.test("a wake's first live line reads the receipt given in its own commit, with every read held", async () => {
		const sent = await invoke(1, "first-live-line", msg);
		const pair = sent.details as NonNullable<projections.TeamWriteResult["details"]>;
		assert.equal((await f.doc())?.messages[pair.message]?.given, null);
		await withHeldReads(async (first) => {
			const { given, line } = await firstLine(pair, 7);
			assert.deepEqual(line, { given, details: pair }, "the first line already has its commit's receipt");
			assert.equal(reads.length, first + 1, "the commit's own refresh is still held");
		});
	});
	await t.test("teams.report reads whole committed watcher words, independent of the event's age and row caps", async () => {
		const handlers = teamsFeature.handlers!;
		const read = (params: Record<string, unknown>) => handlers["teams.report"]!(params);
		const listTeams = () => handlers["teams.list"]!({}) as Promise<Omit<TeamsEvent, "event">>;
		const absent = { message: "This report is no longer there." };
		const now = Date.now(), at = now - 31 * 86_400_000;
		const words = "x".repeat(19_995) + "😀\uD800 \uDC00";
		assert.equal(words.length, 20_000);
		const saved = { ...watcherReport, id: "m500", at: now, text: words };
		await f.change(async (tx) => {
			const doc = await tx.doc(Handoffs);
			doc.messages[saved.id] = saved;
			doc.messages.m501 = { ...saved, id: "m501", at, text: "Old but still stored" };
			doc.messages.m502 = { ...saved, id: "m502", at: now - 60_000, text: "Beyond the newest fifty" };
			doc.messages.m503 = { ...saved, id: "m503", handoff: "h1" };
			doc.messages.m504 = { ...saved, id: "m504", to: root.team };
			// Store a real candidate under a malformed id so the test does not only exercise lookup failure.
			doc.messages.m0500 = { ...saved, id: "m0500" };
			for (let i = 600; i < 650; i++) doc.messages[`m${i}`] = { ...watcherReport, id: `m${i}`, at: now - 1, text: "Newer" };
		});
		const preview = projections.readWatcherReports(await f.doc(), root.team, now);
		assert.equal(preview.rows[0]?.textCut, true);
		assert.equal(preview.rows.length, 50);
		assert.ok(preview.rows.every(({ id }) => id !== "m501" && id !== "m502"));
		const before = await f.doc();
		assert.deepEqual(await read({ id: saved.id }), { id: saved.id, at: now, text: "x".repeat(19_995) + "😀\uFFFD \uFFFD", textBy: "agent" });
		assert.deepEqual(await read({ id: "m501" }), { id: "m501", at, text: "Old but still stored", textBy: "agent" });
		assert.deepEqual(await read({ id: "m502" }), { id: "m502", at: now - 60_000, text: "Beyond the newest fifty", textBy: "agent" });
		for (const id of [opened.details!.message, "m503", "m504", "m9999", "m0500", "m12345678901234567", 500, null, undefined]) {
			await assert.rejects(read({ id }), absent, JSON.stringify(id));
		}
		await assert.rejects(read({ id: saved.id, projectId: root.team }), { message: "teams.report takes only an id." });
		assert.deepEqual(await f.doc(), before, "reading does not mark a report given or change storage");

		// Non-opening writes can still allocate ids long after the transcript-opener counter is exhausted.
		const next = Number.MAX_SAFE_INTEGER - 20;
		const beyond = `m${Number.MAX_SAFE_INTEGER + 1}`;
		await f.change(async (tx) => {
			const doc = await tx.doc(Handoffs);
			doc.next = next;
			doc.messages[beyond] = { ...saved, id: beyond, at, text: "Unsafe counter in a restored record" };
		});
		const text = "Report beyond the opener ceiling";
		assert.equal((await invoke(5, "wide-report-id", { action: "report", text })).isError, undefined);
		const id = `m${next}`, written = (await f.doc())?.messages[id];
		assert.ok(written, "the report writer allocated the id");
		assert.deepEqual(await read({ id }), { id, at: written.at, text, textBy: "agent" });
		await assert.rejects(read({ id: beyond }), absent, "a matching stored row does not make an unsafe id readable");

		const held = reads.length;
		holdReads = true;
		try {
			await f.change(async (tx) => { delete (await tx.doc(Handoffs)).messages[saved.id]; });
			await waitForSend("the event cache's read is held across the deletion", () => reads.length > held);
		} finally { holdReads = false; }
		try { await assert.rejects(read({ id: saved.id }), absent, "a committed deletion beats the event's kept snapshot"); }
		finally { reads[held]!(); }

		await f.change(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
		await waitForSend("the preview is off", () => broadcasts.at(-1)?.preview === false);
		assert.deepEqual(await read({ id: "m501" }), await listTeams());
		const old = await f.snapshot(Teams, context);
		try {
			await f.change(async (tx) => {
				const teams = await tx.doc(Teams);
				teams.preview!.on = true;
				Reflect.deleteProperty(teams.projects[root.team]!.teams[apiTeam]!, "withoutAsking");
			});
			await waitForSend("the unreadable teams were observed", () => unreadableLogs > 0);
			const unreadable = { message: "The teams stored on this Mac cannot be read, so the teams preview stays off." };
			await assert.rejects(listTeams(), unreadable);
			await assert.rejects(read({ id: "m501" }), unreadable);
		} finally {
			await f.change(async (tx) => { Object.assign(await tx.doc(Teams), structuredClone(old), { preview: { on: true, at: now } }); });
		}
	});
	await t.test("a retired document fails closed until a commit makes it again", async () => {
		assert.deepEqual(untouched(), opened.details);
		await f.change((tx) => tx.retireDoc(Handoffs));
		assert.equal(projections.publishedHandoffs(), undefined);
		assert.equal(untouched(), undefined);
	});
	assert.equal((await burst(14)).isError, undefined, "queue another event before testing stop");
	assert.equal(Object.values(projections.publishedHandoffs()?.messages ?? {}).at(-1)?.text, "Burst 14", "the new incarnation is followed");
	const beforeStop = sendStarts;
	assert.deepEqual(reentered, [], "no commit observer callback ever reentered the harness");
	await feature.stopping!();
	assert.equal(projections.publishedHandoffs(), undefined, "a stopped feature leaves nothing to read");
	advance();
	assert.equal(sendStarts, beforeStop, "stopping clears the pending send");
	let ran = 0;
	const handler: projections.TeamActionHandler = async (caller, args, site) => {
		ran++;
		assert.deepEqual(caller, { projectId: root.team, team: root.team, agentId: root.agentId, watcher: false });
		assert.deepEqual([site.conversationId, site.task, site.callId], [1, f.task, `registered-${args.action}`]);
		assert.equal(args.action === "answer" ? args.need : (args.proposal as Record<string, unknown>).extra, "raw words");
		return { text: `ran ${args.action}` };
	};
	projections.registerTeamAction("answer", handler);
	projections.registerProposal("test", { run: handler });
	assert.throws(() => projections.registerTeamAction("answer", handler), /already registered/);
	assert.throws(() => projections.registerProposal("test", { run: handler }), /already registered/);
	for (const args of [{ action: "answer", need: "raw words" }, { action: "propose", proposal: { kind: "test", extra: "raw words" } }]) {
		assert.deepEqual(await invoke(8, "earlier", unread(args.action)), result(notLead, true));
		assert.deepEqual(await invoke(5, "watcher", unread(args.action)), result(watcherOnly, true));
		await f.change(async (tx) => { (await tx.doc(Library)).conversations["1"]!.access = "read"; });
		assert.deepEqual(await invoke(1, "read-only", unread(args.action)), result(notAccess, true));
		await f.change(async (tx) => { (await tx.doc(Library)).conversations["1"]!.access = "full"; });
		assert.deepEqual(await invoke(1, `registered-${args.action}`, args), result(`ran ${args.action}`));
	}
	assert.equal(ran, 2);
}));

await test("tool write, receipt and arrival are atomic; restart before notify recovers one wake", () => withWakeStore(async ({ commit, read, restart, preview }) => {
	const ids = await commit(projectIn);
	const task = await commit(async (tx) => {
		await teamIn(tx, ids);
		return tx.createTask(contextTask, null, { ownership: { kind: "conversation" }, conversationId: ids.earlier as never });
	});
	await preview();
	const logs: string[] = [], events: unknown[] = [];
	async function boot() {
		const library = (await read().snapshot(Library, context))!;
		await wakesFeature({ ready: Promise.resolve() } as Host, {
			harness: read, context: () => context, library: () => library, busy: () => false, overBudget: () => undefined,
			broadcast: (event: unknown) => events.push(event), log: (...pieces: unknown[]) => logs.push(pieces.join(" ")),
		} as unknown as Engine).start!();
	}
	const run = (callId: string, conversationId: number, args: TeamWriteArgs, failure?: "rollback" | "crash") => {
		let approved = false;
		const toolCommit: Harness["commit"] = async (fn, ctx) => {
			if (!approved || failure === undefined) return read().commit(fn, ctx);
			await read().commit(async (tx) => {
				const result = await fn(tx);
				if (failure === "rollback") throw new Error("rolled back before publish");
				return result;
			}, ctx);
			throw new Error("stopped after commit, before notify");
		};
		return runTeamWrite({ conversationId, task, callId, context, api: { commit: toolCommit, snapshot: read().snapshot.bind(read()),
			memo: async () => assert.fail("no Inbox in this test") } }, args, resolve, async (call, name) => {
			assert.ok(failure, "neither replay nor a report asks for approval");
			approved = true;
			return { ok: true, by: "approval", receipt: { task: call.id, call: call.callId, conversation: call.conversationId, name } };
		});
	};
	const docs = async () => [await read().snapshot(Handoffs, context), await read().snapshot(TeamCallReceipts, task, context), await read().snapshot(Wakes, context)] as const;
	const message = { ...msg, lead: "test-lead" };
	await boot();
	const empty = await docs();
	await assert.rejects(run("rollback", ids.root, message, "rollback"), /rolled back before publish/);
	assert.deepEqual(await docs(), empty);
	await assert.rejects(run("lost-notify", ids.root, message, "crash"), /stopped after commit, before notify/);
	assert.deepEqual(events, [], "no notification before the commit returns");
	const [handoffs, receipts, wakes] = await docs();
	const receipt = receipts!.results[teamCallKey("lost-notify")]!, row = handoffs!.messages[receipt.message]!;
	const queued = wakes!.arrived[ids.current]![0]!;
	assert.deepEqual(queued, { ...teamArrival(row), at: queued.at });
	await restart();
	assert.deepEqual(await docs(), [handoffs, receipts, wakes]);
	await boot();
	const placed = async (id: number) => {
		for (let turn = 0; logs.length === 0 && turn < 1_000; turn++) await nextTurn();
		assert.deepEqual(logs.splice(0), [`woke conversation ${id} for team item`]);
	};
	await placed(ids.current);
	const after = await docs();
	assert.equal(after[0]!.messages[row.id]!.given?.by, "wake");
	assert.deepEqual(after[2]!.arrived, {});
	assert.equal(after[2]!.woken[ids.current]?.length, 1);
	const sent = events.length;
	assert.deepEqual(await run("lost-notify", ids.root, { action: "message" }), { text: receipt.text, details: { handoff: receipt.handoff, message: receipt.message } });
	assert.deepEqual(await docs(), after);
	assert.equal(events.length, sent, "replay does not notify or queue again");
	await run("notified", ids.current, { action: "report", text: "New report" });
	await placed(ids.root);
	assert.equal((await docs())[2]!.woken[ids.root]?.length, 1, "a successful write wakes without restarting");
}));

await test("a failed post-commit wake notification preserves the receipt and refresh", async (t) => {
	for (const [name, failures] of [["transient", 1], ["persistent", Infinity]] as const) await t.test(name, () => withWakeStore(async ({ commit, read, restart, preview }) => {
		const ids = await commit(projectIn);
		const task = await commit(async (tx) => {
			await teamIn(tx, ids);
			return tx.createTask(contextTask, null, { ownership: { kind: "conversation" }, conversationId: ids.root as never });
		});
		await preview();
		let remaining = 0, wakeReads = 0, approvals = 0;
		const events: unknown[] = [], deliveryLogs: unknown[][] = [], noticeLogs: unknown[][] = [], refreshes: string[] = [];
		const boot = async () => {
			const h = read(), library = (await h.snapshot(Library, context))!;
			const snapshot = ((...args: unknown[]) => {
				if (args[0] === Wakes) {
					wakeReads++;
					if (remaining > 0) {
						remaining--;
						return Promise.reject(new Error("private fixture snapshot diagnostic"));
					}
				}
				return Reflect.apply(h.snapshot, h, args);
			}) as Harness["snapshot"];
			await wakesFeature({ ready: Promise.resolve() } as Host, {
				harness: () => ({ snapshot, commit: h.commit.bind(h), observeCommits: h.observeCommits.bind(h), conversation: h.conversation.bind(h) }),
				context: () => context, library: () => library, busy: () => false, overBudget: () => undefined,
				broadcast: (event: unknown) => events.push(event), log: (...args: unknown[]) => deliveryLogs.push(args),
			} as unknown as Engine).start!();
		};
		const callId = "notice", docs = async () => ({ handoffs: await read().snapshot(Handoffs, context),
			receipts: await read().snapshot(TeamCallReceipts, task, context), wakes: (await read().snapshot(Wakes, context))! });
		const args = { ...msg, lead: "test-lead" };
		const run = (replay = false) => {
			const site = { conversationId: ids.root, task, callId, context,
				api: { commit: read().commit.bind(read()), snapshot: read().snapshot.bind(read()), memo: async () => assert.fail("no Inbox in this test") },
				followed: async () => { refreshes.push("follow"); }, changed: async (force?: boolean) => { assert.equal(force, true); refreshes.push("refresh"); },
				linksChanged: async () => assert.fail("an opening refreshes the hand-offs event"), log: (...args: unknown[]) => noticeLogs.push(args) };
			return runTeamWrite(site, replay ? { action: "message" } : args, resolve, async (call, name) => {
				assert.equal(replay, false, "replay does not ask for approval");
				approvals++;
				return { ok: true, by: "approval", receipt: { task: call.id, call: call.callId, conversation: call.conversationId, name } };
			});
		};
		const replayUnchanged = async () => {
			const before = await docs(), sideEffects = () => [wakeReads, events.length, deliveryLogs.length, noticeLogs.length, [...refreshes], approvals];
			const counts = sideEffects();
			assert.deepEqual(await run(true), result);
			assert.deepEqual(await docs(), before);
			assert.deepEqual(sideEffects(), counts, "replay neither notifies nor refreshes nor asks");
		};
		const placed = async () => {
			for (let turn = 0; deliveryLogs.length === 0 && turn < 1_000; turn++) await nextTurn();
			assert.deepEqual(deliveryLogs, [["woke conversation", ids.current, "for", "team item"]]);
		};
		await boot();
		const before = wakeReads;
		remaining = failures;
		const result = await run();
		const written = await docs(), receipt = written.receipts!.results[teamCallKey(callId)]!;
		assert.deepEqual(result, { text: receipt.text, details: { handoff: "h1", message: "m2" } });
		assert.equal(approvals, 1);
		assert.deepEqual(refreshes, ["follow", "refresh"], "the writer still follows and refreshes");
		assert.deepEqual(written.receipts!.results, { [teamCallKey(callId)]: receipt });
		assert.deepEqual(Object.keys(written.handoffs!.handoffs), ["h1"]);
		assert.deepEqual(written.handoffs!.handoffs.h1!.thread, ["m2"]);
		assert.deepEqual(Object.keys(written.handoffs!.messages), ["m2"]);
		assert.deepEqual(Object.keys(written.wakes.seen), ["team:m2"]);
		assert.deepEqual(noticeLogs, failures === 1 ? [["Could not notify a team wake; trying once more."]]
			: [["Could not notify a team wake; trying once more."], ["Could not notify a team wake."]]);
		if (failures === 1) {
			await placed();
			assert.equal(wakeReads - before, 3, "one failed read, one recovered notice, one read after delivery");
		} else {
			assert.equal(wakeReads - before, 2, "a failed recovery is not repeated");
			assert.deepEqual(events, []);
			assert.deepEqual(deliveryLogs, []);
			const row = written.handoffs!.messages.m2!, queued = written.wakes.arrived[ids.current]![0]!;
			assert.equal(row.given, null);
			assert.deepEqual(written.wakes.arrived, { [ids.current]: [{ ...teamArrival(row), at: queued.at }] });
			assert.deepEqual(written.wakes.woken, {});
		}
		await replayUnchanged();
		const beforeRestart = await docs();
		await restart();
		assert.deepEqual(await docs(), beforeRestart);
		remaining = 0;
		await boot();
		await placed();
		const after = await docs();
		assert.equal(after.handoffs!.messages.m2!.given?.by, "wake");
		assert.deepEqual(after.wakes.arrived, {});
		assert.deepEqual(after.wakes.seen, written.wakes.seen, "no new arrival on retry or restart");
		assert.equal(after.wakes.woken[ids.current]?.length, 1);
		assert.deepEqual(after.receipts, written.receipts);
		assert.deepEqual(after.handoffs!.handoffs, written.handoffs!.handoffs);
		if (failures === 1) assert.deepEqual(after, beforeRestart, "a placed wake is not placed again at boot");
		await replayUnchanged();
	}));
});
