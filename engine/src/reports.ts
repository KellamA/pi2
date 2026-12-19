// Reports, and when one wakes an orchestrator or a lead (docs/projects.md 3.10, 5.6, 8.2 and 15.5).
//
// A report is how one run of a sub-chat of a project's orchestrator or a lead ended: its answer, or that it failed or
// was stopped. `settle` alone decides what becomes of it: when the run ends, when a wait or `reports` `read` asks for
// it, and when a wake carrying it is submitted. So the report is given to its owner once, whichever comes first.
//
// When a run ends and no wait asks for it, its watch's `wake` decides (wakes.ts keeps the watch), or else the project's
// `wakeOnReports`, the person's switch (8.2): `each` wakes as today, `never` wakes nobody, `all` wakes once when its
// batch's last run has ended, `failure` only at the batch's first run that failed or was stopped. A report that woke
// nobody stays undelivered, for `reports` `read`. A choice or cancellation that changes a batch settles the prepared
// survivors in that commit. The top team also gets a line of news for the catch-up (#466).
//
// Outside a project, and in an archived or deleted project, nothing here changes anything: a run
// there has no report, or its report wakes as wakes.md says.
//
// Where the other files plug in:
// - `reports` `wake` is a change with a line and Undo (5.6, 5.9) in #465's record of changes (changes.ts), which
//   applies its Undo through `setWakeChoicesIn`.
// - `work` `assign` (#467) starts runs with a report too, through `reportRun` with `work`.

import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { type CommitChange, defineDoc, defineTool, type SettledSubmissionRecord, type SubmissionId, type ToolExecutionApi, type ToolExecutionResult, type Tx } from "@earendil-works/pi-durable";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import { type Host, subChatResult } from "./extensions.ts";
import { reportPastLimit, type WakeLimit, wakeLimitsPast } from "./projectlimits.ts";
import type { Engine, Feature } from "./features.ts";
import { waitForChat } from "./heed.ts";
import { ownsSubChat } from "./orchestrator.ts";
import { durableProjectAgentIds, projectAgentsTeam } from "./projectagents.ts";
import { allProjects, inProject, PERMISSION_CHANGED, type Project, PROJECT_ARCHIVED, Projects } from "./projects.ts";
import { Agents, Library, type Meta, runsAs } from "./state.ts";
import { pathOf, retainedTeamConversation, storedProjectTeamsIn, storedTeamIn, teamOf, teamOfConversation, teamRecord, teamsOn, unavailableTeamPlacement } from "./teams.ts";
import { type Arrived, commitWakes, heard, mayHaveTeamWakeScope, reloadWakes, reportArrival, resultText, wakeUp, type Watch, watchedRuns, Wakes, type WakesDoc } from "./wakes.ts";
import { type ChangeBy, inverseOf, type Op, record } from "./changes.ts";

// ---- The document (3.10)

export type ReportWake = "each" | "all" | "failure" | "never";
export const REPORT_WAKES: readonly ReportWake[] = ["each", "all", "failure", "never"];

/** How one run of a sub-chat of an orchestrator's or lead's conversation ended. Kept seven days after delivery. */
export type Report = {
	/** The run: the sub-chat's submission that `delegate` (or `work assign`) made. Unique. */
	submissionId: number;
	conversationId: number;
	agentId: string;
	title: string;
	/** The owning team under the top, if any. Kept even after removal, so its report never falls into the top's list or event. */
	team?: string;
	/** The batch it was put in with `reports` (`wake`), if any. */
	batch: string | null;
	/** The work item the sub-chat was handed with `work assign`, if any. */
	work: number | null;
	/** Null while the run goes on. */
	ended: { at: number; outcome: "answered" | "failed" | "stopped" } | null;
	/** Internal prepared text, still watched until the batch can enter the wake queue. */
	pending?: Arrived;
	/**
	 * Null until it is delivered: given to the orchestrator once, by exactly one of these, in the commit that gives it.
	 * `wake`: a wake carried it. `wait`: `delegate` waiting for it, or `sub_chats` with `wait`, returned it. `read`:
	 * `reports` with `read` returned it.
	 */
	delivered: { by: "wake" | "wait" | "read"; at: number; conversationId: number } | null;
};

export type ReportsDoc = { projects: Record<string, Report[]> };

const empty = (): ReportsDoc => ({ projects: {} });

/** The reports, by project. Made by the first report, never at start: with no project, nothing new is written. */
export const Reports = defineDoc<ReportsDoc>({
	kind: "pi2.reports",
	version: 1,
	scope: "session",
	initial: empty,
	checkpointWhen: () => true,
});

/** What a `reports` read gave, kept with its call, so that the call run again after a crash gives the same (5.1). */
const Given = defineDoc<{ text: string | null; team?: string }>({
	kind: "pi2.reportsGiven",
	version: 1,
	scope: "task",
	initial: () => ({ text: null }),
	checkpointWhen: () => true,
});

/** How long a delivered report is kept, and sent in the `reports` event. */
const KEEP_MS = 7 * 86_400_000;

let engine: Engine | undefined;
let host: Host | undefined;
/** The document as last stored. */
let mirror: ReportsDoc = empty();
/** Set once the engine is ready to follow runs. */
let ready = false;
/** Runs a `delegate` call is waiting for now: the wait takes their reports (3.10, step 2). In memory: the call, run again, waits again. */
const waited = new Set<number>();
/** Runs whose end this engine is waiting for. */
const following = new Set<number>();

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

// ---- Which runs have a report

/**
 * The project whose orchestrator's conversation `conversation` is, now or earlier, with the project neither archived
 * nor deleted.
 */
export function orchestratorOf(conversation: number): Project | undefined {
	const project = inProject(conversation);
	return project !== undefined && (project.conversation === conversation || project.earlier.includes(conversation)) ? project : undefined;
}

const LEAD_ONLY = "reports is for a lead, in its current conversation.";
const ORCHESTRATOR_ONLY = "reports is for the project's orchestrator, in its current conversation.";

type ReportSite = { project: Project; conversation: number; team?: string; earlier: readonly number[]; scoped: boolean; agentId: string };

/** Offering and writing use the same current-standing check as project_agents, never the lead's pin. */
async function reportSite(project: Project, conversation: number, tx?: Tx, offeredAs?: string): Promise<ReportSite | undefined> {
	const top = project.conversation === conversation;
	const scoped = await teamsOn(project.id, tx);
	if (!scoped && !top) return undefined;
	const meta = (tx === undefined ? host?.conversations() : (await tx.doc(Library)).conversations)?.[String(conversation)];
	const agents = tx === undefined ? engine?.agents() : (await tx.doc(Agents)).agents;
	const agentId = offeredAs ?? (agents === undefined ? undefined : runsAs(meta, agents)) ?? "";
	if (scoped && (agents?.[agentId] === undefined || agents[agentId]?.removedAt !== undefined)) return undefined;
	let team: string | undefined;
	try {
		team = await projectAgentsTeam(project, conversation, meta, agentId, tx);
	} catch (error) {
		// projectAgentsTeam uses these two errors for an ordinary refusal, not for unreadable standing.
		if (error instanceof Error && (error.message === PERMISSION_CHANGED || error.message === "Teams are off. Turn on the teams preview to write to this conversation.")) return undefined;
		throw error;
	}
	if (!top && team === undefined) return undefined;
	const row = team === undefined || team === project.id ? undefined : tx === undefined ? await teamRecord(team) : await storedTeamIn(tx, team);
	if (!top && row?.conversation !== conversation) return undefined;
	return { project, conversation, team: row?.id, earlier: row?.earlier ?? project.earlier, scoped, agentId };
}

async function currentSite(tx: Tx, projectId: string, conversation: number): Promise<ReportSite | undefined> {
	const project = (await tx.doc(Projects)).projects[projectId];
	return project === undefined || project.archivedAt !== undefined || project.deletedAt !== undefined ? undefined : reportSite(project, conversation, tx);
}

type ReportOwner = Pick<ReportSite, "project" | "conversation" | "team" | "earlier" | "scoped">;

