import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Engine } from "../src/features.ts";
import { runScheduleNow, setSchedules, wireSchedules } from "../src/scheduleruns.ts";
import { Schedules, ScheduleWakeRuns, wireScheduleLeadGate, type Schedule } from "../src/schedules.ts";
import { folderNow, putTeam, scheduleLead } from "../src/teams.ts";
import { createWakeRunner, finishRunIn } from "../src/wakeupruns.ts";
import { wireUsage } from "../src/usage.ts";
import { Wakes } from "../src/wakes.ts";
import { allowWakeup, askWakeupIn, createWakeupRuntime, defineWakeKind, deleteWakeupIn, shownOf, type WakeCard, type WakeDraft, type WakeUp, Wakeups, saveWakeupIn, wireWakeupDelivery } from "../src/wakeups.ts";
import { lead, otherLead, otherScope, otherTeamFixture, projectId, projectIn, scope, teamIn, withWakeStore } from "./wakefixtures.ts";

const draft = { ...scope, title: "Look", words: "Take a look", kind: "test-check", spec: { a: 1, b: 2 }, every: 5, tell: "fired", on: true } as const;
const checkKind: Parameters<typeof defineWakeKind>[1] = {
	isCheck: true, carriesOutsideText: true,
	check: async (_tx, spec) => { if (spec.a !== 1) throw new Error("Bad test spec"); },
	binding: async (tx, _spec, target) => ({ digest: (await folderNow(target.team, tx)) ?? "none", handle: null }),
	run: async () => { throw new Error("the store must not start a run"); },
};
defineWakeKind(draft.kind, checkKind);
defineWakeKind("test-work", { ...checkKind, isCheck: false, carriesOutsideText: false });
const card = (wake: WakeUp, id: string): WakeCard => ({ ...scope, id, wakeupId: wake.id, lead, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding });

