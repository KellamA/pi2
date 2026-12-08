import assert from "node:assert/strict";
import { mock } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import { wireProjectSpend } from "../src/projectlimits.ts";
import { Projects } from "../src/projects.ts";
import { Teams } from "../src/teams.ts";
import { wireUsage } from "../src/usage.ts";
import { createWakeRunner, invalidateWakeRunsIn, type FindResult, type RunOutcome, type RunTicket, type RunRequest } from "../src/wakeupruns.ts";
import { allowWakeup, askWakeupIn, defineWakeKind, deleteWakeupIn, saveWakeupIn, shownOf, Wakeups } from "../src/wakeups.ts";
import { lead, otherScope, projectId, projectIn, scope, teamIn, withWakeStore } from "./wakefixtures.ts";

const Slots = defineDoc<{ items: Record<string, { owner: string; ticket: RunTicket; phase: string }> }>({
	kind: "pi2.wakeRunSlots", scope: "session", version: 1, initial: () => ({ items: {} }), checkpointWhen: () => true,
});
const draft = { ...scope, title: "Look", words: "Look", kind: "runner-test", spec: {}, every: 1, tell: "fired", on: true } as const;
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

await withWakeStore(async ({ commit, read, restart, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	await commit((tx) => teamIn(tx, ids));
	const settings: { dailyBudget?: number } = {};
	wireUsage({ harness: read(), context, settings, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	wireProjectSpend(async () => 10);
	let digest = "bound", handle = {}, broken: "check" | "binding" | undefined, inside = false, calls = 0;
	let afterCommit: (() => void) | undefined, failCommit = false, failCompletion: "once" | "twice" | undefined;
	let entered = deferred<AbortSignal>(), result = deferred<FindResult>();
	result.resolve({ found: [] }); // An accidentally dispatched negative case must fail, not hang.
	let usedHandle: unknown;
	defineWakeKind(draft.kind, {
		isCheck: true, carriesOutsideText: true,
		check: async (tx) => {
			if (broken !== "check") return;
			Object.values((await tx.doc(Wakeups)).items)[0]!.words = "staged by check";
			throw new Error("private validation");
		},
		binding: async () => { if (broken === "binding") throw new Error("private binding"); return { digest, handle }; },
		run: async (_ticket, bound, signal) => {
			assert.equal(inside, false, "kind called in a commit");
			calls++; usedHandle = bound.handle; entered.resolve(signal);
			return result.promise;
		},
	});
	const outcomes: [string, RunOutcome][] = [], logs: string[] = [];
	const runner = () => createWakeRunner({ snapshot: (token) => read().snapshot(token, context), async commit(fn) {
		const value = await commit(async (tx) => {
			inside = true;
			try {
				const value = await fn(tx);
				if (failCommit) { failCommit = false; throw new Error("private store fault"); }
				return value;
			} finally { inside = false; }
		});
		afterCommit?.();
		return value;
	} }, (line) => logs.push(line), async (_tx, ticket, outcome) => {
		if (failCompletion) {
			failCommit = failCompletion === "twice"; failCompletion = undefined;
			throw new Error("private completion fault");
		}
		outcomes.push([ticket.runId, outcome]);
	});
	let r = runner();
	const slots = () => read().snapshot(Slots, context);
	const stored = () => read().snapshot(Wakeups, context);
	const { wakeup: first } = await commit((tx) => saveWakeupIn(tx, draft));
	const req = { ...scope, id: first.id, revision: first.revision };
	const row = async (tx: Tx) => (await tx.doc(Wakeups)).items[first.id]!;
	const changeRow = (fn: (wake: typeof first) => void) => commit(async (tx) => fn(await row(tx)));
	const approve = async (wake = first) => {
		const card = { ...scope, id: "card", wakeupId: wake.id, lead, revision: wake.revision, shown: shownOf(wake), binding: wake.lastBinding };
		assert.equal(await commit((tx) => askWakeupIn(tx, wake.id, card, card.revision)), true);
		assert.equal(await commit((tx) => allowWakeup(tx, wake.id, card, card.revision)), true);
	};
	const denied = (why: string) => ({ ok: false, why });
	await r.recover();
	assert.equal(await slots(), undefined, "save and recovery without reserve must not create run slots");
	assert.deepEqual(await r.reserve(req), denied("off"), "not allowed");
	await changeRow((w) => { w.asking = "waiting"; });
	assert.deepEqual(await r.reserve(req), denied("asking"));
	await changeRow((w) => { w.asking = null; });
	await approve();
	broken = "binding";
	assert.deepEqual(await r.reserve(req), denied("unavailable"));
	assert.equal(await slots(), undefined, "a failed reservation must not create run slots");
	broken = undefined;
	const approved = (await stored())!.items[first.id]!;
	const target = (extra?: Parameters<typeof teamIn>[2]) => commit((tx) => teamIn(tx, ids, extra));
	const pstate = (field: "archivedAt" | "deletedAt", value?: number) => commit(async (tx) => {
		const project = (await tx.doc(Projects)).projects[projectId]!;
		if (value === undefined) delete project[field]; else project[field] = value;
	});
	const show = (on: boolean) => commit(async (tx) => { (await tx.doc(Teams)).preview = { on, at: 1 }; });
	const spend = (value: number | null) => commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]!.settings.limits.dailySpend = value; });
	let authority = false;
	const now: RunRequest = { ...req, now: { from: { person: true }, authorize: () => authority } };
	assert.deepEqual(await r.reserve({ ...req, now: { from: { person: true }, authorize: async (tx) => {
		(await row(tx)).words = "staged by authorize";
		throw new Error("private authorization fault");
	} } }), denied("unavailable"));
	assert.deepEqual(await stored(), { items: { [first.id]: approved }, next: 2 });
	assert.equal(await slots(), undefined);
	assert.deepEqual(logs.splice(0), [`Wake-up ${req.id} could not be checked.`]);
	for (const [request, why, label] of [[{ ...req, id: "missing" }, "standing", "deleted or missing"],
		[{ ...req, ...otherScope }, "standing", "wrong scope"], [{ ...req, revision: 0 }, "changed", "stale revision"], [now, "standing", "Run Now authority"]] as const) {
		assert.deepEqual(await r.reserve(request), denied(why), label);
	}
	const reserve = async (request: RunRequest = req) => { const got = await r.reserve(request); assert.ok(got.ok, JSON.stringify(got)); return got.ticket; };
	const policy = [
		[() => show(false), () => show(true), "preview"], [() => target({ paused: { at: 2, by: "person" } }), () => target(), "paused"],
		[() => target({ removedAt: 2 }), () => target(), "standing"], [() => pstate("archivedAt", 2), () => pstate("archivedAt"), "standing"],
		[() => pstate("deletedAt", 2), () => pstate("deletedAt"), "standing"],
		[() => { settings.dailyBudget = 0; }, () => { delete settings.dailyBudget; }, "budget"], [() => spend(5), () => spend(null), "limit"],
	] as const;
	for (const [block, unblock, why] of policy) {
		const ticket = await reserve();
		await block();
		for (const got of [await r.dispatch(ticket), await r.reserve(req)]) {
			assert.ok(!got.ok && got.why === why, `both commits recheck ${why}: ${JSON.stringify(got)}`);
			if (got.why === "limit") assert.equal(got.limit.limit, "dailySpend");
		}
		await unblock();
	}
	authority = true;
	const phone = await reserve(now);
	authority = false;
	assert.deepEqual(await r.dispatch(phone), denied("standing"), "live Run Now authority at claim");
	await spend(5); authority = true;
	const limited = await r.reserve(req);
	assert.ok(!limited.ok && limited.why === "limit");
	const confirmed = await reserve({ ...now, now: { ...now.now!, from: { confirmed: [limited.limit] } } });
	await r.changeAndCancel((tx) => invalidateWakeRunsIn(tx, otherScope));
	assert.equal((await slots())?.items[first.id]?.ticket.runId, confirmed.runId, "another team's lifecycle cannot invalidate this ticket");
	await r.changeAndCancel((tx) => invalidateWakeRunsIn(tx, scope));
	assert.equal(outcomes.length, 0, "cancel does not report an outcome for an undispatched reservation");
	assert.deepEqual((await slots())?.items, {});
	assert.deepEqual(await r.dispatch(confirmed), denied("changed"));
	await spend(null);
	for (const brokenRead of ["check", "binding"] as const) {
		const t = await reserve(); broken = brokenRead;
		const before = await stored();
		assert.deepEqual(await r.dispatch(t), denied("unavailable"), brokenRead);
		assert.deepEqual(await r.reserve(req), denied("unavailable"), brokenRead);
		assert.deepEqual(await stored(), before);
		broken = undefined;
	}
	assert.deepEqual(logs, [], "kind check and binding faults are silent");
	for (const [alter, why] of [[(w: typeof first) => { w.generation++; }, "changed"],
		[(w: typeof first) => { w.on = false; }, "off"], [(w: typeof first) => { w.kind = "unregistered"; }, "unavailable"]] as const) {
		const t = await reserve(); await changeRow(alter);
		assert.deepEqual(await r.dispatch(t), denied(why));
		await changeRow((w) => Object.assign(w, approved));
	}
	const badPhase = await reserve();
	await commit(async (tx) => { (await tx.doc(Slots)).items[first.id]!.phase = "claimed"; });
	assert.deepEqual(await r.dispatch(badPhase), denied("changed"), "a claimed slot cannot dispatch again");
	const badApproval = await reserve();
	await changeRow((w) => { w.allowed!.revision++; });
	assert.deepEqual(await r.dispatch(badApproval), denied("changed"), "claim checks the approval's revision");
	assert.deepEqual(await r.reserve(req), denied("changed"), "reserve checks the approval's revision");
	await changeRow((w) => { Object.assign(w, approved); delete w.offBecause; });
	for (const gate of ["claim", "reserve"] as const) for (const which of ["shown", "binding"] as const) {
		const t = gate === "claim" ? await reserve() : undefined;
		if (which === "shown") await changeRow((w) => { w.words += "!"; }); else digest = "moved";
		const before = (await stored())!.items[first.id]!;
		assert.deepEqual(t ? await r.dispatch(t) : await r.reserve(req), denied("changed"), `${gate} checks ${which}`);
		assert.deepEqual((await stored())!.items[first.id], { ...before, on: false, allowed: null, nextRunAt: null, generation: before.generation + 1,
			updatedAt: (await stored())!.items[first.id]!.updatedAt, offBecause: "This wake-up has changed since it was allowed: allow it again." }, `${gate} turns off on ${which} drift`);
		assert.deepEqual((await slots())?.items, {});
		await changeRow((w) => { Object.assign(w, approved); delete w.offBecause; }); digest = "bound";
	}
	const staleBinding = await reserve();
	digest = "other-approval";
	await changeRow((w) => { w.allowed!.binding = digest; });
	const rebound = await stored();
	assert.deepEqual(await r.dispatch(staleBinding), denied("changed"), "new allowed digest is not the ticket's digest");
	assert.deepEqual(await stored(), rebound, "a ticket-only mismatch does not turn off the wake-up");
	digest = "bound";
	await changeRow((w) => Object.assign(w, approved));
	assert.equal(calls, 0, "no refused or stale ticket reached a kind");
	console.log("ok  both commits fence standing, authority, budget/limit, revision/generation and exact approval; drift is not unavailability");
	await spend(5);
	const receipt = await reserve({ ...now, now: { ...now.now!, from: { confirmed: [limited.limit] } } });
	assert.deepEqual(await r.dispatch(receipt), { ok: true }, "the same covered receipt passes again at claim");
	await spend(null);

	const start = (ticket: RunTicket) => {
		entered = deferred(); result = deferred();
		const done = r.dispatch(ticket);
		return { done, signal: Promise.race([entered.promise, done.then((value) => assert.fail(`did not dispatch: ${JSON.stringify(value)}`))]) };
	};
	const pinned = handle;
	const [ticket, busy] = await Promise.all([reserve(), r.reserve(req)]);
	assert.deepEqual(busy, denied("running"));
	const clock = mock.method(Date, "now", () => approved.nextRunAt! + 100 * 60_000);
	try { assert.deepEqual(await r.reserve(req), denied("running"), "moved clock does not steal a slot"); } finally { clock.mock.restore(); }
	handle = {};
	assert.deepEqual(await r.dispatch({ ...ticket, binding: "forged" }), denied("changed"));
	const { done, signal } = start(ticket);
	assert.equal((await signal).aborted, false);
	assert.equal(usedHandle, pinned, "claim must not replace the pinned handle even with equal digest");
	assert.deepEqual(await r.dispatch(ticket), denied("running"));
	assert.equal((await slots())!.items[first.id]!.phase, "claimed");
	const beforeFinish = await stored(), found: FindResult = { found: ["raw"], partial: true };
	result.resolve(found); await done;
	assert.equal((outcomes.at(-1)?.[1] as { result: FindResult }).result, found);
	assert.deepEqual(await stored(), beforeFinish, "clock, results and counters not committed");
	assert.deepEqual(await r.dispatch(ticket), denied("changed"));
	assert.equal(outcomes.filter(([id]) => id === ticket.runId).length, 1);

	for (const mode of ["failed", "throw", "edit", "off", "pause", "remove", "preview", "delete", "stop"] as const) {
		const original = (await stored())!.items[first.id]!;
		const t = await reserve({ ...req, revision: original.revision });
		const run = start(t), sig = await run.signal;
		await assert.rejects(r.changeAndCancel(async (tx) => { (await row(tx)).generation++; throw new Error("rollback"); }), /rollback/);
		assert.equal(sig.aborted, false, "rollback never cancels");
		if (mode === "stop") {
			const { wakeup: other } = await commit((tx) => saveWakeupIn(tx, draft));
			await approve(other);
			const waiting = await reserve({ ...req, id: other.id });
			await r.stop();
			assert.equal(outcomes.some(([id]) => id === waiting.runId), false, "stop releases undispatched reservations without an outcome");
		} else await r.changeAndCancel(async (tx) => {
			if (mode === "edit" || mode === "off") await saveWakeupIn(tx, { ...draft, id: t.id, words: mode, on: mode !== "off" });
			else if (mode === "delete") await deleteWakeupIn(tx, scope, t.id, t.revision);
			else if (mode === "preview") { (await tx.doc(Teams)).preview = { on: false, at: 2 }; await invalidateWakeRunsIn(tx); }
			else if (mode === "pause" || mode === "remove") {
				await teamIn(tx, ids, mode === "pause" ? { paused: { at: 2, by: "person" } } : { removedAt: 2 }); await invalidateWakeRunsIn(tx, scope);
			}
		});
		const aborts = mode !== "failed" && mode !== "throw";
		assert.equal(sig.aborted, aborts, mode);
		if (mode === "pause") {
			await target();
			assert.deepEqual(await r.reserve(req), denied("running"), "even after Resume an aborted run holds its slot until settled");
		}
		if (mode === "throw") result.reject(new Error("outside text")); else result.resolve({ failed: "fixed" });
		await run.done;
		assert.deepEqual(outcomes.at(-1), [t.runId, aborts ? { kind: "aborted" } : mode === "throw" ? { kind: "threw" } : { kind: "finished", result: { failed: "fixed" } }]);
		assert.deepEqual((await slots())?.items, {}, mode);
		await show(true); await target();
		await commit(async (tx) => { (await tx.doc(Wakeups)).items[original.id] = original; });
	}
	assert.deepEqual(logs.splice(0), [`Wake-up ${req.id} threw during its run.`]);
	assert.deepEqual(await r.reserve(req), denied("unavailable"));
	r = runner();
	const live = await reserve();
	const dead = { ...live, id: "u90", runId: "claimed-dead" };
	await commit(async (tx) => { Object.assign((await tx.doc(Slots)).items, {
		[dead.id]: { ticket: dead, owner: "dead", phase: "claimed" }, u91: { ticket: { ...dead, id: "u91", runId: "reserved-dead" }, owner: "dead", phase: "reserved" },
	}); });
	const launches = calls, beforeRecovery = outcomes.length;
	await restart(); await r.recover(); await r.recover();
	assert.deepEqual(Object.keys((await slots())!.items), [live.id]);
	assert.deepEqual(outcomes.slice(beforeRecovery), [[dead.runId, { kind: "uncertain" }]]);
	assert.equal(calls, launches);
	afterCommit = () => { afterCommit = undefined; void r.stop(); };
	assert.deepEqual(await r.dispatch(live), denied("changed"), "stop between claim commit and call blocks dispatch");
	assert.equal(calls, launches);
	assert.deepEqual((await slots())?.items, {});
	assert.equal(outcomes.some(([id]) => id === live.runId), false, "a claim stopped before invocation has no outcome");
	r = runner();
	for (const field of ["owner", "runId"] as const) {
		const t = await reserve(), run = start(t);
		await run.signal;
		await commit(async (tx) => {
			const slot = (await tx.doc(Slots)).items[t.id]!;
			if (field === "owner") slot.owner = "other-owner"; else slot.ticket.runId = "successor";
		});
		const successor = await slots(), settled: number = outcomes.length;
		result.resolve({ found: [] }); await run.done;
		assert.deepEqual(await slots(), successor, `stale completion cannot free a slot with another ${field}`);
		assert.equal(outcomes.length, settled, "a stale completion never calls the seam");
		if (field === "owner") assert.deepEqual(await r.reserve(req), denied("running"), "another incarnation's slot is not reclaimed");
		await commit(async (tx) => { delete (await tx.doc(Slots)).items[t.id]; });
	}
	const claimFault = await reserve(), beforeFault = calls;
	failCommit = true;
	assert.deepEqual(await r.dispatch(claimFault), denied("unavailable"));
	assert.equal(calls, beforeFault);
	assert.deepEqual((await slots())?.items, {});
	assert.deepEqual(logs.splice(0), [`Wake-up ${req.id} could not be checked.`]);
	let next = await reserve();
	for (const mode of ["once", "twice"] as const) {
		const run = start(next), settled: number = outcomes.length, before: number = calls;
		await run.signal;
		assert.deepEqual(await r.reserve(req), denied("running"), "an active slot cannot be reclaimed");
		failCompletion = mode;
		result.resolve({ found: [] });
		assert.deepEqual(await run.done, { ok: true }, "dispatch does not reject when completion faults");
		assert.equal(calls, before + 1, "release retry does not rerun the kind");
		assert.equal(outcomes.length, settled, "release retry does not call the completion seam");
		assert.equal((await slots())?.items[first.id]?.ticket.runId, mode === "twice" ? next.runId : undefined);
		assert.deepEqual(logs.splice(0), Array(mode === "twice" ? 2 : 1).fill(`Wake-up ${req.id} could not record its run.`));
		const previous = next;
		next = await reserve();
		assert.notEqual(next.runId, previous.runId, "reserve replaces a leftover slot from this incarnation");
	}
	await r.stop();
	console.log("ok  exclusive run, pinned launch outside commit, typed completion, committed cancellation and restart recovery without replay");
});
