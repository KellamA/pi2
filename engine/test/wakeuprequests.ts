import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc, defineDoc, type ConversationId } from "@earendil-works/pi-durable";
import { SETTINGS_ONLY_IN_THE_APP } from "../src/answers.ts";
import { wireDefaultModel } from "../src/defaultmodel.ts";
import { Needs, needsIn, putNeed, withdrawNeed } from "../src/needs.ts";
import { nextInputModelIn } from "../src/followmodel.ts";
import { holdLimitConfirmation, projectLimits, wireProjectSpend } from "../src/projectlimits.ts";
import { Projects, PROJECT_ARCHIVED, type LimitReading } from "../src/projects.ts";
import { refusal } from "../src/requesterror.ts";
import { deleteWakeup, runWakeupNow, saveWakeup, turnOffWakeup, type WakeupSettings, type WakeupRequester, type WakeupNow } from "../src/wakeuprequests.ts";
import { createWakeRunner, finishRunIn } from "../src/wakeupruns.ts";
import { allowWakeup, askWakeupIn, defineWakeKind, saveWakeupIn, shownOf, type WakeCard, WakeKindRefusal, Wakeups } from "../src/wakeups.ts";
import { arriveIn, WAKES_PER_HOUR, Wakes } from "../src/wakes.ts";
import { lead, otherLead, otherScope, otherTeamFixture, projectId, projectIn, scope, teamIn, withWakeStore } from "./wakefixtures.ts";
import { Agents, Library } from "../src/state.ts";
import { deviceSeesIn, putTeam, Teams, wireWakeupTeam } from "../src/teams.ts";
import { wireUsage } from "../src/usage.ts";

const draft = { ...scope, title: "private title", words: "private words", kind: "tool", spec: { arguments: { private: [1, 2] } }, every: 5, tell: "fired", on: true };
const invalid = "This wake-up's settings are not valid.", previewOff = "Teams are off. Turn on the teams preview in Settings first.";
const checkRefusal = "Choose a check that fits this team's settings.", bindRefusal = "Choose a tool the lead can use.";
const privateMarker = "PRIVATE_DIAGNOSTIC_MARKER";
const unknown = (id: string) => `Unknown wake-up: ${id}`;
const mac = { provePerson: () => true };
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((yes) => { resolve = yes; });
	return { promise, resolve };
}
let binding = "original", invalidSpec = false, entered = deferred<AbortSignal>(), released = deferred<void>();
let checkProblem: Error | undefined, bindingProblem: Error | undefined;
const kind: Parameters<typeof defineWakeKind>[1] = {
	isCheck: true, carriesOutsideText: true,
	check: async () => { if (checkProblem) throw checkProblem; if (invalidSpec) throw new Error(JSON.stringify(draft)); },
	binding: async () => { if (bindingProblem) throw bindingProblem; return { digest: binding, handle: null }; },
	run: async (_ticket, _bound, signal) => {
		entered.resolve(signal);
		signal.addEventListener("abort", () => released.resolve(), { once: true });
		await released.promise;
		return { found: ["cancelled result"] };
	},
};
defineWakeKind("tool", kind);
defineWakeKind("command", kind);
defineWakeKind("work", { ...kind, isCheck: false, carriesOutsideText: false });
wireWakeupTeam(async (id, tx) => tx === undefined ? undefined : (await tx.doc(Wakeups)).items[id]?.team);

