// Running schedules (#483, moved from main.ts): arming the timer for the next one due, starting a run (`fire`: a new
// conversation with the schedule's agent, then its prompt, `deliver`), holding a schedule whose project was deleted,
// and the `schedules.*` requests. The rules of a schedule and its times are schedules.ts's. main.ts hands over what it
// uses of the engine (`wireSchedules`), watches the schedules document and sets what it says (`setSchedules`).

import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { type AgentChange, type Conversation, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import { carriedProjectFor } from "./carryover.ts";
import { missingLocal } from "./defaultmodel.ts";
import type { Host } from "./extensions.ts";
import { nextInputModelIn } from "./followmodel.ts";
import { agents } from "./indexes.ts";
import { admit, limitError } from "./projectlimits.ts";
import { type LimitReading, PROJECT_ARCHIVED, PROJECT_DELETED, Projects, refuseStartWith, startWithRefusal } from "./projects.ts";
import { checkPersonStart, type Params, startConfirmation, text } from "./requests.ts";
import { RequestError } from "./requesterror.ts";
import { nextRun, type Schedule, scheduleLeadGate, Schedules, ScheduleWakeRuns, validateRepeat } from "./schedules.ts";
import { type AgentProfile, Agents, Library, type ModelRef, projectFrom, scheduleRunsAs } from "./state.ts";
import { pinTeamIn, storedProjectTeamsIn, storedTeamIn, storedTeamOfAgentIn } from "./teams.ts";
import { overBudget } from "./usage.ts";
import { wakeAdmissionIn, wakeTargetIn } from "./wakeadmission.ts";
import { arriveIn, arrivedIn, Wakes, wireWakePlacement } from "./wakes.ts";

// What this file uses of the running engine, handed over by main.ts once it has them (`wireSchedules`).
let harness: Harness;
let context: Context;
let log: (...parts: unknown[]) => void;
let host: Host;
let takeSwitch: (id: ConversationId) => Promise<void>;
let syncTools: (conv: Conversation) => Promise<void>;
let agentChange: (agent: AgentProfile, options: { subChat: boolean; projectId?: string | null; model?: ModelRef }) => Promise<AgentChange>;

export function wireSchedules(parts: { harness: Harness; context: Context; log: typeof log; host: Host; takeSwitch: typeof takeSwitch; syncTools: typeof syncTools; agentChange: typeof agentChange }): void {
	({ harness, context, log, host, takeSwitch, syncTools, agentChange } = parts);
}

/** The schedules document as main.ts's watch last read it. */
export function setSchedules(value: typeof schedules): void {
	schedules = value;
}

let schedules: Record<string, Schedule> = {};
export const schedulesEvent = () => ({ event: "schedules", schedules: Object.values(schedules).sort((x, y) => x.createdAt - y.createdAt) });
export let scheduleTimer: ReturnType<typeof setTimeout> | undefined;
const firing = new Set<string>();
const scheduleRecheck = new Map<string, number>();
const recheckMs = 60_000;
let retryWakeRuns = false;
let manualWakeRuns = new Set<string>();
const wakePrefix = "schedule-wake:";
const lastWakeHolder = new Map<string, number>();
const notThePerson = "Only the person can run a lead's schedule now. Nothing was run.";

/** The socket class asks synchronously; the acting transaction still checks the current stamp. */
export function runsLeadSchedule(id: unknown): boolean {
	return scheduleLeadGate !== undefined && typeof id === "string" && Object.hasOwn(schedules, id) && schedules[id]?.lead !== undefined;
}
const promoted = "This schedule's agent now leads a team: allow this schedule again on its page.";
const lostLead = "This schedule's agent no longer leads the team it was allowed for: allow this schedule again on its page.";
class StampMismatch extends Error {}

const previewOn = async (tx: Tx) => (await storedProjectTeamsIn(tx, "")).preview;
async function mismatch(tx: Tx, schedule: Schedule): Promise<string | undefined> {
	return await scheduleLeadGate!(schedule, tx) === schedule.lead ? undefined : schedule.lead === undefined ? promoted : lostLead;
}

async function hasTeamHistory(tx: Tx, schedule: Schedule): Promise<boolean> {
	const { agents } = await tx.doc(Agents);
	const project = agents[scheduleRunsAs(schedule, agents)]?.projectId;
	if (project === undefined) return false;
	const { entry } = await storedProjectTeamsIn(tx, project);
	return entry !== undefined && Object.keys(entry.teams).length !== 0;
}

async function sameEdit(tx: Tx, current: Schedule, schedule: Schedule, edit: string | undefined) {
	return JSON.stringify(current) === JSON.stringify(schedule) &&
		((current.lead === undefined && edit === undefined && !await hasTeamHistory(tx, current)) || (await tx.doc(ScheduleWakeRuns)).edits[schedule.id] === edit);
}

function advance(schedule: Schedule, now: number) {
	schedule.nextRunAt = nextRun(schedule.repeat, now);
	if (schedule.nextRunAt === null) schedule.enabled = false;
}

/** Normally reservation and arrival are one commit. When an off-preview team has no retained conversation,
 * keep its reservation unanchored until there is an address or standing can be checked with preview on. */
async function reserveWake(schedule: Schedule, now: number, edit: string | undefined, recover = false,
	manual?: { params: Params; provePerson: () => Promise<boolean> }) {
	const result = await harness.commit(async (tx) => {
		if (manual !== undefined && !await manual.provePerson()) throw new Error(notThePerson);
		const current = (await tx.doc(Schedules)).schedules[schedule.id];
		if (manual !== undefined && current?.holdReason !== undefined) throw new Error(current.holdReason);
		if (current?.lead === undefined || current.holdReason !== undefined || !await sameEdit(tx, current, schedule, edit)) {
			if (manual !== undefined) throw new Error("The schedule changed while it was starting");
			return;
		}
		if (manual !== undefined && !await previewOn(tx)) throw new Error("Teams are off: turn Teams on to run this schedule.");
		const { runs } = await tx.doc(ScheduleWakeRuns);
		let run: typeof runs[string] | undefined = runs[current.id];
		const waiting = "This schedule already has a run waiting for its team.";
		if (manual !== undefined && (current.pending !== null || run?.anchored === false)) throw new Error(waiting);
		if (run?.anchored) {
			// Wakes' own Cancel can remove an arrival; it must not block every later occurrence of a repeating schedule.
			const holder = Object.entries((await tx.doc(Wakes)).arrived).find(([, items]) => items.some((item) => item.key === run!.key));
			if (holder !== undefined) {
				if (manual !== undefined) throw new Error(waiting);
				return { anchor: Number(holder[0]), key: run.key };
			}
			delete runs[current.id];
			run = undefined;
		}
		if (run === undefined && recover) return;
		if (manual === undefined && run === undefined && current.pending === null && (!current.enabled || current.nextRunAt === null || current.nextRunAt > now)) return;
		if ((manual !== undefined || await previewOn(tx)) && await mismatch(tx, current) !== undefined) {
			current.holdReason = lostLead;
			delete runs[current.id];
			return manual === undefined ? undefined : { refused: lostLead };
		}
		const row = await storedTeamIn(tx, current.lead);
		const anchor = row?.conversation ?? (manual === undefined ? row?.earlier.at(-1) : undefined);
		let confirmed: LimitReading[] | undefined;
		if (manual !== undefined) {
			if (anchor === undefined) throw new Error("This schedule's team has no conversation to wake yet. Nothing was run.");
			const standing = await wakeTargetIn(tx, anchor, true);
			if (standing.kind !== "lead" || standing.target.team !== current.lead || standing.target.conversationId !== anchor) {
				throw new Error("This schedule's team cannot be woken now. Nothing was run.");
			}
			const { projectId, lead, team } = standing.target;
			const model = await nextInputModelIn(tx, anchor, "nextIdle");
			const admission = await admit({ by: { kind: "person" }, agentId: lead, agentName: lead, kind: "wakeup", parent: null,
				chat: anchor, work: null, title: null, task: current.prompt, options: { schedule: current.id, edit, team } },
				startConfirmation(manual.params), { tx, projectId, model, keepConfirmation: true });
			if (!admission.ok) throw limitError(admission.limit);
			confirmed = admission.confirmed;
		}
		if (manual !== undefined && !await manual.provePerson()) throw new Error(notThePerson);
		if (run === undefined) {
			run = { key: `${wakePrefix}${current.id}:${randomUUID()}`, at: now, anchored: anchor !== undefined, ...(manual === undefined ? {} : { manual: true }) };
			runs[current.id] = run;
			if (manual === undefined) {
				if (current.pending === null) advance(current, now);
				else current.pending = null; // A run already queued by the ordinary runner advanced its own time.
			}
		}
		if (anchor === undefined) return { unanchored: true };
		await arriveIn(tx, anchor, { key: run.key, kind: "wakeup", ref: current.id, label: `schedule “${current.title}”`, ended: "was due", text: current.prompt,
			...(confirmed === undefined ? {} : { confirmed }) });
		runs[current.id]!.anchored = true;
		return { anchor, key: run.key };
	}, context);
	if (result?.refused !== undefined) throw new Error(result.refused);
	// Start fresh can move an arrival before its first attempt, without itself scheduling a turn.
	if (result !== undefined) retryWakeRuns = true;
	const anchor = result?.anchor, key = result?.key;
	if (anchor !== undefined && key !== undefined) {
		await arrivedIn(anchor).then(() => lastWakeHolder.set(key, anchor),
			(error) => log("schedule", schedule.id, "arrival notification failed:", error));
	}
	return result?.anchor;
}

wireWakePlacement(wakePrefix, () => scheduleLeadGate !== undefined, async (tx, id, item) => {
	const current = (await tx.doc(Schedules)).schedules[item.ref];
	const { runs } = await tx.doc(ScheduleWakeRuns);
	const run = runs[item.ref];
	if (run?.key !== item.key || current?.lead === undefined || current.holdReason !== undefined) return "drop";
	if (!await previewOn(tx)) return { admission: { kind: "hold", why: "preview" } };
	if (await mismatch(tx, current) !== undefined) {
		current.holdReason = lostLead;
		delete runs[item.ref];
		return "drop";
	}
	const admission = await wakeAdmissionIn(tx, id, { confirmed: item.confirmed });
	if (admission.kind === "legacy" || ("target" in admission && admission.target.team !== current.lead)) {
		return { admission: { kind: "hold", why: "standing" } };
	}
	return { admission, placed: (to) => {
		delete runs[item.ref];
		current.lastRunAt = run.at;
		current.lastConversationId = to;
		// Skip times that fell due while this occurrence waited; never queue a catch-up run behind it.
		const now = Date.now();
		if (!run.manual && current.enabled && current.nextRunAt !== null && current.nextRunAt <= now) advance(current, now);
	} };
});

/** Hold a schedule left by an earlier engine, unless the person has reassigned it since this attempt. */
async function holdDeletedSchedule(schedule: Schedule): Promise<void> {
	const held = await harness.commit(async (tx) => {
		const current = (await tx.doc(Schedules)).schedules[schedule.id];
		if (current?.agentId !== schedule.agentId || current.holdReason !== undefined) return false;
		current.holdReason = PROJECT_DELETED;
		return true;
	}, context);
	if (held) log("schedule", schedule.id, "held:", PROJECT_DELETED);
}

/** Submit the prompt of a run whose conversation exists. The request ID makes doing this twice harmless. */
async function deliver(id: string): Promise<void> {
	const schedule = schedules[id];
	const pending = schedule?.pending;
	if (schedule === undefined || schedule.holdReason !== undefined || pending == null) return;
	const edit = scheduleLeadGate === undefined ? undefined : (await harness.snapshot(ScheduleWakeRuns, context))?.edits[id];
	if (scheduleLeadGate !== undefined && schedule.lead !== undefined) {
		await reserveWake(schedule, pending.runAt, edit);
		return;
	}
	const conv = await harness.conversation(pending.conversationId as unknown as ConversationId, context);
	if (conv !== undefined) {
		await takeSwitch(conv.id);
		// Its tools as this conversation's, not as its agent's before it was made: a run made as a project's orchestrator
		// is not its current conversation, and has none of the tools only that one has (docs/projects.md, 3.13).
		await syncTools(conv).catch((error) => log("could not update the tools of conversation", conv.id, error instanceof Error ? error.message : ""));
	}
	const held = await harness.commit(async (tx) => {
		const current = (await tx.doc(Schedules)).schedules[id];
		if (current?.pending?.runAt !== pending.runAt || current.holdReason !== undefined) return false;
		if (scheduleLeadGate !== undefined) {
			if (!await sameEdit(tx, current, schedule, edit)) return false;
			const reason = await mismatch(tx, current);
			if (reason !== undefined) { current.holdReason = reason; return false; }
		}
		const meta = (await tx.doc(Library)).conversations[String(pending.conversationId)];
		const { agents } = await tx.doc(Agents);
		const projects = (await tx.doc(Projects)).projects;
		const own = meta?.agentId === undefined ? undefined : agents[meta.agentId];
		const agent = agents[current.agentId];
		if ((own !== undefined && startWithRefusal(own, projects) === PROJECT_DELETED) || (agent !== undefined && startWithRefusal(agent, projects) === PROJECT_DELETED)) {
			current.holdReason = PROJECT_DELETED;
			return true;
		}
		await conv?.submit(tx, { type: "input", content: current.prompt, requestId: `schedule:${id}:${pending.runAt}` });
		current.pending = null;
		return false;
	}, context);
	if (held) log("schedule", id, "held:", PROJECT_DELETED);
}

/**
 * The agent a run of `schedule` is made with (docs/projects.md, 3.13): the one it runs as, but for a schedule carried to
 * a copy in an archived project, its template, whose run is carried into that project and restores it, as a schedule's
 * run did before it was carried (3.6, 9.9).
 */
function firesAs(schedule: Schedule): string {
	const id = scheduleRunsAs(schedule, agents);
	const copy = agents[id];
	return id !== schedule.agentId && copy !== undefined && startWithRefusal(copy) === PROJECT_ARCHIVED ? schedule.agentId : id;
}

/** Start one run of a schedule: a new conversation with its agent, then its prompt. */
async function fire(id: string, manual: boolean, confirm?: string): Promise<string | undefined> {
	const schedule = schedules[id];
	if (schedule === undefined || firing.has(id)) return;
	if (schedule.holdReason !== undefined) {
		if (manual) throw new Error(schedule.holdReason);
		return;
	}
	firing.add(id);
	let edit: string | undefined;
	try {
		if (scheduleLeadGate !== undefined) {
			edit = (await harness.snapshot(ScheduleWakeRuns, context))?.edits[id];
			if (schedule.lead !== undefined) {
				await reserveWake(schedule, Date.now(), edit);
				if (!manualWakeRuns.has(id)) scheduleRecheck.set(id, Date.now() + recheckMs);
				return;
			}
		}
		const agent = agents[firesAs(schedule)] ?? Object.values(agents).sort((x, y) => x.createdAt - y.createdAt)[0];
		if (agent === undefined) return;
		if (agent.projectId !== undefined) refuseStartWith(agent);
		// An agent's own model that ran on this Mac and is not there now is kept for the run, which then ends asking for
		// another model, rather than started on the default for agents (#1736, `missingLocal`).
		const change = await agentChange(agent, { subChat: false, ...(missingLocal(agent.model) ? { model: agent.model } : {}) });
		const carriedInto = await carriedProjectFor(agent, change.cwd ?? null);
		let note: string | undefined;
		const now = Date.now();
		const due = schedule.nextRunAt;
		const created = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: change,
				// The conversation and the schedule's bookkeeping are one commit: a crash leaves both or neither.
				init: async (tx, conversationId) => {
					const current = (await tx.doc(Schedules)).schedules[id];
					if (current?.holdReason !== undefined) throw new Error(current.holdReason);
					if (current === undefined || current.agentId !== schedule.agentId || (!manual && current.nextRunAt !== due)) throw new Error("The schedule changed while it was starting");
					if (scheduleLeadGate !== undefined) {
						if (!await sameEdit(tx, current, schedule, edit)) throw new Error("The schedule changed while it was starting");
						const reason = await mismatch(tx, current);
						if (reason !== undefined) throw new StampMismatch(reason);
						if (agent.projectId !== undefined) {
							const teamId = await storedTeamOfAgentIn(tx, agent.projectId, agent.id);
							if (teamId !== undefined) await pinTeamIn(tx, agent.projectId, Number(conversationId), { teamId });
						}
					}
					if (agent.projectId !== undefined || carriedInto !== undefined) note = await checkPersonStart(tx, agent, change.model, confirm, { schedule: id }, current.prompt, carriedInto);
					(await tx.doc(Library)).conversations[String(conversationId)] = { title: current.title, createdAt: now, updatedAt: now, access: agent.access, agentId: agent.id, ...projectFrom(agent) };
					current.pending = { conversationId: conversationId as unknown as number, runAt: now };
					current.lastRunAt = now;
					current.lastConversationId = conversationId as unknown as number;
					if (!manual) {
						// Runs missed while the engine was off are not replayed one by one: the next run is in the future.
						current.nextRunAt = nextRun(current.repeat, now);
						if (current.nextRunAt === null) current.enabled = false;
					}
				},
			},
			context,
		);
		for (const feature of host.features) await feature.made?.(created.id as unknown as number);
		schedules = (await harness.snapshot(Schedules, context))?.schedules ?? schedules;
		await deliver(id);
		scheduleRecheck.delete(id);
		return note;
	} catch (error) {
		if (scheduleLeadGate !== undefined && error instanceof StampMismatch) {
			const held = await harness.commit(async (tx) => {
				const current = (await tx.doc(Schedules)).schedules[id];
				if (current === undefined || !await sameEdit(tx, current, schedule, edit)) return;
				const reason = await mismatch(tx, current);
				if (reason !== undefined) current.holdReason = reason;
				return reason;
			}, context).catch((error) => {
				scheduleRecheck.set(id, Date.now() + recheckMs);
				log("schedule", id, "could not hold changed standing:", error);
			});
			if (manual && held !== undefined) throw new Error(held);
			return;
		}
		if (scheduleLeadGate !== undefined && schedule.lead !== undefined) scheduleRecheck.set(id, Date.now() + recheckMs);
		if (error instanceof Error && error.message === PROJECT_DELETED) {
			await holdDeletedSchedule(schedule);
			if (manual) throw error;
			return;
		}
		// Run Now tells the person why nothing started: a limit, or a project archived (docs/projects.md, 3.13).
		if (manual && (error instanceof RequestError || (error instanceof Error && error.message === PROJECT_ARCHIVED))) throw error;
		// An automatic run stays due until admitted; don't spin on a refusal with a past nextRunAt.
		if (!manual && (agents[firesAs(schedule)]?.projectId !== undefined || error instanceof RequestError)) scheduleRecheck.set(id, Date.now() + 60_000);
		log("schedule", id, "did not start:", error instanceof Error ? error.message : error);
	} finally {
		firing.delete(id);
	}
}

