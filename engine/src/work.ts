// Project work (docs/projects.md, 3.11), and unwired adapters for teams' lists (15.6).

import type { Context } from "@earendil-works/chord/context";
import { AgentDoc, type AgentChange, configure, type ConversationId, defineDoc, type DocumentReader, defineTool, GenerationTask, LiveDoc, type ToolExecutionApi, type ToolRegistration, type Tx, UserEntry } from "@earendil-works/pi-durable";
import { arr, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { realpathSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { isPutAway } from "./archive.ts";
import type { Client } from "./clients.ts";
import { giveWorktree, startedWords, titleOf, type Host } from "./extensions.ts";
import type { Engine, Feature } from "./features.ts";
import { addNews, allProjects, inProject, type LimitReading, type Project, PROJECT_ARCHIVED, Projects, requireSwitch, checkSwitchIn, PERMISSION_CHANGED, switchSiteIn, type Start, type SwitchName, type SwitchPermission, type Who } from "./projects.ts";
import { admit, limitError, limitRefusal, rememberReading } from "./projectlimits.ts";
import { onLimitAssignment } from "./projectlimitstarts.ts";
import { recordWorkChange } from "./changes.ts";
import { locate, rootOf } from "./look.ts";
import { handOffWords, reportRun, stageReportRun } from "./reports.ts";
import { conversationScratch, SCRATCH_VARIABLE } from "./scratch.ts";
import { isStorageFailure } from "./storagecommit.ts";
import { Agents, type Access, type AgentProfile, Library, type Meta, runsAs } from "./state.ts";
import { addTeamNews, deviceSees, deviceSeesWorkListIn, listsOf, storedTeamIn, teamName, teamWorkOnNow, Teams, teamsEventIn, teamsOn, wireItemResolver, wireListsForDevice, type ItemResolver, type ListsForDevice, type WorkRef } from "./teams.ts";
import type { TeamAssignArgs, TeamAssignDeps, TeamAssignment } from "./teamworkassign.ts";
import { GONE, needsIn, type NeedDeviceProof } from "./needs.ts";
import type { ResolveTeamRef } from "./teamtool.ts";
import { localWork, resolveLocalWorkItemIn, TeamWork } from "./teamwork.ts";
import { checkTeamWorkIn, recheckTeamWorkWriteIn, type TeamWorkAction, type TeamWorkAuthorization, type TeamWorkSite } from "./teamworkpolicy.ts";
import { Wakes, watch } from "./wakes.ts";
import { branchSlug, removeWorktree, repoOf, subChatBranch, subChatFolder, worktreeOf } from "./worktrees.ts";

export type WorkState = "open" | "in_progress" | "waiting" | "blocked" | "done" | "dropped";
export type WorkAction = "file" | "take" | "assign" | "release" | "wait" | "block" | "resume" | "finish" | "close" | "reopen" | "note" | "edit" | "classify";
export const WORK_TIERS = [1, 2, 3, 4] as const;
export type WorkTier = (typeof WORK_TIERS)[number];
export const isWorkTier = (value: unknown): value is WorkTier => WORK_TIERS.some((tier) => tier === value);
export type WorkItem = {
	id: number;
	title: string;
	text: string;
	state: WorkState;
	tier: WorkTier | null;
	takenBy: { agentId: string; conversationId: number } | null;
	notes: { at: number; by: Who; text: string }[];
	result: string | null;
	filedBy: Who;
	createdAt: number;
	updatedAt: number;
	closedAt: number | null;
	url?: string;
	/**
	 * GitHub only: who held it when it was closed outside pi² (a merged pull request's "Fixes #N"), until that holder
	 * finishes it with its summary (#604). Absent otherwise.
	 */
	heldAtClose?: { agentId: string; conversationId: number };
};
/** What the tool's `list` says of a pull request (#595): the fields of github.ts's own `PullRequest` that it reads. */
export type PullSummary = {
	number: number;
	title: string;
	state: "open" | "merged" | "closed";
	draft: boolean;
	checks: "passing" | "failing" | "pending" | "none";
	findings: { verdict: "approve" | "changes" | "comment"; at: number }[];
	/** Only what its row shows was read, a closed one's (#599): its checks and review are not known here. */
	partial?: true;
};
export type WorkDoc = { projects: Record<string, { items: Record<string, WorkItem>; next: number }> };
export type WorkListTarget = { project: Project; list: string; owner: string };
interface Backend<Target> {
	list(target: Target, filter: { states?: WorkState[] }): Promise<WorkItem[]>;
	show(target: Target, id: number, finishing?: { by: Who; call: Call }): Promise<WorkItem>;
	/** Applies one row, checking its source state against what this backend holds now. */
	apply(target: Target, action: WorkAction, id: number | null, by: Who, args: Record<string, unknown>): Promise<WorkItem>;
}
export type WorkBackend = Backend<WorkListTarget>;
type LegacyWorkBackend = Backend<Project>;

export const Work = defineDoc<WorkDoc>({ kind: "pi2.work", version: 1, scope: "session", initial: () => ({ projects: {} }), checkpointWhen: () => true });

// A tool that did its work but did not return before a crash reads its result again. The receipt lives only as long
// as the tool task does; it is committed with the action, not memoized in a second commit after it.
// `change` is the change an agent's write was recorded as (changes.ts), for the result's `details.change`. `text` is
// a pull request's action's answer (github.ts), which has no work item.
export type WorkReceipt = { call: string; item: WorkItem | null; refused?: string; note?: string; change?: number; text?: string; list?: string; listName?: string; finishTarget?: { call: string; project: string; list: string } };
const WorkCall = defineDoc<WorkReceipt>({ kind: "pi2.workCall", version: 1, scope: "task", initial: () => ({ call: "", item: null }), checkpointWhen: () => true });

/** Keep what a `work` call did with its task, in the commit `tx` that finishes it (github.ts): a call run again gives it. */
export async function workReceipt(tx: Tx, call: Call, done: Omit<WorkReceipt, "call">): Promise<void> {
	const receipt = await tx.doc(WorkCall, call.api.taskId);
	receipt.call = call.api.callId;
	receipt.item = done.item === null ? null : retained(done.item);
	for (const key of ["refused", "note", "change", "text", "list", "listName"] as const) {
		if (done[key] === undefined) delete receipt[key];
		else (receipt as Record<string, unknown>)[key] = done[key];
	}
}

/** What a `work` call kept with its task, if this call finished already. */
export async function workReceiptOf(call: Call): Promise<WorkReceipt | undefined> {
	const receipt = await call.api.snapshot(WorkCall, call.api.taskId, call.context);
	return receipt?.call === call.api.callId ? receipt : undefined;
}

/**
 * What a `work` call kept with its task, as the commit `tx` holds it now, through the task's own document and never a
 * snapshot: another invocation of the same call may have kept it since this one looked (github.ts, P4d16 of #1377). A
 * copy, never the draft.
 */
export async function workReceiptIn(tx: Tx, call: Call): Promise<WorkReceipt | undefined> {
	const receipt = await tx.doc(WorkCall, call.api.taskId);
	return receipt.call === call.api.callId ? retained(receipt) as WorkReceipt : undefined;
}

/** Replay after checking standing, on this exact list only; nothing is read from the selected list's items again. */
export function replayListWork(receipt: WorkReceipt | undefined, target: WorkListTarget, action: Exclude<WorkAction, "assign">, by: Who, args: Record<string, unknown>, name: (id: string) => string): { text: string; change?: number } | undefined {
	if (receipt?.list !== target.list) return undefined;
	if (receipt.refused !== undefined) throw new Error(receipt.refused);
	const text = receipt.text ?? (receipt.item === null ? undefined : actedAnswer(action, receipt.item, by, args, name, { list: receipt.list, listName: receipt.listName }));
	return text === undefined ? undefined : { text, ...(receipt.change === undefined ? {} : { change: receipt.change }) };
}

export type WorkOperation = { projectId: string; action: WorkAction; by: Who; before: WorkItem | null; after: WorkItem; callId?: string; list?: string; listName?: string };
/** Record an agent's write in the record of changes (changes.ts), in this transaction: the change's id, or none for the person's. */
export function recordWork(tx: Tx, operation: WorkOperation): Promise<number | undefined> {
	return recordWorkChange(tx, operation);
}

/** A pull request of an attached repository (docs/projects.md, 3.11): github.ts reads and acts on them. */
export type PullAction = "pull_request" | "update_pull_request" | "review" | "merge" | "send_back";

/**
 * What an assignment on GitHub needs of this file (github.ts): the admission check of #464, in a commit of its own before
 * the item is claimed on GitHub, and the start of the sub-chat once it is, without checking again.
 */
export type GithubAssign = {
	/** The agent assigned. */
	agentId: string;
	admit(tx: Tx, project: Project, item: WorkItem): Promise<{ ok: true; note?: string } | { ok: false; limit: LimitReading }>;
	start(tx: Tx, project: Project, item: WorkItem, admitted: { note?: string }): Promise<NonNullable<WorkItem["takenBy"]>>;
};
export type WorkGate = { site: string; list: string; permission?: SwitchPermission };

const legacyList = (project: Project) => project.repository === null ? `pi2:${project.id}` : `gh:${project.repository.owner}/${project.repository.name}`;
type WorkCheck = (tx: Tx) => Promise<void>;
export type GithubWriting = { call?: Call; gate?: WorkGate; assign?: GithubAssign; checkIn?: WorkCheck };

/** What github.ts (#468) supplies for a project with a repository attached. */
export type GithubWork = {
	backend(project: Project, writing: GithubWriting): LegacyWorkBackend;
	/** When the listing was read; null when it never was. */
	readAt(project: Project): number | null;
	/** The pull requests the listing holds, for the tool's `list` answer (#595). */
	pulls(project: Project): PullSummary[];
	/** A line for the tool's `list` and `show`: when the listing was read, and why it is not newer. */
	listingNote(project: Project): string;
	/** A pull request's action (5.7): the text the model is given, and the change it was recorded as. */
	pull(project: Project, action: PullAction, by: Who, args: Record<string, unknown>, call: Call, check?: (tx: Tx) => Promise<void>): Promise<{ text: string; change?: number }>;
	/** Start Anyway on a limit card for an assignment: claim the item on GitHub, then start (`launch`), once the card's commit is made. */
	assignHeld(project: Project, start: Start, launch: (tx: Tx, item: WorkItem) => Promise<NonNullable<WorkItem["takenBy"]>>): Promise<WorkItem>;
	/**
	 * Refuse in `tx`, in 15.6's words, a new claim on the project's repository while another project lists it too (#1694):
	 * the check the claim's own commit makes. A claim the tool call `callId` recorded already, run again, goes on.
	 */
	refuseNewClaimIn(tx: Tx, project: Project, callId: string | undefined): Promise<void>;
};
let github: GithubWork | undefined;

/** github.ts plugs the GitHub backend in here as the engine makes its feature. */
export function wireGithubWork(given: GithubWork): void {
	github = given;
}

/** The backend of a project with a repository attached; undefined until github.ts is running. Never the pi² list instead. */
export function githubWorkBackend(project: Project, writing: GithubWriting = {}): LegacyWorkBackend | undefined {
	return github?.backend(project, writing);
}

/** Use the legacy GitHub backend only for the project's exact attached list. Never fall back to another store. */
export function githubListShim(legacy: typeof githubWorkBackend, writing: GithubWriting = {}): WorkBackend {
	const backend = (target: WorkListTarget) => {
		if (target.project.repository === null || target.owner !== target.project.id || target.list !== legacyList(target.project)) {
			throw new Error("This team's GitHub work list is not available yet.");
		}
		const selected = legacy(target.project, writing);
		if (selected === undefined) throw new Error("GitHub work is not available yet.");
		return selected;
	};
	return {
		list: async (target, filter) => backend(target).list(target.project, filter),
		show: async (target, id, finishing) => backend(target).show(target.project, id, finishing),
		apply: async (target, action, id, by, args) => backend(target).apply(target.project, action, id, by, args),
	};
}

export type ListWorkWriting = GithubWriting & {
	site?: TeamWorkSite;
	authorization?: TeamWorkAuthorization;
	/** Stage Undo, receipt and news in the transition's own commit, not in a second one. */
	appliedIn?: (tx: Tx, site: TeamWorkSite, result: { before: WorkItem | null; item: WorkItem }) => Promise<void>;
};

/** Unwired. An assignment on a pi² list instead goes through prepareTeamAssignment/launchIn. */
export function listWorkBackend(engine: Engine, writing: ListWorkWriting = {}): WorkBackend {
	const onGithub = (target: WorkListTarget) => target.list.startsWith("gh:");
	const github = githubListShim(githubWorkBackend, writing);
	return {
		list: async (target, filter) => onGithub(target) ? github.list(target, filter) : localWork.list(engine.harness(), engine.context(), target, filter),
		show: async (target, id, finishing) => onGithub(target) ? github.show(target, id, finishing) : localWork.show(engine.harness(), engine.context(), target, id),
		apply: async (target, action, id, by, args) => {
			if (onGithub(target)) return github.apply(target, action, id, by, args);
			const { call, site, authorization, appliedIn } = writing;
			if (site === undefined || target.owner !== site.target.owner) throw new Error(PERMISSION_CHANGED);
			const invocation = call === undefined ? undefined : { task: String(call.api.taskId), call: call.api.callId };
			const apply = async (tx: Tx) => {
				if (writing.checkIn !== undefined) await writing.checkIn(tx);
				const checked = await recheckTeamWorkWriteIn(tx, target.project.id, by, action, target.list, site, invocation, authorization);
				const { lead } = checked;
				const payload = action === "file" && !checked.canSetTier ? { ...args, tier: undefined } : args;
				const result = await localWork.applyIn(tx, checked.target, action, id, by, payload, {
					lead: lead.conversationId === null ? undefined : { agentId: lead.agentId, conversationId: lead.conversationId },
					agentName: (id) => engine.agents()[id]?.name ?? id,
				});
				await appliedIn?.(tx, checked, result);
				return result.item;
			};
			return call === undefined ? engine.harness().commit(apply, engine.context()) : call.api.commit(apply, call.context);
		},
	};
}

/** Take only presence out of the store before the commits. Neither resolver snapshots or awaits GitHub in a commit. */
export async function prepareWorkResolvers(read: Pick<DocumentReader, "snapshot">, context: Context): Promise<{ resolveWorkRefForTeamIn: ResolveTeamRef; resolveWorkItemIn: ItemResolver }> {
	const projectDoc = (await read.snapshot(Work, context)) !== undefined;
	const teamDoc = (await read.snapshot(TeamWork, context)) !== undefined;
	const resolveWorkItemIn: ItemResolver = (tx, ref) => {
		const present = ref.list.startsWith("pi2:p-") ? projectDoc : ref.list.startsWith("pi2:t-") && teamDoc;
		return present ? resolveLocalWorkItemIn(tx, ref) : Promise.resolve(undefined);
	};
	const resolveWorkRefForTeamIn: ResolveTeamRef = async (tx, caller, text) => {
		if (typeof text !== "string" || text.length > 217 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) return undefined;
		const found = /^\s*(?:(.*?\S)\s*)?#(\d{1,15})\s*$/u.exec(text);
		const number = Number(found?.[2]);
		if (!Number.isSafeInteger(number) || number < 1 || (found?.[1]?.length ?? 0) > 200) return undefined;
		const { projectId, team, agentId, watcher } = caller;
		try {
			if (!await teamsOn(projectId, tx)) return undefined;
			const project = (await tx.doc(Projects)).projects[projectId];
			const row = team === projectId ? undefined : await storedTeamIn(tx, team);
			const conversationId = team === projectId ? project?.conversation : row?.conversation;
			if (conversationId == null || (team !== projectId && row?.projectId !== projectId)) return undefined;
			const asked = found?.[1];
			const site = await checkTeamWorkIn(tx, projectId, { kind: "agent", agentId, conversationId }, "show", asked);
			const { caller: current, target: { list } } = site;
			if (current?.team !== team || current.role !== (watcher ? "watcher" : team === projectId ? "top" : "lead")) return undefined;
			// A detached id is never an alias for a readable list that now happens to have that name.
			if (asked !== undefined && /^(?:gh|pi2):/u.test(asked) && asked !== list) return undefined;
			const ref = { list, number };
			return await resolveWorkItemIn(tx, ref) === undefined ? undefined : ref;
		} catch {
			return undefined;
		}
	};
	return { resolveWorkItemIn, resolveWorkRefForTeamIn };
}

const workFields = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const workId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const workTime = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function workHolder(value: unknown): NonNullable<WorkItem["takenBy"]> | undefined {
	const row = workFields(value);
	return row !== undefined && typeof row.agentId === "string" && row.agentId !== "" && workId(row.conversationId)
		? { agentId: row.agentId, conversationId: row.conversationId } : undefined;
}
function workWho(value: unknown): Who | undefined {
	const kind = workFields(value)?.kind;
	if (kind === "person") return { kind };
	const by = kind === "agent" ? workHolder(value) : undefined;
	return by === undefined ? undefined : { kind: "agent", ...by };
}

type WorkActor = NonNullable<WorkItem["takenBy"]>;
type WorkActorTeam = (conversationId: number) => string | undefined;

function actorVisibility(sees: Parameters<ListsForDevice>[1], teamOfActor?: WorkActorTeam) {
	return ({ conversationId }: WorkActor) => {
		const team = teamOfActor?.(conversationId);
		return team !== undefined && sees({ team });
	};
}

// Rebuild the known row and nested fields; do not trust arbitrary additions from a stored document or an event.
export function workItemForDevice(value: unknown, seesActor = actorVisibility(deviceSees, actorTeam)): WorkItem | undefined {
	const fields = workFields(value);
	if (fields === undefined) return undefined;
	const { id, title, text, state, tier, takenBy, notes, result, filedBy, createdAt, updatedAt, closedAt } = fields;
	if (!workId(id) || typeof title !== "string" || typeof text !== "string" || !states.includes(state as WorkState) ||
		!(tier === null || isWorkTier(tier)) || !(result === null || typeof result === "string") || !Array.isArray(notes) ||
		!workTime(createdAt) || !workTime(updatedAt) || !(closedAt === null || workTime(closedAt))) return undefined;
	const holder = takenBy === null ? null : workHolder(takenBy);
	const filed = workWho(filedBy);
	if (holder === undefined || filed === undefined) return undefined;
	if ((holder !== null && !seesActor(holder)) || (filed.kind === "agent" && !seesActor(filed))) return undefined;
	const shown: WorkItem["notes"] = [];
	for (const note of notes) {
		const row = workFields(note);
		const by = workWho(row?.by);
		if (row === undefined || !workTime(row.at) || by === undefined || typeof row.text !== "string") return undefined;
		if (by.kind === "agent" && !seesActor(by)) continue;
		shown.push({ at: row.at, by, text: row.text });
	}
	return { id, title, text, state: state as WorkState, tier, takenBy: holder, notes: shown, result, filedBy: filed, createdAt, updatedAt, closedAt };
}

function projectWorkLists(outside: WorkOutside, teamOfActor?: WorkActorTeam): ListsForDevice {
	return (lists, sees) => {
		const seesActor = actorVisibility(sees, teamOfActor);
		return Object.fromEntries(Object.entries(lists).flatMap(([list, items]) => {
			if (!/^pi2:t-[^\p{C}\s]+$/u.test(list) || !sees({ list }) || !Array.isArray(items)) return [];
			return [[list, items.flatMap((value) => {
				const item = workItemForDevice(value, seesActor);
				return item === undefined ? [] : [{ ...item, ...(outside({ list, number: item.id }) === true ? { authorTag: "outside" } : {}) }];
			})]];
		}));
	};
}

const workDescription = "Keep this project's work list. Use list or show to read it (list answers a line an item, and on GitHub a line an open pull request, the merged and closed ones only when states asks for them; show one item's text and notes); file, take, release, note, wait, block, resume or finish to keep it up to date. Only the orchestrator can assign, close, reopen, edit or classify work. When the work list is a GitHub repository's issues: pull_request opens a pull request from the branch this conversation's folder is on (with id, it fixes that issue); update_pull_request replaces the text, and the title if given, of open pull request id that this conversation opened with pull_request, keeping the line naming its agent, its Fixes lines and pi²'s marker (use it, never gh pr edit, on a pull request the tool opened; the orchestrator may update any the tool opened); review posts what you found on pull request id; only the orchestrator can merge a pull request or send_back one to the conversation that opened it. A long text, such as a pull request's body, can be written to a file and given as text_file; a path given as text is refused.";
const workParameters = {
	action: str({ description: "list, show, file, take, assign, release, wait, block, resume, finish, close, reopen, note, edit, classify, pull_request, update_pull_request, review, merge, or send_back" }),
	id: opt(int({ description: "Work item number (on GitHub, the issue's); for update_pull_request, review, merge and send_back, the pull request's" })),
	text: opt(str({ description: "Note, reason for wait or block, result of finish, the work's text for file or edit, the finding for review, the reason for send_back, or a pull request's body for pull_request or update_pull_request" })),
	text_file: opt(str({ description: "In place of text: a file whose contents are the text, in the conversation's folder or beginning with `$PI2_SCRATCH` for its scratch folder, as the file tools take a path" })),
	title: opt(str({ description: "Work title for file or edit; sub-chat title for assign; pull request title for pull_request, or a new one for update_pull_request" })),
	states: opt(arr(str(), { description: "States to list; defaults to open, in_progress, waiting and blocked. On GitHub, open also lists the open pull requests, and merged and closed list those pull requests, newest first, 30 at a time" })),
	cursor: opt(str({ description: "list: where the merged and closed pull requests go on, from the previous list's answer; keep its states" })),
	tier: opt(int({ description: "Difficulty tier (1 hardest to 4 easiest), for file or classify by the orchestrator" })),
	agent: opt(str({ description: "Project agent to assign the work to" })),
	task: opt(str({ description: "What to tell the assigned agent beyond the work's own text" })),
	as: opt(str({ description: "done or dropped, for close" })),
	worktree: opt(
		union([str(), lit(false)], {
			description: "assign: the branch for a git worktree of the sub-chat, as `delegate`'s `worktree`; false to keep it in the project's folder; without it a worktree named for the work is made when the project's folder is a git repository and the agent's own setting is off",
		}),
	),
	from: opt(str({ description: "With `worktree`: what the new branch starts from, as `delegate`'s `from`" })),
	base: opt(str({ description: "pull_request: the branch to merge into; defaults to the repository's default branch" })),
	verdict: opt(str({ description: "review: approve, changes or comment" })),
};
const teamWorkParameters = obj({
	...workParameters,
	list: opt(str({ description: "The list to act on, by its name or id; default your team's list" })),
});
type TeamWorkExecute = ToolRegistration<typeof teamWorkParameters>["execute"];

/** The actor lookup is synchronous, from the same reading as the team rows; no reading means no agent visibility. */
export function createTeamWorkAdapters(execute: TeamWorkExecute, outside: WorkOutside, teamOfActor?: WorkActorTeam) {
	return {
		variant: defineTool({
			name: "work",
			description: workDescription + " In a project with teams, list names a list other than your team's, where your place in the project's tree lets you act on it.",
			parameters: teamWorkParameters,
			replay: "safe",
			execute,
		}),
		listsForDevice: projectWorkLists(outside, teamOfActor),
	};
}

const openStates: WorkState[] = ["open", "in_progress", "waiting", "blocked"];
const heldStates: WorkState[] = ["in_progress", "waiting", "blocked"];
const closedStates: WorkState[] = ["done", "dropped"];
const states: WorkState[] = [...openStates, ...closedStates];

type Row = {
	from: readonly WorkState[] | null;
	to: WorkState | "same" | "as";
	holder: "same" | "none" | "caller" | "assigned";
	agent: "any" | "holder" | "orchestrator" | "either";
	person?: true;
	switch?: SwitchName;
};

const table: Record<WorkAction, Row> = {
	file: { from: null, to: "open", holder: "none", agent: "any", person: true, switch: "fileWork" },
	take: { from: ["open"], to: "in_progress", holder: "caller", agent: "any" },
	assign: { from: ["open"], to: "in_progress", holder: "assigned", agent: "orchestrator", person: true, switch: "startAgents" },
	release: { from: heldStates, to: "open", holder: "none", agent: "either", person: true },
	wait: { from: ["in_progress", "blocked"], to: "waiting", holder: "same", agent: "holder" },
	block: { from: ["in_progress", "waiting"], to: "blocked", holder: "same", agent: "holder" },
	resume: { from: ["waiting", "blocked"], to: "in_progress", holder: "same", agent: "either", person: true },
	finish: { from: heldStates, to: "done", holder: "none", agent: "holder", switch: "closeWork" },
	close: { from: openStates, to: "as", holder: "none", agent: "orchestrator", person: true, switch: "closeWork" },
	reopen: { from: closedStates, to: "open", holder: "none", agent: "orchestrator", person: true },
	note: { from: states, to: "same", holder: "same", agent: "any", person: true }, // Explicit in work.act (4.2).
	edit: { from: states, to: "same", holder: "same", agent: "orchestrator", person: true },
	classify: { from: states, to: "same", holder: "same", agent: "orchestrator", person: true },
};

const pullActions: string[] = ["pull_request", "update_pull_request", "review", "merge", "send_back"] satisfies PullAction[];
const retained = <T>(value: T): T => JSON.parse(JSON.stringify(value));

// A list saved by an older pi² has `class` instead of `tier`. Neither model class implies a tier.
function readItem({ class: _oldClass, ...item }: WorkItem & { class?: unknown }): WorkItem {
	return isWorkTier(item.tier) ? item : { ...item, tier: null };
}
const conversationId = (id: number): ConversationId => id as unknown as ConversationId;
const numberId = (id: unknown): number => {
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error("id must be a work item's positive whole number");
	return id;
};
const filtered = (value: unknown): WorkState[] | undefined => {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((state) => !states.includes(state))) throw new Error(`states must be a list of work states: ${states.join(", ")}`);
	return value;
};
const actionOf = (value: unknown): WorkAction => {
	if (typeof value !== "string" || !Object.hasOwn(table, value)) throw new Error(`Unknown work action: ${String(value)}`);
	return value as WorkAction;
};
const projectId = (value: unknown): string => {
	if (typeof value !== "string") throw new Error("projectId must be a project's id");
	return value;
};
const liveProject = (project: Project | undefined, id: string, write = false): Project => {
	if (project === undefined || project.deletedAt !== undefined) throw new Error(`Unknown project: ${id}`);
	if (write && project.archivedAt !== undefined) throw new Error(PROJECT_ARCHIVED);
	return project;
};

function stringOf(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`${key} must be text`);
	return value;
}
function workTitle(value: string | undefined): string {
	const title = value?.trim() ?? "";
	if (title.length < 1 || title.length > 200) throw new Error("title must be 1 to 200 characters");
	return title;
}
function workText(value: string | undefined): string | undefined {
	if (value !== undefined && value.length > 20_000) throw new Error("text must be at most 20,000 characters");
	return value;
}
/** The most a `text_file` may hold (#662): more than any text the work list or GitHub takes, so their own limits say no first. */
const TEXT_FILE_MOST = 256 * 1024;

