// The person's wake-up settings (15.4, 15.8). The connection layer is not wired here.
import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import { SETTINGS_ONLY_IN_THE_APP } from "./answers.ts";
import { withdrawNeed } from "./needs.ts";
import { PROJECT_ARCHIVED, Projects } from "./projects.ts";
import { storedProjectTeamsIn, storedTeamIn, type DeviceTarget } from "./teams.ts";
import type { WakeTarget } from "./wakeadmission.ts";
import type { createWakeRunner } from "./wakeupruns.ts";
import { askWakeupIn, deleteWakeupIn, saveWakeupIn, wakeKind, WakeKindRefusal, wakeSiteIn, Wakeups, type WakeCard, type WakeDraft, type WakeUp } from "./wakeups.ts";
import { reloadWakes, Wakes } from "./wakes.ts";

type Maybe<T> = T | Promise<T>;
export type WakeupRequester = {
	provePerson(tx: Tx): Maybe<boolean>;
	device?: { standingIn(tx: Tx): Maybe<string | undefined>; seesIn(tx: Tx, target: DeviceTarget): Maybe<boolean> };
};
export type WakeupSettings = Pick<ReturnType<typeof createWakeRunner>, "changeAndCancel"> & {
	/** Store the kind's actual card in this transaction and return its receipt, not just a proposed id. */
	putCardIn(tx: Tx, wake: Readonly<WakeUp>, target: WakeTarget): Promise<WakeCard>;
};

async function authorize(tx: Tx, who: WakeupRequester) {
	if (!await who.provePerson(tx)) throw new Error(SETTINGS_ONLY_IN_THE_APP);
	const denial = await who.device?.standingIn(tx);
	if (denial !== undefined) throw new Error(denial);
}
const unknownWake = (id: string) => new Error(`Unknown wake-up: ${id}`);
const unknownTeam = (team: string) => new Error(`Unknown team: ${team}`);
// Read in team–wake-up order from the same transaction, then decide without another read.
async function visibilityIn(tx: Tx, { device }: WakeupRequester, team?: string, id?: string) {
	const teamSeen = team === undefined || device === undefined || await device.seesIn(tx, { team });
	const wakeSeen = id === undefined || device === undefined || await device.seesIn(tx, { wakeup: id });
	return () => {
		if (!teamSeen) throw unknownTeam(team!);
		if (!wakeSeen) throw unknownWake(id!);
	};
}
async function previewIn(tx: Tx) {
	if (!(await storedProjectTeamsIn(tx, "")).preview) throw new Error("Teams are off. Turn on the teams preview in Settings first.");
}
async function projectIn(tx: Tx, id: string) {
	const { projects } = await tx.doc(Projects);
	const project = Object.hasOwn(projects, id) ? projects[id] : undefined;
	if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${id}`);
	if (project.archivedAt !== undefined) throw new Error(PROJECT_ARCHIVED);
}

function object(value: unknown, name: string): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`);
	return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string, name: string) {
	if (Object.keys(value).some((key) => !allowed.split(" ").includes(key))) throw new Error(`${name} has unexpected fields`);
}
function text(value: unknown, name: string): string {
	if (typeof value !== "string") throw new Error(`${name} must be text`);
	return value;
}
function draftOf(given: Record<string, unknown>, id?: string): WakeDraft {
	keys(given, "id projectId team title words kind spec every tell on", "wakeup");
	if (typeof given.on !== "boolean") throw new Error("on must be true or false");
	// The store validates the remaining scalar fields with their exact contract sentences.
	return { id, projectId: text(given.projectId, "projectId"), team: text(given.team, "team"), kind: text(given.kind, "kind"),
		spec: object(given.spec, "spec") as JsonObject, title: given.title as string, words: given.words as string,
		every: given.every as number, tell: given.tell as WakeDraft["tell"], on: given.on };
}

/** Revoking a revision drops only its as-yet-undelivered finds; keep the seen keys and unrelated arrivals. */
async function discardIn(tx: Tx, id: string): Promise<boolean> {
	const { arrived } = await tx.doc(Wakes);
	let changed = false;
	for (const [conversation, waiting] of Object.entries(arrived)) {
		const kept = waiting.filter((item) => !(item.kind === "wakeup" && item.ref === id && item.key.startsWith(`wakeup:${id}:`)));
		if (kept.length === waiting.length) continue;
		if (kept.length) arrived[conversation] = kept;
		else delete arrived[conversation];
		changed = true;
	}
	return changed;
}

