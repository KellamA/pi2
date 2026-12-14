// Waking an agent that is not answering when something it left running ends (issues #158 and #104). See docs/wakes.md.
//
// Two things can wake an agent: a sub-chat it handed work to with `delegate` and `wait: false`, once the sub-chat
// answers or stops, and a command it started in the background with `bash`, `background: true` and `wake: true`, once
// the command ends. Each is a watch, kept in a session document from the moment it starts, so that what ends while
// the engine is down, or as it stops, still wakes the agent once when it starts again. A third, the person's answer to
// what the agent put under Needs you (needs.ts, #462), is not watched: it arrives in the commit that takes the answer.
//
// What has ended waits in the same document until its conversation is idle. Then all of it is handed to the agent as
// one message, oldest first, which starts an answer like any message: under the conversation's turn limit, and its
// tool calls asked about under Ask first as always. Nothing is handed over while the conversation is answering (it
// goes when the answer ends), while today's budget is used up, after the person stopped the agent (until they send a
// message), or once the conversation has been woken `WAKES_PER_HOUR` times in the last hour. An archived or deleted
// conversation is never woken: what it was waiting for is let go, and an archived one gets a line saying so.
//
// A sub-chat is never woken, with one exception (#507): the person's answer to what a worker in a project put under
// Needs you. While the worker's run is going, the answer steers that run, given as its next input within the same bounds;
// once the run has ended, it goes instead to the conversation that handed the worker the work (`relay`), and the worker
// is not started again.

import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import { ConversationBusy, type ConversationId, ConversationIdle, type Conversation, defineDoc, InboxDoc, LiveDoc, type SettledSubmissionRecord, type SubmissionId, type Tx } from "@earendil-works/pi-durable";
import { type Host, subChatResult } from "./extensions.ts";
import type { Engine, Feature } from "./features.ts";
import { answerGoesTo } from "./orchestrator.ts";
import { addNews, allProjects, type LimitReading, Projects, projectOf } from "./projects.ts";
import { latestReport, type ReportWake, reportOf, reportWatched, reportWatchesLeftIn, settle, unreadReports, wakeFor } from "./reports.ts";
import { Library, type Meta } from "./state.ts";
import { subChatActivity } from "./subchats.ts";
import { STANDING_UNREADABLE, storedProjectTeamsIn, Teams } from "./teams.ts";
import { giveTeamItems } from "./teamtool.ts";
import { assembleTeamWake, teamArrival, teamWakeId } from "./teamwake.ts";
import { testSwitch } from "./testswitches.ts";
import { type WakeAdmission, wakeAdmissionIn, wakeTargetIn } from "./wakeadmission.ts";
import type { FindReceipt } from "./watcherfinds.ts";
import { syncWorkForInput } from "./work.ts";
import { type WorkEvent, workEventLine } from "./workeventdelta.ts";

/** The message that wakes an agent: the model reads its content, and the transcript shows a line. */
export const WAKE_ENTRY = "pi2.wake";
/** A line for the person only: why the agent was not woken, or will not be for a while. */
export const WAKE_NOTE = "pi2.wake-note";

/**
 * The most times a conversation is woken in an hour. An agent that hands out work to many sub-chats is woken once for
 * each that answers on its own (those that answer together come in one wake), and the busiest such round seen so far
 * had eighteen; thirty leaves room for that and the builds it waits on. A command that ends and is started again in a
 * loop, or work handed back and forth, stops there: what arrives meanwhile is kept until the hour allows another wake,
 * or the person sends a message. The daily budget bounds what the wakes cost either way.
 */
export const WAKES_PER_HOUR = (() => {
	// A test sets another, to reach it in a few wakes; a release engine ignores it (testswitches.ts).
	const given = Number(testSwitch("PI2_WAKES_PER_HOUR"));
	return Number.isInteger(given) && given > 0 ? given : 30;
})();
const HOUR = 3_600_000;
export { HOUR as WAKE_HOUR_MS };
/** How often a wake held for the budget looks again, for a budget that is raised or a new day. */
const BUDGET_RECHECK_MS = 60_000;
const PLACEMENT_RECHECK_MS = 60_000;
/** How long a watch's key is remembered once it arrived, so a call run again after a crash cannot watch it twice. */
const SEEN_MS = 7 * 86_400_000;

export type WakeKind = "subchat" | "background" | "answer" | "team" | "wakeup" | "sentBack";

/** Something a conversation's agent will be woken for when it ends. */
export type Watch = {
	key: string;
	/** The conversation to wake. */
	conversationId: number;
	kind: WakeKind;
	/** The sub-chat's number, or the background command's id. */
	ref: string;
	/** How the person and the agent are told of it: "sub-chat 12 “Fix login”", "background command bg-3 (`npm test`)". */
	label: string;
	startedAt: number;
	/** For a sub-chat: the submission it answers, and the agent's name. */
	submissionId?: number;
	agent?: string;
	/**
	 * Read only for a run of a sub-chat of a project's orchestrator, which has a report (reports.ts, #463): when its
	 * report wakes the orchestrator. Absent: as the project's `wakeOnReports` says when it ends.
	 */
	wake?: ReportWake;
	/** The batch it belongs to (`reports` `wake`, several chats): `all` and `failure` count over the batch's runs. */
	batch?: string;
};

/**
 * Something that ended, waiting to be handed to its conversation's agent. `report`: the run whose report it carries
 * (reports.ts), given only if `settle` says so in the commit that wakes the agent.
 */
type PlacementHold = { why: Extract<WakeAdmission, { kind: "hold" }>["why"]; since: number; until: number | null };
export type Arrived = {
	key: string; kind: WakeKind; ref: string; label: string; ended: string; text: string; at: number;
	failure?: SubChatFailure; report?: number; relay?: Relay;
	person?: true; confirmed?: LimitReading[];
	/** Store-only: moves with the item at Start fresh and never replaces a Stop, budget or cap. */
	placementHold?: PlacementHold;
	/** Store-only run receipt for finds and work events. Never projected. */
	find?: FindReceipt;
	/** Store-only, structured payload; its fixed lines are rendered at placement. */
	workEvents?: WorkEvent[];
};
type Arrival = Pick<Arrived, "key" | "kind" | "ref" | "label" | "ended" | "text" | "relay" | "confirmed" | "find">;
/**
 * An answer to what a worker (a sub-chat) put under Needs you (#507): what goes to the conversation that handed it the
 * work in its place, if the worker's run has ended before it is given; and the line of news for the project's
 * orchestrator when it is given to the worker itself (docs/projects.md, 6.4). `submissionId`: the run that asked, from
 * the card's private origin (needs.ts), so that only that run is steered with it (#1621). Engine-owned: never sent,
 * shown, logged or given to a model, and stripped with the rest of `relay` when the answer goes to the parent.
 *
 * `news` comes only with the person's answer (needs.ts, `wakeWith`). A lead's answer for the person (15.10, `claimAsLead`)
 * has none: it is not news from the person, and its item carries no `person` or `confirmed` mark, so it steers and is
 * relayed as an automatic input, and a log never calls it the person's (`personsAnswer`).
 */
export type Relay = { label: string; text: string; news?: { projectId: string; text: string }; submissionId?: number };
/** Whether a relayed answer is the person's own: only theirs carries the line of news (`Relay`). */
const personsAnswer = (relay: Relay) => relay.news !== undefined;
/** Where answers relayed in one commit went, and whether every one of them was the person's, for the log. */
type Handed = { to: number; persons: boolean };
/** Keep the older run's reason separate from its advice, which can be out of date at handover. */
type SubChatFailure = { submissionId: number; withoutAdvice: string; usage: string };
/** Why a conversation is not woken for now: the person stopped it, the hourly cap, or the budget. */
type Hold = { why: "stopped" | "cap" | "budget"; since: number };
export type WakesDoc = {
	watching: Record<string, Watch>;
	/** By conversation, oldest first. */
	arrived: Record<string, Arrived[]>;
	/** By conversation, when it was woken in the last hour. */
	woken: Record<string, number[]>;
	held: Record<string, Hold>;
	/** Keys that have arrived, with when. */
	seen: Record<string, number>;
	/**
	 * Answers given to a worker's run as it worked (#507), by the submission that steers it, until the run takes it in: a
	 * run that ends first (stopped, failed) never places it, and what it carried goes to the worker's parent instead.
	 */
	steered?: Record<string, SteeredRecord>;
};
/**
 * `at`: the time the steer was counted in `woken` for the worker, so that a steer its run never took in can take back
 * exactly that count (#1621). Absent in a record kept before it, whose count is kept.
 */
type SteeredRecord = { conversationId: number; items: Arrived[]; at?: number };
type Doc = WakesDoc;
const empty = (): Doc => ({ watching: {}, arrived: {}, woken: {}, held: {}, seen: {} });

export const Wakes = defineDoc<Doc>({
	kind: "pi2.wakes",
	version: 1,
	scope: "session",
	initial: empty,
	checkpointWhen: () => true,
});

let engine: Engine | undefined;
let host: Host | undefined;
/** The document as last committed, for reading outside a commit. */
let mirror: Doc = empty();
/** Only a routing hint; undefined means the teams map could not be read. */
let teamEntries: Set<string> | undefined;
const entryKeys = (value: unknown) => {
	const rows = (value as { projects?: unknown } | null)?.projects;
	return value === undefined ? new Set<string>() : rows !== null && typeof rows === "object" && !Array.isArray(rows) ? new Set(Object.keys(rows)) : undefined;
};
/** Set once the engine has loaded what it needs to decide (its usage, for the budget): nothing is delivered before. */
let ready = false;
/** Sub-chat watches whose submission this engine is waiting on. */
const following = new Set<string>();
/** Steers this engine is waiting on to be placed or let go (`steered`). In memory: `start` picks them up again. */
const steering = new Set<string>();
/** Waiting for what arrives in a conversation: `sub_chats` with `wait`. */
const listeners = new Map<number, Set<() => void>>();
const delivering = new Set<number>();
const again = new Set<number>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

