// The team tool, hand-off store and teams event parts (docs/projects.md 15.3–15.5).
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { defineDoc, defineTool, type Harness, type Observation, type TaskId, type ToolExecutionResult, type Tx } from "@earendil-works/pi-durable";
import { arr, bool, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import { isPutAway } from "./archive.ts";
import { maskKeys } from "./devices.ts";
import type { Engine, Feature } from "./features.ts";
import { Needs, type NeedsDoc } from "./needs.ts";
import { checkSwitchIn, PERMISSION_CHANGED, Projects, requireSwitch, type SwitchAsk, switchSiteIn } from "./projects.ts";
import { Agents, Library, runsAs } from "./state.ts";
import { aboveOf, addTeamNews, deviceSees, directlyUnder, isWatcher, listNow, listOwner, listsOf, parseRef, pathOf, resolveItem, storedProjectTeamsIn, storedTeamIn, teamName, teamOf, teamOfConversation, teamsOn, teamsUnder, wireTeamsPart, wireTeamsReport, type DeviceTarget, type Team, type WorkRef } from "./teams.ts";
import { teamArrival } from "./teamwake.ts";
import { wakeTargetIn } from "./wakeadmission.ts";
import { arriveIn, arrivedIn, Wakes } from "./wakes.ts";

export type Handoff = {
	id: string;
	projectId: string;
	from: string;
	to: string;
	title: string;
	titleGiven?: true;
	titleHomeAt?: number[];
	titleTrim?: [string, string];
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
	homeAt?: number[];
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

type MessageFields = Pick<TeamMessage, "id" | "kind" | "text" | "outcome" | "at" | "given">;
type HandoffRowMessage = MessageFields & { textBy: "agent"; textCut?: true };
export type HandoffRow = Omit<Handoff, "titleGiven" | "titleHomeAt" | "titleTrim"> & { titleBy: "agent"; messages: HandoffRowMessage[]; earlierMessages: number };
export type WatcherReportRow = Omit<TeamMessage, "homeAt"> & Pick<HandoffRowMessage, "textBy" | "textCut">;
export type TeamEventRows<T> = { rows: T[]; omitted: number };
type DeviceSees = (target: DeviceTarget) => boolean;
let committedHandoffs: (() => Readonly<HandoffsDoc> | undefined) | undefined;

/**
 * The transcript projections' read of the hand-offs: the document as memory adopted its newest commit, never older than
 * any entry a device is being sent (`teamTool`'s `follow`), or undefined while that cannot be shown: before the feature
 * follows the document, after it stopped, and while the document is absent. For a device's projection of an entry only,
 * never for authority: a `team` result's `details` and a wake's `data.items[].team` (remote.ts's registrations).
 */
export function publishedHandoffs(): Readonly<HandoffsDoc> | undefined {
	return committedHandoffs?.();
}

function isMessageId(id: unknown): id is string {
	return typeof id === "string" && /^m[1-9][0-9]{0,15}$/u.test(id) && Number.isSafeInteger(Number(id.slice(1)));
}

/** Only live device-visible references on an already visible tool-result entry. */
export function teamResultDetailsForDevice(value: unknown, sees: DeviceSees): TeamWriteResult["details"] {
	if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(value, "handoff") || !Object.hasOwn(value, "message")) return undefined;
	const { handoff, message } = value as Record<string, unknown>;
	if (typeof handoff !== "string" || !/^h[1-9][0-9]{0,14}$/u.test(handoff) ||
		!isMessageId(message) || Number(message.slice(1)) > MAX_OPENING_MESSAGE) return undefined;
	const doc = publishedHandoffs();
	const row = doc?.handoffs?.[handoff], opener = doc?.messages?.[message];
	if (row?.id !== handoff || !Array.isArray(row.thread) || row.thread[0] !== message ||
		opener?.id !== message || opener.handoff !== row.id || !sees({ team: row.from }) || !sees({ team: row.to })) return undefined;
	return { handoff, message };
}
const HANDOFF_BYTES = 192 * 1024, REPORT_BYTES = 64 * 1024;
// Node supplies the ES2024 method even though the engine's TypeScript library target is older.
const wellFormed = (text: string) => (text as string & { toWellFormed(): string }).toWellFormed();

function cutText(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const high = text.charCodeAt(limit - 1), low = text.charCodeAt(limit);
	return text.slice(0, high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? limit - 1 : limit);
}

const homeFolder = () => (process.env.HOME || homedir()).replace(/\/+$/, "");

// A default title may already contain replacements from its opener before its own scrub.
function scrubHome(source: string, home: string, prior: readonly number[] = []) {
	const parts = home === "" ? [source] : source.split(home), homeAt: number[] = [];
	let from = 0, written = 0, i = 0;
	for (const [index, part] of parts.entries()) {
		const end = from + part.length;
		for (; i < prior.length && prior[i]! < end; i++) if (prior[i]! >= from) homeAt.push(written + prior[i]! - from);
		written += part.length;
		if (index + 1 < parts.length) homeAt.push(written++);
		from = end + home.length;
	}
	return { text: parts.join("~"), homeAt };
}

function validHomeOffsets(text: string, offsets: unknown): offsets is readonly number[] {
	if (!Array.isArray(offsets)) return false;
	let last = -1;
	for (const at of offsets) {
		if (!Number.isInteger(at) || at <= last || text[at] !== "~") return false;
		last = at;
	}
	return true;
}

export function maskForDevice(text: string, homeAt?: readonly number[], trim?: readonly [string, string]): string {
	const home = homeFolder();
	const pad = Array.isArray(trim) && trim.length === 2 && [trim[0], trim[1]].every((s) => typeof s === "string" && !/\S/u.test(s)) ? trim : undefined;
	let source = text;
	if (home !== "" && validHomeOffsets(text, homeAt) && homeAt.length > 0) {
		let from = 0, original = "";
		for (const at of homeAt) {
			original += text.slice(from, at) + home;
			from = at + 1;
		}
		source = original + text.slice(from);
	}
	// Even a restored row with missing or damaged offsets can still contain this Mac's literal home.
	const masked = maskKeys((pad?.[0] ?? "") + source + (pad?.[1] ?? ""));
	return home === "" ? masked : masked.split(home).join("~");
}

function previewText(source: string, limit: number, device: boolean | "masked", homeAt?: readonly number[]): Pick<HandoffRowMessage, "text" | "textBy" | "textCut"> {
	const whole = wellFormed(device === true ? maskForDevice(source, homeAt) : source);
	let text = cutText(whole, limit);
	if (device) {
		// Cutting can itself expose a new end-of-string match. Keep the transport's second mask from expanding the preview.
		text = cutText(maskKeys(text), limit);
		if (maskKeys(text) !== text) text = "";
	}
	return { text, textBy: "agent", ...(whole.length > limit || (text === "" && whole !== "") ? { textCut: true } : {}) };
}

/** Keep a priority prefix, charging exactly as JSON encodes it, including omission counts and punctuation. */
function boundedRows<T, U>(candidates: readonly T[], limit: number, bytes: number, rowOf: (value: T) => U): TeamEventRows<U> {
	const rows: U[] = [];
	const envelope = Buffer.byteLength(JSON.stringify({ rows: [], omitted: 0 })) - 1;
	let length = 0;
	for (const candidate of candidates) {
		if (rows.length === limit) break;
		const row = rowOf(candidate);
		const next = length + (rows.length === 0 ? 0 : 1) + Buffer.byteLength(JSON.stringify(row));
		if (envelope + next + String(candidates.length - rows.length - 1).length > bytes) break;
		length = next;
		rows.push(row);
	}
	return { rows, omitted: candidates.length - rows.length };
}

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

function isMessage(value: unknown): value is MessageFields {
	if (!isObject(value)) return false;
	const { id, kind, text, at, given, outcome } = value;
	return isText(id) && isText(text) && isNumber(at) && (kind === "message" || kind === "report" || kind === "ask" || kind === "cancel") &&
		(outcome === undefined || outcome === "done" || outcome === "failed" || outcome === "blocked" || outcome === "progress") &&
		(given === null || (isObject(given) && (given.by === "wake" || given.by === "read") && isNumber(given.at) && isNumber(given.conversationId)));
}

function isHandoff(value: unknown): value is Handoff {
	if (!isObject(value)) return false;
	const { id, projectId, from, to, title, state, createdAt, updatedAt, closedAt, refs, thread } = value;
	return isText(id) && isText(projectId) && isText(from) && isText(to) && isText(title) &&
		(state === "open" || state === "done" || state === "failed" || state === "blocked" || state === "cancelled" || state === "ended") &&
		isNumber(createdAt) && isNumber(updatedAt) && (closedAt === null || isNumber(closedAt)) &&
		arrayOf(refs, isWorkRef) && arrayOf(thread, isText);
}

function isTeamMessage(value: unknown): value is TeamMessage {
	if (!isObject(value)) return false;
	const { from, projectId, to, handoff } = value;
	return isText(projectId) && isText(to) && (handoff === null || isText(handoff)) &&
		isObject(from) && isText(from.team) && isText(from.agentId) && isNumber(from.conversationId) && isText(from.callId) &&
		isMessage(value);
}

function messageFields({ id, kind, text, outcome, at, given, homeAt }: Readonly<TeamMessage>, limit: number, device: boolean): HandoffRowMessage {
	return { id, kind, ...previewText(text, limit, device, homeAt), at,
		given: given === null ? null : { by: given.by, at: given.at, conversationId: given.conversationId },
		...(outcome === undefined ? {} : { outcome }) };
}

const firstLine = (text: string) => text.trim().split(/\r?\n/u, 1)[0]!;

function deviceTitle(row: Readonly<Handoff>, opener: TeamMessage | undefined): string {
	if (opener === undefined || opener.id !== row.thread[0] || opener.kind !== "message" ||
		opener.from.team !== row.from || opener.to !== row.to || opener.text.trim() === "") return "";
	if (row.titleGiven === true) return previewText(maskForDevice(row.title, row.titleHomeAt, row.titleTrim).trim(), 200, "masked").text;
	// A secret can span lines, so mask before taking even the first line.
	return previewText(firstLine(maskForDevice(opener.text, opener.homeAt)), 200, "masked").text;
}

function handoffRow(row: Readonly<Handoff>, refs: readonly WorkRef[], messages: readonly TeamMessage[], device: boolean): HandoffRow {
	const { id, projectId, from, to, title, state, thread, createdAt, updatedAt, closedAt } = row;
	return { id, projectId, from, to, title: device ? deviceTitle(row, messages[0]) : wellFormed(title), titleBy: "agent",
		refs: refs.map(({ list, number }) => ({ list, number })), state,
		// Thread ids, like the message count, must not name messages the device cannot see.
		thread: device ? messages.map(({ id }) => id) : thread.slice(), createdAt, updatedAt, closedAt, earlierMessages: Math.max(0, messages.length - 20),
		messages: messages.slice(-20).map((message) => messageFields(message, 200, device)) };
}

/** The person's app view (15.4), not the model's list. History keeps the stored team ids after removal. */
export function readHandoffRows(doc: Readonly<HandoffsDoc> | undefined, projectId: string, now: number, sees?: DeviceSees): TeamEventRows<HandoffRow> {
	if (doc === undefined) return { rows: [], omitted: 0 };
	const belongs = (message: unknown, row: Handoff) => isObject(message) && message.projectId === projectId && message.handoff === row.id;
	const candidates = Object.values(doc.handoffs)
		.filter((row) => isHandoff(row) && row.projectId === projectId && (liveHandoff(row) || (row.closedAt !== null && keptForEvent(row.closedAt, now))) &&
			(sees === undefined || (sees({ team: row.from }) && sees({ team: row.to }) && row.thread.every((id) => {
				const message = doc.messages[id];
				return !belongs(message, row) || isTeamMessage(message);
			}))))
		.sort((a, b) => Number(liveHandoff(b)) - Number(liveHandoff(a)) ||
			(liveHandoff(a) ? a.createdAt - b.createdAt || byIdNumber(a, b) : b.closedAt! - a.closedAt! || byIdNumber(b, a)));
	return boundedRows(candidates, 200, HANDOFF_BYTES, (row) => {
		const messages = row.thread.flatMap((id) => {
			const message = doc.messages[id];
			return belongs(message, row) && isTeamMessage(message) &&
				(sees === undefined || (sees({ team: message.from.team }) && sees({ team: message.to }))) ? [message] : [];
		});
		const refs = sees === undefined ? row.refs : row.refs.filter(({ list }) => sees({ list }));
		return handoffRow(row, refs, messages, sees !== undefined);
	});
}

/** Filter the committed candidates before either cap, never count rows that did not pass visibility. */
export function handoffRowsForDevice(doc: Readonly<HandoffsDoc> | undefined, projectId: string, now: number, sees: DeviceSees): TeamEventRows<HandoffRow> {
	return readHandoffRows(doc, projectId, now, sees);
}

function watcherReportRow(row: Readonly<TeamMessage>, device: boolean): WatcherReportRow {
	const { projectId, from, to, handoff } = row;
	return Object.assign(messageFields(row, 1_000, device), { projectId, from: { team: from.team, agentId: from.agentId,
		conversationId: from.conversationId, callId: from.callId }, to, handoff });
}

/** In this store, only a watcher's unasked report is addressed to the person. */
function isWatcherReport(row: unknown): row is TeamMessage {
	return isTeamMessage(row) && row.kind === "report" && row.to === "person" && row.handoff === null;
}

export function readWatcherReports(doc: Readonly<HandoffsDoc> | undefined, projectId: string, now: number, sees?: DeviceSees): TeamEventRows<WatcherReportRow> {
	const candidates = Object.values(doc?.messages ?? {})
		.filter((row) => isWatcherReport(row) && row.projectId === projectId && keptForEvent(row.at, now) &&
			(sees === undefined || sees({ team: row.from.team })))
		.sort((a, b) => b.at - a.at || byIdNumber(b, a));
	return boundedRows(candidates, 50, REPORT_BYTES, (row) => watcherReportRow(row, sees !== undefined));
}

export function watcherReportsForDevice(doc: Readonly<HandoffsDoc> | undefined, projectId: string, now: number, sees: DeviceSees): TeamEventRows<WatcherReportRow> {
	return readWatcherReports(doc, projectId, now, sees);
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
const MAX_OPENING_HANDOFF = 999_999_999_999_999;
const MAX_OPENING_MESSAGE = MAX_OPENING_HANDOFF + 1;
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
	const home = homeFolder();
	const words = call.text ?? "";
	checkWords(kind, words, kind === "message" ? call.title : undefined);
	const { text, homeAt } = scrubHome(words, home);
	const opening = kind === "message" && call.inform !== true;
	const refs = kind === "message" || kind === "report" ? call.refs : undefined;
	if ((refs?.length ?? 0) > 20) throw new Error("Name at most 20 work items in one call.");
	const doc = await tx.doc(Handoffs);
	const old = kind !== "message" && call.handoff !== undefined ? linked(doc, call, call.handoff) : undefined;
	const count = opening ? 2 : 1;
	if (!Number.isSafeInteger(doc.next) || doc.next < 1 || doc.next > Number.MAX_SAFE_INTEGER - count ||
		(opening && doc.next > MAX_OPENING_HANDOFF)) throw new Error("Hand-off ids are exhausted.");
	const id = `m${doc.next + count - 1}`;
	const outcome = old !== undefined && kind === "report" ? call.outcome ?? "progress" : undefined;
	let handoff: Handoff | undefined;
	if (opening) {
		const rawTitle = call.title ?? "", supplied = rawTitle.trim();
		const titleTrim: [string, string] = [rawTitle.slice(0, rawTitle.length - rawTitle.trimStart().length), rawTitle.slice(rawTitle.trimEnd().length)];
		const line = supplied || firstLine(text), start = text.length - text.trimStart().length;
		const prior = supplied ? [] : homeAt.filter((at) => start <= at && at < start + line.length).map((at) => at - start);
		const scrubbed = scrubHome(line, home, prior), title = cutText(scrubbed.text, 200);
		const titleHomeAt = scrubbed.homeAt.filter((at) => at < title.length);
		handoff = { id: `h${doc.next}`, projectId, from: from.team, to, title, ...(supplied ? { titleGiven: true } : {}),
			...(supplied && (titleTrim[0] || titleTrim[1]) ? { titleTrim } : {}), ...(titleHomeAt.length ? { titleHomeAt } : {}), refs: union([], refs), state: "open", thread: [id], createdAt: at, updatedAt: at, closedAt: null };
	} else if (old !== undefined) {
		const joined = union(old.refs, refs);
		if (kind === "report" && joined.length > 100) throw new Error(`${old.id} already names 100 work items: it takes no more.`);
		const state = kind === "cancel" ? "cancelled" : outcome === "progress" ? "open" : outcome ?? old.state;
		handoff = { ...old, state, refs: joined, thread: [...old.thread, id], updatedAt: at,
			closedAt: state === "open" || state === "blocked" ? null : at };
	}
	const { team, agentId, conversationId, callId } = from;
	const message: TeamMessage = { id, projectId, from: { team, agentId, conversationId, callId }, to, kind, handoff: handoff?.id ?? null, text,
		...(homeAt.length ? { homeAt } : {}), ...(outcome === undefined ? {} : { outcome }), at, given: null };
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
	changed?(force?: boolean): Promise<void>;
	linksChanged?(): Promise<void>;
	/** Settles once the hand-offs this write committed are followed for transcript links, before anything is woken. */
	followed?(): Promise<void>;
	log?(message: string): void;
};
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

async function ingressIn(tx: Tx, { projectId, from, to, kind }: TeamCall) {
	const origin = await wakeTargetIn(tx, from.conversationId, true);
	if (origin.kind !== "lead" || origin.target.projectId !== projectId || origin.target.team !== from.team ||
		origin.target.lead !== from.agentId || origin.target.conversationId !== from.conversationId) throw new Error(PERMISSION_CHANGED);
	const sender = from.team === projectId ? undefined : await storedTeamIn(tx, from.team);
	const recipient = to === "person" ? sender?.above : to;
	if (recipient === undefined || recipient === from.team) throw new Error(PERMISSION_CHANGED);
	const row = recipient === projectId ? undefined : await storedTeamIn(tx, recipient);
	if (kind === "report" ? sender?.above !== recipient : row?.above !== from.team) throw new Error(PERMISSION_CHANGED);
	const id = recipient === projectId ? (await tx.doc(Projects)).projects[projectId]?.conversation
		: row?.projectId === projectId ? row.conversation : undefined;
	if (id == null) throw new Error(PERMISSION_CHANGED);
	// This checks standing, not admission. A paused destination can receive an arrival, but cannot run it.
	const destination = await wakeTargetIn(tx, id, true);
	if (destination.kind !== "lead" || destination.target.projectId !== projectId || destination.target.team !== recipient ||
		destination.target.conversationId !== id) throw new Error(PERMISSION_CHANGED);
	return { target: destination.target, wake: to !== "person" && (kind !== "report" || sender?.wakeAbove !== false) };
}

async function writePrepared(tx: Tx, task: TaskId, { call, name }: Awaited<ReturnType<typeof prepare>>, { target, wake }: Awaited<ReturnType<typeof ingressIn>>) {
	const statusOnly = call.to === "person";
	const sender = call.kind === "cancel" || statusOnly ? await confirmedName(tx, call.projectId, call.from.team) : undefined;
	const above = statusOnly ? await confirmedName(tx, call.projectId, target.team) : undefined;
	const receipt = await recordTeamCallIn(tx, task, call, (message, handoff) => {
		const label = handoff === undefined ? undefined : `${handoff.id} “${handoff.title}”`;
		switch (call.kind) {
			case "message": return label === undefined ? `Told ${name}.` : `Opened ${label} for ${name}. ${name} is given it now, or once the project's limits allow, and reports back to you with team.`;
			case "report": return statusOnly ? `Reported to the person. ${above} is told only that you reported.`
				: `Reported${label === undefined ? "" : ` ${message.outcome} on ${label}`} to ${name}.`;
			case "ask": return `Asked ${name} how ${handoff!.id} stands; its report will come back to you.`;
			case "cancel": return `${sender} cancelled ${label}: stop work on it.`;
		}
	});
	if (wake || statusOnly) {
		const message = (await tx.doc(Handoffs)).messages[receipt.message]!;
		if (wake) await arriveIn(tx, target.conversationId, teamArrival(message));
		else await addTeamNews(tx, target.team, { kind: "team", ref: message.id, at: message.at,
			text: `${sender} reported to the person at ${listTime(message.at, message.at)}.` });
	}
	return { receipt, notify: wake ? target.conversationId : undefined };
}

/** Pass the committed receipt of this successful call, or none for a failure or an old entry. */
export function readTeamResultDetails(receipt?: Readonly<TeamCallReceipt>): TeamWriteResult["details"] {
	if (receipt?.opened !== true || receipt.handoff === null) return undefined;
	return { handoff: receipt.handoff, message: receipt.message };
}

function resultOf(receipt: TeamCallReceipt): TeamWriteResult {
	const details = readTeamResultDetails(receipt);
	return details === undefined ? { text: receipt.text } : { text: receipt.text, details };
}

async function startSiteIn(tx: Tx, caller: TeamCaller, site: TeamWriteSite, { target }: Awaited<ReturnType<typeof ingressIn>>): Promise<string> {
	return JSON.stringify([await switchSiteIn(tx, caller.projectId, site.conversationId, caller.agentId, true), target.team, target.lead, target.conversationId,
		await confirmedName(tx, caller.projectId, target.team), await listNow(target.team, tx)]);
}

/** The tool task supplies identity, never the model. */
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
			if (replay !== undefined) return { receipt: ownedReceipt(replay, fromFor(caller, site)) };
			const prepared = await prepare(tx, caller, site, frozen, resolve);
			return { ...await writePrepared(tx, task, prepared, await ingressIn(tx, prepared.call)), wrote: true, watcher: caller.watcher };
		}
		const prepared = await prepare(tx, caller, site, frozen, resolve);
		return { question: startQuestion(prepared.call), call: prepared.call, site: await startSiteIn(tx, caller, site, await ingressIn(tx, prepared.call)) };
	}, context);
	const finish = async ({ receipt, wrote, watcher, notify }: { receipt: TeamCallReceipt; wrote?: boolean; watcher?: boolean; notify?: number }) => {
		// A write can create the document. Follow it before the wake it queued can be given, or the result returned.
		if (wrote) await site.followed?.();
		if (notify !== undefined) {
			try {
				await arrivedIn(notify);
			} catch {
				// The receipt and arrival are already committed. Only repeat the notice: arrivedIn rereads the queue,
				// and placement consumes it in its own commit. Delivery failures are handled by wakes, not here.
				site.log?.("Could not notify a team wake; trying once more.");
				try { await arrivedIn(notify); }
				catch { site.log?.("Could not notify a team wake."); }
			}
		}
		if (wrote) {
			if (receipt.handoff !== null || watcher) await site.changed?.(true);
			else await site.linksChanged?.();
		}
		return resultOf(receipt);
	};
	if (plan.receipt !== undefined) return finish(plan);
	const permission = await askSwitch({ conversationId, id: String(task), callId, tool: "team", arguments: frozen, api, context }, "startAgents", plan.question);
	if (!permission.ok) throw new Error(permission.reason);
	const written = await api.commit(async (tx) => {
		const caller = await checkTeamCallerIn(tx, conversationId, action).catch(() => { throw new Error(PERMISSION_CHANGED); });
		const replay = (await tx.doc(TeamCallReceipts, task)).results[key];
		if (replay !== undefined) return { receipt: ownedReceipt(replay, fromFor(caller, site)) };
		const ingress = await ingressIn(tx, plan.call);
		if (await startSiteIn(tx, caller, site, ingress) !== plan.site) throw new Error(PERMISSION_CHANGED);
		await checkSwitchIn(tx, { conversationId, task: String(task), call: callId }, "startAgents", permission);
		const prepared = await prepare(tx, caller, site, frozen, resolve, true);
		if (!isDeepStrictEqual(prepared.call, plan.call)) throw new Error(PERMISSION_CHANGED);
		return { ...await writePrepared(tx, task, prepared, ingress), wrote: true };
	}, context);
	return finish(written);
}

