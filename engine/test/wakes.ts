// Waking an agent that is not answering (src/wakes.ts, issues #158 and #104): a real engine on a throwaway data folder,
// driven over its socket with the demo model. A sub-chat handed work with `delegate` and `wait: false`, and a command
// started with `bash`, `background: true` and `wake: true`, wake the agent when they end; several that end while it is
// answering come together when the answer ends; `sub_chats` with `wait` takes the next one instead. Then each bound: the
// turn limit, Ask first, the daily budget, the hourly cap, the person's Stop and "Don't wake", an archived or deleted
// conversation, and an engine that stops and starts again.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { ConversationBusy, defineTask, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Host } from "../src/extensions.ts";
import type { Engine } from "../src/features.ts";
import { wireProjectSpend } from "../src/projectlimits.ts";
import { Projects, projects } from "../src/projects.ts";
import { deviceSeesIn, putTeam, Teams, wireWatcher } from "../src/teams.ts";
import { Handoffs, recordTeamCallIn, runTeamList, type TeamCall } from "../src/teamtool.ts";
import { teamArrival } from "../src/teamwake.ts";
import { Library } from "../src/state.ts";
import { leadCountsForDevice, leadCountsIn, wakeCountsChangeAt, wakePlacementsIn, wokenThisHour } from "../src/wakeuprows.ts";
import { arrivedIn, arriveIn, WAKE_ENTRY, WAKE_HOUR_MS, WAKE_NOTE, Wakes, wakeMarker, wakeMarkerDetails, wakeNoteMarker, wakes, wakesEventOf } from "../src/wakes.ts";
import { EngineClient, exited, running, standInApp, stop, testKeychain } from "./patience.ts";
import { lead, otherLead, otherTeam, otherTeamFixture, projectId, projectIn, team, teamIn, top, withWakeStore } from "./wakefixtures.ts";

// Lead counts from committed wakes. This mode never starts an engine process.
await withWakeStore(async ({ commit, preview, restart }) => {
	const ids = await commit(projectIn);
	const { root, current, earlier, other } = ids;
	const chat = (id: number) => id as unknown as ConversationId;
	const midnight = new Date(2026, 11, 9).getTime(), at = midnight - 15 * 60_000;
	const counts = (now: number) => commit((tx) => leadCountsIn(tx, now));
	const note = { kind: "wakeup", ref: "u1" };
	assert.equal(await counts(at), undefined, "the preview is off");
	await commit(async (tx) => {
		await teamIn(tx, ids);
		await putTeam(tx, { ...otherTeamFixture(ids), removedAt: at });
		for (const id of [current, earlier, other]) await tx.appendEntry(chat(id), { kind: WAKE_ENTRY,
			data: { automatic: true, items: [note, note] }, model: [{ role: "user", content: "committed", timestamp: at }] });
		await tx.appendEntry(chat(current), { kind: WAKE_ENTRY, data: { items: [{ kind: "answer" }] } });
		const wakes = await tx.doc(Wakes);
		wakes.woken[current] = [at];
		wakes.arrived[current] = [{ key: "held", kind: "team", ref: "held", label: "held", ended: "arrived", text: "held", at,
			placementHold: { why: "limit", since: at, until: midnight } }];
		// The bounded scan must still find the batch past a page of newer, undated entries.
		for (let i = 0; i < 205; i++) await tx.appendEntry(chat(current), { kind: "test.note" });
	});
	await preview();
	const zero = { thisHour: 0, today: 0 };
	await commit(async (tx) => {
		const doc = await tx.doc(Wakes);
		const before = JSON.stringify(doc);
		const snapshot = wakesEventOf(doc, at, { [current]: zero });
		assert.deepEqual(snapshot.held, [{ conversationId: current, why: "limit", since: at, until: midnight }]);
		assert.deepEqual(snapshot.leadCounts, { [current]: zero });
		assert.ok(!JSON.stringify(snapshot).includes("placementHold"));
		assert.equal(Object.hasOwn(wakesEventOf(doc, at), "leadCounts"), false);
		assert.deepEqual(wakesEventOf(doc, at).held, [], "the old wire remains unchanged without the part");
		assert.equal(JSON.stringify(doc), before);
	});
	assert.deepEqual(await counts(at), { [root]: zero, [current]: { thisHour: 1, today: 1 } }, "batch once, held and unmarked excluded, only current live leads");
	await restart();
	assert.deepEqual(await counts(midnight), { [root]: zero, [current]: { thisHour: 1, today: 0 } });
	assert.deepEqual(await counts(at + WAKE_HOUR_MS), { [root]: zero, [current]: zero });
	await commit(async (tx) => {
		const entries = (await wakePlacementsIn(tx, current, at))!;
		assert.equal(wokenThisHour("u1", entries, at), 1, "one wake-up counts once even with two items in the batch");
		assert.equal(wokenThisHour("u1", entries, at + WAKE_HOUR_MS), 0);
		assert.equal(wakeCountsChangeAt([at], entries, at), midnight);
		assert.equal(wakeCountsChangeAt([at], entries, midnight), at + WAKE_HOUR_MS);
		assert.equal(wakeCountsChangeAt([at], entries, at + WAKE_HOUR_MS), undefined);
		assert.equal(wakeCountsChangeAt([at - 1], entries, midnight), at - 1 + WAKE_HOUR_MS, "the earlier cap stamp expires first");
		assert.equal(wakeCountsChangeAt([at + 1], entries, midnight), at + WAKE_HOUR_MS, "the earlier row placement expires first");
		const visible = new Set<string>();
		for (const [id, scope] of [[current, team], [other, otherTeam]] as const) {
			if (await deviceSeesIn(tx, { team: scope })) visible.add(String(id));
		}
		assert.deepEqual(leadCountsForDevice({ [current]: { thisHour: 1, today: 1 }, [other]: { thisHour: 9, today: 99 } }, visible),
			{ [current]: { thisHour: 1, today: 1 } }, "the one lookup drops the hidden key and its counts");
	});
	await commit(async (tx) => {
		const scan = tx.scanEntries.bind(tx);
		const failed = mock.method(tx, "scanEntries", (...[query, limit, cursor]: Parameters<typeof scan>) => {
			if (query.conversationId === chat(current) && cursor !== undefined) throw new Error("unreadable page");
			return scan(query, limit, cursor);
		});
		try { assert.deepEqual(await leadCountsIn(tx, at), { [root]: zero }, "an unreadable page omits the key rather than reporting a partial count"); }
		finally { failed.mock.restore(); }
	});
	await commit(async (tx) => {
		await tx.appendEntry(chat(current), { kind: WAKE_ENTRY, data: { automatic: true, items: [note] },
			model: [{ role: "user", content: "before the clock was moved back", timestamp: at + 1 }] });
		(await tx.doc(Wakes)).woken[current] = [at + 1];
	});
	assert.deepEqual((await counts(at))?.[current], { thisHour: 1, today: 1 }, "future entries don't count, but cap stamps still do");
	await commit(async (tx) => {
		const entries = (await wakePlacementsIn(tx, current, at))!;
		assert.equal(wokenThisHour("u1", entries, at), 1);
		assert.equal(wakeCountsChangeAt([], entries, at), at + 1);
	});
	for (const malformed of [null, ["not a number"]]) {
		await commit(async (tx) => { (await tx.doc(Wakes)).woken[current] = malformed as never; });
		assert.deepEqual(await counts(at), { [root]: zero }, "an invalid stored stamp list is not a readable zero");
	}
	const inherited = await commit(async (tx) => {
		const { id } = await tx.forkConversation(chat(current), (await tx.latestEntryId(chat(current)))!, { ownership: { kind: "ownerless" } });
		const { conversations } = await tx.doc(Library);
		conversations[String(id)] = { ...conversations[current]! };
		await teamIn(tx, { ...ids, current: Number(id), earlier: current });
		(await tx.doc(Wakes)).woken[String(id)] = [at];
		return Number(id);
	});
	assert.deepEqual(await counts(at), { [root]: zero, [inherited]: { thisHour: 1, today: 0 } }, "a new current conversation inherits the cap stamp, not the visible history");
	await commit(async (tx) => {
		const scan = tx.scanEntries.bind(tx);
		const read = mock.method(tx, "scanEntries", async (...args: Parameters<typeof scan>) => {
			const page = await scan(...args);
			assert.ok(args[0].minEntryId !== undefined, "exclude inherited entries in the query itself");
			assert.ok(page.items.every((entry) => entry.conversationId === chat(inherited)));
			assert.equal(page.next, undefined);
			return page;
		});
		try {
			assert.deepEqual(await wakePlacementsIn(tx, inherited, at), []);
			assert.equal(read.mock.callCount(), 1, "an inherited tail longer than a page is never read");
		} finally { read.mock.restore(); }
	});
	const pagesFor = async (length: number) => {
		const id = await commit(async (tx) => {
			const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
			for (let i = 0; i < length; i++) await tx.appendEntry(id, { kind: "test.old", model: [{ role: "user", content: "old", timestamp: at - WAKE_HOUR_MS - 86_400_000 }] });
			await tx.appendEntry(id, { kind: WAKE_ENTRY, data: { automatic: true }, model: [{ role: "user", content: "recent", timestamp: at }] });
			return Number(id);
		});
		return commit(async (tx) => {
			const read = mock.method(tx, "scanEntries");
			try {
				assert.deepEqual(await wakePlacementsIn(tx, id, at), [{ at, automatic: true, wakeups: [] }]);
				return read.mock.callCount();
			} finally { read.mock.restore(); }
		});
	};
	assert.deepEqual([await pagesFor(300), await pagesFor(850)], [1, 1], "more history behind the cut needs no more pages");

	const zone = process.env.TZ;
	try {
		process.env.TZ = "America/Los_Angeles";
		const day = new Date(2026, 2, 8).getTime(), nextDay = new Date(2026, 2, 9).getTime();
		assert.equal(nextDay - day, 23 * WAKE_HOUR_MS);
		await commit(async (tx) => { await tx.appendEntry(chat(inherited), { kind: WAKE_ENTRY, data: { automatic: true },
			model: [{ role: "user", content: "on a short day", timestamp: day }] }); });
		assert.equal((await counts(nextDay - 1))?.[inherited]?.today, 1);
		assert.equal((await counts(nextDay))?.[inherited]?.today, 0);
		assert.equal(wakeCountsChangeAt([], [{ at: day, automatic: true, wakeups: [] }], day), nextDay);
	} finally {
		if (zone === undefined) delete process.env.TZ;
		else process.env.TZ = zone;
	}
});
console.log("ok  lead counts from committed wakes");
await withWakeStore(async ({ commit, read }) => {
	const { current } = await commit(projectIn);
	const library = (await read().snapshot(Library, BACKGROUND_CONTEXT))!;
	const log: string[] = [];
	let failAfterEvent = false, reads = 0;
	const feature = wakes({ ready: Promise.resolve() } as Host, {
		harness: read, context: () => BACKGROUND_CONTEXT, broadcast() {},
		library: () => {
			if (failAfterEvent && ++reads > 1) throw new Error("private delivery failure");
			return library;
		},
		log: (line: string) => log.push(line),
	} as unknown as Engine);
	await feature.start!();
	await commit(async (tx) => {
		(await tx.doc(Wakes)).arrived[current] = [{ at: 1, key: "kept", kind: "answer", ref: "kept", label: "answer", ended: "answered", text: "kept" }];
	});
	failAfterEvent = true;
	await arrivedIn(current);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(log, ["Could not deliver a wake."], "detached delivery owns its rejection and does not log the error payload");
	assert.equal((await read().snapshot(Wakes, BACKGROUND_CONTEXT))?.arrived[current]?.[0]?.key, "kept");
});