async function change<T>(edit: (doc: Doc) => T): Promise<T> {
	return commitWakes((_tx, doc) => edit(doc));
}

/** Change the document in a commit that may change others too (reports.ts), and read it back. */
export async function commitWakes<T>(edit: (tx: Tx, doc: Doc) => T | Promise<T>): Promise<T> {
	if (engine === undefined) throw new Error("Waking is not available here");
	const harness = engine.harness();
	const result = await harness.commit(async (tx) => edit(tx, await tx.doc(Wakes)), engine.context());
	mirror = copy((await harness.snapshot(Wakes, engine.context())) ?? empty());
	announce();
	return result;
}

/** Read the document back after a commit made elsewhere (a tool's) that changed it. */
export async function reloadWakes(moved?: { from: number; to: number }): Promise<void> {
	if (engine === undefined) return;
	mirror = copy((await engine.harness().snapshot(Wakes, engine.context())) ?? empty());
	announce();
	// Automatic Start fresh checks every moved arrival, but does not itself start a turn.
	if (moved !== undefined && mirror.arrived[String(moved.to)]?.length) {
		void deliverNow(moved.to, timers.has(moved.from)).catch((error) => engine?.log("could not wake conversation", moved.to, error instanceof Error ? error.message : error));
	}
}

/** The sub-chats' runs watched now, of every conversation. */
export const watchedRuns = (): Watch[] => Object.values(mirror.watching).filter((each) => each.kind === "subchat");

/** The conversation at the top of the sidebar that `id` belongs to. */
const rootOf = (id: number) => engine?.library().conversations[String(id)]?.parent ?? id;

/** Why a conversation is out of the sidebar, itself or through the one it is a sub-chat of. */
function putAway(id: number): "archived" | "deleted" | undefined {
	const all = engine?.library().conversations ?? {};
	const own = (key: number) => {
		const meta = all[String(key)];
		if (meta === undefined || meta.deleted === true) return "deleted" as const;
		return meta.archivedAt !== undefined ? ("archived" as const) : undefined;
	};
	const reasons = [own(id), own(rootOf(id))];
	return reasons.includes("deleted") ? "deleted" : reasons.includes("archived") ? "archived" : undefined;
}

/** What the apps are sent: everything a conversation will be woken for, running or arrived, and why it is held. */
function event() {
	return wakesEventOf(mirror);
}

/** The cutover supplies the counts only from the same committed read as this document. */
export function wakesEventOf(doc: WakesDoc, now?: number, leadCounts?: Record<string, { thisHour: number; today: number }>) {
	const items = [
		...Object.values(doc.watching).map((watch) => ({ ...shown(watch), state: "running" })),
		...Object.entries(doc.arrived).flatMap(([id, list]) => list.map((item) => ({ ...shown({ ...item, conversationId: Number(id), startedAt: item.at }), state: "arrived" }))),
	];
	const at = now ?? Date.now();
	const held = Object.entries(doc.held).map(([id, hold]) => ({ conversationId: Number(id), why: hold.why as string, since: hold.since, until: hold.why === "cap" ? capEnd(recentWakes(doc, id, at)) : null }));
	if (leadCounts !== undefined) for (const [id, waiting] of Object.entries(doc.arrived)) {
		const reasons = new Set<string>();
		for (const { placementHold: hold } of waiting) {
			if ((hold?.why !== "limit" && hold?.why !== "paused") || reasons.has(hold.why)) continue;
			reasons.add(hold.why);
			held.push({ conversationId: Number(id), why: hold.why, since: hold.since, until: hold.until });
		}
	}
	return { event: "wakes", items, held, perHour: WAKES_PER_HOUR, ...(leadCounts === undefined ? {} : { leadCounts }) };
}
const shown = (item: { key: string; conversationId: number; kind: WakeKind; ref: string; label: string; startedAt: number; wake?: ReportWake; batch?: string }) => ({
	key: item.key,
	conversationId: item.conversationId,
	rootConversationId: rootOf(item.conversationId),
	kind: item.kind,
	ref: item.ref,
	label: item.label,
	startedAt: item.startedAt,
	// The projects epic (#463): the project of the conversation woken, and the watch's own choice and batch, as stored.
	projectId: projectOf(item.conversationId)?.id ?? null,
	wake: item.wake ?? null,
	batch: item.batch ?? null,
});
const announce = () => engine?.broadcast(event());

/** Age out deduplication keys only after their arrivals are no longer live. */
export function pruneWakeSeen(doc: WakesDoc, now: number): void {
	const pending = new Set(Object.values(doc.arrived).flatMap((list) => list.map((item) => item.key)));
	for (const [seen, at] of Object.entries(doc.seen)) if (at < now - SEEN_MS && !pending.has(seen)) delete doc.seen[seen];
}

export const recentWakes = (doc: Pick<WakesDoc, "woken">, id: string, now: number) => (doc.woken[id] ?? []).filter((at) => at > now - HOUR);
const capEnd = (recent: number[]) => recent.length < WAKES_PER_HOUR ? null : recent[recent.length - WAKES_PER_HOUR]! + HOUR;

/** When the oldest wake of the last hour drops out of it, letting another one through. */
function capEnds(id: number): number | null {
	return capEnd(recentWakes(mirror, String(id), Date.now()));
}

/** The same rolling cap as placement, read from this transaction, not the mirror. */
export async function wakeCapIn(tx: Tx, conversationId: number): Promise<number | null> {
	return capEnd(recentWakes(await tx.doc(Wakes), String(conversationId), Date.now()));
}

/** Write a line for the person into a conversation. Never throws. */
async function note(id: number, data: Record<string, unknown>): Promise<void> {
	if (engine === undefined) return;
	try {
		const conv = await engine.harness().conversation(id as unknown as ConversationId, engine.context());
		await conv?.submit({ type: "write", entry: { kind: WAKE_NOTE, data: data as never } }, engine.context());
	} catch (error) {
		engine.log("could not write a note about waking conversation", id, error instanceof Error ? error.message : error);
	}
}

// ---- Watching

/**
 * Wake `watch.conversationId`'s agent when this ends. Undefined once watched; otherwise why it cannot be: only a
 * conversation of its own is woken, since a sub-chat's answers go to the agent that handed it the work, not to anyone
 * reading its own transcript.
 */
export async function watch(given: Watch): Promise<string | undefined> {
	if (engine === undefined) return "Waking is not available here.";
	if (engine.library().conversations[String(given.conversationId)]?.parent !== undefined) {
		return "A sub-chat is not woken: its answers go to the agent that handed it the work.";
	}
	await change((doc) => {
		if (doc.seen[given.key] !== undefined || doc.watching[given.key] !== undefined) return;
		doc.watching[given.key] = given;
	});
	if (given.kind === "subchat") follow(given);
	return undefined;
}

/** Stop watching something, so that its end wakes nobody: the agent stopped it, or was told of its end another way. */
export async function unwatch(key: string): Promise<void> {
	if (mirror.watching[key] === undefined) return;
	await change((doc) => {
		delete doc.watching[key];
		doc.seen[key] = Date.now();
	});
}

/** Whether something is watched: whether its end will wake an agent. */
export const watched = (key: string): boolean => mirror.watching[key] !== undefined;

/**
 * Something watched has ended: keep it for its agent, and wake the agent if it is not answering. `ended` is a few words
 * for the person's line ("answered", "exited with code 1"); `text` is what the agent is given, or the failure reason
 * with advice when `failure` allows that advice to be replaced at delivery.
 */
export async function arrive(key: string, ended: string, text: string, failure?: SubChatFailure): Promise<void> {
	const id = await change((doc) => {
		const watch = doc.watching[key];
		if (watch === undefined) return undefined;
		delete doc.watching[key];
		doc.seen[key] = Date.now();
		const item: Arrived = { key, kind: watch.kind, ref: watch.ref, label: watch.label, ended, text, at: Date.now(), ...(failure === undefined ? {} : { failure }) };
		doc.arrived[String(watch.conversationId)] = [...(doc.arrived[String(watch.conversationId)] ?? []), item];
		return watch.conversationId;
	});
	if (id === undefined) return;
	for (const listener of [...(listeners.get(id) ?? [])]) listener();
	void deliver(id);
}

/**
 * Something that wakes `conversationId`'s agent without having been watched: the person's answer to a question or
 * decision it put under Needs you (needs.ts, the wake kind `answer`). It is added inside `tx`, the commit that takes the
 * answer, so the answer and its wake are stored together, once; call `arrivedIn` when that commit is made. A key already
 * seen adds nothing.
 */
export async function arriveIn(tx: Tx, conversationId: number, item: Arrival, from?: { person: true }): Promise<void> {
	const doc = await tx.doc(Wakes);
	if (doc.seen[item.key] !== undefined) return;
	// Provenance is supplied only by the answer's engine caller. Do not add fields to a never-teamed project's wakes.
	const person = from?.person === true && await hasTeamRecord(tx, conversationId);
	const { person: _, ...arrival } = item as Arrival & { person?: unknown };
	doc.seen[item.key] = Date.now();
	doc.arrived[String(conversationId)] = [...(doc.arrived[String(conversationId)] ?? []), { ...arrival, ...(person ? { person: true as const } : {}), at: Date.now() }];
}

async function hasTeamRecord(tx: Tx, id: number): Promise<boolean> {
	const projectId = (await tx.doc(Library)).conversations[String(id)]?.projectId;
	if (projectId === undefined) return false;
	try {
		const { entry } = await storedProjectTeamsIn(tx, projectId);
		return entry !== undefined && Object.keys(entry.teams).length !== 0;
	} catch {
		// A failed teams read must not erase provenance or reject the person's answer. Placement rechecks.
		return true;
	}
}

