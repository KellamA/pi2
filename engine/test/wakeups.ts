import assert from "node:assert/strict";
import { mock } from "node:test";
import { setTimeout as waitFor } from "node:timers/promises";
import { type CommitObserver, defineDoc, type Tx } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commandWakeKind, registerCommandCheckCards, registerCommandWakeKind } from "../src/checks.ts";
import type { Client } from "../src/clients.ts";
import type { Engine } from "../src/features.ts";
import { withdrawNeed } from "../src/needs.ts";
import type { Host } from "../src/extensions.ts";
import { setAgents } from "../src/indexes.ts";
import { wireProjectSpend } from "../src/projectlimits.ts";
import { Projects } from "../src/projects.ts";
import { Agents } from "../src/state.ts";
import { runScheduleNow, scheduleRequests, setSchedules, wireSchedules } from "../src/scheduleruns.ts";
import { Schedules, ScheduleWakeRuns, wireScheduleLeadGate, type Schedule } from "../src/schedules.ts";
import { forgetEverySecret, knowSecrets, SECRET_HIDDEN } from "../src/secrets.ts";
import { maskForDevice } from "../src/teamtool.ts";
import { folderNow, putTeam, scheduleLead, Teams, teams, wireTeamsPartIn } from "../src/teams.ts";
import { createWakeRunner, finishRunIn, type FindResult, type RunTicket } from "../src/wakeupruns.ts";
import { wireUsage } from "../src/usage.ts";
import { Wakes } from "../src/wakes.ts";
import { allowWakeup, askWakeupIn, createWakeupRuntime, defineWakeKind, deleteWakeupIn, freshDeviceTeams, shownOf, type WakeCard, type WakeDraft, type WakeUp, type WakeViews, Wakeups, saveWakeupIn, wireMacHistory, wireWakeupDelivery } from "../src/wakeups.ts";
import { type WakeUpRow, wakeViewsIn } from "../src/wakeuprows.ts";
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
defineWakeKind("test-marks-finds", { ...checkKind, markFoundIn: async () => {} });
const card = (wake: WakeUp, id: string): WakeCard => ({ ...scope, id, wakeupId: wake.id, lead, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding });

