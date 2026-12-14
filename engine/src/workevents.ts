// Work-list wake-ups (15.8). Nothing registers this kind until cutover.
import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import { CheckSeen, type StoredIndexedWorkSeen } from "./checks.ts";
import { copy } from "./reach.ts";
import type { WakeTarget } from "./wakeadmission.ts";
import { commitWakes } from "./wakes.ts";
import type { BoundWake, RunTicket } from "./wakeupruns.ts";
import { defineWakeKind, type WakeKind, WakeKindRefusal } from "./wakeups.ts";
import { diffWorkSnapshotIndexed, parseWorkWakeSpec, type WorkSnapshot, type WorkWakeSpec } from "./workeventdelta.ts";
import { bindLocalWorkSiteIn, type LocalWorkSite, readLocalWorkSnapshotIn } from "./workeventlocal.ts";

/** Resolve the exact canonical list with live read standing; the digest pins the owner and backend identity. */
export type WorkWakeSource = {
	bindIn(tx: Tx, spec: WorkWakeSpec, target: WakeTarget): Promise<BoundWake>;
	read(bound: BoundWake, signal: AbortSignal): Promise<WorkSnapshot>;
};

type Complete = Extract<WorkSnapshot, { state: "complete" }>;
const failed = { failed: "The work list could not be read." };
const failedSnapshot = { state: "failed" } as const;
const liveLimit = 10_000;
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
			if (!Array.isArray(snapshot.rows)) return failed;
			// Bound distinct live keys, never the accumulated history. Repeated keys cost one slot.
			if (snapshot.rows.length > liveLimit) {
				const live = new Set<string>();
				for (const row of snapshot.rows) {
					if ((row?.kind !== "issue" && row?.kind !== "pull") || !Number.isSafeInteger(row.number) || row.number < 1) return failed;
					live.add(`${row.kind}:${row.number}`);
					if (live.size > liveLimit) return { failed: "The work list has too many open items." };
				}
			}
			const { items } = await tx.doc(CheckSeen);
			const row = items[ticket.id];
			let prior: StoredIndexedWorkSeen | undefined;
			// Neither work field means a reset or memory owned by another kind, not a work baseline.
			if (row && (row.workBinding !== undefined || row.workSeen !== undefined)) {
				if (!Number.isSafeInteger(row.revision) || row.revision < 1 || row.revision > ticket.revision) return failed;
				if (row.revision === ticket.revision) {
					if (typeof row.workBinding !== "string" || !/^[0-9a-f]{64}$/.test(row.workBinding) ||
						row.initialized !== true || row.workSeen === undefined) return failed;
					if (row.workBinding === ticket.binding) {
						// Detach the JSON draft before validation. Flat history may already have lost keys;
						// the indexed diff refuses that shape rather than treating it as complete or absent.
						prior = copy(row.workSeen) as StoredIndexedWorkSeen;
					}
				}
			}
			const next = diffWorkSnapshotIndexed(spec, snapshot, prior);
			if (next === undefined) return failed;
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
					const workSeen = next.seen as StoredIndexedWorkSeen;
					const work = { revision: ticket.revision, initialized: true, workBinding: ticket.binding, workSeen };
					if (row) Object.assign(row, work);
					else items[ticket.id] = work;
				},
				reset,
			};
			return { prepared };
		},
		async resetIn(tx, id) {
			const row = (await tx.doc(CheckSeen)).items[id];
			if (row) { delete row.workSeen; delete row.workBinding; }
		},
	};
}

export function registerWorkWakeKind(source?: WorkWakeSource): void {
	defineWakeKind("work", makeWorkWakeKind(source));
}
