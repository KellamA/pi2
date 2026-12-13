// The person's wake-up settings (15.4, 15.8). The connection layer is not wired here.
import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import { SETTINGS_ONLY_IN_THE_APP } from "./answers.ts";
import { unknownTeamWords, unknownWakeWords } from "./devices.ts";
import type { nextInputModelIn } from "./followmodel.ts";
import { withdrawNeed } from "./needs.ts";
import { confirmLimit, type holdLimitConfirmation, limitError } from "./projectlimits.ts";
import { PROJECT_ARCHIVED, Projects, type Start } from "./projects.ts";
import { storedProjectTeamsIn, storedTeamIn, type DeviceTarget } from "./teams.ts";
import type { WakeTarget } from "./wakeadmission.ts";
import type { createWakeRunner, RunRefusal, RunRequest } from "./wakeupruns.ts";
import { askWakeupIn, deleteWakeupIn, saveWakeupIn, wakeKind, WakeKindRefusal, wakeSiteIn, Wakeups, type WakeCard, type WakeDraft, type WakeUp } from "./wakeups.ts";
import { reloadWakes, Wakes } from "./wakes.ts";
import { deviceWakeVisibleIn } from "./wakeuprows.ts";

type Maybe<T> = T | Promise<T>;
export type WakeupRequester = {
	provePerson(tx: Tx): Maybe<boolean>;
	device?: { standingIn(tx: Tx): Maybe<string | undefined>; seesIn(tx: Tx, target: DeviceTarget): Maybe<boolean> };
};
export type WakeupSettings = Pick<ReturnType<typeof createWakeRunner>, "changeAndCancel"> & {
	/** Store the kind's actual card in this transaction and return its receipt, not just a proposed id. */
	putCardIn(tx: Tx, wake: Readonly<WakeUp>, target: WakeTarget): Promise<WakeCard>;
};

async function standing(tx: Tx, who: WakeupRequester) {
	const denial = await who.device?.standingIn(tx);
	if (denial !== undefined) throw new Error(denial);
}
async function authorize(tx: Tx, who: WakeupRequester) {
	if (!await who.provePerson(tx)) throw new Error(SETTINGS_ONLY_IN_THE_APP);
	await standing(tx, who);
}
const unknownWake = (id: string) => new Error(unknownWakeWords(id));
const unknownTeam = (team: string) => new Error(unknownTeamWords(team));
const previewOff = "Teams are off. Turn on the teams preview in Settings first.";
// Read in team–wake-up order from the same transaction, then decide without another read.
// A row omitted because it cannot be rendered does not change the device's visibility under 15.13.
async function visibilityIn(tx: Tx, { device }: WakeupRequester, team?: string, id?: string) {
	const teamSeen = team === undefined || device === undefined || await device.seesIn(tx, { team });
	let wakeSeen = true;
	if (id !== undefined && device !== undefined) {
		const { items } = await tx.doc(Wakeups);
		const wake = Object.hasOwn(items, id) ? items[id] : undefined;
		wakeSeen = wake !== undefined && await deviceWakeVisibleIn(tx, wake, device.seesIn);
	}
	return () => {
		if (id !== undefined && (!wakeSeen || !teamSeen)) throw unknownWake(id);
		if (!teamSeen) throw unknownTeam(team!);
	};
}
async function previewIn(tx: Tx) {
	if (!(await storedProjectTeamsIn(tx, "")).preview) throw new Error(previewOff);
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
		const given = object(params.wakeup, "wakeup");
		const id = Object.hasOwn(given, "id") ? text(given.id, "id") : undefined;
		const teamId = typeof given.team === "string" ? given.team : undefined;
		const projectId = typeof given.projectId === "string" ? given.projectId : undefined;
		(await visibilityIn(tx, who, teamId, id))();
		const items = id === undefined ? undefined : (await tx.doc(Wakeups)).items;
		const old = id !== undefined && items && Object.hasOwn(items, id) ? items[id] : undefined;
		if (id !== undefined && (!old || (teamId !== undefined && old.team !== teamId) || (projectId !== undefined && old.projectId !== projectId))) throw unknownWake(id);
		if (teamId !== undefined && projectId !== undefined && teamId !== projectId) {
			const team = await storedTeamIn(tx, teamId);
			if (team?.projectId !== projectId || team.removedAt !== undefined) throw id === undefined ? unknownTeam(teamId) : unknownWake(id);
		}
		await previewIn(tx);
		keys(params, "wakeup", "wakeups.save");
		const short = id !== undefined && given.on === true && Object.keys(given).length === 2 && Object.hasOwn(given, "on");
		let draft = short ? undefined : draftOf(given, id);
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
		let asking = wakeup.kind === "command" && wakeup.asking !== null
			? await (await import("./checks.ts")).commandCheckAskingIn(tx, wakeup, await wakeSiteIn(tx, wakeup, true)) : wakeup.asking;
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
		const current = (await tx.doc(Wakeups)).items;
		await authorize(tx, who);
		const stillVisible = await visibilityIn(tx, who, teamId, id);
		if (who.device !== undefined) await standing(tx, who);
		stillVisible();
		if (current[wakeup.id]?.revision !== wakeup.revision) throw unknownWake(wakeup.id);
		return { result: { id: wakeup.id, asking }, discarded };
	});
	if (discarded) await reloadWakes().catch(() => {});
	return result;
}