/**
 * Is `text` only the path of a file (#662), as `gh pr create --body-file` and `scripts/issue --body-file` take one? Then
 * it was meant as `text_file`, and posting it would put the path where the words should be. One line, and either
 * `$PI2_SCRATCH/…` or `@…` written as a path, or the path of a file that is there, relative to `root` or absolute.
 */
export function onlyAPath(text: unknown, root: string | undefined): boolean {
	if (typeof text !== "string") return false;
	const one = text.trim();
	if (one === "" || one.length > 1_024 || /[\r\n]/.test(one)) return false;
	if (/^\$(?:\{PI2_SCRATCH\}|PI2_SCRATCH)(?:\/|$)/.test(one) || /^@\S*[./]\S*$/.test(one)) return true;
	if (root === undefined && !one.startsWith("/") && !one.startsWith("~/")) return false;
	const path = one.startsWith("~/") ? resolve(homedir(), one.slice(2)) : resolve(root ?? "/", one);
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export const PATH_AS_TEXT = "text is only the path of a file: give the path as text_file, which reads the file, or put the words themselves in text.";

/**
 * `args` with a `text_file` read into `text` (#662), or a `text` that is only a path refused. The file is found as the
 * file tools find one (look.ts's `locate`): in the conversation's folder `root`, or its scratch folder for a path that
 * begins with `$PI2_SCRATCH`, and nowhere else. What it holds is then the text, with the same limits and the same
 * turning of the home folder into `~` on GitHub as a text given as `text`.
 */
export async function readTextFile(args: Record<string, unknown>, root: () => Promise<string>, scratchOf: () => string | undefined): Promise<void> {
	const file = args.text_file;
	if (file === undefined) {
		// The conversation's folder is looked up only for a text of one line, which is all a path can be.
		const one = typeof args.text === "string" && !/[\r\n]/.test(args.text.trim());
		if (one && onlyAPath(args.text, await root().catch(() => undefined))) throw new Error(PATH_AS_TEXT);
		return;
	}
	if (args.text !== undefined) throw new Error("Give text or text_file, not both.");
	if (typeof file !== "string" || file.trim() === "") throw new Error("text_file must be the path of a file.");
	// The scratch folder's real path, as `write` answers with it, is the folder `$PI2_SCRATCH` names, which `locate` takes.
	const own = isAbsolute(file) ? scratchOf() : undefined;
	const under = own === undefined ? undefined : [own, realpathSync(own)].find((folder) => file.startsWith(`${folder}/`));
	const written = under === undefined ? file : `$${SCRATCH_VARIABLE}${file.slice(under.length)}`;
	const there = await locate(await root(), written, scratchOf, "text_file reads a file");
	if ("refused" in there) throw new Error(`text_file: ${there.refused}`);
	const info = await stat(there.real);
	if (!info.isFile()) throw new Error(`text_file: ${there.here} is a folder, not a file.`);
	if (info.size > TEXT_FILE_MOST) throw new Error(`text_file: ${there.here} is larger than 256 KB, more than any text the work list or GitHub takes.`);
	const bytes = await readFile(there.real);
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new Error(`text_file: ${there.here} is not a text file.`);
	}
	if (text.includes("\0")) throw new Error(`text_file: ${there.here} is not a text file.`);
	args.text = text;
	delete args.text_file;
}

