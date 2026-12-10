// The unwired team calls and hand-off store (docs/projects.md 15.3, 15.5).
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { defineDoc, type Harness, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { isPutAway } from "./archive.ts";
import { checkSwitchIn, PERMISSION_CHANGED, Projects, requireSwitch, type SwitchAsk, switchSiteIn } from "./projects.ts";
import { Agents, Library, runsAs } from "./state.ts";
import { aboveOf, directlyUnder, isWatcher, listNow, pathOf, storedProjectTeamsIn, storedTeamIn, teamName, teamOf, teamOfConversation, teamsOn, teamsUnder, type DeviceTarget, type Team, type WorkRef } from "./teams.ts";
import { Wakes } from "./wakes.ts";

export type Handoff = {
	id: string;
	projectId: string;
	from: string;
	to: string;
	title: string;
	refs: WorkRef[];
	state: "open" | "done" | "failed" | "blocked" | "cancelled" | "ended";
	thread: string[];
	createdAt: number;
	updatedAt: number;
	closedAt: number | null;
};

export type TeamMessage = {
	id: string;
	projectId: string;
	from: { team: string; agentId: string; conversationId: number; callId: string };
	to: string;
	kind: "message" | "report" | "ask" | "cancel";
	handoff: string | null;
	text: string;
	outcome?: "done" | "failed" | "blocked" | "progress";
	at: number;
	given: { by: "wake" | "read"; at: number; conversationId: number } | null;
};

export type HandoffsDoc = { handoffs: Record<string, Handoff>; messages: Record<string, TeamMessage>; next: number };
export const Handoffs = defineDoc<HandoffsDoc>({
	kind: "pi2.handoffs", scope: "session", version: 1, initial: () => ({ handoffs: {}, messages: {}, next: 1 }), checkpointWhen: () => true,
});

export type TeamCall = Pick<TeamMessage, "projectId" | "from" | "to"> & (
	| { kind: "message"; text: string; title?: string; inform?: boolean; refs?: readonly WorkRef[] }
	| { kind: "report"; text: string; handoff?: string; outcome?: NonNullable<TeamMessage["outcome"]>; refs?: readonly WorkRef[] }
	| { kind: "ask" | "cancel"; handoff: string; text?: string }
);
export type TeamCallReceipt = { text: string; message: string; handoff: string | null; opened: boolean; from: TeamMessage["from"] };
export const TeamCallReceipts = defineDoc<{ results: Record<string, TeamCallReceipt> }>({
	kind: "pi2.teamToolCall", scope: "task", version: 1, initial: () => ({ results: {} }), checkpointWhen: () => true,
});
export const teamCallKey = (callId: string): string => `call:${callId}`;

function ownedReceipt<T extends Pick<TeamCallReceipt, "from">>(receipt: T, from: TeamMessage["from"]): T {
	const sender = receipt.from;
	if (sender?.team !== from.team || sender.agentId !== from.agentId || sender.conversationId !== from.conversationId || sender.callId !== from.callId) throw new Error(PERMISSION_CHANGED);
	return receipt;
}

const KEEP = 30 * 86_400_000;
const liveHandoff = ({ state }: Handoff) => state === "open" || state === "blocked";
const keptForEvent = (at: number, now: number) => at >= now - KEEP && at <= now;
const byIdNumber = (a: { id: string }, b: { id: string }) => Number(a.id.slice(1)) - Number(b.id.slice(1));

type HandoffRowMessage = Pick<TeamMessage, "id" | "kind" | "text" | "outcome" | "at" | "given">;
export type HandoffRow = Handoff & { messages: HandoffRowMessage[] };
type DeviceSees = (target: DeviceTarget) => boolean;

// Check required and nested fields before consulting device visibility. The projection still strips extra fields.
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function arrayOf<T>(value: unknown, valid: (item: unknown) => item is T): value is T[] {
	if (!Array.isArray(value)) return false;
	for (const item of value) if (!valid(item)) return false;
	return true;
}

function isWorkRef(value: unknown): value is WorkRef {
	return isObject(value) && isText(value.list) && isNumber(value.number);
}

function isHandoffMessage(value: unknown): value is HandoffRowMessage {
	if (!isObject(value)) return false;
	const { id, kind, text, at, given, outcome } = value;
	return isText(id) && isText(text) && isNumber(at) && (kind === "message" || kind === "report" || kind === "ask" || kind === "cancel") &&
		(outcome === undefined || outcome === "done" || outcome === "failed" || outcome === "blocked" || outcome === "progress") &&
		(given === null || (isObject(given) && (given.by === "wake" || given.by === "read") && isNumber(given.at) && isNumber(given.conversationId)));
}

function isHandoffRow(value: unknown): value is HandoffRow {
	if (!isObject(value)) return false;
	const { id, projectId, from, to, title, state, createdAt, updatedAt, closedAt, refs, thread, messages } = value;
	return isText(id) && isText(projectId) && isText(from) && isText(to) && isText(title) &&
		(state === "open" || state === "done" || state === "failed" || state === "blocked" || state === "cancelled" || state === "ended") &&
		isNumber(createdAt) && isNumber(updatedAt) && (closedAt === null || isNumber(closedAt)) &&
		arrayOf(refs, isWorkRef) && arrayOf(thread, isText) && arrayOf(messages, isHandoffMessage);
}

function isTeamMessage(value: unknown): value is TeamMessage {
	if (!isObject(value)) return false;
	const { from, projectId, to, handoff } = value;
	return isText(projectId) && isText(to) && (handoff === null || isText(handoff)) &&
		isObject(from) && isText(from.team) && isText(from.agentId) && isNumber(from.conversationId) && isText(from.callId) &&
		isHandoffMessage(value);
}

function messageFields({ id, kind, text, outcome, at, given }: HandoffRowMessage): HandoffRowMessage {
	const row: HandoffRowMessage = { id, kind, text, at,
		given: given === null ? null : { by: given.by, at: given.at, conversationId: given.conversationId } };
	if (outcome !== undefined) row.outcome = outcome;
	return row;
}

function handoffRow(row: Readonly<Handoff>, refs: readonly WorkRef[], messages: readonly HandoffRowMessage[]): HandoffRow {
	const { id, projectId, from, to, title, state, thread, createdAt, updatedAt, closedAt } = row;
	return { id, projectId, from, to, title, refs: refs.map(({ list, number }) => ({ list, number })), state,
		thread: thread.slice(), createdAt, updatedAt, closedAt, messages: messages.map(messageFields) };
}

/** The person's app view (15.4), not the model's list. History keeps the stored team ids after removal. */
export function readHandoffRows(doc: Readonly<HandoffsDoc> | undefined, projectId: string, now: number): HandoffRow[] {
	if (doc === undefined) return [];
	return Object.values(doc.handoffs)
		.filter((row) => row.projectId === projectId && (liveHandoff(row) || (row.closedAt !== null && keptForEvent(row.closedAt, now))))
		.sort((a, b) => a.createdAt - b.createdAt || byIdNumber(a, b))
		.map((row) => {
			const messages: TeamMessage[] = [];
			for (const id of row.thread) {
				const message = doc.messages[id];
				if (message?.projectId === projectId && message.handoff === row.id) messages.push(message);
			}
			return handoffRow(row, row.refs, messages);
		});
}

/** Takes this part's own Mac value; the device applies its usual masking after visibility. */
export function handoffRowsForDevice(value: unknown, sees: DeviceSees): HandoffRow[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter(isHandoffRow).filter(({ from, to }) => sees({ team: from }) && sees({ team: to }))
		.map((row) => handoffRow(row, row.refs.filter(({ list }) => sees({ list })), row.messages));
}

function watcherReportRow(row: Readonly<TeamMessage>): TeamMessage {
	const { projectId, from, to, handoff } = row;
	return Object.assign(messageFields(row), { projectId, from: { team: from.team, agentId: from.agentId,
		conversationId: from.conversationId, callId: from.callId }, to, handoff });
}

/** In this store, only a watcher's unasked report is addressed to the person. */
export function readWatcherReports(doc: Readonly<HandoffsDoc> | undefined, projectId: string, now: number): TeamMessage[] {
	if (doc === undefined) return [];
	return Object.values(doc.messages)
		.filter((row) => row.projectId === projectId && row.kind === "report" && row.to === "person" && keptForEvent(row.at, now))
		.sort((a, b) => a.at - b.at || byIdNumber(a, b)).map(watcherReportRow);
}

export function watcherReportsForDevice(value: unknown, sees: DeviceSees): TeamMessage[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter(isTeamMessage).filter(({ from }) => sees({ team: from.team })).map(watcherReportRow);
}

/** Keep the hand-off's title for unread messages. Never rewind the shared counter. */
export function pruneHandoffs(doc: HandoffsDoc, at: number): void {
	const since = at - KEEP;
	for (const [id, row] of Object.entries(doc.handoffs)) {
		if (row.closedAt !== null && row.closedAt < since && !row.thread.some((message) => doc.messages[message]?.given === null)) delete doc.handoffs[id];
	}
	for (const [id, row] of Object.entries(doc.messages)) {
		if (row.given === null) continue;
		if (row.handoff === null ? row.given.at < since : !Object.hasOwn(doc.handoffs, row.handoff)) delete doc.messages[id];
	}
}

function union(before: readonly WorkRef[], more: readonly WorkRef[] = []): WorkRef[] {
	const refs = new Map<string, WorkRef>();
	for (const { list, number } of [...before, ...more]) refs.set(JSON.stringify([list, number]), { list, number });
	return [...refs.values()];
}

type LinkedAction = "report" | "ask" | "cancel";
const HANDOFF_ID = /^h[0-9]{1,15}$/u;
const MAX_THREAD = 200;

function notGiven(action: LinkedAction, id = "That hand-off"): never {
	throw new Error(`${id} was not given ${action === "report" ? "to" : "by"} your team.`);
}

function checkThread(old: Handoff, action: LinkedAction, giver?: string): void {
	if (old.state !== "open" && old.state !== "blocked") {
		const after = action === "report" ? "it takes no more reports" : action === "ask" ? "there is nothing to ask" : "there is nothing to cancel";
		const state = old.state === "cancelled" && giver !== undefined ? `cancelled by ${giver}` : old.state;
		throw new Error(`${old.id} is ${state}: ${after}.`);
	}
	if (action !== "cancel" && old.thread.length >= MAX_THREAD) throw new Error(`${old.id} already has 200 messages: it takes no more.`);
}

function linked(doc: HandoffsDoc, call: Exclude<TeamCall, { kind: "message" }>, id: string): Handoff {
	if (!HANDOFF_ID.test(id)) notGiven(call.kind);
	const old = doc.handoffs[id];
	if (old?.projectId !== call.projectId || (call.kind === "report" ? old.to !== call.from.team || old.from !== call.to : old.from !== call.from.team || old.to !== call.to)) notGiven(call.kind, id);
	checkThread(old, call.kind);
	return old;
}

function checkWords(kind: TeamMessage["kind"], text: string, title?: string): void {
	if (text.length > 20_000 || ((kind === "message" || kind === "report") && text.trim() === "")) throw new Error("A message must be 1 to 20,000 characters.");
	if (title === undefined) return;
	if (title.length > 200) throw new Error("A hand-off's title can be at most 200 characters.");
	if (title.trim() === "" || /[\n\r\v\f\u0085\u2028\u2029]/u.test(title)) throw new Error("A hand-off's title must be one line of 1 to 200 characters.");
}

/** Call after checking current authority in the writing commit; let refusals abort it. Replay returns the original receipt. */
export async function recordTeamCallIn(tx: Tx, task: TaskId, call: TeamCall,
	answer: (message: Readonly<TeamMessage>, handoff: Readonly<Handoff> | undefined) => string, at = Date.now()): Promise<TeamCallReceipt> {
	const { results } = await tx.doc(TeamCallReceipts, task);
	const key = teamCallKey(call.from.callId);
	const prior = results[key];
	if (prior !== undefined) {
		const receipt = ownedReceipt(prior, call.from);
		return { ...receipt, from: { ...receipt.from } };
	}

	const { kind, projectId, from, to } = call;
	if (to === "person" && (kind !== "report" || call.handoff !== undefined)) throw new Error("Only an unasked report goes to the person.");
	const home = (process.env.HOME || homedir()).replace(/\/+$/, "");
	const hideHome = (value: string) => home === "" ? value : value.split(home).join("~");
	const words = call.text ?? "";
	checkWords(kind, words, kind === "message" ? call.title : undefined);
	const text = hideHome(words);
	const opening = kind === "message" && call.inform !== true;
	const refs = kind === "message" || kind === "report" ? call.refs : undefined;
	if ((refs?.length ?? 0) > 20) throw new Error("Name at most 20 work items in one call.");
	const doc = await tx.doc(Handoffs);
	const old = kind !== "message" && call.handoff !== undefined ? linked(doc, call, call.handoff) : undefined;
	const count = opening ? 2 : 1;
	if (!Number.isSafeInteger(doc.next) || doc.next < 1 || doc.next > Number.MAX_SAFE_INTEGER - count ||
		(opening && doc.next > 999_999_999_999_999)) throw new Error("Hand-off ids are exhausted.");
	const id = `m${doc.next + count - 1}`;
	const outcome = old !== undefined && kind === "report" ? call.outcome ?? "progress" : undefined;
	let handoff: Handoff | undefined;
	if (opening) {
		const title = hideHome(call.title?.trim() || text.trim().split(/\r?\n/u, 1)[0]!).slice(0, 200);
		handoff = { id: `h${doc.next}`, projectId, from: from.team, to, title, refs: union([], refs), state: "open", thread: [id], createdAt: at, updatedAt: at, closedAt: null };
	} else if (old !== undefined) {
		const joined = union(old.refs, refs);
		if (kind === "report" && joined.length > 100) throw new Error(`${old.id} already names 100 work items: it takes no more.`);
		const state = kind === "cancel" ? "cancelled" : outcome === "progress" ? "open" : outcome ?? old.state;
		handoff = { ...old, state, refs: joined, thread: [...old.thread, id], updatedAt: at,
			closedAt: state === "open" || state === "blocked" ? null : at };
	}
	const { team, agentId, conversationId, callId } = from;
	const message: TeamMessage = { id, projectId, from: { team, agentId, conversationId, callId }, to, kind, handoff: handoff?.id ?? null, text,
		...(outcome === undefined ? {} : { outcome }), at, given: null };
	// Keep the sender in the receipt so ownership can still be proved after pruning the message.
	const receipt = { text: answer(message, handoff), message: id, handoff: message.handoff, opened: opening, from: { ...message.from } };
	if (handoff !== undefined) doc.handoffs[handoff.id] = handoff;
	doc.messages[id] = message;
	doc.next += count;
	pruneHandoffs(doc, at);
	results[key] = receipt;
	return { ...receipt, from: { ...receipt.from } };
}

export type TeamCaller = { projectId: string; team: string; agentId: string; watcher: boolean };
const NOT_LEAD = "team is for a lead, in its current conversation.";

/** Shared standing check: an inform may be given to a watcher, which cannot itself call list. */
async function currentTeamCallerIn(tx: Tx, conversationId: number) {
	const meta = (await tx.doc(Library)).conversations[String(conversationId)];
	const projectId = meta?.projectId;
	if (projectId === undefined || !(await teamsOn(projectId, tx))) throw new Error(NOT_LEAD);
	const project = (await tx.doc(Projects)).projects[projectId];
	if (project === undefined || project.archivedAt !== undefined || project.deletedAt !== undefined) throw new Error(NOT_LEAD);
	const standing = await teamOfConversation(conversationId, tx);
	if (standing?.current !== true || meta.parent !== undefined || isPutAway(meta)) throw new Error(NOT_LEAD);
	const { team } = standing;
	const agents = (await tx.doc(Agents)).agents;
	const agentId = runsAs(meta, agents);
	const row = team === projectId ? undefined : await storedTeamIn(tx, team);
	if (agentId === undefined || agents[agentId]?.removedAt !== undefined || agents[agentId] === undefined ||
		agentId !== (team === projectId ? project.orchestratorId : row?.lead) || await teamOf(conversationId, tx) !== team) throw new Error(NOT_LEAD);
	return { projectId, team, agentId, access: meta.access };
}

/** 15.5's checks, in order. The caller supplies no tool argument but action. */
export async function checkTeamCallerIn(tx: Tx, conversationId: number, action: string): Promise<TeamCaller> {
	const { projectId, team, agentId, access } = await currentTeamCallerIn(tx, conversationId);
	const watcher = await isWatcher(team, tx);
	if (watcher && action !== "report") throw new Error("A watcher only reports, to the person: use team with report.");
	if (action !== "list" && !watcher && access !== "ask" && access !== "full") throw new Error("This agent's access does not let it speak for its team.");
	return { projectId, team, agentId, watcher };
}

export type TeamWriteArgs =
	| { action: "message"; lead?: string; text?: string; title?: string; inform?: boolean; refs?: readonly string[] }
	| { action: "report"; text?: string; handoff?: string; outcome?: TeamMessage["outcome"]; refs?: readonly string[] }
	| { action: "ask" | "cancel"; handoff?: string; text?: string };

export type TeamWriteSite = Pick<SwitchAsk, "conversationId" | "callId" | "context"> & {
	task: TaskId;
	api: Pick<Harness, "commit" | "snapshot"> & SwitchAsk["api"];
};

// Piece 6's teamwork.ts (#1540) is not on main. Its adapter must resolve with the caller's current read authority.
export type ResolveTeamRef = (tx: Tx, caller: Readonly<TeamCaller>, text: string) => Promise<WorkRef | undefined>;
export type TeamWriteResult = { text: string; details?: { handoff: string; message: string } };

const confirmedName = (tx: Tx, projectId: string, team: string) => team === projectId ? "Orchestrator" : teamName(team, tx);
type HandoffLabel = Pick<Handoff, "id" | "title">;
const handoffLabel = ({ id, title }: HandoffLabel) => `${id} “${title.replace(/[\r\n\u2028\u2029]+/gu, " ").replaceAll("”", "’")}”`;
const handoffFrom = (sender: string, row: HandoffLabel) => `${sender} gave you ${handoffLabel(row)}:`;
const fromFor = ({ team, agentId }: TeamCaller, { conversationId, callId }: TeamWriteSite) => ({ team, agentId, conversationId, callId });
const oneLine = (text: unknown): text is string => typeof text === "string" && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text);
const NAME_LIMIT = 200;

