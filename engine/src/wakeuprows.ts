// Unpublished wake-up rows and counts. The caller supplies a single clock reading and connection authority.
import type { ConversationId, Cursor, Tx } from "@earendil-works/pi-durable";
import { Projects } from "./projects.ts";
import { Teams, teamsOn } from "./teams.ts";
import { wakeTargetIn } from "./wakeadmission.ts";
import { recentWakes, WAKE_ENTRY, WAKE_HOUR_MS, Wakes } from "./wakes.ts";
import { wakeKind, type WakeUp } from "./wakeups.ts";

export type LeadCounts = Record<string, { thisHour: number; today: number }>;
export type WakePlacement = { at: number; automatic: boolean; wakeups: readonly string[] };

const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function dayOf(now: number) {
	const day = new Date(now);
	const start = day.setHours(0, 0, 0, 0);
	day.setDate(day.getDate() + 1);
	return { start, end: day.setHours(0, 0, 0, 0) };
}

/** An inherited entry may be visible in the transcript but is not a placement owned by this conversation. */
export async function wakePlacementsIn(tx: Tx, id: number): Promise<WakePlacement[] | undefined> {
	try {
		const conversationId = id as unknown as ConversationId;
		if (await tx.conversation(conversationId) === undefined) return undefined;
		const placements: WakePlacement[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await tx.scanEntries({ conversationId }, 200, cursor);
			for (const entry of page.items) {
				if (entry.conversationId !== conversationId || entry.kind !== WAKE_ENTRY) continue;
				const data = record(entry.data);
				const automatic = data?.automatic === true;
				const wakeups = new Set<string>();
				if (Array.isArray(data?.items)) for (const item of data.items) {
					const row = record(item);
					if (row?.kind === "wakeup" && typeof row.ref === "string") wakeups.add(row.ref);
				}
				if (!automatic && wakeups.size === 0) continue;
				// Durable stamps this message in appendInput, at placement, not at steer acceptance.
				const message = entry.model?.[0];
				if (message?.role !== "user" || !Number.isSafeInteger(message.timestamp)) return undefined;
				placements.push({ at: message.timestamp, automatic, wakeups: [...wakeups] });
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return placements;
	} catch { return undefined; }
}

export async function leadCountsIn(tx: Tx, now: number): Promise<LeadCounts | undefined> {
	const counts: LeadCounts = {};
	const { start, end } = dayOf(now);
	try {
		const view = await tx.doc(Teams);
		if (view.preview?.on !== true) return undefined;
		const { projects } = await tx.doc(Projects);
		const wakes = await tx.doc(Wakes);
		for (const [projectId, project] of Object.entries(projects)) {
			try {
				if (!await teamsOn(projectId, tx)) continue;
				const teams = view.projects[projectId]!.teams;
				for (const id of new Set([project.conversation, ...Object.values(teams).map((team) => team.conversation)])) {
					if (id === null || !Number.isSafeInteger(id) || id <= 0) continue;
					try {
						const standing = await wakeTargetIn(tx, id, true); // Paused is still live for reads.
						if (standing.kind !== "lead" || standing.target.conversationId !== id || standing.target.projectId !== projectId) continue;
						const stamps = wakes.woken[String(id)] ?? [];
						if (!Array.isArray(stamps) || !stamps.every(Number.isSafeInteger)) continue;
						const entries = await wakePlacementsIn(tx, id);
						if (entries === undefined) continue;
						const today = entries.filter((e) => e.automatic && e.at >= start && e.at < end).length;
						counts[String(id)] = { thisHour: recentWakes(wakes, String(id), now).length, today };
					} catch { /* Unreadable conversation: omit its key, not a known zero. */ }
				}
			} catch { /* Unreadable project: don't affect the other projects' counts. */ }
		}
	} catch { return undefined; }
	return counts;
}

/** Pass the keys authorized through deviceSeesIn(tx, { team }) for the same live leads. */
export function leadCountsForDevice(counts: Readonly<LeadCounts> | undefined, visible: ReadonlySet<string>): LeadCounts | undefined {
	return counts === undefined ? undefined : Object.fromEntries(Object.entries(counts).filter(([id]) => visible.has(id))
		.map(([id, { thisHour, today }]) => [id, { thisHour, today }]));
}

/** Earliest expiry for one conversation's counts (including per-wake-up rows). No timer is started here. */
export function wakeCountsChangeAt(stamps: readonly number[], entries: readonly WakePlacement[], now: number): number | undefined {
	const { start, end } = dayOf(now);
	let next = Infinity;
	const expires = (at: number) => { if (at + WAKE_HOUR_MS > now) next = Math.min(next, at + WAKE_HOUR_MS); };
	for (const at of stamps) expires(at);
	for (const entry of entries) {
		if (entry.wakeups.length !== 0) expires(entry.at);
		if (entry.automatic && entry.at >= start && entry.at < end) next = Math.min(next, end);
	}
	return Number.isFinite(next) ? next : undefined;
}

export function wokenThisHour(id: string, entries: readonly WakePlacement[], now: number): number {
	return entries.filter((entry) => entry.at > now - WAKE_HOUR_MS && entry.wakeups.includes(id)).length;
}

type CommandMode = "nonempty" | "changed";
type WorkEvent = "itemOpened" | "pullOpened" | "labelAdded";
type CommandRowSpec = { command: string; variables: string[]; when: CommandMode };
type DeviceCommandSpec = { when: CommandMode; variableCount: number };
type ToolFields = { tool: string; argumentCount: number; wakeForExisting: boolean };
type ToolRowSpec = ToolFields & { serverId: string };
type DeviceToolSpec = ToolFields & { server: string };
type WorkWakeSpec = { list: string; events: WorkEvent[] };
type RowSpec = CommandRowSpec | DeviceCommandSpec | ToolRowSpec | DeviceToolSpec | WorkWakeSpec;
export type WakeUpRow = Omit<WakeUp, "pending" | "allowed" | "generation" | "lastBinding" | "spec"> & {
	allowed: boolean; pending: number; wokenThisHour: number; spec?: RowSpec;
};
export type WakeRowClient = { kind: "mac"; authenticated: boolean } | { kind: "device"; seesList: (list: string) => boolean };

const commandMode = (value: unknown): value is CommandMode => value === "nonempty" || value === "changed";
const workEvent = (value: unknown): value is WorkEvent => value === "itemOpened" || value === "pullOpened" || value === "labelAdded";
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function specFor(kind: string, value: unknown, device: boolean): RowSpec | undefined {
	const spec = record(value);
	if (spec === undefined) return undefined;
	switch (kind) {
		case "command": {
			const { when, command, variables, variableCount } = spec;
			if (!commandMode(when)) return;
			if (device) return count(variableCount) && variableCount <= 32 ? { when, variableCount } : undefined;
			if (typeof command === "string" && Array.isArray(variables) && Array.from(variables).every((v) => typeof v === "string")) return { command, variables: [...variables], when };
			return;
		}
		case "tool": {
			const { server, serverId, tool, wakeForExisting } = spec;
			if (typeof tool !== "string" || typeof wakeForExisting !== "boolean") return;
			if (device) return typeof server === "string" && count(spec.argumentCount) ? { server, tool, wakeForExisting, argumentCount: spec.argumentCount } : undefined;
			const args = record(spec.arguments);
			if (typeof serverId === "string" && args !== undefined) return { serverId, tool, wakeForExisting, argumentCount: Object.keys(args).length };
			return;
		}
		case "work": {
			const { list, events } = spec;
			if (typeof list === "string" && Array.isArray(events) && events.length > 0 && new Set(events).size === events.length && Array.from(events).every(workEvent)) return { list, events: [...events] };
		}
	}
}

const deviceWords = {
	failed: new Map<string, string>([["command", "The command failed."], ["tool", "The tool call failed."]]),
	otherFailure: "It failed.",
	three: "It failed three times in a row.",
	again: "Allow this wake-up again.",
};

export function wakeUpRowFor(wake: Readonly<WakeUp>, client: WakeRowClient, wakesThisHour: number): WakeUpRow | undefined {
	const device = client.kind === "device";
	const { id, projectId, team, title, words, kind, every, tell, on, revision, asking, nextRunAt, failures, found, lastRun, offBecause, createdAt, updatedAt, createdBy } = wake;
	if (device && kind === "work" && (typeof wake.spec.list !== "string" || !client.seesList(wake.spec.list))) return undefined;
	let spec: RowSpec | undefined;
	if (device) {
		try {
			spec = specFor(kind, wakeKind(kind)?.forDevice?.(structuredClone(wake.spec)), true);
			if (kind === "work" && spec !== undefined && (!("list" in spec) || spec.list !== wake.spec.list)) spec = undefined;
		} catch { /* A missing or unreadable projection never falls back to the raw spec. */ }
	} else if (kind !== "command" || client.authenticated) spec = specFor(kind, wake.spec, false);
	return {
		id, projectId, team, title, words, kind, every, tell, on, revision, asking, nextRunAt, failures, found: [...found], createdAt, updatedAt,
		createdBy: createdBy.kind === "person" ? { kind: "person" } : { kind: "proposal", need: createdBy.need },
		allowed: wake.allowed !== null, pending: wake.pending.length, wokenThisHour: wakesThisHour,
		lastRun: lastRun === null ? null : { at: lastRun.at, outcome: lastRun.outcome,
			...(lastRun.why === undefined ? {} : { why: device ? deviceWords.failed.get(kind) ?? deviceWords.otherFailure : lastRun.why }) },
		...(offBecause === undefined ? {} : { offBecause: device ? offBecause.startsWith("It failed three times in a row") ? deviceWords.three : deviceWords.again : offBecause }),
		...(spec === undefined ? {} : { spec }),
	};
}