export const unknownItem = (id: number) => new Error(`Unknown work item: #${id}`);
export const canWrite = (access: Access | undefined) => access === "ask" || access === "full";
export const writeRefusal = "This agent's access does not let it change the work list.";
/** Whether `by` is the project's orchestrator, in its current conversation. */
export const orchestrates = (project: Project, by: Who) => by.kind === "agent" && by.conversationId === project.conversation && by.agentId === project.orchestratorId;

/**
 * News for the orchestrator of a change to the work list (6.4), in the commit that makes it: none for what the
 * orchestrator did itself, in its own conversation, which is not news to it (#466).
 */
export async function workNews(tx: Tx, project: Project, by: Who, text: string, ref: string, at = Date.now()): Promise<void> {
	if (orchestrates(project, by)) return;
	await addNews(tx, project.id, { kind: "work", text, ref, at });
}
const sameHolder = (holder: WorkItem["takenBy"] | undefined, by: Who) => by.kind === "agent" && holder?.agentId === by.agentId && holder.conversationId === by.conversationId;
const heldBy = (item: WorkItem | null, by: Who) => sameHolder(item?.takenBy, by);

/** What the tool answers an agent that takes what it holds already (#604): no error, and how to go on. */
export function yoursAlready(item: WorkItem, by: Who): string | undefined {
	if (!heldBy(item, by)) return undefined;
	return item.state === "in_progress" ? `#${item.id} is yours already: carry on.` : `#${item.id} is yours already, and ${item.state}: use resume to go on.`;
}

function actor(project: Project, by: Who, action: WorkAction, access?: Access): void {
	const row = table[action];
	if (by.kind === "person") {
		if (!row.person) throw new Error(`The person cannot use ${action}. Ask the agent holding the work, or use release or close.`);
		return;
	}
	if (access === undefined || !canWrite(access)) throw new Error(writeRefusal);
	if (row.agent === "orchestrator" && !orchestrates(project, by)) {
		throw new Error(action === "assign" ? "Only the orchestrator assigns work. Tell it in your report." : `Only the orchestrator can ${action} work. Tell it in your report.`);
	}
}

/**
 * Shared by both backends. Check the committed item again, even if a switch asked about an earlier read. `lead` is the
 * caller's role on a checked list, as the list owner's own committed check found it: given, it alone says whether the
 * caller may act as the orchestrator does on the table's holder-or-orchestrator rows, false as firmly as true, and the
 * project's top is not asked. Left out, the flat list's rule holds (`orchestrates`). It never grants an owner's action
 * or loosens a holder-only row; those are checked before and here as they were.
 */
export function checkWorkTransition(project: Project, item: WorkItem, action: WorkAction, by: Who, agentName: (id: string) => string = (id) => id, lead?: boolean): void {
	const row = table[action];
	const holder = item.takenBy;
	const leads = by.kind === "agent" && (lead === undefined ? orchestrates(project, by) : lead === true);
	if ((action === "take" || action === "assign") && holder !== null) {
		throw new Error(`#${item.id} is taken by ${agentName(holder.agentId)}, in sub-chat ${holder.conversationId}`);
	}
	// An issue a merged pull request closed under its holder: the holder still finishes it, with its summary (#604).
	if (action === "finish" && item.state === "done" && item.heldAtClose !== undefined) {
		if (by.kind === "agent" && !sameHolder(item.heldAtClose, by)) throw new Error(`Only the holder can finish #${item.id}. Tell the orchestrator in your report.`);
		return;
	}
	// Held, with no holder this tool knows: taken or paused with scripts/issue, or by hand on GitHub (#604). The tool knows
	// a holder only from its own comments, and does not guess one from the script's.
	if (holder === null && heldStates.includes(item.state) && (action === "take" || action === "assign" || (by.kind === "agent" && (row.agent === "holder" || (row.agent === "either" && !leads))))) {
		const said = `#${item.id} is ${item.state.replace("_", " ")}, but it was taken outside the work tool (with scripts/issue, or on GitHub by hand), so the tool knows no holder for it.`;
		const next = by.kind === "person" || leads ? " Release it first: that hands it over to the work tool." : " Keep it with what took it, or ask the orchestrator to release it, which hands it over to the work tool.";
		throw new Error(`${said}${next}`);
	}
	if (!row.from?.includes(item.state)) {
		const next = closedStates.includes(item.state) ? " Reopen it first." : item.state === "open" ? " Take or assign it first." : " Check the work list and choose an action for that state.";
		throw new Error(`#${item.id} is ${item.state}.${next}`);
	}
	if (by.kind === "agent" && (row.agent === "holder" || (row.agent === "either" && !leads)) && !heldBy(item, by)) {
		throw new Error(`Only the holder can ${action} #${item.id}. Tell the orchestrator in your report.`);
	}
}

/** Apply a checked row to a copy, shared by both backends. No external effects occur here. */
export function workTransition(before: WorkItem | null, id: number, action: WorkAction, by: Who, args: Record<string, unknown>, at: number, assigned?: NonNullable<WorkItem["takenBy"]>): WorkItem {
	const row = table[action];
	const text = stringOf(args, "text");
	const item: WorkItem = before === null
		? { id, title: workTitle(stringOf(args, "title")), text: workText(text) ?? "", state: "open", tier: null, takenBy: null, notes: [], result: null, filedBy: by, createdAt: at, updatedAt: at, closedAt: null }
		: readItem(retained(before));
	if (action === "classify" || (action === "file" && args.tier !== undefined)) {
		if (args.tier !== null && !isWorkTier(args.tier)) throw new Error("tier must be 1, 2, 3, 4, or null");
		item.tier = args.tier;
	}
	if (row.to === "as") {
		if (args.as !== "done" && args.as !== "dropped") throw new Error("as must be done or dropped");
		item.state = args.as;
	} else if (row.to !== "same") item.state = row.to;
	if (row.holder === "none") {
		item.takenBy = null;
		delete item.heldAtClose;
	}
	else if (row.holder === "caller" && by.kind === "agent") item.takenBy = { agentId: by.agentId, conversationId: by.conversationId };
	else if (row.holder === "assigned") {
		if (assigned === undefined) throw new Error("The assigned agent's sub-chat was not started.");
		item.takenBy = assigned;
	}
	if (action === "note" && !text?.trim()) throw new Error("text must say what to note");
	if ((action === "note" || action === "wait" || action === "block") && text?.trim()) item.notes.push({ at, by, text });
	if (action === "edit") {
		if (args.title !== undefined) item.title = workTitle(stringOf(args, "title"));
		if (text !== undefined) item.text = workText(text)!;
	}
	if (action === "finish" || action === "close") {
		item.closedAt = at;
		item.result = item.state === "done" ? text ?? null : null;
	} else if (action === "reopen") {
		item.closedAt = null;
		item.result = null;
	}
	if (before !== null && JSON.stringify(item) !== JSON.stringify(before)) item.updatedAt = at;
	return item;
}

type Launched = { holder: NonNullable<WorkItem["takenBy"]>; note?: string };
type Runner = (tx: Tx, project: Project, item: WorkItem) => Promise<Launched | { limit: LimitReading }>;
export type Call = { api: ToolExecutionApi; context: Context };
type Write = GithubWriting & { launch?: Runner };

/** The line of news for a change to a work item. */
export const workNewsText = (item: Pick<WorkItem, "id" | "title">, action: string, display?: WorkDisplay) =>
	`Work ${workNumber(item.id, display?.label)}${outsideMark(item.id, display)}: ${item.title.replace(/\s+/g, " ")} (${action}).`;

// ---- How the tool answers `list` and `show` (#595): a line an item, so that a whole backlog's prose is not read again at
// every later turn. `show` gives one item's text and notes; the newest notes come first, and a cut says what is left.

/** How much of an item's text `show` gives before it says the rest is elsewhere. */
const TEXT_SHOWN = 4_000;
/** How many characters of notes `show` gives before it says how many more there are. */
const NOTES_SHOWN = 4_000;
/** How many notes `show` gives at most, however short they are, and how much of one note. */
const NOTES_MOST = 12;
const NOTE_SHOWN = 1_200;

const STATE_WORDS: Record<WorkState, string> = { open: "open", in_progress: "in progress", waiting: "waiting", blocked: "blocked", done: "done", dropped: "dropped" };
const when = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")}Z`;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export type WorkOutside = (ref: Readonly<WorkRef>) => boolean;
/** Keep the identity separately from the name used in answers; an absent name is the one-list spelling. */
export type WorkListLabel = Readonly<{ list: string; listName?: string }>;
type WorkDisplay = { label: WorkListLabel; outside?: WorkOutside };

export async function workListLabelIn(tx: Tx, { project, list, owner }: WorkListTarget): Promise<WorkListLabel> {
	const multiple = (await listsOf(project.id, tx)).length > 1;
	return { list, ...(multiple ? { listName: list.startsWith("gh:") ? list.slice(3) : owner === project.id ? project.name : await teamName(owner, tx) } : {}) };
}
const workNumber = (id: number, label?: WorkListLabel) => label?.listName === undefined ? `#${id}` : `${label.listName} #${id}`;
const outsideMark = (id: number, display?: WorkDisplay) => display?.outside?.({ list: display.label.list, number: id }) === true ? " (from outside)" : "";