async function messageTarget(tx: Tx, caller: TeamCaller, lead: string | undefined): Promise<string> {
	const { projectId, team } = caller;
	const missing = "Name the lead to message: one directly under you.";
	if (!oneLine(lead) || lead.length > NAME_LIMIT || lead.trim() === "") throw new Error(missing);
	const wanted = lead.trim();
	const above = await aboveOf(team, tx);
	const siblings = above === null ? [] : (await directlyUnder(above, tx)).filter((id) => id !== team);
	const descendants = await teamsUnder(team, tx);
	const children = await directlyUnder(team, tx);
	const visible = [...descendants, ...siblings, ...(above === null ? [] : [above])];
	const name = (id: string) => confirmedName(tx, projectId, id);
	const names = new Map(await Promise.all(visible.map(async (id) => [id, await name(id)] as const)));
	const matches = visible.filter((id) => names.get(id)!.toLowerCase() === wanted.toLowerCase());
	if (matches.length === 0) throw new Error(`${wanted} is not a lead you can see.`);
	const direct = matches.filter((id) => children.includes(id));
	if (direct.length === 1) return direct[0]!;
	if (matches.length !== 1) throw new Error(missing);
	const to = matches[0]!;
	if (to === above) throw new Error(`${names.get(to)} is above you: use report.`);
	if (siblings.includes(to)) throw new Error(`${await name(team)} and ${names.get(to)} speak through ${names.get(above!)}.`);
	const path = await pathOf(to, tx);
	const child = names.get(path[path.indexOf(team) + 1]!);
	throw new Error(`${names.get(to)} is under ${child}: message ${child}, which hands it on.`);
}

