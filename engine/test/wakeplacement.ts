// Real wake placement commits in an isolated SQLite harness: no sockets, providers or Keychain.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId } from "@earendil-works/pi-durable";
import { changes } from "../src/changes.ts";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { claim, needs, putNeed } from "../src/needs.ts";
import { orchestrator } from "../src/orchestrator.ts";
import { projectLimits, wireProjectSpend } from "../src/projectlimits.ts";
import { Projects, projects } from "../src/projects.ts";
import { settle, stageReportRun } from "../src/reports.ts";
import { Agents, Library } from "../src/state.ts";
import { STANDING_UNREADABLE, Teams } from "../src/teams.ts";
import { arrive, arrivedIn, arriveIn, reportArrival, sentBackIn, wakeUp, Wakes, wakes as wakesFeature, watch } from "../src/wakes.ts";
import { lead, projectId, projectIn, team, teamIn, withWakeStore } from "./wakefixtures.ts";

const chat = (id: number) => id as unknown as ConversationId;
const item = (key: string, kind: "team" | "wakeup" | "answer" = "team") => ({ key, kind, ref: key, label: key, ended: "arrived", text: key });

async function fixture(setup: Parameters<typeof withWakeStore>[0], name: string) {
	if (process.argv[2] !== undefined && process.argv[2] !== name) return;
	try { await withWakeStore(setup); }
	finally { mock.restoreAll(); }
	console.log(`ok  ${name}`);
}

async function eventually<T>(read: () => Promise<T>, when: (value: T) => boolean, because: string) {
	for (let i = 0; ; i++) {
		const value = await read();
		if (when(value)) return value;
		assert.ok(i < 400, because);
		await wait(5);
	}
}

async function placement(store: Parameters<Parameters<typeof withWakeStore>[0]>[0], teamed = true) {
	const { commit, preview, read } = store;
	const ids = await commit(projectIn);
	if (teamed) { await commit((tx) => teamIn(tx, ids)); await preview(); }
	const start = Date.now(), tomorrow = start + 86_400_000;
	let now = start, busy = false;
	mock.method(Date, "now", () => now);
	const logs: string[] = [];
	let people: Awaited<ReturnType<typeof loadPeople>>;
	async function loadPeople() {
		return { library: (await read().snapshot(Library, context))!, agents: (await read().snapshot(Agents, context))!.agents };
	}
	const host = { features: [], ready: Promise.resolve(), inbox: { list: () => [], get: () => undefined }, conversations: () => people.library.conversations,
		agentChange: async () => ({}), working: () => busy } as unknown as Host;
	const engine = { harness: read, context: () => context, library: () => people.library, agents: () => people.agents, busy: () => busy,
		log: (...args: unknown[]) => logs.push(args.join(" ")), overBudget: () => undefined, broadcast() {}, libraryChanged() {}, stateChanged() {} } as unknown as Engine;
	projectLimits(host, engine);
	wireProjectSpend(async () => Date.now() < tomorrow ? 10 : 0);
	await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = 5; });
	const boot = async () => {
		people = await loadPeople();
		await projects(host, engine).start!();
		const fresh = orchestrator(host, engine);
		const inbox = needs(host, engine);
		changes(host, engine);
		await inbox.start!();
		const waking = wakesFeature(host, engine);
		await waking.start!();
		return { waking, inbox, fresh };
	};
	const feature = await boot();
	const doc = async () => (await read().snapshot(Wakes, context))!;
	const queue = async (id: number) => (await doc()).arrived[id] ?? [];
	const held = (id: number, why: string, keys: string[], message: string) => eventually(() => queue(id),
		(list) => JSON.stringify(list.filter((i) => i.placementHold?.why === why).map((i) => i.key)) === JSON.stringify(keys), message);
	const entry = (id: number, key: string) => commit(async (tx) => {
		const got = await tx.submissionByRequest(chat(id), `wake:${id}:${key}`);
		return got !== undefined && "entry" in got && got.entry !== undefined ? tx.entry(got.entry) : undefined;
	});
	const given = async (id: number, key: string, because: string) => {
		const got = (await eventually(() => entry(id, key), Boolean, because))!;
		await (await read().conversation(chat(id), context))!.abort(context);
		return got;
	};
	const background = async (id: number, key: string) => {
		assert.equal(await watch({ key, conversationId: id, kind: "background", ref: "bg-1", label: "background command bg-1 (`printf done`)", startedAt: Date.now() }), undefined);
		await arrive(key, "exited with code 0", "Command output: done");
	};
	const answer = async (id: number, rule = false) => {
		const base = { projectId, conversationId: id, callId: null };
		const need = await commit((tx) => putNeed(tx, rule ? { ...base, kind: "rule", text: "Use tabs", binds: "everyone", why: null } : { ...base, kind: "question", question: "Continue?" }));
		await feature.inbox.start!();
		await claim(need.id, rule ? { kind: "rule", accept: false } : { kind: "question", text: "Proceed" });
		return `answer:${need.id}`;
	};
	return { ...feature, ...ids, boot, doc, queue, held, entry, given, background, answer, logs, moveClock: () => { now = tomorrow; }, tick: () => { now++; }, busy: (value: boolean) => { busy = value; } };
}