await withWakeStore(async ({ commit, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	await commit((tx) => teamIn(tx, ids));
	await commit(async (tx) => {
		const { wakeup } = await saveWakeupIn(tx, draft);
		const need = card(wakeup, "proved-card");
		const row = (await tx.doc(Wakeups)).items[wakeup.id]!;
		assert.equal(await askWakeupIn(tx, wakeup.id, need, need.revision, false, () => false), false);
		assert.equal(row.asking, null);
		assert(await askWakeupIn(tx, wakeup.id, need, need.revision, false, () => true));
		assert.equal(await allowWakeup(tx, wakeup.id, need, need.revision, (bound, live) => {
			assert.equal(bound.digest, need.binding);
			assert.equal(live.conversationId, ids.current);
			assert.equal(row.allowed, null);
			return false;
		}), false);
		assert.equal(row.allowed, null);
		assert.equal(row.asking, need.id);
		assert(await allowWakeup(tx, wakeup.id, need, need.revision, () => true));
	});
	console.log("ok  an optional final card proof gates both asking and allowing");
});

const ResetTest = defineDoc<{ ids: string[] }>({ kind: "test.wakeupReset", scope: "session", version: 1, initial: () => ({ ids: [] }), checkpointWhen: () => true });
await withWakeStore(async ({ commit, read, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	await commit((tx) => teamIn(tx, ids));
	const kind = "checking-own-baseline";
	let rejectReset = false;
	defineWakeKind(kind, { ...checkKind, async resetIn(tx, id) {
		(await tx.doc(ResetTest)).ids.push(id);
		if (rejectReset) throw new Error("Cannot reset");
	} });
	const save = (fields: Partial<WakeDraft>) => commit((tx) => saveWakeupIn(tx, { ...draft, kind, ...fields }));
	const { wakeup } = await save({});
	await save({ id: wakeup.id });
	assert.equal(await read().snapshot(ResetTest, BACKGROUND_CONTEXT), undefined, "no reset on create or no-op");
	rejectReset = true;
	await assert.rejects(save({ id: wakeup.id, title: "Edited" }), /Cannot reset/);
	assert.equal(await read().snapshot(ResetTest, BACKGROUND_CONTEXT), undefined);
	assert.equal((await read().snapshot(Wakeups, BACKGROUND_CONTEXT))?.items[wakeup.id]?.revision, wakeup.revision);
	rejectReset = false;
	await save({ id: wakeup.id, title: "Edited" });
	assert.deepEqual((await read().snapshot(ResetTest, BACKGROUND_CONTEXT))?.ids, [wakeup.id]);
	console.log("ok  revision changes reset a kind's baseline in the save transaction");
});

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
		// Carrying outside text and marking finds is not enough: no watcher feature has started in this process.
		["found without the watcher feature", { tell: "found", kind: "test-marks-finds" }, /cannot yet tell a lead/],
		["found off without the watcher feature", { tell: "found", kind: "test-marks-finds", on: false }, /cannot yet tell a lead/],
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
	const engine = { harness: read, context: () => context, broadcast() {}, log: (line: string) => logs.push(line) } as unknown as Engine;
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

	const budget: { dailyBudget?: number } = {};
	wireUsage({ harness: read(), context, settings: budget, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	const kind = "test-due";
	let broken: "check" | "binding" | undefined, launches = 0;
	let onRun: (() => void) | undefined, failAfterRun = 0;
	let result: FindResult = { found: ["private result"] };
	defineWakeKind(kind, { ...checkKind, isCheck: false,
		check: async () => { if (broken === "check") throw new Error("private check error"); },
		binding: async (tx, spec, target) => {
			if (broken === "binding") throw new Error("private binding error");
			return checkKind.binding(tx, spec, target);
		},
		run: async () => { ++launches; onRun?.(); return result; },
	});
	const row = async () => (await commit(async (tx) => {
		const { wakeup } = await saveWakeupIn(tx, { ...draft, kind });
		(await tx.doc(Wakeups)).items[wakeup.id]!.nextRunAt = due;
		return wakeup;
	})).id;
	const request = (id: string, at = due) => ({ ...scope, id, revision: 1, due: at });
	const makeRunner = () => createWakeRunner({ commit: (edit) => commit(async (tx) => {
		const value = await edit(tx);
		if (failAfterRun > 0) { failAfterRun--; throw new Error("private commit failure"); }
		return value;
	}), snapshot: (token) => read().snapshot(token, context) }, (line) => logs.push(line), finishRunIn, () => now);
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
	for (const hold of ["limit", "budget", "preview", "running"] as const) {
		const id = await row();
		now = due;
		if (hold === "limit") {
			wireProjectSpend(async () => 1);
			await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = 1; });
		}
		if (hold === "budget") budget.dailyBudget = 0;
		if (hold === "preview") await commit(async (tx) => { (await tx.doc(Teams)).preview!.on = false; });
		if (hold === "running") assert.ok((await runner.reserve({ ...request(id), due: undefined })).ok);
		const refusal = await runner.reserve(request(id));
		assert.ok(!refusal.ok);
		assert.equal(refusal.why, hold);
		if (hold === "limit") await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = null; });
		if (hold === "budget") delete budget.dailyBudget;
		if (hold === "preview") await preview();
		if (hold === "running") { await runner.stop(); runner = makeRunner(); }
		now = due + 6 * 60_000;
		await dispatch(id);
		assert.equal(await text(id), draft.words, `a ${hold} hold is not downtime`);
	}
	for (const mode of ["memory", "restart", "claim"] as const) {
		const id = await row();
		now = due;
		const reserve = mode === "claim" ? await runner.reserve(request(id)) : undefined;
		if (reserve !== undefined) assert.ok(reserve.ok);
		broken = mode === "restart" ? "binding" : "check";
		const real = read().commit.bind(read());
		const fault = mode === "memory" ? mock.method(read(), "commit", (fn: Parameters<typeof real>[0]) => real(async (tx) => {
			await fn(tx);
			throw new Error("the hold write rolled back");
		}, context)) : undefined;
		try {
			if (reserve?.ok) assert.deepEqual(await runner.dispatch(reserve.ticket), { ok: false, why: "unavailable" });
			else assert.deepEqual(await runner.reserve(request(id)), { ok: false, why: "unavailable" });
		} finally { fault?.mock.restore(); }
		broken = undefined;
		if (mode === "restart") { await runner.stop(); await restart(); runner = makeRunner(); }
		now = due + 6 * 60_000;
		await dispatch(id);
		assert.equal(await text(id), draft.words, `a thrown read's ${mode} backoff is not downtime`);
	}

	const uncertain = await row();
	const claim = await runner.reserve(request(uncertain));
	assert.ok(claim.ok);
	const slots = defineDoc<{ items: Record<string, { owner: string; phase: "claimed"; ticket: RunTicket }> }>({
		kind: "pi2.wakeRunSlots", version: 1, scope: "session", initial: () => ({ items: {} }), checkpointWhen: () => true,
	});
	const readWake = async (id: string) => (await read().snapshot(Wakeups, context))!.items[id]!;
	for (const mode of ["unreadable", "fallback", "kept"] as const) {
		const id = await row(), before = launches;
		const at = mock.method(Date, "now", () => now);
		try {
			onRun = () => {
				if (mode === "unreadable") broken = "binding";
				else failAfterRun = mode === "fallback" ? 1 : 2;
			};
			await dispatch(id);
			onRun = undefined; broken = undefined;
			assert.equal(await text(id), undefined);
			const kept = (await read().snapshot(slots, context))?.items[id];
			if (mode === "kept") {
				assert.equal(kept?.phase, "claimed", "both commits failed: retain the claim");
				await commit(async (tx) => { (await tx.doc(slots)).items[id]!.owner = "previous engine"; });
			} else {
				assert.equal(kept, undefined);
				assert.deepEqual((await readWake(id)).lastRun, { at: now, outcome: "failed", why: "The check could not finish." });
			}
			const retry = await runner.reserve(request(id));
			assert.equal(retry.ok, false, "the tick cannot replay this occurrence");
			await restart(); runner = makeRunner(); await runner.recover();
			const spent = await readWake(id);
			assert.equal(spent.nextRunAt, now + spent.every * 60_000);
			assert.equal(spent.heldDue, undefined);
			assert.equal(spent.failures, 1);
			assert.equal((await runner.reserve(request(id))).ok, false);
			assert.equal(launches, before + 1);
		} finally { at.mock.restore(); }
	}
	await commit(async (tx) => { (await tx.doc(slots)).items[uncertain] = { owner: "previous engine", phase: "claimed", ticket: claim.ticket }; });
	await restart();
	runner = makeRunner();
	broken = "binding";
	await runner.recover();
	const savedClaim = (await read().snapshot(slots, context))?.items[uncertain];
	broken = undefined;
	const beforeTick = launches;
	const tick = await runner.reserve(request(uncertain));
	if (tick.ok) await runner.dispatch(tick.ticket);
	assert.equal(launches, beforeTick, "a due tick cannot replay the occurrence under a new ticket");
	assert.equal(savedClaim, undefined, "recovery spends and releases the claim even when binding cannot be read");
	await runner.recover();
	assert.equal((await read().snapshot(slots, context))?.items[uncertain], undefined);
	const recorded = (await read().snapshot(Wakeups, context))!.items[uncertain]!;
	assert.equal(recorded.lastRun?.outcome, "failed");
	assert.equal(recorded.lastRun?.why, "pi² restarted while the check was running.");
	assert.equal(recorded.nextRunAt, recorded.lastRun!.at + recorded.every * 60_000);

	result = { failed: "The test check failed." };
	const failed = await row();
	await dispatch(failed);
	assert.equal(await text(failed), undefined, "a failed late run creates no notice");
	assert.equal((await read().snapshot(Wakeups, context))!.items[failed]!.lastRun?.outcome, "failed");
	result = { found: [] };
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