// A syntax bound for echoing the ref, not a list lookup or authority check (15.5–15.6, teams.ts's parseRef).
function refCanBeQuoted(word: string): boolean {
	if (!oneLine(word) || word.length > NAME_LIMIT + 17) return false;
	const match = /^\s*(?:(.*?\S)\s*)?#([0-9]{1,15})\s*$/u.exec(word);
	return match !== null && (match[1]?.length ?? 0) <= NAME_LIMIT && Number(match[2]) > 0;
}

function freezeArgs(args: TeamWriteArgs, action: TeamWriteArgs["action"]): TeamWriteArgs {
	const copy = { ...args };
	if (copy.action !== action) throw new Error(PERMISSION_CHANGED);
	// Parsed arguments are scalars except for this array of strings.
	if ("refs" in copy && copy.refs !== undefined) copy.refs = Object.freeze([...copy.refs]);
	return Object.freeze(copy);
}

async function prepare(tx: Tx, caller: TeamCaller, site: TeamWriteSite, args: TeamWriteArgs, resolveRef: ResolveTeamRef, afterApproval = false) {
	const { projectId, team, watcher } = caller;
	const { action, text = "" } = args;
	let to: string, handoff: string | undefined;
	if (action === "message") {
		to = await messageTarget(tx, caller, args.lead).catch((error: unknown) => {
			throw afterApproval ? new Error(PERMISSION_CHANGED) : error;
		});
	} else {
		if (action === "report" && team === projectId) throw new Error("The orchestrator reports to nobody: the person reads this conversation.");
		handoff = args.handoff;
		if (action !== "report" || handoff !== undefined) {
			if (typeof handoff !== "string" || !HANDOFF_ID.test(handoff)) notGiven(action);
			const row = (await tx.doc(Handoffs)).handoffs[handoff];
			if (row?.projectId !== projectId) notGiven(action, handoff);
			if (action === "report") {
				if (watcher || row.to !== team || row.from !== await aboveOf(team, tx)) notGiven(action, handoff);
				to = row.from;
			} else {
				if (row.from !== team || !(await directlyUnder(team, tx)).includes(row.to)) notGiven(action, handoff);
				to = row.to;
			}
			checkThread(row, action, row.state === "cancelled" ? await confirmedName(tx, projectId, row.from) : undefined);
		} else {
			const recipient = watcher ? "person" : await aboveOf(team, tx);
			if (recipient === null) throw new Error(NOT_LEAD);
			to = recipient;
		}
	}
	const title = action === "message" ? args.title : undefined;
	checkWords(action, text, title);
	const name = to === "person" ? "the person" : await confirmedName(tx, projectId, to);
	const inform = action === "message" && args.inform === true;
	if (action === "message" && !inform && await isWatcher(to, tx)) throw new Error(`${name} is a watcher: it only proposes, reports and asks the person. Tell it something with inform: true.`);
	let refs: WorkRef[] | undefined;
	if ((action === "message" || action === "report") && args.refs !== undefined) {
		if (args.refs.length > 20) throw new Error("Name at most 20 work items in one call.");
		if (inform || (action === "report" && handoff === undefined)) throw new Error("Name work items only on a hand-off.");
		refs = [];
		for (const word of args.refs) {
			if (!refCanBeQuoted(word)) throw new Error("That work item is not on a list you can read.");
			const resolved = await resolveRef(tx, caller, word).catch((error: unknown) => {
				throw afterApproval ? new Error(PERMISSION_CHANGED) : error;
			});
			if (resolved === undefined) throw new Error(afterApproval ? PERMISSION_CHANGED : `${word} is not on a list you can read.`);
			refs.push({ list: resolved.list, number: resolved.number });
		}
	}
	const base = { projectId, from: fromFor(caller, site), to, text };
	const call: TeamCall = action === "message" ? { ...base, kind: action, title, inform, refs } : action === "report"
		? { ...base, kind: action, handoff, outcome: args.outcome, refs } : { ...base, kind: action, handoff: handoff! };
	return { call, name };
}

