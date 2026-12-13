// Work-list wake-ups (15.8). Nothing registers this kind until cutover.
import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import { CheckSeen } from "./checks.ts";
import type { WakeTarget } from "./wakeadmission.ts";
import { commitWakes } from "./wakes.ts";
import type { BoundWake, RunTicket } from "./wakeupruns.ts";
import { defineWakeKind, type WakeKind, WakeKindRefusal } from "./wakeups.ts";
import { diffWorkSnapshot, parseWorkWakeSpec, type WorkSnapshot, type WorkWakeSpec } from "./workeventdelta.ts";
import { bindLocalWorkSiteIn, type LocalWorkSite, readLocalWorkSnapshotIn } from "./workeventlocal.ts";

/** Resolve the exact canonical list with live read standing; the digest pins the owner and backend identity. */
export type WorkWakeSource = {
	bindIn(tx: Tx, spec: WorkWakeSpec, target: WakeTarget): Promise<BoundWake>;
	read(bound: BoundWake, signal: AbortSignal): Promise<WorkSnapshot>;
};

type Complete = Extract<WorkSnapshot, { state: "complete" }>;
const failed = { failed: "The work list could not be read." };
const failedSnapshot = { state: "failed" } as const;
const openedLimit = 10_000;
const localSource: WorkWakeSource = {
	async bindIn(tx, spec, target) {
		const site = await bindLocalWorkSiteIn(tx, target, spec.list);
		if (site === undefined) throw new WakeKindRefusal("Choose a work list this lead can read.");
		return { digest: site.owner, handle: site };
	},
	async read({ handle }, signal) {
		let snapshot: Awaited<ReturnType<typeof readLocalWorkSnapshotIn>> | undefined;
		const observed = new Error();
		try {
			// Durable's Tx.doc can create a missing backing document. Take the detached observation
			// under the commit gate, then roll the entire read back, including any empty drafts.
			await commitWakes(async (tx) => {
				if (!signal.aborted) snapshot = await readLocalWorkSnapshotIn(tx, handle as LocalWorkSite);
				throw observed;
			});
		} catch (error) { if (error !== observed) return failedSnapshot; }
		return snapshot?.state !== "complete" || signal.aborted ? failedSnapshot : {
			state: "complete", rows: snapshot.items.filter(({ open }) => open).map(({ number, recorded }) =>
				({ kind: "issue", number, ...(recorded === undefined ? {} : { opener: { recorded } }) })),
		};
	},
};

// Only this kind owns the optional work binding stamp. Other memory in the row is not ours to reset.
type WorkMemory = { workBinding?: string };

export function makeWorkWakeKind(source: WorkWakeSource = localSource): WakeKind {
	const bindings = new WeakMap<BoundWake, { spec: WorkWakeSpec; sourceBound: BoundWake }>();
	const observations = new WeakMap<object, { ticket: RunTicket; spec: WorkWakeSpec; snapshot: Complete; signal: AbortSignal }>();
	async function binding(tx: Tx, input: unknown, target: WakeTarget): Promise<BoundWake> {
		try {
			const spec = parseWorkWakeSpec(input);
			const sourceBound = await source.bindIn(tx, spec, target);
			if (!spec.list.startsWith("gh:") && spec.events.some((kind) => kind !== "itemOpened"))
				throw new WakeKindRefusal("Pull requests and label changes are available only on GitHub lists.");
			const digest = createHash("sha256").update(JSON.stringify([
				"work", target.projectId, target.team, target.lead, spec.list, [...spec.events].sort(), sourceBound.digest,
			])).digest("hex");
			const bound = Object.freeze({ digest, handle: sourceBound });
			bindings.set(bound, { spec, sourceBound });
			return bound;
		} catch (error) {
			if (error instanceof WakeKindRefusal) throw error;
			throw new WakeKindRefusal("Choose a readable work list and its wake events.");
		}
	}
	return {
		isCheck: false,
		carriesOutsideText: false,
		firedOnly: true,
		async check(tx, spec, target) { await binding(tx, spec, target); },
		binding,
		async run(ticket, bound, signal) {
			const pinned = bindings.get(bound);
			if (!pinned || bound.digest !== ticket.binding || signal.aborted) return failed;
			try {
				const snapshot = await source.read(pinned.sourceBound, signal);
				if (signal.aborted || snapshot.state !== "complete") return failed;
				const result = { found: [] };
				observations.set(result, { ticket, spec: pinned.spec, snapshot, signal });
				return result;
			} catch { return failed; }
		},
		async completeIn(tx, ticket, result) {
			const observed = observations.get(result);
			if (result.partial || !observed || observed.ticket !== ticket || observed.signal.aborted) return failed;
			const { spec, snapshot } = observed;
			if (snapshot.rows.some(({ number }) => !Number.isSafeInteger(number) || number < 1)) return failed;
			const first = diffWorkSnapshot(spec, snapshot)!;
			// An overfull live set cannot be replayed quietly with a bounded baseline.
			if (first.seen.opened.length > openedLimit) return { failed: "The work list has too many open items." };
			const { items } = await tx.doc(CheckSeen);
			const row = items[ticket.id] as (NonNullable<typeof items[string]> & WorkMemory) | undefined;
			const prior = row?.revision === ticket.revision && row.workBinding === ticket.binding && row.initialized ? row.workSeen : undefined;
			const next = prior === undefined ? first : diffWorkSnapshot(spec, snapshot, prior)!;
			if (next.seen.opened.length > openedLimit) {
				// Keep live keys and then newest retained history. A forgotten closed key can fire on reopening.
				const open = new Set(first.seen.opened);
				next.seen.opened = [...next.seen.opened.filter((key) => !open.has(key)), ...open].slice(-openedLimit);
			}
			function reset() {
				if (row) { delete row.workSeen; delete row.workBinding; }
			}
			const prepared = {
				workEvents: next.events,
				find: { found: [] },
				prove(current: BoundWake) {
					if (observed.signal.aborted || !bindings.has(current)) return "unavailable" as const;
					if (current.digest !== ticket.binding) return "changed" as const;
				},
				apply() {
					const work = { revision: ticket.revision, initialized: true, workBinding: ticket.binding, workSeen: next.seen };
					if (row) Object.assign(row, work);
					else items[ticket.id] = work;
				},
				reset,
			};
			return { prepared };
		},
		async resetIn(tx, id) {
			const row = (await tx.doc(CheckSeen)).items[id];
			if (row) { delete row.workSeen; delete (row as WorkMemory).workBinding; }
		},
	};
}

export function registerWorkWakeKind(source?: WorkWakeSource): void {
	defineWakeKind("work", makeWorkWakeKind(source));
}