await withWakeStore(async ({ commit, read, restart, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	const stored = () => read().snapshot(Wakeups, BACKGROUND_CONTEXT);
	await assert.rejects(commit((tx) => saveWakeupIn(tx, draft)), /Unknown team/);
	assert.equal(await stored(), undefined, "never-teamed project wrote a wake-ups document");
	const absent: WakeCard = { ...scope, id: "absent", wakeupId: "u1", lead, revision: 1, shown: shownOf(draft), binding: "none" };
	for (const [name, change, expected] of [
		["ask", () => commit((tx) => askWakeupIn(tx, "u1", absent, 1)), false],
		["allow", () => commit((tx) => allowWakeup(tx, "u1", absent, 1)), false],
		["delete", () => commit((tx) => deleteWakeupIn(tx, scope, "u1", 1)), undefined],
	] as const) {
		assert.equal(await change(), expected, name);
		assert.equal(await stored(), undefined, `committed refusal of ${name} wrote pi2.wakeups`);
	}
	console.log("ok  a never-teamed project does not create pi2.wakeups, even with preview on");
	await commit(async (tx) => { await teamIn(tx, ids); await putTeam(tx, otherTeamFixture(ids)); });
	const invalid: [string, Partial<WakeDraft>, RegExp][] = [
		["no top-team wake-up", { team: projectId }, /Wake-ups are for leads/],
		["empty title", { title: "" }, /title must be 1 to 200/],
		["words too long", { words: "x".repeat(20_001) }, /must be 1 to 20,000/],
		["fractional interval", { every: 1.2 }, /must be a whole number/],
		["unknown tell mode", { tell: "other" as WakeDraft["tell"] }, /tell must be fired or found/],
		["found unsupported", { tell: "found" }, /cannot yet tell a lead/],
		["unregistered kind", { kind: "unregistered" }, /cannot make this kind/],
		["invalid spec", { spec: { a: 2 } }, /Bad test spec/],
	];
	for (const [name, change, expected] of invalid) await assert.rejects(commit((tx) => saveWakeupIn(tx, { ...draft, ...change })), expected, name);
	const { wakeup: first } = await commit((tx) => saveWakeupIn(tx, draft));
	assert.equal(first.allowed, null);
	const a = card(first, "card-a");
	assert.equal(await commit((tx) => askWakeupIn(tx, first.id, a, a.revision)), true);
	await restart();
	assert.deepEqual((await stored())?.items[first.id], { ...first, asking: a.id }, "stored wake-up and waiting card survived restart");
	const { wakeup: edited, withdrawn } = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: "New words" }));
	assert.equal(withdrawn, a.id);
	const b = card(edited, "card-b");
	assert.equal(await commit((tx) => askWakeupIn(tx, edited.id, b, b.revision)), true);
	const allow = (need: WakeCard, revision = need.revision) => commit((tx) => allowWakeup(tx, first.id, need, revision));
	const ask = (need: WakeCard) => commit((tx) => askWakeupIn(tx, first.id, need, need.revision));
	for (const [name, attempt] of [
		["stale card must not approve the current revision", () => allow({ ...b, id: a.id })],
		["wake-up revision alone must match", () => allow({ ...b, revision: a.revision })],
		["card revision alone must match", () => allow({ ...b, revision: a.revision }, b.revision)],
		["wrong wake-up id", () => allow({ ...b, wakeupId: "u99" })],
		["wrong lead", () => allow({ ...b, lead: otherLead })],
		["wrong valid scope", () => allow({ ...b, ...otherScope, lead: otherLead })],
		["stale displayed content", () => allow({ ...b, shown: a.shown })],
		["cannot attach a second card to a row already asking", () => ask(b)],
	] as const) assert.equal(await attempt(), false, name);
	await commit((tx) => teamIn(tx, ids, { folder: "/wake-test-moved" }));
	for (const [name, need] of [
		["stale binding must not approve the current card", b],
		["live digest alone must not substitute for the saved binding", { ...b, binding: "/wake-test-moved" }],
	] as const) assert.equal(await allow(need), false, name);
	assert.equal((await stored())?.items[first.id]?.allowed, null);
	await commit((tx) => teamIn(tx, ids));
	assert.equal(await allow(b), true);
	assert.equal((await stored())?.items[first.id]?.asking, null, "Allow clears asking");
	for (const [name, attempt] of [
		["a card can be used only once", () => allow(b)],
		["cannot attach to a row already allowed", () => ask(b)],
	] as const) assert.equal(await attempt(), false, name);
	const same = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: edited.words, spec: { b: 2, a: 1 } }));
	assert.equal(same.wakeup.revision, edited.revision);
	assert.equal(same.wakeup.allowed?.need, b.id);
	await commit((tx) => teamIn(tx, ids, { folder: "/wake-test-moved" }));
	const off = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: edited.words, on: false }));
	assert.equal(off.wakeup.allowed, null);
	assert.equal(off.wakeup.lastBinding, b.binding, "turning off retains the prior digest, not the drifted one");
	await commit((tx) => teamIn(tx, ids));
	assert.equal(await ask(card(off.wakeup, "card-off")), false, "cannot attach a card to a row that is off");
	const on = await commit((tx) => saveWakeupIn(tx, { ...draft, id: first.id, words: edited.words }));
	assert.equal(on.wakeup.allowed, null);
	assert.equal(on.wakeup.revision, off.wakeup.revision + 1);
	assert.equal(await ask(card(on.wakeup, "card-delete")), true);
	for (const [name, site, revision, expected] of [
		["wrong revision", scope, off.wakeup.revision, undefined],
		["another valid team's scope", otherScope, on.wakeup.revision, undefined],
		["delete returns the waiting card", scope, on.wakeup.revision, { asking: "card-delete" }],
	] as const) assert.deepEqual(await commit((tx) => deleteWakeupIn(tx, site, first.id, revision)), expected, name);
	await restart();
	assert.equal((await stored())?.items[first.id], undefined);
	const { wakeup: next } = await commit((tx) => saveWakeupIn(tx, draft));
	assert.equal(next.id, "u2", "a deleted id must not be reused after reopening the store");

	const work = { ...draft, kind: "test-work" };
	const proposal = { kind: "proposal", need: "proposal" } as const;
	const approvalCases: [string, Partial<WakeDraft>, boolean, boolean, boolean?][] = [
		["personal non-check is allowed at creation", {}, false, true],
		["proposed non-check needs a card", {}, true, false, true],
		["person edits the non-check", { words: "Edited" }, false, true],
		["person turns the non-check off", { on: false }, false, false],
		["person turns the non-check on again", { on: true }, false, true],
	];
	let editing: WakeDraft = work;
	for (const [name, change, proposed, allowed, startEditing] of approvalCases) {
		const { wakeup } = await commit((tx) => saveWakeupIn(tx, { ...editing, ...change }, proposed ? proposal : undefined));
		assert.equal(wakeup.allowed !== null, allowed, name);
		if (allowed) assert.equal(wakeup.allowed?.need, null, name);
		if (startEditing || editing.id !== undefined) editing = wakeup;
	}
	await commit(async (tx) => { (await tx.doc(Wakeups)).next = Number.MAX_SAFE_INTEGER + 1; });
	await assert.rejects(commit((tx) => saveWakeupIn(tx, draft)), /ids are exhausted/);
	console.log("ok  wake-up persistence, never-reused ids, exact card/revision/binding, and no-op approval");
});