function startQuestion(call: TeamCall): string {
	if (call.kind === "ask") return `Ask a lead directly under this one how hand-off ${call.handoff} stands.`;
	return call.kind === "message" && call.inform ? "Send a message to a lead directly under this one."
		: "Send a message to a lead directly under this one, opening a hand-off.";
}

async function writePrepared(tx: Tx, task: TaskId, { call, name }: Awaited<ReturnType<typeof prepare>>): Promise<TeamCallReceipt> {
	const sender = call.kind === "cancel" ? await confirmedName(tx, call.projectId, call.from.team) : undefined;
	return recordTeamCallIn(tx, task, call, (message, handoff) => {
		const label = handoff === undefined ? undefined : `${handoff.id} “${handoff.title}”`;
		switch (call.kind) {
			case "message": return `${label === undefined ? `Told ${name}.` : `Opened ${label} for ${name}.`} ${name} reads it with team list: pi² does not wake it for this yet.`;
			case "report": return call.to === "person" ? "Reported to the person. Orchestrator is told only that you reported."
				: `Reported${label === undefined ? "" : ` ${message.outcome} on ${label}`} to ${name}.`;
			case "ask": return `Asked ${name} how ${handoff!.id} stands; its report will come back to you.`;
			case "cancel": return `${sender} cancelled ${label}: stop work on it.`;
		}
	});
}