export type GivenTeamItem = { message: Readonly<TeamMessage>; handoff?: Readonly<HandoffLabel>; sender: string };
export type TeamItemsToGive = {
	ids: readonly string[];
	by?: NonNullable<TeamMessage["given"]>["by"];
	/** Return just the ids to render, or none to check adjacency without giving. Earlier origins can only inspect. */
	select?: (eligible: readonly GivenTeamItem[]) => readonly string[];
	at?: number;
};

async function teamTreeIn(tx: Tx, projectId: string, caller?: string) {
	const { entry, preview } = await storedProjectTeamsIn(tx, projectId);
	const project = (await tx.doc(Projects)).projects[projectId];
	const { agents } = await tx.doc(Agents);
	const { conversations } = await tx.doc(Library);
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
	const active = preview && project !== undefined && project.archivedAt === undefined && project.deletedAt === undefined;
	if (active) visit(projectId, 0);
	const owns = (id: number, team: string) => owner.get(id) === team && conversations[id]?.projectId === projectId && conversations[id]?.parent === undefined;
	const rooted = (id: string) => {
		const seen = new Set<string>();
		while (id !== projectId) {
			const row = rows.get(id);
			if (row === undefined || seen.has(id)) return false;
			seen.add(id);
			id = row.above;
		}
		return true;
	};
	return { projectId, active, rows, children, levels, owner, owns, rooted, below,
		lineage: (id: string) => id === projectId ? [project?.conversation, ...(project?.earlier ?? [])] : [rows.get(id)?.conversation, ...(rows.get(id)?.earlier ?? [])],
		name: (id: string) => id === projectId ? "Orchestrator" : agents[rows.get(id)!.lead]?.name ?? rows.get(id)!.lead };
}