export async function saveWakeup(deps: WakeupSettings, who: WakeupRequester, params: Record<string, unknown>): Promise<{ id: string; asking: string | null }> {
	const { result, discarded } = await deps.changeAndCancel(async (tx) => {
		await authorize(tx, who);
		keys(params, "wakeup", "wakeups.save");
		const given = object(params.wakeup, "wakeup");
		const id = Object.hasOwn(given, "id") ? text(given.id, "id") : undefined;
		const short = id !== undefined && given.on === true && Object.keys(given).length === 2 && Object.hasOwn(given, "on");
		let draft = short ? undefined : draftOf(given, id);
		const teamId = draft?.team;
		await previewIn(tx);
		(await visibilityIn(tx, who, teamId, id))();
		const { items } = await tx.doc(Wakeups);
		const old = id !== undefined && Object.hasOwn(items, id) ? items[id] : undefined;
		if (id !== undefined && old === undefined) throw unknownWake(id);
		if (draft && draft.team !== draft.projectId) {
			const team = await storedTeamIn(tx, draft.team);
			if (team?.projectId !== draft.projectId || team.removedAt !== undefined) throw unknownTeam(draft.team);
		}
		if (id !== undefined && draft && (old?.team !== draft.team || old.projectId !== draft.projectId)) throw unknownWake(id);
		await projectIn(tx, draft?.projectId ?? old!.projectId);
		const revision = old?.revision;
		let invalid = "This wake-up's settings are not valid.";
		if (short) {
			const { kind, on, projectId, team, title, words, spec, every, tell } = old!;
			if (on || (kind !== "command" && kind !== "tool")) throw new Error("Only an off command or tool check can be turned on by its id alone.");
			invalid = kind === "tool" ? "The tool or its configured server changed: allow it again." : "This check no longer fits its folder or variables: edit it, then allow it again.";
			if (!wakeKind(kind)?.isCheck || typeof old!.lastBinding !== "string") throw new Error(invalid);
			draft = { id, projectId, team, title, words, kind, spec, every, tell, on: true };
		}
		const { wakeup, withdrawn } = await saveWakeupIn(tx, draft!, undefined, { revision, binding: short ? old!.lastBinding : undefined, invalid });
		if (withdrawn !== null) await withdrawNeed(tx, withdrawn);
		const discarded = old !== undefined && revision !== wakeup.revision && await discardIn(tx, wakeup.id);
		let asking = wakeup.asking;
		if (wakeup.revision !== revision && wakeup.on && wakeup.allowed === null) {
			try {
				const target = await wakeSiteIn(tx, wakeup, true);
				if (target === undefined) throw unknownTeam(wakeup.team);
				const receipt = await deps.putCardIn(tx, wakeup, target);
				if (!await askWakeupIn(tx, wakeup.id, receipt, wakeup.revision, true)) throw new Error(invalid);
				asking = receipt.id;
			} catch (error) {
				if (!short && error instanceof WakeKindRefusal) throw error;
				throw new Error(invalid); // Unexpected card diagnostics can contain private fields.
			}
		}
		await authorize(tx, who);
		(await visibilityIn(tx, who, teamId, id))();
		if (items[wakeup.id]?.revision !== wakeup.revision) throw unknownWake(wakeup.id);
		return { result: { id: wakeup.id, asking }, discarded };
	});
	if (discarded) await reloadWakes().catch(() => {});
	return result;
}

async function narrow(deps: WakeupSettings, who: WakeupRequester, params: Record<string, unknown>, deleting: boolean): Promise<Record<string, never>> {
	const discarded = await deps.changeAndCancel(async (tx) => {
		await authorize(tx, who);
		keys(params, "id", deleting ? "wakeups.delete" : "wakeups.turnOff");
		const id = text(params.id, "id");
		await previewIn(tx);
		(await visibilityIn(tx, who, undefined, id))();
		const { items } = await tx.doc(Wakeups);
		if (!Object.hasOwn(items, id)) throw unknownWake(id);
		const wake = items[id]!;
		const { revision, asking } = wake;
		await projectIn(tx, wake.projectId);
		const readGate = async () => {
			await authorize(tx, who);
			return visibilityIn(tx, who, undefined, id);
		};
		const discarded = await discardIn(tx, id);
		if (asking !== null) await withdrawNeed(tx, asking);
		if (deleting) {
			if (!await deleteWakeupIn(tx, wake, id, revision, readGate)) throw unknownWake(id);
		} else {
			if (!await wakeSiteIn(tx, wake, true)) throw unknownWake(id);
			(await readGate())();
			if (items[id] !== wake || wake.revision !== revision) throw unknownWake(id);
			if (wake.on || wake.asking !== null || wake.allowed !== null || wake.pending.length > 0) wake.revision++;
			Object.assign(wake, { on: false, allowed: null, asking: null, generation: wake.generation + 1,
				nextRunAt: null, pending: [], updatedAt: Date.now() });
		}
		return discarded;
	});
	if (discarded) await reloadWakes().catch(() => {});
	return {};
}

export const deleteWakeup = (deps: WakeupSettings, who: WakeupRequester, params: Record<string, unknown>) => narrow(deps, who, params, true);
export const turnOffWakeup = (deps: WakeupSettings, who: WakeupRequester, params: Record<string, unknown>) => narrow(deps, who, params, false);