export function armSchedules(): void {
	clearTimeout(scheduleTimer);
	const due = Object.values(schedules).filter((x) => x.holdReason === undefined && x.enabled && x.nextRunAt !== null);
	if (scheduleLeadGate !== undefined && retryWakeRuns) {
		const next = Math.min(Date.now() + recheckMs, ...due.filter((x) => !manualWakeRuns.has(x.id)).map((x) => Math.max(x.nextRunAt!, scheduleRecheck.get(x.id) ?? 0)));
		scheduleTimer = setTimeout(() => void tickSchedules(), Math.max(next - Date.now(), overBudget() ? recheckMs : 0));
		return;
	}
	if (due.length === 0) return;
	const next = Math.min(...due.map((x) => Math.max(x.nextRunAt!, scheduleRecheck.get(x.id) ?? 0)));
	// setTimeout cannot wait longer than about 24 days; waking early and re-arming is harmless.
	// While the budget is used up a due run stays due; look again in a minute rather than spinning.
	const soonest = overBudget() ? 60_000 : 0;
	scheduleTimer = setTimeout(() => void tickSchedules(), Math.min(Math.max(next - Date.now(), soonest), 2_000_000_000));
}

export async function tickSchedules(): Promise<void> {
	const now = Date.now();
	if (scheduleLeadGate !== undefined) {
		retryWakeRuns = false;
		const store = await harness.snapshot(ScheduleWakeRuns, context);
		manualWakeRuns = new Set(Object.entries(store?.runs ?? {}).filter(([, run]) => run.manual).map(([id]) => id));
		const waiting = new Map<string, number>();
		if (store !== undefined && Object.values(store.runs).some((run) => run.anchored)) {
			const wakes = await harness.snapshot(Wakes, context);
			for (const [to, items] of Object.entries(wakes?.arrived ?? {})) for (const item of items) if (item.key.startsWith(wakePrefix)) waiting.set(item.key, Number(to));
		}
		for (const key of lastWakeHolder.keys()) if (!waiting.has(key)) lastWakeHolder.delete(key);
		for (const [id, run] of Object.entries(store?.runs ?? {})) if (schedules[id] !== undefined) {
			retryWakeRuns = true;
			const holder = waiting.get(run.key);
			// Kick a moved/restored holder once; Wakes owns retries after the first kick.
			if (run.anchored && holder !== undefined && holder === lastWakeHolder.get(run.key)) {
				if (!run.manual) scheduleRecheck.set(id, now + recheckMs);
				continue;
			}
			await reserveWake(schedules[id]!, now, store?.edits[id], true).catch((error) => log("schedule", id, "arrival failed:", error));
		}
	}
	for (const schedule of Object.values(schedules)) {
		if (schedule.holdReason !== undefined) continue;
		if (scheduleLeadGate !== undefined && schedule.lead !== undefined) {
			if (schedule.pending !== null) await deliver(schedule.id).catch((error) => log("schedule", schedule.id, "delivery failed:", error));
			else if (!manualWakeRuns.has(schedule.id) && schedule.enabled && schedule.nextRunAt !== null && schedule.nextRunAt <= now && (scheduleRecheck.get(schedule.id) ?? 0) <= now) await fire(schedule.id, false);
			continue;
		}
		const agent = agents[schedule.agentId];
		if (agent !== undefined && startWithRefusal(agent) === PROJECT_DELETED) {
			await holdDeletedSchedule(schedule).catch((error) => log("schedule", schedule.id, "could not be held:", error));
		} else if (schedule.pending !== null) await deliver(schedule.id).catch((error) => log("schedule", schedule.id, "delivery failed:", error));
		else if (schedule.enabled && schedule.nextRunAt !== null && schedule.nextRunAt <= now && (scheduleRecheck.get(schedule.id) ?? 0) <= now) {
			// Out of budget: the run stays due and starts once there is budget again.
			if (overBudget()) log("schedule", schedule.id, "is waiting: today's budget is used up");
			else await fire(schedule.id, false);
		}
	}
	armSchedules();
}