await fixture(async (store) => {
	const f = await placement(store);
	for (const [id, key] of [[f.current, "lead-end"], [f.root, "top-end"]] as const) {
		await f.background(id, key);
		await f.held(id, "limit", [key], `${key}: background end waits behind the project limit`);
		assert.equal(await f.entry(id, key), undefined);
	}
	await store.restart();
	const restarted = await f.boot();
	await f.held(f.current, "limit", ["lead-end"], "held end survives SQLite reopen");
	const { conversation: fresh } = await restarted.fresh.handlers!["teams.startFresh"]!({ teamId: team }, undefined as never) as { conversation: number };
	await f.held(fresh, "limit", ["lead-end"], "Start fresh moves a held end without releasing it");
	assert.deepEqual(await f.queue(f.current), []);
	assert.equal(await f.entry(fresh, "lead-end"), undefined);
	f.moveClock();
	restarted.waking.usageChanged!();
	await f.given(fresh, "lead-end", "fresh lead gets its held command end");
	await f.given(f.root, "top-end", "orchestrator gets its held command end");
	assert.deepEqual((await f.doc()).arrived, {});
	assert.equal((await f.doc()).woken[fresh]?.length, 1);
	assert.equal((await f.doc()).woken[f.root]?.length, 1);
}, "background");

await fixture(async (store) => {
	const f = await placement(store);
	await store.commit(async (tx) => {
		await arriveIn(tx, f.current, { ...item("automatic", "wakeup"), person: true } as ReturnType<typeof item>);
		await arriveIn(tx, f.current, item("old-answer", "answer"));
	});
	const person = await f.answer(f.current);
	await f.given(f.current, person, "a question's trusted answer passes a crossed limit");
	await f.held(f.current, "limit", ["automatic", "old-answer"], "a mixed wake leaves unmarked items, even older answers, behind");
	const rule = await f.answer(f.current, true);
	await f.given(f.current, rule, "a rule's trusted answer passes a crossed limit");
	assert.equal((await f.doc()).woken[f.current]?.length, 2, "both person batches were placed only once");
	f.moveClock();
	f.waking.usageChanged!();
	const wake = await f.given(f.current, "automatic", "automatic items retry when the limit lifts");
	assert.deepEqual((wake.data as { items: { ref: string }[] }).items.map((i) => i.ref), ["automatic", "old-answer"]);
	assert.deepEqual(await f.queue(f.current), []);
	assert.equal((await f.doc()).woken[f.current]?.length, 1, "only one automatic batch was placed after the clock advanced");
}, "mixed");