await withWakeStore(async ({ commit, read, restart, preview }) => {
	const ids = await commit(projectIn);
	const snapshot = () => read().snapshot(Wakeups, context);
	const row = async (id: string) => (await snapshot())!.items[id];
	const cards = () => commit(async (tx) => Object.keys((await needsIn(tx)).items));
	const wakes = () => read().snapshot(Wakes, context);
	const queue = async () => (await wakes())?.arrived[ids.current]?.map((item) => item.key) ?? [];
	const runner = createWakeRunner({ commit, snapshot: (doc) => read().snapshot(doc, context) }, assert.fail, finishRunIn);
	let written!: WakeCard, afterCard: (() => void) | undefined, failCard = false;
	const deps: WakeupSettings = { ...runner, async putCardIn(tx, wake, target) {
		const need = await putNeed(tx, { kind: "question", projectId, conversationId: target.conversationId, callId: null, question: JSON.stringify(wake.spec) });
		written = { projectId: wake.projectId, team: wake.team, id: need.id, wakeupId: wake.id, lead: target.lead, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding };
		afterCard?.();
		return failCard ? { ...written, revision: 0 } : written;
	} };
	const save = (wakeup: object = draft, who: WakeupRequester = mac) => saveWakeup(deps, who, { wakeup });
	const off = (id: string, who: WakeupRequester = mac) => turnOffWakeup(deps, who, { id });
	const del = (id: string, who: WakeupRequester = mac) => deleteWakeup(deps, who, { id });
	const reject = (call: Promise<unknown>, message: string) => assert.rejects(call, { message });
	const state = () => Promise.all([snapshot(), read().snapshot(Needs, context), wakes()]);
	async function unchanged(call: () => Promise<unknown>, message: string) {
		const before = await state();
		await assert.rejects(call, (error: Error) => {
			assert.equal(error.message, message);
			assert.doesNotMatch(String(error.stack), new RegExp(privateMarker));
			return true;
		});
		assert.deepEqual(await state(), before);
	}
	const allow = (card: WakeCard) => commit(async (tx) => {
		if (!await allowWakeup(tx, card.wakeupId, card, card.revision)) return false;
		assert.ok(await withdrawNeed(tx, card.id));
		return true;
	});
	let sees = true, denial: string | undefined;
	const phone = { ...mac, device: { standingIn: () => denial, seesIn: (_tx, target) => "team" in target || sees } } satisfies WakeupRequester;
	const realPhone = { ...mac, device: { standingIn: () => undefined, seesIn: deviceSeesIn } };
	const show = (on: boolean) => commit(async (tx) => { (await tx.doc(Teams)).preview = { on, at: 1 }; });
	await reject(save(), `Unknown team: ${scope.team}`);
	await preview();
	await commit(async (tx) => { await teamIn(tx, ids, { paused: { at: 1, by: "person" } }); await putTeam(tx, otherTeamFixture(ids)); });
	const script = { provePerson: () => false };
	await reject(save(draft, script), SETTINGS_ONLY_IN_THE_APP);
	await reject(off("u1", script), SETTINGS_ONLY_IN_THE_APP);
	await reject(del("u1", script), SETTINGS_ONLY_IN_THE_APP);
	assert.equal(await snapshot(), undefined);
	for (const [change, message] of [
		[{ team: projectId }, "Wake-ups are for leads: this project's orchestrator has none in this version."],
		[{ team: "absent" }, "Unknown team: absent"],
		[{ title: "" }, "A wake-up's title must be 1 to 200 characters."],
		[{ words: "" }, "What a wake-up tells its lead must be 1 to 20,000 characters."],
		[{ every: 0 }, "every must be a whole number of minutes, 1 to 10,080."],
		[{ tell: "other" }, "tell must be fired or found"],
		[{ tell: "found" }, "pi² cannot yet tell a lead what a check found."],
		[{ kind: "unknown" }, "pi² cannot make this kind of wake-up yet."],
	] as const) await reject(save({ ...draft, ...change }), message);
	invalidSpec = true;
	await reject(save(), invalid);
	invalidSpec = false;
	const first = await save();
	const a = written, id = first.id, edit = { ...draft, id, words: "new words" };
	assert.deepEqual(first, { id, asking: a.id });
	assert.equal(await allow(a), false, "Allow does not pass a paused team");
	assert.deepEqual(await cards(), [a.id]);
	await show(false);
	for (const [who, expected] of [[realPhone, unknown(id)], [mac, previewOff]] as const)
		for (const attempt of [() => save({ id, on: true }, who), () => off(id, who), () => del(id, who)]) await unchanged(attempt, expected);
	await show(true);
	await restart();
	wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	assert.deepEqual(await save({ ...draft, id }), first);
	assert.deepEqual(await cards(), [a.id]);
	await commit((tx) => teamIn(tx, ids, { removedAt: 2 }));
	for (const team of [scope.team, "absent"]) await unchanged(() => save({ ...edit, team }, realPhone), unknown(id));
	for (const hiddenId of [id, "absent"]) {
		await unchanged(() => save({ ...edit, ...otherScope, id: hiddenId }, realPhone), unknown(hiddenId));
		await unchanged(() => off(hiddenId, realPhone), unknown(hiddenId));
	}
	await unchanged(() => save(edit), unknown(id));
	await unchanged(() => off(id), unknown(id));
	await commit((tx) => teamIn(tx, ids));
	const foreign = (project: string) => commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.projectId = project; });
	await foreign("foreign");
	await unchanged(() => save(edit), `Unknown team: ${scope.team}`);
	await unchanged(() => del(id), unknown(id));
	await foreign(projectId);
	const blocked = { ...mac, device: { standingIn: () => "Device no longer stands.", seesIn: () => assert.fail("lookup before standing") } };
	for (const attempt of [() => save(edit, blocked), () => off(id, blocked), () => del(id, blocked)]) await unchanged(attempt, "Device no longer stands.");
	await unchanged(() => save({ ...edit, projectId: "wrong-project" }, realPhone), unknown(id));
	await unchanged(() => save({ ...edit, projectId: "wrong-project", id: "absent" }, realPhone), unknown("absent"));
	await unchanged(() => save({ ...edit, ...otherScope }), unknown(id));
	checkProblem = new WakeKindRefusal(checkRefusal);
	await unchanged(() => save(edit), checkRefusal);
	checkProblem = undefined;
	for (const problem of [new WakeKindRefusal(bindRefusal), new Error(privateMarker)]) {
		const message = problem instanceof WakeKindRefusal ? bindRefusal : invalid;
		bindingProblem = problem;
		await unchanged(() => save(edit), message);
		bindingProblem = undefined;
		afterCard = () => { bindingProblem = problem; };
		await unchanged(() => save(edit), message);
		bindingProblem = undefined; afterCard = undefined;
		afterCard = () => { throw problem; };
		await unchanged(() => save(edit), message);
		afterCard = undefined;
	}
	await reject(save({ id, on: false }), "projectId must be text");
	await reject(save({ id, on: true, allowed: {} }), "wakeup has unexpected fields");
	await reject(save({ id, on: true }), "Only an off command or tool check can be turned on by its id alone.");
	const enqueue = (key: string, ref = id) => commit((tx) => arriveIn(tx, ids.current, { key, kind: "wakeup", ref, label: "test", ended: "fired", text: "test" }));
	await enqueue(`wakeup:${id}:old`);
	await enqueue(`schedule-wake:${id}:keep`);
	const before = await row(id);
	for (const [hook, message] of [[() => { failCard = true; }, invalid], [() => { sees = false; }, unknown(id)], [() => { denial = "Device no longer stands."; }, "Device no longer stands."]] as const) {
		afterCard = hook;
		await reject(save(edit, phone), message);
		assert.deepEqual(await row(id), before, "late refusal rolls back row and card replacement");
		assert.deepEqual(await cards(), [a.id]);
		assert.equal((await queue()).length, 2);
		failCard = false; sees = true; denial = undefined;
	}
	afterCard = undefined;
	let proofs = 0;
	await reject(save(edit, { provePerson: async (tx) => {
		if (++proofs === 2) (await tx.doc(Wakeups)).items[id]!.revision++;
		return true;
	} }), unknown(id));
	assert.deepEqual(await row(id), before);
	assert.deepEqual(await cards(), [a.id]);
	const reads: string[] = [];
	const traced: WakeupRequester = { provePerson: () => { reads.push("person"); return true; }, device: {
		standingIn: () => { reads.push("standing"); return undefined; },
		seesIn: (tx, target) => { reads.push("team" in target ? "team" : "wake-up"); return deviceSeesIn(tx, target); },
	} };
	const replaced = await save(edit, traced), b = written;
	assert.deepEqual(reads, ["person", "standing", "team", "wake-up", "person", "standing", "team", "wake-up", "standing"],
		"the session is still standing after the last visibility read");
	assert.deepEqual(replaced, { id, asking: b.id });
	assert.notEqual(a.id, b.id);
	assert.deepEqual(await cards(), [b.id]);
	assert.deepEqual(await queue(), [`schedule-wake:${id}:keep`]);
	assert.equal(await allow(a), false);
	const now = Date.now;
	Date.now = () => now() + 90_000;
	try {
		const another = await save({ ...draft, kind: "work" });
		const remaining = [`schedule-wake:${id}:keep`, `wakeup:${another.id}:keep`];
		await enqueue(remaining[1]!, another.id);
		const dropped = `wakeup:${id}:off`;
		await enqueue(dropped);
		const old = (await row(id))!;
		assert.deepEqual(await off(id), {});
		assert.deepEqual(await queue(), remaining, "turn-off discards its own queued find before delete");
		assert.deepEqual(Object.keys((await wakes())!.seen), [`wakeup:${id}:old`, ...remaining, dropped]);
		assert.deepEqual(await cards(), []);
		assert.equal(await allow(b), false);
		const disabled = (await row(id))!;
		assert.equal(disabled.on, false);
		assert.equal(disabled.allowed, null);
		assert.equal(disabled.revision, old.revision + 1);
		assert.equal(disabled.generation, old.generation + 1);
		for (const who of [mac, phone]) {
			binding = "drift";
			await reject(save({ id, on: true }, who), "The tool or its configured server changed: allow it again.");
			assert.deepEqual(await row(id), disabled);
		}
		binding = "original";
		const enabled = await save({ id, on: true }, phone), c = written;
		assert.deepEqual(enabled, { id, asking: c.id });
		assert.equal((await row(id))!.revision, disabled!.revision + 1);
		assert.equal((await row(id))!.allowed, null);
		assert.deepEqual((await row(id))!.spec, draft.spec);
		const displayed = await commit(async (tx) => {
			const need = (await needsIn(tx)).items[c.id];
			return need?.kind === "question" && need.question;
		});
		assert.equal(displayed, JSON.stringify(draft.spec));
		assert.equal(await allow(b), false);
		assert.deepEqual(await runner.reserve({ ...scope, id, revision: c.revision }), { ok: false, why: "asking" });
		assert.equal(await allow(c), true);
		const approved = await row(id);
		assert.deepEqual(await save(edit), { id, asking: null });
		assert.deepEqual(await row(id), approved, "no-op does not revoke an existing approval");
		for (const narrow of [off, del]) {
			const ready = await runner.reserve({ ...scope, id, revision: (await row(id))!.revision });
			assert.ok(ready.ok);
			entered = deferred<AbortSignal>();
			released = deferred<void>();
			const done = runner.dispatch(ready.ticket);
			const signal = await Promise.race([entered.promise, done.then(() => assert.fail("run did not start"))]);
			try {
				const find = `wakeup:${id}:narrow:${narrow === off}`;
				await enqueue(find);
				let visits = 0, standing = 0;
				await unchanged(() => narrow(id, { ...mac, device: { ...phone.device, seesIn: () => ++visits === 1 } }), unknown(id));
				visits = 0;
				await unchanged(() => narrow(id, { ...mac, device: {
					standingIn: async () => ++standing === 2 ? "Device no longer stands." : undefined,
					seesIn: (tx, target) => { visits++; return deviceSeesIn(tx, target); },
				} }), "Device no longer stands.");
				assert.equal(visits, 1, "late standing denies before the last visibility lookup");
				let proofs = 0;
				await unchanged(() => narrow(id, { provePerson: async (tx) => {
					if (++proofs === 2) (await tx.doc(Wakeups)).items[id]!.revision++;
					return true;
				} }), unknown(id));
				assert.equal(signal.aborted, false);
				const seen = (await wakes())!.seen;
				assert.deepEqual(await narrow(id), {});
				assert.deepEqual(await queue(), remaining);
				assert.deepEqual((await wakes())!.seen, seen);
				assert.equal(signal.aborted, true);
			} finally { released.resolve(); await done; }
			if (narrow === off) { await save({ id, on: true }); assert.ok(await allow(written)); }
		}
		const waiting = await save();
		await commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.archivedAt = Date.now(); });
		await reject(del(waiting.id), PROJECT_ARCHIVED);
		await commit(async (tx) => { delete (await tx.doc(Projects)).projects[projectId]!.archivedAt; });
		assert.deepEqual(await del(waiting.id), {});
		assert.deepEqual(await cards(), []);
		await restart();
		assert.equal(await row(id), undefined);
		assert.deepEqual(await queue(), remaining);
	} finally { Date.now = now; }
	const command = await save({ ...draft, kind: "command", on: false });
	const turnOn = () => save({ id: command.id, on: true }, realPhone);
	const commandRefusal = "This check no longer fits its folder or variables: edit it, then allow it again.";
	invalidSpec = true;
	await unchanged(turnOn, commandRefusal);
	invalidSpec = false;
	bindingProblem = new WakeKindRefusal(bindRefusal);
	await unchanged(turnOn, commandRefusal);
	bindingProblem = undefined;
	afterCard = () => { throw new Error(privateMarker); };
	await unchanged(turnOn, commandRefusal);
	afterCard = undefined;
	const commandOff = (await row(command.id))!;
	assert.deepEqual(await turnOn(), { id: command.id, asking: written.id });
	const commandOn = (await row(command.id))!;
	assert.deepEqual(commandOn.spec, commandOff.spec);
	assert.equal(commandOn.revision, commandOff.revision + 1);
	assert.equal(commandOn.on, true);
	assert.equal(commandOn.allowed, null);
	const work = await save({ ...draft, kind: "work" });
	assert.equal(work.asking, null);
	assert.ok((await row(work.id))!.allowed);
	await off(work.id);
	await reject(save({ id: work.id, on: true }), "Only an off command or tool check can be turned on by its id alone.");
	sees = false;
	for (const id of [work.id, "absent"]) {
		await reject(del(id, phone), unknown(id));
		await reject(save({ id, on: true }, phone), unknown(id));
	}
	console.log("ok  unwired wake-up settings, cards, commit checks, cancellation and restart");
});