await withWakeStore(async ({ commit, read, preview }) => {
	const context = BACKGROUND_CONTEXT;
	await commit(projectIn);
	await preview();
	wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	setAgents((await read().snapshot(Agents, context))!.agents);
	wireSchedules({ harness: read(), context, log() {}, host: { features: [] } as unknown as Host, takeSwitch: async () => {},
		syncTools: async () => {}, agentChange: async () => ({}) } as Parameters<typeof wireSchedules>[0]);
	const unwire = wireScheduleLeadGate(scheduleLead);
	const absent = async (where: string) => assert.equal(await read().snapshot(ScheduleWakeRuns, context), undefined, where);
	try {
		const { id } = await scheduleRequests["schedules.save"]!({ schedule: { title: "Flat", prompt: "Check", agentId: lead,
			repeat: { kind: "once", at: Date.now() + 60_000 } } }) as { id: string };
		await absent("flat save creates no reservation store with the lead gate registered");
		setSchedules((await read().snapshot(Schedules, context))!.schedules);
		const run = await runScheduleNow({ id });
		assert.ok(run.conversationId, "the ordinary schedule actually ran");
		await absent("flat run creates no reservation store with the lead gate registered");
		await scheduleRequests["schedules.delete"]!({ id });
		assert.equal((await read().snapshot(Schedules, context))!.schedules[id], undefined);
		await absent("flat delete creates no reservation store with the lead gate registered");
	} finally { unwire(); setAgents({}); setSchedules({}); }
});