function ownsReport(site: ReportOwner, report: Report, conversations: Record<string, Meta> = host?.conversations() ?? {}): boolean {
	if (site.team !== report.team) return false;
	if (!site.scoped) return true;
	const worker = conversations[String(report.conversationId)];
	const parent = worker?.parent;
	return parent !== undefined && (site.team !== undefined || worker.projectId === site.project.id) &&
		(parent === site.conversation || site.earlier.includes(parent));
}

/** Failure to prove ownership is not itself proof of departure. Only a deleted, pruned top parent qualifies here. */
function lostTopParent(site: ReportSite, report: Report, library: Record<string, Meta>): boolean {
	const worker = library[report.conversationId];
	const parent = worker?.parent;
	if (worker?.projectId !== site.project.id || parent === undefined || parent === site.conversation || site.earlier.includes(parent)) return false;
	const old = library[parent];
	return old?.deleted === true && old.projectId === site.project.id && old.parent === undefined;
}

/** An earlier parent still in the team's lineage routes to its current lead; a retained owner alone cannot receive. */
async function leadRecipient(projectId: string, report: Report, tx: Tx): Promise<ReportSite | undefined> {
	const team = await storedTeamIn(tx, report.team!);
	if (team?.projectId !== projectId || team.conversation === null) return undefined;
	const library = (await tx.doc(Library)).conversations;
	const parent = library[String(report.conversationId)]?.parent;
	if (parent === undefined || (await teamOfConversation(parent, tx))?.team !== team.id) return undefined;
	const site = await currentSite(tx, projectId, team.conversation);
	return site !== undefined && ownsReport(site, report, library) ? site : undefined;
}

function sameSite(before: ReportSite, now: ReportSite | undefined): now is ReportSite {
	return now !== undefined && before.team === now.team && before.scoped === now.scoped && before.agentId === now.agentId;
}

function locate(doc: ReportsDoc, submissionId: number): { projectId: string; report: Report } | undefined {
	for (const [projectId, list] of Object.entries(doc.projects)) {
		const report = list.find((each) => each.submissionId === submissionId);
		if (report !== undefined) return { projectId, report };
	}
	return undefined;
}

/** The report of the latest run of sub-chat `conversationId`, as last stored, if it has one: for `sub_chats`' list. */
export function latestReport(conversationId: number): Report | undefined {
	let latest: Report | undefined;
	for (const list of Object.values(mirror.projects)) for (const report of list) if (report.conversationId === conversationId && (latest === undefined || report.submissionId > latest.submissionId)) latest = report;
	return latest;
}

/** The report of run `submissionId`, as last stored, if it has one. */
export function reportOf(submissionId: number | undefined): Report | undefined {
	return submissionId === undefined ? undefined : locate(mirror, submissionId)?.report;
}

/**
 * When a watched run's report wakes the orchestrator, as it stands now: its watch's `wake`, or the project's switch
 * (on: `each`; off: `never`). Undefined for a run with no report, which wakes as wakes.md says; `each` for one whose
 * project is archived or deleted now, which does too.
 */
export function wakeFor(watch: Pick<Watch, "conversationId" | "submissionId" | "wake">): ReportWake | undefined {
	if (reportOf(watch.submissionId) === undefined) return undefined;
	const project = inProject(watch.conversationId);
	if (project === undefined) return "each";
	return watch.wake ?? (project.settings.wakeOnReports ? "each" : "never");
}

// ---- The one function that decides

export type Ask =
	/** The run ended (with `outcome`), or something about it changed after it ended (a watch made for it late). */
	| { by: "end"; outcome?: NonNullable<Report["ended"]>["outcome"]; item?: Arrived }
	/** A wait asks for it: `again` for `delegate` waiting for its own run, which gives it again when run again after a crash. */
	| { by: "wait"; conversationId: number; again?: boolean }
	| { by: "read"; conversationId: number }
	/** A wake being submitted carries it. */
	| { by: "wake"; conversationId: number };

export type Settled = {
	/** For a wait, a read or a wake: whether the report is given now. */
	give: boolean;
	/** A delegate waiting for its run can distinguish loss of standing from an already delivered report. */
	refused?: true;
	/** At a run's end: the conversation to wake, and the reports the wake carries, oldest first. */
	to?: number;
	wake: number[];
};