await fixture(async (store) => {
	const f = await placement(store);
	f.moveClock();
	// Follow the report's existing end admission, then pause in between enqueue and placement.
	await store.commit(async (tx) => {
		(await tx.doc(Wakes)).watching.sub = { key: "sub", conversationId: f.current, kind: "subchat", ref: String(f.other), label: "sub-chat", startedAt: Date.now(), submissionId: 42, wake: "each" };
		(await tx.doc(Library)).conversations[f.other]!.parent = f.current;
		const report = { submissionId: 42, conversationId: f.other, title: "Report", agentId: lead };
		await stageReportRun(tx, projectId, report, team);
		assert.deepEqual((await settle(tx, 42, { by: "end", outcome: "answered" })).wake, [42]);
		(await tx.doc(Wakes)).arrived[f.current] = [reportArrival(report, { failed: false, text: "Sub-chat answer" }, Date.now())];
		await arriveIn(tx, f.current, item("team-message"));
	});
	await store.commit((tx) => teamIn(tx, f, { paused: { at: 2, by: "person" } }));
	const person = await f.answer(f.current);
	f.tick();
	await store.commit((tx) => arriveIn(tx, f.earlier, item("earlier-message")));
	await arrivedIn(f.earlier);
	await f.held(f.earlier, "paused", ["earlier-message"], "pause holds an earlier conversation's arrival too");
	await f.held(f.current, "paused", ["report:42", "team-message", person], "pause holds every item even with person provenance");
	await store.commit((tx) => teamIn(tx, f));
	const wake = await f.given(f.current, "report:42", "Resume gives the paused batch");
	assert.equal((wake.data as { items: unknown[] }).items.length, 4, "Resume places one wake from both origins, including the tracked report");
	await store.commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.removedAt = 3; });
	const later = await f.answer(f.current);
	await f.held(f.current, "standing", [later], "person provenance does not bypass lost standing");
	await store.commit(async (tx) => { delete (await tx.doc(Agents)).agents[lead]!.removedAt; });
	await f.given(f.current, later, "standing back releases the answer");
	await store.commit(async (tx) => {
		// A restored database can contain a retained lead while the preview is off.
		(await tx.doc(Teams)).preview!.on = false;
		await arriveIn(tx, f.current, item("preview-message"));
	});
	await arrivedIn(f.current);
	await f.held(f.current, "preview", ["preview-message"], "preview-off fences a retained lead");
	await store.preview();
	await f.given(f.current, "preview-message", "restoring the preview releases the held item");
}, "pause");

await fixture(async (store) => {
	const f = await placement(store);
	f.moveClock();
	await store.commit(async (tx) => {
		assert.equal(await sentBackIn(tx, f.earlier, { key: "sent", by: "Orchestrator", number: 12, reason: "Try again" }), true);
		(await tx.doc(Library)).conversations[f.earlier]!.archivedAt = 2;
		(await tx.doc(Teams)).projects[projectId]!.members[lead] = "missing";
	});
	const before = await f.doc();
	await arrivedIn(f.earlier);
	await eventually(async () => f.logs, (lines) => lines.some((line) => line.includes(STANDING_UNREADABLE)), "unreadable standing throws instead of falling through to legacy");
	assert.deepEqual(await f.doc(), before, "the throwing commit neither drops nor delivers anything");
	await store.commit((tx) => teamIn(tx, f));
	wakeUp(f.earlier);
	const given = await f.given(f.current, "sent", "Send back reaches the current conversation, not the earlier one");
	assert.match(JSON.stringify(given.model), /Orchestrator sent back pull request #12: Try again/);
	assert.equal(await f.entry(f.earlier, "sent"), undefined);
	assert.deepEqual(await f.queue(f.earlier), []);
}, "earlier");

await fixture(async (store) => {
	const f = await placement(store, false);
	f.busy(true);
	const person = await f.answer(f.root);
	const queued = await f.doc();
	const at = queued.seen[person];
	assert.equal(JSON.stringify(queued), JSON.stringify({ watching: {}, arrived: { [f.root]: [{ key: person, kind: "answer", ref: person.slice(7), label: "the question “Continue?”", ended: "was answered", text: "The person answered your question “Continue?”: Proceed.", at: queued.arrived[f.root]![0]!.at }] }, woken: {}, held: {}, seen: { [person]: at } }), "legacy wake document bytes");
	f.busy(false);
	wakeUp(f.root);
	const given = await f.given(f.root, person, "legacy answer wakes the orchestrator as before");
	assert.deepEqual(given.model?.[0]?.content, "[pi² woke you: this ended while you were not answering.]\n\nThe person answered your question “Continue?”: Proceed.");
}, "legacy");

console.log("Wake placement checks passed.");