function detailsOf(receipt?: Readonly<TeamCallReceipt>): TeamWriteResult["details"] {
	if (receipt?.opened !== true || receipt.handoff === null) return undefined;
	return { handoff: receipt.handoff, message: receipt.message };
}

/** Pass the committed receipt of this successful call, or none for a failure or an old entry. */
export function readTeamResultDetails(receipt?: Readonly<TeamCallReceipt>): TeamWriteResult["details"] {
	return detailsOf(receipt);
}

function resultOf(receipt: TeamCallReceipt): TeamWriteResult {
	const details = detailsOf(receipt);
	return details === undefined ? { text: receipt.text } : { text: receipt.text, details };
}

async function startSiteIn(tx: Tx, caller: TeamCaller, site: TeamWriteSite, call: TeamCall): Promise<string> {
	const target = await storedTeamIn(tx, call.to);
	if (target?.projectId !== caller.projectId || target.removedAt !== undefined || target.paused !== undefined) throw new Error(PERMISSION_CHANGED);
	return JSON.stringify([await switchSiteIn(tx, caller.projectId, site.conversationId, caller.agentId, true), target.id, target.lead, target.above,
		await confirmedName(tx, caller.projectId, target.id), await listNow(target.id, tx)]);
}

/** No offering, admission, delivery or projection. The tool task supplies identity, never the model. */
let prepareWorkRefs: ((site: TeamWriteSite) => Promise<ResolveTeamRef>) | undefined;
export function wireWorkRefPreparation(prepare: NonNullable<typeof prepareWorkRefs>): void { prepareWorkRefs = prepare; }

