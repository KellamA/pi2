// Wake-up check reservation, launch and completion (15.8). Placement, timers and request authority are elsewhere.
import { randomUUID } from "node:crypto";
import { type ConversationId, defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { LimitReading } from "./projects.ts";
import { copy } from "./reach.ts";
import { storedProjectTeamsIn, teamName } from "./teams.ts";
import { overBudget } from "./usage.ts";
import { wakeAdmissionIn, type WakeOrigin, type WakeTarget, wakeTargetIn } from "./wakeadmission.ts";
import { arrivedIn, arriveIn, WAKE_NOTE, wakeCapIn, Wakes } from "./wakes.ts";
import { findKey, queueWatcherFind, type FindReceipt } from "./watcherfinds.ts";
import { approvedFind, shownOf, wakeKind, Wakeups, type WakeKind, type WakeScope, type WakeUp } from "./wakeups.ts";
import type { WorkEvent } from "./workeventdelta.ts";

export type RunTicket = { id: string; revision: number; binding: string; generation: number; runId: string };
export type BoundWake = { digest: string; handle: unknown };
type Finds = { found: string[]; partial?: true; hit?: true };
// A completion hook may read and prepare, but must leave writes to this synchronous decision.
type PreparedCompletion = {
	find: Finds;
	/** Private until the final ticket proof; only the work kind may deliver these. */
	workEvents?: readonly WorkEvent[];
	prove(current: BoundWake): "changed" | "unavailable" | undefined;
	apply(): void;
	reset(): void;
};
export type FindResult = Finds | { failed: string } | { changed: true } | { prepared: PreparedCompletion };
export type RunOutcome = { kind: "finished"; result: FindResult } | { kind: "threw" | "aborted" | "uncertain" };
export type RunRefusal = { ok: false; why: "off" | "asking" | "running" | "changed" | "standing" | "paused" | "preview" | "cap" | "unavailable" }
	| { ok: false; why: "budget"; message?: string } | { ok: false; why: "limit"; limit: LimitReading };
type OnSettled = (settle: (accepted: boolean) => void) => void;
type RunPermit = {
	confirmed?: readonly LimitReading[];
	/** Recheck this reservation's identity and coverage, without spending again. */
	claimIn(tx: Tx, wake: Readonly<WakeUp>, target: WakeTarget, onSettled: OnSettled): Promise<RunRefusal | undefined>;
};
type RunNow = { /** Read-only proof of the act and of a device's live standing and visibility. */
	authorize(tx: Tx, wake: Readonly<WakeUp>, final?: true): boolean | Promise<boolean>;
} & (
	// The existing engine-owned receipt seam, not a way to admit a socket request or a person-marked input.
	{ from: { confirmed?: readonly LimitReading[] }; admitIn?: never; overBudget?: never } | {
		from?: never;
		overBudget(): string | undefined;
		/** Last admission check in reserve, once every non-limit refusal has been checked. */
		admitIn(tx: Tx, wake: Readonly<WakeUp>, target: WakeTarget, onSettled: OnSettled): Promise<{ ok: true; permit: RunPermit } | RunRefusal>;
	}
);
export type RunRequest = WakeScope & { id: string; revision: number; now?: RunNow; due?: number };

type Slot = { ticket: RunTicket; owner: string; phase: "reserved" | "claimed"; scope?: WakeScope & Pick<WakeUp, "kind">; foundFor?: WakeTarget; completed?: true };
type SlotsDoc = { items: Record<string, Slot> };
const Slots = defineDoc<SlotsDoc>({
	kind: "pi2.wakeRunSlots", scope: "session", version: 1, initial: () => ({ items: {} }), checkpointWhen: () => true,
});
const refuse = (why: Exclude<RunRefusal["why"], "limit">): RunRefusal => ({ ok: false, why });
const matches = (a: RunTicket, b: RunTicket) => a.id === b.id && a.runId === b.runId && a.generation === b.generation && a.revision === b.revision && a.binding === b.binding;

/** Pair these lifecycle writes with changeAndCancel; use no scope for a preview change. */
export async function invalidateWakeRunsIn(tx: Tx, scope?: WakeScope, previewAt?: number): Promise<void> {
	for (const wake of Object.values((await tx.doc(Wakeups)).items)) {
		if (scope !== undefined && (wake.projectId !== scope.projectId || wake.team !== scope.team)) continue;
		wake.generation++;
		if (previewAt !== undefined && wake.nextRunAt !== null && wake.nextRunAt <= previewAt) wake.heldDue = wake.nextRunAt;
	}
}

// Drift and leftover-claim settlement are pi²'s own narrowing acts, independent of the caller.
async function drift(tx: Tx, wake: WakeUp, kind: WakeKind): Promise<RunRefusal> {
	await kind.resetIn?.(tx, wake.id);
	return recordDrift(wake);
}

function recordDrift(wake: WakeUp): RunRefusal {
	wake.on = false;
	wake.allowed = null;
	wake.nextRunAt = null;
	wake.generation++;
	wake.updatedAt = Date.now();
	wake.offBecause = "This wake-up has changed since it was allowed: allow it again.";
	return refuse("changed");
}

type RecordedRun = { found: number; unqueued?: number; notify?: () => void | Promise<void> };
const couldNotFinish = "The check could not finish.";

function stillCurrent(wake: WakeUp | undefined, ticket: RunTicket, scope: Slot["scope"]): wake is WakeUp {
	const allowed = wake?.allowed;
	return wake !== undefined && wake.generation === ticket.generation && wake.revision === ticket.revision && wake.on &&
		(scope === undefined || (wake.projectId === scope.projectId && wake.team === scope.team && wake.kind === scope.kind)) &&
		allowed != null && allowed.revision === ticket.revision && allowed.binding === ticket.binding && allowed.shown === shownOf(wake);
}

function turnOff(wake: WakeUp, at: number, why: string) {
	wake.on = false;
	wake.nextRunAt = null;
	wake.generation++;
	wake.updatedAt = at;
	wake.offBecause = why;
}

function advance(wake: WakeUp, at: number) {
	delete wake.heldDue;
	wake.nextRunAt = at + wake.every * 60_000;
}

function failedRun(wake: WakeUp, at: number, why: string) {
	advance(wake, at);
	wake.lastRun = { at, outcome: "failed", why };
	if (++wake.failures >= 3) turnOff(wake, at, `It failed three times in a row: ${why}`);
}

/** Fallback after a rolled-back completion, or when its claim is left over after both writes failed. */
async function spendOccurrenceIn(tx: Tx, ticket: RunTicket, scope: Slot["scope"]) {
	const wake = (await tx.doc(Wakeups)).items[ticket.id];
	if (stillCurrent(wake, ticket, scope)) failedRun(wake, Date.now(), couldNotFinish);
}

type Missed = { due: number; started: number };
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function missedLine({ due, started }: Missed): string {
	const from = new Date(due), to = new Date(started);
	const sameDay = from.toDateString() === to.toDateString();
	const two = (n: number) => String(n).padStart(2, "0");
	const show = (d: Date) => `${sameDay ? "" : `${d.getDate()} ${months[d.getMonth()]} `}${two(d.getHours())}:${two(d.getMinutes())}`;
	return `pi² was not running between ${show(from)} and ${show(to)}; this ran once when it started again.`;
}

// A mark may already have been staged when the final proof fails. Roll that transaction back before settling the claim.
class DiscardMarkedCompletion extends Error {
	readonly why: "changed" | "unavailable" | "stale";
	constructor(why: DiscardMarkedCompletion["why"]) { super(); this.why = why; }
}

const readWakes = (tx: Tx) => tx.doc(Wakes);

/** Complete only an invoked or recovered claimed run, in the commit that releases its slot. */
export async function finishRunIn(tx: Tx, ticket: RunTicket, outcome: RunOutcome, from?: WakeOrigin, missed?: Missed): Promise<void | RecordedRun> {
	const slots = (await tx.doc(Slots)).items;
	const slot = slots[ticket.id];
	if (slot?.phase !== "claimed" || !matches(slot.ticket, ticket) || slot.completed) return;
	slot.completed = true;
	if (outcome.kind === "aborted") return;
	const { items } = await tx.doc(Wakeups);
	const initial = items[ticket.id];
	if (initial === undefined) return;
	const { projectId, team, kind: kindId } = slot.scope ?? initial;
	const scope = { projectId, team, kind: kindId };
	if (!stillCurrent(initial, ticket, scope)) return;
	if (outcome.kind === "uncertain") {
		failedRun(initial, Date.now(), "pi² restarted while the check was running.");
		return;
	}
	const kind = wakeKind(kindId);
	let result = outcome.kind === "finished" ? outcome.result : undefined;
	const countOf = (find: FindResult | undefined) => find && "found" in find ? find.found.length || (find.hit ? 1 : 0) : 0;
	const tell = initial.tell;
	if (kind?.firedOnly && tell !== "fired") return;
	const work = kindId === "work" && kind?.firedOnly === true;
	let workEvents: readonly WorkEvent[] | undefined;
	let count = work ? 0 : countOf(result);
	const key = findKey(ticket.id, ticket.runId);
	const confirmed = from?.person !== true && from?.confirmed !== undefined ? copy([...from.confirmed]) : undefined;
	const resolveTarget = async () => {
		const { preview, entry } = await storedProjectTeamsIn(tx, projectId);
		const conversation = entry?.teams[team]?.conversation;
		if (!preview || conversation == null) return;
		const standing = await wakeTargetIn(tx, conversation);
		if (standing.kind !== "lead") return;
		const { target } = standing;
		// An uncommitted work poll, like a text find, cannot follow a changed destination.
		if (!work && tell !== "found") return target;
		if (slot.foundFor?.conversationId === target.conversationId && slot.foundFor.lead === target.lead) return target;
	};
	const changed = result !== undefined && "changed" in result;
	let target: WakeTarget | undefined, bound: BoundWake | undefined, waiting = 0, name!: string;
	let prepared: PreparedCompletion | undefined, arrivals: Awaited<ReturnType<typeof readWakes>> | undefined;
	let sameBinding = false;
	let finds: string[] = [];
	try {
		const boundFor = kind === undefined ? undefined : await resolveTarget();
		if (kind !== undefined && boundFor?.team === team && boundFor.projectId === projectId) {
			try {
				bound = await kind.binding(tx, copy(initial.spec), { ...boundFor });
				sameBinding = bound.digest === ticket.binding;
			} catch (error) { if (!changed) throw error; }
			if (sameBinding || changed || (bound && kind.resetIn)) {
				// Binding is handed this transaction; recheck standing before acting on the result.
				const current = await resolveTarget();
				if (current?.team === team && current.projectId === projectId && current.lead === boundFor.lead &&
					current.conversationId === boundFor.conversationId) target = current;
			}
		}
		if (target && sameBinding) {
			if (result && "found" in result && kind?.completeIn && stillCurrent(items[ticket.id], ticket, scope)) {
				result = result.partial ? { failed: couldNotFinish } : await kind.completeIn(tx, ticket, result);
				if ("prepared" in result) { prepared = result.prepared; result = prepared.find; }
				workEvents = work ? prepared?.workEvents : undefined;
				count = work ? workEvents?.length ?? 0 : countOf(result);
			}
			if (count > 0 && tell === "fired") {
				arrivals = await readWakes(tx);
				waiting = (arrivals.arrived[target.conversationId] ?? []).filter((item) => item.kind === "wakeup" && item.ref === ticket.id).length;
				if (!work && waiting >= 49) name = await teamName(team, tx);
			} else if (count > 0 && tell === "found" && kind?.markFoundIn) {
				finds = result && "found" in result ? result.found : [];
				name = await teamName(team, tx);
				arrivals = await readWakes(tx);
			}
			if (work && prepared) {
				const current = await resolveTarget();
				if (current?.team !== team || current.projectId !== projectId || current.lead !== target.lead ||
					current.conversationId !== target.conversationId) target = undefined;
			}
		}
	} catch { target = undefined; }
	let wake = items[ticket.id];
	if (!stillCurrent(wake, ticket, scope) || (work && (wake.tell !== "fired" || slots[ticket.id] !== slot || !matches(slot.ticket, ticket)))) return;
	if (target && kind && (changed || !sameBinding)) {
		try {
			if (changed) { await drift(tx, wake, kind); return; }
			// A discarded work poll leaves history for its exact approved binding. Admission still resets on drift.
			if (!work) await kind.resetIn?.(tx, wake.id);
		} catch { /* The reset's read failed; spend only the occurrence. */ }
		failedRun(wake, Date.now(), couldNotFinish);
		return;
	}
	if (target === undefined) {
		failedRun(wake, Date.now(), couldNotFinish);
		return;
	}
	const at = Date.now();
	const why = outcome.kind === "threw" ? couldNotFinish
		: result !== undefined && "failed" in result ? result.failed : undefined;
	if (why !== undefined) {
		failedRun(wake, at, why);
		return { found: 0 };
	}
	let receipt: FindReceipt | undefined, queued = wake.pending, unqueued = 0, offBecause: string | undefined;
	let staged = false, added = false;
	if (count > 0 && tell === "found" && kind?.markFoundIn) {
		if (arrivals!.seen[key] !== undefined) return;
		receipt = { key, revision: ticket.revision, binding: ticket.binding, lead: target.lead, conversation: target.conversationId };
		queued = wake.pending.filter(({ run }) => run !== undefined && run.conversation === target.conversationId &&
			run.lead === target.lead && approvedFind(wake, run));
		const before = queued.length;
		const run = { ...receipt, ...(confirmed === undefined ? {} : { confirmed }) };
		for (const text of finds) {
			const queue = queueWatcherFind(queued, { at, text, run }, name);
			({ pending: queued, offBecause } = queue);
			unqueued += queue.unqueued;
		}
		added = queued.length > before;
		if (added) await kind.markFoundIn(tx, target);
		for (const line of [offBecause, unqueued === 0 ? undefined : unqueued === 1
			? "pi² could not keep 1 find chunk." : `pi² could not keep ${unqueued} find chunks.`]) {
			if (line !== undefined) await tx.appendEntry(target.conversationId as unknown as ConversationId, { kind: WAKE_NOTE, data: { findLimit: line } });
		}
		staged = added || offBecause !== undefined || unqueued !== 0;
		const current = staged ? await resolveTarget() : target;
		wake = items[ticket.id];
		if (!current || !stillCurrent(wake, ticket, scope)) throw new DiscardMarkedCompletion("stale");
	}
	if (prepared) {
		// No await from here through the baseline, row, pending and arrival writes for a prepared completion.
		const refused = prepared.prove(bound!);
		if (refused && staged) throw new DiscardMarkedCompletion(refused);
		if (refused === "changed") { prepared.reset(); recordDrift(wake); return; }
		if (refused === "unavailable") { failedRun(wake, at, couldNotFinish); return; }
		prepared.apply();
	}
	advance(wake, at);
	wake.lastRun = { at, outcome: count > 0 ? "found" : "nothing" };
	wake.failures = 0;
	if (count === 0) return { found: 0 };
	wake.found = [...wake.found.slice(-9), at]; // The newest ten timestamps (15.3), not the check's text.
	if (tell === "found") {
		if (!receipt) return { found: count };
		if (offBecause) turnOff(wake, at, offBecause);
		if (added) wake.pending = queued;
		else if (finds.length) return { found: count, unqueued };
	} else if (tell === "fired") {
		if (waiting >= 49) turnOff(wake, at, work ? "50 work-list wakes are waiting: this wake-up was turned off until they are given."
			: `50 finds are waiting for ${name}: it was turned off until they are given.`);
		if (waiting >= 50) return { found: count };
	} else return { found: count };
	const item = workEvents === undefined ? { key, kind: "wakeup" as const, ref: ticket.id,
		label: `wake-up “${wake.title}”`, ended: "fired", text: missed === undefined ? wake.words : `${wake.words}\n\n${missedLine(missed)}`,
		...(receipt === undefined ? {} : { find: receipt }), ...(confirmed === undefined ? {} : { confirmed }) }
		: { key, kind: "wakeup" as const, ref: ticket.id, label: "work-list wake-up", ended: "fired", text: "",
			find: { key, revision: ticket.revision, binding: ticket.binding, lead: target.lead, conversation: target.conversationId },
			workEvents: workEvents.map(({ kind, list, number, author }) => ({ kind, list, number, author })),
			...(confirmed === undefined ? {} : { confirmed }) };
	if (prepared || receipt !== undefined) {
		// Same key deduplication and non-person arrival as arriveIn, using the draft already read above.
		if (!arrivals) throw new Error(couldNotFinish);
		if (arrivals.seen[item.key] === undefined) {
			arrivals.seen[item.key] = Date.now();
			const id = target.conversationId;
			arrivals.arrived[id] = [...(arrivals.arrived[id] ?? []), { ...item, at: Date.now() }];
		}
	} else await arriveIn(tx, target.conversationId, item);
	return { found: count, ...(unqueued ? { unqueued } : {}), notify: () => arrivedIn(target.conversationId) };
}

type Commit = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
type Active = { ticket: RunTicket; req: RunRequest; kind: WakeKind; bound: BoundWake; permit?: RunPermit; abort: AbortController; claimed: boolean; preparing?: true; keepClaim?: true; missed?: Missed };
const kindUnavailable = Symbol("wake-up kind unavailable");
class EmptyReservation extends Error {
	readonly refusal: RunRefusal;
	constructor(refusal: RunRefusal) { super(); this.refusal = refusal; }
}

/** One runner for the engine's exclusively owned store. Change, launch, and completion share its gate. */
export function createWakeRunner({ commit, snapshot }: { commit: Commit; snapshot(token: typeof Slots): Promise<Readonly<SlotsDoc> | undefined> }, log: (line: string) => void,
	completeIn?: typeof finishRunIn, clock = Date.now) {
	const incarnation = randomUUID();
	const active = new Map<string, Active>();
	const backedOff = new Map<string, { revision: number; due: number }>();
	async function checked<T>(id: string, work: () => Promise<T>, req?: RunRequest): Promise<T | RunRefusal> {
		try { return await work(); }
		catch (error) {
			if (error instanceof EmptyReservation) return error.refusal;
			if (error === kindUnavailable && req?.due !== undefined) {
				// The failed check or bind rolled back. Write its hold separately, without keeping any of its writes.
				try { await commit((tx) => rememberHold(tx, req)); }
				catch { backedOff.set(id, { revision: req.revision, due: req.due }); }
			}
			if (error !== kindUnavailable) log(`Wake-up ${id} could not be checked.`);
			return refuse("unavailable");
		}
	}
	function gateCommit<T extends { ok: true } | RunRefusal>(manual: boolean, fn: (tx: Tx, onSettled: OnSettled) => Promise<T>): Promise<T> {
		if (!manual) return commit((tx) => fn(tx, () => {}));
		let settle: ((accepted: boolean) => void) | undefined;
		return commit((tx) => fn(tx, (done) => { settle = done; })).then((result) => {
			settle?.(result.ok || result.why === "limit");
			return result;
		}, (error) => { settle?.(false); throw error; });
	}
	const budgetRefusal = (message: string | undefined) => message === undefined ? undefined : { ok: false, why: "budget", message } as const;
	async function lastPersonGate(tx: Tx, now: RunNow, wake: Readonly<WakeUp>) {
		if (!await now.authorize(tx, wake, true)) return refuse("standing");
		return budgetRefusal(now.overBudget?.());
	}
	async function authorizedWakeIn(tx: Tx, req: RunRequest) {
		const wake = (await tx.doc(Wakeups)).items[req.id];
		if (wake?.projectId === req.projectId && wake.team === req.team && (!req.now || await req.now.authorize(tx, wake))) return wake;
	}
	async function launchIn(tx: Tx, req: RunRequest, hasSlots: boolean, ticket?: RunTicket) {
		const wake = await authorizedWakeIn(tx, req);
		if (wake === undefined) return refuse("standing");
		const { preview, entry } = await storedProjectTeamsIn(tx, wake.projectId);
		const conversation = entry?.teams[wake.team]?.conversation;
		if (!preview) return refuse("preview");
		if (conversation == null) return refuse("standing");
		// Run Now checks the project's limit only at final admission, with its exact Start key.
		const admission = req.now?.admitIn ? await wakeTargetIn(tx, conversation)
			: await wakeAdmissionIn(tx, conversation, { confirmed: req.now?.from?.confirmed }, "nextIdle");
		if (!("target" in admission) || admission.target.projectId !== wake.projectId || admission.target.team !== wake.team) {
			return refuse(admission.kind === "hold" && admission.why !== "limit" ? admission.why : "standing");
		}
		if (wake.revision !== req.revision || (ticket && wake.generation !== ticket.generation) ||
			(req.due !== undefined && (wake.nextRunAt !== req.due || req.due > clock()))) return refuse("changed");
		if (!wake.on) return refuse("off");
		if (wake.allowed === null) {
			const asking = wake.kind === "command" && wake.asking !== null
				? await (await import("./checks.ts")).commandCheckAskingIn(tx, wake, admission.target) : wake.asking;
			return refuse(asking === null ? "off" : "asking");
		}
		if (admission.kind === "hold") return { ok: false, why: "limit", limit: admission.limit } as const;
		const slots = hasSlots ? (await tx.doc(Slots)).items : undefined;
		const slot = slots?.[wake.id];
		if (ticket) {
			if (slot?.owner !== incarnation || slot.phase !== "reserved" || !matches(slot.ticket, ticket)) return refuse("changed");
		} else if (slot) {
			if (slot.owner !== incarnation || active.has(slot.ticket.runId)) return refuse("running");
			delete slots![wake.id]; // A failed release from this engine, not another live reservation.
			if (slot.phase === "claimed") {
				await spendOccurrenceIn(tx, slot.ticket, slot.scope);
				return refuse("changed"); // This commit settles the old occurrence, never starts a new one.
			}
		}
		const kind = wakeKind(wake.kind);
		if (kind === undefined) return refuse("unavailable");
		if (kind.firedOnly && wake.tell !== "fired") return refuse("changed");
		const { allowed } = wake;
		if (allowed.revision !== wake.revision) return ticket ? refuse("changed") : drift(tx, wake, kind);
		if (allowed.shown !== shownOf(wake)) return drift(tx, wake, kind);
		const spec = copy(wake.spec);
		try { await kind.check(tx, spec, admission.target); } catch { throw kindUnavailable; }
		const bindingSpec = copy(wake.spec);
		let bound: BoundWake;
		try { bound = await kind.binding(tx, bindingSpec, admission.target); } catch { throw kindUnavailable; }
		if (bound.digest !== allowed.binding) return drift(tx, wake, kind);
		if (ticket && bound.digest !== ticket.binding) return refuse("changed");
		if (kind.busy?.()) return refuse("running");
		if (req.now?.overBudget) {
			const budget = budgetRefusal(req.now.overBudget());
			if (budget) return budget;
			if (await wakeCapIn(tx, admission.target.conversationId) !== null) return refuse("cap");
		} else if (overBudget()) return refuse("budget");
		return { ok: true, wake, kind, bound, slots, target: admission.target } as const;
	}
	async function rememberHold(tx: Tx, req: RunRequest) {
		if (req.due === undefined) return;
		const wake = (await tx.doc(Wakeups)).items[req.id];
		if (wake?.on && wake.revision === req.revision && wake.nextRunAt === req.due) wake.heldDue = req.due;
	}
	let tail = Promise.resolve(), stopped = false;
	function serial<T>(fn: () => Promise<T>): Promise<T> {
		const next = tail.then(fn);
		tail = next.then(() => {}, () => {});
		return next;
	}
	async function notify(id: string, after: RecordedRun["notify"]) {
		try { await after?.(); }
		catch { log(`Wake-up ${id} could not notify its conversation.`); }
	}
	async function finish(run: Active, outcome?: RunOutcome) {
		const release = (result?: RunOutcome, fallback = false, discarded?: DiscardMarkedCompletion) => commit(async (tx) => {
			const { items } = await tx.doc(Slots);
			const slot = items[run.ticket.id];
			if (slot?.owner !== incarnation || !matches(slot.ticket, run.ticket)) return;
			const confirmed = run.permit?.confirmed ?? run.req.now?.from?.confirmed;
			if (fallback && slot.phase === "claimed" && result?.kind !== "aborted") {
				if (discarded?.why === "changed") {
					const wake = (await tx.doc(Wakeups)).items[run.ticket.id];
					if (stillCurrent(wake, run.ticket, slot.scope)) await drift(tx, wake, run.kind);
				} else if (discarded?.why !== "stale") await spendOccurrenceIn(tx, run.ticket, slot.scope);
			}
			const recorded = !fallback && result ? await completeIn?.(tx, run.ticket, result, confirmed === undefined ? undefined : { confirmed }, run.missed) : undefined;
			delete items[run.ticket.id];
			return recorded;
		});
		const failed = () => log(`Wake-up ${run.ticket.id} could not record its run.`);
		try {
			if (run.keepClaim) return; // An invoked check stopped with the engine is uncertain on restart.
			const recorded = await release(outcome);
			await notify(run.ticket.id, recorded?.notify);
			return recorded?.found;
		}
		catch (error) {
			const discarded = error instanceof DiscardMarkedCompletion ? error : undefined;
			if (!discarded) failed();
			if (outcome) { try { await release(outcome, true, discarded); } catch { failed(); } }
		} finally { active.delete(run.ticket.runId); }
	}
	async function cancel(runs: Active[], shutdown = false) {
		for (const run of runs) {
			if (!shutdown) delete run.keepClaim;
			else if (run.claimed && !run.abort.signal.aborted) run.keepClaim = true;
			run.abort.abort();
		}
		for (const run of runs) if (!run.claimed) await finish(run);
	}
	return {
		reserve: (request: RunRequest) => serial(() => checked(request.id, async () => {
			if (stopped) return refuse("unavailable");
			const { now } = request;
			const req = { ...request, now: now?.from ? { ...now, from: copy(now.from) } : now && { ...now } };
			// tx.doc materializes an absent document, even on a read. Only a reservation may create this one.
			const hasSlots = (await snapshot(Slots)) !== undefined;
			const prepared = await gateCommit(req.now?.admitIn !== undefined, async (tx, onSettled) => {
				const ready = await launchIn(tx, req, hasSlots);
				if (!ready.ok) { await rememberHold(tx, req); return ready; }
				const { id, revision, generation } = ready.wake;
				const admission = req.now?.admitIn && await req.now.admitIn(tx, ready.wake, ready.target, onSettled);
				const slots = ready.slots ?? (admission?.ok === false || stopped ? undefined : (await tx.doc(Slots)).items);
				const reject = (refusal: RunRefusal) => {
					if (ready.slots === undefined && slots !== undefined) throw new EmptyReservation(refusal);
					return refusal;
				};
				if (req.now?.admitIn) {
					const denial = await lastPersonGate(tx, req.now, ready.wake);
					if (denial) return reject(denial);
				}
				if (stopped || slots?.[id] !== undefined) return reject(refuse(stopped ? "unavailable" : "running"));
				if (admission?.ok === false) return admission;
				if (ready.kind.firedOnly && ready.wake.tell !== "fired") return reject(refuse("changed"));
				const ticket = Object.freeze({ id, revision, generation, binding: ready.bound.digest, runId: randomUUID() });
				const { projectId, team, kind } = ready.wake;
				slots![id] = { ticket: { ...ticket }, owner: incarnation, phase: "reserved", scope: { projectId, team, kind } };
				return { ok: true, ticket, kind: ready.kind, bound: ready.bound, permit: admission?.permit } as const;
			});
			if (!prepared.ok) return prepared;
			const { ticket, kind, bound, permit } = prepared;
			active.set(ticket.runId, { ticket, kind, bound, permit, req, abort: new AbortController(), claimed: false });
			return { ok: true, ticket } as const;
		}, request)),
		async dispatch(ticket: RunTicket, request?: RunRequest): Promise<{ ok: true; found?: number } | RunRefusal> {
			const pinned = active.get(ticket.runId);
			let preparation: Awaited<ReturnType<NonNullable<WakeKind["prepareRun"]>>> | undefined;
			if (pinned && matches(pinned.ticket, ticket) && pinned.kind.prepareRun && !stopped) {
				if (pinned.preparing || pinned.claimed) return refuse("running");
				pinned.preparing = true;
				// A kind's value owner may need to commit a repair or take a gate of its own.
				preparation = await checked(ticket.id, () => pinned.kind.prepareRun!(pinned.ticket, pinned.bound, pinned.abort.signal));
			}
			const start = await serial(async () => {
				const run = active.get(ticket.runId);
				if (!run || !matches(run.ticket, ticket)) {
					if (request?.now && request.id === ticket.id) return checked(ticket.id, () => commit(async (tx) => {
						const wake = await authorizedWakeIn(tx, request);
						if (!wake) return refuse("standing");
						const { preview, entry } = await storedProjectTeamsIn(tx, wake.projectId);
						if (!preview) return refuse("preview");
						const to = entry?.teams[wake.team]?.conversation;
						const standing = to == null ? undefined : await wakeTargetIn(tx, to, true);
						return refuse(standing?.kind === "lead" && standing.target.team === wake.team &&
							standing.target.projectId === wake.projectId ? "changed" : "standing");
					}));
					return refuse("changed");
				}
				if (run.claimed) return refuse("running");
				if (stopped) { await finish(run); return refuse("unavailable"); }
				const claim = await checked(run.ticket.id, () => gateCommit(run.permit !== undefined, async (tx, onSettled) => {
					const ready = await launchIn(tx, run.req, true, run.ticket);
					if (!ready.ok) { await rememberHold(tx, run.req); return ready; }
					if (preparation?.ok === false) {
						if (preparation.why === "changed") return drift(tx, ready.wake, ready.kind);
						await rememberHold(tx, run.req);
						return preparation;
					}
					if (ready.kind.prepareRun && (preparation === undefined || pinned !== run || ready.kind !== run.kind)) return refuse("changed");
					if (run.permit) {
						const refusal = await run.permit.claimIn(tx, ready.wake, ready.target, onSettled);
						const denial = await lastPersonGate(tx, run.req.now!, ready.wake);
						if (denial) return denial;
						if (stopped) return refuse("changed");
						if (refusal !== undefined) return refusal;
					}
					if (ready.kind.firedOnly && ready.wake.tell !== "fired") return refuse("changed");
					const slot = ready.slots![ticket.id]!;
					slot.phase = "claimed";
					if (ready.wake.tell === "found" || ready.wake.kind === "work") slot.foundFor = ready.target;
					const due = run.req.due, started = clock();
					const backoff = backedOff.get(ticket.id);
					const pausedForRetry = backoff !== undefined && backoff.due === due && backoff.revision === ticket.revision;
					const missed = due !== undefined && ready.wake.heldDue !== due && !pausedForRetry && started - due >= 5 * 60_000 ? { due, started } : undefined;
					if (due !== undefined) ready.wake.heldDue = due; // A claimed occurrence is not a fresh missed timer on restart.
					return { ok: true, kind: ready.kind, bound: ready.bound, generation: ready.wake.generation, missed } as const;
				}), run.req);
				if (!claim.ok) { await finish(run); return claim; }
				const budget = budgetRefusal(run.req.now?.overBudget?.());
				if (budget) { await finish(run); return budget; }
				// No yield between this gate and invocation. Claim's generation stays current under serial().
				if (stopped || run.abort.signal.aborted || claim.generation !== run.ticket.generation) {
					await finish(run);
					return refuse("changed");
				}
				run.claimed = true;
				backedOff.delete(ticket.id);
				run.missed = claim.missed;
				const result = (async (): Promise<RunOutcome> => {
					try {
						const launch = preparation?.ok ? { prepared: preparation.prepared, current: claim.bound } : undefined;
						return { kind: "finished", result: await claim.kind.run(run.ticket, run.bound, run.abort.signal, launch) };
					}
					catch { if (!run.abort.signal.aborted) log(`Wake-up ${run.ticket.id} threw during its run.`); return { kind: "threw" }; }
				})();
				return { ok: true, run, result } as const;
			});
			if (!start.ok) return start;
			const outcome = await start.result;
			const found = await serial(() => finish(start.run, start.run.abort.signal.aborted ? { kind: "aborted" } : outcome));
			return { ok: true, ...(start.run.permit && found !== undefined ? { found } : {}) };
		},
		changeAndCancel: <T>(changeIn: (tx: Tx) => Promise<T>, beforeCommit?: () => Promise<void>) => serial(async () => {
			await beforeCommit?.();
			const { value, cancelled } = await commit(async (tx) => {
				const value = await changeIn(tx);
				if (active.size === 0) return { value, cancelled: [] };
				const { items } = await tx.doc(Wakeups);
				return { value, cancelled: [...active.values()].filter(({ ticket }) => items[ticket.id]?.generation !== ticket.generation) };
			});
			await cancel(cancelled);
			return value;
		}),
		stop() {
			stopped = true;
			return serial(() => cancel([...active.values()], true));
		},
		/** Run at startup, with exclusive ownership; do not resurrect a ticket even if it was only reserved. */
		recover: () => serial(async () => {
			if (await snapshot(Slots) === undefined) return;
			await commit(async (tx) => {
				const { items } = await tx.doc(Slots);
				for (const [id, slot] of Object.entries(items)) {
					if (slot.owner === incarnation) continue;
					if (slot.phase === "claimed") await completeIn?.(tx, copy(slot.ticket), { kind: "uncertain" });
					delete items[id];
				}
			});
		}),
	};
}
