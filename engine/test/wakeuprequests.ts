import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { SETTINGS_ONLY_IN_THE_APP } from "../src/answers.ts";
import { Needs, needsIn, putNeed, withdrawNeed } from "../src/needs.ts";
import { Projects, PROJECT_ARCHIVED } from "../src/projects.ts";
import { deleteWakeup, saveWakeup, turnOffWakeup, type WakeupSettings, type WakeupRequester } from "../src/wakeuprequests.ts";
import { createWakeRunner, finishRunIn } from "../src/wakeupruns.ts";
import { allowWakeup, defineWakeKind, shownOf, type WakeCard, WakeKindRefusal, Wakeups } from "../src/wakeups.ts";
import { arriveIn, Wakes } from "../src/wakes.ts";
import { lead, otherScope, otherTeamFixture, projectId, projectIn, scope, teamIn, withWakeStore } from "./wakefixtures.ts";
import { Agents } from "../src/state.ts";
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
	await reject(save(), previewOff);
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
	for (const attempt of [() => save({ id, on: true }, realPhone), () => off(id, realPhone), () => del(id, realPhone)]) await unchanged(attempt, previewOff);
	await show(true);
	await restart();
	wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	assert.deepEqual(await save({ ...draft, id }), first);
	assert.deepEqual(await cards(), [a.id]);
	await commit((tx) => teamIn(tx, ids, { removedAt: 2 }));
	for (const team of [scope.team, "absent"]) await unchanged(() => save({ ...edit, team }, realPhone), `Unknown team: ${team}`);
	for (const hiddenId of [id, "absent"]) {
		await unchanged(() => save({ ...edit, ...otherScope, id: hiddenId }, realPhone), unknown(hiddenId));
		await unchanged(() => off(hiddenId, realPhone), unknown(hiddenId));
	}
	await unchanged(() => save(edit), `Unknown team: ${scope.team}`);
	await unchanged(() => off(id), unknown(id));
	await commit((tx) => teamIn(tx, ids));
	const foreign = (project: string) => commit(async (tx) => { (await tx.doc(Agents)).agents[lead]!.projectId = project; });
	await foreign("foreign");
	await unchanged(() => save(edit), `Unknown team: ${scope.team}`);
	await unchanged(() => del(id), unknown(id));
	await foreign(projectId);
	const blocked = { ...mac, device: { standingIn: () => "Device no longer stands.", seesIn: () => assert.fail("lookup before standing") } };
	for (const attempt of [() => save(edit, blocked), () => off(id, blocked), () => del(id, blocked)]) await unchanged(attempt, "Device no longer stands.");
	await unchanged(() => save({ ...edit, projectId: "wrong-project" }, realPhone), `Unknown team: ${scope.team}`);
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
	assert.deepEqual(reads, ["person", "standing", "team", "wake-up", "person", "standing", "team", "wake-up"]);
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