const clock = (at: number) => {
	const d = new Date(at);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const outcomeWords = (outcome: NonNullable<Report["ended"]>["outcome"]) => (outcome === "answered" ? "answered" : outcome === "failed" ? "failed" : "was stopped");
const agentName = (report: Report) => host?.agent(report.agentId)?.name ?? "an agent that was deleted";
const reportOrder = (a: Report, b: Report) => a.ended!.at - b.ended!.at || a.submissionId - b.submissionId;
const watchOf = (wakes: WakesDoc, report: Report) => Object.values(wakes.watching).find((each) => each.kind === "subchat" && each.submissionId === report.submissionId);
const finishWatch = (wakes: WakesDoc, watch: Watch, now: number) => {
	delete wakes.watching[watch.key];
	wakes.seen[watch.key] = now;
};

function endedIn(report: Report, outcome: NonNullable<Report["ended"]>["outcome"], list: Report[], now: number) {
	if (report.ended !== null) return report.ended;
	// Failure's cut-off uses the recorded end order, not the order in which text finishes loading.
	let at = now;
	if (report.batch !== null) for (const other of list) {
		if (other.team === report.team && other.batch === report.batch && other.ended !== null) at = Math.max(at, other.ended.at + 1);
	}
	return report.ended = { at, outcome };
}

async function settleLeadEnd(tx: Tx, site: ReportSite | undefined, report: Report, list: Report[], wakes: WakesDoc, now: number,
	departure?: { batch: string; wake: "all" | "failure" }): Promise<Settled> {
	const none = { give: false, wake: [] };
	if (site === undefined) return none;
	const watch = watchOf(wakes, report);
	const batchId = departure?.batch ?? report.batch;
	// A taken or withdrawn member need no longer have a watch. Its surviving siblings still carry the choice.
	const batch = batchId === null ? [report] : list.filter((each) => each.team === site.team && each.batch === batchId);
	const choice = departure?.wake ?? watch?.wake ?? (batchId === null ? undefined : batch.map((row) => watchOf(wakes, row)?.wake).find((mode) => mode !== undefined));
	if (watch === undefined && choice === undefined) return none;
	const mode = choice ?? (site.project.settings.wakeOnReports ? "each" : "never");
	const forget = (row: Report, watch: Watch) => {
		delete row.pending;
		finishWatch(wakes, watch, now);
	};
	const unfinished = (row: Report) => row.pending === undefined && row.delivered === null && watchOf(wakes, row) !== undefined;
	let ready = [report];
	if (mode === "all") {
		if (batch.some((each) => each.ended === null && each.delivered === null && watchOf(wakes, each) !== undefined)) return none;
		ready = batch.filter((each) => each.ended !== null).sort(reportOrder);
		if (departure === undefined && watch !== undefined && ready.length > 0 && unfinished(ready.at(-1)!)) return none;
	} else if (mode === "failure") {
		ready = batch.filter((each) => each.ended !== null).sort(reportOrder);
		const failure = ready.find((each) => each.ended!.outcome !== "answered");
		if (failure === undefined) {
			if (!batch.some((each) => each.ended === null && each.delivered === null && watchOf(wakes, each) !== undefined)) for (const each of ready) {
				const ownWatch = watchOf(wakes, each);
				if (ownWatch !== undefined) forget(each, ownWatch);
			}
			return none;
		}
		if (departure === undefined && watch !== undefined && report.ended !== null && reportOrder(report, failure) > 0) forget(report, watch);
		if (unfinished(failure)) return none;
		ready = ready.filter((each) => reportOrder(each, failure) <= 0);
	} else {
		if (watch === undefined || report.delivered !== null || waited.has(report.submissionId)) return none;
		if (mode === "never") { forget(report, watch); return none; }
		// A direct end decision without text can describe the wake, but must not consume its watch.
		if (report.pending === undefined) return { give: false, to: site.conversation, wake: [report.submissionId] };
	}
	const queued = new Set(Object.values(wakes.arrived).flatMap((items) => items.map((item) => item.report)));
	const items: Arrived[] = [];
	for (const each of ready) {
		const ownWatch = watchOf(wakes, each);
		if (ownWatch === undefined || each.pending === undefined || each.delivered !== null || waited.has(each.submissionId)) continue;
		if (each !== report && (await leadRecipient(site.project.id, each, tx))?.conversation !== site.conversation) continue;
		if (!queued.has(each.submissionId)) items.push(copy(each.pending));
		forget(each, ownWatch);
	}
	if (items.length === 0) return none;
	const to = site.conversation;
	wakes.arrived[to] = [...(wakes.arrived[to] ?? []), ...items].sort((a, b) => a.at - b.at);
	return { give: false, to, wake: items.map((item) => item.report!) };
}

/** The line of news for a report not delivered when its run ended (6.4). */
const newsLine = (report: Report) => `Sub-chat ${report.conversationId} “${report.title}” (${agentName(report)}) ${outcomeWords(report.ended!.outcome)} at ${clock(report.ended!.at)}; not read yet.`;
const isNewsOf = (report: Report) => (news: { kind: string; ref: string; at: number }) => news.kind === "report" && news.ref === String(report.conversationId) && news.at === report.ended?.at;

/**
 * Decide what becomes of the report of run `submissionId`, inside the commit `tx` that does it (3.10). Nothing else sets
 * `delivered`. In order: one already delivered is given to no one again; a wait that asks for it takes it; a read takes
 * it; at its run's end, with no wait asking, its watch's choice (or the project's switch) decides whom it wakes, and what
 * wakes nobody stays undelivered, with a line of news. A run with no report is given as today.
 */
export async function settle(tx: Tx, submissionId: number, ask: Ask): Promise<Settled> {
	const doc = await tx.doc(Reports);
	const found = locate(doc as ReportsDoc, submissionId);
	if (found === undefined) return { give: true, wake: [] };
	const { projectId, report } = found;
	const lead = report.team === undefined ? undefined : await leadRecipient(projectId, report, tx);
	let scopedTop = false;
	if (ask.by !== "end") {
		if (report.team !== undefined && lead?.conversation !== ask.conversationId) return { give: false, wake: [], refused: true };
		scopedTop = report.team === undefined && await teamsOn(projectId, tx);
		if (scopedTop) {
			const site = await currentSite(tx, projectId, ask.conversationId);
			if (site === undefined || !ownsReport(site, report, (await tx.doc(Library)).conversations)) return { give: false, wake: [], refused: true };
		}
	}
	const wakes = await tx.doc(Wakes);
	const now = Date.now();

	const deliver = async (by: "wake" | "wait" | "read", conversationId: number): Promise<Settled> => {
		report.delivered = { by, at: now, conversationId };
		const kept = report.team !== undefined || report.pending !== undefined;
		const watch = kept ? watchOf(wakes, report) : undefined;
		if (kept) delete report.pending;
		if (watch !== undefined) finishWatch(wakes, watch, now);
		// It is not waiting in a wake any more, and is no longer news.
		for (const [key, list] of Object.entries(wakes.arrived)) {
			const rest = list.filter((item) => item.report !== submissionId);
			if (rest.length === list.length) continue;
			if (rest.length === 0) delete wakes.arrived[key];
			else wakes.arrived[key] = rest;
		}
		if (report.team === undefined) {
			const projects = await tx.doc(Projects);
			const news = projects.news[projectId];
			if (news !== undefined && news.some(isNewsOf(report))) projects.news[projectId] = news.filter((each) => !isNewsOf(report)(each));
		}
		const batch = report.batch;
		if (report.team !== undefined && by !== "wake" && watch !== undefined && batch !== null && (watch.wake === "all" || watch.wake === "failure")) {
			return { ...await settleLeadEnd(tx, lead, report, doc.projects[projectId] as Report[], wakes, now, { batch, wake: watch.wake }), give: true };
		}
		return { give: true, wake: [] };
	};

	if (ask.by === "wait") {
		if (report.delivered !== null) return { give: ask.again === true && report.delivered.by === "wait" && (lead === undefined || report.delivered.conversationId === ask.conversationId), wake: [] };
		return await deliver("wait", ask.conversationId);
	}
	if (ask.by === "read") {
		if (report.delivered !== null || report.ended === null || waited.has(submissionId)) return { give: false, wake: [] };
		return await deliver("read", ask.conversationId);
	}
	if (ask.by === "wake") {
		// For Teams, placement has checked the next model. Only flat projects retain the stored-model veto.
		if (report.delivered !== null || (scopedTop || report.team !== undefined ? waited.has(submissionId) : await reportPastLimit(tx, projectId, ask.conversationId))) return { give: false, wake: [] };
		return await deliver("wake", ask.conversationId);
	}

	// The run ended.
	if (report.team !== undefined) {
		const list = doc.projects[projectId] as Report[];
		if (report.ended === null && ask.outcome === undefined) return { give: false, wake: [] };
		if (ask.outcome !== undefined) endedIn(report, ask.outcome, list, now);
		return settleLeadEnd(tx, lead, report, list, wakes, now);
	}
	const watch = watchOf(wakes, report);
	const end = report.ended ?? (ask.outcome === undefined ? undefined
		: endedIn(report, ask.outcome, watch?.wake === "failure" ? doc.projects[projectId]! : [], now));
	if (end === undefined) return { give: false, wake: [] };
	if (report.delivered !== null || waited.has(submissionId)) {
		if (report.delivered !== null && watch !== undefined) finishWatch(wakes, watch, now);
		return { give: false, wake: [] };
	}
	let to = watch?.conversationId;
	let site: ReportSite | undefined;
	let library: Record<string, Meta> | undefined;
	let veto = false;
	if (watch !== undefined) {
		if (mayHaveTeamWakeScope(projectId) && await teamsOn(projectId, tx)) {
			const current = (await tx.doc(Projects)).projects[projectId]?.conversation;
			site = current == null ? undefined : await currentSite(tx, projectId, current);
			to = site?.conversation;
			if (site !== undefined) library = (await tx.doc(Library)).conversations;
		} else veto = await reportPastLimit(tx, projectId, watch.conversationId);
	}
	// Top-team catch-up remains unchanged. A lead's unread report is not news for the orchestrator.
	const projects = await tx.doc(Projects);
	if (projects.projects[projectId] !== undefined && !(projects.news[projectId] ?? []).some(isNewsOf(report))) {
		projects.news[projectId] = [...(projects.news[projectId] ?? []), { id: `w${projects.nextNews}`, at: end.at, kind: "report", text: newsLine(report), ref: String(report.conversationId) }];
		projects.nextNews += 1;
	}
	const none = { give: false, wake: [] };
	if (watch === undefined) return none;
	const forget = (row: Report, ownWatch: Watch) => {
		delete row.pending;
		finishWatch(wakes, ownWatch, now);
	};
	const batchId = report.batch;
	const owned = site === undefined || ownsReport(site, report, library);
	const project = site?.project ?? inProject(watch.conversationId);
	const mode: ReportWake = project === undefined ? "each" : (watch.wake ?? (project.settings.wakeOnReports ? "each" : "never"));
	if (to === undefined || !owned) {
		forget(report, watch);
		if (to === undefined || site?.scoped !== true || site.team !== undefined || library === undefined || batchId === null ||
			(mode !== "all" && mode !== "failure") || !lostTopParent(site, report, library)) return none;
		// Keep the report unread, but take this departure out of the old batch before it can set a failure cutoff.
		// A report already consumed legitimately kept its membership in the early return above.
		report.batch = null;
	}
	if (mode === "never") { forget(report, watch); return none; }
	let ready = [report];
	if (mode === "all" || mode === "failure") {
		const batch = batchId === null ? [report] : doc.projects[projectId]!.filter((row) => row.team === undefined && row.batch === batchId);
		if (owned && ask.item !== undefined) report.pending ??= { ...ask.item, at: end.at };
		ready = batch.filter((row) => row.ended !== null).sort(reportOrder);
		if (mode === "all" && ready.length !== batch.length) return none;
		if (mode === "failure") {
			const failure = ready.find((row) => row.ended!.outcome !== "answered");
			if (failure === undefined && ready.length !== batch.length) return none;
			if (owned && failure !== undefined && reportOrder(report, failure) > 0) { forget(report, watch); return none; }
			if (failure === undefined) veto = true;
			else ready = ready.filter((row) => reportOrder(row, failure) <= 0);
		}
	}
	const queued = new Set(Object.values(wakes.arrived).flatMap((items) => items.map((item) => item.report)));
	const items: Arrived[] = [];
	for (const row of ready) {
		const ownWatch = watchOf(wakes, row);
		if (ownWatch === undefined || waited.has(row.submissionId)) continue;
		if (veto || row.delivered !== null || queued.has(row.submissionId) || (site !== undefined && !ownsReport(site, row, library))) {
			forget(row, ownWatch);
			continue;
		}
		const item = row === report ? row.pending ?? ask.item : row.pending;
		if (item === undefined) continue; // Its own end (or startup retry) will settle it with text.
		items.push({ ...copy(item), at: row.ended!.at });
		forget(row, ownWatch);
	}
	if (items.length === 0) {
		// As for a lead, a decision made without a supplied arrival may describe a single wake, but cannot consume it.
		return mode === "each" && !veto && !queued.has(submissionId) ? { give: false, to, wake: [submissionId] } : none;
	}
	wakes.arrived[to] = [...(wakes.arrived[to] ?? []), ...items];
	return { give: false, to, wake: items.map((item) => item.report!) };
}

/** Unlike placement, cancellation can be definite while the destination is paused or already archived. */
async function reportDestinationIn(tx: Tx, projectId: string, id: number, meta: Meta): Promise<ReportOwner | undefined> {
	const project = (await tx.doc(Projects)).projects[projectId];
	if (project === undefined || project.archivedAt !== undefined || project.deletedAt !== undefined) return;
	const { entry } = await storedProjectTeamsIn(tx, projectId);
	if (entry === undefined || !await teamsOn(projectId, tx)) return;
	if (Object.values(entry.teams).some((row) => row.projectId !== projectId || (row.above !== projectId && !Object.hasOwn(entry.teams, row.above)))) return;
	const standing = await teamOfConversation(id, tx);
	if (!standing?.current) return;
	const team = standing.team === projectId ? undefined : entry.teams[standing.team];
	if (standing.team === projectId ? project.conversation !== id : team?.conversation !== id) return;
	const [root, ...under] = await pathOf(standing.team, tx);
	if (root !== projectId || under.some((key) => entry.teams[key]?.projectId !== projectId || entry.teams[key]?.removedAt !== undefined)) return;
	const lead = team?.lead ?? project.orchestratorId;
	const { agents } = await tx.doc(Agents);
	if (agents[lead]?.projectId !== projectId || agents[lead]?.removedAt !== undefined || runsAs(meta, agents) !== lead || await teamOf(id, tx) !== standing.team) return;
	for (const agent of durableProjectAgentIds(meta)) if (await unavailableTeamPlacement(projectId, agent, tx)) return;
	const earlier = team === undefined ? project.earlier : team.earlier;
	if (!Array.isArray(earlier) || !earlier.every(Number.isSafeInteger)) return;
	return { project, conversation: id, team: team?.id, earlier, scoped: true };
}

/** Archive/delete of the current teamed destination cancels waking, not the underlying reports. */
export function cancelDestinationReportsIn(tx: Tx, id: number, meta: Meta): Promise<void> | undefined {
	const projectId = meta.projectId;
	if (meta.parent !== undefined || projectId === undefined || !mayHaveTeamWakeScope(projectId)) return;
	return cancelIn(tx, projectId, id, meta);
}

async function cancelIn(tx: Tx, projectId: string, id: number, meta: Meta): Promise<void> {
	// An unreadable standing is not a reason to cancel. An archive itself need not read the teams.
	const site = await reportDestinationIn(tx, projectId, id, meta).catch(() => undefined);
	if (site === undefined) return;
	const { conversations } = await tx.doc(Library);
	const list = (await tx.doc(Reports)).projects[projectId] ?? [];
	const owned = new Set<number>();
	for (const report of list) {
		if (!ownsReport(site, report, conversations)) continue;
		owned.add(report.submissionId);
		if (report.pending !== undefined) delete report.pending;
	}
	if (owned.size === 0) return;
	const wakes = await tx.doc(Wakes);
	const now = Date.now();
	for (const watch of Object.values(wakes.watching)) {
		if (watch.kind === "subchat" && watch.submissionId !== undefined && owned.has(watch.submissionId)) finishWatch(wakes, watch, now);
	}
	for (const origin of [id, ...site.earlier]) {
		const items = wakes.arrived[origin];
		if (items === undefined) continue;
		const rest = items.filter((item) => item.report === undefined || !owned.has(item.report));
		if (rest.length === items.length) continue;
		if (rest.length === 0) delete wakes.arrived[origin];
		else wakes.arrived[origin] = rest;
	}
}

// ---- Starting, following and ending runs

/** Read the document again, as stored, and tell the apps if what they are sent changed. */
let reads = 0;
let sent = "";
async function reload(): Promise<void> {
	if (engine === undefined) return;
	const read = ++reads;
	const stored = await engine.harness().snapshot(Reports, engine.context());
	if (read !== reads) return;
	mirror = stored === undefined ? empty() : copy(stored as ReportsDoc);
	announce();
}

/** The `reports` event (4.3): undelivered reports, and those of the last seven days. */
function event() {
	const since = Date.now() - KEEP_MS;
	const projects: Record<string, Report[]> = {};
	for (const [projectId, list] of Object.entries(mirror.projects)) {
		const kept = list.filter((each) => each.team === undefined && (each.delivered === null || each.delivered.at > since));
		// Prepared text is settlement state, never part of a report event (even for the top).
		if (kept.length > 0) projects[projectId] = copy(kept.map(({ pending: _, ...row }) => row));
	}
	return { event: "reports" as const, projects };
}
function announce(): void {
	const next = event();
	const line = JSON.stringify(next);
	if (line === sent) return;
	sent = line;
	engine?.broadcast(next);
}

export type Run = { submissionId: number; conversationId: number; agentId: string; title: string; work?: number };

/** Assignment can store the report with its first input, so even a crash before the reply cannot lose it. */
export async function stageReportRun(tx: Tx, projectId: string, run: Run, team?: string): Promise<void> {
	const doc = await tx.doc(Reports);
	if (locate(doc as ReportsDoc, run.submissionId) !== undefined) return;
	const since = Date.now() - KEEP_MS;
	const list = (doc.projects[projectId] ?? []).filter((each) => each.delivered === null || each.delivered.at > since);
	list.push({ submissionId: run.submissionId, conversationId: run.conversationId, agentId: run.agentId, title: run.title, ...(team === undefined ? {} : { team }), batch: null, work: run.work ?? null, ended: null, delivered: null });
	doc.projects[projectId] = list;
}

/**
 * Keep and follow the report for `run` if `parent` is a project's orchestrator's or lead's conversation. Once only for
 * a run, so a call run again after a crash may call it again. Before its
 * watch is made (wakes.ts), so that the watch is known to be the report's.
 */
export async function reportRun(parent: number, run: Run): Promise<void> {
	const project = inProject(parent);
	if (project === undefined || engine === undefined) return;
	if (reportOf(run.submissionId) === undefined) {
		const staged = await engine.harness().commit(async (tx) => {
			const current = (await tx.doc(Projects)).projects[project.id];
			if (current === undefined || current.archivedAt !== undefined || current.deletedAt !== undefined) return false;
			if (current.conversation === parent || current.earlier.includes(parent)) {
				await stageReportRun(tx, current.id, run);
				return true;
			}
			// The run already started. Retained lineage can keep a report, but cannot give it to anyone.
			const { preview, entry } = await storedProjectTeamsIn(tx, current.id);
			if (!preview || entry === undefined) return false;
			const team = (await teamOfConversation(parent, tx))?.team ?? Object.values(entry.teams).find((row) => row?.conversation === parent || row?.earlier?.includes(parent))?.id;
			if (team === undefined || team === current.id) return false;
			await stageReportRun(tx, current.id, run, team);
			return true;
		}, engine.context());
		if (staged) await reload();
	}
	const report = reportOf(run.submissionId);
	if (report !== undefined) follow(report);
}

/**
 * `delegate` waiting for its run `run`, started from `parent`: `waitForChat` (heed.ts), and the run's report, if it has
 * one, taken by the wait (3.10, step 2). `taken` is false only when the report was already given another way.
 */
export async function waitForRun(api: ToolExecutionApi, parent: number, run: Run, context: Context): Promise<{ settled: SettledSubmissionRecord; taken: boolean; refused?: true } | { messaged: true }> {
	await reportRun(parent, run);
	if (reportOf(run.submissionId) === undefined) {
		const outcome = await waitForChat(api, run.conversationId, run.submissionId as unknown as SubmissionId, context);
		return "messaged" in outcome ? outcome : { ...outcome, taken: true };
	}
	waited.add(run.submissionId);
	try {
		const outcome = await waitForChat(api, run.conversationId, run.submissionId as unknown as SubmissionId, context);
		if ("messaged" in outcome) return outcome;
		const taken = await api.commit((tx) => settle(tx, run.submissionId, { by: "wait", conversationId: parent, again: true }), context);
		return { ...outcome, taken: taken.give, ...(taken.refused === true ? { refused: true } : {}) };
	} finally {
		waited.delete(run.submissionId);
		await afterCommit();
	}
}

/**
 * What `delegate` says of a run it hands over without waiting, in place of "Its answer will come to you as a message…",
 * when that is not so (5.6): in an orchestrator's conversation whose project's reports do not wake it. Undefined: as today.
 */
export function handOffWords(parent: number, submissionId?: number): string | undefined {
	const team = reportOf(submissionId)?.team;
	const project = team === undefined ? orchestratorOf(parent) : inProject(parent);
	if (project === undefined || project.settings.wakeOnReports) return undefined;
	return "Its report waits for you unread; you are not woken for it (the project's setting). To be woken, use reports with action wake.";
}

/** After a commit made elsewhere (a tool's) that `settle` took part in: both mirrors read again. */
async function afterCommit(): Promise<void> {
	await reloadWakes();
	await reload();
}

const outcomeOf = (settled: SettledSubmissionRecord | undefined): NonNullable<Report["ended"]>["outcome"] => {
	if (settled !== undefined && settled.status === "done" && settled.type === "input") return "answered";
	return settled !== undefined && "reason" in settled && settled.reason === "aborted" ? "stopped" : "failed";
};

/** What a wake, a wait or a read gives of a report: what `delegate` would have answered, as a wake words it. */
async function arrival(report: Report, given?: SettledSubmissionRecord): Promise<Arrived> {
	const running = engine!;
	let settled = given;
	if (settled === undefined) {
		const submission = await running.harness().submission(report.submissionId as unknown as SubmissionId, running.context());
		settled = submission === undefined ? undefined : await submission.wait(running.context());
	}
	const result = await subChatResult(host!, running.harness(), report.conversationId, host!.agent(report.agentId)?.name ?? "The agent", settled, running.context());
	return reportArrival(report, result, report.ended?.at ?? Date.now());
}

/** The text a wait or a read gives of each report. */
const textOf = (item: Arrived) => resultText(item, host?.conversations() ?? {});

function follow(report: Report): void {
	if (!ready || engine === undefined || report.ended !== null || following.has(report.submissionId)) return;
	const running = engine;
	following.add(report.submissionId);
	void (async () => {
		try {
			const submission = await running.harness().submission(report.submissionId as unknown as SubmissionId, running.context());
			const settled = submission === undefined ? undefined : await submission.wait(running.context());
			await ended(report.submissionId, settled);
		} catch (error) {
			running.log("could not follow the report of sub-chat", report.conversationId, error instanceof Error ? error.message : error);
		} finally {
			following.delete(report.submissionId);
		}
	})();
}

async function endedLead(report: Report, outcome: NonNullable<Report["ended"]>["outcome"] | undefined, settled?: SettledSubmissionRecord): Promise<void> {
	const running = engine!;
	const submissionId = report.submissionId;
	// A committed end and its still-live watch let startup retry a text lookup interrupted by shutdown.
	const kept = await running.harness().commit(async (tx) => {
		const doc = await tx.doc(Reports) as ReportsDoc;
		const found = locate(doc, submissionId);
		if (found === undefined) return;
		const row = found.report;
		if (outcome !== undefined) endedIn(row, outcome, doc.projects[found.projectId]!, Date.now());
		if (row.ended === null) return;
		const prepare = row.delivered === null && !waited.has(submissionId) && watchOf(await tx.doc(Wakes), row) !== undefined;
		return prepare || row.batch !== null ? { row: copy(row), prepare } : undefined;
	}, running.context());
	let to: number | undefined;
	if (kept !== undefined) {
		const item = kept.prepare ? (kept.row.pending ?? await arrival(kept.row, settled)) : undefined;
		to = await commitWakes(async (tx, wakes) => {
			const row = locate(await tx.doc(Reports) as ReportsDoc, submissionId)?.report;
			if (row === undefined) return;
			if (item !== undefined && row.delivered === null && !waited.has(submissionId) && watchOf(wakes, row) !== undefined) row.pending ??= item;
			return (await settle(tx, submissionId, { by: "end" })).to;
		});
	}
	await reload();
	const parent = host?.conversations()[String(report.conversationId)]?.parent;
	if (parent !== undefined) heard(parent);
	const current = (await teamRecord(report.team!))?.conversation ?? null;
	if (current !== null && current !== parent) heard(current);
	if (to !== undefined) wakeUp(to);
}

/**
 * Run `submissionId` ended (`settled`), or, with no `settled`, something about it changed since it ended (a watch made
 * for it late): `settle` decides, and the wake it asks for is put where wakes.ts hands it over.
 */
async function ended(submissionId: number, settled?: SettledSubmissionRecord | "again"): Promise<void> {
	const report = reportOf(submissionId);
	if (report === undefined || engine === undefined) return;
	const outcome = settled === "again" ? undefined : outcomeOf(settled);
	if (report.team !== undefined) return endedLead(report, outcome, settled === "again" ? undefined : settled);
	const item = report.pending ?? await arrival(report, settled === "again" ? undefined : settled);
	const { to } = await commitWakes((tx) => settle(tx, submissionId, { by: "end", outcome, item }));
	await reload();
	const parent = host?.conversations()[String(report.conversationId)]?.parent;
	if (parent !== undefined) heard(parent);
	// A sub-chat of an earlier conversation with the orchestrator: a `sub_chats` wait in the current one looks again too.
	const current = parent === undefined ? null : orchestratorOf(parent)?.conversation ?? null;
	if (current !== null && current !== parent) heard(current);
	if (to !== undefined) wakeUp(to);
}

/** A watch was made for a run that has a report (wakes.ts): if the run has ended already, decide again now, with the watch. */
export function reportWatched(submissionId: number | undefined): void {
	const report = reportOf(submissionId);
	if (report === undefined || report.ended === null || report.delivered !== null) return;
	void ended(report.submissionId, "again").catch((error) => engine?.log("could not settle the report of sub-chat", report.conversationId, error instanceof Error ? error.message : error));
}

/**
 * For `sub_chats` with `wait` in conversation `conversationId` (wakes.ts): the reports of its sub-chats (or of `chats`)
 * whose runs ended and that were not given yet, with the texts a wait gives. The wait takes them through `settle`.
 */
export async function unreadReports(conversationId: number, chats: number[] | undefined): Promise<Arrived[]> {
	const conversations = host?.conversations() ?? {};
	const found: Arrived[] = [];
	for (const list of Object.values(mirror.projects)) {
		for (const report of list) {
			if (report.ended === null || report.delivered !== null || waited.has(report.submissionId)) continue;
			// Its own sub-chats, and an orchestrator's those of its earlier conversations (orchestrator.ts, 5.8).
			if (!ownsSubChat(conversationId, conversations[String(report.conversationId)]?.parent)) continue;
			if (chats !== undefined && chats.length > 0 && !chats.includes(report.conversationId)) continue;
			found.push(await arrival(report));
		}
	}
	return found;
}

/**
 * The report of sub-chat `chat`'s latest run in project `projectId`, as `reports` `read` would give it, without `settle`:
 * for a side chat's `project_read` (sidechat.ts, docs/projects.md 6.7), which leaves it as it was, delivered or not, and
 * its news with it. `going` for a run not ended; undefined for a sub-chat with no report kept.
 */
export async function reportAsRead(projectId: string, chat: number): Promise<{ going: true } | { text: string; delivered: boolean } | undefined> {
	const report = (mirror.projects[projectId] ?? []).filter((each) => each.team === undefined && each.conversationId === chat).sort((a, b) => b.submissionId - a.submissionId)[0];
	if (report === undefined) return undefined;
	if (report.ended === null) return { going: true };
	return { text: textOf(await arrival(report)), delivered: report.delivered !== null };
}

// ---- Choosing when runs going now wake the orchestrator (5.6, and the person's `reports.wake`)

const NUMBERS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const listed = (ids: number[]) => (ids.length <= 1 ? ids.map(String).join("") : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`);
const chatsWord = (ids: number[]) => `${ids.length === 1 ? "Sub-chat" : "Sub-chats"} ${listed(ids)}`;

/**
 * Set when the reports of the runs going now of `chats`, sub-chats of project `projectId`'s orchestrator, wake it.
 * Several with `all` or `failure` become one batch. Answers what was set, in words, and whether nothing could be.
 */
async function chooseWake(projectId: string, chats: number[], when: ReportWake, caller?: { site: ReportSite; by: Extract<ChangeBy, { kind: "agent" }> }): Promise<{ text: string; isError?: true; change?: number }> {
	const allowed = (report: Report) => caller === undefined ? report.team === undefined : ownsReport(caller.site, report);
	const going = (chat: number) =>
		(mirror.projects[projectId] ?? []).filter((each) => each.conversationId === chat && each.ended === null && allowed(each)).sort((a, b) => b.submissionId - a.submissionId)[0];
	const watches = watchedRuns();
	const chosen: { chat: number; report: Report; watch: Watch }[] = [];
	const notGoing: number[] = [];
	const waitedFor: number[] = [];
	for (const chat of [...new Set(chats)]) {
		const report = going(chat);
		const watch = report === undefined ? undefined : watches.find((each) => each.submissionId === report.submissionId);
		if (report === undefined) notGoing.push(chat);
		else if (watch === undefined) waitedFor.push(chat);
		else chosen.push({ chat, report, watch });
	}
	const notes = [
		...(notGoing.length === 0 ? [] : [`${chatsWord(notGoing)} ${notGoing.length === 1 ? "has" : "have"} no run going now: reports with action list shows what is waiting to be read.`]),
		...(waitedFor.length === 0
			? []
			: [`${chatsWord(waitedFor)} ${waitedFor.length === 1 ? "is" : "are"} not watched: delegate is waiting for ${waitedFor.length === 1 ? "it" : "them"}, or the person turned waking off for ${waitedFor.length === 1 ? "it" : "them"}.`]),
	];
	if (chosen.length === 0) return { text: notes.join(" ") || "Name the sub-chats in `chats`.", isError: true };
	const batch = chosen.length > 1 && (when === "all" || when === "failure") ? `b-${randomUUID()}` : null;
	const submissions = chosen.map(({ report }) => report.submissionId);
	const change = await commitWakes(async (tx) => {
		const before = await wakeChoicesIn(tx, submissions);
		if (caller !== undefined) {
			const site = await currentSite(tx, projectId, caller.site.conversation);
			if (!sameSite(caller.site, site)) return false;
			if (site.scoped) {
				const list = (await tx.doc(Reports)).projects[projectId] ?? [];
				const library = (await tx.doc(Library)).conversations;
				if (!chosen.every(({ report }, index) => before[index] !== undefined && list.some((one) =>
					one.submissionId === report.submissionId && one.conversationId === report.conversationId && one.ended === null && ownsReport(site, one, library)))) return false;
			}
		}
		await setWakeChoicesIn(tx, submissions.map((submissionId) => ({ submissionId, wake: when, batch })));
		// An agent's choice is a change, with a line and its Undo, which puts the choice back (5.9). One that changes
		// nothing, as the same call run again after a crash, is none.
		if (caller === undefined || before.every((one) => one?.wake === when && one.batch === batch)) return undefined;
		const op: Op = { kind: "wake.choice", submissions, before: before.map((one) => one?.wake ?? null), after: when, batches: { before: before.map((one) => one?.batch ?? null), after: submissions.map(() => batch) } };
		return (await record(tx, projectId, { by: caller.by, op, inverse: inverseOf(op), summary: `Chose waking for ${chatsWord(chosen.map((each) => each.chat)).toLowerCase()}: ${when}` })).id;
	});
	if (change === false) return { text: PERMISSION_CHANGED, isError: true };
	await reload();
	const ids = chosen.map((each) => each.chat);
	const one = ids.length === 1;
	const count = ids.length <= 10 ? NUMBERS[ids.length] : String(ids.length);
	const said = (() => {
		switch (when) {
			case "each":
				return one ? `You will be woken when sub-chat ${ids[0]} ends.` : `You will be woken for each of sub-chats ${listed(ids)} as it ends.`;
			case "never":
				return `You will not be woken for ${one ? "sub-chat" : "sub-chats"} ${listed(ids)}: ${one ? "its report waits" : "their reports wait"} for you unread, for reports with action read.`;
			case "all":
				return one ? `You will be woken when sub-chat ${ids[0]} has ended.` : `${chatsWord(ids)} are one batch: you will be woken once, when all ${count} have ended.`;
			case "failure":
				return one
					? `You will be woken for sub-chat ${ids[0]} only if it fails or is stopped; if it answers, its report waits for you unread.`
					: `${chatsWord(ids)} are one batch: you will be woken only if one fails or is stopped, once, with the reports of those that ended before it; the others wait for you unread.`;
		}
	})();
	const late = caller?.site.scoped && batch !== null ? ["If a report's text is not ready when the wake is given, that report can wake you separately later."] : [];
	return { text: [said, ...late, ...notes].join(" "), ...(change === undefined ? {} : { change }) };
}

/**
 * The waking chosen for runs `submissions` as stored in the commit `tx`: each one's watch's `wake` and `batch`, or
 * undefined for a run no longer watched. For `reports` `wake` and the operation `wake.choice` (changes.ts).
 */
export async function wakeChoicesIn(tx: Tx, submissions: number[]): Promise<({ wake: ReportWake | null; batch: string | null } | undefined)[]> {
	const watching = Object.values((await tx.doc(Wakes)).watching);
	return submissions.map((id) => {
		const watch = watching.find((each) => each.kind === "subchat" && each.submissionId === id);
		return watch === undefined ? undefined : { wake: watch.wake ?? null, batch: watch.batch ?? null };
	});
}

/** Reconsider the old batch after watches were removed or changed in this transaction. The caller gates flat watches. */
export async function reportWatchesLeftIn(tx: Tx, wakes: WakesDoc, departed: readonly Watch[], reports?: ReportsDoc): Promise<number[]> {
	const doc = reports ?? await tx.doc(Reports) as ReportsDoc;
	const targets = new Set<number>();
	const batches = new Set<string>();
	for (const watch of departed) {
		const row = locate(doc, watch.submissionId ?? -1)?.report;
		if (row === undefined || row.batch !== watch.batch || watchOf(wakes, row) !== undefined) continue;
		// A cancelled run that has not ended no longer belongs to the batch. Its later failure cannot trigger the old choice.
		if (row.ended === null) row.batch = null;
		delete row.pending;
	}
	for (const watch of departed) {
		if (watch.submissionId === undefined || watch.batch === undefined || (watch.wake !== "all" && watch.wake !== "failure")) continue;
		const found = locate(doc, watch.submissionId);
		if (found === undefined || batches.has(watch.batch)) continue;
		if (found.report.team === undefined) {
			batches.add(watch.batch);
			// Use the same veto, recipient and queue as at an ordinary top end. An unprepared survivor
			// keeps its watch; its own end will still settle it, with text, against the new membership.
			const survivors = doc.projects[found.projectId]!.filter((row) => row.team === undefined && row.batch === watch.batch && row.pending !== undefined).sort(reportOrder);
			for (const row of survivors) {
				if (row.pending === undefined || watchOf(wakes, row) === undefined) continue;
				const { to } = await settle(tx, row.submissionId, { by: "end" });
				if (to !== undefined) targets.add(to);
			}
			continue;
		}
		const site = await leadRecipient(found.projectId, found.report, tx);
		if (site === undefined) continue;
		batches.add(watch.batch);
		const { to } = await settleLeadEnd(tx, site, found.report, doc.projects[found.projectId]!, wakes, Date.now(), { batch: watch.batch, wake: watch.wake });
		if (to !== undefined) targets.add(to);
	}
	return [...targets];
}

/** Set the waking of runs, in the commit `tx`: what `reports` `wake` does, and the operation `wake.choice` (changes.ts). */
export async function setWakeChoicesIn(tx: Tx, choices: { submissionId: number; wake: ReportWake | null; batch: string | null }[]): Promise<void> {
	const wakes = await tx.doc(Wakes);
	const doc = (await tx.doc(Reports)) as ReportsDoc;
	const departed: Watch[] = [];
	const changed: number[] = [];
	for (const choice of choices) {
		const stored = Object.values(wakes.watching).find((each) => each.kind === "subchat" && each.submissionId === choice.submissionId);
		const kept = locate(doc, choice.submissionId)?.report;
		if (stored !== undefined) {
			if (kept !== undefined && (kept.batch !== choice.batch || (stored.wake ?? null) !== choice.wake)) {
				if (stored.batch !== undefined && stored.batch !== choice.batch) departed.push(copy(stored));
				if (kept.ended !== null && kept.pending !== undefined) changed.push(kept.submissionId);
			}
			if (choice.wake === null) delete stored.wake;
			else stored.wake = choice.wake;
			if (choice.batch === null) delete stored.batch;
			else stored.batch = choice.batch;
		}
		if (kept !== undefined) kept.batch = choice.batch;
	}
	if (departed.length > 0) await reportWatchesLeftIn(tx, wakes, departed, doc);
	for (const id of changed) await settle(tx, id, { by: "end" });
}

// ---- The orchestrator's tool (5.6)

export const REPORTS_DESCRIPTION =
	"See the reports of the sub-chats you hand work to, and choose when they wake you. A report is how one run of a sub-chat ended: its answer, or that it failed or was stopped. Each is given to you once: by waking you, by a wait (delegate waiting for it, sub_chats with wait), or by reading it here. Actions:\n" +
	"- list: the reports you have not read yet, then the sub-chats working now, with how each one's report will reach you.\n" +
	"- read: the reports not read yet, or those of the sub-chats in `chats`, each as delegate would have given it.\n" +
	"- wake: choose when the reports of the sub-chats in `chats`, working now, wake you, with `when`: each (as each ends), all (once, when all of them have ended), failure (only if one fails or is stopped, with the reports of those that ended before it), or never (they wait for you unread). " +
	"Several chats with all or failure become one batch. Whether reports wake you otherwise is the person's setting for the project; this chooses only for the runs you name.";

const text = (value: string) => [{ type: "text" as const, text: value }];

function reportsTool() {
	return defineTool({
		name: "reports",
		description: REPORTS_DESCRIPTION,
		parameters: obj({
			action: str({ description: "list, read or wake" }),
			chats: opt(arr(int(), { description: "For read: the sub-chats whose reports to read, by default all. For wake: the sub-chats working now to choose for" })),
			when: opt(str({ description: "For wake: each, all, failure or never" })),
		}),
		// Listing changes nothing, a choice made twice is the same choice, and a read run again gives what it gave (`Given`).
		replay: "safe",
		execute: async (args, api, context): Promise<ToolExecutionResult> => {
			const caller = api.conversationId as unknown as number;
			const project = inProject(caller);
			const site = project === undefined ? undefined : await reportSite(project, caller);
			if (site === undefined) {
				return { output: text(project !== undefined && await teamsOn(project.id) ? LEAD_ONLY : ORCHESTRATOR_ONLY), isError: true };
			}
			const action = args.action.trim().toLowerCase();
			const mine = () => copy((mirror.projects[site.project.id] ?? []).filter((report) => ownsReport(site, report)));
			const stillHere = async (tx: Tx) => sameSite(site, await currentSite(tx, site.project.id, caller));
			const changed = () => ({ output: text(PERMISSION_CHANGED), isError: true as const });
			const describe = (report: Report) => `sub-chat ${report.conversationId} “${report.title}” (${agentName(report)})`;

			if (action === "list") {
				const scoped = !site.scoped ? null : await api.commit(async (tx) => {
					const now = await currentSite(tx, site.project.id, caller);
					if (!sameSite(site, now)) return undefined;
					const library = (await tx.doc(Library)).conversations;
					const rows = copy(((await tx.doc(Reports)).projects[site.project.id] ?? []).filter((row) => ownsReport(now, row, library)));
					const wakes = await tx.doc(Wakes);
					const labels = new Map<number, string>();
					for (const [origin, items] of Object.entries(wakes.arrived)) for (const item of items) {
						if (item.report === undefined) continue;
						labels.set(item.report, item.placementHold?.why === "limit" ? "; wake held by a project limit"
							: item.placementHold !== undefined || wakes.held[origin] !== undefined || wakes.held[String(caller)] !== undefined ? "; wake held" : "; wake queued");
					}
					return { rows, labels, watches: copy(Object.values(wakes.watching)), wakeOnReports: now.project.settings.wakeOnReports };
				}, context);
				if (scoped === undefined) return changed();
				const unread = (scoped?.rows ?? mine()).filter((each) => each.ended !== null && each.delivered === null).sort((a, b) => a.ended!.at - b.ended!.at);
				const runs = (scoped?.rows ?? mine()).filter((each) => each.ended === null);
				const watches = scoped?.watches ?? watchedRuns();
				const lines: string[] = [];
				if (unread.length > 0) {
					lines.push(`Reports not read yet (${unread.length}):`);
					for (const report of unread) {
						const state = scoped === null ? "" : scoped.labels.get(report.submissionId) ?? "; no wake queued";
						lines.push(`- ${capital(describe(report))} ${outcomeWords(report.ended!.outcome)} at ${clock(report.ended!.at)}${state}.`);
					}
					lines.push("reports with action read gives them.");
				} else lines.push("No report is waiting to be read.");
				if (runs.length > 0) {
					lines.push("", `Working now (${runs.length}):`);
					for (const report of runs) {
						const watch = watches.find((each) => each.submissionId === report.submissionId);
						const mode = watch === undefined ? undefined : scoped === null ? wakeFor(watch) : (watch.wake ?? (scoped.wakeOnReports ? "each" : "never"));
						const others = report.batch === null ? [] : runs.filter((each) => each.batch === report.batch && each !== report).map((each) => each.conversationId);
						const batch = others.length === 0 ? "" : ` (one batch with ${others.length === 1 ? "sub-chat" : "sub-chats"} ${listed(others)})`;
						const how =
							watch === undefined
								? waited.has(report.submissionId)
									? "delegate is waiting for it"
									: "it will not wake you: its report will wait for you unread"
								: mode === "each"
									? "you will be woken when it ends"
									: mode === "all"
										? `you will be woken once all of its batch have ended${batch}`
										: mode === "failure"
											? `you will be woken only if it fails or is stopped${batch}`
											: "it will not wake you: its report will wait for you unread";
						lines.push(`- ${capital(describe(report))}: ${how}.`);
					}
				}
				if (scoped === null) {
					const past = await api.commit(async (tx) => await stillHere(tx) ? wakeLimitsPast(tx, site.project.id, caller) : undefined, context);
					if (past === undefined) return changed();
					if (past.length > 0) lines.push("", heldWords(past));
				}
				return { output: text(lines.join("\n")), details: { action, unread: unread.length, working: runs.length } };
			}

			if (action === "read") {
				const before = await api.snapshot(Given, api.taskId, context);
				if (typeof before?.text === "string") {
					if (before.team !== site.team || !await api.commit(stillHere, context)) return changed();
					return { output: text(before.text), details: { action } };
				}
				const wanted = args.chats ?? [];
				const candidates = mine()
					.filter((each) => each.ended !== null && each.delivered === null && !waited.has(each.submissionId) && (wanted.length === 0 || wanted.includes(each.conversationId)))
					.sort((a, b) => a.ended!.at - b.ended!.at || a.submissionId - b.submissionId);
				const items = await Promise.all(candidates.map((report) => arrival(report)));
				const given = await api.commit(async (tx) => {
					if (!await stillHere(tx)) return undefined;
					const out: string[] = [];
					for (const item of items) if ((await settle(tx, item.report!, { by: "read", conversationId: caller })).give) out.push(textOf(item));
					const none = wanted.length === 0 ? "No report is waiting to be read." : `No report of ${wanted.length === 1 ? "sub-chat" : "sub-chats"} ${listed(wanted)} is waiting to be read.`;
					const said = out.length === 0 ? none : out.join("\n\n---\n\n");
					const receipt = await tx.doc(Given, api.taskId);
					receipt.text = said;
					if (site.team !== undefined) receipt.team = site.team;
					return { said, count: out.length };
				}, context);
				if (given === undefined) return changed();
				await afterCommit();
				return { output: text(given.said), details: { action, count: given.count } };
			}

			if (action === "wake") {
				const when = (args.when ?? "").trim().toLowerCase() as ReportWake;
				if (!REPORT_WAKES.includes(when)) return { output: text("wake needs `when`: each, all, failure or never."), isError: true };
				if ((args.chats ?? []).length === 0) return { output: text("wake needs `chats`: the sub-chats working now to choose for, from list."), isError: true };
				const agentId = host?.agentOf(api.conversationId)?.id ?? "";
				const chosen = await chooseWake(site.project.id, args.chats!, when, { site, by: { kind: "agent", agentId, conversationId: caller, callId: api.callId } });
				return { output: text(chosen.text), details: { action, when, ...(chosen.change === undefined ? {} : { change: chosen.change }) }, ...(chosen.isError ? { isError: true } : {}) };
			}
			return { output: text(`Unknown action "${args.action}". Use list, read or wake.`), isError: true };
		},
	});
}

const capital = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

/**
 * Which of the project's limits hold this conversation's report wakes (#1713). A plan limit is judged on the model this
 * conversation runs on, so it holds nothing of agents on another subscription; the daily spending limit is the whole
 * project's.
 */
export function heldWords(past: readonly WakeLimit[]): string {
	const after = "So no report wakes you now: they wait for you unread.";
	const plan = past.find((each) => each.limit === "planShare");
	const spend = past.some((each) => each.limit === "dailySpend");
	const subscription = plan?.subscription == null ? "the subscription this conversation runs on" : `${plan.subscription}, which this conversation runs on,`;
	if (plan !== undefined && spend) {
		return `Two of the project's limits hold report wakes for this conversation: its plan limit, since ${subscription} is past the share of its plan windows the project allows, and its daily spending limit, which holds the whole project. ${after}`;
	}
	if (plan !== undefined) {
		return `The project's plan limit holds report wakes for this conversation: ${subscription} is past the share of its plan windows the project allows. ${after} This limit does not hold agents on another subscription.`;
	}
	return `The project's daily spending limit holds report wakes for this conversation: the project has reached it, and it holds the whole project, whatever subscription its agents run on. ${after}`;
}