await withWakeStore(async ({ commit, read, restart, preview }) => {
	const context = BACKGROUND_CONTEXT;
	const ids = await commit(projectIn);
	const publications: unknown[] = [];
	const logs: string[] = [];
	wireWakeupDelivery({ deviceStandingIn: async () => undefined, publish: (view) => publications.push(view) });
	const due = new Date(2026, 11, 8, 23, 58).getTime();
	let now = due + 5 * 60_000;
	const engine = { harness: read, context: () => context, log: (line: string) => logs.push(line) } as unknown as Engine;
	const runtime = createWakeupRuntime(engine, () => now);
	await runtime.refresh();
	assert.equal(runtime.views(), undefined);
	assert.equal(await read().snapshot(Wakeups, context), undefined, "a preview-off refresh creates no store");
	await preview();
	await runtime.refresh();
	assert.equal(runtime.views(), undefined, "an on preview with no teams has no added view");
	await commit((tx) => teamIn(tx, ids));
	await runtime.refresh();
	assert.deepEqual(runtime.views()?.wakes.leadCounts, { [ids.root]: { thisHour: 0, today: 0 }, [ids.current]: { thisHour: 0, today: 0 } });
	const before = publications.length;
	await runtime.refresh();
	assert.equal(publications.length, before, "unchanged reads don't re-emit");
	const harness = read(), original = harness.commit.bind(harness);
	Object.defineProperty(harness, "commit", { configurable: true, value: (edit: Parameters<typeof original>[0]) => original(async (tx) => {
		await edit(tx); throw new Error("the read transaction rolled back");
	}, context) });
	await runtime.refresh();
	assert.equal(runtime.views(), undefined, "do not keep a view after a fatal read");
	assert.equal(publications.length, before, "a rolled-back read publishes nothing");
	assert.deepEqual(logs, ["Could not read the wake-up views."]);
	Reflect.deleteProperty(harness, "commit");
	await runtime.stop();

	wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	const kind = "test-due";
	let found = true;
	defineWakeKind(kind, { ...checkKind, isCheck: false, run: async () => ({ found: found ? ["private result"] : [] }) });
	const row = async () => (await commit(async (tx) => {
		const { wakeup } = await saveWakeupIn(tx, { ...draft, kind });
		(await tx.doc(Wakeups)).items[wakeup.id]!.nextRunAt = due;
		return wakeup;
	})).id;
	const request = (id: string, at = due) => ({ ...scope, id, revision: 1, due: at });
	const makeRunner = () => createWakeRunner({ commit, snapshot: (token) => read().snapshot(token, context) }, (line) => logs.push(line), finishRunIn, () => now);
	let runner = makeRunner();
	const dispatch = async (id: string) => {
		const run = await runner.reserve(request(id));
		assert.ok(run.ok, JSON.stringify(run));
		assert.deepEqual(await runner.dispatch(run.ticket), { ok: true });
	};
	const text = async (id: string) => (await read().snapshot(Wakes, context))?.arrived[ids.current]?.find((item) => item.ref === id)?.text;
	const late = await row();
	assert.deepEqual(await runner.reserve(request(late, due - 1)), { ok: false, why: "changed" }, "a superseded due time never runs");
	await dispatch(late);
	assert.equal(await text(late), `${draft.words}\n\npi² was not running between 8 Dec 23:58 and 9 Dec 00:03; this ran once when it started again.`);
	now--;
	const near = await row();
	await dispatch(near);
	assert.equal(await text(near), draft.words, "not a missed run before five minutes");
	now++;
	const waited = await row();
	await commit((tx) => teamIn(tx, ids, { paused: { at: due, by: "person" } }));
	assert.deepEqual(await runner.reserve(request(waited)), { ok: false, why: "paused" });
	await runner.stop();
	await restart();
	runner = makeRunner();
	await runner.recover();
	await commit((tx) => teamIn(tx, ids));
	await dispatch(waited);
	assert.equal(await text(waited), draft.words, "a durable pause is not downtime after restart");
	found = false;
	const empty = await row();
	await dispatch(empty);
	assert.equal(await text(empty), undefined, "a missed check with no finds makes no wake");
	await runner.stop();
	const schedule: Schedule = { id: "s-person", title: "Check", agentId: lead, prompt: "Do the check", repeat: { kind: "once", at: now },
		enabled: false, nextRunAt: null, lastRunAt: null, lastConversationId: null, pending: null, createdAt: now, lead: scope.team };
	await commit(async (tx) => { (await tx.doc(Schedules)).schedules[schedule.id] = schedule; });
	setSchedules({ [schedule.id]: schedule });
	wireSchedules({ harness: read(), context, log() {} } as Parameters<typeof wireSchedules>[0]);
	const unwire = wireScheduleLeadGate(scheduleLead);
	let proof = 0;
	try {
		await assert.rejects(runScheduleNow({ id: schedule.id }, async () => ++proof < 3), /Only the person can run a lead's schedule now/);
		assert.equal(proof, 3, "proof was checked again after admission's last read");
		assert.equal(await read().snapshot(ScheduleWakeRuns, context), undefined, "withdrawing the proof rolls back reservation");
	} finally { unwire(); setSchedules({}); }
	console.log("ok  committed wake views, missed due checks, and schedule Run Now proof at its write");
});