const Slots = defineDoc<{ items: Record<string, { phase: string }> }>({
	kind: "pi2.wakeRunSlots", scope: "session", version: 1, initial: () => ({ items: {} }), checkpointWhen: () => true,
});
const offMessage = "Turn this wake-up on first: it is off.";
const changed = "This wake-up has changed since it was allowed: allow it again.";
const running = "This wake-up is running now.", unavailable = "This wake-up cannot be run now.";
const paused = "Resume this team first: it is paused.";
const budget = "Today's budget of $0.00 is used up.";
const past = (max: number) => `Past the project's limit: the project has spent $10.00 today, reaching its daily limit of $${max.toFixed(2)}. Work already running carries on.`;

/**
 * Run Now confirms the project's spend for the Mac's local day (projects.md 8.3), so a reading and a run either side of
 * midnight are two decisions. Each test runs on a clock that starts at tomorrow's local noon, always ahead of the wall
 * clock, and moves with it, so its same-day checks never meet midnight by chance (#1704); `at` and `by` move it on purpose.
 */
function noonClock() {
	const real = Date.now.bind(Date), noon = new Date(real());
	noon.setDate(noon.getDate() + 1); noon.setHours(12, 0, 0, 0);
	let offset = +noon - real();
	const mocked = mock.method(Date, "now", () => real() + offset);
	return { at: (time: number) => { offset = time - real(); }, by: (ms: number) => { offset += ms; }, restore: () => mocked.mock.restore() };
}