await withWakeStore(async ({ commit, read }) => {
	const ids = await commit(projectIn);
	const id = ids.current as unknown as ConversationId;
	const library = (await read().snapshot(Library, BACKGROUND_CONTEXT))!;
	let placed = false, finish!: () => void;
	const given = new Promise<void>((resolve) => { finish = resolve; });
	const checked: number[] = [];
	const handle = {
		id,
		async submit(tx: Tx, draft: { entry: { kind: string; data: Record<string, never> } }) {
			await tx.appendEntry(id, draft.entry);
			placed = true;
		},
	};
	const lookup = mock.method(read(), "conversation", async () => handle);
	const feature = wakes({ ready: Promise.resolve() } as Host, {
		harness: read, context: () => BACKGROUND_CONTEXT, library: () => library, busy: () => false,
		overBudget: () => undefined, log() {},
		hasSubmitGates: (target: number) => { checked.push(target); return target === ids.other; },
		broadcast: () => { if (placed) finish(); },
	} as unknown as Engine);
	try {
		await feature.start!();
		await commit(async (tx) => {
			// A retained hold drives the common placement path, on a project that never had a team.
			(await tx.doc(Wakes)).arrived[id] = [{ at: 1, key: "old", kind: "answer", ref: "old", label: "answer", ended: "answered", text: "words",
				placementHold: { why: "limit", since: 1, until: null } }];
		});
		await arrivedIn(ids.current);
		await given;
		assert.deepEqual(checked, [ids.current], "placement asks whether the unrelated gate applies to this target");
		const { items } = await commit((tx) => tx.scanEntries({ conversationId: id }, 10));
		assert.deepEqual(items.find((item) => item.kind === WAKE_ENTRY)?.data,
			{ items: [{ kind: "answer", ref: "old", label: "answer", ended: "answered" }] }, "flat placement retains the exact entry without an automatic mark");
	} finally { lookup.mock.restore(); }
});

// Run placement against real SQLite, with a handle that can refuse after staging the input and entry.
const teamChat = (id: number) => id as unknown as ConversationId;
const teamTask = defineTask({ name: "test.team-wake", version: 1, initial: () => ({ phase: "held" as const }),
	phases: { held: async () => assert.fail("receipt fixture is not scheduled") }, abort: async () => assert.fail("receipt fixture is not aborted") });
const failures: unknown[] = [];
async function teamCase(name: string, run: (f: Awaited<ReturnType<typeof teamPlacement>>) => Promise<void>) {
	try {
		await withWakeStore(async (store) => {
			try { await run(await teamPlacement(store)); } finally { mock.restoreAll(); }
		});
		console.log(`ok  ${name}`);
	} catch (error) { failures.push(new Error(name, { cause: error })); }
}
wireWatcher((id) => id === otherTeam);