/** 15.11's below-top news, with canonical id data and no prose from the item. Routing belongs to the news producer. */
export function teamWorkNewsLine(item: Pick<WorkItem, "id" | "state">, display: WorkDisplay): { ref: string; text: string } {
	const ref = `${display.label.list} #${item.id}`;
	return { ref, text: `Item ${display.label.listName === undefined ? `#${item.id}` : ref} is ${STATE_WORDS[item.state]}${outsideMark(item.id, display)}.` };
}

/** "Worker, sub-chat 34", or "nobody". */
const holderWords = (item: WorkItem, name: (id: string) => string) =>
	item.takenBy === null ? "nobody" : `${name(item.takenBy.agentId)}, sub-chat ${item.takenBy.conversationId}`;

/** One line for a piece of work: its number, state, tier, who has it and in which sub-chat, when it last changed, and its title. */
function itemLine(item: WorkItem, name: (id: string) => string, display?: WorkDisplay): string {
	return `${workNumber(item.id, display?.label)}${outsideMark(item.id, display)} ${STATE_WORDS[item.state]} · ${tierWords(item)} · ${holderWords(item, name)} · changed ${when(item.updatedAt)} · ${oneLine(item.title)}`;
}

/** One line for a pull request: its number, state and draft, its checks and its review, each in a word, and its title. */
function pullLine(pull: PullSummary, label?: WorkListLabel): string {
	const checks = pull.checks === "none" ? "no checks" : `checks ${pull.checks}`;
	const newest = [...pull.findings].sort((one, other) => one.at - other.at).at(-1);
	const review = newest === undefined ? "no review" : newest.verdict === "approve" ? "approved" : newest.verdict === "changes" ? "changes requested" : "comments only";
	const state = pull.state === "merged" ? "merged" : pull.state === "closed" ? "closed" : pull.draft ? "open, a draft" : "open";
	if (pull.partial === true) return `${workNumber(pull.number, label)} pull request ${state} · ${oneLine(pull.title)}`;
	return `${workNumber(pull.number, label)} pull request ${state} · ${checks} · ${review} · ${oneLine(pull.title)}`;
}

/**
 * What `list` was asked for (#790): the items' states, and the pull requests' (open with `open`, the others with `merged`
 * or `closed`), and where the merged and closed ones go on from, `below` a number. With no `states`, the open items and
 * the open pull requests: the merged ones, most of a busy repository's listing, are left out unless asked for.
 */
type ListAsked = { work: WorkState[]; pulls: PullSummary["state"][]; below?: number };
const PULL_STATES: PullSummary["state"][] = ["merged", "closed"];
/** How many merged and closed pull requests one `list` gives, newest first; a cursor goes on from the last. */
const ENDED_PULLS_SHOWN = 30;

function listAsked(project: Project, given: unknown, cursor: unknown): ListAsked {
	if (given !== undefined && (!Array.isArray(given) || given.some((state) => !states.includes(state) && !PULL_STATES.includes(state)))) {
		throw new Error(`states must be a list of work states (${states.join(", ")}), or of pull requests' states, merged and closed`);
	}
	const asked: string[] = (given as string[] | undefined) ?? openStates;
	const pulls = asked.filter((state): state is PullSummary["state"] => PULL_STATES.includes(state as PullSummary["state"]));
	if (pulls.length > 0 && project.repository === null) throw new Error("merged and closed are states of pull requests, and this project's work is kept by pi², which has none.");
	const work = asked.filter((state): state is WorkState => states.includes(state as WorkState));
	if (asked.includes("open")) pulls.unshift("open");
	if (cursor === undefined) return { work, pulls };
	if (typeof cursor !== "string" || !/^[1-9]\d{0,9}$/.test(cursor.trim())) throw new Error("cursor must be the one a list gave, a pull request's number");
	if (!pulls.includes("merged") && !pulls.includes("closed")) throw new Error("cursor goes on through merged and closed pull requests: give it with the same states as the list that gave it");
	return { work, pulls, below: Number(cursor.trim()) };
}

/** How many there are, by state, so that a list says how the backlog stands without any of its words. */
function countWords(items: WorkItem[], pulls: PullSummary[]): string {
	const order: WorkState[] = [...openStates, ...closedStates];
	const byState = order
		.filter((state) => items.some((item) => item.state === state))
		.map((state) => `${items.filter((item) => item.state === state).length} ${STATE_WORDS[state]}`);
	const said = `${items.length} ${items.length === 1 ? "item" : "items"}${byState.length === 0 ? "" : `: ${byState.join(", ")}`}.`;
	if (pulls.length === 0) return said;
	const open = pulls.filter((pull) => pull.state === "open").length;
	return `${said} ${pulls.length} ${pulls.length === 1 ? "pull request" : "pull requests"}, ${open} of them open.`;
}

/**
 * The tool's `list` answer: a line an item, a line a pull request asked for, how many there are, and when GitHub was read.
 * The merged and closed pull requests come newest first, `ENDED_PULLS_SHOWN` at a time, with a cursor for the next ones;
 * an answer that goes on from a cursor gives only those, since the rest was in the answer that gave it (#790).
 */
function listAnswer(project: Project, items: WorkItem[], name: (id: string) => string, asked: ListAsked, display?: WorkDisplay): string {
	const pulls = project.repository === null || github === undefined ? [] : github.pulls(project);
	const newest = [...pulls].sort((one, other) => other.number - one.number);
	const open = asked.below === undefined && asked.pulls.includes("open") ? newest.filter((pull) => pull.state === "open") : [];
	const ended = newest.filter((pull) => pull.state !== "open" && asked.pulls.includes(pull.state) && (asked.below === undefined || pull.number < asked.below));
	const shown = ended.slice(0, ENDED_PULLS_SHOWN);
	const lines = (asked.below === undefined ? items : []).map((item) => itemLine(item, name, display));
	lines.push(...open.map((pull) => pullLine(pull, display?.label)), ...shown.map((pull) => pullLine(pull, display?.label)));
	if (ended.length > shown.length) {
		const more = ended.length - shown.length;
		lines.push(`${more} more ${more === 1 ? "pull request" : "pull requests"} ${asked.pulls.filter((state) => state !== "open").join(" or ")}: list again with the same states and cursor "${shown.at(-1)!.number}".`);
	}
	lines.push(countWords(asked.below === undefined ? items : [], pulls));
	const leftOut = pulls.filter((pull) => pull.state !== "open" && !asked.pulls.includes(pull.state)).length;
	if (leftOut > 0 && asked.below === undefined) lines.push(`${leftOut} merged or closed in the last seven days ${leftOut === 1 ? "is" : "are"} left out: list with states ["merged", "closed"] for them.`);
	if (project.repository !== null && github !== undefined) lines.push(github.listingNote(project));
	return lines.join("\n");
}

/** `text` cut at `most` characters, at a word or a line break where there is one, and how much was left out. */
function cut(text: string, most: number): { shown: string; rest: number } {
	if (text.length <= most) return { shown: text, rest: 0 };
	const window = text.slice(0, most);
	const at = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
	const shown = at > most * 0.6 ? window.slice(0, at) : window;
	return { shown, rest: text.length - shown.length };
}

/** Where the rest of a cut item is: its page on GitHub, or the tab that shows it. */
const restWords = (item: WorkItem) => (item.url === undefined ? "the project's Work tab shows it" : `the rest is on its page: ${item.url}`);

/** The tool's `show` answer: the item's line, its text, what finishing it said, and its notes. */
function showAnswer(item: WorkItem, name: (id: string) => string, display?: WorkDisplay): string {
	const lines = [itemLine(item, name, display)];
	const text = cut(item.text.trim(), TEXT_SHOWN);
	if (text.shown !== "") lines.push("", text.shown);
	if (text.rest > 0) lines.push(`[${text.rest} more characters of the text; ${restWords(item)}]`);
	if (item.result !== null && item.result.trim() !== "") lines.push("", `Done: ${item.result.trim()}`);
	if (item.notes.length > 0) {
		// A long item is read from its newest notes, which say where it stands now; a short one in the order it was written.
		const newestFirst = item.notes.length > NOTES_MOST || item.notes.reduce((all, note) => all + note.text.length, 0) > NOTES_SHOWN;
		const order = newestFirst ? [...item.notes].reverse() : item.notes;
		const shown: typeof item.notes = [];
		let used = 0;
		for (const note of order) {
			if (shown.length >= NOTES_MOST || (shown.length > 0 && used + note.text.length > NOTES_SHOWN)) break;
			shown.push(note);
			used += note.text.length;
		}
		lines.push("", `Notes (${item.notes.length})${newestFirst ? ", newest first" : ""}:`);
		for (const note of shown) {
			const who = note.by.kind === "person" ? "the person" : name(note.by.agentId);
			const said = cut(oneLine(note.text), NOTE_SHOWN);
			lines.push(`${when(note.at)}, ${who}: ${said.shown}${said.rest === 0 ? "" : ` [+${said.rest} characters]`}`);
		}
		const left = item.notes.length - shown.length;
		if (left > 0) lines.push(`[${left} more ${left === 1 ? "note" : "notes"}; ${restWords(item)}]`);
	}
	return lines.join("\n");
}

/**
 * `work` `list` and `show` as the orchestrator is answered them, with the same `states`, `cursor` and `id`: for a side
 * chat's `project_read` (sidechat.ts, docs/projects.md 6.7), which reads the work list and changes nothing. `show` cuts
 * an item's text and notes: they are given `mask` first, so that a key across a cut is masked whole. `list` cuts nothing.
 */
export async function readWork(engine: Engine, project: Project, action: "list" | "show", args: { states?: unknown; cursor?: unknown; id?: unknown }, mask: (text: string) => string, checked?: TeamWorkSite, outside?: WorkOutside): Promise<string> {
	if (checked !== undefined) return readListWork(engine, project, action, args, mask, checked, outside);
	const names = (id: string) => engine.agents()[id]?.name ?? id;
	if (action === "show") {
		const item = await backendFor(engine, project).show(project, numberId(args.id));
		const masked = { ...item, title: mask(item.title), text: mask(item.text), result: item.result === null ? null : mask(item.result), notes: item.notes.map((note) => ({ ...note, text: mask(note.text) })) };
		return showAnswer(masked, names);
	}
	const asked = listAsked(project, args.states, args.cursor);
	return listAnswer(project, await backendFor(engine, project).list(project, { states: asked.work }), names, asked);
}

async function readListWork(engine: Engine, project: Project, action: "list" | "show", args: { states?: unknown; cursor?: unknown; id?: unknown }, mask: (text: string) => string, checked: TeamWorkSite, outside?: WorkOutside): Promise<string> {
	if (checked.action !== action || checked.target.project.id !== project.id) throw new Error(PERMISSION_CHANGED);
	const harness = engine.harness(), context = engine.context();
	const check = async (tx: Tx) => {
		const site = await checkTeamWorkIn(tx, project.id, checked.by, action, checked.target.list, checked.invocation);
		if (site.binding !== checked.binding) throw new Error(PERMISSION_CHANGED);
		return site.target;
	};
	const read = await harness.commit(async (tx) => {
		const target = await check(tx);
		const label = await workListLabelIn(tx, target);
		const onGithub = target.list.startsWith("gh:");
		if (action === "show") {
			const id = numberId(args.id);
			return { target, label, id, item: onGithub ? undefined : await localWork.showIn(tx, target, id) };
		}
		// A local team list has no pull requests, even in a project whose own list is on GitHub.
		const listed = onGithub ? target.project : { ...target.project, repository: null };
		const asked = listAsked(listed, args.states, args.cursor);
		return { target, label, listed, asked, items: onGithub ? undefined : await localWork.listIn(tx, target, { states: asked.work }) };
	}, context);
	const githubRead = async <T>(load: (backend: WorkBackend) => Promise<T>): Promise<T> => {
		try {
			return await load(listWorkBackend(engine));
		} finally {
			// The external read cannot share the standing transaction. Even its error can name the item.
			await harness.commit(check, context).catch(() => { throw new Error(PERMISSION_CHANGED); });
		}
	};
	const names = (id: string) => engine.agents()[id]?.name ?? id;
	const display = { label: read.label, outside };
	if (read.id !== undefined) {
		const id = read.id;
		const item = read.item ?? await githubRead((backend) => backend.show(read.target, id));
		return showAnswer({ ...item, title: mask(item.title), text: mask(item.text), result: item.result === null ? null : mask(item.result), notes: item.notes.map((note) => ({ ...note, text: mask(note.text) })) }, names, display);
	}
	const { listed, asked } = read;
	const items = read.items ?? await githubRead((backend) => backend.list(read.target, { states: asked.work }));
	return listAnswer(listed, items, names, asked, display);
}

const tierWords = (item: WorkItem) => isWorkTier(item.tier) ? `tier ${item.tier}` : "no tier";
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The tool's answer to an action that changed an item (#636): what was done and to what, in a line, with the page of one
 * filed on GitHub. Never the item's text or notes: the model sent what it added, `show` reads the rest, and the answer is
 * read again at every later turn.
 */
export function actedAnswer(action: Exclude<WorkAction, "assign">, item: WorkItem, by: Who, args: Record<string, unknown>, name: (id: string) => string, label?: WorkListLabel): string {
	const named = `${workNumber(item.id, label)} “${oneLine(item.title)}”`;
	const holder = item.takenBy === null ? "held by nobody" : sameHolder(item.takenBy, by) ? "held by you" : `held by ${holderWords(item, name)}`;
	const standing = `${STATE_WORDS[item.state]}, ${holder}`;
	const notes = count(item.notes.length, "note", "notes");
	// A call read again after a crash answers from its receipt, with its `text_file` not read into `text` again (#662).
	const given = typeof args.text === "string" ? args.text : args.text_file;
	const noted = typeof given === "string" && given.trim() !== "";
	switch (action) {
		case "file":
			return [`Filed ${named}, ${tierWords(item)}.`, ...(item.url === undefined ? [] : [`Its page: ${item.url}`])].join("\n");
		case "take":
			return `Took ${named}: ${standing}.`;
		case "release":
			return `Released ${named}: ${standing}.`;
		case "wait":
		case "block":
			return `Marked ${named} ${STATE_WORDS[item.state]}, ${holder}${noted ? `, with your reason as a note (${notes})` : ""}.`;
		case "resume":
			return `Resumed ${named}: ${standing}.`;
		case "finish":
			return `Finished ${named}: ${STATE_WORDS[item.state]}${item.result === null ? "" : ", with your summary"}.`;
		case "close":
			return `Closed ${named} as ${STATE_WORDS[item.state]}.`;
		case "reopen":
			return `Reopened ${named}: ${standing}.`;
		case "note":
			return `Noted on ${named} (${notes}).`;
		case "edit": {
			const parts = [...(args.title === undefined ? [] : ["title"]), ...(given === undefined ? [] : ["text"])];
			return parts.length === 0 ? `Nothing to edit in ${named}: give a title or a text.` : `Edited ${named}: its ${parts.join(" and ")}.`;
		}
		case "classify":
			return `Classified ${named}: ${tierWords(item)}.`;
	}
}

/**
 * Check, in the commit `tx`, that `by` may make `action` now (both backends): the project live and not archived, with the
 * kind of list expected; for an agent, its conversation current in the project, its access, its role, and the switch it
 * was asked about still the one that holds. Answers the project and the agents as stored.
 */
export async function checkWriterIn(tx: Tx, projectId: string, by: Who, action: WorkAction, writing: { call?: Call; gate?: WorkGate; checkIn?: WorkCheck }, onGithub: boolean): Promise<{ project: Project; agents: Record<string, AgentProfile> }> {
	const current = liveProject((await tx.doc(Projects)).projects[projectId], projectId, true);
	if ((current.repository !== null) !== onGithub) throw new Error("The project's work list changed. Look at it again.");
	const meta = by.kind === "agent" ? (await tx.doc(Library)).conversations[String(by.conversationId)] : undefined;
	const agents = (await tx.doc(Agents)).agents;
	if (by.kind === "agent" && (meta?.projectId !== current.id || isPutAway(meta) || runsAs(meta, agents) !== by.agentId || current.earlier.includes(by.conversationId))) {
		throw new Error("Use work from a current conversation in this project.");
	}
	actor(current, by, action, meta?.access);
	const gate = table[action].switch;
	if (by.kind === "agent") {
		const { call, gate: checked } = writing;
		const site = await switchSiteIn(tx, projectId, by.conversationId, by.agentId, table[action].agent === "orchestrator", legacyList(current));
		if (checked !== undefined && (site !== checked.site || checked.list !== legacyList(current))) throw new Error(PERMISSION_CHANGED);
		if (gate !== undefined) {
			if (call === undefined) throw new Error(PERMISSION_CHANGED);
			await checkSwitchIn(tx, { conversationId: by.conversationId, task: String(call.api.taskId), call: call.api.callId }, gate, checked?.permission);
		}
	}
	if (by.kind === "agent" && (agents[by.agentId] === undefined || agents[by.agentId]?.removedAt !== undefined)) throw new Error(`Unknown agent: ${by.agentId}`);
	if (writing.checkIn !== undefined) await writing.checkIn(tx);
	return { project: current, agents };
}

function offersWork(project: Project | undefined, id?: number): boolean {
	return project !== undefined && project.archivedAt === undefined && project.deletedAt === undefined && (id === undefined || !project.earlier.includes(id));
}

/** Wakes admit their own input, without main.ts's syncTools. Refresh just work at that same boundary. */
export async function syncWorkForInput(tx: Tx, id: ConversationId, meta: Meta | undefined): Promise<void> {
	if (meta?.projectId === undefined) return;
	const offered = offersWork((await tx.doc(Projects)).projects[meta.projectId], id as number);
	const stored = await tx.doc(AgentDoc, id);
	if (!Array.isArray(stored.tools) || stored.tools.includes("work") === offered) return;
	stored.tools = offered ? [...stored.tools, "work"] : stored.tools.filter((name) => name !== "work");
}

function backendFor(engine: Engine, project: Project, writing: Write = {}): LegacyWorkBackend {
	if (project.repository === null) return localWorkBackend(engine, writing);
	const backend = githubWorkBackend(project, { call: writing.call, gate: writing.gate, assign: writing.assign, checkIn: writing.checkIn });
	if (backend === undefined) throw new Error("GitHub work is not available yet.");
	return backend;
}

function localWorkBackend(engine: Engine, { call, launch, gate }: Write): LegacyWorkBackend {
	const stored = async () => (await engine.harness().snapshot(Work, engine.context()))?.projects ?? {};
	return {
		list: async (project, { states }) => Object.values((await stored())[project.id]?.items ?? {}).map(readItem).filter((item) => states === undefined || states.includes(item.state)),
		show: async (project, id) => {
			const item = (await stored())[project.id]?.items[String(id)];
			if (item === undefined) throw unknownItem(id);
			return readItem(item);
		},
		apply: async (project, action, id, by, args) => {
			const commit = async (tx: Tx) => {
				const receipt = call === undefined ? undefined : await tx.doc(WorkCall, call.api.taskId);
				if (receipt?.call === call?.api.callId && receipt !== undefined) {
					if (receipt.refused !== undefined) return { refused: receipt.refused };
					if (receipt.item !== null) return readItem(retained(receipt.item));
				}
				const { project: current, agents } = await checkWriterIn(tx, project.id, by, action, { call, gate }, false);
				const doc = await tx.doc(Work);
				if (doc.projects[project.id] === undefined) doc.projects[project.id] = { items: {}, next: 1 };
				const list = doc.projects[project.id]!;
				const key = id ?? list.next;
				const before = id === null ? null : list.items[String(id)] ?? null;
				if (id !== null && before === null) throw unknownItem(id);
				if (before !== null) checkWorkTransition(current, before, action, by, (id) => agents[id]?.name ?? id);
				const at = Date.now();
				const assigned = action === "assign" && before !== null ? await launch?.(tx, current, before) : undefined;
				if (assigned !== undefined && "limit" in assigned) {
					if (by.kind === "person") throw limitError(assigned.limit);
					const refused = limitRefusal(assigned.limit, current.conversation !== null);
					if (receipt !== undefined && call !== undefined) {
						receipt.call = call.api.callId;
						receipt.refused = refused;
					}
					return { refused };
				}
				const item = workTransition(before, key, action, by, args, at, assigned?.holder);
				if (id === null) list.next += 1;
				if (before === null || JSON.stringify(before) !== JSON.stringify(item)) {
					const change = await recordWork(tx, { projectId: project.id, action, by, before: before === null ? null : retained(before), after: item, ...(call === undefined ? {} : { callId: call.api.callId }) });
					if (receipt !== undefined && change !== undefined) receipt.change = change;
					await workNews(tx, current, by, workNewsText(item, action), String(item.id), at);
					list.items[String(key)] = item;
				}
				if (receipt !== undefined && call !== undefined) {
					receipt.call = call.api.callId;
					receipt.item = item;
					if (assigned?.note !== undefined) receipt.note = assigned.note;
				}
				return item;
			};
			const result = await (call === undefined ? engine.harness().commit(commit, engine.context()) : call.api.commit(commit, call.context));
			if ("refused" in result) throw new Error(result.refused);
			return result;
		},
	};
}

/**
 * The sub-chat of an assignment, made empty: `launchAssignment` gives it its task and starts it, inside the commit that
 * claims the work. Made on its own first so that a worktree can be made for it before the work is claimed (#596), as
 * `delegate` makes its sub-chat before handing it anything.
 */
async function newSubChat(tx: Tx, project: Project, target: AgentProfile, agent: AgentChange, title: string, parent: number): Promise<number> {
	const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
	const id = child.id as unknown as number;
	await configure(tx, child.id, agent);
	const now = Date.now();
	(await tx.doc(Library)).conversations[String(id)] = { title, parent, projectId: project.id, createdAt: now, updatedAt: now, access: target.access, agentId: target.id, ...(target.allowEverything ? { allowEverything: true as const } : {}) };
	return id;
}

/** The branch named for a piece of work (#596): `work-12-tidy-the-login`, or `work-12` when its title has no words. */
export function branchForWork(item: Pick<WorkItem, "id" | "title">, listNamespace?: string): string {
	const slug = branchSlug(item.title);
	const number = listNamespace === undefined ? `work-${item.id}` : `work-${listNamespace}-${item.id}`;
	return slug === "" ? number : `${number}-${slug}`;
}

/** `worktree` and `from` of an assignment, checked as `delegate` checks them (#596). */
function checkWorktreeArgs(args: Record<string, unknown>): void {
	const given = args.worktree;
	if (given !== undefined && given !== false && (typeof given !== "string" || given.trim() === "")) {
		throw new Error('`worktree` needs a branch name, such as "fix-login-timeout", or false for the project\'s folder.');
	}
	if (args.from !== undefined && typeof args.from !== "string") throw new Error("`from` must be a branch, a tag or a commit");
	if (args.from !== undefined && (given === undefined || given === false)) throw new Error("`from` says where a sub-chat's worktree starts; pass it with `worktree`.");
}

/**
 * The worktree an assignment's sub-chat should get (#596), or undefined for none: `worktree: false` asks for the
 * project's folder itself, a branch name is as given, and with neither one named for the work is made when the project's
 * folder is a git repository and the agent's own setting is off. An agent whose setting is on already gets its one
 * worktree, which is not made twice.
 */
async function plannedWorktree(project: Project, item: Pick<WorkItem, "id" | "title">, target: AgentProfile, options: { worktree?: unknown; from?: unknown }, folder: string | null): Promise<{ branch: string; from?: string } | undefined> {
	const from = typeof options.from === "string" && options.from.trim() !== "" ? options.from.trim() : undefined;
	const given = options.worktree;
	if (given === false) return undefined;
	if (typeof given === "string") return { branch: given.trim(), ...(from === undefined ? {} : { from }) };
	// An agent whose own setting gives every conversation a worktree: its one, on the branch pi² names for the sub-chat,
	// when the sub-chat's folder is in a repository, as `delegate` gives it (#604).
	if (target.worktree === true) {
		const branch = await subChatBranch(undefined, target, folder);
		return branch === undefined ? undefined : { branch };
	}
	if (project.folder === null || (await repoOf(project.folder)) === undefined) return undefined;
	return { branch: branchForWork(item), ...(from === undefined ? {} : { from }) };
}

/** An assignment stopped before handing work over; git's reason may name a path on the Mac. */
export class AssignmentWorktreeError extends Error {}

type Reader = DocumentReader & { commit<T>(edit: (tx: Tx) => Promise<T>, context: Context): Promise<T> };

const whoPerson: Who = { kind: "person" };
const toolText = (text: string) => [{ type: "text" as const, text }];
const NO_SUBMIT = "This project has no current orchestrator conversation. Start one before assigning work.";
const watchKey = (id: number) => `work:assign:${id}`;

const otherRepository = "This team's GitHub work list is not available yet.";
const startChanged = "The list changed while this was being started. Look at it again.";
const teamOwned = (list: unknown): list is string => typeof list === "string" && list.startsWith("pi2:t-");
/**
 * Whether `held`, the list a flat assignment's limit card was held on (`Start.list`), is `now`, the project's list as it
 * is (#1694): a repository's owner and name without regard to case, as GitHub and 15.6 compare them; a list kept by pi²
 * exactly. A card held before its list was kept names none, and proves nothing.
 */
const sameFlatList = (held: unknown, now: string) => typeof held === "string" && (held === now || (held.startsWith("gh:") && now.startsWith("gh:") && held.toLowerCase() === now.toLowerCase()));
const noOutside: WorkOutside = () => false;
let teamRouting: ReturnType<typeof teamWorkParts> | undefined;
let publishWork: ((force?: boolean) => void) | undefined;
type LegacyMutate = (project: Project, by: Who, action: WorkAction, id: number | null, args: Record<string, unknown>, call?: Call,
	onStarted?: (note: string | undefined) => void, check?: WorkCheck) => Promise<WorkItem>;
let legacyMutation: LegacyMutate;
let followLegacyAssignment: (item: WorkItem) => Promise<void>;
let teamLists: Record<string, WorkItem[]> | undefined;
let deviceStandingIn: typeof import("./remote.ts").liveDeviceStandingIn;
let unknownListWords: typeof import("./devices.ts").unknownListWords;
let actorTeams: ReadonlyMap<number, string> | undefined;
const actorTeam: WorkActorTeam = (id) => actorTeams?.get(id);
async function workActorsIn(tx: Tx, projects: Awaited<ReturnType<typeof teamsEventIn>>["projects"]) {
	const agents = (await tx.doc(Agents)).agents, library = (await tx.doc(Library)).conversations;
	const memberships = (await tx.doc(Teams)).projects;
	const actors = new Map<number, string>();
	for (const [id, meta] of Object.entries(library)) {
		const projectId = meta.projectId, agent = runsAs(meta, agents);
		if (projectId === undefined || projects[projectId] === undefined || agent === undefined || agents[agent]?.projectId !== projectId || agents[agent]?.removedAt !== undefined) continue;
		const entry = memberships[projectId]!;
		const team = Object.hasOwn(entry.members, agent) ? entry.members[agent] : Object.values(entry.teams).find((row) => row.lead === agent)?.id ?? projectId;
		if (typeof team === "string") actors.set(Number(id), team);
	}
	return actors;
}
type TeamCard = NonNullable<TeamAssignDeps["card"]>;
/** What Start Anyway on a team's own list takes from the engine (`teamWorkParts`); a test gives a fixture's own. */
export type TeamCardParts = {
	project(id: string): Project | undefined;
	commit<T>(edit: (tx: Tx) => Promise<T>): Promise<T>;
	/** The person's site to assign on `list` (`checkTeamWorkIn`), with no client: a device is proved by `proof` alone. */
	siteIn(tx: Tx, project: Project, list: unknown): Promise<TeamWorkSite>;
	prepare(site: TeamWorkSite, item: WorkItem, card: TeamCard, checkIn?: WorkCheck): Promise<TeamAssignment>;
};

/**
 * Start Anyway on a held assignment's limit card on a team's own list (15.6), prepared as the person's assignment by the
 * one `work` makes. From a paired device (15.13) only with the exact live proof `claim` checked (needs.ts,
 * `NeedDeviceProof`), never with a device's id alone. Then, in the first commit and again in every commit of the
 * preparation (the worktree's steps among them) and in the launch's commit, the proof's client stands, may see the card
 * as committed, unchanged, its list and its item, and the person's authority to assign there holds as first read. A
 * device no longer standing, or a card gone or hidden from it, or its list hidden, is answered as `claim` answers it:
 * gone (3.9), whatever else changed. A card it still sees that changed, a changed site, or an item missing or hidden, is
 * told as a list that changed. Any other refusal keeps its words only while all of that is still proved. Whatever was
 * made for the start goes (`prepareTeamAssignment`, `settle`).
 */
export async function prepareTeamCard(parts: TeamCardParts, need: TeamCard, device?: string, proof?: NeedDeviceProof): Promise<{ site: TeamWorkSite; assignment: TeamAssignment }> {
	if (device !== undefined && proof?.device !== device) throw new Error(startChanged);
	const project = parts.project(need.projectId);
	if (project === undefined) throw new Error(startChanged);
	const { list, work: id } = need.start;
	if (proof === undefined) {
		const site = await parts.commit((tx) => parts.siteIn(tx, project, list)).catch(() => { throw new Error(startChanged); });
		const item = await parts.commit((tx) => localWork.showIn(tx, site.target, id!));
		return { site, assignment: await parts.prepare(site, item, need) };
	}
	const held = JSON.stringify(need);
	// Once prepared, only the launch asks, in the commit where `claim` has just taken the card off the list.
	let launching = false;
	// The device's own standing, and the card and its list as it may see them, answer as `claim` does: gone (3.9).
	const proved = async (check: () => Promise<boolean>) => {
		let ok = false;
		try { ok = await check(); } catch { /* A proof that throws proves nothing, and says nothing of why. */ }
		if (!ok) throw new Error(GONE);
	};
	const provenIn = async (tx: Tx, first?: TeamWorkSite) => {
		await proved(async () => await proof.standingIn(tx) === undefined);
		let stored: string | undefined;
		await proved(async () => {
			const card = (await needsIn(tx)).items[need.id];
			stored = card === undefined ? undefined : JSON.stringify(card);
			return stored !== undefined || launching;
		});
		// A changed card is judged as it is now, so that one the device may no longer see does not say it changed.
		await proved(async () => await proof.seesIn(tx, JSON.parse(stored ?? held)) === true);
		await proved(() => deviceSeesWorkListIn(tx, project.id, list));
		if (stored !== undefined && stored !== held) throw new Error(startChanged);
		try {
			const site = await parts.siteIn(tx, project, list);
			if (first !== undefined && site.binding !== first.binding) throw new Error();
			const item = await localWork.showIn(tx, site.target, id!);
			if ((await itemProjectionIn(tx))(item) === undefined) throw new Error();
			return { site, item };
		} catch { throw new Error(startChanged); } // A changed site, or an item missing or hidden: as a list that changed.
	};
	const { site, item } = await parts.commit((tx) => provenIn(tx));
	try {
		const assignment = await parts.prepare(site, item, need, async (tx) => { await provenIn(tx, site); });
		launching = true;
		return { site, assignment };
	} catch (error) {
		// A refusal's own words only while everything is still proved; else what the proof says now, never its own words.
		const now = await parts.commit((tx) => provenIn(tx, site)).then(() => undefined,
			(refused) => new Error(refused instanceof Error && refused.message === GONE ? GONE : startChanged));
		throw now ?? error;
	}
}

export async function itemProjectionIn(tx: Tx) {
	const { projects } = await teamsEventIn(tx, "device", false);
	const actors = await workActorsIn(tx, projects);
	const teams = new Set(Object.entries(projects).flatMap(([top, row]) => [top, ...row.teams.map(({ id }) => id)]));
	return (item: WorkItem) => workItemForDevice(item, (actor) => teams.has(actors.get(actor.conversationId) ?? ""));
}

function teamWorkParts(host: Host, engine: Engine) {
	const context = engine.context();
	const read = engine.harness();
	const commit = <T>(edit: (tx: Tx) => Promise<T>, call?: Call) => call === undefined ? read.commit(edit, context) : call.api.commit(edit, call.context);
	const names = (id: string) => host.agent(id)?.name ?? id;
	const invocationOf = (call?: Call) => call === undefined ? undefined : { task: String(call.api.taskId), call: call.api.callId };
	const siteIn = async (tx: Tx, project: Project, by: Who, action: TeamWorkAction, requested: unknown, call?: Call, client?: Client) => {
		if (client?.device !== undefined) {
			const gone = await deviceStandingIn(tx, client);
			if (gone !== undefined) throw new Error(gone);
			const list = requested === undefined ? legacyList(project) : requested;
			if (!await deviceSeesWorkListIn(tx, project.id, list)) throw new Error(unknownListWords(list));
		}
		return checkTeamWorkIn(tx, project.id, by, action, requested, invocationOf(call));
	};
	const again = (site: TeamWorkSite, call?: Call, client?: Client): WorkCheck => async (tx) => {
		const now = await siteIn(tx, site.target.project, site.by, site.action, site.target.list, call, client);
		if (now.binding !== site.binding) throw new Error(PERMISSION_CHANGED);
	};
	const stage = async (tx: Tx, site: TeamWorkSite, result: { before: WorkItem | null; item: WorkItem; note?: string }, call?: Call) => {
		const { by, target, action } = site, { project, owner, list } = target, { before, item, note } = result;
		const label = await workListLabelIn(tx, target);
		let change: number | undefined;
		if (JSON.stringify(before) !== JSON.stringify(item)) {
			change = await recordWork(tx, { projectId: project.id, action: action as WorkAction, by, before, after: item, callId: call?.api.callId,
				...(teamOwned(list) ? { list } : {}), listName: label.listName });
			if (owner === project.id) await workNews(tx, project, by, workNewsText(item, action, { label, outside: noOutside }), String(item.id));
			else if (by.kind !== "agent" || by.conversationId !== site.lead.conversationId) {
				await addTeamNews(tx, owner, { kind: "work", ...teamWorkNewsLine(item, { label, outside: noOutside }) });
			}
		}
		if (call !== undefined) await workReceipt(tx, call, { item, change, note, ...label });
	};
	const prepareAssign = async (site: TeamWorkSite, item: WorkItem, args: Record<string, unknown>, call?: Call,
		authorize?: TeamAssignDeps["authorize"], card?: TeamAssignDeps["card"], checkIn?: WorkCheck) =>
		(await import("./teamworkassign.ts")).prepareTeamAssignment(site, site.by, item, args as TeamAssignArgs, {
			read: call?.api ?? read, context: call?.context ?? context, invocation: invocationOf(call), authorize, card, checkIn,
			agentChange: (target) => host.agentChange(target, { subChat: true }), outside: () => false,
			overBudget: () => engine.overBudget(), log: (...words) => engine.log(...words),
		});
	const run = async (site: TeamWorkSite, action: WorkAction, id: number | null, args: Record<string, unknown>, call?: Call, client?: Client) => {
		const { target, by } = site;
		const check = again(site, call, client);
		const recheck: WorkCheck = client?.device === undefined || id === null || !teamOwned(target.list) ? check : async (tx) => {
			await check(tx);
			if (!(await itemProjectionIn(tx))(await localWork.showIn(tx, target, id))) throw unknownItem(id);
		};
		let note: string | undefined;
		if (target.list.startsWith("gh:")) {
			if (target.list !== legacyList(target.project) || target.owner !== target.project.id) throw new Error(otherRepository);
			const item = await legacyMutation(target.project, by, action, id, args, call, (value) => { note = value; }, recheck);
			if (action === "assign") await followLegacyAssignment(item);
			return { item, note };
		}
		if (action === "assign" && site.lead.conversationId === null) throw new Error("This list's lead has no current conversation. It needs one before work can be assigned there.");
		const before = id === null || table[action].switch === undefined ? undefined : await commit(async (tx) => {
			await recheck(tx);
			return localWork.showIn(tx, target, id);
		}, call);
		const authorize = async (): Promise<TeamWorkAuthorization> => {
			if (site.switchName === undefined) return { site, permission: { ok: true, by: "switch" } };
			const label = workNumber(id ?? 0, await commit((tx) => workListLabelIn(tx, target), call));
			const who = typeof args.agentId === "string" ? names(args.agentId) : "";
			const what = action === "assign" ? `Start ${who} on work ${label} “${before!.title}”?` : action === "file" ? `File work “${workTitle(stringOf(args, "title"))}”?` : `${action === "finish" ? "Finish" : "Close"} work ${label} “${before!.title}”?`;
			const permission = await requireSwitch({ conversationId: by.kind === "agent" ? by.conversationId : 0, id: String(call!.api.taskId), callId: call!.api.callId,
				tool: "work", arguments: { action, id, ...args }, ...call! }, site.switchName, what);
			if (!permission.ok) throw new Error(permission.reason);
			return { site, permission };
		};
		if (action !== "assign") {
			const authorization = by.kind === "agent" ? await authorize() : undefined;
			return { item: await listWorkBackend(engine, { call, site, authorization, checkIn: recheck, appliedIn: (tx, checked, done) => stage(tx, checked, done, call) }).apply(target, action, id, by, args) };
		}
		const assignment = await prepareAssign(site, before!, args, call, authorize, undefined, recheck);
		let committed = false;
		try {
			const launched = await commit(async (tx) => {
				const result = await assignment.launchIn(tx);
				if (!("limit" in result)) await stage(tx, site, result, call);
				else if (call !== undefined) await workReceipt(tx, call, { item: null, list: target.list, refused: limitRefusal(result.limit, true) });
				return result;
			}, call);
			committed = true;
			if ("limit" in launched) throw by.kind === "person" ? limitError(launched.limit) : new Error(limitRefusal(launched.limit, true));
			return launched;
		} finally { await assignment.settle(committed); }
	};
	const card = async (need: TeamCard, device?: string, proof?: NeedDeviceProof) => {
		const value = await prepareTeamCard({
			project: (id) => allProjects()[id], commit: (edit) => commit(edit),
			siteIn: (tx, project, list) => siteIn(tx, project, whoPerson, "assign", list),
			prepare: (site, item, held, checkIn) => prepareAssign(site, item, { agentId: held.start.agentId }, undefined, undefined, held, checkIn),
		}, need, device, proof);
		return { value, settle: (committed: boolean) => value.assignment.settle(committed) };
	};
	return { read, context, commit, siteIn, again, stage, card, run, names };
}

const routed = (projectId: unknown, list: unknown) => teamRouting !== undefined && (teamOwned(list) || (typeof projectId === "string" && teamWorkOnNow(projectId)));

/**
 * The person's read of a team's GitHub list (`work.list`), which runs outside any commit: the site is checked again in a
 * commit after it, whether it answered or failed, and a check that fails withholds the items and GitHub's own error.
 * It fails as lost access, unless the reader is a paired device's session and the store itself failed under it (#1254):
 * that error goes on as it was, as at the first check, so the phone is told the Reading row's words for a failed store by
 * deviceRequestRefusal, not a changed permission. Any other connection is answered with a refusal's own message, so a
 * store's error, whose SQLite words can name the Mac's path, would reach it as it is: it is told a changed permission, as
 * before. Only the error itself is asked, never what it was caused by.
 */
export async function githubListRechecked<T>(read: () => Promise<T>, recheck: () => Promise<unknown>, device: boolean): Promise<T> {
	try { return await read(); }
	finally { await recheck().catch((error: unknown) => { throw device && isStorageFailure(error) ? error : new Error(PERMISSION_CHANGED); }); }
}

async function personWork(project: Project, action: WorkAction | "list", args: Record<string, unknown>, client?: Client) {
	const { commit, siteIn, again, run } = teamRouting!;
	const requested = args.list;
	if (!teamWorkOnNow(project.id)) throw new Error(unknownListWords(requested));
	const site = await commit((tx) => siteIn(tx, project, whoPerson, action, requested, undefined, client));
	if (action === "list") {
		const states = filtered(args.states), target = site.target;
		const check = again(site, undefined, client);
		const onGithub = target.list.startsWith("gh:");
		let items: WorkItem[];
		if (!onGithub) items = await commit(async (tx) => {
			await check(tx);
			const raw = await localWork.listIn(tx, target, { states });
						if (!teamOwned(target.list) || client?.device === undefined) return raw;
			const show = await itemProjectionIn(tx);
			return raw.flatMap((item) => show(item) ?? []);
		});
		else items = await githubListRechecked(() => githubListShim(githubWorkBackend).list(target, { states }), () => commit(check), client?.device !== undefined);
		return { items, readAt: onGithub ? github?.readAt(project) ?? null : null };
	}
	const id = action === "file" ? null : numberId(args.id);
	const result = await run(site, action, id, args, undefined, client);
	if (action === "file") return { id: result.item.id };
	const item = client?.device !== undefined && teamOwned(site.target.list) ? await commit(async (tx) => {
		if (!await deviceSeesWorkListIn(tx, project.id, site.target.list)) return;
		return (await itemProjectionIn(tx))(result.item);
	}) : result.item;
	if (item === undefined) return {};
	return action !== "assign" ? { item } : { item, conversation: item.takenBy!.conversationId, ...(result.note === undefined ? {} : { note: result.note }) };
}

export const teamWorkFeature: Feature = (host, engine) => {
	const variant = createTeamWorkAdapters(async ({ action, id, list, ...args }, api, context) => {
		try {
			const route = teamRouting!;
			const number = Number(api.conversationId), call = { api, context };
			const project = inProject(number), agentId = runsAs(host.meta(api.conversationId), engine.agents());
			if (project === undefined || agentId === undefined) throw new Error("Use work from a current conversation in this project.");
			const by = { kind: "agent", agentId, conversationId: number } as const;
			const selected = action === "list" || action === "show" || pullActions.includes(action) ? action as TeamWorkAction : actionOf(action);
			const site = await route.commit((tx) => route.siteIn(tx, project, by, selected, list, call), call);
			const { target, canSetTier } = site;
			if (selected === "list" || selected === "show") return { output: toolText(await readWork(engine, project, selected, { ...args, id }, (text) => text, site, noOutside)) };
			if (target.list.startsWith("gh:") && (target.owner !== project.id || target.list !== legacyList(project))) throw new Error(otherRepository);
			const recheck = route.again(site, call);
			if (target.list.startsWith("gh:")) await route.commit(async (tx) => {
				await recheck(tx);
				const receipt = await tx.doc(WorkCall, api.taskId), bound = receipt.finishTarget;
				if (bound?.call === api.callId && (bound.project !== project.id || bound.list !== target.list)) throw new Error(PERMISSION_CHANGED);
				receipt.finishTarget = { call: api.callId, project: project.id, list: target.list };
			}, call);
			const receipt = await workReceiptOf(call);
			if (receipt !== undefined && (receipt.list ?? legacyList(project)) !== target.list) throw new Error(PERMISSION_CHANGED);
			if (receipt?.refused !== undefined) throw new Error(receipt.refused);
			if (receipt === undefined) await readTextFile(args, () => rootOf(api, host.scratchFolder(), context), () => conversationScratch(api.conversationId));
			if (pullActions.includes(action)) {
				if (github === undefined) throw new Error("GitHub work is not available yet.");
				const done = await github.pull(project, action as PullAction, by, { id, ...args }, call, recheck);
				return { output: toolText(done.text), ...(done.change === undefined ? {} : { details: { change: done.change } }) };
			}
			const act = selected as WorkAction;
			const tierOmitted = act === "file" && !canSetTier && args.tier !== undefined;
			if (tierOmitted) delete args.tier;
			if (args.tier !== undefined && !isWorkTier(args.tier)) throw new Error("tier must be 1, 2, 3, or 4");
			const assignmentArgs = act === "assign" && !target.list.startsWith("gh:") && receipt?.item == null ? { ...args, agentId: Object.values(engine.agents()).find((agent) => agent.projectId === project.id && agent.removedAt === undefined && (agent.id === args.agent || agent.name.toLowerCase() === args.agent?.toLowerCase()))?.id ?? args.agent ?? "" } : args;
			const item = receipt?.item ?? (await route.run(site, act, act === "file" ? null : numberId(id), assignmentArgs, call)).item;
			const done = await workReceiptOf(call), change = done?.change;
			const label = done?.list === undefined ? await route.commit((tx) => workListLabelIn(tx, target), call) : { list: done.list, listName: done.listName };
			const recorded: { change?: number } = change === undefined ? {} : { change };
			if (act !== "assign") {
				const text = actedAnswer(act, item, by, args, route.names, label);
				return { output: toolText(text + (tierOmitted ? "\nFiled without a tier: only the list's lead sets tiers." : "")), details: { id: item.id, state: item.state, ...recorded } };
			}
			const holder = item.takenBy!, name = route.names(holder.agentId);
			const title = host.meta(conversationId(holder.conversationId))?.title ?? titleOf(args.title) ?? titleOf(item.title)!;
			const own = await worktreeOf(api, holder.conversationId, context);
			const place = own === undefined ? undefined : `The sub-chat works in a worktree of its own at ${own.path}, on the branch ${own.branch}.`;
			return { output: toolText([startedWords(holder.conversationId, name, title, handOffWords(number)), place, done?.note].filter(Boolean).join("\n\n")), details: { conversationId: holder.conversationId, agentId: holder.agentId, agentName: name, ...recorded } };
		} catch (error) { return { output: toolText(error instanceof Error ? error.message : String(error)), isError: true }; }
	}, noOutside, actorTeam);
	return { get teamTools() { return Object.keys(allProjects()).some(teamWorkOnNow) ? [variant.variant] : []; }, start: async () => {
		const route = teamRouting = teamWorkParts(host, engine);
		wireListsForDevice("work", variant.listsForDevice);
		deviceStandingIn = (await import("./remote.ts")).liveDeviceStandingIn;
		unknownListWords = (await import("./devices.ts")).unknownListWords;
		const { wireWorkRefPreparation } = await import("./teamtool.ts");
		wireWorkRefPreparation(async ({ api, context }) => (await prepareWorkResolvers(api, context)).resolveWorkRefForTeamIn);
		let resolve: ItemResolver | undefined, revision = 0;
		wireItemResolver((tx, ref) => resolve?.(tx, ref) ?? Promise.resolve(undefined));
		const refresh = async () => {
			const turn = ++revision;
			const { read, context, commit } = route;
			const presence = await prepareWorkResolvers(read, context);
			const tree = await read.snapshot(Teams, context);
			const haveItems = tree?.preview?.on === true && await read.snapshot(TeamWork, context) !== undefined;
			const projection = tree?.preview?.on !== true || Object.keys(tree.projects).length === 0 ? undefined : await commit(async (tx) => {
				const { projects } = await teamsEventIn(tx, "socket", false);
				const actors = await workActorsIn(tx, projects);
				const stored = haveItems ? await tx.doc(TeamWork) : undefined;
				const lists = Object.fromEntries(Object.values(projects).flatMap((row) => row.teams.filter((team) => team.list === "own")
					.map((team) => [team.listNow, Object.values(stored?.lists[team.listNow]?.items ?? {}).map((item) => readItem(retained(item)))] as const)));
				return { lists: Object.keys(lists).length ? lists : undefined, actors };
			}).catch((error) => { engine.log("could not project the team work lists:", error); return undefined; });
			if (turn !== revision) return;
			resolve = presence.resolveWorkItemIn;
			actorTeams = projection?.actors;
			const before = teamLists;
			teamLists = projection?.lists;
			if (before !== undefined || teamLists !== undefined) publishWork?.(actorTeams !== undefined);
		};
		await refresh();
		route.read.observeCommits({ advance: ({ changes }) => {
			if (changes.some((change) => (change.type === "document" || change.type === "document.copy") && ["pi2.teamWork", "pi2.work", "pi2.teams", "pi2.projects", "pi2.library", "pi2.agents"].includes(change.record.kind))) {
				actorTeams = undefined;
				void refresh().catch((error) => engine.log("could not read team work again:", error));
			}
		}, end: () => {} });
	} };
};

export const work: Feature = (host, engine) => {
	let current: WorkDoc = { projects: {} };
	let last = "";
	let reads = 0;
	const event = () => ({ event: "work", projects: Object.fromEntries(Object.entries(current.projects).map(([id, list]) => [id, Object.values(list.items).map(readItem)])), ...(teamLists === undefined ? {} : { lists: teamLists }) });
	const publish = (force = false) => {
		const next = event();
		const line = JSON.stringify(next);
		if (!force && line === last) return;
		last = line;
		engine.broadcast(next);
	};
	publishWork = publish;
	const reload = async () => {
		const seq = ++reads;
		const stored = await engine.harness().snapshot(Work, engine.context());
		if (seq !== reads) return;
		current = stored === undefined ? { projects: {} } : retained(stored);
		publish();
	};

	const getProject = (id: string, write = false) => {
		const projects = allProjects();
		return liveProject(Object.hasOwn(projects, id) ? projects[id] : undefined, id, write);
	};
	const getAgent = (project: Project, name: string, allowName: boolean): AgentProfile => {
		const candidates = Object.values(engine.agents()).filter((agent) => agent.projectId === project.id && agent.removedAt === undefined);
		const target = candidates.find((agent) => agent.id === name || (allowName && agent.name.toLowerCase() === name.toLowerCase()));
		if (target === undefined) throw new Error(`Unknown agent: ${name}`);
		return target;
	};

	const mutate = async (project: Project, by: Who, action: WorkAction, id: number | null, args: Record<string, unknown>, call?: Call, onStarted?: (note: string | undefined) => void, checkIn?: WorkCheck): Promise<WorkItem> => {
		const access = by.kind === "agent" ? host.meta(conversationId(by.conversationId))?.access : undefined;
		actor(project, by, action, access);
		const backend = backendFor(engine, project);
		// A new assignment on a repository another project lists too (15.6, #1694): refused after the caller's own checks and
		// before its item is read, a switch is asked about, or a sub-chat, a worktree or a limit's card is made, so that it
		// names no holder and leaves nothing to put away. The claim's commit checks again (github.ts).
		if (action === "assign" && project.repository !== null) {
			const hooks = github;
			if (hooks === undefined) throw new Error("GitHub work is not available yet.");
			await (call?.api ?? engine.harness()).commit(async (tx) => {
				await hooks.refuseNewClaimIn(tx, project, call?.api.callId);
			}, call?.context ?? engine.context());
		}
		const row = table[action];
		const finishing = action === "finish" && call !== undefined ? { by, call } : undefined;
		if (finishing !== undefined) {
			// A restart must not send the rest of a finish to a different work list.
			await finishing.call.api.commit(async (tx) => {
				const current = liveProject((await tx.doc(Projects)).projects[project.id], project.id, true);
				if (legacyList(current) !== legacyList(project)) throw new Error(PERMISSION_CHANGED);
				const receipt = await tx.doc(WorkCall, finishing.call.api.taskId);
				const target = receipt.finishTarget;
				if (target?.call === finishing.call.api.callId) {
					if (target.project !== current.id || target.list !== legacyList(current)) throw new Error(PERMISSION_CHANGED);
				} else if (current.repository !== null) {
					receipt.finishTarget = { call: finishing.call.api.callId, project: current.id, list: legacyList(current) };
				}
			}, finishing.call.context);
		}
		const before = id === null || (action !== "assign" && row.switch === undefined) ? null : await backend.show(project, id, finishing);
		if (before !== null) checkWorkTransition(project, before, action, by, (id) => host.agent(id)?.name ?? id);
		const target = action === "assign" ? getAgent(project, (stringOf(args, by.kind === "person" ? "agentId" : "agent") ?? "").trim(), by.kind === "agent") : undefined;
		if (action === "file") workTransition(null, 1, action, by, args, 0);
		if (action === "close" || action === "finish") workTransition(before, id!, action, by, args, 0);
		const extra = action === "assign" ? stringOf(args, "task") : undefined;
		const title = action === "assign" ? titleOf(stringOf(args, "title")) : undefined;
		const confirm = action === "assign" ? stringOf(args, "confirmLimit") : undefined;
		if (action === "assign") checkWorktreeArgs(args);
		const gate: WorkGate | undefined = by.kind === "agent" && call !== undefined ? {
			list: legacyList(project),
			site: await call.api.commit((tx) => switchSiteIn(tx, project.id, by.conversationId, by.agentId, row.agent === "orchestrator", legacyList(project)), call.context),
		} : undefined;
		if (by.kind === "agent" && call !== undefined && row.switch !== undefined) {
			const what = action === "assign" ? `Start ${target!.name} on work #${id} “${before!.title}”?` : action === "file" ? `File work “${workTitle(stringOf(args, "title"))}”?` : `${action === "finish" ? "Finish" : "Close"} work #${id} “${before!.title}”?`;
			const answer = await requireSwitch({ conversationId: by.conversationId, id: String(call.api.taskId), callId: call.api.callId, tool: "work", arguments: { action, ...(id === null ? {} : { id }), ...args }, ...call }, row.switch, what);
			if (!answer.ok) throw new Error(answer.reason);
			gate!.permission = answer;
		}
		if (target === undefined) return backendFor(engine, project, { call, gate, checkIn }).apply(project, action, id, by, args);
		const parent = project.conversation;
		if (parent === null) throw new Error(NO_SUBMIT);
		const context = call?.context ?? engine.context();
		const reader = call?.api ?? engine.harness();
		const parentFolder = (await reader.snapshot(AgentDoc, conversationId(parent), context))?.cwd ?? null;
		const agent = { ...await host.agentChange(target, { subChat: true }), cwd: await subChatFolder(parentFolder, target.cwd) };
		const startOf = (item: WorkItem): Start => {
			const task = [`Work #${item.id}: ${item.title}`, item.text, extra].filter(Boolean).join("\n\n");
			const options = { ...(args.worktree === undefined ? {} : { worktree: args.worktree }), ...(args.from === undefined ? {} : { from: args.from }) };
			// The list the call began on (#1694), kept on a limit card so that Start Anyway starts it there or nowhere.
			return { by, agentId: target.id, agentName: target.name, kind: "assign", list: legacyList(project), parent, chat: null, work: item.id, title: title ?? titleOf(item.title)!, task, options };
		};
		// The sub-chat is made before the work is claimed, so that its worktree can be made before anything is handed over
		// (#596): a worktree that cannot be made then refuses the start with nothing claimed and no run begun.
		const plan = await plannedWorktree(project, before!, target, { worktree: args.worktree, from: args.from }, agent.cwd ?? null);
		const named = title ?? titleOf(before!.title)!;
		const writer = call === undefined ? engine.harness() : call.api;
		// The admission check comes before a worktree is made (#604), so that a start a limit holds back makes no branch to
		// remove again. Admitted here, it is not checked a second time at the claim.
		let admittedEarly: { note?: string } | undefined;
		if (plan !== undefined) {
			const outcome = await writer.commit(async (tx: Tx): Promise<{ note?: string } | { limit: LimitReading } | { refused: string }> => {
				await checkWriterIn(tx, project.id, by, action, { call, gate, checkIn }, project.repository !== null);
				const admitted = await admit(startOf(before!), confirm, { tx, model: agent.model, callId: call?.api.callId });
				if (admitted.ok) return admitted.note === undefined ? {} : { note: admitted.note };
				if (by.kind === "person") return { limit: admitted.limit };
				const refused = limitRefusal(admitted.limit, project.conversation !== null);
				if (call !== undefined) await workReceipt(tx, call, { item: null, refused });
				return { refused };
			}, context);
			if ("limit" in outcome) throw limitError(outcome.limit);
			if ("refused" in outcome) throw new Error(outcome.refused);
			admittedEarly = outcome;
		}
		const child = plan === undefined ? undefined : await writer.commit(async (tx: Tx) => {
			await checkWriterIn(tx, project.id, by, action, { call, gate, checkIn }, project.repository !== null);
			return newSubChat(tx, project, target, agent, named, parent);
		}, context);
		if (plan !== undefined && child !== undefined) {
			const reason = await giveWorktree(reader as Reader, child, plan.branch, plan.from, context);
			if (reason !== undefined) {
				await dropSubChat(reader as Reader, child, context);
				throw new AssignmentWorktreeError(`No worktree could be made for the sub-chat, so nothing was handed over: ${reason}`);
			}
		}
		const launch: Runner = async (tx, current, item) => {
			const result = await launchAssignment(tx, current, startOf(item), target, agent, { confirm, callId: call?.api.callId, ...(child === undefined ? {} : { child }), ...(admittedEarly === undefined ? {} : { admitted: admittedEarly }) });
			if ("holder" in result) onStarted?.(result.note);
			return result;
		};
		// On GitHub the claim is no commit of pi²'s: the admission check comes first, then the claim, then the start (github.ts).
		const assign: GithubAssign = {
			agentId: target.id,
			admit: async (tx, _current, item) => (admittedEarly === undefined ? admit(startOf(item), confirm, { tx, model: agent.model, callId: call?.api.callId }) : { ok: true as const, ...admittedEarly }),
			start: async (tx, current, item, admitted) => {
				const result = await launchAssignment(tx, current, startOf(item), target, agent, { admitted, ...(child === undefined ? {} : { child }) });
				if (!("holder" in result)) throw new Error("The start was held back after it was admitted.");
				onStarted?.(result.note);
				return result.holder;
			},
		};
		try {
			return await backendFor(engine, project, { launch, call, gate, assign, checkIn }).apply(project, action, id, by, args);
		} catch (error) {
			// The claim was refused, or the item was taken meanwhile: the sub-chat made for it is put away again (#596).
			if (child !== undefined) await dropSubChat(reader as Reader, child, context);
			throw error;
		}
	};

	/**
	 * Put away a sub-chat made for an assignment that never started: it has no message in it worth keeping, and neither
	 * has its worktree, so the branch goes too and the item is as it was (#596).
	 */
	async function dropSubChat(reader: Reader, child: number, context: Context): Promise<void> {
		try {
			const meta = (await reader.snapshot(Library, context))?.conversations[String(child)];
			if (meta === undefined || meta.subChatTask !== undefined) return;
			if ((await worktreeOf(reader, child, context)) !== undefined) {
				await removeWorktree(child, { force: true, deleteBranch: true }).catch((error) => engine.log("could not remove the worktree of a sub-chat that did not start:", error instanceof Error ? error.message : error));
			}
			await reader.commit(async (tx) => {
				const stored = (await tx.doc(Library)).conversations[String(child)];
				if (stored !== undefined && stored.subChatTask === undefined) stored.deleted = true;
			}, context);
		} catch (error) {
			engine.log("could not put away a sub-chat of an assignment that did not start:", error instanceof Error ? error.message : error);
		}
	}

	/** `admitted`: the admission check was made already, before a claim on GitHub, and is not made again. */
	async function launchAssignment(tx: Tx, current: Project, start: Start, target: AgentProfile, agent: AgentChange, options: { confirm?: string; callId?: string; card?: LimitReading[]; admitted?: { note?: string }; child?: number }): Promise<Launched | { limit: LimitReading }> {
			const parent = start.parent!;
			const library = (await tx.doc(Library)).conversations;
			const parentMeta = library[String(parent)];
			if (current.conversation !== parent || parentMeta?.projectId !== current.id || parentMeta.parent !== undefined || isPutAway(parentMeta)) throw new Error(NO_SUBMIT);
			const saved = (await tx.doc(Agents)).agents[target.id];
			if (saved?.projectId !== current.id || saved.removedAt !== undefined) throw new Error(`Unknown agent: ${target.id}`);
			if (JSON.stringify(saved) !== JSON.stringify(target)) throw new Error(`${target.name}'s settings changed. Look at the agent and try again.`);
			const admitted = options.admitted === undefined ? await admit(start, options.confirm, { tx, model: agent.model, callId: options.callId, card: options.card }) : { ok: true as const, ...options.admitted };
			if (!admitted.ok) return { limit: admitted.limit };
			const budget = engine.overBudget();
			if (budget !== undefined) throw new Error(`${budget} Raise it in Usage to carry on.`);
			const named = start.title!;
			const task = start.task;
			const now = Date.now();
			// Made already, when a worktree was made for it before the claim (#596).
			const id = options.child ?? (await newSubChat(tx, current, target, agent, named, parent));
			const child = conversationId(id);
			// A normal submit(tx, ...) needs a committed conversation handle and must precede all table writes.
			// This child is brand new: no inbox, run, or prior request to check. Place its first input and start its
			// conversation-owned generation exactly as an idle submit would, without a gap after the claim.
			const entry = await tx.appendEntry(UserEntry, child, { model: [{ role: "user", content: task, timestamp: now }] });
			const submission = await tx.createSubmission({ conversationId: child, type: "input", status: "placed", entry: entry.id });
			const taskId = await tx.createTask(GenerationTask, {}, { ownership: { kind: "conversation" }, conversationId: child });
			(await tx.doc(LiveDoc, child)).run = { taskId, inputs: [submission.id], first: entry.id, turns: 0, startedAt: Date.now() };
			library[String(id)] = { title: named, parent, projectId: current.id, createdAt: now, updatedAt: now, access: target.access, agentId: target.id, subChatTask: submission.id as number, ...(saved.allowEverything ? { allowEverything: true as const } : {}) };
			await stageReportRun(tx, current.id, { submissionId: submission.id as number, conversationId: id, agentId: target.id, title: named, work: start.work! });
			(await tx.doc(Wakes)).watching[watchKey(id)] = { key: watchKey(id), conversationId: parent, kind: "subchat", ref: String(id), label: `sub-chat ${id} “${named}”`, startedAt: now, submissionId: submission.id as number, agent: target.name };
			return { holder: { agentId: target.id, conversationId: id }, note: admitted.note };
	}

	legacyMutation = mutate;
	onLimitAssignment(async (tx, need, prepared) => {
		const { start, projectId } = need;
		if (teamOwned(start.list)) {
			if (prepared === undefined || !await teamsOn(projectId, tx)) throw new Error(startChanged);
			const { site, assignment } = prepared as Awaited<ReturnType<NonNullable<typeof teamRouting>["card"]>>["value"];
			const result = await assignment.launchIn(tx);
			if ("limit" in result) return result;
			await teamRouting!.stage(tx, site, result);
			return { child: result.item.takenBy!.conversationId };
		}
		const current = liveProject((await tx.doc(Projects)).projects[projectId], projectId, true);
		// Only on the list the card was held on (#1694): a project moved to another repository, or given one or none since,
		// would otherwise claim and start that list's item of the same number with the card's task. Refused in the card's
		// commit, so the card stays waiting, to be left or started once the project lists it again; so is a card that names
		// no list, held before it was kept, which the person leaves and assigns again.
		if (!sameFlatList(start.list, legacyList(current))) throw new Error(startChanged);
		if (current.repository !== null) {
			// On GitHub: the card's readings are checked in this commit; the claim and the start follow it (github.ts).
			if (github === undefined) throw new Error("GitHub work is not available yet.");
			// On a repository another project lists too (#1694), refused in the card's commit, so the card stays waiting.
			await github.refuseNewClaimIn(tx, current, undefined);
			const target = (await tx.doc(Agents)).agents[start.agentId];
			if (target?.projectId !== projectId || target.removedAt !== undefined) throw new Error(`Unknown agent: ${start.agentId}`);
			const here = (await tx.doc(AgentDoc, conversationId(start.parent!))).cwd ?? null;
			const agent = retained({ ...await host.agentChange(retained(target), { subChat: true }), cwd: await subChatFolder(here, target.cwd) });
			const admitted = await admit(start, undefined, { tx, model: agent.model, card: rememberReading(need.confirmed ?? [], need.limit) });
			if (!admitted.ok) return { limit: admitted.limit };
			// What the commit's documents gave is read again only through copies once it is made.
			const saved = retained(target);
			const held = retained(start);
			const project = retained(current);
			const hooks = github;
			const plan = await plannedWorktree(project, { id: held.work!, title: held.title ?? "" }, saved, held.options, agent.cwd ?? null);
			return {
				child: null,
				after: async () => {
					const item = await hooks.assignHeld(project, held, async (later) => {
						const now = liveProject((await later.doc(Projects)).projects[projectId], projectId, true);
						const result = await launchAssignment(later, now, held, saved, agent, { admitted: { note: admitted.note } });
						if (!("holder" in result)) throw new Error("The start was held back after it was admitted.");
						return result.holder;
					});
					await placeWorktreeLater(projectId, item.takenBy!.conversationId, plan);
					await followAssignment(item);
				},
			};
		}
		const list = (await tx.doc(Work)).projects[projectId];
		const key = String(start.work);
		const item = list?.items[key];
		if (item === undefined) throw unknownItem(start.work!);
		checkWorkTransition(current, item, "assign", whoPerson, (id) => host.agent(id)?.name ?? id);
		const target = (await tx.doc(Agents)).agents[start.agentId];
		if (target?.projectId !== projectId || target.removedAt !== undefined) throw new Error(`Unknown agent: ${start.agentId}`);
		const here = (await tx.doc(AgentDoc, conversationId(start.parent!))).cwd ?? null;
		const agent = { ...await host.agentChange(target, { subChat: true }), cwd: await subChatFolder(here, target.cwd) };
		const plan = await plannedWorktree(current, item, target, start.options, agent.cwd ?? null);
		const result = await launchAssignment(tx, current, start, target, agent, { card: rememberReading(need.confirmed ?? [], need.limit) });
		if ("limit" in result) return result;
		const assigned = workTransition(item, item.id, "assign", whoPerson, {}, Date.now(), result.holder);
		await recordWork(tx, { projectId, action: "assign", by: whoPerson, before: retained(item), after: assigned });
		list!.items[key] = assigned;
		// The sub-chat was made in this commit, so its worktree comes after it (#596).
		return { child: result.holder.conversationId, after: async () => { await placeWorktreeLater(projectId, result.holder.conversationId, plan); await followAssignment(assigned); } };
	}, (need, device, proof) => teamOwned(need.start.list) && teamWorkOnNow(need.projectId) ? teamRouting?.card(need, device, proof) : undefined);

	/**
	 * A worktree for an assignment the person allowed from a limit card (#596). Its sub-chat is made in the card's commit,
	 * so the worktree comes after it; one that cannot be made leaves the sub-chat in the project's folder, and the
	 * orchestrator is told, since the person's answer has already started it.
	 */
	async function placeWorktreeLater(projectId: string, child: number, plan: { branch: string; from?: string } | undefined): Promise<void> {
		if (plan === undefined) return;
		const reason = await giveWorktree(engine.harness() as Reader, child, plan.branch, plan.from, engine.context());
		if (reason === undefined) return;
		engine.log("could not give sub-chat", child, "its worktree:", reason);
		await engine.harness().commit((tx) => addNews(tx, projectId, { kind: "work", ref: String(child), text: `Sub-chat ${child} was started without its worktree: ${reason}`, at: Date.now() }), engine.context());
	}

	/** The watch was stored with the child. Attach its live waiter; recovery attaches it again if we stopped first. */
	const followAssignment = async (item: WorkItem) => {
		const key = watchKey(item.takenBy!.conversationId);
		try {
			const pending = (await engine.harness().snapshot(Wakes, engine.context()))?.watching[key];
			if (pending?.submissionId !== undefined) {
				const holder = item.takenBy!;
				const title = host.meta(conversationId(holder.conversationId))?.title ?? titleOf(item.title)!;
				// Reload and follow the staged report before attaching its watch, as delegate does.
				await reportRun(pending.conversationId, { submissionId: pending.submissionId, conversationId: holder.conversationId, agentId: holder.agentId, title, work: item.id });
				await watch(pending);
			}
		} catch (error) {
			engine.log("could not follow assigned work:", error);
		}
	};

	followLegacyAssignment = followAssignment;
	const tool = defineTool({
		name: "work",
		description: workDescription,
		parameters: obj(workParameters),
		replay: "safe",
		execute: async ({ action, id, ...args }, api, context) => {
			try {
				const number = api.conversationId as unknown as number;
				const meta = host.meta(api.conversationId);
				const project = inProject(number);
				const agentId = runsAs(meta, engine.agents());
				const tierGiven = args.tier !== undefined;
				const receipt = await api.snapshot(WorkCall, api.taskId, context);
				if (receipt?.call === api.callId && receipt.refused !== undefined) throw new Error(receipt.refused);
				if (receipt?.call === api.callId && receipt.text !== undefined) return { output: toolText(receipt.text), ...(receipt.change === undefined ? {} : { details: { change: receipt.change } }) };
				let item = receipt?.call === api.callId ? receipt.item : null;
				if (item === null) {
					if (project === undefined || agentId === undefined || project.earlier.includes(number) || isPutAway(meta)) throw new Error("Use work from a current conversation in this project.");
					// A long text from a file, read before anything else sees `text` (#662); a path given as `text` is refused.
					await readTextFile(args as Record<string, unknown>, () => rootOf(api, host.scratchFolder(), context), () => conversationScratch(api.conversationId));
					if (pullActions.includes(action)) {
						if (project.repository === null) throw new Error("This project's work is kept by pi², which has no pull requests.");
						if (github === undefined) throw new Error("GitHub work is not available yet.");
						const by: Who = { kind: "agent", agentId, conversationId: number };
						if (!canWrite(meta?.access)) throw new Error(writeRefusal);
						if ((action === "merge" || action === "send_back") && !orchestrates(project, by)) throw new Error(`Only the orchestrator can ${action === "merge" ? "merge a pull request" : "send a pull request back"}. Tell it in your report.`);
						const done = await github.pull(project, action as PullAction, by, { id, ...args }, { api, context });
						return { output: toolText(done.text), ...(done.change === undefined ? {} : { details: { change: done.change } }) };
					}
					const names = (id: string) => host.agent(id)?.name ?? id;
					if (action === "list") {
						const asked = listAsked(project, args.states, args.cursor);
						const items = await backendFor(engine, project).list(project, { states: asked.work });
						return { output: toolText(listAnswer(project, items, names, asked)) };
					}
					if (action === "show") return { output: toolText(showAnswer(await backendFor(engine, project).show(project, numberId(id)), names)) };
					const by: Who = { kind: "agent", agentId, conversationId: number };
					// Only the orchestrator sets a tier (docs/issue-tiers.md): a worker files without one (#604).
					if (action === "file" && args.tier !== undefined && !orchestrates(project, by)) delete args.tier;
					if (args.tier !== undefined && !isWorkTier(args.tier)) throw new Error("tier must be 1, 2, 3, or 4");
					// An assigned sub-chat that takes its own work is told it is its already, with no error (#604).
					if (action === "take") {
						const now = await backendFor(engine, project).show(project, numberId(id));
						const yours = yoursAlready(now, by);
						if (yours !== undefined) return { output: toolText(`${yours}\n${itemLine(now, names)}`) };
					}
					item = await mutate(project, by, actionOf(action), action === "file" ? null : numberId(id), args, { api, context });
				}
				// The change an agent's write was recorded as, for the conversation's line with Undo (docs/projects.md, 3.12).
				const change = (await api.snapshot(WorkCall, api.taskId, context))?.change;
				const recorded: { change?: number } = change === undefined ? {} : { change };
				if (action !== "assign") {
					const by: Who = { kind: "agent", agentId: agentId ?? "", conversationId: number };
					const withoutTier = action === "file" && tierGiven && project !== undefined && agentId !== undefined && !orchestrates(project, by);
					const said = withoutTier ? "\nFiled without a tier: only the orchestrator sets tiers." : "";
					const answer = actedAnswer(actionOf(action) as Exclude<WorkAction, "assign">, item, by, args, (id) => host.agent(id)?.name ?? id);
					return { output: toolText(`${answer}${said}`), details: { id: item.id, state: item.state, ...recorded } };
				}
				const holder = item.takenBy!;
				await followAssignment(item);
				const name = host.agent(holder.agentId)?.name ?? holder.agentId;
				const title = host.meta(conversationId(holder.conversationId))?.title ?? titleOf(args.title) ?? titleOf(item.title)!;
				const note = (await api.snapshot(WorkCall, api.taskId, context))?.note;
				const own = await worktreeOf(api, holder.conversationId, context);
				const place = own === undefined ? undefined : `The sub-chat works in a worktree of its own at ${own.path}, on the branch ${own.branch}.`;
				return { output: toolText([startedWords(holder.conversationId, name, title, handOffWords(number)), place, note].filter(Boolean).join("\n\n")), details: { conversationId: holder.conversationId, agentId: holder.agentId, agentName: name, ...recorded } };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { output: toolText(message), isError: true };
			}
		},
	});

	return {
		tools: [tool],
		toolNames: (_access, agent, where) => {
			if (where.conversationId !== undefined) {
				return offersWork(inProject(where.conversationId), where.conversationId) ? ["work"] : [];
			}
			// A new sub-chat uses its parent's project (including no project), never its target's profile.
			const id = where.projectId === undefined ? agent?.projectId : where.projectId;
			if (id == null) return [];
			return offersWork(allProjects()[id]) ? ["work"] : [];
		},
		start: async () => {
			await reload();
			engine.harness().observeCommits({
				advance: ({ changes }) => {
					if (changes.some((change) => (change.type === "document" || change.type === "document.copy") && change.record.kind === "pi2.work")) {
						void reload().catch((error) => engine.log("could not read work again:", error));
					}
				},
				end: () => {},
			});
		},
		greeting: () => [event()],
		handlers: {
			"work.list": async (params, connection) => {
				if (routed(params.projectId, params.list)) return personWork(getProject(projectId(params.projectId)), "list", params, connection as Client | undefined);
				const project = getProject(projectId(params.projectId));
				const items = await backendFor(engine, project).list(project, { states: filtered(params.states) });
				return { items, readAt: project.repository === null || github === undefined ? null : github.readAt(project) };
			},
			"work.create": async ({ projectId: id, title, text, tier, list }, connection) => {
				if (routed(id, list)) return personWork(getProject(projectId(id), true), "file", { title, text, tier, list }, connection as Client | undefined);
				const item = await mutate(getProject(projectId(id), true), whoPerson, "file", null, { title, text, tier });
				return { id: item.id };
			},
			"work.act": async ({ projectId: project, id, action: given, text, title, tier, agentId, task, as, confirmLimit, worktree, from, list }, connection) => {
				const action = actionOf(given);
				if (action === "file") throw new Error("Use work.create to file work.");
				if (routed(project, list)) return personWork(getProject(projectId(project), true), action, { id, text, title, tier, agentId, task, as, confirmLimit, worktree, from, list }, connection as Client | undefined);
				let note: string | undefined;
				// No `worktree` from the app's Give to: the same default an agent's `assign` gets (#596).
				const item = await mutate(getProject(projectId(project), true), whoPerson, action, numberId(id), { text, title, tier, agentId, task, as, confirmLimit, ...(worktree === undefined ? {} : { worktree }), ...(from === undefined ? {} : { from }) }, undefined, (value) => { note = value; });
				if (action !== "assign") return { item };
				await followAssignment(item);
				return { item, conversation: item.takenBy!.conversationId, ...(note === undefined ? {} : { note }) };
			},
		},
	};
};