function runNowTest(name: string, check: (f: Awaited<ReturnType<typeof nowFixture>>, clock: ReturnType<typeof noonClock>) => Promise<void>) {
	return test(name, async () => {
		const clock = noonClock();
		try { await withWakeStore(async (store) => { await check(await nowFixture(store), clock); }); }
		finally { clock.restore(); }
	});
}

let testKind = 0;
async function nowFixture({ commit, read, restart, preview }: Parameters<Parameters<typeof withWakeStore>[0]>[0]) {
	const ids = await commit(projectIn);
	await preview();
	await commit(async (tx) => { await teamIn(tx, ids); await tx.doc(Wakes); });
	const settings: { dailyBudget?: number } = {};
	const wire = () => wireUsage({ harness: read(), context, settings, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	wire(); wireProjectSpend(async () => 10);
	let calls = 0, finds: string[] = [], hold: Promise<void> | undefined;
	let digest = "bound", broken = false, failure = false;
	let rollback: "reserve" | "complete" | undefined, staged = false, notifications = 0;
	const logs: string[] = [];
	let started = deferred<void>();
	const kindId = `run-now-${++testKind}`;
	defineWakeKind(kindId, { ...kind, isCheck: true,
		binding: async () => { if (broken) throw new Error(privateMarker); return { digest, handle: null }; },
		run: async () => { calls++; started.resolve(); await hold; return failure ? { failed: "Fixed kind reason." } : { found: finds }; },
	});
	const make = () => commit((tx) => saveWakeupIn(tx, { ...draft, kind: kindId, spec: {}, tell: "fired" }));
	const saved = await make();
	const { id } = saved.wakeup;
	const change = (fn: (wake: typeof saved.wakeup) => void) => commit(async (tx) => fn((await tx.doc(Wakeups)).items[id]!));
	const snapshot = () => read().snapshot(Wakeups, context);
	const row = async () => (await snapshot())!.items[id]!;
	const approve = async (id = saved.wakeup.id) => {
		const wake = (await snapshot())!.items[id]!;
		const card = { ...scope, id: "card", wakeupId: id, lead, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding };
		await commit(async (tx) => {
			assert.ok(await askWakeupIn(tx, id, card, card.revision));
			assert.ok(await allowWakeup(tx, id, card, card.revision));
		});
	};
	const runner = createWakeRunner({ snapshot: (doc) => read().snapshot(doc, context), commit: (fn) => commit(async (tx) => {
		const result = await fn(tx);
		const fail = rollback === "reserve" ? result && typeof result === "object" && "ticket" in result : rollback === "complete" && staged;
		staged = false;
		if (fail) { rollback = undefined; throw new Error("test rollback"); }
		return result;
	}) }, (line) => logs.push(line), async (...args) => {
		const result = await finishRunIn(...args);
		staged = result !== undefined;
		return result?.notify ? { ...result, notify: () => { notifications++; } } : result;
	});
	const deps: WakeupNow = { ...runner, commit, holdLimitConfirmation, nextInputModelIn, overBudget: () => settings.dailyBudget === 0 ? budget : undefined };
	const run = (params: Record<string, unknown> = {}, who: WakeupRequester = mac) => runWakeupNow(deps, who, { id, ...params });
	const slots = () => read().snapshot(Slots, context);
	const wakes = () => read().snapshot(Wakes, context);
	const denied = async (message: string, params?: Record<string, unknown>, who?: WakeupRequester, drift = false) => {
		const before = await Promise.all([snapshot(), slots(), wakes(), calls]);
		await assert.rejects(async () => run(params, who), (error) => {
			assert.deepEqual(refusal(error), { error: message }); return true;
		});
		assert.deepEqual(await Promise.all([drift ? before[0] : snapshot(), slots(), wakes(), calls]), before);
	};
	const limit = async (confirmLimit?: string, max = 5, id = saved.wakeup.id) => {
		const before = await Promise.all([snapshot(), slots(), wakes(), calls]);
		let reading!: LimitReading;
		await assert.rejects(async () => run({ id, ...(confirmLimit === undefined ? {} : { confirmLimit }) }), (error) => {
			const envelope = refusal(error);
			reading = envelope.data?.limit as LimitReading;
			assert.deepEqual(envelope, { error: past(max), data: { limit: reading } });
			assert.equal(typeof reading?.id, "string"); assert.equal(reading.max, max);
			return true;
		});
		assert.deepEqual(await Promise.all([snapshot(), slots(), wakes(), calls]), before);
		return reading.id;
	};
	const spend = (max: number) => commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = max; });
	wireDefaultModel({ settings: {}, saveSettings() {}, providers: { models: { getModel: () => ({}) } } as never,
		host: {} as never, log() {}, followersChanged() {} });
	await commit(async (tx) => { (await tx.doc(AgentDoc, ids.current as unknown as ConversationId)).model = { provider: "demo", modelId: "stored" }; });
	const model = (id: string, provider = "demo", agent = lead) => commit(async (tx) => { (await tx.doc(Agents)).agents[agent]!.model = { provider, modelId: id }; });
	return { id, ids, run, denied, limit, change, approve, row, deps, runner, spend, model, settings, commit, wakes, slots, make, logs,
		notifications: () => notifications, rollback: (point: typeof rollback) => { rollback = point; }, failKind: () => { failure = true; },
		restart: async () => { await restart(); wire(); await runner.recover(); },
		target: (extra?: Parameters<typeof teamIn>[2]) => commit((tx) => teamIn(tx, ids, extra)),
		bind: (value: string) => { digest = value; }, broken: (value: boolean) => { broken = value; },
		setResult: (value: string[], until?: Promise<void>) => { finds = value; hold = until; started = deferred(); return started.promise; } };
}