async function teamPlacement({ commit, read, preview, restart }: Parameters<Parameters<typeof withWakeStore>[0]>[0]) {
	const ids = await commit(projectIn), { root, current, other } = ids, context = BACKGROUND_CONTEXT;
	await commit(async (tx) => { await teamIn(tx, ids); await putTeam(tx, otherTeamFixture(ids)); });
	await preview();
	const library = (await read().snapshot(Library, context))!;
	const task = await commit((tx) => tx.createTask(teamTask, null, { ownership: { kind: "conversation" }, conversationId: teamChat(root) }));
	const queue = async (call: TeamCall, at: number, to: number, also?: number) => commit(async (tx) => {
		const receipt = await recordTeamCallIn(tx, task, call, () => "Kept", at);
		const arrival = teamArrival((await tx.doc(Handoffs)).messages[receipt.message]!);
		await arriveIn(tx, to, arrival);
		if (also !== undefined) {
			const { arrived } = await tx.doc(Wakes);
			arrived[also] = [...(arrived[also] ?? []), { ...arrival, at }];
		}
		return receipt;
	});
	const info = (text: string): Extract<TeamCall, { kind: "message" }> => ({ kind: "message", inform: true, projectId, from: { team: projectId, agentId: top, conversationId: root, callId: text }, to: team, text });
	const report = (text: string): Extract<TeamCall, { kind: "report" }> => ({ kind: "report", projectId, from: { team, agentId: lead, conversationId: current, callId: text }, to: projectId, text });
	const list = (conversationId: number) => runTeamList({ api: read(), context, task, callId: "list", conversationId }, {}, {
		leadState: async () => "idle", needsPerson: async () => 0, listName: async () => "Own", watcherCounts: async () => ({ proposals: 0, questions: 0 }),
	});
	const state = async () => ({ wakes: (await read().snapshot(Wakes, context))!, rows: (await read().snapshot(Handoffs, context))! });
	const entries = (id: number) => commit(async (tx) => (await tx.scanEntries({ conversationId: teamChat(id) }, 20)).items.filter((row) => row.kind === WAKE_ENTRY || row.kind === WAKE_NOTE));
	let lookup: (() => Promise<unknown>) | undefined, refuse = false;
	let finished: ((error?: unknown) => void) | undefined;
	const setup = async () => {
		const h = read(), original = h.commit.bind(h);
		mock.method(h, "commit", async (fn: Parameters<typeof h.commit>[0], ctx: typeof context) => {
			try {
				const result = await original(fn, ctx);
				if (typeof result === "object" && result !== null && "to" in result) finished?.();
				return result;
			} catch (error) { finished?.(error); throw error; }
		});
		mock.method(h, "conversation", async (id: ConversationId) => {
			const hook = lookup; lookup = undefined;
			await hook?.();
			return { id, async submit(tx: Tx, draft: { content: string; entry: { kind: string; data: Record<string, never> } }) {
				await tx.appendEntry(id, { ...draft.entry, model: [{ role: "user", content: draft.content, timestamp: Date.now() }] });
				if (refuse) throw new ConversationBusy(id);
			} };
		});
		const host = { ready: Promise.resolve(), conversations: () => library.conversations } as Host;
		const engine = { harness: read, context: () => context, library: () => library, busy: () => false, overBudget: () => undefined,
			log() {}, broadcast() {}, hasSubmitGates: () => true } as unknown as Engine;
		await projects(host, engine).start!();
		await wakes(host, engine).start!();
	};
	const attempt = async (action: () => Promise<unknown>) => {
		const done = new Promise<unknown>((resolve) => { finished = resolve; });
		await action();
		const result = await done;
		finished = undefined;
		// Let the delivery finish publishing its committed queue before the next attempt.
		await new Promise<void>((resolve) => setImmediate(resolve));
		return result;
	};
	await setup();
	return { ...ids, commit, queue, info, report, list, state, entries,
		enablePreview: () => attempt(() => commit(async (tx) => { (await tx.doc(Teams)).preview!.on = true; })),
		tryWake: (id: number) => attempt(() => arrivedIn(id)), onLookup: (fn: typeof lookup) => { lookup = fn; },
		refuse: (value: boolean) => { refuse = value; }, boot: async () => { mock.restoreAll(); await restart(); return attempt(setup); },
		watcherReport: (text: string): TeamCall => ({ kind: "report", projectId, from: { team: otherTeam, agentId: otherLead, conversationId: other, callId: text }, to: "person", text }),
	};
}