async function narrow(deps: WakeupSettings, who: WakeupRequester, params: Record<string, unknown>, deleting: boolean): Promise<Record<string, never>> {
	const discarded = await deps.changeAndCancel(async (tx) => {
		await authorize(tx, who);
		const id = text(params.id, "id");
		(await visibilityIn(tx, who, undefined, id))();
		const { items } = await tx.doc(Wakeups);
		if (!Object.hasOwn(items, id)) throw unknownWake(id);
		const wake = items[id]!;
		const team = await storedTeamIn(tx, wake.team);
		if (team?.projectId !== wake.projectId || team.removedAt !== undefined) throw unknownWake(id);
		await previewIn(tx);
		keys(params, "id", deleting ? "wakeups.delete" : "wakeups.turnOff");
		const { revision, asking } = wake;
		await projectIn(tx, wake.projectId);
		const readGate = async () => {
			await authorize(tx, who);
			const stillVisible = await visibilityIn(tx, who, undefined, id);
			if (who.device !== undefined) await standing(tx, who);
			return stillVisible;
		};
		const discarded = await discardIn(tx, id);
		if (asking !== null) await withdrawNeed(tx, asking);
		if (deleting) {
			if (!await deleteWakeupIn(tx, wake, id, revision, readGate)) throw unknownWake(id);
		} else {
			const target = await wakeSiteIn(tx, wake, true);
			if (target === undefined) throw unknownWake(id);
			const waiting = wake.kind === "command" && wake.asking !== null
				? await (await import("./checks.ts")).commandCheckAskingIn(tx, wake, target) : wake.asking;
			(await readGate())();
			if (items[id] !== wake || wake.revision !== revision) throw unknownWake(id);
			if (wake.on || waiting !== null || wake.allowed !== null || wake.pending.length > 0) wake.revision++;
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

export type WakeupNow = Pick<ReturnType<typeof createWakeRunner>, "reserve" | "dispatch"> & {
	commit<T>(read: (tx: Tx) => Promise<T>): Promise<T>;
	holdLimitConfirmation: typeof holdLimitConfirmation;
	nextInputModelIn: typeof nextInputModelIn;
	/** Engine.overBudget: the same budget reading used to refuse messages. */
	overBudget(): string | undefined;
};

const unavailable = "This wake-up cannot be run now.";
const changed = "This wake-up has changed since it was allowed: allow it again.";
function runError(id: string, result: RunRefusal): Error {
	switch (result.why) {
		case "standing": return unknownWake(id);
		case "off": return new Error("Turn this wake-up on first: it is off.");
		case "asking": return new Error("Allow this wake-up first: its card is under Needs you.");
		case "running": return new Error("This wake-up is running now.");
		case "changed": return new Error(changed);
		case "paused": return new Error("Resume this team first: it is paused.");
		case "preview": return new Error(previewOff);
		case "cap": return new Error("This lead has been woken 30 times this hour. Try again later.");
		case "unavailable": return new Error(unavailable);
		case "budget": return new Error(result.message === undefined ? unavailable : `${result.message} Raise it in Usage to carry on.`);
		case "limit": return limitError(result.limit);
	}
}

export async function runWakeupNow(deps: WakeupNow, who: WakeupRequester, params: Record<string, unknown>): Promise<{ ran: true; found: number }> {
	const given = params.id;
	const id = typeof given === "string" ? given : "";
	const { device } = who;
	const personIn = async (tx: Tx) => await who.provePerson(tx) && await device?.standingIn(tx) === undefined;
	const seesIn = async (tx: Tx, wake: Readonly<WakeUp>) => device === undefined ||
		await device.seesIn(tx, { team: wake.team }) && await deviceWakeVisibleIn(tx, wake, device.seesIn);
	const request = await deps.commit(async (tx) => {
		if (!await personIn(tx)) throw new Error(unknownWakeWords(given));
		text(given, "id");
		const { items } = await tx.doc(Wakeups);
		const wake = Object.hasOwn(items, id) ? items[id] : undefined;
		if (!wake || !await seesIn(tx, wake)) throw unknownWake(id);
		const team = await storedTeamIn(tx, wake.team);
		if (team?.projectId !== wake.projectId || team.removedAt !== undefined) throw unknownWake(id);
		await previewIn(tx);
		if (await wakeSiteIn(tx, wake, true) === undefined) throw unknownWake(id);
		keys(params, "id confirmLimit", "wakeups.runNow");
		return { id, projectId: wake.projectId, team: wake.team, revision: wake.revision };
	});
	const confirm = confirmLimit(params.confirmLimit);
	const now: NonNullable<RunRequest["now"]> = {
		authorize: async (tx, wake, final) => final
			? await seesIn(tx, wake) && await personIn(tx)
			: await personIn(tx) && await seesIn(tx, wake),
		overBudget: () => deps.overBudget(),
		async admitIn(tx, wake, { lead, conversationId, projectId }, onSettled) {
			const { revision, allowed } = wake;
			const { shown, binding } = allowed!; // launchIn has checked the live approval before admission.
			const chosen = await deps.nextInputModelIn(tx, conversationId, "nextIdle");
			const model = chosen === undefined ? undefined : { provider: chosen.provider, modelId: chosen.modelId };
			const start: Start = { kind: "wakeup", by: { kind: "person" }, agentId: lead, agentName: lead, parent: null,
				chat: conversationId, work: null, title: null, task: "", options: { wakeup: id, revision, shown, binding } };
			const { admission, settle } = await deps.holdLimitConfirmation(start, confirm, { tx, projectId, model });
			onSettled(settle);
			if (!admission.ok) return { ok: false, why: "limit", limit: admission.limit };
			const { confirmed } = admission;
			return { ok: true, permit: { confirmed, async claimIn(tx, current, target, onSettled) {
				if (target.lead !== lead || target.conversationId !== conversationId || current.allowed?.shown !== shown) return { ok: false, why: "changed" };
				const next = await deps.nextInputModelIn(tx, conversationId, "nextIdle");
				if (next?.provider !== model?.provider || next?.modelId !== model?.modelId) return { ok: false, why: "changed" };
				const retry = await deps.holdLimitConfirmation(start, undefined, { tx, projectId, model: next }, confirmed);
				onSettled(retry.settle);
				if (!retry.admission.ok) return { ok: false, why: "limit", limit: retry.admission.limit };
			} } };
		},
	};
	const run = { ...request, now };
	const reservation = await deps.reserve(run);
	if (!reservation.ok) throw runError(id, reservation);
	const result = await deps.dispatch(reservation.ticket, run);
	if (!result.ok) throw runError(id, result);
	if (result.found === undefined) throw new Error(unavailable);
	return { ran: true, found: result.found };
}
