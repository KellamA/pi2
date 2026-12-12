import assert from "node:assert/strict";
import { mock } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import { wireProjectSpend } from "../src/projectlimits.ts";
import { Projects } from "../src/projects.ts";
import { Agents } from "../src/state.ts";
import { Teams } from "../src/teams.ts";
import { wireUsage } from "../src/usage.ts";
import { arriveIn, Wakes } from "../src/wakes.ts";
import { createWakeRunner, finishRunIn, invalidateWakeRunsIn, type FindResult, type RunOutcome, type RunTicket, type RunRequest } from "../src/wakeupruns.ts";
import { allowWakeup, askWakeupIn, defineWakeKind, deleteWakeupIn, saveWakeupIn, shownOf, Wakeups } from "../src/wakeups.ts";
import { lead, otherScope, projectId, projectIn, scope, teamIn, withWakeStore } from "./wakefixtures.ts";

const Slots = defineDoc<{ items: Record<string, { owner: string; ticket: RunTicket; phase: string; scope?: { projectId: string; team: string; kind: string } }> }>({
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
	const now: RunRequest = { ...req, now: { from: {}, authorize: () => authority } };
	assert.deepEqual(await r.reserve({ ...req, now: { from: {}, authorize: async (tx) => {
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
	const withReceipt = { ...req, now: { authorize: () => authority, from: { confirmed: [limited.limit] } } };
	const confirmed = await reserve(withReceipt);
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
	const receipt = await reserve(withReceipt);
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
		if (mode === "stop") {
			assert.equal(outcomes.some(([id]) => id === t.runId), false, "shutdown does not call the completion seam");
			assert.deepEqual(Object.keys((await slots())!.items), [t.id], "only the invoked claim survives shutdown");
			assert.equal((await slots())!.items[t.id]!.phase, "claimed");
			await restart(); r = runner(); await r.recover();
			assert.deepEqual(outcomes.at(-1), [t.runId, { kind: "uncertain" }]);
			await r.stop();
		} else {
			assert.deepEqual(outcomes.at(-1), [t.runId, aborts ? { kind: "aborted" } : mode === "throw" ? { kind: "threw" } : { kind: "finished", result: { failed: "fixed" } }]);
		}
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
		if (mode === "twice") {
			assert.deepEqual(await r.reserve(req), denied("changed"), "reserve spends a leftover claim without launching");
			assert.equal((await slots())?.items[first.id], undefined);
			assert.equal(calls, before + 1);
		}
		assert.equal((await stored())?.items[first.id]?.lastRun?.why, "The check could not finish.");
		next = await reserve();
		assert.notEqual(next.runId, previous.runId, "only a later reservation issues a new ticket");
	}
	await r.stop();
	console.log("ok  exclusive run, pinned launch outside commit, typed completion, committed cancellation and restart recovery without replay");
});

await withWakeStore(async ({ commit, read, preview }) => {
	const ids = await commit(projectIn);
	await preview(); await commit((tx) => teamIn(tx, ids));
	wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	defineWakeKind("stop-due-test", { isCheck: false, carriesOutsideText: false, check: async () => {},
		binding: async () => ({ digest: "bound", handle: null }), run: async () => assert.fail("stopped timer invoked") });
	const { wakeup } = await commit((tx) => saveWakeupIn(tx, { ...draft, kind: "stop-due-test" }));
	let stopped!: Promise<void>;
	let live = true, ending = false;
	const r = createWakeRunner({ snapshot: (doc) => read().snapshot(doc, context), commit: (fn) => commit(async (tx) => {
		const doc = tx.doc.bind(tx);
		const hook = mock.method(tx, "doc", async (...args: unknown[]) => {
			const result = await Reflect.apply(doc, tx, args);
			if ((args[0] as typeof Slots).definition?.kind === "pi2.wakeRunSlots") {
				live = false;
				if (ending && !stopped) stopped = r.stop();
			}
			return result;
		});
		try { return await fn(tx); } finally { hook.mock.restore(); }
	}) }, assert.fail);
	const request = { ...scope, id: wakeup.id, revision: wakeup.revision };
	assert.deepEqual(await r.reserve({ ...request, now: { authorize: () => live, overBudget: () => undefined,
		admitIn: async () => ({ ok: true, permit: { claimIn: async () => undefined } }) } }), { ok: false, why: "standing" });
	assert.equal(await read().snapshot(Slots, context), undefined, "the first slot read lost standing; roll it back without writing");
	ending = true;
	assert.deepEqual(await r.reserve(request), { ok: false, why: "unavailable" });
	assert.ok(stopped); await stopped;
	assert.deepEqual((await read().snapshot(Slots, context))?.items ?? {}, {});
	console.log("ok  stop during first due slot read cannot report a reservation");
});

await withWakeStore(async ({ commit, read, restart, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	await commit(async (tx) => { await teamIn(tx, ids); (await tx.doc(Agents)).agents[lead]!.name = "Web"; });
	wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	wireProjectSpend(async () => 10);
	let at = Date.now();
	const clock = mock.method(Date, "now", () => at);
	const testDraft = { ...draft, kind: "completion-test", title: "Watch changes", words: "Read the work list." };
	const result = { kind: "finished", result: { found: ["private find", "another find"], partial: true } } satisfies RunOutcome;
	let bindingIn: ((tx: Tx) => Promise<string>) | undefined;
	let entered = deferred<AbortSignal>(), settled = deferred<FindResult>();
	let runs = 0, failCommit = false, failNotify = false, repeat = false, staged = false, completionFaults = 0;
	let breakStanding = false, standingReads = 0;
	let ceilingRead: "queue" | "name" | "clock" | undefined, ceilingCommits = 0, ceilingReads = 0;
	defineWakeKind(testDraft.kind, { isCheck: false, carriesOutsideText: true, check: async () => {},
		binding: async (tx) => ({ digest: bindingIn ? await bindingIn(tx) : "approved", handle: null }),
		run: async (_ticket, _bound, signal) => { runs++; entered.resolve(signal); return settled.promise; } });
	const { wakeup: base } = await commit((tx) => saveWakeupIn(tx, testDraft));
	const req = { ...scope, id: base.id, revision: base.revision };
	const committed = async () => (await read().snapshot(Wakeups, context))!.items[base.id];
	const edit = (fn: (row: typeof base) => void) => commit(async (tx) => fn((await tx.doc(Wakeups)).items[base.id]!));
	const slots = async () => (await read().snapshot(Slots, context))?.items;
	const queue = async () => (await read().snapshot(Wakes, context))?.arrived ?? {};
	const keyOf = (t: RunTicket) => `wakeup:${t.id}:${t.runId}`;
	const notifications: string[] = [], logs: string[] = [];
	const makeRunner = () => createWakeRunner({ snapshot: (doc) => read().snapshot(doc, context), commit: (fn) => commit(async (tx) => {
		if (ceilingRead && ++ceilingCommits > 1) throw new Error("private fallback write failure");
		const doc = tx.doc.bind(tx);
		let readQueue = false;
		const hook = breakStanding || ceilingRead ? mock.method(tx, "doc", (...args: unknown[]) => {
			if (breakStanding && args[0] === Teams) { standingReads++; throw new Error("private unreadable standing"); }
			if (ceilingRead && args[0] === Wakes) {
				readQueue = true;
				if (ceilingRead === "queue") { ceilingReads++; throw new Error("private ceiling queue read failure"); }
			} else if (ceilingRead && readQueue && ceilingReads === 0) {
				ceilingReads++;
				if (ceilingRead === "name") throw new Error("private ceiling name read failure");
				if (ceilingRead === "clock") at++;
			}
			return Reflect.apply(doc, tx, args);
		}) : undefined;
		const value = await fn(tx).finally(() => hook?.mock.restore());
		if (completionFaults > 0) { completionFaults--; throw new Error("private forced completion fault"); }
		const rollback = staged && failCommit;
		staged = false;
		if (rollback) { failCommit = false; throw new Error("private commit fault"); }
		return value;
	}) }, (line) => logs.push(line), async (tx, ticket, outcome, from) => {
		const recorded = await finishRunIn(tx, ticket, outcome, from);
		if (repeat) assert.equal(await finishRunIn(tx, ticket, { kind: "threw" }), undefined);
		const notify = recorded?.notify;
		if (!notify) return recorded;
		staged = true;
		return { found: recorded.found, async notify() {
			assert.equal((await slots())?.[ticket.id], undefined, "notify only after slot release committed");
			assert.ok(Object.values(await queue()).flat().some((i) => i.key === keyOf(ticket)), "notify only after the arrival committed");
			notifications.push(keyOf(ticket));
			if (failNotify) throw new Error("private notification fault");
			await notify();
		} };
	});
	let runner = makeRunner();
	async function start(request: RunRequest = req, ticket?: RunTicket) {
		if (ticket === undefined) {
			const issued = await runner.reserve(request);
			assert.ok(issued.ok, JSON.stringify(issued));
			ticket = issued.ticket;
		}
		entered = deferred(); settled = deferred();
		const done = runner.dispatch(ticket);
		const signal = await Promise.race([entered.promise, done.then((r) => assert.fail(`did not dispatch: ${JSON.stringify(r)}`))]);
		return { ticket, signal, done };
	}
	async function finish(run: Awaited<ReturnType<typeof start>>, found: FindResult | Error, count?: number) {
		at += 90_000;
		if (found instanceof Error) settled.reject(found); else settled.resolve(found);
		assert.deepEqual(await run.done, count === undefined ? { ok: true } : { ok: true, found: count });
		assert.deepEqual(await slots(), {}, "even a discarded or rolled-back completion releases its slot");
	}
	async function failure(why: string, count: number) {
		const row = (await committed())!;
		assert.deepEqual(row.lastRun, { at, outcome: "failed", why });
		assert.equal(row.failures, count);
		assert.equal(row.nextRunAt, count === 3 ? null : at + 60_000);
	}
	function spent(before: typeof base, why = "The check could not finish.") {
		const { heldDue: _, ...row } = before;
		return { ...row, lastRun: { at, outcome: "failed", why }, nextRunAt: at + row.every * 60_000, failures: row.failures + 1 };
	}
	try {
		const changed = [
			["generation without abort", () => edit((w) => { w.generation++; })],
			["revision", () => edit((w) => { w.revision++; })],
			["project changed", () => edit((w) => { w.projectId = "p-elsewhere"; })],
			["team changed", () => edit((w) => { w.team = otherScope.team; })],
			["shown words", () => edit((w) => { w.words = "changed"; })],
			["not on", () => edit((w) => { w.on = false; })],
			["no approval", () => edit((w) => { w.allowed = null; })],
			["approval revision", () => edit((w) => { w.allowed!.revision++; })],
			["approval binding", () => edit((w) => { w.allowed!.binding = "other"; })],
			["live binding", () => { bindingIn = async () => "moved"; }],
			["unreadable binding", () => { bindingIn = async () => { throw new Error("private binding"); }; }],
			["generation at the final await", () => { bindingIn = async (tx) => {
				const { items } = await tx.doc(Wakeups);
				const wake = items[base.id]!;
				items[base.id] = { ...wake, generation: wake.generation + 1 };
				return "approved";
			}; }],
			["conversation moved during binding", () => { bindingIn = async (tx) => {
				await teamIn(tx, ids, { conversation: ids.earlier, earlier: [ids.current] });
				return "approved";
			}; }],
			["preview", () => commit(async (tx) => { (await tx.doc(Teams)).preview = { on: false, at }; })],
			["paused", () => commit((tx) => teamIn(tx, ids, { paused: { at, by: "person" } }))],
			["removed", () => commit((tx) => teamIn(tx, ids, { removedAt: at }))],
			["unreadable standing", () => commit(async (tx) => { (await tx.doc(Teams)).projects[projectId]!.teams[scope.team]!.above = "missing"; })],
			...(["archivedAt", "deletedAt"] as const).map((field) => [field, () => commit(async (tx) => { (await tx.doc(Projects)).projects[projectId]![field] = at; })] as const),
			["unregistered kind", () => edit((w) => { w.kind = "missing"; })],
			["deleted row", () => commit(async (tx) => { delete (await tx.doc(Wakeups)).items[base.id]; })],
		] as const;
		const unjudgeable = new Set(["live binding", "unreadable binding", "conversation moved during binding", "preview", "paused", "removed",
			"unreadable standing", "archivedAt", "deletedAt"]);
		for (const [why, change] of changed) {
			const run = await start(); await change();
			assert.equal(run.signal.aborted, false, why);
			const before = await committed();
			await finish(run, result.result);
			if (unjudgeable.has(why)) assert.deepEqual(await committed(), spent(before!), why);
			else assert.deepEqual(await committed(), why === "generation at the final await" ? { ...before!, generation: before!.generation + 1 } : before, why);
			assert.deepEqual(await queue(), {}, why);
			assert.deepEqual(notifications, [], why);
			bindingIn = undefined;
			await commit(async (tx) => {
				(await tx.doc(Wakeups)).items[base.id] = base;
				const p = (await tx.doc(Projects)).projects[projectId]!;
				delete p.archivedAt; delete p.deletedAt;
				(await tx.doc(Teams)).preview = { on: true, at };
				await teamIn(tx, ids);
			});
		}
		assert.deepEqual(logs, [], "stale and unreadable results do not log errors");
		const reserved = await runner.reserve(req); assert.ok(reserved.ok);
		assert.equal(await commit((tx) => finishRunIn(tx, reserved.ticket, result)), undefined, "reserved is not claimed");
		const first = await start(req, reserved.ticket);
		assert.equal(await commit((tx) => finishRunIn(tx, { ...first.ticket, runId: "other" }, result)), undefined, "another run cannot use the live slot");
		await finish(first, { failed: "Fixed kind reason." }); await failure("Fixed kind reason.", 1);
		await finish(await start(), { found: [] });
		assert.deepEqual((await committed())!.lastRun, { at, outcome: "nothing" });
		assert.equal((await committed())!.failures, 0, "empty success breaks a failure streak");
		assert.equal((await committed())!.nextRunAt, at + 60_000);
		await finish(await start(), new Error("private exception")); await failure("The check could not finish.", 1);
		assert.deepEqual(logs.splice(0), [`Wake-up ${base.id} threw during its run.`]);
		const late = await start({ ...req, now: { authorize: () => true, overBudget: () => undefined,
			admitIn: async () => ({ ok: true, permit: { claimIn: async () => undefined } }) } });
		await commit((tx) => teamIn(tx, ids, { conversation: ids.earlier, earlier: [ids.current] }));
		await edit((row) => { row.found = Array.from({ length: 10 }, (_, i) => i); });
		repeat = true; failNotify = true;
		await finish(late, result.result, 2);
		repeat = false; failNotify = false;
		const firstHit = (await committed())!;
		assert.deepEqual(firstHit.lastRun, { at, outcome: "found" }, "a second completion in one transaction cannot replace the result");
		assert.deepEqual(firstHit.found, [1, 2, 3, 4, 5, 6, 7, 8, 9, at], "only the newest ten run stamps; never raw finds");
		assert.deepEqual(firstHit.pending, []);
		assert.equal(firstHit.failures, 0, "found success breaks a failure streak");
		assert.equal(firstHit.nextRunAt, at + 60_000, "Run Now resets cadence from completion");
		assert.deepEqual(await queue(), { [ids.earlier]: [{ key: keyOf(late.ticket), kind: "wakeup", ref: base.id,
			label: "wake-up “Watch changes”", ended: "fired", text: testDraft.words, at }] });
		assert.deepEqual(notifications, [keyOf(late.ticket)], "notify once after the commit");
		assert.deepEqual(logs.splice(0), [`Wake-up ${base.id} could not notify its conversation.`]);
		const firstQueue = await queue();
		failCommit = true;
		await finish(await start(), result.result);
		assert.deepEqual(await committed(), spent(firstHit), "fallback changes only the failure and cadence, not earlier findings or approval");
		assert.deepEqual(await queue(), firstQueue, "slot commit rollback leaves the old queue");
		assert.deepEqual(notifications, [keyOf(late.ticket)], "a rolled-back arrival cannot notify");
		assert.deepEqual(logs.splice(0), [`Wake-up ${base.id} could not record its run.`]);
		await edit((w) => { w.tell = "found"; w.allowed!.shown = shownOf(w); });
		await finish(await start(), result.result);
		assert.deepEqual((await committed())!.lastRun, { at, outcome: "found" });
		assert.deepEqual((await committed())!.pending, [], "a seeded tell:found row cannot store raw text");
		assert.deepEqual(await queue(), firstQueue, "a seeded tell:found row neither queues nor notifies");
		assert.deepEqual(notifications, [keyOf(late.ticket)]);
		await edit((w) => { w.tell = "invalid" as typeof w.tell; w.allowed!.shown = shownOf(w); }); await finish(await start(), result.result); assert.deepEqual(await queue(), firstQueue);
		await edit((w) => { w.tell = "fired"; w.allowed!.shown = shownOf(w); });

		const dead = await runner.reserve(req); assert.ok(dead.ok);
		await commit(async (tx) => {
			const items = (await tx.doc(Slots)).items;
			items[base.id] = { owner: "earlier engine", phase: "claimed", ticket: dead.ticket };
			items.u90 = { owner: "earlier engine", phase: "reserved", ticket: { ...dead.ticket, id: "u90", runId: "reserved" } };
		});
		at += 90_000; const launches = runs;
		await restart(); await runner.recover(); await runner.recover();
		await failure("pi² restarted while the check was running.", 1);
		assert.deepEqual(await slots(), {});
		assert.equal(runs, launches, "recovery never replays the kind");
		const recovered = (await committed())!;
		assert.equal(recovered.on, true);
		assert.equal(recovered.generation, dead.ticket.generation);
		assert.deepEqual(recovered.allowed, base.allowed);
		assert.deepEqual(await queue(), firstQueue, "recovery does not wake or lose a previously arrived item");
		await commit((tx) => finishRunIn(tx, dead.ticket, result));
		assert.deepEqual(await committed(), recovered, "an already released run cannot complete again after restart");
		assert.deepEqual(await queue(), firstQueue, "replay cannot queue an item even if the row is still live");

		await finish(await start(), { failed: "Second." }); await failure("Second.", 2);
		await finish(await start(), { failed: "Third." }); await failure("Third.", 3);
		const off = (await committed())!;
		assert.equal(off.on, false);
		assert.equal(off.generation, base.generation + 1);
		assert.deepEqual(off.allowed, base.allowed);
		assert.equal(off.offBecause, "It failed three times in a row: Third.");
		assert.deepEqual(await queue(), firstQueue, "failures do not wake or lose a previously arrived item");

		for (const waiting of [48, 49, 50]) {
			await commit(async (tx) => {
				(await tx.doc(Wakeups)).items[base.id] = base;
				delete (await tx.doc(Wakes)).arrived[ids.earlier];
				const item = { ref: base.id, label: "old", text: "old", ended: "fired" };
				for (let i = 0; i < waiting; i++) await arriveIn(tx, ids.earlier, { ...item, key: `old:${waiting}:${i}`, kind: "wakeup" });
				await arriveIn(tx, ids.earlier, { ...item, key: `wrong-kind:${waiting}`, kind: "team" });
				await arriveIn(tx, ids.earlier, { ...item, key: `wrong-ref:${waiting}`, kind: "wakeup", ref: "other" });
				await arriveIn(tx, ids.current, { ...item, key: `wrong-conversation:${waiting}`, kind: "wakeup" });
			});
			const before = await queue(), run = await start(), notified = notifications.length;
			if (waiting === 49) { ceilingRead = "clock"; ceilingCommits = ceilingReads = 0; }
			try { await finish(run, result.result); }
			finally { ceilingRead = undefined; }
			if (waiting === 49) assert.equal(ceilingReads, 1, "clock advanced in the awaited team-name read");
			const row = (await committed())!, after = await queue();
			assert.deepEqual(row.lastRun, { at, outcome: "found" });
			assert.equal(row.on, waiting < 49, `ceiling at ${waiting} waiting`);
			assert.equal(row.generation, base.generation + Number(!row.on));
			assert.deepEqual(row.allowed, base.allowed);
			assert.equal(row.nextRunAt, row.on ? at + 60_000 : null);
			assert.equal(row.offBecause, row.on ? undefined : "50 finds are waiting for Web: it was turned off until they are given.");
			assert.deepEqual(after[ids.current], before[ids.current]);
			assert.deepEqual(after[ids.earlier]!.map((i) => i.key), [...before[ids.earlier]!.map((i) => i.key), ...(waiting < 50 ? [keyOf(run.ticket)] : [])], "keep existing items; never add a 51st");
			assert.equal(notifications.length, notified + Number(waiting < 50));
		}
		for (const fault of ["queue", "name"] as const) {
			await commit(async (tx) => { (await tx.doc(Wakeups)).items[base.id] = base; });
			const before = (await committed())!, queued = await queue(), seen = notifications.length;
			const run = await start();
			ceilingRead = fault; ceilingCommits = ceilingReads = 0;
			try { await finish(run, result.result); }
			finally { ceilingRead = undefined; }
			assert.equal(ceilingReads, 1, fault);
			assert.equal(ceilingCommits, 1, `${fault}: spend the occurrence and release its claim without falling back`);
			assert.deepEqual(await committed(), spent(before));
			assert.deepEqual(await queue(), queued);
			assert.equal(notifications.length, seen);
			assert.deepEqual(logs, [], "read faults in the guard do not escape as commit faults");
		}
		for (const mode of ["fallback", "own", "restart"] as const) for (const mismatch of ["generation", "revision", "allowance", "team", "kind"] as const) {
			if (mode === "restart" && mismatch !== "revision") continue;
			await edit((wake) => { Object.assign(wake, base, { on: true, nextRunAt: at }); });
			const run = await start();
			const change = () => {
				// Vary just the recorded scope: changing the row's kind would also invalidate its shown digest.
				if (mismatch === "team" || mismatch === "kind") return commit(async (tx) => {
					const saved = (await tx.doc(Slots)).items[base.id]!.scope;
					assert.ok(saved);
					saved[mismatch] = mismatch === "team" ? otherScope.team : "another-kind";
				});
				return edit((wake) => {
					if (mismatch === "generation") wake.generation++;
					if (mismatch === "revision") { wake.revision++; wake.allowed!.revision++; }
					if (mismatch === "allowance") wake.allowed!.binding = "new allowance";
				});
			};
			if (mode === "fallback") await change();
			const before = await committed();
			completionFaults = mode === "fallback" ? 1 : 2;
			settled.resolve({ found: [] });
			await run.done;
			assert.deepEqual(await committed(), before, `${mode}: completion must not spend a claim with stale ${mismatch}`);
			if (mode === "fallback") { assert.deepEqual(await slots(), {}); continue; }
			assert.equal((await slots())?.[base.id]?.phase, "claimed");
			await change();
			const moved = (await committed())!;
			if (mode === "restart") {
				await restart(); runner = makeRunner(); await runner.recover();
			} else assert.deepEqual(await runner.reserve({ ...req, revision: moved.revision }), { ok: false, why: "changed" });
			assert.deepEqual(await slots(), {}, `${mode} clears the stale claim`);
			assert.deepEqual(await committed(), moved, `${mode} does not spend a claim for another ${mismatch}`);
			if (mode === "restart") {
				assert.ok((await runner.reserve({ ...req, revision: moved.revision })).ok, "the newer revision can reserve");
				await runner.stop(); runner = makeRunner();
			}
		}
		for (const mode of ["live mismatch", "restart mismatch", "restart unreadable standing"] as const) {
			await commit(async (tx) => { (await tx.doc(Wakeups)).items[base.id] = { ...base, nextRunAt: at }; });
			const due = at;
			const run = await start({ ...req, due }), before = (await committed())!, beforeQueue = await queue(), beforeNotices = [...notifications];
			const launched = runs;
			let bindingReads = 0;
			bindingIn = async () => ++bindingReads === 1 ? "moved" : "approved";
			if (mode === "live mismatch") {
				settled.resolve(result.result);
				assert.deepEqual(await run.done, { ok: true });
				assert.equal(bindingReads, 1, "only the completion sees the mismatch");
			} else {
				await runner.stop();
				assert.ok(run.signal.aborted);
				settled.resolve(result.result);
				assert.deepEqual(await run.done, { ok: true });
				assert.equal((await slots())?.[base.id]?.phase, "claimed");
				assert.deepEqual(await committed(), before, "shutdown leaves cadence and counters alone until recovery");
				assert.deepEqual(await queue(), beforeQueue);
				await restart(); runner = makeRunner();
				breakStanding = mode === "restart unreadable standing";
				try { await runner.recover(); } finally { breakStanding = false; }
				assert.equal(bindingReads, 0, "recovery does not read binding");
				assert.equal(standingReads, 0, "recovery does not read standing");
			}
			bindingIn = undefined;
			const tick = await runner.reserve({ ...req, due });
			if (tick.ok) await runner.dispatch(tick.ticket);
			assert.equal(runs, launched, `${mode}: the due scan never invokes the same occurrence again`);
			const expected = spent(before, mode === "live mismatch" ? undefined : "pi² restarted while the check was running.");
			assert.deepEqual(await committed(), expected, mode);
			assert.deepEqual(await slots(), {});
			assert.deepEqual(await queue(), beforeQueue);
			assert.deepEqual(notifications, beforeNotices);
			at = expected.nextRunAt;
			assert.ok((await runner.reserve({ ...req, due: at })).ok, `${mode}: the next occurrence can reserve`);
			await runner.stop(); runner = makeRunner();
		}
	} finally { clock.mock.restore(); }
	console.log("ok  guarded completion, cadence, failure recovery, fired ceiling and notification after commit");
});

await withWakeStore(async ({ commit, read, preview }) => {
	const ids = await commit(projectIn);
	await preview();
	await commit((tx) => teamIn(tx, ids));
	wireUsage({ harness: read(), context, settings: {}, providers: {} as never, host: {} as never, log() {}, stopping: () => false });
	wireProjectSpend(async () => 0);
	let busy = true, starts = 0, claims = 0, bindings = 0;
	let preparationGate: ReturnType<typeof deferred<void>> | undefined;
	let prepared = deferred<AbortSignal>();
	const token = {}, handles: object[] = [];
	const spec = { ...draft, kind: "with-launch-seams" };
	defineWakeKind(spec.kind, {
		isCheck: true, carriesOutsideText: false,
		async check() {}, async binding() { const handle = { number: ++bindings }; handles.push(handle); return { digest: "same", handle }; },
		busy: () => busy,
		async prepareRun(_ticket, bound, signal) {
			assert.equal(bound.handle, handles.at(-1));
			prepared.resolve(signal);
			await preparationGate?.promise;
			return { ok: true, prepared: token };
		},
		async run(_ticket, bound, _signal, launch) {
			starts++;
			assert.equal(launch?.prepared, token);
			assert.equal(launch?.current.handle, handles.at(-1), "fresh proof from the committed claim");
			assert.equal(bound.handle, handles.at(-2), "do not replace the reserved handle with a claim handle");
			assert.equal(claims, 1);
			queueMicrotask(() => { busy = true; });
			return { found: [], hit: true };
		},
	});
	const runner = createWakeRunner({ snapshot: (doc) => read().snapshot(doc, context), async commit(fn) {
		const result = await commit(fn);
		if (result && typeof result === "object" && "generation" in result && "missed" in result) claims++;
		return result;
	} }, assert.fail, finishRunIn);
	const { wakeup } = await commit((tx) => saveWakeupIn(tx, spec));
	const card = { ...scope, wakeupId: wakeup.id, id: "seam-card", lead, revision: wakeup.revision, shown: shownOf(wakeup), binding: wakeup.lastBinding };
	await commit(async (tx) => {
		assert(await askWakeupIn(tx, wakeup.id, card, wakeup.revision));
		assert(await allowWakeup(tx, wakeup.id, card, wakeup.revision));
	});
	const req = { ...scope, id: wakeup.id, revision: wakeup.revision };
	assert.deepEqual(await runner.reserve(req), { ok: false, why: "running" });
	assert.equal(await read().snapshot(Slots, context), undefined, "busy refusal takes no slot");
	busy = false;
	const reserved = await runner.reserve(req); assert(reserved.ok);
	busy = true;
	assert.deepEqual(await runner.dispatch(reserved.ticket), { ok: false, why: "running" });
	assert.equal(claims, 0);
	assert.deepEqual((await read().snapshot(Slots, context))?.items, {});
	busy = false;
	const cancellable = await runner.reserve(req); assert(cancellable.ok);
	preparationGate = deferred<void>(); prepared = deferred<AbortSignal>();
	const dispatched = runner.dispatch(cancellable.ticket);
	const signal = await Promise.race([prepared.promise, dispatched.then(() => assert.fail("No preparation"))]);
	try {
		// Start the change while preparation is held, then let both settle so a bad serialization cannot hang the test.
		const cancelled = runner.changeAndCancel((tx) => invalidateWakeRunsIn(tx, scope));
		await Promise.race([cancelled, new Promise<void>((resolve) => setImmediate(resolve))]);
		assert(signal.aborted, "cancellation must not wait behind private preparation");
		await cancelled;
	} finally { preparationGate.resolve(); }
	assert.deepEqual(await dispatched, { ok: false, why: "changed" });
	assert.equal(claims, 0);
	const live = await runner.reserve(req); assert(live.ok);
	assert.deepEqual(await runner.dispatch(live.ticket), { ok: true });
	assert.equal(starts, 1);
	const row = (await read().snapshot(Wakeups, context))!.items[wakeup.id]!;
	assert.equal(row.lastRun?.outcome, "found", "an empty hit is not nothing");
	assert.deepEqual((await read().snapshot(Wakes, context))?.arrived[ids.current]?.map(({ text }) => text), [draft.words]);
	console.log("ok  pre-claim busy, private preparation and typed empty hit");
});