await teamCase("wake links only to given team items", async (f) => {
	const { root, current, earlier } = f;
	const opener = await f.queue({ ...f.info("Opening"), inform: false, title: "Saved carts" }, 1, current);
	let info!: Awaited<ReturnType<typeof f.queue>>;
	const read = await f.queue(f.info("Read during lookup"), 3, current, earlier);
	await f.commit(async (tx) => {
		await arriveIn(tx, earlier, { key: "answer:1", kind: "answer", ref: "1", label: "answer", ended: "answered", text: "Person's answer" }, { person: true });
		(await tx.doc(Wakes)).arrived[earlier]!.push({ key: "team:m99", kind: "team", ref: "m99", label: "team item", ended: "arrived", at: 1, text: "Missing item body" });
	});
	// Real list commit between destination lookup and the recheck. Leave one replayed envelope to prove the receipt also excludes it.
	f.onLookup(async () => {
		assert.match((await f.list(current)).text, /Read during lookup/);
		info = await f.queue(f.info("Inform body"), 2, earlier);
		await f.commit(async (tx) => {
			const { arrived } = await tx.doc(Wakes), { messages } = await tx.doc(Handoffs);
			arrived[earlier]!.push({ ...teamArrival(messages[read.message]!), at: 7 });
		});
	});
	assert.equal(await f.tryWake(earlier), undefined);
	assert.deepEqual(await f.entries(earlier), []);
	const [wake] = await f.entries(current);
	assert.deepEqual(wake?.data, { automatic: true, items: [
		{ kind: "team", ref: info.message, label: "team item", ended: "arrived", team: { message: info.message, kind: "message", from: projectId, handoff: null, text: "Inform body" } },
		{ kind: "answer", ref: "1", label: "answer", ended: "answered" },
	] });
	assert.match(JSON.stringify(wake?.model), /Orchestrator tells you:.*Inform body.*Person's answer/);
	assert.doesNotMatch(JSON.stringify(wake), /Read during lookup|Missing item body|Opening/);
	const linked = await f.queue({ ...f.report("Linked body"), handoff: opener.handoff!, outcome: "done" }, 5, root);
	const unasked = await f.queue(f.report("Unasked body"), 4, root);
	const watcher = await f.queue(f.watcherReport("Person-only watcher body"), 3, root);
	const wrong = await f.queue({ ...f.watcherReport("Watcher to lead body"), to: projectId }, 3, root);
	const foreign = await f.queue(f.report("Foreign body"), 3, root);
	await f.commit(async (tx) => { (await tx.doc(Handoffs)).messages[foreign.message]!.projectId = "p-foreign"; });
	assert.equal(await f.tryWake(root), undefined);
	const [report] = await f.entries(root);
	assert.deepEqual((report?.data as { items: { team: unknown }[] }).items.map(({ team }) => team), [
		{ message: unasked.message, kind: "report", from: team, handoff: null, text: "Unasked body" },
		{ message: linked.message, kind: "report", from: team, handoff: opener.handoff, outcome: "done" },
	]);
	assert.match(JSON.stringify(report?.model), /reported:.*Unasked body.*reported done on.*Saved carts.*Linked body/);
	assert.doesNotMatch(JSON.stringify(report), /watcher body|Watcher to lead body|Foreign body/);
	const { wakes: doc, rows } = await f.state();
	assert.deepEqual(doc.arrived, {});
	assert.equal(doc.woken[current]?.length, 1);
	assert.equal(rows.messages[read.message]?.given?.by, "read");
	assert.equal(rows.messages[watcher.message]?.given, null);
	assert.equal(rows.messages[wrong.message]?.given, null);
	assert.equal(rows.messages[foreign.message]?.given, null, "a foreign row is neither given nor deleted");
});

await teamCase("busy submit rolls back giving, and restart gives once", async (f) => {
	const { current } = f;
	const { message } = await f.queue(f.info("After restart"), 1, current);
	const before = await f.state();
	f.refuse(true);
	assert.ok(await f.tryWake(current) instanceof ConversationBusy);
	assert.deepEqual(await f.state(), before);
	assert.deepEqual(await f.entries(current), []);
	f.refuse(false);
	assert.equal(await f.boot(), undefined);
	const { rows, wakes: doc } = await f.state();
	assert.equal(rows.messages[message]?.given?.by, "wake");
	assert.equal(rows.messages[message]?.given?.conversationId, current);
	assert.deepEqual(doc.arrived, {});
	assert.equal(doc.woken[current]?.length, 1);
	assert.equal((await f.entries(current)).length, 1);
});

await teamCase("only the admitted subset is given when a wake splits at a project limit", async (f) => {
	const { current } = f;
	let spend = 10;
	wireProjectSpend(async () => spend);
	try {
		const { message } = await f.queue(f.info("Held team body"), 1, current);
		await f.commit(async (tx) => {
			(await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = 5;
			await arriveIn(tx, current, { key: "answer:split", kind: "answer", ref: "split", label: "answer", ended: "answered", text: "Person bypass" }, { person: true });
		});
		assert.equal(await f.tryWake(current), undefined);
		const held = await f.state();
		assert.equal(held.rows.messages[message]?.given, null);
		assert.deepEqual(held.wakes.arrived[current]?.map(({ ref, placementHold }) => [ref, placementHold?.why]), [[message, "limit"]]);
		const [wake] = await f.entries(current);
		assert.deepEqual(wake?.data, { items: [{ kind: "answer", ref: "split", label: "answer", ended: "answered" }] });
		assert.doesNotMatch(JSON.stringify(wake), /Held team body/);
		spend = 0;
		assert.equal(await f.tryWake(current), undefined);
		const after = await f.state();
		assert.equal(after.rows.messages[message]?.given?.by, "wake");
		assert.deepEqual(after.wakes.arrived, {});
		assert.equal(after.wakes.woken[current]?.length, 2);
	} finally { wireProjectSpend(async () => 0); }
});

await teamCase("preview off retains; stale adjacency drops once at its earlier origin", async (f) => {
	const { current, earlier } = f;
	const { message } = await f.queue(f.info("Stale private body"), 1, earlier, current);
	await f.commit(async (tx) => {
		await teamIn(tx, f, { above: otherTeam, paused: { at: 1, by: "person" } });
		(await tx.doc(Teams)).preview!.on = false;
	});
	assert.equal(await f.tryWake(earlier), undefined);
	assert.equal((await f.state()).rows.messages[message]?.given, null);
	assert.equal((await f.state()).wakes.arrived[earlier]?.[0]?.ref, message);
	assert.deepEqual(await f.entries(earlier), []);
	assert.equal(await f.enablePreview(), undefined);
	const { rows, wakes: doc } = await f.state();
	assert.equal(rows.messages[message], undefined);
	assert.deepEqual(doc.arrived, {});
	assert.deepEqual(doc.woken, {});
	const notes = await f.entries(earlier);
	assert.deepEqual(notes.map((note) => [note.kind, wakeNoteMarker(note.data)]), [[WAKE_NOTE, "A team item was not given because the leads are no longer directly above and under each other."]]);
	assert.doesNotMatch(JSON.stringify(notes), /Stale private body/);
	assert.deepEqual(await f.entries(current), []);
});
if (failures.length !== 0) throw new AggregateError(failures, "Team wake placement");

if (process.argv[2] === "lead-counts") process.exit(0);

const home = mkdtempSync(join(tmpdir(), "pi2-wake-"));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi2-wake-work-")));
const main = join(import.meta.dirname, "..", "src", "main.ts");
process.env.PI2_DEMO_TOKENS_PER_SECOND ??= "1000";
process.env.PI2_LOGIN_SHELL ??= "off";
// This client answers approvals as the app does (#504).
process.env.PI2_APP_BUNDLE = standInApp();
/** The hourly cap, made small enough to reach. */
const CAP = 3;
const env = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: testKeychain(`dev.pi2.credentials.test-wakes-${process.pid}`), PI2_WAKES_PER_HOUR: String(CAP), PI2_DEMO_COST: "5" };
const engineLog = join(home, "engine.log");

function step(name: string): void {
	console.log(`ok  ${name}`);
}

// ---- Words, without the engine

assert.equal(wakeMarker({ items: [{ kind: "subchat", ref: "12", label: "sub-chat 12 “Fix login”", ended: "answered" }] }), "pi² woke the agent: sub-chat 12 “Fix login” answered");
assert.equal(wakeMarker(null), "pi² woke the agent");
assert.deepEqual(wakeMarkerDetails({ items: [{ kind: "background", ref: "bg-3", label: "background command bg-3", ended: "finished" }] }), { background: { id: "bg-3" } });
assert.equal(wakeMarkerDetails({ items: [{ kind: "subchat", ref: "12", label: "x", ended: "answered" }] }), undefined);
assert.match(wakeNoteMarker({ held: "stopped" }), /^You stopped the agent/);
assert.match(wakeNoteMarker({ held: "cap", perHour: 30, until: Date.now() }), /30 times in the last hour/);
assert.match(wakeNoteMarker({ dropped: "archived", items: [{ label: "sub-chat 4", ended: null }] }), /archived, so pi² will not wake the agent for sub-chat 4/);
step("the transcript's lines read as expected");

// ---- The engine

type Event = Record<string, any>;
class Client extends EngineClient {
	static async attach(engine: ChildProcess): Promise<Client> {
		const client = await Client.connect(engine, home);
		await client.until("first events", () => client.events.providers && client.events.wakes);
		return client;
	}
	items(id: number, kind: string): Event[] {
		return this.conversations.get(id)?.items.filter((item: Event) => item.kind === kind) ?? [];
	}
	markers(id: number): string[] {
		return this.items(id, "marker").map((item) => item.text as string);
	}
	wakes(id: number): string[] {
		return this.markers(id).filter((text) => text.startsWith("pi² woke the agent"));
	}
	/** What the engine says a conversation will be woken for. */
	watched(id: number): Event[] {
		return (this.events.wakes?.items ?? []).filter((item: Event) => item.conversationId === id);
	}
	idle(id: number): boolean {
		const conv = this.conversations.get(id);
		return conv !== undefined && !conv.state.busy;
	}
	/** Sends a message the demo model answers with a tool call, and returns that call's result once the answer is in. */
	async tool(id: number, text: string): Promise<Event> {
		const count = this.items(id, "tool").length + 1;
		await this.call("submit", { id, text });
		return await this.until(`result of ${text}`, () => {
			const conv = this.conversations.get(id);
			const results = this.items(id, "tool");
			if (conv === undefined || conv.state.busy || results.length < count) return undefined;
			const after = conv.items.slice(conv.items.indexOf(results[count - 1]) + 1);
			return after.some((item: Event) => item.kind === "assistant") ? results[count - 1] : undefined;
		});
	}
	/** Waits for the agent to have been woken `count` times in all, and for that answer to be over. */
	async woken(id: number, count: number): Promise<string> {
		await this.until(`wake ${count} of conversation ${id}`, () => this.wakes(id).length >= count && this.idle(id));
		assert.equal(this.wakes(id).length, count, `woken exactly ${count} times: ${JSON.stringify(this.wakes(id))}`);
		return this.wakes(id)[count - 1]!;
	}
}

/** Every command here waits for a file of its own, or for the one that lets them all go when the test ends. */
const all = join(scratch, "all-gates");
let gates = 0;
const gate = (): { path: string; open: () => void; wait: string } => {
	const path = join(scratch, `gate-${++gates}`);
	return { path, open: () => writeFileSync(path, ""), wait: `until [ -e '${path}' ] || [ -e '${all}' ]; do sleep 0.05; done` };
};
const work = join(scratch, "work");
mkdirSync(work);

const boot = () => {
	const log = openSync(engineLog, "a");
	try {
		return spawn(process.execPath, [main], { env, stdio: ["ignore", "ignore", log] });
	} finally {
		closeSync(log);
	}
};
let passed = false;
let engine: ChildProcess = boot();
try {
	let client = await Client.attach(engine);
	const save = async (agent: Record<string, unknown>): Promise<string> => (await client.call("agents.save", { agent })).id;
	const open = async (agentId: string): Promise<number> => {
		const { id } = await client.call("conversation.create", { agentId });
		await client.call("conversation.open", { id });
		await client.until("conversation open", () => client.conversations.get(id)?.state !== undefined);
		return id;
	};
	const worker = await save({ name: "Worker", description: "Does the work", access: "full", cwd: work });
	const lead = await save({ name: "Lead", description: "Hands out work", access: "full", cwd: work, delegates: [worker], codeMode: true });
	/** Hands `task` to a new sub-chat without waiting; returns the sub-chat's number. */
	const handOff = async (id: number, task: string, title: string): Promise<number> => {
		const result = await client.tool(id, `/tool delegate ${JSON.stringify({ agent: "Worker", task, title, wait: false })}`);
		assert.equal(result.isError, false, result.text);
		assert.match(result.text, /is working on it\. Its answer will come to you as a message/);
		return result.details.conversationId as number;
	};
	/** A sub-chat task: a command that waits for `g`, then says `word`. */
	const task = (g: { wait: string }, word: string) => `/timeout 600 ${g.wait}; echo ${word}`;
	/** Starts a command in the background that wakes the agent when it ends; returns its id. */
	const startWaking = async (id: number, command: string): Promise<string> => {
		const result = await client.tool(id, `/tool bash ${JSON.stringify({ command, background: true, wake: true })}`);
		assert.equal(result.isError, false, result.text);
		return result.details.background.id as string;
	};

	// ---- delegate with wait: false
	{
		const a = await open(lead);
		const g = gate();
		const sub = await handOff(a, task(g, "first-done"), "One");
		assert.ok(client.idle(a), "the call returned while the sub-chat works, and the agent's answer is over");
		await client.until("the engine says the agent will be woken for it", () => client.watched(a).some((item) => item.kind === "subchat" && item.ref === String(sub) && item.state === "running"));
		assert.equal(client.events.library.conversations.find((x: Event) => x.id === sub)?.parent, a, "the sub-chat is listed under its conversation");
		g.open();
		const line = await client.woken(a, 1);
		assert.equal(line, `pi² woke the agent: sub-chat ${sub} “One” answered`);
		const answer = client.items(a, "assistant").at(-1)!.text as string;
		assert.match(answer, /\[pi² woke you: this ended while you were not answering\.\]/, "the woken answer answers the sub-chat's result");
		assert.match(answer, /first-done/, "with the sub-chat's answer in it");
		assert.match(answer, /Used: 2 requests\b[^\n]*largest prompt \S+\./, "and the usage of the sub-chat alone");
		assert.ok(answer.includes(client.items(a, "marker").find((item) => item.text === line)!.details.wake.text), "a sub-chat wake opens to the message the demo model answered");
		assert.match(answer, new RegExp(`chat: ${sub}`), "and how to carry it on");
		assert.deepEqual(client.watched(a), [], "nothing left to wake it for");
		step("delegate with wait: false returns at once; the sub-chat's answer wakes the agent, with what delegate would have answered");

		// Two that end while the agent is answering come together, oldest first, when the answer ends.
		const g2 = gate();
		const g3 = gate();
		const busy = gate();
		const two = await handOff(a, task(g2, "second-done"), "Two");
		const three = await handOff(a, task(g3, "third-done"), "Three");
		await client.call("submit", { id: a, text: `/timeout 600 ${busy.wait}` });
		await client.until("the agent answering", () => client.conversations.get(a)!.state.busy);
		g2.open();
		await client.until("the second arrived", () => client.watched(a).some((item) => item.ref === String(two) && item.state === "arrived"));
		g3.open();
		await client.until("the third arrived", () => client.watched(a).some((item) => item.ref === String(three) && item.state === "arrived"));
		assert.equal(client.wakes(a).length, 1, "not woken while answering");
		busy.open();
		const both = await client.woken(a, 2);
		assert.equal(both, `pi² woke the agent: sub-chat ${two} “Two” answered; sub-chat ${three} “Three” answered`);
		const together = client.items(a, "assistant").at(-1)!.text as string;
		assert.match(together, /these 2 ended while you were not answering, oldest first/);
		assert.ok(together.indexOf("second-done") < together.indexOf("third-done"), "oldest first");
		const given = client.items(a, "marker").find((item) => item.text === both)!.details.wake.text as string;
		assert.match(given, /these 2 ended/);
		assert.ok(given.indexOf("second-done") < given.indexOf("third-done"));
		assert.match(given, /\n\n---\n\n/, "the opened row retains the batched message");
		step("what ends while the agent answers comes when the answer ends, together and oldest first");

		// sub_chats wait takes the next one to finish, whichever it is, without a wake.
		const g4 = gate();
		const g5 = gate();
		const four = await handOff(a, task(g4, "fourth-done"), "Four");
		const five = await handOff(a, task(g5, "fifth-done"), "Five");
		const listed = await client.tool(a, `/tool sub_chats ${JSON.stringify({ action: "list" })}`);
		assert.match(listed.text, new RegExp(`- ${four}: Worker, “Four”\\. Working, and its answer will come to you as a message`));
		const waiting = client.tool(a, `/tool sub_chats ${JSON.stringify({ action: "wait" })}`);
		await client.until("the agent waiting", () => client.conversations.get(a)!.state.busy);
		g5.open();
		const next = await waiting;
		assert.match(next.text, new RegExp(`^Sub-chat ${five} “Five” answered:`), next.text);
		assert.match(next.text, /fifth-done/);
		assert.match(next.text, /\n\nUsed: 2 requests\b[^\n]*largest prompt \S+\./);
		assert.doesNotMatch(next.text, /fourth-done/);
		const later = client.tool(a, `/tool sub_chats ${JSON.stringify({ action: "wait", chats: [four] })}`);
		g4.open();
		assert.match((await later).text, /fourth-done/);
		assert.match((await client.tool(a, `/tool sub_chats ${JSON.stringify({ action: "wait" })}`)).text, /nothing to wait for/);
		assert.equal(client.wakes(a).length, 2, "what wait took did not wake the agent as well");
		step("sub_chats with wait gets the next sub-chat to finish, whichever it is, and the agent is not woken for it");
	}

	// ---- An ended run whose sub-chat the agent has already continued (#425)
	for (const batched of [false, true]) {
		const a = await open(lead);
		const sub = await handOff(a, task(gate(), "stopped-first"), "Continued");
		const other = batched ? await handOff(a, task(gate(), "stopped-second"), "Not continued") : undefined;
		const arrived = (id: number) => client.watched(a).filter((item) => item.ref === String(id) && item.state === "arrived");
		// Keep the failed results until the answer to the person's next message (the one that continues the sub-chat).
		await client.call("abort", { id: a });
		await client.until("waking held after Stop", () => client.events.wakes.held.some((item: Event) => item.conversationId === a && item.why === "stopped"));
		for (const id of other === undefined ? [sub] : [sub, other]) {
			await client.call("conversation.open", { id });
			await client.until(`sub-chat ${id} working`, () => client.conversations.get(id)?.state.busy);
			await client.call("abort", { id });
			await client.until(`sub-chat ${id} failure arrived`, () => arrived(id).length === 1);
		}
		assert.equal(client.wakes(a).length, 0);
		const resumed = gate();
		const continuation = JSON.stringify({ agent: "Worker", chat: sub, task: task(resumed, "continued-answer"), wait: false });
		if (batched) {
			const hold = gate();
			await client.call("submit", { id: a, text: `/code text(await tools.delegate(${continuation})); await tools.bash(${JSON.stringify({ command: hold.wait })});` });
			await client.until("the continued run is watched", () => client.watched(a).some((item) => item.ref === String(sub) && item.state === "running"));
			resumed.open();
			await client.until("the continued run's answer arrived too", () => arrived(sub).length === 2 && client.idle(sub));
			hold.open();
		} else {
			await client.call("submit", { id: a, text: `/tool delegate ${continuation}` });
		}
		const line = await client.woken(a, 1);
		const failure = `sub-chat ${sub} “Continued” stopped without answering`;
		assert.equal(line, batched ? `pi² woke the agent: ${failure}; sub-chat ${other} “Not continued” stopped without answering; sub-chat ${sub} “Continued” answered` : `pi² woke the agent: ${failure}`);
		const given = client.items(a, "marker").find((item) => item.text === line)!.details.wake.text as string;
		const results = given.split("\n\n---\n\n");
		assert.equal(results.length, batched ? 3 : 1);
		assert.match(results[0]!, /stopped without an answer:[\s\S]*its run was stopped/);
		const status = batched ? "It has been continued since and is now idle." : "It has been continued since and is working.";
		assert.ok(results[0]!.includes(status), given);
		assert.doesNotMatch(results[0]!, /call delegate again/);
		assert.ok(client.items(a, "assistant").at(-1)!.text.includes(status), "the model saw the same wake text");
		if (batched) {
			assert.ok(results[1]!.includes(`call delegate again with chat: ${other}.`), "a failure not yet continued still tells the agent how");
			assert.match(results[2]!, /continued-answer/);
			assert.ok(results[2]!.includes(`To continue it, call delegate again with chat: ${sub}.`), "an answered run is unchanged");
		} else {
			resumed.open();
			assert.equal(await client.woken(a, 2), `pi² woke the agent: sub-chat ${sub} “Continued” answered`);
		}
		step(`an old failure still wakes the agent, but says the sub-chat was continued and is ${batched ? "idle (batched)" : "working"}`);
	}

	// ---- sub_chats with stop (#789): the person's Stop on a sub-chat, by the agent that handed it the work
	{
		const a = await open(lead);
		const stop = (chats: number[]) => client.tool(a, `/tool sub_chats ${JSON.stringify({ action: "stop", chats })}`);
		const g = gate();
		const sub = await handOff(a, task(g, "never-said"), "Overtaken");
		await client.call("conversation.open", { id: sub });
		await client.until("the sub-chat working", () => client.conversations.get(sub)?.state.busy === true);
		// Not the caller itself, nor a sub-chat another conversation opened.
		const other = await open(lead);
		const theirs = gate();
		const stranger = await handOff(other, task(theirs, "theirs"), "Not yours");
		theirs.open();
		await client.woken(other, 1);
		const refused = await stop([a, stranger]);
		assert.equal(refused.isError, true);
		assert.equal(refused.text, `- ${a}: that is this conversation, not one of its sub-chats, so nothing was stopped.\n- ${stranger}: there is no sub-chat ${stranger} in this conversation, so nothing was stopped.`);
		assert.ok(client.conversations.get(sub)!.state.busy, "the sub-chat still works");

		const stopped = await stop([sub]);
		assert.equal(stopped.isError, false, stopped.text);
		assert.equal(stopped.text, `- ${sub}: stopped (“Overtaken”). If its answer was to come to you, its report comes instead, saying its run was stopped. To continue it, call delegate again with chat: ${sub}.`);
		assert.deepEqual(stopped.details, { action: "stop", stopped: [sub], idle: [], refused: [] });
		// As the person's Stop leaves it, with a line naming who stopped it; and a line in the caller.
		await client.until("the sub-chat stopped", () => client.idle(sub) && client.conversations.get(sub)!.state.failure?.reason === "aborted");
		await client.until("who stopped it, in the sub-chat", () => client.markers(sub).some((text) => new RegExp(`^Lead stopped this run from conversation “.+” \\(${a}\\)$`).test(text)));
		assert.ok(client.markers(a).includes(`The agent stopped the run of sub-chat “Overtaken” (${sub})`), JSON.stringify(client.markers(a)));
		// Its report comes as for a run the person stopped, once.
		const line = await client.woken(a, 1);
		assert.equal(line, `pi² woke the agent: sub-chat ${sub} “Overtaken” stopped without answering`);
		const given = client.items(a, "marker").find((item) => item.text === line)!.details.wake.text as string;
		assert.match(given, /its run was stopped/);
		assert.ok(given.includes(`call delegate again with chat: ${sub}.`), given);
		assert.doesNotMatch(given, /never-said/);

		// Idle now: nothing to stop.
		const idle = await stop([sub]);
		assert.equal(idle.isError, false, idle.text);
		assert.equal(idle.text, `- ${sub}: was not working, so there was nothing to stop.`);
		assert.deepEqual(idle.details, { action: "stop", stopped: [], idle: [sub], refused: [] });

		// One waiting on the person's question is not stopped: Stop would take the question away.
		await client.call("submit", { id: sub, text: "/ask Which colour?" });
		const question = await client.until("the sub-chat asking", () => (client.events.inbox?.items ?? []).find((item: Event) => item.conversationId === sub && item.kind === "question"));
		const waiting = await stop([sub]);
		assert.equal(waiting.isError, true);
		assert.equal(waiting.text, `- ${sub}: not stopped, because it is waiting on the person (a question), which stopping could take away unanswered. Stop it once they have answered.`);
		assert.ok((client.events.inbox?.items ?? []).some((item: Event) => item.id === question.id), "the question still waits");
		await client.call("inbox.answer", { id: question.id, text: "blue" });
		await client.until("the sub-chat idle after the answer", () => client.idle(sub) && !(client.events.inbox?.items ?? []).some((item: Event) => item.conversationId === sub));

		// Continued with delegate, it works and answers as before.
		const resumed = gate();
		const continued = await client.tool(a, `/tool delegate ${JSON.stringify({ agent: "Worker", chat: sub, task: task(resumed, "after-the-stop"), wait: false })}`);
		assert.equal(continued.isError, false, continued.text);
		resumed.open();
		assert.equal(await client.woken(a, 2), `pi² woke the agent: sub-chat ${sub} “Overtaken” answered`);
		assert.match(client.items(a, "assistant").at(-1)!.text as string, /after-the-stop/);
		step("sub_chats with stop: a working sub-chat is stopped as by the person's Stop, says who stopped it, and its report comes once; an idle one was not working; the caller, another's sub-chat and one waiting on the person are refused; continuing it works");
	}

	// ---- A command in the background with wake: true
	{
		const b = await open(lead);
		const g = gate();
		const bg = await startWaking(b, `${g.wait}; echo '/bash echo woken-by-${"bg"}'`);
		assert.ok(client.watched(b).some((item) => item.kind === "background" && item.ref === bg));
		g.open();
		const line = await client.woken(b, 1);
		assert.match(line, new RegExp(`^pi² woke the agent: background command ${bg} \\(\`until .*\`\\) finished$`));
		const wake = client.items(b, "marker").find((item) => item.text === line)!;
		assert.deepEqual(wake.details.background, { id: bg }, "Output still opens the command's output");
		assert.match(wake.details.wake.text, /^\[pi² woke you: this ended while you were not answering\.\]/);
		assert.match(wake.details.wake.text, /woken-by-bg/, "the row has exactly what the wake gave the agent");
		const results = client.items(b, "tool");
		assert.equal(results.at(-1)!.name, "bash");
		assert.match(results.at(-1)!.text, /woken-by-bg/, "the woken agent acted on what the command printed");
		// One the agent stops, or whose end the call that started it reported, does not wake it.
		const stopped = await startWaking(b, "sleep 600");
		await client.tool(b, `/tool background ${JSON.stringify({ action: "stop", id: stopped })}`);
		const quick = await client.tool(b, `/tool bash ${JSON.stringify({ command: "true", background: true, wake: true })}`);
		await client.until("nothing watched", () => client.watched(b).length === 0);
		assert.equal(client.wakes(b).length, 1, `neither the one it stopped nor ${quick.details.background.id} woke it`);
		// A sub-chat is not woken: its answers go to the agent that handed it the work.
		const sub = await client.tool(b, `/tool delegate ${JSON.stringify({ agent: "Worker", task: `/tool bash ${JSON.stringify({ command: "true", background: true, wake: true })}` })}`);
		assert.match(sub.text, /The tool reported an error/);
		step("a background command started with wake: true wakes the agent when it ends, with how and the end of its output; not when it was stopped by the agent or seen to end, nor in a sub-chat");
	}

	// ---- Watching an already running command (#317), including one moved at its time limit
	{
		const b = await open(lead);
		const g = gate();
		const moved = await client.tool(b, `/timeout 1 ${g.wait}; echo watched-later`);
		assert.equal(moved.isError, false, moved.text);
		const bg = moved.details.background.id as string;
		assert.deepEqual(client.watched(b), []);
		for (let n = 0; n < 2; n++) {
			const watching = await client.tool(b, `/tool background ${JSON.stringify({ action: "wake", id: bg })}`);
			assert.equal(watching.isError, false, watching.text);
		}
		assert.equal(client.watched(b).length, 1, "watching twice is idempotent");
		g.open();
		await client.woken(b, 1);
		assert.match(client.items(b, "assistant").at(-1)!.text, /watched-later/);
		const ended = await client.tool(b, `/tool background ${JSON.stringify({ action: "wake", id: bg })}`);
		assert.equal(ended.isError, true);
		assert.match(ended.text, /already over/);
		const missing = await client.tool(b, '/tool background {"action":"wake","id":"bg-999999"}');
		assert.equal(missing.isError, true);
		const other = await open(lead);
		const foreign = await client.tool(other, `/tool background ${JSON.stringify({ action: "wake", id: bg })}`);
		assert.equal(foreign.isError, true, "another conversation cannot watch it");
		const cancelGate = gate();
		const started = await client.tool(b, `/background ${cancelGate.wait}`);
		const canceled = started.details.background.id as string;
		await client.tool(b, `/tool background ${JSON.stringify({ action: "wake", id: canceled })}`);
		await client.call("wakes.cancel", { conversationId: b, key: `bg:${canceled}` });
		const rearm = await client.tool(b, `/tool background ${JSON.stringify({ action: "wake", id: canceled })}`);
		assert.equal(rearm.isError, true);
		assert.match(rearm.text, /already turned off/);
		cancelGate.open();
		await client.until("canceled command ended", () => client.markers(b).some((line) => line.startsWith(`Background command ${canceled} finished`)));
		assert.equal(client.wakes(b).length, 1);
		const sub = await client.tool(b, `/tool delegate ${JSON.stringify({ agent: "Worker", task: "/background sleep 600" })}`);
		const child = sub.details.conversationId as number;
		await client.call("conversation.open", { id: child });
		const startWithWake = await client.tool(child, '/tool bash {"command":"echo should-not-run","background":true,"wake":true}');
		assert.equal(startWithWake.isError, true);
		assert.match(startWithWake.text, /command was not started/);
		const commands = await client.tool(child, '/tool background {"action":"list"}');
		assert.doesNotMatch(commands.text, /should-not-run/);
		const childBg = /bg-\d+/.exec(commands.text)?.[0];
		assert.ok(childBg);
		const refused = await client.tool(child, `/tool background ${JSON.stringify({ action: "wake", id: childBg })}`);
		assert.equal(refused.isError, true);
		assert.match(refused.text, /sub-chat is not woken/);
		await client.tool(child, `/tool background ${JSON.stringify({ action: "stop", id: childBg })}`);
		step("background wake watches a command moved at its limit once, refuses ended, missing, foreign and sub-chat commands");
	}

	// ---- The turn limit
	{
		const limited = await save({ name: "Limited", description: "One turn", access: "full", cwd: work, maxTurns: 1 });
		const c = await open(limited);
		const g = gate();
		// One turn: the call that starts the command is as far as the first answer gets.
		await client.call("submit", { id: c, text: `/tool bash ${JSON.stringify({ command: `${g.wait}; echo '/bash echo past-the-limit'`, background: true, wake: true })}` });
		await client.until("started, and stopped at the limit", () => client.items(c, "tool").length === 1 && client.idle(c) && client.conversations.get(c)!.state.failure?.reason === "turn_limit");
		g.open();
		await client.woken(c, 1);
		await client.until("the woken run's command", () => client.items(c, "tool").some((item) => /past-the-limit/.test(item.text)) && client.idle(c));
		assert.equal(client.conversations.get(c)!.state.failure?.reason, "turn_limit", "the woken run stopped at its turn limit");
		assert.equal(client.conversations.get(c)!.items.at(-1)!.kind, "tool", "with no answer after its one turn");
		step("a wake counts against the turn limit like any answer");
	}

	// ---- Ask first
	{
		const asker = await save({ name: "Asker", description: "Asks first", access: "ask", cwd: work });
		const d = await open(asker);
		const g = gate();
		const count = client.items(d, "tool").length + 1;
		await client.call("submit", { id: d, text: `/tool bash ${JSON.stringify({ command: `${g.wait}; echo '/bash echo needs-approval'`, background: true, wake: true })}` });
		const start = await client.until("asked to start it", () => (client.events.inbox?.items ?? []).find((item: Event) => item.conversationId === d));
		await client.call("inbox.decide", { id: start.id, decision: "once" });
		await client.until("started", () => client.items(d, "tool").length >= count && client.idle(d));
		g.open();
		const asked = await client.until("the woken answer's command asked about", () => (client.events.inbox?.items ?? []).find((item: Event) => item.conversationId === d && item.arguments?.command === "echo needs-approval"));
		assert.equal(asked.kind, "approval");
		await client.call("inbox.decide", { id: asked.id, decision: "deny" });
		await client.until("declined", () => client.idle(d) && client.items(d, "tool").some((item) => /declined/.test(item.text)));
		step("under Ask first, what the woken answer does is asked about as always");
	}

	// ---- The daily budget
	{
		const e = await open(lead);
		const g = gate();
		await startWaking(e, `${g.wait}; echo budget-done`);
		await client.call("usage.setBudget", { daily: 0.000001 });
		await client.until("over budget", () => client.events.usage?.overBudget === true);
		g.open();
		await client.until("told why it was not woken", () => client.markers(e).some((text) => /^pi² did not wake the agent: Today's budget of \$0\.00 is used up\. It is woken once there is budget again\.$/.test(text)));
		assert.equal(client.wakes(e).length, 0, "not woken while the budget is used up");
		assert.ok(client.watched(e).some((item) => item.state === "arrived"), "what ended is kept");
		await client.call("usage.setBudget", { daily: null });
		assert.match(await client.woken(e, 1), /finished$/);
		step("a wake waits while today's budget is used up, and comes once there is budget again");
	}

	// ---- The hourly cap: a command whose end has the woken agent start it again, in a loop
	{
		const counter = join(scratch, "loop-count");
		const loop = join(scratch, "loop.sh");
		const again = JSON.stringify({ command: `sh ${loop}`, background: true, wake: true });
		// Each round waits for a file of its own, which the test makes once the round is under way.
		writeFileSync(loop, `n=$(( $(cat '${counter}' 2>/dev/null || echo 0) + 1 )); echo $n > '${counter}'\nuntil [ -e '${scratch}/go-'$n ] || [ -e '${all}' ]; do sleep 0.05; done\necho '/tool bash ${again}'\n`);
		const round = async (n: number) => {
			await client.until(`round ${n} under way`, () => existsSync(counter) && readFileSync(counter, "utf8").trim() === String(n) && client.watched(f).some((item) => item.state === "running"));
			writeFileSync(join(scratch, `go-${n}`), "");
		};
		const f = await open(lead);
		await startWaking(f, `sh ${loop}`);
		for (let n = 1; n <= CAP; n++) {
			await round(n);
			await client.woken(f, n);
		}
		const told = (await client.call("search", { query: `pi² has now woken you ${CAP} times in the last hour` })).results;
		assert.ok(told.some((result: Event) => result.conversationId === f), "the agent is told when it reaches the cap");
		await round(CAP + 1);
		await client.until("the person told", () => client.markers(f).some((text) => text.startsWith(`pi² has woken the agent ${CAP} times in the last hour, the most it does.`) && text.endsWith("or after your next message.")));
		assert.ok(client.watched(f).some((item) => item.state === "arrived"), "what ended is kept");
		assert.equal(client.wakes(f).length, CAP, "not woken past the cap");
		// The person's message starts the count again: what was kept comes when the answer to it ends.
		await client.call("submit", { id: f, text: "carry on" });
		await client.woken(f, CAP + 1);
		step(`a conversation is woken at most ${CAP} times an hour here, however its agent keeps starting what wakes it; the agent and the person are told, and the person's message lets the rest through`);
	}

	// ---- The person's Stop, and Don't wake
	{
		const h = await open(lead);
		const g = gate();
		const sub = await handOff(h, task(g, "after-stop"), "Stopped");
		await client.call("abort", { id: h });
		await client.until("told waking is paused", () => client.markers(h).some((text) => text.startsWith("You stopped the agent, so pi² will not wake it until you send a message.")));
		g.open();
		await client.until("the answer kept", () => client.watched(h).some((item) => item.ref === String(sub) && item.state === "arrived"));
		assert.equal(client.wakes(h).length, 0, "not woken after the person's Stop");
		await client.call("submit", { id: h, text: "go on" });
		assert.match(await client.woken(h, 1), /“Stopped” answered$/);
		const g2 = gate();
		const bg = await startWaking(h, `${g2.wait}; echo not-wanted`);
		const [item] = client.watched(h);
		await client.call("wakes.cancel", { conversationId: h, key: item!.key });
		await client.until("told", () => client.markers(h).some((text) => text.startsWith(`You turned off waking the agent for background command ${bg}`)));
		g2.open();
		await client.until("the command over", () => client.markers(h).some((text) => text.startsWith(`Background command ${bg} finished`)));
		assert.equal(client.wakes(h).length, 1, "Don't wake: not woken for it");
		step("after the person's Stop nothing wakes the agent until they send a message; Don't wake turns one off");
	}

	// ---- Archived and deleted
	{
		const i = await open(lead);
		const g = gate();
		const sub = await handOff(i, task(g, "never-heard"), "Archived");
		const bg = await startWaking(i, g.wait);
		await client.call("conversation.archive", { id: i });
		await client.until("told why it will not be woken", () =>
			client.markers(i).some((text) => text.startsWith("The conversation was archived, so pi² will not wake the agent for") && text.includes(`sub-chat ${sub}`) && text.includes(bg)),
		);
		await client.until("its sub-chat stopped with it", () => (client.events.activity?.runs ?? []).every((run: Event) => run.conversationId !== sub));
		assert.deepEqual(client.watched(i), []);
		const j = await open(lead);
		const g2 = gate();
		await handOff(j, task(g2, "never-heard"), "Deleted");
		await client.call("conversation.delete", { id: j });
		await client.until("nothing left to wake it for", () => client.watched(j).length === 0);
		g.open();
		g2.open();
		assert.equal(client.wakes(i).length + client.wakes(j).length, 0, "an archived or deleted conversation is never woken");
		step("an archived or deleted conversation is never woken: what it waited for is stopped and let go, and an archived one says so");
	}

	// ---- An engine that stops and starts again
	{
		const k = await open(lead);
		const g = gate();
		const sub = await handOff(k, task(g, "after-restart"), "Restarted");
		const bg = await startWaking(k, "sleep 600");
		engine.kill("SIGTERM");
		await exited(engine);
		g.open();
		engine = boot();
		client = await Client.attach(engine);
		await client.call("conversation.open", { id: k });
		// The command's end is handed over as the engine starts, the sub-chat's once it has answered: in one wake or two.
		const bgLine = new RegExp(`background command ${bg} \\(\`sleep 600\`\\) ended when pi²’s engine stopped`);
		const subLine = `sub-chat ${sub} “Restarted” answered`;
		await client.until("both handed over", () => client.wakes(k).some((text) => bgLine.test(text)) && client.wakes(k).some((text) => text.includes(subLine)) && client.idle(k));
		const told = client.wakes(k).join("\n");
		assert.equal(told.split(subLine).length, 2, `the sub-chat once: ${told}`);
		assert.equal(told.split(`background command ${bg} `).length, 2, `the command once: ${told}`);
		const woken = client.wakes(k).length;
		const contents = client.items(k, "marker").filter((item) => item.details?.wake).map((item) => item.details.wake.text);
		assert.equal(contents.length, woken);
		assert.ok(contents.some((text) => text.includes("Its output was in the engine that stopped, and was not kept.")));
		engine.kill("SIGTERM");
		await exited(engine);
		engine = boot();
		client = await Client.attach(engine);
		await client.call("conversation.open", { id: k });
		await client.until("transcript", () => client.items(k, "assistant").length > 0);
		assert.equal(client.wakes(k).length, woken, "and only once");
		assert.deepEqual(client.items(k, "marker").filter((item) => item.details?.wake).map((item) => item.details.wake.text), contents, "saved wakes retain their model input after a restart");
		const usage = contents.join("\n").match(/^Used: .+$/m)?.[0];
		assert.ok(usage?.includes("largest prompt"));
		const listed = await client.tool(k, '/tool sub_chats {"action":"list"}');
		assert.ok(listed.text.split("\n").includes(`  ${usage}`), "the same usage can be read from storage after a restart");
		step("a wake survives the engine stopping: a command that ended with it wakes the agent once, and a sub-chat is followed again");
	}

	console.log("PASS");
	passed = true;
} finally {
	writeFileSync(all, "");
	if (running(engine)) {
		engine.kill("SIGTERM");
		await Promise.race([exited(engine), new Promise((resolve) => setTimeout(resolve, 8_000))]);
		await stop(engine, "SIGKILL");
	}
	if (!passed && existsSync(engineLog)) process.stderr.write(readFileSync(engineLog, "utf8"));
	rmSync(home, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