export async function runScheduleNow(params: Params, provePerson?: () => Promise<boolean>) {
	const id = text(params, "id");
	const schedule = schedules[id];
	if (schedule === undefined) throw new Error(`Unknown schedule: ${id}`);
	if (runsLeadSchedule(id)) {
		if (provePerson === undefined || !await provePerson()) throw new Error(notThePerson);
		const edit = (await harness.snapshot(ScheduleWakeRuns, context))?.edits[id];
		const conversationId = await reserveWake(schedule, Date.now(), edit, false, { params, provePerson });
		manualWakeRuns.add(id);
		scheduleRecheck.delete(id);
		armSchedules();
		return { conversationId };
	}
	const note = await fire(id, true, startConfirmation(params));
	return { conversationId: schedules[id]?.lastConversationId ?? null, ...(note === undefined ? {} : { note }) };
}

export const scheduleRequests: Record<string, (params: Params) => Promise<unknown>> = {
	"schedules.save": async (params) => {
		const input = params.schedule as Partial<Schedule> | undefined;
		const title = typeof input?.title === "string" ? input.title.trim() : "";
		const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
		if (input === undefined || title === "") throw new Error("Give the schedule a name");
		if (prompt === "") throw new Error("Write what the agent should do");
		if (typeof input.agentId !== "string" || agents[input.agentId] === undefined) throw new Error("Choose an agent");
		const repeat = validateRepeat(input.repeat);
		const previous = input.id === undefined ? undefined : schedules[input.id];
		if (input.id !== undefined && previous === undefined) throw new Error(`Unknown schedule: ${input.id}`);
		const now = Date.now();
		const enabled = input.enabled ?? previous?.enabled ?? true;
		const next = nextRun(repeat, now);
		if (repeat.kind === "once" && next === null && enabled) throw new Error("That time has already passed");
		const id = input.id ?? `s${now.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
		const schedule: Schedule = {
			id,
			title,
			agentId: input.agentId,
			prompt,
			repeat,
			enabled: enabled && next !== null,
			nextRunAt: next,
			lastRunAt: previous?.lastRunAt ?? null,
			lastConversationId: previous?.lastConversationId ?? null,
			// A held prompt belongs to the old conversation, not to the agent the person is now choosing.
			pending: previous?.holdReason === undefined ? previous?.pending ?? null : null,
			createdAt: previous?.createdAt ?? now,
			// Who made it is kept through the person's edits; the app cannot set it.
			...(previous?.createdBy !== undefined ? { createdBy: previous.createdBy } : {}),
			// The project's copy it was carried to stays while its agent does; another agent chosen is the person's choice
			// (docs/projects.md, 3.13). The app cannot set it either.
			...(previous?.projectAgentId !== undefined && previous.agentId === input.agentId ? { projectAgentId: previous.projectAgentId } : {}),
		};
		await harness.commit(async (tx) => {
			const agent = (await tx.doc(Agents)).agents[schedule.agentId];
			if (agent === undefined) throw new Error("Choose an agent");
			if (agent.projectId !== undefined && startWithRefusal(agent, (await tx.doc(Projects)).projects) === PROJECT_DELETED) throw new Error(PROJECT_DELETED);
			if (scheduleLeadGate !== undefined) {
				const lead = await scheduleLeadGate(schedule, tx);
				const { schedules } = await tx.doc(Schedules);
				const old = schedules[id];
				if (lead !== undefined || old?.lead !== undefined || await hasTeamHistory(tx, schedule)) {
					const { edits, runs } = await tx.doc(ScheduleWakeRuns);
					edits[id] = randomUUID();
					delete runs[id];
					schedules[id] = lead === undefined ? schedule : { ...schedule, pending: null, lead };
					return;
				}
			}
			(await tx.doc(Schedules)).schedules[id] = schedule;
		}, context);
		return { id };
	},
	"schedules.delete": async (params) => {
		const id = text(params, "id");
		await harness.commit(async (tx) => {
			const { schedules } = await tx.doc(Schedules);
			const old = schedules[id];
			if (scheduleLeadGate !== undefined && old !== undefined && (old.lead !== undefined || await hasTeamHistory(tx, old))) {
				const { edits, runs } = await tx.doc(ScheduleWakeRuns);
				delete edits[id];
				delete runs[id];
			}
			delete schedules[id];
		}, context);
		return {};
	},
	"schedules.runNow": runScheduleNow,
};
