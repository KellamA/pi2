// Unpublished wake-up rows and counts. The caller supplies a single clock reading and connection authority.
import { types } from "node:util";
import type { ConversationId, Cursor, EntryId, Tx } from "@earendil-works/pi-durable";
import { Projects } from "./projects.ts";
import { deviceSeesIn, PREVIEW_UNREADABLE, storedProjectTeamsIn, teamsEventIn, teamsOn, type TeamsEvent, type TeamsViewer } from "./teams.ts";
import { wakeTargetIn } from "./wakeadmission.ts";
import { recentWakes, WAKE_ENTRY, WAKE_HOUR_MS, Wakes, wakesEventOf } from "./wakes.ts";
import { wakeKind, wakeSiteIn, Wakeups, type WakeUp } from "./wakeups.ts";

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

/** Read the newest dated segment of this conversation's own transcript for the day and hour counts. */
export async function wakePlacementsIn(tx: Tx, id: number, now = Date.now()): Promise<WakePlacement[] | undefined> {
	try {
		const conversationId = id as unknown as ConversationId;
		const conversation = await tx.conversation(conversationId);
		if (conversation === undefined) return undefined;
		const cut = Math.min(dayOf(now).start, now - WAKE_HOUR_MS);
		// Durable's entry IDs are ordered. Bound the scan itself so SQLite never fills a page from a parent.
		const minEntryId = conversation.parent === undefined ? undefined : (Number(conversation.parent.at) + 1) as EntryId;
		const placements: WakePlacement[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await tx.scanEntries({ conversationId, minEntryId, order: "descending" }, 200, cursor);
			for (const entry of page.items) {
				if (entry.conversationId !== conversationId) return placements;
				// Display-only entries have no time; keep looking for a dated boundary.
				const message = entry.model?.[0];
				if (message !== undefined && Number.isSafeInteger(message.timestamp) && message.timestamp < cut) return placements;
				if (entry.kind !== WAKE_ENTRY) continue;
				const data = record(entry.data);
				if (data?.findDelivery === true) continue;
				const automatic = data?.automatic === true;
				const wakeups = new Set<string>();
				if (Array.isArray(data?.items)) for (const item of data.items) {
					const row = record(item);
					if (row?.kind === "wakeup" && typeof row.ref === "string") wakeups.add(row.ref);
				}
				if (!automatic && wakeups.size === 0) continue;
				// Durable stamps this message in appendInput, at placement, not at steer acceptance.
				if (message?.role !== "user" || !Number.isSafeInteger(message.timestamp)) return undefined;
				placements.push({ at: message.timestamp, automatic, wakeups: [...wakeups] });
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return placements;
	} catch { return undefined; }
}

export async function leadCountsIn(tx: Tx, now: number, readPlacements: typeof wakePlacementsIn = wakePlacementsIn): Promise<LeadCounts | undefined> {
	const counts: LeadCounts = {};
	const { start } = dayOf(now);
	try {
		if (!(await storedProjectTeamsIn(tx, "")).preview) return undefined;
		const { projects } = await tx.doc(Projects);
		const wakes = await tx.doc(Wakes);
		for (const [projectId, project] of Object.entries(projects)) {
			try {
				if (!await teamsOn(projectId, tx)) continue;
				const { entry } = await storedProjectTeamsIn(tx, projectId);
				if (entry === undefined) continue;
				const teams = entry.teams;
				for (const id of new Set([project.conversation, ...Object.values(teams).map((team) => team.conversation)])) {
					if (id === null || !Number.isSafeInteger(id) || id <= 0) continue;
					try {
						const standing = await wakeTargetIn(tx, id, true); // Paused is still live for reads.
						if (standing.kind !== "lead" || standing.target.conversationId !== id || standing.target.projectId !== projectId) continue;
						const key = String(id);
						const stamps = Object.hasOwn(wakes.woken, key) ? wakes.woken[key] : [];
						if (!Array.isArray(stamps) || !stamps.every(Number.isSafeInteger)) continue;
						const entries = await readPlacements(tx, id, now);
						if (entries === undefined) continue;
						const today = entries.filter((e) => e.automatic && e.at >= start && e.at <= now).length;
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
		if (entry.at > now) {
			if (entry.automatic || entry.wakeups.length !== 0) next = Math.min(next, entry.at);
			continue;
		}
		if (entry.wakeups.length !== 0) expires(entry.at);
		if (entry.automatic && entry.at >= start) next = Math.min(next, end);
	}
	return Number.isFinite(next) ? next : undefined;
}

export function wokenThisHour(id: string, entries: readonly WakePlacement[], now: number): number {
	return entries.filter((entry) => entry.at <= now && entry.at > now - WAKE_HOUR_MS && entry.wakeups.includes(id)).length;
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
export type WakeUpRow = Omit<WakeUp, "pending" | "allowed" | "generation" | "lastBinding" | "heldDue" | "spec"> & {
	allowed: boolean; pending: number; wokenThisHour: number; spec?: RowSpec;
};
export type WakeRowClient = { kind: "mac"; authenticated: boolean } | { kind: "device"; seesList: (list: string) => boolean };

// undefined for a kind with no list, null for a work wake-up whose list cannot be resolved.
const wakeListOf = (wake: Readonly<WakeUp>) => wake.kind !== "work" ? undefined : typeof wake.spec.list === "string" ? wake.spec.list : null;

export async function deviceWakeVisibleIn(tx: Tx, wake: Readonly<WakeUp>, sees: (tx: Tx, target: Parameters<typeof deviceSeesIn>[1]) => boolean | Promise<boolean> = deviceSeesIn) {
	if (!await sees(tx, { wakeup: wake.id })) return false;
	const list = wakeListOf(wake);
	return list === undefined || (list !== null && await sees(tx, { list }));
}

const deviceRows = new WeakMap<object, string | undefined>();
export function isDeviceWakeRow(value: unknown, seesList: (list: string) => boolean): value is WakeUpRow {
	if (value === null || typeof value !== "object" || !deviceRows.has(value)) return false;
	const list = deviceRows.get(value);
	return list === undefined || seesList(list);
}

const commandMode = (value: unknown): value is CommandMode => value === "nonempty" || value === "changed";
const workEvent = (value: unknown): value is WorkEvent => value === "itemOpened" || value === "pullOpened" || value === "labelAdded";
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function plainProjection(value: unknown): Record<string, unknown> | undefined {
	const object = record(value);
	if (object === undefined || types.isProxy(object)) return;
	const prototype = Object.getPrototypeOf(object);
	if (prototype !== null && prototype !== Object.prototype) return;
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of Reflect.ownKeys(object)) {
		const field = Object.getOwnPropertyDescriptor(object, key);
		if (field === undefined || !Object.hasOwn(field, "value")) return;
		if (typeof key === "string" && field.enumerable) copy[key] = field.value;
	}
	return copy;
}

function deviceEvents(value: unknown): WorkEvent[] | undefined {
	if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) return;
	const length = value.length;
	if (length < 1 || length > 3) return; // 15.8 lists exactly three distinct event kinds.
	const events: WorkEvent[] = [];
	for (let index = 0; index < length; index++) {
		const field = Object.getOwnPropertyDescriptor(value, index);
		if (field === undefined || !field.enumerable || !Object.hasOwn(field, "value") || !workEvent(field.value) || events.includes(field.value)) return;
		events.push(field.value);
	}
	return events;
}

function specFor(kind: string, value: unknown, device: boolean): RowSpec | undefined {
	const spec = device ? plainProjection(value) : record(value);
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
			if (device) {
				const { argumentCount } = spec;
				return typeof server === "string" && count(argumentCount) ? { server, tool, wakeForExisting, argumentCount } : undefined;
			}
			const args = record(spec.arguments);
			if (typeof serverId === "string" && args !== undefined) return { serverId, tool, wakeForExisting, argumentCount: Object.keys(args).length };
			return;
		}
		case "work": {
			const { list, events } = spec;
			if (typeof list !== "string") return;
			if (device) {
				const copied = deviceEvents(events);
				return copied === undefined ? undefined : { list, events: copied };
			}
			if (Array.isArray(events) && events.length > 0 && new Set(events).size === events.length && Array.from(events).every(workEvent)) return { list, events: [...events] };
		}
	}
}

/**
 * Build all views from one transaction and one clock. Never pass the socket or Mac's rows to the device pick. Stored
 * parts (`wireTeamsPartIn`) are read for the authenticated Mac and the device alone, each after its own tree projection;
 * the shared socket view never has one, and without `includeMac` nothing of the Mac's is read.
 */
export async function wakeViewsIn(tx: Tx, now: number, storedWakeups: boolean, placements: typeof wakePlacementsIn = wakePlacementsIn, includeMac = true) {
	const socket = await teamsEventIn(tx, "socket", false).catch(() => { throw new Error(PREVIEW_UNREADABLE); });
	if (!socket.preview || Object.keys(socket.projects).length === 0) return undefined;
	const memo = new Map<number, Promise<WakePlacement[] | undefined>>();
	const read: typeof wakePlacementsIn = (_tx, id) => {
		let found = memo.get(id);
		if (found === undefined) memo.set(id, found = placements(tx, id, now));
		return found;
	};
	const mac = includeMac ? await teamsEventIn(tx, "mac") : undefined;
	const device = await teamsEventIn(tx, "device");
	// The legacy greeting uses the last safe rows. Never feed that cache back into a fresh read.
	for (const event of [socket, mac, device]) for (const row of Object.values(event?.projects ?? {})) delete row.wakeups;
	const woke = await tx.doc(Wakes);
	const counts = await leadCountsIn(tx, now, read);
	const { projects } = await tx.doc(Projects);
	const deviceLeads: Record<string, { projectId: string; team: string }> = {};
	for (const [projectId, row] of Object.entries(device.projects)) {
		for (const { id: team, conversation } of [{ id: projectId, conversation: projects[projectId]?.conversation }, ...row.teams]) {
			if (conversation == null || !await deviceSeesIn(tx, { team })) continue;
			const standing = await wakeTargetIn(tx, conversation, true);
			if (standing.kind === "lead" && standing.target.team === team && standing.target.projectId === projectId)
				deviceLeads[conversation] = { projectId, team };
		}
	}
	const rows = storedWakeups ? Object.values(JSON.parse(JSON.stringify((await tx.doc(Wakeups)).items)) as Record<string, WakeUp>) : [];
	const views: [TeamsViewer, TeamsEvent][] = [["socket", socket], ["device", device]];
	if (mac !== undefined) views.push(["mac", mac]);
	let next: number | undefined;
	for (const id of Object.keys(counts ?? {})) {
		const entries = await read(tx, Number(id));
		if (entries === undefined) continue;
		const at = wakeCountsChangeAt(woke.woken[id] ?? [], entries, now);
		if (at !== undefined) next = next === undefined ? at : Math.min(next, at);
	}
	for (const wake of rows) {
		const site = await wakeSiteIn(tx, wake, true);
		if (site === undefined) continue;
		const entries = await read(tx, site.conversationId);
		if (entries === undefined) continue;
		const hourly = wokenThisHour(wake.id, entries, now);
		const deviceTeam = device.projects[wake.projectId]?.teams.some(({ id, conversation }) => id === wake.team && conversation === site.conversationId);
		const wakesVisible = deviceTeam && await deviceWakeVisibleIn(tx, wake);
		const asking = wake.kind === "command" && wake.asking !== null
			? await (await import("./checks.ts")).commandCheckAskingIn(tx, wake, site) : wake.asking;
		for (const [viewer, event] of views) {
			const project = event.projects[wake.projectId];
			if (project === undefined || (viewer === "device" && !wakesVisible)) continue;
			const row = wakeUpRowFor(wake, viewer === "device" ? { kind: "device", seesList: () => true }
				: { kind: "mac", authenticated: viewer === "mac" }, hourly, asking);
			if (row !== undefined) ((project.wakeups ??= []) as WakeUpRow[]).push(row);
		}
	}
	return { mac, socket, device, wakes: wakesEventOf(woke, now, counts), deviceCounts: leadCountsForDevice(counts, new Set(Object.keys(deviceLeads))), deviceLeads, next };
}

const deviceWords = {
	failed: new Map<string, string>([["command", "The command failed."], ["tool", "The tool call failed."]]),
	otherFailure: "It failed.",
	three: "It failed three times in a row.",
	again: "Allow this wake-up again.",
};

export function wakeUpRowFor(wake: Readonly<WakeUp>, client: WakeRowClient, wakesThisHour: number,
	asking = wake.kind === "command" ? null : wake.asking): WakeUpRow | undefined {
	const device = client.kind === "device";
	const diagnostics = client.kind === "mac" && client.authenticated;
	const { id, projectId, team, title, words, kind, every, tell, on, revision, nextRunAt, failures, found, lastRun, offBecause, createdAt, updatedAt, createdBy } = wake;
	const list = wakeListOf(wake);
	if (device && list !== undefined && (list === null || !client.seesList(list))) return undefined;
	let spec: RowSpec | undefined;
	if (device) {
		try {
			spec = specFor(kind, wakeKind(kind)?.forDevice?.(structuredClone(wake.spec)), true);
			if (kind === "work" && spec !== undefined && (!("list" in spec) || spec.list !== wake.spec.list)) spec = undefined;
		} catch { /* A missing or unreadable projection never falls back to the raw spec. */ }
	} else if ((kind !== "command" && kind !== "tool") || client.authenticated) spec = specFor(kind, wake.spec, false);
	const row: WakeUpRow = {
		id, projectId, team, title, words, kind, every, tell, on, revision, asking, nextRunAt, failures, found: [...found], createdAt, updatedAt,
		createdBy: createdBy.kind === "person" ? { kind: "person" } : { kind: "proposal", need: createdBy.need },
		allowed: wake.allowed !== null, pending: wake.pending.length, wokenThisHour: wakesThisHour,
		lastRun: lastRun === null ? null : { at: lastRun.at, outcome: lastRun.outcome,
			...(lastRun.why === undefined ? {} : { why: diagnostics ? lastRun.why : deviceWords.failed.get(kind) ?? deviceWords.otherFailure }) },
		...(offBecause === undefined ? {} : { offBecause: diagnostics ? offBecause : offBecause.startsWith("It failed three times in a row") ? deviceWords.three : deviceWords.again }),
		...(spec === undefined ? {} : { spec }),
	};
	if (device) deviceRows.set(row, list ?? undefined);
	return row;
}