await runNowTest("Run Now validates shape and does not disclose a missing or hidden wake-up", async (f) => {
	await f.denied("id must be text", { id: 1 });
	await f.denied("confirmLimit must be the id of the limit reading", { confirmLimit: null });
	await f.denied("wakeups.runNow has unexpected fields", { person: true });
	const hidden = { ...mac, device: { standingIn: () => undefined, seesIn: (_tx: unknown, target: object) => !("team" in target) } };
	const revoked = { ...mac, device: { standingIn: () => "Device no longer stands.", seesIn: () => assert.fail("visibility before standing") } };
	for (const who of [mac, { provePerson: () => false }, hidden, revoked]) await f.denied(unknown("absent"), { id: "absent" }, who);
	for (const who of [{ provePerson: () => false }, hidden, revoked]) await f.denied(unknown(f.id), {}, who);
	await f.approve();
	await f.commit(async (tx) => { (await tx.doc(Teams)).preview = { on: false, at: 1 }; });
	await f.denied(previewOff);
});

await runNowTest("Run Now refusals precede spending or reserving", async (f) => {
	await f.spend(5);
	await f.denied(offMessage);
	await f.change((wake) => { wake.asking = "card"; });
	await f.denied("Allow this wake-up first: its card is under Needs you.");
	await f.change((wake) => { wake.asking = null; });
	await f.approve();
	const confirmLimit = await f.limit();
	await f.target({ paused: { at: 1, by: "person" } });
	await f.denied(paused, { confirmLimit });
	await f.target({ removedAt: 1 });
	await f.denied(unknown(f.id), { confirmLimit });
	await f.target();
	f.settings.dailyBudget = 0;
	await f.denied(`${budget} Raise it in Usage to carry on.`, { confirmLimit });
	delete f.settings.dailyBudget;
	f.broken(true);
	await f.denied(unavailable, { confirmLimit });
	f.broken(false);
	const phone = { ...mac, device: { standingIn: () => undefined, seesIn: deviceSeesIn } };
	assert.deepEqual(await f.run({ confirmLimit }, phone), { ran: true, found: 0 }, "refusals kept the token unspent");
	await f.limit(confirmLimit);
	f.bind("drifted");
	await f.denied(changed, {}, mac, true);
	assert.equal((await f.row()).offBecause, changed);
});