type TeamTree = Awaited<ReturnType<typeof teamTreeIn>>;

/** Pass admitted destination candidates in the commit that gives them. A foreign id is ignored, never discarded;
 * messages for a still-related team wait even with no current conversation. */
export async function giveTeamItems(tx: Tx, items: TeamItemsToGive, conversationId: number) {
	const projectId = (await tx.doc(Library)).conversations[String(conversationId)]?.projectId;
	if (projectId === undefined || items.ids.length === 0) return { given: [], letGo: [] };
	const tree = await teamTreeIn(tx, projectId), team = tree.owner.get(conversationId);
	if (!tree.active || team == null || !tree.owns(conversationId, team)) return { given: [], letGo: [] };
	const current = await currentTeamCallerIn(tx, conversationId).catch((error: unknown) => {
		if (!(error instanceof Error) || error.message !== NOT_LEAD) throw error;
		return undefined;
	});
	return giveIn(tx, await tx.doc(Handoffs), items, conversationId, tree, team, current?.team === team);
}

async function giveIn(tx: Tx, doc: HandoffsDoc, { ids, by = "wake", select, at = Date.now() }: TeamItemsToGive,
	conversationId: number, tree: TeamTree, team: string | null | undefined, current: boolean) {
	const given: GivenTeamItem[] = [], letGo: string[] = [], eligible: GivenTeamItem[] = [];
	if (!tree.active || team == null || !tree.owns(conversationId, team)) return { given, letGo };
	const watchers = new Map<string, boolean>();
	for (const id of new Set(ids)) {
		const message = doc.messages[id];
		if (message?.id !== id || message.given !== null || message.to !== team || message.to === "person" || message.projectId !== tree.projectId) continue;
		const { from, kind, to } = message;
		if (from == null || !tree.owns(from.conversationId, from.team) || !["message", "report", "ask", "cancel"].includes(kind)) continue;
		const report = kind === "report";
		const handoff = message.handoff === null ? undefined : doc.handoffs[message.handoff];
		if (message.handoff === null ? kind === "ask" || kind === "cancel" :
			handoff === undefined || handoff.id !== message.handoff || handoff.projectId !== tree.projectId || !Array.isArray(handoff.thread) ||
			(kind === "message" ? handoff.thread[0] !== id : !handoff.thread.includes(id)) ||
			handoff.from !== (report ? to : from.team) || handoff.to !== (report ? from.team : to)) continue;
		// A valid relationship outlives an earlier conversation; only the current one can receive it.
		const adjacent = tree.levels.has(from.team) && tree.levels.has(to) && (report
			? tree.rows.get(from.team)?.above === to : tree.rows.get(to)?.above === from.team);
		if (!adjacent) {
			// A missing or foreign ancestor is not evidence that a same-project relationship ended.
			if (!tree.rooted(from.team) || !tree.rooted(to)) continue;
			delete doc.messages[id];
			if (handoff !== undefined) handoff.thread = handoff.thread.filter((key) => key !== id);
			letGo.push(id);
		} else if (current || select !== undefined) {
			if (report && !watchers.has(from.team)) watchers.set(from.team, await isWatcher(from.team, tx));
			if (!report || watchers.get(from.team) !== true) eligible.push({ message, handoff: handoff && { id: handoff.id, title: handoff.title }, sender: tree.name(from.team) });
		}
	}
	eligible.sort((a, b) => a.message.at - b.message.at || Number(a.message.id.slice(1)) - Number(b.message.id.slice(1)));
	const selected = select === undefined ? undefined : new Set(select(eligible));
	if (current) for (const item of eligible) {
		const { id } = item.message;
		if (selected !== undefined && !selected.has(id)) continue;
		const message = doc.messages[id] = { ...item.message, given: { by, at, conversationId } };
		given.push({ ...item, message });
	}
	const taken = new Set([...letGo, ...(by === "read" ? given.map(({ message }) => message.id) : [])].map((id) => `team:${id}`));
	if (taken.size !== 0) {
		const { arrived } = await tx.doc(Wakes);
		for (const id of new Set(tree.lineage(team))) {
			if (id == null || !tree.owns(id, team)) continue;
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

// Kept apart from the import block above, which other pieces change.
import { listLeadNeedsIn, type LeadNeedListRow } from "./needs.ts";

export type TeamListReaders = {
	leadState: (tx: Tx, team: string) => Promise<"working" | "idle">;
	needsPerson: (tx: Tx, team: string) => Promise<number>;
	listName: (tx: Tx, list: string) => Promise<string>;
	watcherCounts: (tx: Tx, team: string) => Promise<{ proposals: number; questions: number }>;
	/**
	 * Piece 13 (15.10): the questions and decisions the list's own conversation may answer for the person, and only those,
	 * read in the list's commit. `conversationId` is the tool call's site, never one worked out from the caller's team.
	 */
	answerQuestions?: (tx: Tx, site: Readonly<{ conversationId: number }>) => Promise<readonly Readonly<LeadNeedListRow>[]>;
	/**
	 * #1383 (15.4, Agent tools and state): how many person-only cards the list's own conversation may count, by the team
	 * their proved facts target, as `personOnlyCardCountsIn` (needs.ts) gives them. Read once per fresh list, in its commit,
	 * after the caller's standing and its receipt, for the tool call's site; never on a replay. Only a team directly under
	 * the caller, and not a watcher, adds its count to its line's total, once: never a team beside, deeper or the caller's own.
	 * Unwired: `listReaders` does not pass it yet.
	 */
	personOnlyCounts?: (tx: Tx, site: Readonly<{ conversationId: number }>) => Promise<ReadonlyMap<string, number>>;
};

/**
 * The reader piece 13 passes to `runTeamList` once answering is registered; not yet in `listReaders`. `listLeadNeedsIn`
 * makes every check of 15.10 itself (the caller's standing and effective switch, provenance, scope, watcher, `forPerson`,
 * a run still going), so nothing here checks again or counts what it leaves out.
 */
export const answerQuestionsIn: NonNullable<TeamListReaders["answerQuestions"]> = (tx, { conversationId }) => listLeadNeedsIn(tx, { conversationId });

/** The asker's words stay inside pi²'s quotes, as a title does, line breaks and all. */
const askerWords = (text: string) => `“${text.replaceAll("”", "’")}”`;

/**
 * 15.5's line for one item the caller may answer: "n12, a decision Forge put in sub-chat 14, in its words: “Merge now or
 * after the release?” Choices: c1 “Now”, c2 “After the release”." Choices are named by id, since labels can repeat.
 */
export function answerQuestionLine(row: Readonly<LeadNeedListRow>): string {
	const who = row.source === "subchat" ? `${row.askedBy} put in sub-chat ${row.conversationId}` : `the lead of ${row.askedBy} put in conversation ${row.conversationId}`;
	const head = `${row.id}, a ${row.kind} ${who}, in its words: ${askerWords(row.question)}`;
	if (row.kind === "question") return `${head} Answer in words.`;
	const choices = row.choices.map(({ id, label }) => `${id} ${askerWords(label)}`).join(", ");
	return `${head} Choices: ${choices}${row.words ? "; or answer in words" : ""}.`;
}

export type TeamListSite = Pick<TeamWriteSite, "conversationId" | "callId" | "context" | "task" | "changed"> & { api: Pick<Harness, "commit"> };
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
	const { text, changed } = await api.commit(async (tx) => {
		const caller = await checkTeamCallerIn(tx, conversationId, "list");
		const from = { team: caller.team, agentId: caller.agentId, conversationId, callId };
		const { results } = await tx.doc(TeamListReceipts, task);
		const key = teamCallKey(callId), prior = results[key];
		if (prior !== undefined) return { text: ownedReceipt(prior, from).text, changed: false };
		const cards = await readers.personOnlyCounts?.(tx, { conversationId });
		const { projectId, team } = caller;
		const tree = await teamTreeIn(tx, projectId, team), { name, children, levels, below } = tree;
		const above = tree.rows.get(team)?.above, direct = new Set(children.get(team)?.map(({ id }) => id));
		// Only a team directly under the caller is a proved target; anything else the counts hold adds nothing.
		const cardsFor = (id: string) => {
			const n = direct.has(id) ? cards?.get(id) : undefined;
			return n !== undefined && Number.isSafeInteger(n) && n > 0 ? n : 0;
		};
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
		const waiting = Object.values(doc.messages).filter((row) => row.projectId === projectId && row.to === team && row.given === null);
		const ids = waiting.map(({ id }) => id), linkedIds = new Set(waiting.filter(({ handoff }) => handoff !== null).map(({ id }) => id));
		const incoming = new Map<string, Handoff>();
		let reports = 0, informs = 0, closedMessages = 0;
		const { given, letGo } = await giveIn(tx, doc, { ids, by: "read", at: now, select: (eligible) => {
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
			return `${head}${under}; level ${levels.get(id)}): ${state}; ${needCount(await readers.needsPerson(tx, id) + cardsFor(id))}; list ${await readers.listName(tx, await listNow(id, tx))}; ${count(open.get(id) ?? 0, "open hand-off")}.`;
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
		await section(await readers.answerQuestions?.(tx, { conversationId }) ?? [], answerQuestionLine);
		const text = lines.join("\n") || "Nothing to list: no teams under or beside you, no hand-offs, messages or reports.";
		results[key] = { from, text };
		return { text, changed: given.some(({ message }) => linkedIds.has(message.id)) || letGo.some((id) => linkedIds.has(id)) };
	}, context);
	if (changed) await site.changed?.(true);
	return { text };
}

const parameters = obj({
	action: oneOf(["list", "message", "report", "ask", "cancel", "answer", "propose"]),
	lead: opt(str({ description: "message: the name of a lead directly under you" })),
	text: opt(str({ description: "message, report; answer in words: 1 to 20,000 characters" })),
	title: opt(str({ description: "message: the hand-off's title, up to 200 characters; default its text's first line" })),
	inform: opt(bool({ description: "message: true to tell, opening no hand-off; default false" })),
	handoff: opt(str({ description: 'report, ask, cancel: a hand-off\'s id, "h12"' })),
	outcome: opt(oneOf(["done", "failed", "blocked", "progress"], { description: 'report on a hand-off; default "progress"' })),
	refs: opt(arr(str(), { description: 'message, report: "#45" on your list, "API #45" or "acme/shop-api #45" on another.' })),
	need: opt(str({ description: 'answer: a Needs you item\'s id, "n12"' })),
	choice: opt(str({ description: 'answer a decision: a choice\'s id, "c2" (labels can repeat; ids are by position)' })),
	proposal: opt(obj({ kind: str() }, { open: true, description: "propose: its kind's fields (15.7 lead and settings, 15.8 wakeup, 15.10 rule, 15.12 removal)" })),
	why: opt(str({ description: "propose: shown to the person as your words" })),
});
const DESCRIPTION = "Speak to the leads of this project's tree: list the teams under you and your hand-offs; message a lead directly under you, which gives it a hand-off; report to the lead above you; ask how a hand-off you gave stands, or cancel it; answer a question from your team for the person, where the person allowed it; or propose a change, which the person accepts or refuses.";

type TeamArguments = Static<typeof parameters>;
export type TeamActionHandler = (caller: Readonly<TeamCaller>, args: Readonly<TeamArguments>, site: Readonly<TeamWriteSite>) => Promise<{ text: string }>;
export type TeamProposalRules = { run: TeamActionHandler };
const actions = new Map<string, TeamActionHandler>();
const proposals = new Map<string, TeamProposalRules>();

/** A registered writer owns its receipt and checks standing again in its writing commit. */
export function registerTeamAction(action: "answer", handler: TeamActionHandler): void {
	if (actions.has(action)) throw new Error(`team action ${action} is already registered.`);
	actions.set(action, handler);
}

export function registerProposal(kind: string, rules: TeamProposalRules): void {
	if (proposals.has(kind)) throw new Error(`team proposal ${kind} is already registered.`);
	proposals.set(kind, rules);
}

const resolveRefIn: ResolveTeamRef = async (tx, { projectId, team }, text) => {
	let ref: WorkRef;
	try {
		const own = /^\s*#([0-9]{1,15})\s*$/u.exec(text);
		ref = own === null ? parseRef(projectId, team, text) : { list: await listNow(team, tx), number: Number(own[1]) };
	} catch { return undefined; }
	// Parsing a list name uses the committed view. Authority and item existence are checked in this commit.
	if (!(await listsOf(projectId, tx)).includes(ref.list)) return undefined;
	if (team !== projectId && ref.list !== await listNow(team, tx) && !(await teamsUnder(team, tx)).includes(await listOwner(ref.list, tx) ?? "")) return undefined;
	return await resolveItem(tx, ref) === undefined ? undefined : ref;
};

function listReaders(host: Parameters<Feature>[0], engine: Engine, needs: NeedsDoc | undefined): TeamListReaders {
	const conversation = async (tx: Tx, team: string) => (await storedTeamIn(tx, team))?.conversation;
	const onTeam = async (tx: Tx, ids: readonly number[], team: string) => {
		let total = 0;
		const row = await storedTeamIn(tx, team);
		if (row === undefined) return total;
		const { conversations } = await tx.doc(Library);
		for (const id of ids) if (conversations[String(id)]?.projectId === row.projectId && !isPutAway(conversations[String(id)]!) &&
			await teamOf(id, tx) === team) total++;
		return total;
	};
	const needsIds = Object.values(needs?.items ?? {}).map(({ conversationId }) => conversationId);
	return {
		leadState: async (tx, team) => { const id = await conversation(tx, team); return id != null && engine.busy(id) ? "working" : "idle"; },
		needsPerson: (tx, team) => onTeam(tx, [...needsIds, ...host.inbox.list().map(({ conversationId }) => conversationId)], team),
		listName: async (tx, list) => {
			if (list.startsWith("gh:")) return list.slice(3);
			const id = list.slice(4), project = (await tx.doc(Projects)).projects[id];
			return project?.name ?? teamName(id, tx);
		},
		// Piece 11 supplies proposals. Only count questions under Needs you, not tool approvals.
		watcherCounts: async (tx, team) => ({ proposals: 0, questions: await onTeam(tx, Object.values(needs?.items ?? {})
			.filter(({ kind }) => kind === "question" || kind === "decision").map(({ conversationId }) => conversationId), team) }),
	};
}

const TEAM_EVENT_INTERVAL = 1_000;
export const teamTool = (host: Parameters<Feature>[0], engine: Engine, interval = TEAM_EVENT_INTERVAL): ReturnType<Feature> => {
	let committed: Readonly<HandoffsDoc> | undefined, revision = 0, stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined, pending: boolean | undefined;
	let refreshing: Promise<void> | undefined, refreshEvent: boolean | undefined;
	let observer: ReturnType<Harness["observeCommits"]> | undefined;
	// What transcript links read: set only by the document's own observer (`follow`), never by a read that may be older.
	let linkView: { doc: Readonly<HandoffsDoc> | undefined } | undefined;
	let following: Observation<Readonly<HandoffsDoc>> | undefined, attaching: Promise<void> | undefined;
	let followAgain = false, generation = 0;
	const readCommitted = () => linkView?.doc;
	/**
	 * Follow the document as memory adopts each commit. The Session advances a document observer and every conversation
	 * view in one synchronous pass over its own observers, at adoption (a held commit's too), and a view's watch never
	 * calls its listener inline (pi-durable's `followCommits` and `WatchHandle.start`). So by the time conversationevents.ts
	 * has an entry to send, and a device's projection reads this view, it holds that entry's commit: a wake entry and the
	 * receipt given with it, or a result and the opener committed before it. The commit observer below, a microtask after
	 * storage, has no such order with watch listeners. Absent, there is nothing to follow until a commit creates it: the
	 * write that created it awaits following (`followed`) before it gives its wake or returns its result, so the first of
	 * each is read against a followed value; the commit observer only follows one made by any other path.
	 */
	const follow = (): Promise<void> => {
		if (stopped || following !== undefined) return Promise.resolve();
		if (attaching !== undefined) {
			followAgain = true;
			return attaching;
		}
		const turn = ++generation;
		let latest: typeof linkView, attached = false, ended = false;
		const failed = (error: unknown) => {
			attaching = undefined;
			engine.log("could not follow team hand-offs:", error instanceof Error ? error.message : String(error));
		};
		try {
			attaching = engine.harness().observeDoc(Handoffs, {
				advance: (call) => {
					if (turn !== generation) return;
					// Calls can come before the attachment resolves. A retired document shows its last value, no longer there.
					latest = { doc: call.kind === "value" && !call.retired ? call.value : undefined };
					if (attached) linkView = latest;
				},
				end: () => {
					ended = true;
					if (turn !== generation) return;
					following = undefined;
					linkView = undefined;
				},
			}, engine.context()).then((observation) => {
				attaching = undefined;
				const again = followAgain;
				followAgain = false;
				if (observation === undefined) return again ? follow() : undefined;
				if (stopped || turn !== generation || ended) {
					observation.detach();
					return;
				}
				following = observation;
				attached = true;
				linkView = latest ?? { doc: observation.value };
			}, failed);
		} catch (error) { failed(error); }
		return attaching ?? Promise.resolve();
	};
	const readSites = new WeakMap<object, Readonly<HandoffsDoc> | undefined>();
	const snapshotAt = (site: object) => {
		if (!readSites.has(site)) readSites.set(site, committed);
		return readSites.get(site);
	};
	const announceHandoffs = wireTeamsPart("handoffs", (id, site) => readHandoffRows(snapshotAt(site), id, site.now),
		(_value, sees, site) => handoffRowsForDevice(snapshotAt(site), site.projectId, site.now, sees));
	wireTeamsPart("reports", (id, site) => readWatcherReports(snapshotAt(site), id, site.now),
		(_value, sees, site) => watcherReportsForDevice(snapshotAt(site), site.projectId, site.now, sees));
	const unwireReport = wireTeamsReport(async (id, view, fromDevice) => {
		if (!isMessageId(id)) return undefined;
		// Read after the recipient's teams view. The event cache can deliberately keep the last good list after a failed refresh.
		const doc = await engine.harness().snapshot(Handoffs, engine.context()).catch(() => undefined);
		const messages = doc?.messages;
		const row = messages !== undefined && messages !== null && Object.hasOwn(messages, id) ? messages[id] : undefined;
		if (!isWatcherReport(row) || row.id !== id || !Object.hasOwn(view.projects, row.projectId) ||
			(fromDevice && !deviceSees({ team: row.from.team, projectId: row.projectId }))) return undefined;
		// Show All must not substitute a mask of the stored text when we cannot rebuild the words as written.
		if (fromDevice && row.homeAt !== undefined && !validHomeOffsets(row.text, row.homeAt)) return undefined;
		return { id, at: row.at, text: wellFormed(fromDevice ? maskForDevice(row.text, row.homeAt) : row.text), textBy: "agent" };
	});
	const send = (force: boolean) => {
		announceHandoffs(force);
		timer = setTimeout(() => {
			timer = undefined;
			const next = pending;
			pending = undefined;
			if (!stopped && next !== undefined) send(next);
		}, interval);
		timer.unref?.();
	};
	const refresh = async (force?: boolean | "links"): Promise<void> => {
		if (stopped) return;
		if (typeof force === "boolean") refreshEvent = force || refreshEvent === true;
		const turn = ++revision, joining = attaching;
		const snapshot = engine.harness().snapshot(Handoffs, engine.context());
		// A document just created is followed before this read lands, so a write's links are readable when its tool returns.
		const reading = joining === undefined ? snapshot : snapshot.then(async (found) => { await joining; return found; });
		refreshing = reading.then((found) => {
			if (stopped) return;
			// If a later read supersedes this one, the opening result must still wait for publication.
			if (turn !== revision) return refreshing;
			// The followed value is never older than this read; a read that landed late must not replace it.
			committed = following !== undefined ? linkView?.doc : found;
			const next = refreshEvent;
			refreshEvent = undefined;
			if (force === undefined) announceHandoffs();
			else if (next !== undefined) {
				if (timer === undefined) send(next);
				else pending = next || pending === true;
			}
		}, (error) => {
			if (turn !== revision) return refreshing;
			throw error;
		});
		return refreshing;
	};
	const refreshed = (force: boolean | "links") => refresh(force).catch((error) =>
		engine.log("could not refresh team hand-offs and reports:", error instanceof Error ? error.message : String(error)));
	const tool = defineTool({
		name: "team", description: DESCRIPTION, parameters, replay: "safe",
		execute: async (args, api, context): Promise<ToolExecutionResult> => {
			const site: TeamWriteSite = { api, context, conversationId: Number(api.conversationId), task: api.taskId, callId: api.callId,
				changed: (force = false) => refreshed(force), linksChanged: () => refreshed("links"), followed: follow,
				log: (message) => engine.log(message) };
			const textResult = (text: string, isError?: true) => ({ output: [{ type: "text" as const, text }], ...(isError ? { isError } : {}) });
			try {
				const { action } = args;
				const caller = Object.freeze(await api.commit((tx) => checkTeamCallerIn(tx, site.conversationId, action), context));
					let result: { text: string };
					switch (action) {
						case "list": result = await runTeamList(site, args, listReaders(host, engine,
							await api.snapshot(Needs, context) as NeedsDoc | undefined)); break;
						case "message": case "report": case "ask": case "cancel": {
							const { text, details } = await runTeamWrite(site, { ...args, action }, resolveRefIn);
							return details === undefined ? textResult(text) : { ...textResult(text), details };
						}
						case "answer": {
							const handler = actions.get(action);
							if (handler === undefined) throw new Error("pi² cannot answer questions with team yet.");
							result = await handler(caller, args, site);
							break;
						}
						case "propose": {
							const rules = proposals.get(args.proposal?.kind ?? "");
							if (rules === undefined) throw new Error("pi² cannot take this proposal yet.");
							result = await rules.run(caller, args, site);
							break;
						}
						default: throw new Error("Unknown team action.");
					}
					return textResult(result.text);
			} catch (error) {
				return textResult(error instanceof Error ? error.message : String(error), true);
			}
		},
	});
	committedHandoffs = readCommitted;
	return {
		tools: [tool],
		toolNames: async (_access, _agent, { subChat, conversationId, projectId }) => {
			if (subChat || conversationId === undefined) return [];
			try {
				const caller = await engine.harness().commit((tx) => currentTeamCallerIn(tx, conversationId), engine.context());
				return projectId === undefined || caller.projectId === projectId ? ["team"] : [];
			} catch (error) {
				if (error instanceof Error && error.message === NOT_LEAD) return [];
				throw error;
			}
		},
		start: () => {
			const observing = observer = engine.harness().observeCommits({
				// pi-durable's contract: only record here, never call the Session. Its reads run a microtask later.
				advance: ({ changes }) => {
					if (!changes.some((change) => (change.type === "document" || change.type === "document.copy") && change.record.kind === Handoffs.definition.kind)) return;
					queueMicrotask(() => {
						if (stopped || observer !== observing) return;
						// Only a document absent when last looked for is not followed yet. It stays unreadable until followed.
						if (following === undefined) void follow();
						void refreshed("links");
					});
				},
				end: () => { observer = undefined; },
			});
			return Promise.all([follow(), refresh()]).then(() => undefined);
		},
		stopping: async () => {
			stopped = true;
			generation++;
			observer?.detach();
			following?.detach();
			following = undefined;
			linkView = undefined;
			clearTimeout(timer);
			unwireReport();
			if (committedHandoffs === readCommitted) committedHandoffs = undefined;
		},
	};
};