// ---- The feature

export const reports: Feature = (given, running) => {
	host = given;
	engine = running;
	return {
		tools: [reportsTool()],
		// The orchestrator's alone (5.1), with its project neither archived nor deleted: in its current
		// conversation, once that is known, and not in another conversation of the orchestrator agent, such as a schedule's
		// run (3.13). A conversation not made yet is known by its agent; the tool checks the conversation itself too.
		toolNames: async (_access, agent, where) => {
			if (where.subChat || agent === undefined) return [];
			const id = where.conversationId;
			if (agent.role === "orchestrator" && agent.projectId !== undefined && liveProject(agent.projectId) &&
				(id === undefined || allProjects()[agent.projectId]?.conversation === id)) return ["reports"];
			const project = id === undefined ? undefined : inProject(id);
			return id !== undefined && project !== undefined && (await reportSite(project, id, undefined, agent.id))?.team !== undefined ? ["reports"] : [];
		},
		// A saved offer can outlive the preview or the lead's standing.
		narrowTools: async (names, id, read) => {
			if (!names.includes("reports")) return undefined;
			const project = inProject(id);
			// As at offering, the top keeps its tool without a Teams read; a call still checks its standing.
			if (project?.conversation === id) return undefined;
			if (project !== undefined && await teamsOn(project.id)) {
				if (await reportSite(project, id) !== undefined) return undefined;
			} else if (!(await retainedTeamConversation(id, read)).lead) return undefined;
			return new Set(names.filter((name) => name !== "reports"));
		},
		start: async () => {
			await reload();
			const preparedIn = (doc: ReportsDoc) => new Map(Object.entries(doc.projects).flatMap(([projectId, list]) =>
				list.filter((row) => row.pending !== undefined).map((row) => [row.submissionId, { projectId, team: row.team }] as const)));
			let previous = mirror;
			let prepared = preparedIn(previous);
			// A commit by anyone that changes the document (a wake that carried a report, in wakes.ts) is read back.
			running.harness().observeCommits({
				advance: ({ changes }) => {
					const touched = changes.some((one: CommitChange) => (one.type === "document" || one.type === "document.copy") && one.record.kind === "pi2.reports");
					if (touched) void reload().catch((error) => running.log("could not read the reports again:", error instanceof Error ? error.message : error));
					// Undo can queue prepared reports while their owner is idle, with no tool or end to retry them.
					const reports = changes.find((one) => one.type === "document" && one.kind === "change" && one.record.kind === "pi2.reports");
					if (reports?.type !== "document" || reports.kind !== "change") return;
					const before = prepared, old = previous;
					previous = reports.value as ReportsDoc;
					prepared = preparedIn(previous);
					const wakes = changes.find((one) => one.type === "document" && one.kind === "change" && one.record.kind === "pi2.wakes");
					if (before.size === 0 || wakes?.type !== "document" || wakes.kind !== "change") return;
					const changedBatches = new Map<string, boolean>();
					const targets = Object.entries((wakes.value as WakesDoc).arrived).filter(([, items]) => items.some((item) => {
						if (item.report === undefined || prepared.has(item.report)) return false;
						const prior = before.get(item.report);
						if (prior === undefined || prior.team !== undefined) return prior !== undefined;
						// Ordinary top ends already publish their wakes. Recheck if batch membership changed.
						const { projectId } = prior;
						if (!changedBatches.has(projectId)) {
							const batches = new Map(old.projects[projectId]?.map((row) => [row.submissionId, row.batch]));
							changedBatches.set(projectId, previous.projects[projectId]?.some((row) =>
								row.team === undefined && batches.has(row.submissionId) && batches.get(row.submissionId) !== row.batch) ?? false);
						}
						return changedBatches.get(projectId) === true;
					}));
					if (targets.length > 0) void reloadWakes().then(() => {
						for (const [id] of targets) wakeUp(Number(id));
					}).catch((error) => running.log("could not retry a report wake:", error instanceof Error ? error.message : error));
				},
				end: () => {},
			});
			void given.ready.then(() => {
				ready = true;
				for (const list of Object.values(mirror.projects)) for (const report of list) follow(report);
				// A watch made for a run that had already ended, by an engine that stopped before deciding again.
				for (const watch of watchedRuns()) reportWatched(watch.submissionId);
			});
		},
		greeting: () => [event()],
		handlers: {
			/** `{ projectId, chats, when }`: the person's choice of waking for sub-chats' runs going now (4.2). */
			"reports.wake": async (params) => {
				const projectId = params.projectId;
				if (typeof projectId !== "string") throw new Error("projectId must be a project's id");
				const project = allProjects()[projectId];
				if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${projectId}`);
				if (project.archivedAt !== undefined) throw new Error(PROJECT_ARCHIVED);
				if (!Array.isArray(params.chats) || params.chats.length === 0 || !params.chats.every((chat) => Number.isInteger(chat))) throw new Error("chats must be a list of sub-chats' numbers");
				if (typeof params.when !== "string" || !REPORT_WAKES.includes(params.when as ReportWake)) throw new Error("when must be each, all, failure or never");
				const chosen = await chooseWake(projectId, params.chats as number[], params.when as ReportWake);
				if (chosen.isError) throw new Error(chosen.text);
				return {};
			},
		},
	};
};

/** Whether project `projectId` is neither archived nor deleted. */
function liveProject(projectId: string): boolean {
	const project = allProjects()[projectId];
	return project !== undefined && project.archivedAt === undefined && project.deletedAt === undefined;
}