await withWakeStore(async ({ commit, read, preview }) => {
	const context = BACKGROUND_CONTEXT, ids = await commit(projectIn);
	await preview();
	await commit((tx) => teamIn(tx, ids, { folder: process.env.PI2_HOME! }));
	let now = Date.now(), fail = false;
	const engineLog: string[] = [], broadcasts: unknown[] = [];
	const engine = { harness: read, context: () => context, broadcast: (message: unknown) => broadcasts.push(message), log: (line: string) => engineLog.push(line) } as unknown as Engine;
	const teamFeature = teams({} as Host, engine);
	await teamFeature.start!();
	// What a paired device's teams.list is answered, through the real handler, and the proof the final phone filter asks.
	const device = { device: { id: "test-device", session: "test-session" } } as unknown as Client;
	type Listed = { preview: boolean; projects: Record<string, Record<string, unknown>> };
	const list = (connection?: Client) => teamFeature.handlers!["teams.list"]!({}, connection as never) as Promise<Listed>;
	const proven = freshDeviceTeams;
	const settle = async (done: () => boolean, what: string) => {
		const deadline = Date.now() + 5_000;
		while (!done() && Date.now() < deadline) await waitFor(20);
		assert.ok(done(), what);
	};
	const setPreview = (on: boolean) => teamFeature.handlers!["teams.setPreview"]!({ on });
	const realSnapshot = read().snapshot.bind(read());
	// Holds the next refresh before its commit, once, so that a later one can overtake it.
	let gate: Promise<void> | undefined;
	const snapshot = mock.method(read(), "snapshot", async (...args: Parameters<typeof realSnapshot>) => {
		if (gate !== undefined && Object.is(args[0], Wakeups)) { const held = gate; gate = undefined; await held; }
		if (fail && Object.is(args[0], Wakeups)) throw new Error("private binding or snapshot diagnostic");
		return realSnapshot(...args);
	});
	type FakeTimer = { delay: number; callback: () => void; unrefd: boolean; unref(): FakeTimer };
	const pending = new Set<FakeTimer>();
	const set = mock.method(globalThis, "setTimeout", (callback: () => void, delay: number) => {
		const timer: FakeTimer = { delay, callback, unrefd: false, unref() { this.unrefd = true; return this; } };
		pending.add(timer);
		return timer;
	});
	const clear = mock.method(globalThis, "clearTimeout", (timer: FakeTimer) => pending.delete(timer));
	const runtime = createWakeupRuntime(engine, () => now);
	let sawView: (() => void) | undefined;
	const cut: unknown[] = [];
	const original = { deviceStandingIn: async () => undefined, publish: (view: WakeViews | undefined) => { cut.push(view); if (view) sawView?.(); } };
	wireWakeupDelivery(original);
	assert.equal(proven((await list(device)).projects), false, "unwired: a device's teams.list is teams' own event, never proven");
	let observer: CommitObserver | undefined;
	const realObserve = read().observeCommits.bind(read());
	const observe = mock.method(read(), "observeCommits", (one: CommitObserver) => { observer = one; return realObserve(one); });
	try {
		await runtime.start();
		observe.mock.restore();
		await runtime.ready();
		assert.ok(runtime.views());

		// The Mac's private history digest (P5f3d5b), through a test-only reader: no production reader is wired.
		assert.equal(await read().snapshot(Wakeups, context), undefined, "no saved wake-ups yet");
		const teamsEvents = () => broadcasts.filter((one) => (one as { event?: string }).event === "teams");
		let answer: { digest?: string; next?: number } = {}, historyFails = false;
		const historyReads: number[] = [];
		const reader = async (_tx: Tx, at: number) => {
			historyReads.push(at);
			if (historyFails) throw new Error("private history diagnostic");
			return { ...answer };
		};
		const unwireHistory = wireMacHistory(reader);
		try {
			assert.throws(() => wireMacHistory(async () => ({})), /wired already/, "one reader at a time");
			const settled = () => waitFor(100);
			let events = teamsEvents().length, published = cut.length;
			/** A refresh, then exactly `forced` shared events more, each the last one again, and no device publication. */
			const refreshed = async (forced: 0 | 1, what: string) => {
				const last = teamsEvents().at(-1);
				await runtime.refresh();
				assert.equal(historyReads.at(-1), now, `${what}: read at the refresh's clock`);
				await settled();
				assert.equal(teamsEvents().length, events + forced, what);
				if (forced) assert.deepEqual(teamsEvents().at(-1), last, `${what}: the shared event as it was`);
				assert.equal(cut.length, published, `${what}: nothing new for a device`);
				events += forced;
			};
			await settled();
			events = teamsEvents().length;
			assert.ok(events > 0, "the teams event was sent once already");
			await refreshed(0, "no history");
			answer = { digest: "private-digest-1" };
			await refreshed(1, "history changed on the Mac alone");
			await refreshed(0, "the same history: no repeat");
			const before = historyReads.length;
			await list();
			await list(device);
			await settled();
			assert.equal(historyReads.length, before, "teams.list never reads it");
			assert.equal(teamsEvents().length, events, "and its replies send nothing");
			answer = {};
			await refreshed(1, "history cleared");
			await refreshed(0, "still none");

			// Ageing out, folded into the one timer, with and without saved wake-ups.
			const deadline = now + 90_000;
			answer = { digest: "private-digest-2", next: deadline };
			await refreshed(1, "history with a deadline");
			assert.deepEqual([...pending].map(({ delay }) => delay), [90_000], "with no saved wake-ups, one timer at the deadline");
			assert.equal(await read().snapshot(Wakeups, context), undefined);
			let launches = 0;
			defineWakeKind("test-history-fold", { ...checkKind, isCheck: false, carriesOutsideText: false, run: async () => { ++launches; return { found: [] }; } });
			const later = now + 300_000;
			const wake = await commit(async (tx) => {
				const { wakeup } = await saveWakeupIn(tx, { ...draft, kind: "test-history-fold" });
				assert.ok(wakeup.allowed);
				(await tx.doc(Wakeups)).items[wakeup.id]!.nextRunAt = later;
				return wakeup;
			});
			await runtime.refresh();
			await settled();
			assert.deepEqual([...pending].map(({ delay }) => delay), [90_000], "the earlier of the deadline and the wake-up");
			events = teamsEvents().length;
			published = cut.length;
			for (const next of [now, now - 1, Infinity, Number.NaN]) {
				answer = { digest: "private-digest-2", next };
				await refreshed(0, `a deadline of ${next} is none`);
				assert.deepEqual([...pending].map(({ delay }) => delay), [300_000], `${next}: only the wake-up's timer`);
			}
			answer = { digest: "private-digest-2", next: deadline };
			await refreshed(0, "the deadline again");
			const expiry = [...pending][0]!;
			assert.equal(expiry.delay, 90_000);
			now = deadline;
			answer = {};
			const last = teamsEvents().at(-1);
			pending.delete(expiry);
			expiry.callback();
			await settle(() => teamsEvents().length === events + 1, "the history ageing out sends the shared event");
			events++;
			assert.deepEqual(teamsEvents().at(-1), last);
			await settled();
			assert.equal(teamsEvents().length, events, "once");
			assert.equal(cut.length, published, "and nothing for a device");
			assert.equal(launches, 0, "the deadline dispatches nothing");
			assert.equal((await read().snapshot(Wakeups, context))?.items[wake.id]?.lastRun, null);
			assert.deepEqual([...pending].map(({ delay }) => delay), [later - deadline], "then the wake-up's own timer alone");
			await commit(async (tx) => { delete (await tx.doc(Wakeups)).items[wake.id]; });
			await runtime.refresh();
			await settled();
			assert.equal(pending.size, 0);
			events = teamsEvents().length;
			published = cut.length;

			// A read overtaken by a later one gives nothing, even when it read a change.
			let release!: () => void;
			gate = new Promise((resolve) => { release = resolve; });
			const overtaken = runtime.refresh();
			await refreshed(0, "the later read: no history");
			answer = { digest: "private-digest-stale" };
			const readsBefore = historyReads.length;
			release();
			await overtaken;
			assert.equal(historyReads.length, readsBefore + 1, "the overtaken read did read the change");
			await settled();
			assert.equal(teamsEvents().length, events, "an overtaken read forces nothing");
			await refreshed(1, "the change, read by a current refresh");

			// A failed read: invalidation and the retry as before; the known digest is kept for the next good read.
			const errors = engineLog.length;
			historyFails = true;
			await runtime.refresh();
			await settled();
			assert.equal(runtime.views(), undefined);
			assert.deepEqual(engineLog.slice(errors), ["Could not read the wake-up views."]);
			assert.deepEqual([...pending].map(({ delay }) => delay), [60_000], "the retry");
			assert.equal(teamsEvents().length, events, "a failed read forces nothing");
			historyFails = false;
			await runtime.refresh();
			await settled();
			assert.ok(proven(runtime.views()?.device.projects), "recovered");
			assert.equal(teamsEvents().length, events, "the same digest after a failure forces nothing");
			assert.equal(pending.size, 0, "the retry gone");
			published = cut.length;
			answer = {};
			await refreshed(1, "cleared again");

			const privateText = (value: unknown) => JSON.stringify(value ?? null).includes("private");
			assert.equal([broadcasts, cut, runtime.views(), engineLog].some(privateText), false, "no digest or diagnostic anywhere");
		} finally {
			unwireHistory();
		}
		const readsSoFar = historyReads.length;
		await runtime.refresh();
		assert.equal(historyReads.length, readsSoFar, "unwired, nothing reads it");
		wireMacHistory(reader)();
		console.log("ok  a change of the Mac's private history alone, or its ageing out, sends the shared teams event once, and nothing else");
		registerCommandWakeKind();
		registerCommandCheckCards();
		const card = await commit(async (tx) => {
			const { wakeup } = await saveWakeupIn(tx, { ...draft, kind: "command", spec: { command: "stand-in", when: "changed" } });
			const card = await commandWakeKind.putCardIn(tx, wakeup, { ...scope, lead, conversationId: ids.current });
			assert(await askWakeupIn(tx, wakeup.id, card, card.revision));
			return card;
		});
		await runtime.refresh();
		const asking = (viewer: "socket" | "device") =>
			(runtime.views()?.[viewer].projects[projectId]?.wakeups as WakeUpRow[] | undefined)?.find(({ id }) => id === card.wakeupId)?.asking;
		assert.deepEqual([asking("socket"), asking("device")], [card.id, card.id]);
		await commit((tx) => withdrawNeed(tx, card.id)); // Only pi2.needs changes.
		const deadline = Date.now() + 5_000;
		while ((asking("socket") !== null || asking("device") !== null) && Date.now() < deadline) await waitFor(20);
		assert.deepEqual([asking("socket"), asking("device")], [null, null]);
		assert.equal((await read().snapshot(Wakeups, context))?.items[card.wakeupId]?.asking, card.id);

		// The proof of a fresh device read (P5f3d3), with a test-only answered part in place of the one cutover wires.
		const answered: Record<string, unknown>[] = [];
		let deviceAnswerRead: (() => Promise<unknown>) | undefined;
		const unwirePart = wireTeamsPartIn("answered", (_tx, viewer) => viewer === "socket" ? undefined
			: viewer === "device" && deviceAnswerRead !== undefined ? deviceAnswerRead() : answered.map((row) => ({ ...row })));
		// A commit of a document the proof follows that changes no row.
		let touches = 0;
		const touch = () => commit(async (tx) => { (await tx.doc(Agents)).agents[otherLead]!.description = `touched ${++touches}`; });
		const advance = (kind: string, type: "document" | "document.copy" | "entry" = "document") =>
			observer!.advance({ seq: 0, changes: [type === "entry" ? { type, value: { kind } } : { type, record: { kind } }] } as never, context);
		const delivered: (WakeViews | undefined)[] = [];
		const attach = (into: (WakeViews | undefined)[]) => wireWakeupDelivery({ deviceStandingIn: async () => undefined, publish: (view) => { into.push(view); } });
		try {
			await runtime.refresh();
			attach(delivered);
			const empty = delivered.at(-1)!;
			assert.deepEqual(empty.device.projects[projectId]?.answered, [], "no answered history yet");
			assert.ok(proven(empty.device.projects), "the committed device view with no answered history is fresh");
			const listed = await list(device);
			assert.equal(Object.hasOwn(listed, "event"), false);
			assert.ok(proven(listed.projects), "the device read's own object comes out of teams.list's handler, without its event");
			assert.notEqual(listed.projects, empty.device.projects);
			assert.deepEqual(listed.projects, empty.device.projects);

			const direct = (await commit((tx) => wakeViewsIn(tx, now, true)))!;
			const impostors: [string, unknown][] = [
				["the socket's teams.list", (await list()).projects],
				["the Mac's view", direct.mac!.projects],
				["the socket's view", direct.socket.projects],
				["a device read outside the runtime", direct.device.projects],
				["the committed socket view", empty.socket.projects],
				["the committed outer event", empty.device],
				["the answer itself", listed],
				["a wrapper", { projects: listed.projects }],
				["a structured clone", structuredClone(listed.projects)],
				["a JSON copy", JSON.parse(JSON.stringify(listed.projects))],
				["a spread copy", { ...listed.projects }],
				["an object made from it", Object.create(listed.projects)],
				["a proxy of it", new Proxy(listed.projects, {})],
				["one of its rows", listed.projects[projectId]],
				["nothing", undefined], ["null", null], ["text", "projects"],
			];
			for (const [name, value] of impostors) assert.equal(proven(value), false, name);

			await touch();
			assert.equal(proven(empty.device.projects), false, "a commit of pi2.agents makes the committed view stale at once");
			assert.equal(proven(listed.projects), false, "and a device's earlier teams.list answer");
			const reading = list(device);
			await touch();
			assert.equal(proven((await reading).projects), false, "a device read begun before a commit never proves itself");
			const count = delivered.length, told = broadcasts.length;
			const currentProjects = () => runtime.views()?.device.projects;
			await settle(() => proven(currentProjects()), "the same rows read fresh again have proof");
			assert.equal(proven(empty.device.projects), false, "the earlier object stays stale");
			for (const kind of ["pi2.needs", "pi2.library", "pi2.agents", "pi2.teams", "pi2.projects"]) for (const type of ["document", "document.copy"] as const) {
				const before = currentProjects();
				advance(kind, type);
				assert.equal(proven(before), false, `${type} of ${kind} makes it stale at once`);
				await settle(() => proven(currentProjects()), `${type} of ${kind}: recovered on equal rows`);
			}
			for (const [kind, type] of [["pi2.wakeups", "document"], ["pi2.wakes", "document.copy"], ["pi2.wake", "entry"], ["pi2.other", "document"]] as const) {
				advance(kind, type);
				assert.ok(proven(currentProjects()), `${type} of ${kind} leaves it fresh`);
			}
			await waitFor(100);
			assert.equal(delivered.length, count, "with no answered history, recovery publishes nothing");
			assert.equal(broadcasts.length, told, "and broadcasts nothing");

			answered.push({ need: "n-test", kind: "question", question: "Which one?", askedBy: "Worker", lead, answer: "This one", at: now });
			await touch();
			await settle(() => (delivered.at(-1)?.device.projects[projectId]?.answered as unknown[] | undefined)?.length === 1, "answered history reaches the device's delivery");
			const withAnswers = delivered.at(-1)!;
			assert.ok(proven(withAnswers.device.projects));
			assert.equal(proven(empty.device.projects), false, "the view it replaced is not proven again");
			const told2 = broadcasts.length, count2 = delivered.length;
			const attached: (WakeViews | undefined)[] = [];
			advance("pi2.needs");
			attach(attached);
			assert.equal(attached.length, 1);
			assert.equal(attached[0], withAnswers, "a delivery attached while the view is stale is given it");
			assert.equal(proven(withAnswers.device.projects), false, "still stale as it is attached");
			await settle(() => attached.length === 2, "equal rows read fresh again are given to the device's delivery");
			const recovered = attached[1]!;
			assert.deepEqual(recovered, withAnswers, "the same rows in a new committed view");
			assert.ok(proven(recovered.device.projects));
			assert.equal(proven(withAnswers.device.projects), false);
			await waitFor(100);
			assert.equal(attached.length, 2, "once");
			assert.equal(delivered.length, count2, "only the delivery attached now");
			assert.equal(broadcasts.length, told2, "and no shared event is forced");
			const after: (WakeViews | undefined)[] = [];
			attach(after);
			assert.equal(after[0], recovered);
			assert.ok(proven(after[0]!.device.projects), "a delivery attached after recovery is given the proven view");

			fail = true;
			await assert.rejects(list(device), /Could not read the wake-up views/);
			assert.equal(proven(recovered.device.projects), false, "a failed recipient read alone invalidates the cached proof");
			fail = false;
			await runtime.refresh();
			const afterFailedList = after.at(-1)!;
			assert.notEqual(afterFailedList, recovered);
			assert.ok(proven(afterFailedList.device.projects));
			fail = true;
			await runtime.refresh();
			assert.equal(proven(afterFailedList.device.projects), false, "a failed refresh leaves nothing proven");
			await assert.rejects(list(device), /Could not read the wake-up views/);
			fail = false;
			await runtime.refresh();
			const again = after.at(-1)!;
			assert.notEqual(again, afterFailedList);
			assert.ok(proven(again.device.projects), "the next good read is");
			assert.equal(proven(afterFailedList.device.projects), false, "never the view from before the failure");

			// A changing mask can affect a cut without matching anything in the cut itself. No document needs to change.
			const sample = "TangerineFixture", whole = `${"w".repeat(1_993)} ${sample} tail`;
			const cutAnswer = (text: string) => `${text.slice(0, 1_999)}…`;
			const beforeMask = cutAnswer(whole), afterMask = cutAnswer(whole.replace(sample, SECRET_HIDDEN));
			const readAnswer = (projects: Listed["projects"]) => (projects[projectId]?.answered as { answer: string }[] | undefined)?.[0]?.answer;
			let afterProjection: (() => void) | undefined;
			deviceAnswerRead = async () => {
				const answer = cutAnswer(maskForDevice(whole));
				afterProjection?.();
				return [{ ...answered[0], answer }];
			};
			await runtime.refresh();
			const beforeEvent = after.at(-1)!.device.projects, beforeList = (await list(device)).projects;
			assert.equal(readAnswer(beforeEvent), beforeMask);
			assert.equal(readAnswer(beforeList), beforeMask);
			assert.ok(proven(beforeEvent) && proven(beforeList));
			const learn = () => knowSecrets("wakeups-mask-fixture", [sample]);
			learn();
			assert.equal(maskForDevice(beforeMask), beforeMask, "the cut alone cannot be repaired by the new mask");
			const cachedProofs = [proven(beforeEvent), proven(beforeList)];
			const newList = (await list(device)).projects;
			assert.ok(proven(newList));
			assert.equal(readAnswer(newList), afterMask, "a fresh list keeps the masked row");
			await runtime.refresh();
			const newEvent = after.at(-1)!.device.projects;
			assert.ok(proven(newEvent));
			assert.equal(readAnswer(newEvent), afterMask, "a fresh event keeps the masked row");

			forgetEverySecret();
			afterProjection = () => { afterProjection = undefined; learn(); };
			const racingList = (await list(device)).projects;
			const racingProof = proven(racingList);
			forgetEverySecret();
			afterProjection = () => { afterProjection = undefined; learn(); };
			const publishedAt = after.length;
			await runtime.refresh();
			const stalePublications = after.slice(publishedAt).some((view) => view !== undefined && readAnswer(view.device.projects) === beforeMask);
			assert.deepEqual({ cachedProofs, racingProof, stalePublications }, { cachedProofs: [false, false], racingProof: false, stalePublications: false },
				"a mask change invalidates cached and in-flight proofs without publishing the stale refresh");
			assert.equal(proven(newEvent), false, "even returning to the same rules never revives an old proof");
			await settle(() => proven(after.at(-1)?.device.projects), "an equal refresh under the new identity recovers delivery");
			const recoveredMask = after.at(-1)!.device.projects;
			assert.notEqual(recoveredMask, newEvent);
			assert.deepEqual(recoveredMask, newEvent);
			learn();
			assert.ok(proven(recoveredMask), "learning the same source again does not invalidate an unchanged mask");
		} finally {
			forgetEverySecret();
			unwirePart();
			wireWakeupDelivery(original);
		}
		fail = true;
		await runtime.refresh();
		await runtime.refresh();
		assert.equal(pending.size, 1, "one retry replaces the previous timer despite repeated failure");
		const retry = [...pending][0]!;
		assert.deepEqual([retry.delay, retry.unrefd], [60_000, true]);
		assert.equal(runtime.views(), undefined);
		fail = false;
		now += retry.delay;
		// The callback has no waiter; force the refreshed view to differ and wait for the commit-derived publication.
		await commit(async (tx) => { (await tx.doc(Wakes)).woken[ids.current] = [now]; });
		await runtime.refresh();
		fail = true;
		await runtime.refresh();
		const later = [...pending][0]!;
		fail = false;
		const published = new Promise<void>((resolve) => { sawView = resolve; });
		// Change just the clock: this hold's expiry changes what the retry will read.
		now += 3_600_000;
		pending.delete(later);
		later.callback();
		await published;
		assert.equal(runtime.views()?.wakes.leadCounts?.[ids.current]?.thisHour, 0);

		await commit((tx) => teamIn(tx, ids, { removedAt: now }));
		const realCommit = read().commit.bind(read());
		let failedWrites = 0;
		const writeFault = mock.method(read(), "commit", (edit: Parameters<typeof realCommit>[0]) => realCommit(async (tx) => {
			const result = await edit(tx);
			if ((await tx.doc(Teams)).preview?.on === false) { failedWrites++; throw new Error("preview write fault"); }
			return result;
		}, context));
		try {
			await assert.rejects(setPreview(false), /preview write fault/);
			assert.equal(failedWrites, 1, "the preview's own failed write is not retried");
			assert.equal((await read().snapshot(Teams, context))?.preview?.on, true);
			assert.equal(engineLog.some((line) => line.includes("Could not invalidate")), false);
		} finally { writeFault.mock.restore(); }
		fail = true;
		await runtime.refresh();
		assert.equal(pending.size, 1, "a failure still has a retry to clear on off");
		fail = false;
		const beforeOff = await list(device);
		assert.ok(proven(beforeOff.projects), "a device's teams.list just before the preview goes off");
		fail = true;
		await setPreview(false);
		assert.equal(proven(beforeOff.projects), false, "turning the preview off leaves nothing proven");
		assert.equal((await read().snapshot(Teams, context))?.preview?.on, false, "a failed invalidation preparation cannot block off");
		assert.equal(pending.size, 0, "turning off clears the retry");
		assert.equal(runtime.views(), undefined);
		assert.equal(cut.at(-1), undefined);
		assert.equal(engineLog.filter((line) => line === "Could not invalidate wake-ups while turning off the teams preview.").length, 1);
		assert.equal(engineLog.some((line) => line.includes("private")), false);
		await assert.rejects(setPreview(true), /private binding or snapshot diagnostic/);
		assert.equal((await read().snapshot(Teams, context))?.preview?.on, false, "a failed invalidation preparation cannot turn the preview on");
		fail = false;
		assert.equal(proven((await list(device)).projects), false, "with the preview off a device's teams.list is teams' own event");
		await setPreview(true);
		await settle(() => proven(runtime.views()?.device.projects), "the preview on again: a fresh device view");
		const lastList = await list(device);
		assert.ok(proven(lastList.projects));
		const lateRefresh = runtime.refresh(), lateList = list(device);
		observer!.end({ kind: "ended" } as never);
		assert.equal(proven(lastList.projects), false, "the end of the commit observation leaves nothing proven");
		await lateRefresh;
		assert.equal(proven(runtime.views()?.device.projects), false, "a refresh begun before the end never proves its read");
		assert.equal(proven((await lateList).projects), false, "nor a device's teams.list");
		await runtime.refresh();
		assert.equal(proven(runtime.views()?.device.projects), false, "nor a refresh after it, with no commit observed");
		assert.equal(proven((await list(device)).projects), false, "nor a teams.list after it");
		fail = true;
		await runtime.refresh();
		assert.equal(pending.size, 1);
		await runtime.stop();
		assert.equal(pending.size, 0, "stop clears the retry");
		assert.equal(proven(lastList.projects), false);
		console.log("ok  only a fresh device read is proven: stale, copied, Mac, socket, failed, off, ended and in-flight reads are not, and equal rows recover");
	} finally {
		observe.mock.restore();
		await runtime.stop();
		snapshot.mock.restore(); set.mock.restore(); clear.mock.restore();
	}
});
