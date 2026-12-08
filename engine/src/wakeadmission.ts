// The transaction-scoped part of wake admission (15.8). Nothing here places input or changes a hold.
import { AgentDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { isPutAway } from "./archive.ts";
import type { FeatureParts } from "./features.ts";
import { durableProjectAgentIds } from "./projectagents.ts";
import { admit, limitError, wakePastLimit } from "./projectlimits.ts";
import { type LimitReading, Projects } from "./projects.ts";
import { Agents, Library, runsAs } from "./state.ts";
import { pathOf, STANDING_UNREADABLE, storedProjectTeamsIn, storedTeamOfAgentIn, teamOf, teamOfConversation, teamsOn, unavailableTeamPlacement } from "./teams.ts";

export type WakeTarget = { projectId: string; team: string; lead: string; conversationId: number };
type Standing = { kind: "legacy" } | { kind: "hold"; why: "standing" | "paused" | "preview" } | { kind: "lead"; target: WakeTarget };
export type WakeAdmission = Standing | { kind: "hold"; why: "limit"; target: WakeTarget; limit: LimitReading };
/** Engine-owned provenance only. A Run Now is not a person message: its receipt covers only named limits. */
export type WakeOrigin = { person: true } | { person?: false; confirmed?: readonly LimitReading[] };

const noStanding = { kind: "hold", why: "standing" } as const;

/** Resolve the lead's current destination (which may differ after Start fresh), never from a pin. */
export function wakeTargetIn(tx: Tx, conversationId: number, reserving = false): Promise<Standing> {
	return targetIn(tx, conversationId, true, reserving);
}

async function targetIn(tx: Tx, conversationId: number, followEarlier: boolean, reserving: boolean): Promise<Standing> {
	const { conversations } = await tx.doc(Library);
	const meta = conversations[String(conversationId)];
	const projectId = meta?.projectId;
	if (projectId === undefined) return { kind: "legacy" };
	const project = (await tx.doc(Projects)).projects[projectId];
	if (project === undefined) return noStanding;
	// teamsOn intentionally treats some damaged records as off. A write must not take that as flat standing.
	const { preview, entry } = await storedProjectTeamsIn(tx, projectId);
	if (entry === undefined) return { kind: "legacy" };
	const rows = entry.teams;
	if (Object.values(rows).some(({ above }) => above !== projectId && !Object.hasOwn(rows, above))) throw new Error(STANDING_UNREADABLE);
	const on = await teamsOn(projectId, tx);
	if (!on && Object.values(rows).some((row) => row.projectId !== projectId)) throw new Error(STANDING_UNREADABLE);
	const standing = await teamOfConversation(conversationId, tx);
	const resolved = standing?.team;
	const path = resolved === undefined || resolved === projectId ? [projectId] : await pathOf(resolved, tx);
	if (path[0] !== projectId || path.slice(1).some((id) => rows[id]?.projectId !== projectId)) throw new Error(STANDING_UNREADABLE);
	const retained = standing === undefined && Object.values(rows).some((team) => team.conversation === conversationId || team.earlier.includes(conversationId));
	const ids = durableProjectAgentIds(meta);
	let unavailable = false;
	for (const id of ids) {
		const placed = await storedTeamOfAgentIn(tx, projectId, id);
		// The stored membership reader checks the link's shape, not whether it names a record.
		if (placed !== undefined && !Object.hasOwn(rows, placed)) throw new Error(STANDING_UNREADABLE);
		if ((placed !== undefined && on && resolved !== undefined && placed !== resolved) || await unavailableTeamPlacement(projectId, id, tx)) unavailable = true;
	}
	if (unavailable) return noStanding;
	if (!preview && retained) return { kind: "hold", why: "preview" };
	if (standing === undefined) return retained ? noStanding : { kind: "legacy" };
	const team = standing.team;
	const row = team === projectId ? undefined : rows[team];
	if (team !== projectId && (row === undefined || row.projectId !== projectId)) throw new Error(STANDING_UNREADABLE);
	if (team === projectId && !on) return { kind: "legacy" };
	if (project.archivedAt !== undefined || project.deletedAt !== undefined) return noStanding;
	const current = row === undefined ? project.conversation : row.conversation;
	if (current === null) return noStanding;
	if (!standing.current) {
		if (!followEarlier) return noStanding;
		const destination = await targetIn(tx, current, false, reserving);
		return destination.kind === "lead" ? (destination.target.team === team ? destination : noStanding)
			: destination.kind === "hold" ? destination : noStanding;
	}
	const lead = row?.lead ?? project.orchestratorId;
	const { agents } = await tx.doc(Agents);
	if (meta.parent !== undefined || isPutAway(meta) || agents[lead]?.projectId !== projectId || agents[lead]?.removedAt !== undefined ||
		runsAs(meta, agents) !== lead || await teamOf(conversationId, tx) !== team) return noStanding;
	if (path.slice(1).some((id) => rows[id]?.removedAt !== undefined)) return noStanding;
	// A reservation may address a paused lead, but placement must still wait.
	if (!reserving && path.slice(1).some((id) => rows[id]?.paused !== undefined)) return { kind: "hold", why: "paused" };
	return { kind: "lead", target: { projectId, team, lead, conversationId } };
}

/** The person bypasses project limits only, never standing. Unmarked inputs and old records are automatic. */
export async function wakeAdmissionIn(tx: Tx, conversationId: number, from: WakeOrigin = {}): Promise<WakeAdmission> {
	const standing = await wakeTargetIn(tx, conversationId);
	if (standing.kind !== "lead" || from.person === true) return standing;
	const { target } = standing;
	const { projectId, conversationId: current, lead } = target;
	const confirmed = from.confirmed ?? [];
	if (confirmed.length === 0) {
		const limit = await wakePastLimit(tx, projectId, current);
		return limit === null ? standing : { kind: "hold", why: "limit", target, limit };
	}
	// A receipt takes admit's read-only card path: all current breaches, no new card or token, no passLimits.
	const model = (await tx.doc(AgentDoc, current as unknown as ConversationId)).model;
	const result = await admit({ kind: "wakeup", by: { kind: "agent", agentId: lead, conversationId: current }, agentId: lead,
		agentName: lead, chat: current, parent: null, work: null, title: null, task: "", options: {} }, undefined, { tx, projectId, model, card: confirmed });
	return result.ok ? standing : { kind: "hold", why: "limit", target, limit: result.limit };
}

type SubmitGate = NonNullable<FeatureParts["submitGate"]>;

function isReading(value: unknown): value is LimitReading {
	if (typeof value !== "object" || value === null) return false;
	const { id, limit, reason, provider, window, used, max, resetsAt } = value as Partial<LimitReading>;
	return typeof id === "string" && typeof reason === "string" && Number.isFinite(used) && Number.isFinite(max) &&
		(limit === "dailySpend" ? provider === null && window === null && Number.isFinite(resetsAt)
			: limit === "planShare" && typeof provider === "string" && typeof window === "string" && (resetsAt === null || Number.isFinite(resetsAt)));
}

/** A single inbox item may carry several wakes. Each must pass with its own provenance or none is given. */
export async function checkQueuedWakeInput(tx: Tx, id: number, origin: { person?: unknown; wakes: unknown }, gates: readonly SubmitGate[]): Promise<boolean> {
	const wakes: unknown[] = origin.person === false && Object.keys(origin).length === 2 && Array.isArray(origin.wakes) && origin.wakes.length > 0
		? origin.wakes : [undefined];
	for (const item of wakes) {
		const value = item as Partial<WakeOrigin> | undefined;
		const from = value?.person === true && Object.keys(value).length === 1 ? { person: true }
			: value?.person === false && Object.keys(value).length === 2 && "confirmed" in value && Array.isArray(value.confirmed) && value.confirmed.every(isReading)
				? { person: false, confirmed: value.confirmed } : { person: false };
		for (const gate of gates) if (await gate(tx, id, from, "submit", "queued") !== undefined) return false;
	}
	return true;
}

/** Registered in 10(k), after the other input fences. Never resumes a paused lead. */
export const leadSubmitGate: NonNullable<FeatureParts["submitGate"]> = async (tx, id, from, _kind, phase) => {
	const queued = phase === "queued";
	// At acceptance only the project's limit belongs to this rule. Pieces 16, 20 and 21 own the fences before it.
	if (!queued && from.person) return;
	let admission: WakeAdmission;
	try {
		const confirmed = queued && "confirmed" in from ? from.confirmed as LimitReading[] : undefined;
		admission = await wakeAdmissionIn(tx, id, from.person ? { person: true } : { confirmed });
	} catch (error) {
		if (queued && error instanceof Error && error.message === STANDING_UNREADABLE) return false;
		throw error;
	}
	if (queued) {
		if (admission.kind === "hold" || (admission.kind === "lead" && admission.target.conversationId !== id)) return false;
	} else if (admission.kind === "hold" && admission.why === "limit") throw limitError(admission.limit);
};