await runNowTest("Run Now binds a confirmation to the approved revision, shown, binding, next model and conversation", async (f) => {
	await f.approve(); await f.model("one"); await f.spend(5);
	const token = await f.limit();
	await f.model("two"); await f.limit(token); await f.model("one");
	await f.target({ conversation: f.ids.earlier, earlier: [f.ids.current] }); await f.limit(token); await f.target();
	await f.change((wake) => { wake.revision++; wake.allowed!.revision++; });
	await f.limit(token);
	await f.change((wake) => { wake.revision--; wake.allowed!.revision--; });
	await f.change((wake) => { wake.words = "reapproved words"; wake.allowed!.shown = shownOf(wake); });
	await f.limit(token);
	await f.change((wake) => { wake.words = draft.words; wake.allowed!.shown = shownOf(wake); wake.allowed!.binding = "rebound"; });
	f.bind("rebound"); await f.limit(token);
	f.bind("bound"); await f.change((wake) => { wake.allowed!.binding = "bound"; });
	assert.deepEqual(await f.run({ confirmLimit: token }), { ran: true, found: 0 }, "mismatches did not consume the original token");
});

await runNowTest("Run Now fences stale revision and rechecks authority, identity and coverage at claim", async (f) => {
	await f.approve(); await f.model("one"); await f.spend(5);
	const token = await f.limit();
	f.deps.reserve = async (request) => { await f.change((wake) => { wake.revision++; wake.allowed!.revision++; }); return f.runner.reserve(request); };
	await assert.rejects(f.run({ confirmLimit: token }), { message: changed });
	assert.equal(await f.slots(), undefined);
	f.deps.reserve = f.runner.reserve;
	await f.change((wake) => { wake.revision--; wake.allowed!.revision--; });
	let sees = true;
	const phone = { ...mac, device: { standingIn: () => undefined, seesIn: () => sees } };
	f.deps.dispatch = async (ticket) => { sees = false; return f.runner.dispatch(ticket); };
	await assert.rejects(f.run({ confirmLimit: token }, phone), { message: unknown(f.id) });
	assert.deepEqual((await f.slots())?.items, {});
	const second = await f.limit(token);
	f.deps.dispatch = async (ticket) => { await f.model("two"); return f.runner.dispatch(ticket); };
	await assert.rejects(f.run({ confirmLimit: second }), { message: changed });
	await f.model("one");
	const third = await f.limit();
	f.deps.dispatch = async (ticket) => { await f.spend(4); return f.runner.dispatch(ticket); };
	assert.equal((await f.row()).lastRun, null);
	let retry!: string;
	await assert.rejects(f.run({ confirmLimit: third }), (error) => {
		const answer = refusal(error); assert.equal(answer.error, past(4)); retry = (answer.data?.limit as LimitReading).id; return true;
	});
	assert.deepEqual((await f.slots())?.items, {});
	assert.equal((await f.row()).lastRun, null);
	f.deps.dispatch = f.runner.dispatch;
	assert.deepEqual(await f.run({ confirmLimit: retry }), { ran: true, found: 0 });
});