/** Piece 7: false leaves Send back on its old path. On true, call arrivedIn(originalId) after the commit. */
export async function sentBackIn(tx: Tx, originalId: number, given: { key: string; by: string; number: number; reason: string }): Promise<boolean> {
	if ((await wakeTargetIn(tx, originalId)).kind === "legacy") return false;
	const label = `pull request #${given.number}`;
	await arriveIn(tx, originalId, { key: given.key, kind: "sentBack", ref: String(given.number), label, ended: "was sent back", text: `${given.by} sent back ${label}: ${given.reason}` });
	return true;
}

/** What `arriveIn` added has been committed: read it, and wake the agent if it is not answering. */
export async function arrivedIn(conversationId: number): Promise<void> {
	if (engine === undefined) return;
	mirror = copy((await engine.harness().snapshot(Wakes, engine.context())) ?? empty());
	announce();
	void deliver(conversationId, true).catch((error) => {
		engine?.log(error instanceof Error && error.message === STANDING_UNREADABLE ? STANDING_UNREADABLE : "Could not deliver a wake.");
	});
}

/** Wait for a sub-chat's submission to settle, then pass on its result. In memory: `start` picks the watches up again. */
function follow(watch: Watch): void {
	const submissionId = watch.submissionId;
	// A run with a report is followed by reports.ts, which decides what its end wakes (`settle`), and is told of the watch.
	if (reportOf(submissionId) !== undefined) return reportWatched(submissionId);
	if (engine === undefined || host === undefined || submissionId === undefined || following.has(watch.key)) return;
	following.add(watch.key);
	const { harness, context } = { harness: engine.harness(), context: engine.context() };
	const child = Number(watch.ref);
	void (async () => {
		try {
			const submission = await harness.submission(submissionId as unknown as SubmissionId, context);
			let settled: SettledSubmissionRecord | undefined;
			if (submission !== undefined) settled = await submission.wait(context);
			const result = await subChatResult(host!, harness, child, watch.agent ?? "The agent", settled, context);
			if (result.failed) {
				await arrive(watch.key, "stopped without answering", result.text, { submissionId, withoutAdvice: result.withoutAdvice, usage: result.usage });
			} else {
				await arrive(watch.key, "answered", `${capital(watch.label)} answered:\n\n${result.text}`);
			}
		} catch (error) {
			engine?.log("could not follow", watch.label, "for conversation", watch.conversationId, error instanceof Error ? error.message : error);
		} finally {
			following.delete(watch.key);
		}
	})();
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A report (reports.ts) as something that arrived: worded as `follow` words a watched sub-chat's end, so that a wake, a
 * wait and a read give it alike.
 */
export function reportArrival(report: { submissionId: number; conversationId: number; title: string }, result: Awaited<ReturnType<typeof subChatResult>>, at: number): Arrived {
	const label = `sub-chat ${report.conversationId} “${report.title}”`;
	const base = { key: `report:${report.submissionId}`, kind: "subchat" as const, ref: String(report.conversationId), label, at, report: report.submissionId };
	if (result.failed) return { ...base, ended: "stopped without answering", text: result.text, failure: { submissionId: report.submissionId, withoutAdvice: result.withoutAdvice, usage: result.usage } };
	return { ...base, ended: "answered", text: `${capital(label)} answered:\n\n${result.text}` };
}

/**
 * Whether the run of worker `id` has ended, so that an answer for it goes to the conversation that handed it the work
 * (#507): as the report of its latest run says (reports.ts), for a sub-chat that has one; else, or as well, by its being
 * idle, stopped by the person, or put away. A hint only, read for what has no proven asking run: an answer the run
 * committed now asked is never sent away on it (#1621), since `busy` can lag behind that run, and the latest report can
 * be an earlier run's, ended, while the person's own message to the worker started the run that asked.
 */
function workerDone(id: number): boolean {
	if (engine === undefined) return true;
	if (putAway(id) !== undefined || mirror.held[String(id)]?.why === "stopped") return true;
	const report = latestReport(id);
	return (report !== undefined && report.ended !== null) || !engine.busy(id);
}

/**
 * Give what arrived for worker `id` and was not given to it to the conversation that handed it the work instead, with
 * the words for that (`relay`): for the orchestrator's sub-chat, its current conversation (orchestrator.ts). Woken at
 * once, within the bounds as any wake; a conversation put away lets it go, as any wake for it.
 */
async function relay(id: number): Promise<void> {
	if (engine === undefined) return;
	const handed = await commitWakes(async (tx, doc) => {
		const list = doc.arrived[String(id)] ?? [];
		if (list.length === 0) return undefined;
		delete doc.arrived[String(id)];
		delete doc.held[String(id)];
		return relayIn(tx, doc, id, list);
	});
	if (handed !== undefined) handedOn(id, handed);
}

/**
 * The rules `relay` moves by, for `list`, taken from worker `id` in this commit: what carries `relay` goes to the
 * conversation that handed it the work, in those words, and the rest is let go. Each keeps its own marks, so a lead's
 * answer, with no `person`, is held there as any automatic input. Where they went, if anywhere.
 */
async function relayIn(tx: Tx, doc: Doc, id: number, list: Arrived[]): Promise<Handed | undefined> {
	const parent = engine?.library().conversations[String(id)]?.parent;
	const moving = list.filter((item) => item.relay !== undefined);
	if (parent === undefined || moving.length === 0) return undefined;
	const { to } = await answerGoesTo(tx, parent);
	const given = moving.map(({ relay, ...item }) => ({ ...item, label: relay!.label, text: relayText(id, relay!) }));
	doc.arrived[String(to)] = [...(doc.arrived[String(to)] ?? []), ...given];
	return { to, persons: moving.every((item) => personsAnswer(item.relay!)) };
}

/** The last paragraph `relayWords` (needs.ts) wrote before #1621, which said the run had ended, naming its sub-chat. */
const SAID_ENDED = /\n\n[^\n]*'s run had ended, so it has not been told\. To carry on with the answer, continue the sub-chat: delegate with chat: (\d+)\.$/;

/**
 * The words a relayed answer goes in. One kept with no proven asker (a card from before #1621) can go while a run of the
 * worker is still going, so if it ends in the paragraph pi² wrote then for this sub-chat, saying its run had ended, a
 * note that this is not known is added after it. Nothing is rewritten: any other text, and any answer with a proven
 * asker, goes as it was kept.
 */
function relayText(id: number, relay: NonNullable<Arrived["relay"]>): string {
	if (relay.submissionId !== undefined) return relay.text;
	const said = SAID_ENDED.exec(relay.text);
	if (said === null || Number(said[1]) !== id) return relay.text;
	return `${relay.text}\n\n(pi² cannot tell which run of sub-chat ${id} asked this, so that run may not have ended: check whether the sub-chat is still working before you continue it.)`;
}

/** An answer that run `run` of its worker did not ask: asked in another run of it, or with no run going (#1621). */
const askedInAnotherRun = (item: Arrived, run: number | undefined) => item.relay?.submissionId !== undefined && item.relay.submissionId !== run;
/**
 * The fallback for an answer whose card kept no asking run (one put before #1621): nothing proves which run asked it,
 * and a busy worker is no proof, so it is never steered or started on a guess. It goes to the parent, as a relay.
 */
const askerUnproven = (item: Arrived) => item.relay !== undefined && item.relay.submissionId === undefined;

/**
 * Move what arrived for worker `id` that its run going now cannot be given, proved against that run's first input in
 * `tx`, to its parent by `relayIn`'s rules, once, in this commit: answers another run asked, and those whose asker is
 * unproven. The rest stay, in order. The conversation they went to, if any.
 */
async function relayNotThisRunIn(tx: Tx, doc: Doc, id: number): Promise<Handed | undefined> {
	const list = copy(doc.arrived[String(id)] ?? []);
	if (!list.some((item) => item.relay !== undefined)) return undefined;
	const run = await runIn(tx, id);
	return moveIn(tx, doc, id, list, list.filter((item) => askedInAnotherRun(item, run) || askerUnproven(item)));
}

/**
 * The run of worker `id` committed in `tx` that can still be given an answer, by its first input: none once it has
 * answered and only finishes up (its inputs are then empty), as the run-bound steer reads it (scripts/patch-inputs.ts).
 */
const runIn = async (tx: Tx, id: number) => (await tx.doc(LiveDoc, id as unknown as ConversationId)).run?.inputs[0] as number | undefined;

/** Take `moving` out of `list`, worker `id`'s queue in this commit, to its parent by `relayIn`'s rules; the rest stay. */
async function moveIn(tx: Tx, doc: Doc, id: number, list: Arrived[], moving: Arrived[]): Promise<Handed | undefined> {
	if (moving.length === 0) return undefined;
	const rest = list.filter((item) => !moving.includes(item));
	if (rest.length > 0) doc.arrived[String(id)] = rest;
	else {
		delete doc.arrived[String(id)];
		if (doc.held[String(id)]?.why !== "stopped") delete doc.held[String(id)];
	}
	return relayIn(tx, doc, id, moving);
}

/**
 * `relay`, for a worker neither stopped by the person nor put away, proved in its commit rather than taken from a flag:
 * an answer the run committed then asked stays for it, unless a steer was just refused for it (`tried`), and is given
 * to it by another look; the rest goes to the parent by `relayIn`'s rules. So an answer that arrived after the look
 * that sent the others away (a sibling) is never sent with them (#1621).
 */
async function relayEnded(id: number, tried: ReadonlySet<string> = new Set()): Promise<void> {
	if (engine === undefined) return;
	const handed = await commitWakes(async (tx, doc) => {
		const list = copy(doc.arrived[String(id)] ?? []);
		if (list.length === 0) return undefined;
		const run = await runIn(tx, id);
		return moveIn(tx, doc, id, list, list.filter((item) => tried.has(item.key) || item.relay?.submissionId === undefined || item.relay.submissionId !== run));
	});
	if (handed !== undefined) handedOn(id, handed);
	if ((mirror.arrived[String(id)] ?? []).length > 0) void deliver(id);
}

/**
 * After the commit that relayed worker `id`'s answers to `to`: a wait there looks again, and `to` is woken if it can be.
 * The log names the person only when every answer relayed was theirs; a lead's answer is logged as an answer alone.
 */
function handedOn(id: number, { to, persons }: Handed): void {
	engine?.log("sub-chat", id, persons ? "was not given the person's answer; it goes to conversation" : "was not given an answer; it goes to conversation", to);
	for (const listener of [...(listeners.get(to) ?? [])]) listener();
	void deliver(to);
}

/** Something that arrived for `conversationId` (a report, reports.ts): a `sub_chats` wait there looks again. */
export function heard(conversationId: number): void {
	for (const listener of [...(listeners.get(conversationId) ?? [])]) listener();
}

/** Hand what arrived for `conversationId` to its agent, if it can be now. */
export function wakeUp(conversationId: number): void {
	void deliver(conversationId);
}

export function resultText(item: Arrived, conversations: Record<string, Meta>): string {
	if (item.workEvents !== undefined) return item.workEvents.map(workEventLine).join("\n");
	const failure = item.failure;
	if (failure === undefined) return item.text;
	const meta = conversations[item.ref];
	const head = `${capital(item.label)} stopped without an answer:\n\n`;
	if ((meta?.subChatTask ?? 0) <= failure.submissionId) return head + item.text + failure.usage;
	const activity = host === undefined ? undefined : subChatActivity(host, [Number(item.ref)]);
	const state = meta?.deleted === true ? "has since been deleted" : meta?.archivedAt !== undefined ? "is now archived" : activity === undefined ? "is now idle" : `is ${activity}`;
	return `${head}${failure.withoutAdvice} It has been continued since and ${state}.${failure.usage}`;
}

// ---- Waiting for a sub-chat instead of being woken

/**
 * For `sub_chats` with `wait`: the results of this conversation's sub-chats that arrived and were not yet handed over,
 * or, when there are none, the next one to arrive. They are taken: the agent is not woken for them as well. "none"
 * when nothing is left to wait for. `chats` narrows it to those sub-chats.
 */
export async function nextSubChats(conversationId: number, chats: number[] | undefined, context: Context): Promise<{ text: string }[] | "none"> {
	const wanted = (item: { kind: WakeKind; ref: string }) => item.kind === "subchat" && (chats === undefined || chats.length === 0 || chats.includes(Number(item.ref)));
	for (;;) {
		// The reports of runs that ended and woke nobody (reports.ts) are taken too; none outside a project.
		const unread = await unreadReports(conversationId, chats);
		const taken = await commitWakes(async (tx, doc) => {
			const list = doc.arrived[String(conversationId)] ?? [];
			const mine = list.filter(wanted);
			const loose = unread.filter((item) => !list.some((each) => each.report === item.report));
			if (mine.length === 0 && loose.length === 0) return [];
			const given: Arrived[] = [];
			let siblings: Set<number> | undefined;
			// A report is given only if `settle` says so, and taken from wherever it waits.
			for (const item of [...mine, ...loose]) {
				if (item.report === undefined) { given.push(item); continue; }
				const settled = await settle(tx, item.report, { by: "wait", conversationId });
				if (settled.give) given.push(item);
				for (const id of settled.wake) (siblings ??= new Set()).add(id);
			}
			// An untargeted wait also matches the siblings this commit just queued; it has not taken those.
			const rest = (doc.arrived[String(conversationId)] ?? []).filter((item) => !wanted(item) || (item.report !== undefined && siblings?.has(item.report)));
			if (rest.length === 0) delete doc.arrived[String(conversationId)];
			else doc.arrived[String(conversationId)] = rest;
			if (loose.length > 0) given.sort((a, b) => a.at - b.at);
			return given.map((item) => ({ text: resultText(item, host?.conversations() ?? {}) }));
		});
		if (taken.length > 0) return taken;
		if (!Object.values(mirror.watching).some((each) => each.conversationId === conversationId && wanted(each))) return "none";
		let listener: (() => void) | undefined;
		try {
			await awaitWithContext(
				new Promise<void>((resolve) => {
					listener = resolve;
					const set = listeners.get(conversationId) ?? new Set();
					set.add(resolve);
					listeners.set(conversationId, set);
				}),
				context,
			);
		} finally {
			if (listener !== undefined) listeners.get(conversationId)?.delete(listener);
		}
	}
}

/** The sub-chats a conversation is waiting on without waiting in a call: for `sub_chats`' list. */
export function watchedSubChats(conversationId: number): number[] {
	return Object.values(mirror.watching)
		// A run whose report will not wake the agent (reports.ts) is not one whose answer comes as a message.
		.filter((each) => each.conversationId === conversationId && each.kind === "subchat" && wakeFor(each) !== "never")
		.map((each) => Number(each.ref));
}

// ---- Waking

function deliver(id: number, callerOwnsFailure = false): Promise<void> {
	if (delivering.has(id)) {
		again.add(id);
		return Promise.resolve();
	}
	delivering.add(id);
	const delivery = deliverNow(id);
	return (callerOwnsFailure ? delivery : delivery.catch((error) => engine?.log("could not wake conversation", id, error instanceof Error ? error.message : error)))
		.finally(() => {
			delivering.delete(id);
			if (again.delete(id)) void deliver(id);
		});
}

/** Look again at `at`, for a hold that ends then. */
function lookAgainAt(id: number, at: number): void {
	clearTimeout(timers.get(id));
	const timer = setTimeout(() => {
		timers.delete(id);
		void deliver(id);
	}, Math.max(0, Math.min(at - Date.now(), 2_000_000_000)));
	timer.unref();
	timers.set(id, timer);
}

async function hold(id: number, why: Hold["why"], data: Record<string, unknown>): Promise<void> {
	if (mirror.held[String(id)]?.why === why) return;
	await change((doc) => void (doc.held[String(id)] = { why, since: Date.now() }));
	await note(id, { held: why, ...data });
}

const teamed = Symbol("teamed wake");

type ReservedWake = "drop" | { admission: WakeAdmission; placed?: (id: number) => void };
type PlacementCheck = (tx: Tx, id: number, item: Arrived) => Promise<ReservedWake>;
let reservedPlacement: { prefix: string; enabled: () => boolean; check: PlacementCheck } | undefined;

/** A producer can fence an arrival against its own reservation, and consume it only in the submit commit. */
export function wireWakePlacement(prefix: string, enabled: () => boolean, check: PlacementCheck): void {
	if (reservedPlacement !== undefined) throw new Error("Wake placement already wired");
	reservedPlacement = { prefix, enabled, check };
}

type WatcherCheck = (tx: Tx, id: number, item: Arrived) => Promise<boolean>;
let watcherCheck: WatcherCheck | undefined;

export function wireWatcherCheck(check: WatcherCheck): void {
	if (watcherCheck !== undefined) throw new Error("Watcher placement already wired");
	watcherCheck = check;
}

function placementHook({ key }: Arrived) {
	const hook = reservedPlacement;
	return hook?.enabled() && key.startsWith(hook.prefix) ? hook.check : undefined;
}

type GiveTeams = typeof giveTeamItems;
const isTeamWake = (item: Arrived) => item.kind === "team";
const needsTeamPlacement = (item: Arrived) => isTeamWake(item) || item.find !== undefined || item.workEvents !== undefined;

/** Negative routing hint only; unknown still needs the committed check. */
export function mayHaveTeamWakeScope(projectId: string): boolean {
	return teamEntries === undefined || teamEntries.has(projectId);
}

/** The mirror chooses a path, not authority: a legacy project commit confirms it is still flat. */
async function wakePath(id: number, legacy: (projectId?: string) => Promise<void>, teamPath = () => deliverTeamed(id, giveTeamItems)): Promise<void> {
	if (reservedPlacement?.enabled() && mirror.arrived[String(id)]?.some(placementHook)) return teamPath();
	const meta = engine?.library().conversations[String(id)];
	const projectId = meta?.parent === undefined ? meta?.projectId : undefined;
	const project = projectId !== undefined && Object.hasOwn(allProjects(), projectId) ? projectId : undefined;
	if (mirror.arrived[String(id)]?.some((item) => needsTeamPlacement(item) || item.placementHold !== undefined) ||
		(project !== undefined && mayHaveTeamWakeScope(project))) return teamPath();
	try {
		await legacy(project);
	} catch (error) {
		if (error !== teamed) throw error;
		await teamPath();
	}
}

async function requireLegacyIn(tx: Tx, id: number): Promise<void> {
	if (await hasTeamRecord(tx, id)) throw teamed;
}

function deliverNow(id: number, movedRetry?: boolean): Promise<void> {
	if (!ready || engine === undefined) return Promise.resolve();
	const place = () => deliverTeamed(id, (tx, items, to) => giveTeamItems(tx, items, to), movedRetry);
	return movedRetry === undefined ? wakePath(id, (project) => deliverLegacy(id, project), place) : place();
}

async function deliverTeamed(id: number, give: GiveTeams, movedRetry?: boolean): Promise<void> {
	try {
		await placeTeamed(id, give, movedRetry);
	} catch (error) {
		lookAgainAt(id, Date.now() + PLACEMENT_RECHECK_MS);
		if (!(error instanceof ConversationBusy)) throw error;
	}
}

async function deliverLegacy(id: number, projectId?: string): Promise<void> {
	if (!ready || engine === undefined) return;
	const waiting = mirror.arrived[String(id)] ?? [];
	if (waiting.length === 0) return;
	// A worker is given an answer only while its run goes, steering it; once the run has ended, its parent is (#507).
	const worker = engine.library().conversations[String(id)]?.parent !== undefined;
	const gone = putAway(id);
	if (worker) {
		// Put away, or stopped by the person: no run of it is given anything, whatever else is committed.
		if (gone !== undefined || mirror.held[String(id)]?.why === "stopped") return relay(id);
		// An answer another run of the worker asked, or with no proven asker, is never held behind the run going now, its
		// budget or cap: it goes to the parent at once, proved against the run committed now (#1621).
		const handed = await commitWakes((tx, doc) => relayNotThisRunIn(tx, doc, id));
		if (handed !== undefined) handedOn(id, handed);
		const left = mirror.arrived[String(id)] ?? [];
		if (left.length === 0) return;
		// What is left with an asker, that commit proved the run going asked: that proof wins over `workerDone`'s flags, an
		// idle reading that lags behind the run, or the ended report of an earlier run while the person's own message
		// started this one. `steer` proves it again as it steers. Only what has no asker is judged by them, as before.
		if (!left.some((item) => item.relay?.submissionId !== undefined) && workerDone(id)) return relayEnded(id);
	} else if (gone !== undefined) return letGo(id, gone);
	// Delivered when the answer ends: the end of a run is a change to what is running, which looks again.
	if (!worker && engine.busy(id)) return;
	const held = mirror.held[String(id)];
	if (held?.why === "stopped") return;
	const over = engine.overBudget();
	if (over !== undefined) {
		await hold(id, "budget", { budget: over });
		lookAgainAt(id, Date.now() + BUDGET_RECHECK_MS);
		return;
	}
	const recent = recentWakes(mirror, String(id), Date.now());
	if (recent.length >= WAKES_PER_HOUR) {
		const until = capEnds(id)!;
		await hold(id, "cap", { until, perHour: WAKES_PER_HOUR });
		lookAgainAt(id, until);
		return;
	}
	const harness = engine.harness();
	const context = engine.context();
	const conv = await harness.conversation(id as unknown as ConversationId, context);
	if (conv === undefined) return;
	const last = recent.length + 1 === WAKES_PER_HOUR;
	let woke = false;
	if (worker) {
		let given: Awaited<ReturnType<typeof steer>>;
		const tried = new Set<string>();
		try {
			given = await steer(id, conv, context, tried);
		} catch (error) {
			// The run ended between looking and steering: what the steer was refused for goes to the parent after all, and an
			// answer that arrived since for a run going then stays for it (`relayEnded`).
			if (error instanceof ConversationIdle || error instanceof ConversationBusy) return relayEnded(id, tried);
			throw error;
		}
		mirror = copy((await harness.snapshot(Wakes, context)) ?? empty());
		announce();
		if (given.handed !== undefined) handedOn(id, given.handed);
		for (const key of Object.keys(mirror.steered ?? {})) followSteer(key);
		if (given.steered.length > 0) engine.log("gave sub-chat", id, "while it worked:", given.steered.join(", "));
		return;
	}
	try {
		await harness.commit(async (tx) => {
			const doc = await tx.doc(Wakes);
			if (doc.arrived[String(id)]?.some((item) => needsTeamPlacement(item) || placementHook(item))) throw teamed;
			if (projectId !== undefined) await requireLegacyIn(tx, id);
			const arrived = copy(doc.arrived[String(id)] ?? []);
			// A report goes only if `settle` gives it in this commit (reports.ts): one a wait or a read took, or one past a
			// project's limit, is left out, and stays as it is for `reports`.
			const items: Arrived[] = [];
			for (const item of arrived) if (item.report === undefined || (await settle(tx, item.report, { by: "wake", conversationId: id })).give) items.push(item);
			if (items.length < arrived.length) {
				const rest = (doc.arrived[String(id)] ?? []).filter((item) => item.report === undefined || items.some((each) => each.report === item.report));
				if (rest.length === 0) delete doc.arrived[String(id)];
				else doc.arrived[String(id)] = rest;
			}
			if (items.length === 0) return;
			const head = items.length === 1 ? "[pi² woke you: this ended while you were not answering.]" : `[pi² woke you: these ${items.length} ended while you were not answering, oldest first.]`;
			const limit = last
				? `\n\n[pi² has now woken you ${WAKES_PER_HOUR} times in the last hour, the most it does. Until an hour has passed since the first of them, or the person sends a message, what ends is kept for you rather than waking you.]`
				: "";
			const { conversations } = await tx.doc(Library);
			const content = `${head}\n\n${items.map((item) => resultText(item, conversations)).join("\n\n---\n\n")}${limit}`;
			const data = { items: items.map((item) => ({ kind: item.kind, ref: item.ref, label: item.label, ended: item.ended })) };
			await syncWorkForInput(tx, conv.id, conversations[String(id)]);
			// Refused, writing nothing, if a run started meanwhile: what arrived then goes at that run's end, with the rest.
			await conv.submit(tx, { type: "input", content, entry: { kind: WAKE_ENTRY, data }, whenBusy: "reject", requestId: `wake:${id}:${items[0]!.key}` });
			delete doc.arrived[String(id)];
			doc.woken[String(id)] = [...(doc.woken[String(id)] ?? []).filter((at) => at > Date.now() - HOUR), Date.now()];
			delete doc.held[String(id)];
			for (const [key, at] of Object.entries(doc.seen)) if (at < Date.now() - SEEN_MS) delete doc.seen[key];
			const meta = conversations[String(id)];
			if (meta !== undefined) meta.updatedAt = Date.now();
			woke = true;
		}, context);
	} catch (error) {
		if (error instanceof ConversationBusy) return;
		throw error;
	}
	mirror = copy((await harness.snapshot(Wakes, context)) ?? empty());
	announce();
	if (woke) engine.log("woke conversation", id, "for", waiting.map((item) => item.label).join(", "));
}

async function placeTeamed(id: number, give: GiveTeams, movedRetry?: boolean): Promise<void> {
	if (!ready || engine === undefined || (mirror.arrived[String(id)] ?? []).length === 0) return;
	const running = engine;
	const harness = running.harness(), context = running.context();
	const handles = new Map<number, Conversation | undefined>();
	for (;;) {
		const result = await harness.commit(async (tx) => placeIn(tx, await tx.doc(Wakes), id, handles, running, give, movedRetry), context);
		if ("lookup" in result) {
			// This read waits outside the commit. The next commit resolves admission from scratch, not from the lookup.
			handles.set(result.lookup, await running.harness().conversation(result.lookup as unknown as ConversationId, running.context()));
			continue;
		}
		if (result.retry !== undefined) lookAgainAt(id, result.retry);
		else {
			clearTimeout(timers.get(id));
			timers.delete(id);
		}
		if (!result.quiet) await reloadWakes();
		if (result.note !== undefined) await note(result.to, result.note);
		if (result.woke !== undefined) running.log("woke conversation", result.to, "for", result.woke);
		return;
	}
}

const placementRetryAt = ({ until }: PlacementHold, now: number) => Math.min(now + PLACEMENT_RECHECK_MS, until !== null && until > now ? until : Infinity);

type Placement =
	| { lookup: number }
	| { to: number; retry?: number; note?: Record<string, unknown>; woke?: string; quiet?: true };

async function currentWorkWakeIn(tx: Tx, item: Arrived, admission: WakeAdmission): Promise<boolean> {
	const receipt = item.find;
	if (!receipt || item.kind !== "wakeup" || receipt.key !== item.key || !item.key.startsWith(`wakeup:${item.ref}:`) ||
		admission.kind === "legacy") return false;
	const { Wakeups, shownOf, wakeKind } = await import("./wakeups.ts");
	const wake = (await tx.doc(Wakeups)).items[item.ref], allowed = wake?.allowed;
	// A Pause or the queue ceiling can change generation without revoking an already committed arrival.
	if (!wake || wake.kind !== "work" || wake.tell !== "fired" || allowed == null ||
		wake.revision !== receipt.revision || allowed.revision !== receipt.revision || allowed.binding !== receipt.binding ||
		allowed.shown !== shownOf(wake)) return false;
	if (!("target" in admission)) return true; // No live destination yet. Admission holds it, then rechecks.
	const { target } = admission;
	if (target.team !== wake.team || target.projectId !== wake.projectId || target.lead !== receipt.lead) return false;
	const kind = wakeKind(wake.kind);
	try { return kind?.firedOnly === true && (await kind.binding(tx, copy(wake.spec), target)).digest === receipt.binding; }
	catch { return false; }
}

async function splitIn(tx: Tx, id: number, arrived: Arrived[], now: number, give: GiveTeams, { lost = false, sibling = false } = {}) {
	const items: Arrived[] = [], kept: Arrived[] = [];
	const discarded = new Set<string>(), eligible = new Map<string, Arrival>();
	const placed = new Map<string, (id: number) => void>();
	const ids = arrived.flatMap((item) => teamWakeId(item) ?? []);
	if (ids.length > 0) {
		// Inspect even held items for proved stale adjacency, without giving them.
		const { letGo } = await give(tx, { ids, select: (rows) => { for (const { message } of rows) eligible.set(message.id, teamArrival(message)); return []; } }, id);
		for (const ref of letGo) discarded.add(`team:${ref}`);
		if (letGo.length > 0) await tx.appendEntry(id as unknown as ConversationId, { kind: WAKE_NOTE, data: { teamAdjacency: true } });
	}
	let target: number | undefined, retry: number | undefined;
	for (const item of arrived) {
		if (discarded.has(item.key)) continue;
		const team = isTeamWake(item), ref = team ? teamWakeId(item) : undefined;
		const work = item.workEvents !== undefined;
		if (team ? ref === undefined : !work && item.find !== undefined && await watcherCheck?.(tx, id, item) !== true) {
			discarded.add(item.key);
			continue;
		}
		const check = team ? undefined : placementHook(item);
		const result = check === undefined ? undefined : await check(tx, id, item);
		if (result === "drop") { discarded.add(item.key); continue; }
		let admission = result?.admission;
		if (admission === undefined) {
			const reading = wakeAdmissionIn(tx, id, team ? {} : item.person === true ? { person: true } : { confirmed: item.confirmed });
			// Only this admission read is optional for a sibling. Give, notes and reservation checks can write.
			admission = await (sibling ? reading.catch(() => undefined) : reading);
			if (admission === undefined) {
				// Keep the sibling as it was, except for drops already proved independently of the failed read.
				placed.clear();
				return { arrived, items: [], kept: [], discarded, placed, target: undefined, retry: undefined };
			}
		}
		if (work && !await currentWorkWakeIn(tx, item, admission)) { discarded.add(item.key); continue; }
		if (result?.placed !== undefined) placed.set(item.key, result.placed);
		if (admission.kind === "legacy" && (lost || team)) admission = { kind: "hold", why: "standing" };
		const envelope = ref === undefined ? undefined : eligible.get(ref);
		if (team && admission.kind === "lead" && envelope === undefined) { discarded.add(item.key); continue; }
		if (admission.kind === "lead") target = admission.target.conversationId;
		if (admission.kind === "hold") {
			const until = admission.why === "limit" ? admission.limit.resetsAt : null;
			if (admission.why === "limit") target = admission.target.conversationId;
			const since = item.placementHold?.why === admission.why ? item.placementHold.since : now;
			const placementHold = { why: admission.why, since, until };
			kept.push({ ...item, placementHold });
			retry = Math.min(retry ?? Infinity, placementRetryAt(placementHold, now));
		} else items.push(envelope === undefined ? item : { ...envelope, at: item.at });
	}
	return { arrived, items, kept, discarded, placed, target, retry };
}

async function placeIn(tx: Tx, doc: Doc, id: number, handles: Map<number, Conversation | undefined>, running: Engine, give: GiveTeams, movedRetry?: boolean): Promise<Placement> {
	const arrived = copy(doc.arrived[String(id)] ?? []);
	if (arrived.length === 0) return { to: id, quiet: true };
	const { conversations } = await tx.doc(Library);
	const now = Date.now();
	const origin = conversations[String(id)];
	const first = await splitIn(tx, id, arrived, now, give, { lost: origin?.projectId === undefined || origin.deleted === true || origin.archivedAt !== undefined });
	const to = first.target ?? id;
	const batches = new Map([[String(id), first]]);
	const items = [...first.items];
	let retry = first.retry;
	// Several origins can refer to one lead (e.g. after Start fresh). On Resume give the lead one wake, not one per origin.
	if (first.target !== undefined && items.length > 0) {
		for (const [key, list] of Object.entries(doc.arrived)) {
			if (key === String(id) || conversations[key]?.projectId !== conversations[String(to)]?.projectId) continue;
			// Don't swallow a failure after a team's split has written a stale-relation notice.
			const site = await wakeTargetIn(tx, Number(key)).catch(() => undefined);
			if (site?.kind !== "lead" || site.target.conversationId !== to) continue;
			const batch = await splitIn(tx, Number(key), copy(list), now, give, { sibling: true });
			if (batch.target !== to) {
				if (batch.discarded.size > 0) batches.set(key, { ...batch, items: [], kept: batch.arrived.filter((item) => !batch.discarded.has(item.key)) });
				continue;
			}
			batches.set(key, batch);
			items.push(...batch.items);
			if (batch.retry !== undefined) retry = Math.min(retry ?? Infinity, batch.retry);
		}
		if (batches.size > 1) items.sort((a, b) => a.at - b.at);
	}
	const saveQueues = (submitted = false) => {
		let changed = false;
		for (const [key, { arrived, items, kept, discarded }] of batches) {
			if (!submitted && discarded.size === 0 && kept.length === 0 && !arrived.some((item) => item.placementHold !== undefined)) continue;
			const held = new Map(kept.map((item) => [item.key, item]));
			const admitted = new Set(items.map((item) => item.key));
			// Giving or settlement can remove arrivals or enqueue siblings in this very transaction.
			const list = (doc.arrived[key] ?? []).flatMap((item) => {
				if (discarded.has(item.key) || (submitted && admitted.has(item.key))) return [];
				const waiting = held.get(item.key);
				if (waiting !== undefined) return [waiting];
				if (item.placementHold === undefined || !admitted.has(item.key)) return [item];
				const { placementHold: _, ...unheld } = item;
				return [unheld];
			});
			if (list.length === 0) delete doc.arrived[key];
			else doc.arrived[key] = list;
			changed = true;
		}
		return changed ? {} : { quiet: true as const };
	};
	if (movedRetry !== undefined) return { to, retry: retry ?? (movedRetry ? now + PLACEMENT_RECHECK_MS : undefined), ...saveQueues() };
	if (items.length === 0 || running.busy(to) || doc.held[String(to)]?.why === "stopped") {
		return { to, retry: to === id ? retry : Math.min(retry ?? Infinity, now + PLACEMENT_RECHECK_MS), ...saveQueues() };
	}
	const target = String(to);
	const recent = recentWakes(doc, target, now);
	const cappedUntil = capEnd(recent);
	const over = running.overBudget();
	if (over !== undefined || cappedUntil !== null) {
		const saved = saveQueues();
		const why = over !== undefined ? "budget" : "cap";
		const until = over !== undefined ? now + BUDGET_RECHECK_MS : cappedUntil!;
		retry = Math.min(retry ?? Infinity, until);
		if (doc.held[target]?.why === why) return { to, retry, ...saved };
		doc.held[target] = { why, since: now };
		return { to, retry, note: over !== undefined ? { held: why, budget: over } : { held: why, until, perHour: WAKES_PER_HOUR } };
	}
	if (handles.get(to) === undefined && [...batches.values()].some((batch) => batch.discarded.size > 0)) saveQueues();
	if (!handles.has(to)) return { lookup: to };
	const conv = handles.get(to);
	if (conv === undefined) return { to, retry };
	// A report given by a read or wait is never given again. For legacy, settle still applies its old limit behaviour.
	const settled: Arrived[] = [];
	for (const item of items) if (item.report === undefined || (await settle(tx, item.report, { by: "wake", conversationId: to })).give) settled.push(item);
	const ids = settled.flatMap((item) => teamWakeId(item) ?? []);
	const entries = ids.length === 0 ? settled.map((item) => ({ item, team: undefined }))
		: assembleTeamWake(settled, (await give(tx, { ids }, to)).given);
	const given = entries.map(({ item }) => item);
	saveQueues(true);
	if (given.length === 0) return { to, retry };
	const head = given.length === 1 ? "[pi² woke you: this ended while you were not answering.]" : `[pi² woke you: these ${given.length} ended while you were not answering, oldest first.]`;
	const limit = recent.length + 1 === WAKES_PER_HOUR
		? `\n\n[pi² has now woken you ${WAKES_PER_HOUR} times in the last hour, the most it does. Until an hour has passed since the first of them, or the person sends a message, what ends is kept for you rather than waking you.]`
		: "";
	const content = `${head}\n\n${given.map((item) => resultText(item, conversations)).join("\n\n---\n\n")}${limit}`;
	const data = { items: entries.map(({ item: { kind, ref, label, ended }, team }) => ({ kind, ref, label, ended, ...(team === undefined ? {} : { team }) })) };
	await syncWorkForInput(tx, conv.id, conversations[target]);
	// Refused, writing nothing, if a run started meanwhile. Its end looks again.
	const gates = running.hasSubmitGates?.(to, tx);
	if (gates && await gates) {
		const inputOrigin = { person: false, wakes: given.map(({ person, confirmed }) => person === true ? { person }
			: confirmed === undefined ? { person: false } : { person: false, confirmed }) };
		const marked = inputOrigin.wakes.some(({ person }) => !person) ? { ...data, automatic: true } : data;
		await conv.submit(tx, { type: "input", content, entry: { kind: WAKE_ENTRY, data: marked }, whenBusy: "reject", requestId: `wake:${to}:${given[0]!.key}`, inputOrigin });
	} else {
		await conv.submit(tx, { type: "input", content, entry: { kind: WAKE_ENTRY, data }, whenBusy: "reject", requestId: `wake:${to}:${given[0]!.key}` });
	}
	for (const batch of batches.values()) for (const item of given) batch.placed.get(item.key)?.(to);
	doc.woken[target] = [...(doc.woken[target] ?? []).filter((at) => at > Date.now() - HOUR), Date.now()];
	delete doc.held[target];
	pruneWakeSeen(doc, Date.now());
	const meta = conversations[target];
	if (meta !== undefined) meta.updatedAt = Date.now();
	return { to, retry, woke: given.map((item) => item.label).join(", ") };
}

/**
 * Give what arrived for worker `id` to its run going now, as the next input it reads (a steer), with the line of news
 * for the orchestrator, in one commit. Throws `ConversationIdle` when no run is going, having written nothing.
 *
 * Answers to what the worker put under Needs you (`relay`; needs.ts), the person's or a lead's for them (15.10), are the
 * only arrivals a worker gets, since nothing watches a sub-chat and every other producer wakes a conversation of its own.
 * A lead's has no `person` mark and no news: it is steered on the same bound path, marked automatic where gates apply. Such a steer is bound to
 * the run that accepts it (`boundToRun`, scripts/patch-inputs.ts, #1621): that run takes it at a boundary within it,
 * or it settles unanswered with no entry when the run ends first, whether it answered, failed or was stopped, so it
 * never starts the worker again or waits for its Continue, and `followSteer` relays it. Anything else here steers as
 * before. A run that has answered and only finishes up refuses it as idle.
 *
 * Only the run that asked is steered with an answer, proved in this commit against its first input (#1621): what
 * another run asked, or what has no proven asker, goes to the parent in the same commit instead, and is not counted
 * for the worker. The labels steered, and where the rest went, if anywhere. `tried`: the keys of what it
 * tried to give in its last attempt, for a caller it throws to.
 */
async function steer(id: number, conv: { id: ConversationId; submit(tx: Tx, draft: never): Promise<unknown> }, context: Context, tried: Set<string>): Promise<{ steered: string[]; handed?: Handed }> {
	return engine!.harness().commit(async (tx) => {
		tried.clear();
		const doc = await tx.doc(Wakes);
		const handed = await relayNotThisRunIn(tx, doc, id);
		const items = copy(doc.arrived[String(id)] ?? []);
		if (items.length === 0) return { steered: [], handed };
		for (const item of items) tried.add(item.key);
		const content = items.map((item) => item.text).join("\n\n---\n\n");
		const data = { items: items.map((item) => ({ kind: item.kind, ref: item.ref, label: item.label, ended: item.ended })), steered: true };
		const { conversations } = await tx.doc(Library);
		const gates = engine!.hasSubmitGates?.(id, tx);
		const bound = items.every((item) => item.kind === "answer" && item.relay !== undefined) ? { boundToRun: true } : {};
		const submission = gates && await gates && items.some(({ person }) => person !== true)
			? await conv.submit(tx, { type: "input", content, entry: { kind: WAKE_ENTRY, data: { ...data, automatic: true } }, whenBusy: "steer", whenIdle: "reject", ...bound, requestId: `steer:${id}:${items[0]!.key}` } as never)
			: await conv.submit(tx, { type: "input", content, entry: { kind: WAKE_ENTRY, data }, whenBusy: "steer", whenIdle: "reject", ...bound, requestId: `steer:${id}:${items[0]!.key}` } as never);
		await syncWorkForInput(tx, conv.id, conversations[String(id)]);
		const at = Date.now();
		doc.steered = { ...(doc.steered ?? {}), [String(submission)]: { conversationId: id, items, at } };
		delete doc.arrived[String(id)];
		doc.woken[String(id)] = [...(doc.woken[String(id)] ?? []).filter((each) => each > at - HOUR), at];
		delete doc.held[String(id)];
		const projects = await tx.doc(Projects);
		for (const item of items) {
			const news = item.relay?.news;
			if (news !== undefined && projects.projects[news.projectId] !== undefined) await addNews(tx, news.projectId, { kind: "need", text: news.text, ref: item.ref });
		}
		return { steered: items.map((item) => item.label), handed };
	}, context);
}

/**
 * Wait for steer `key` (a submission) to be taken in by the worker's run, or let go with it (#507): one the run never
 * placed, because it was stopped or failed first, is lost, and what it carried goes to the worker's parent at once, by
 * `relay`'s rules, in the commit that forgets the steer, so once (#1621). It is never steered again, to that run or to
 * another the worker has started since, and the worker's other arrivals stay where they are.
 *
 * The hourly count: the steer was counted for the worker when it was submitted. Placed, that count stands. Lost, as the
 * settlement proves (`unanswered` with no entry), that one count is taken back, so the answer counts once, for the
 * conversation its relayed wake is placed in. A record with no time, or a submission no longer found, keeps it.
 */
function followSteer(key: string): void {
	if (engine === undefined || steering.has(key)) return;
	steering.add(key);
	const running = engine;
	void (async () => {
		try {
			const submission = await running.harness().submission(Number(key) as unknown as SubmissionId, running.context());
			const settled = submission === undefined ? undefined : await submission.wait(running.context());
			const unplaced = settled !== undefined && settled.status === "unanswered" && (settled as { entry?: unknown }).entry === undefined;
			const lost = settled === undefined || unplaced;
			const moved = await commitWakes(async (tx, doc) => {
				const kept = doc.steered?.[key];
				if (kept === undefined) return undefined;
				delete doc.steered![key];
				if (!lost) return undefined;
				if (unplaced && kept.at !== undefined) uncount(doc, kept.conversationId, kept.at);
				const handed = await relayIn(tx, doc, kept.conversationId, kept.items);
				return handed === undefined ? undefined : { from: kept.conversationId, handed };
			});
			if (moved !== undefined) handedOn(moved.from, moved.handed);
		} catch (error) {
			running.log("could not follow the answer given to sub-chat as it worked:", error instanceof Error ? error.message : error);
		} finally {
			steering.delete(key);
		}
	})();
}

/**
 * Withdraw every worker's answer an engine from before #1621 steered and left queued, before the harness can schedule
 * anything: main.ts awaits this right after `Harness.open`, before any feature starts, any submission is waited on,
 * and `resume()`. Such a steer was not bound to a run, so whichever run the worker had next would take it, or the
 * person's message start one with it, and no record says which run asked: a run the last engine left going is not
 * proven its asker either. So it goes to the parent instead, never to the worker.
 *
 * One commit for each kept steer proves all of it: the steer kept in `steered` carries only answers, for a sub-chat,
 * none with the run that asked (`relay.submissionId`, which every answer steered since #1621 has); its submission is
 * that sub-chat's, still queued with no entry (so no model has read it), with the request id `steer` gave it; and its
 * queue holds it as a steer bound to no run (`boundRun`), marked as a steered wake. Then the harness's own
 * `abortSubmission` withdraws it: it settles unanswered with no entry, and `followSteer`, once the engine is ready,
 * relays its answers to the parent once, as for any lost steer. A crash between the two leaves it settled, and the next
 * start relays it. Without that proof a steer is left as it was; a placed or bound one, an ordinary input or anything
 * else in the queue is never touched. Submission ids are never compared, so nothing is ordered by a guess.
 *
 * Nothing can schedule meanwhile, so the run cannot reach it first. A commit that fails throws, and with it the start:
 * an engine that went on would let the worker's run take an answer it was not proven to have asked. An ordinary start,
 * with nothing kept in `steered`, reads one document.
 */
export async function withdrawLegacyAnswers(running: Pick<Engine, "harness" | "context" | "log">): Promise<void> {
	const harness = running.harness();
	const context = running.context();
	const unproven = (kept: SteeredRecord | undefined): kept is SteeredRecord => kept !== undefined && kept.items.length > 0 &&
		kept.items.every((item) => item.kind === "answer" && item.relay !== undefined && item.relay.submissionId === undefined);
	const steered = (await harness.snapshot(Wakes, context))?.steered ?? {};
	for (const key of Object.keys(steered).filter((each) => unproven(steered[each]))) {
		const worker = await harness.commit(async (tx) => {
			const kept = (await tx.doc(Wakes)).steered?.[key];
			if (!unproven(kept)) return undefined;
			const id = kept.conversationId as unknown as ConversationId;
			if ((await tx.doc(Library)).conversations[String(kept.conversationId)]?.parent === undefined) return undefined;
			const record = await tx.submission(Number(key) as unknown as SubmissionId);
			if (record === undefined || record.type !== "input" || record.status !== "queued" || record.entry !== undefined || record.conversationId !== id) return undefined;
			if (record.requestId !== `steer:${kept.conversationId}:${kept.items[0]!.key}`) return undefined;
			const queued = (await tx.doc(InboxDoc, id)).items.find((item) => item.id === record.id);
			if (queued === undefined || queued.mode !== "steer" || queued.boundRun !== undefined) return undefined;
			const entry = queued.entry as { kind?: unknown; data?: { steered?: unknown } } | undefined;
			return entry?.kind === WAKE_ENTRY && entry.data?.steered === true ? id : undefined;
		}, context);
		if (worker === undefined) continue;
		const result = await harness.abortSubmission(Number(key) as unknown as SubmissionId, context, worker);
		running.log("sub-chat", Number(worker), "had a queued answer from before its run was bound, with no run proven to have asked it:", result === "aborted" ? "withdrawn" : result);
	}
}

/** Take back the one count in `woken` a steer made at `at`, if the hour or the person's message has not already. */
function uncount(doc: Doc, id: number, at: number): void {
	const list = doc.woken[String(id)] ?? [];
	const index = list.indexOf(at);
	if (index < 0) return;
	const rest = list.filter((_, each) => each !== index);
	if (rest.length === 0) delete doc.woken[String(id)];
	else doc.woken[String(id)] = rest;
}

/** A conversation put away is never woken: what it waited for, and what arrived for it, is let go. */
function letGo(id: number, why: "archived" | "deleted"): Promise<void> {
	return wakePath(id, (project) => letGoLegacy(id, why, (edit) => commitWakes(async (tx, doc) => {
		if (doc.arrived[String(id)]?.some((item) => item.placementHold !== undefined)) throw teamed;
		if (project !== undefined) await requireLegacyIn(tx, id);
		return edit(doc);
	})), async () => {
		// The library commit can cancel report watches even when there is no arrival to place.
		await reloadWakes();
		await deliverTeamed(id, giveTeamItems);
	});
}

async function letGoLegacy(id: number, why: "archived" | "deleted", change: <T>(edit: (doc: Doc) => T) => Promise<T>): Promise<void> {
	const dropped = await change((doc) => {
		const watches = Object.values(doc.watching).filter((each) => each.conversationId === id);
		for (const each of watches) {
			delete doc.watching[each.key];
			doc.seen[each.key] = Date.now();
		}
		const arrived = doc.arrived[String(id)] ?? [];
		delete doc.arrived[String(id)];
		delete doc.held[String(id)];
		return [...arrived.map((item) => ({ label: item.label, ended: item.ended })), ...watches.map((each) => ({ label: each.label, ended: null }))];
	});
	if (dropped.length === 0) return;
	engine?.log("conversation", id, "was", why, "so it will not be woken for", dropped.map((item) => item.label).join(", "));
	if (why === "archived") await note(id, { dropped: why, items: dropped });
}

/** The person stopped a conversation's agent, or turned waking off for one thing: `cancel` names what. */
async function cancel(id: number, key: string | undefined): Promise<void> {
	let targets: number[] = [];
	const dropped = await commitWakes((tx, doc) => {
		const watching = Object.values(doc.watching);
		const watches = watching.filter((each) => each.conversationId === id && (key === undefined || each.key === key));
		// No report read for unrelated flat cancellations. Batch peers come from the live watches, not the mirror.
		const departed = watches.filter((watch) => {
			if (watch.kind !== "subchat" || watch.batch === undefined) return false;
			const report = reportOf(watch.submissionId);
			return report?.team !== undefined || report?.pending !== undefined || watching.some((peer) => peer !== watch && peer.batch === watch.batch);
		});
		for (const each of watches) {
			delete doc.watching[each.key];
			doc.seen[each.key] = Date.now();
		}
		const arrived = doc.arrived[String(id)] ?? [];
		const taken = arrived.filter((item) => key === undefined || item.key === key);
		const rest = arrived.filter((item) => !taken.includes(item));
		if (rest.length === 0) delete doc.arrived[String(id)];
		else doc.arrived[String(id)] = rest;
		const labels = [...taken.map((item) => item.label), ...watches.map((each) => each.label)];
		if (departed.length === 0) return labels;
		return reportWatchesLeftIn(tx, doc, departed).then((to) => { targets = to; return labels; });
	});
	if (dropped.length > 0) await note(id, { cancelled: dropped });
	for (const target of targets) wakeUp(target);
}

/** What the transcript shows for a `WAKE_ENTRY`: "pi² woke the agent: sub-chat 12 “Fix login” answered". */
export function wakeMarker(data: unknown): string {
	const items = (data !== null && typeof data === "object" && Array.isArray((data as { items?: unknown }).items) ? (data as { items: unknown[] }).items : []).filter(
		(item): item is { label: string; ended: string } => item !== null && typeof item === "object" && typeof (item as { label?: unknown }).label === "string",
	);
	// An answer given to a worker as it worked (#507) did not wake it.
	const steered = (data as { steered?: unknown } | null)?.steered === true;
	if (items.length === 0) return steered ? "pi² told the agent as it worked" : "pi² woke the agent";
	return `${steered ? "pi² told the agent as it worked" : "pi² woke the agent"}: ${items.map((item) => `${item.label} ${typeof item.ended === "string" ? item.ended : "ended"}`).join("; ")}`;
}

/** What a background command's id is, for the line's Output button, when the wake was for one command alone. */
export function wakeMarkerDetails(data: unknown): { background: { id: string } } | undefined {
	const items = data !== null && typeof data === "object" ? (data as { items?: unknown }).items : undefined;
	if (!Array.isArray(items) || items.length !== 1) return undefined;
	const item = items[0] as { kind?: unknown; ref?: unknown };
	return item?.kind === "background" && typeof item.ref === "string" && /^bg-[1-9][0-9]{0,8}$/.test(item.ref) ? { background: { id: item.ref } } : undefined;
}

const clock = (at: number) => {
	const d = new Date(at);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** What the transcript shows for a `WAKE_NOTE`. */
export function wakeNoteMarker(data: unknown): string {
	const entry = (data !== null && typeof data === "object" ? data : {}) as Record<string, unknown>;
	const labels = (value: unknown) =>
		Array.isArray(value) ? value.map((item) => (typeof item === "string" ? item : typeof item?.label === "string" ? item.label : "")).filter((label) => label !== "") : [];
	switch (entry.held) {
		case "stopped":
			return "You stopped the agent, so pi² will not wake it until you send a message. What ends meanwhile is kept for it.";
		case "budget":
			return `pi² did not wake the agent: ${typeof entry.budget === "string" ? entry.budget.replace(/\.$/, "") : "today's budget is used up"}. It is woken once there is budget again.`;
		case "cap":
			return `pi² has woken the agent ${typeof entry.perHour === "number" ? entry.perHour : WAKES_PER_HOUR} times in the last hour, the most it does. What ends now is kept for it, and given to it ${typeof entry.until === "number" ? `at ${clock(entry.until)}` : "within the hour"}, or after your next message.`;
	}
	if (typeof entry.findLimit === "string") return entry.findLimit;
	if (entry.teamAdjacency === true) return "A team item was not given because the leads are no longer directly above and under each other.";
	if (entry.dropped !== undefined) {
		const named = labels(entry.items);
		return `The conversation was ${entry.dropped === "deleted" ? "deleted" : "archived"}, so pi² will not wake the agent${named.length === 0 ? "" : ` for ${named.join(", ")}`}.`;
	}
	if (entry.cancelled !== undefined) {
		const named = labels(entry.cancelled);
		return `You turned off waking the agent${named.length === 0 ? "" : ` for ${named.join(", ")}`}.`;
	}
	return "pi² changed when it wakes the agent";
}

export const wakes: Feature = (given, running) => {
	host = given;
	engine = running;
	ready = false;
	for (const timer of timers.values()) clearTimeout(timer);
	timers.clear();
	const retryHeld = () => {
		if (!ready || engine !== running) return;
		for (const [id, items] of Object.entries(mirror.arrived)) if (items.some((item) => item.placementHold !== undefined)) queueMicrotask(() => void deliver(Number(id)));
	};
	return {
		start: async () => {
			await running.harness().commit(async (tx) => void (await tx.doc(Wakes)), running.context());
			mirror = copy((await running.harness().snapshot(Wakes, running.context())) ?? empty());
			// A Resume or a project limit edit can release a hold without any run changing. Poll too, e.g. for clock expiry.
			let sawTeams = false;
			running.harness().observeCommits({
				advance: ({ changes }) => {
					for (const change of changes) if (change.type === "document" && change.record.kind === "pi2.teams") {
						sawTeams = true;
						teamEntries = entryKeys(change.kind === "change" ? change.value : undefined);
					}
					if (changes.some((change) => (change.type === "document" || change.type === "document.copy") &&
						["pi2.teams", "pi2.projects", "pi2.agents"].includes(change.record.kind))) retryHeld();
				},
				end() {},
			});
			const entries = await running.harness().snapshot(Teams, running.context()).then(entryKeys, () => undefined);
			if (!sawTeams) teamEntries = entries;
			// Once the engine has its usage and is about to listen: sub-chats followed again, and anything that arrived
			// while it was down (or as it stopped) handed over.
			void given.ready.then(() => {
				ready = true;
				for (const each of Object.values(mirror.watching)) if (each.kind === "subchat") follow(each);
				for (const key of Object.keys(mirror.steered ?? {})) followSteer(key);
				for (const id of Object.keys(mirror.arrived)) void deliver(Number(id));
			});
		},
		greeting: () => [event()],
		runsChanged: (working) => {
			for (const id of Object.keys(mirror.arrived)) if (!working.has(Number(id))) void deliver(Number(id));
		},
		usageChanged: () => {
			retryHeld();
			for (const [id, held] of Object.entries(mirror.held)) if (held.why === "budget") void deliver(Number(id));
		},
		messageSent: (id) => {
			// The person is there: the hold for their Stop, and the hourly count, start again. What arrived goes once the
			// answer to their message ends.
			if (mirror.held[String(id)] === undefined && (mirror.woken[String(id)] ?? []).length === 0) return;
			void change((doc) => {
				delete doc.held[String(id)];
				delete doc.woken[String(id)];
			});
		},
		stopped: (id) => {
			const waits = Object.values(mirror.watching).some((each) => each.conversationId === id) || (mirror.arrived[String(id)] ?? []).length > 0;
			// A worker stopped has ended its run: what waits for it goes to its parent instead (#507).
			if (waits && running.library().conversations[String(id)]?.parent !== undefined) void relay(id);
			else if (waits) void hold(id, "stopped", {});
		},
		putAwayChanged: () => {
			const ids = new Set([...Object.values(mirror.watching).map((each) => each.conversationId), ...Object.keys(mirror.arrived).map(Number)]);
			for (const id of ids) {
				const gone = putAway(id);
				if (gone === undefined) continue;
				// A worker put away has ended its run: what waits for it goes to its parent, which may be put away too (#507).
				if (running.library().conversations[String(id)]?.parent !== undefined) {
					void deliver(id);
					continue;
				}
				// Its sub-chats that work without being waited for stop with it, as its background commands do.
				const children = Object.values(mirror.watching).filter((each) => each.conversationId === id && each.kind === "subchat");
				void letGo(id, gone).then(async () => {
					for (const each of children) {
						const conv = await running.harness().conversation(Number(each.ref) as unknown as ConversationId, running.context());
						await conv?.abort(running.context()).catch(() => {});
					}
				});
			}
		},
		handlers: {
			/** The person turns waking off: for one thing (`key`), or everything the conversation waits on. */
			"wakes.cancel": async (params) => {
				if (typeof params.conversationId !== "number") throw new Error("Missing conversationId");
				await cancel(params.conversationId, typeof params.key === "string" ? params.key : undefined);
				return {};
			},
			/** The person lets the agent be woken again after their Stop, without sending a message. */
			"wakes.resume": async (params) => {
				if (typeof params.conversationId !== "number") throw new Error("Missing conversationId");
				const id = params.conversationId;
				if (mirror.held[String(id)]?.why === "stopped") await change((doc) => void delete doc.held[String(id)]);
				void deliver(id);
				return {};
			},
		},
	};
};