export async function runTeamWrite(site: TeamWriteSite, args: TeamWriteArgs, resolveRef?: ResolveTeamRef,
	askSwitch: typeof requireSwitch = requireSwitch): Promise<TeamWriteResult> {
	const { api, context, conversationId, task, callId } = site;
	const resolve = resolveRef ?? (prepareWorkRefs === undefined ? async () => undefined : await prepareWorkRefs(site));
	const { action } = args;
	const key = teamCallKey(callId);
	await api.commit((tx) => checkTeamCallerIn(tx, conversationId, action), context);
	// No draft just to look for an absent receipt: a denied start must not create one.
	const prior = (await api.snapshot(TeamCallReceipts, task, context))?.results[key];
	if (prior !== undefined) return api.commit(async (tx) => {
		const caller = await checkTeamCallerIn(tx, conversationId, action).catch(() => { throw new Error(PERMISSION_CHANGED); });
		return resultOf(ownedReceipt(prior, fromFor(caller, site)));
	}, context);
	const frozen = freezeArgs(args, action);
	const plan = await api.commit(async (tx) => {
		const caller = await checkTeamCallerIn(tx, conversationId, action);
		if (action === "report" || action === "cancel") {
			const replay = (await tx.doc(TeamCallReceipts, task)).results[key];
			return { receipt: replay !== undefined ? ownedReceipt(replay, fromFor(caller, site)) : await writePrepared(tx, task, await prepare(tx, caller, site, frozen, resolve)) };
		}
		const prepared = await prepare(tx, caller, site, frozen, resolve);
		return { question: startQuestion(prepared.call), call: prepared.call, site: await startSiteIn(tx, caller, site, prepared.call) };
	}, context);
	if (plan.receipt !== undefined) return resultOf(plan.receipt);
	const permission = await askSwitch({ conversationId, id: String(task), callId, tool: "team", arguments: frozen, api, context }, "startAgents", plan.question);
	if (!permission.ok) throw new Error(permission.reason);
	return api.commit(async (tx) => {
		const caller = await checkTeamCallerIn(tx, conversationId, action).catch(() => { throw new Error(PERMISSION_CHANGED); });
		const replay = (await tx.doc(TeamCallReceipts, task)).results[key];
		if (replay !== undefined) return resultOf(ownedReceipt(replay, fromFor(caller, site)));
		if (await startSiteIn(tx, caller, site, plan.call) !== plan.site) throw new Error(PERMISSION_CHANGED);
		await checkSwitchIn(tx, { conversationId, task: String(task), call: callId }, "startAgents", permission);
		const prepared = await prepare(tx, caller, site, frozen, resolve, true);
		if (!isDeepStrictEqual(prepared.call, plan.call)) throw new Error(PERMISSION_CHANGED);
		return resultOf(await writePrepared(tx, task, { ...prepared, call: plan.call }));
	}, context);
}

export type GivenTeamItem = { message: Readonly<TeamMessage>; handoff?: Readonly<HandoffLabel>; sender: string };
export type TeamItemsToGive = {
	ids: readonly string[];
	by?: NonNullable<TeamMessage["given"]>["by"];
	/** Return just the eligible ids that will be rendered, if not all of them. */
	select?: (eligible: readonly GivenTeamItem[]) => readonly string[];
	at?: number;
};

async function teamTreeIn(tx: Tx, projectId: string, caller?: string) {
	const { entry, preview } = await storedProjectTeamsIn(tx, projectId);
	const project = (await tx.doc(Projects)).projects[projectId];
	const { agents } = await tx.doc(Agents);
	const rows = new Map<string, Team>(), children = new Map<string, Team[]>(), levels = new Map<string, number>();
	const owner = new Map<number, string | null>(), below: Team[] = [];
	const claim = (id: number | null, team: string) => {
		if (id !== null) owner.set(id, !owner.has(id) || owner.get(id) === team ? team : null);
	};
	if (project !== undefined) for (const id of [project.conversation, ...project.earlier]) claim(id, projectId);
	for (const [id, row] of Object.entries(entry?.teams ?? {})) {
		if (row?.id !== id || row.projectId !== projectId || id === projectId) continue;
		rows.set(id, row);
		for (const conversation of [row.conversation, ...row.earlier]) claim(conversation, id);
		if (row.removedAt !== undefined) continue;
		const siblings = children.get(row.above) ?? [];
		siblings.push(row);
		children.set(row.above, siblings);
	}
	for (const siblings of children.values()) siblings.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
	const visit = (id: string, level: number, under = false) => {
		levels.set(id, level);
		for (const child of children.get(id) ?? []) {
			if (under || id === caller) below.push(child);
			visit(child.id, level + 1, under || id === caller);
		}
	};
	if (preview && project !== undefined) visit(projectId, 0);
	return { projectId, rows, children, levels, owner, below, earlier: (id: string) => (id === projectId ? project?.earlier : rows.get(id)?.earlier) ?? [],
		name: (id: string) => id === projectId ? "Orchestrator" : agents[rows.get(id)!.lead]?.name ?? rows.get(id)!.lead };
}

type TeamTree = Awaited<ReturnType<typeof teamTreeIn>>;

/** Pass admitted destination candidates in the commit that gives them. A foreign id is ignored, never discarded;
 * messages for a still-related team wait even with no current conversation. */
export async function giveTeamItems(tx: Tx, items: TeamItemsToGive, conversationId: number) {
	const projectId = (await tx.doc(Library)).conversations[String(conversationId)]?.projectId;
	if (projectId === undefined || items.ids.length === 0) return { given: [], letGo: [] };
	const current = await currentTeamCallerIn(tx, conversationId).catch((error: unknown) => {
		if (!(error instanceof Error) || error.message !== NOT_LEAD) throw error;
		return undefined;
	});
	const tree = await teamTreeIn(tx, projectId);
	return giveIn(tx, await tx.doc(Handoffs), items, conversationId, tree, current?.team ?? tree.owner.get(conversationId), current !== undefined);
}