await runNowTest("Run Now waits for its committed count and carries only confirmed readings", async (f, clock) => {
	await f.approve(); await f.spend(5);
	const token = await f.limit(), release = deferred<void>();
	const started = f.setResult(["first", "second", "third"], release.promise);
	let settled = false;
	clock.by(90_000);
	const done = f.run({ confirmLimit: token }).finally(() => { settled = true; });
	try {
		await Promise.race([started, done.then(() => assert.fail("did not wait for the kind"))]);
		assert.equal(settled, false);
		assert.equal((await f.row()).lastRun, null);
		await f.denied(running, { confirmLimit: token });
	} finally { release.resolve(); clock.by(-90_000); await done; }
	assert.deepEqual(await done, { ran: true, found: 3 });
	await f.restart();
	assert.equal((await f.row()).lastRun?.outcome, "found");
	const item = (await f.wakes())!.arrived[f.ids.current]![0]!;
	assert.deepEqual(item.confirmed?.map(({ id, max }) => ({ id, max })), [{ id: token, max: 5 }]);
	assert.equal(item.person, undefined);
	assert.equal(item.text, draft.words);

	const another = await f.limit(), discard = deferred<void>();
	const invoked = f.setResult(["not recorded"], discard.promise);
	const refused = assert.rejects(f.run({ confirmLimit: another }), { message: unavailable });
	try {
		await Promise.race([invoked, refused.then(() => assert.fail("run refused before invocation"))]);
		await f.change((wake) => { wake.generation++; });
	} finally { discard.resolve(); await refused; }
	assert.deepEqual((await f.wakes())!.arrived[f.ids.current], [item]);
});

await runNowTest("Run Now's confirmation of a day's spend covers that day up to midnight, and not after", async (f, clock) => {
	await f.approve(); await f.spend(5);
	const midnight = new Date(Date.now()).setHours(24, 0, 0, 0);
	clock.at(midnight - 60_000);
	const late = await f.limit();
	clock.at(midnight - 30_000);
	assert.deepEqual(await f.run({ confirmLimit: late }), { ran: true, found: 0 }, "the same day, half a minute later");
	const before = await f.limit();
	clock.at(midnight + 30_000);
	const after = await f.limit(before);
	assert.notEqual(after, before, "the day after midnight is a new decision, with a reading of its own");
	assert.deepEqual(await f.run({ confirmLimit: after }), { ran: true, found: 0 });
});

await runNowTest("Run Now refuses at the hourly cap or on a hidden entry without spending", async (f) => {
	await f.approve(); await f.spend(5);
	const confirmLimit = await f.limit();
	await f.denied(unknown(f.id), { confirmLimit }, { ...mac, device: { standingIn: () => undefined, seesIn: () => false } });
	const fill = (count: number) => f.commit(async (tx) => { (await tx.doc(Wakes)).woken[f.ids.current] = Array(count).fill(Date.now()); });
	await fill(WAKES_PER_HOUR);
	await f.denied("This lead has been woken 30 times this hour. Try again later.", { confirmLimit });
	await fill(WAKES_PER_HOUR - 1);
	assert.deepEqual(await f.run({ confirmLimit }), { ran: true, found: 0 });
});

await runNowTest("Run Now binds the wake-up, lead and provider independently", async (f) => {
	await f.approve(); await f.spend(5); await f.model("same");
	const token = await f.limit(), other = (await f.make()).wakeup.id;
	await f.approve(other); await f.limit(token, 5, other);
	await f.model("same", "another-provider"); await f.limit(token); await f.model("same");
	await f.model("same", "demo", otherLead);
	const swap = (agentId: string) => f.commit(async (tx) => {
		(await tx.doc(Library)).conversations[f.ids.current]!.agentId = agentId;
		await teamIn(tx, f.ids, { lead: agentId });
	});
	await swap(otherLead); await f.limit(token); await swap(lead);
	assert.deepEqual(await f.run({ confirmLimit: token }), { ran: true, found: 0 });
});

for (const changed of ["proof", "device standing", "budget"] as const) await runNowTest(`Run Now rechecks ${changed} after awaited claim work`, async (f) => {
	await f.approve(); await f.spend(5);
	const confirmLimit = await f.limit();
	let claim = false, lost = false;
	f.deps.dispatch = async (...args) => { claim = true; return f.runner.dispatch(...args); };
	const who = { provePerson: () => !lost || changed !== "proof", device: {
		standingIn: () => lost && changed === "device standing" ? "revoked" : undefined, seesIn: () => true,
	} };
	f.deps.holdLimitConfirmation = async (...args) => {
		const held = await holdLimitConfirmation(...args);
		if (claim) { lost = true; if (changed === "budget") f.settings.dailyBudget = 0; }
		return held;
	};
	await assert.rejects(f.run({ confirmLimit }, who), { message: changed === "budget" ? `${budget} Raise it in Usage to carry on.` : unknown(f.id) });
	assert.equal((await f.row()).lastRun, null);
	assert.deepEqual((await f.slots())?.items, {});
});

await runNowTest("Run Now reports a deleted reservation as unknown", async (f) => {
	await f.approve();
	f.deps.dispatch = async (...args) => {
		await f.runner.changeAndCancel(async (tx) => { delete (await tx.doc(Wakeups)).items[f.id]; });
		return f.runner.dispatch(...args);
	};
	await assert.rejects(f.run(), { message: unknown(f.id) });
	assert.deepEqual((await f.slots())?.items, {});
});

await runNowTest("Run Now rolls back its reserve token and its completion, and records a kind failure as zero", async (f) => {
	await f.approve(); await f.spend(5);
	const confirmLimit = await f.limit();
	f.rollback("reserve");
	await f.denied(unavailable, { confirmLimit });
	await f.change((wake) => { wake.heldDue = 1; });
	const { heldDue: _, ...before } = await f.row();
	f.setResult(["uncommitted"]); f.rollback("complete");
	await assert.rejects(f.run({ confirmLimit }), { message: unavailable });
	const at = (await f.row()).lastRun!.at;
	assert.deepEqual(await f.row(), { ...before, lastRun: { at, why: "The check could not finish.", outcome: "failed" },
		nextRunAt: at + before.every * 60_000, failures: before.failures + 1 });
	assert.equal(f.notifications(), 0);
	assert.deepEqual((await f.wakes())!.arrived, {});
	f.failKind();
	assert.deepEqual(await f.run({ confirmLimit: await f.limit() }), { ran: true, found: 0 });
	assert.equal((await f.row()).lastRun?.outcome, "failed");
	assert.equal(f.notifications(), 0);
	assert.deepEqual(f.logs, [`Wake-up ${f.id} could not be checked.`, `Wake-up ${f.id} could not record its run.`]);
});

await runNowTest("Run Now stop during admission leaves no slot and releases the held token", async (f) => {
	await f.approve(); await f.spend(5);
	const confirmLimit = await f.limit();
	let stopped!: Promise<void>;
	f.deps.holdLimitConfirmation = async (...args) => {
		const held = await holdLimitConfirmation(...args);
		stopped = f.runner.stop();
		return held;
	};
	await assert.rejects(f.run({ confirmLimit }), { message: unavailable });
	await stopped;
	assert.deepEqual((await f.slots())?.items ?? {}, {});
	assert.equal((await f.row()).lastRun, null);
	Object.assign(f.deps, createWakeRunner({ commit: f.commit, snapshot: async () => undefined }, assert.fail, finishRunIn), { holdLimitConfirmation });
	assert.deepEqual(await f.run({ confirmLimit }), { ran: true, found: 0 });
});

await runNowTest("A claim retry keeps an already covered plan limit", async (f) => {
	await f.approve(); await f.model("one"); await f.spend(5);
	projectLimits({ features: [{ planLimits: () => [{ id: "demo", name: "Stand-in", plan: null, reports: "usage",
		fetchedAt: Date.now(), windows: [{ id: "weekly", label: "This week", usedPercent: 90, resetsAt: null }] }] }] } as never, {} as never);
	await f.commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.planShare = 80; });
	const reading = async (run: Promise<unknown>, kind: string, max: number) => {
		let got!: LimitReading;
		await assert.rejects(run, (error) => {
			got = refusal(error).data?.limit as LimitReading;
			assert.equal(got?.limit, kind); assert.equal(got.max, max); return true;
		});
		return got.id;
	};
	const plan = await reading(f.run(), "planShare", 80);
	const both = await reading(f.run({ confirmLimit: plan }), "dailySpend", 5);
	f.deps.dispatch = async (...args) => { await f.spend(4); return f.runner.dispatch(...args); };
	const retry = await reading(f.run({ confirmLimit: both }), "dailySpend", 4);
	f.deps.dispatch = f.runner.dispatch;
	assert.deepEqual(await f.run({ confirmLimit: retry }), { ran: true, found: 0 });
});