async function giveIn(tx: Tx, doc: HandoffsDoc, { ids, by = "wake", select, at = Date.now() }: TeamItemsToGive,
	conversationId: number, tree: TeamTree, team: string | null | undefined, current: boolean) {
	const given: GivenTeamItem[] = [], letGo: string[] = [], eligible: GivenTeamItem[] = [];
	const watchers = new Map<string, boolean>();
	for (const id of new Set(ids)) {
		const message = doc.messages[id];
		if (message?.given !== null || message.to !== team || message.to === "person" || message.projectId !== tree.projectId) continue;
		const { from, kind, to } = message;
		const handoff = message.handoff === null ? undefined : doc.handoffs[message.handoff];
		// A valid relationship outlives an earlier conversation; only the current one can receive it.
		const adjacent = tree.levels.has(from.team) && tree.levels.has(to) && (kind === "report"
			? tree.rows.get(from.team)?.above === to : tree.rows.get(to)?.above === from.team);
		if (adjacent && kind === "report" && !watchers.has(from.team)) watchers.set(from.team, await isWatcher(from.team, tx));
		if (!adjacent || (kind === "report" && watchers.get(from.team) === true)) {
			delete doc.messages[id];
			if (handoff !== undefined) handoff.thread = handoff.thread.filter((key) => key !== id);
			letGo.push(id);
		} else if (current) {
			eligible.push({ message, handoff: handoff && { id: handoff.id, title: handoff.title }, sender: tree.name(from.team) });
		}
	}
	eligible.sort((a, b) => a.message.at - b.message.at || Number(a.message.id.slice(1)) - Number(b.message.id.slice(1)));
	const selected = select === undefined ? undefined : new Set(select(eligible));
	for (const item of eligible) {
		const { id } = item.message;
		if (selected !== undefined && !selected.has(id)) continue;
		const message = doc.messages[id] = { ...item.message, given: { by, at, conversationId } };
		given.push({ ...item, message });
	}
	const taken = new Set([...letGo, ...(by === "read" ? given.map(({ message }) => message.id) : [])].map((id) => `team:${id}`));
	if (taken.size !== 0) {
		const { arrived } = await tx.doc(Wakes);
		const { conversations } = await tx.doc(Library);
		// Placement can still route earlier arrivals. Only Team.earlier or Project.earlier, with matching Library project and unique ownership, proves that lineage.
		const earlier = current && team != null ? tree.earlier(team).filter((id) => tree.owner.get(id) === team && conversations[String(id)]?.projectId === tree.projectId) : [];
		for (const id of [conversationId, ...earlier]) {
			const queue = arrived[String(id)];
			if (queue === undefined) continue;
			const left = queue.filter((item) => item.kind !== "team" || !taken.has(item.key));
			if (left.length === queue.length) continue;
			if (left.length === 0) delete arrived[String(id)];
			else arrived[String(id)] = left;
		}
	}
	return { given, letGo };
}

/** 15.8's shared lines: the attributed body is separate from pi²'s line. Piece 22 may append independent evidence separately. */
export function teamItemText({ message, handoff, sender }: GivenTeamItem): string {
	const label = handoff === undefined ? "" : handoffLabel(handoff);
	const words = message.text === "" ? "" : `\n${message.text}`;
	switch (message.kind) {
		case "message": return `${handoff === undefined ? `${sender} tells you:` : handoffFrom(sender, handoff)}${words}`;
		case "report": return `${sender} reported${label === "" ? "" : ` ${message.outcome} on ${label}`}:${words}`;
		case "ask": return `${sender} asks how ${label} stands. Answer with team report.${words}`;
		case "cancel": return `${sender} cancelled ${label}: stop work on it.${words}`;
	}
}

export type TeamListReaders = {
	leadState: (tx: Tx, team: string) => Promise<"working" | "idle">;
	needsPerson: (tx: Tx, team: string) => Promise<number>;
	listName: (tx: Tx, list: string) => Promise<string>;
	watcherCounts: (tx: Tx, team: string) => Promise<{ proposals: number; questions: number }>;
	/** Piece 13 supplies the effective-switch and scope checks, and returns only eligible lines. */
	answerQuestions?: (tx: Tx, caller: Readonly<TeamCaller>) => Promise<readonly string[]>;
};
export type TeamListSite = Pick<TeamWriteSite, "conversationId" | "callId" | "context" | "task"> & { api: Pick<Harness, "commit"> };
const TeamListReceipts = defineDoc<{ results: Record<string, Pick<TeamCallReceipt, "from" | "text">> }>({
	kind: "pi2.teamListCall", scope: "task", version: 1, initial: () => ({ results: {} }), checkpointWhen: () => true,
});
const LIST_LIMIT = 30;
const DAY = 86_400_000;
const needCount = (n: number) => `${n} ${n === 1 ? "needs" : "need"} the person`;
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const listTime = (at: number, now: number) => new Date(at).toDateString() === new Date(now).toDateString()
	? clock.format(at) : `${dayMonth.format(at)} ${clock.format(at)}`;

function outgoingLine(row: Handoff, name: string, doc: HandoffsDoc, now: number): string {
	const prefix = `${handoffLabel(row)} to ${name}: ${row.state}`;
	if (row.closedAt !== null) return `${prefix} ${listTime(row.closedAt, now)}.`;
	let last: TeamMessage | undefined, blockedAt: number | undefined;
	for (const id of row.thread) {
		const message = doc.messages[id];
		if (message?.kind !== "report") continue;
		blockedAt = message.outcome === "blocked" ? blockedAt ?? message.at : undefined;
		last = message;
	}
	// updatedAt includes asks and more reports on the same state; use the retained transition instead.
	const since = row.state === "blocked" ? blockedAt ?? row.createdAt : row.createdAt;
	const stale = now - (last?.at ?? row.createdAt) >= DAY;
	const summary = last === undefined ? (stale ? "no report in a day" : "no report yet")
		: `last report ${listTime(last.at, now)}, ${last.outcome}${stale ? "; no report in a day" : ""}`;
	return `${prefix} since ${listTime(since, now)}; ${summary}.`;
}

/** The arguments are deliberately opaque: list takes no information from them, including caller identity. */
export async function runTeamList(site: TeamListSite, _args: unknown, readers: TeamListReaders, now = Date.now()): Promise<{ text: string }> {
	const { api, context, conversationId, task, callId } = site;
	return api.commit(async (tx) => {
		const caller = await checkTeamCallerIn(tx, conversationId, "list");
		const from = { team: caller.team, agentId: caller.agentId, conversationId, callId };
		const { results } = await tx.doc(TeamListReceipts, task);
		const key = teamCallKey(callId), prior = results[key];
		if (prior !== undefined) return { text: ownedReceipt(prior, from).text };
		const { projectId, team } = caller;
		const tree = await teamTreeIn(tx, projectId, team), { name, children, levels, below } = tree;
		const above = tree.rows.get(team)?.above, direct = new Set(children.get(team)?.map(({ id }) => id));
		const doc = await tx.doc(Handoffs);
		const sent: Handoff[] = [], live = new Map<string, Handoff>(), closedIds = new Set<string>(), open = new Map<string, number>();
		for (const row of Object.values(doc.handoffs)) {
			if (row.projectId !== projectId) continue;
			const active = liveHandoff(row);
			if (active) for (const id of [row.from, row.to]) open.set(id, (open.get(id) ?? 0) + 1);
			if (row.from === team && (active || (row.closedAt !== null && now - row.closedAt <= DAY))) sent.push(row);
			if (row.to === team && row.from === above) {
				if (active) live.set(row.id, row);
				else closedIds.add(row.id);
			}
		}
		const ids = Object.values(doc.messages).filter((row) => row.projectId === projectId && row.to === team && row.given === null).map((row) => row.id);
		const incoming = new Map<string, Handoff>();
		let reports = 0, informs = 0, closedMessages = 0;
		const { given } = await giveIn(tx, doc, { ids, by: "read", at: now, select: (eligible) => {
			// Eligibility is checked before a waiting message can give its hand-off priority.
			for (const { message: m } of eligible) {
				if (incoming.size === LIST_LIMIT) break;
				if (m.kind !== "report" && m.handoff !== null && live.has(m.handoff)) incoming.set(m.handoff, live.get(m.handoff)!);
			}
			for (const [id, row] of live) {
				if (incoming.size === LIST_LIMIT) break;
				incoming.set(id, row);
			}
			return eligible.filter(({ message: m }) => {
				if (m.kind === "report") return reports++ < LIST_LIMIT;
				if (m.handoff === null) return informs++ < LIST_LIMIT;
				return incoming.has(m.handoff) || (closedIds.has(m.handoff) && closedMessages++ < LIST_LIMIT - incoming.size);
			}).map(({ message }) => message.id);
		} }, conversationId, tree, team, true);
		const lines: string[] = [];
		const section = async <T>(rows: readonly T[], line: (row: T) => string | Promise<string>) => {
			for (const row of rows.slice(0, LIST_LIMIT)) lines.push(await line(row));
			if (rows.length > LIST_LIMIT) lines.push(`and ${rows.length - LIST_LIMIT} more`);
		};
		await section(below, async ({ id, above: parent }) => {
			const under = parent === team ? "under you" : `under ${name(parent)}`;
			const head = `${name(id)} (`;
			const state = await readers.leadState(tx, id);
			if (await isWatcher(id, tx)) {
				const { proposals, questions } = await readers.watcherCounts(tx, id);
				return `${head}a watcher, ${under}): ${state}; ${count(proposals, "proposal")} waiting; ${count(questions, "question")} for the person.`;
			}
			return `${head}${under}; level ${levels.get(id)}): ${state}; ${needCount(await readers.needsPerson(tx, id))}; list ${await readers.listName(tx, await listNow(id, tx))}; ${count(open.get(id) ?? 0, "open hand-off")}.`;
		});
		await section((above === undefined ? [] : children.get(above) ?? []).filter(({ id }) => id !== team), async ({ id }) =>
			`Beside you: ${name(id)} (${await readers.leadState(tx, id)}, ${needCount(await readers.needsPerson(tx, id))}).`);
		await section(sent, (row) => outgoingLine(row, direct.has(row.to) ? name(row.to) : "a lead no longer under you", doc, now));
		await section([...incoming.values()], (row) => {
			const unread = given.filter(({ message }) => message.kind !== "report" && message.handoff === row.id);
			return unread.length === 0 ? handoffFrom(name(row.from), row) : unread.map(teamItemText).join("\n");
		});
		lines.push(...given.filter(({ message }) => message.kind !== "report" && message.handoff !== null && closedIds.has(message.handoff)).map(teamItemText));
		const receivedCount = live.size + closedMessages;
		if (receivedCount > LIST_LIMIT) lines.push(`and ${receivedCount - LIST_LIMIT} more`);
		lines.push(...given.filter(({ message }) => message.kind !== "report" && message.handoff === null).map(teamItemText));
		if (informs > LIST_LIMIT) lines.push(`and ${informs - LIST_LIMIT} more`);
		lines.push(...given.filter(({ message }) => message.kind === "report").map(teamItemText));
		if (reports > LIST_LIMIT) lines.push(`and ${reports - LIST_LIMIT} more`);
		await section(await readers.answerQuestions?.(tx, caller) ?? [], (line) => line);
		const text = lines.join("\n") || "Nothing to list: no teams under or beside you, no hand-offs, messages or reports.";
		results[key] = { from, text };
		return { text };
	}, context);
}
